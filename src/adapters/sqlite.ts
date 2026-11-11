// ============================================================
// SQLite adapter — schema reading (Snash) + schema writing (Migrate)
// ============================================================
//
// Uses bun:sqlite (built-in) — requires Bun runtime.

import { Database, type SQLQueryBindings } from 'bun:sqlite';
import { basename, extname } from 'node:path';
import type {
  ColumnDef,
  IndexDef,
  FKDef,
  TriggerDef,
  ViewDef,
  ProcedureDef,
  EnumDef,
  SchemaIR,
  TableDefinition,
  MigrationPlan,
  MigrationOp,
  MigrateOptions,
  RecordData,
} from '../core/types.js';
import type { DatabaseAdapter, DsnField, ConnectOptions } from './adapter.interface.js';
import { DbsError } from '../utils/errors.js';
import { readChecks, sqlDefault, quoteId, canonicalSql, splitSqlStatements } from './sqlite-ddl.js';

// ============================================================
// Helpers
// ============================================================

/**
 * Map SQLite affinity type names to canonical uppercase form.
 * e.g. "varchar(255)" stays "VARCHAR(255)", "INT" → "INTEGER".
 */
function normaliseColumnType(raw: string): string {
  const upper = raw.trim().toUpperCase();

  // SQLite type affinity mapping — canonicalise common aliases
  if (upper === 'INT' || upper === 'INTEGER') return 'INTEGER';
  if (upper === 'BOOLEAN' || upper === 'BOOL') return 'BOOLEAN';
  if (upper === 'FLOAT' || upper === 'DOUBLE') return 'REAL';
  if (upper === 'DATETIME' || upper === 'TIMESTAMP') return 'TIMESTAMP';

  // Return as-is for parameterised types like VARCHAR(255), DECIMAL(10,2)
  return raw.trim().toUpperCase();
}

/**
 * Map ON DELETE / ON UPDATE action string to standard form.
 */
function normaliseFKAction(
  action: string,
): 'cascade' | 'set null' | 'restrict' | 'no action' | undefined {
  if (!action) return undefined;
  const lower = action.toLowerCase().trim();
  switch (lower) {
    case 'cascade':
      return 'cascade';
    case 'set null':
      return 'set null';
    case 'restrict':
      return 'restrict';
    case 'no action':
      return 'no action';
    default:
      return undefined;
  }
}

/**
 * Parse timing and event from a trigger SQL statement.
 * e.g. "CREATE TRIGGER ... AFTER INSERT ON ..." → { timing: 'after', event: 'insert' }
 */
function parseTriggerTimingEvent(sql: string): {
  timing: TriggerDef['timing'];
  event: TriggerDef['event'];
} {
  const match = sql.match(/(BEFORE|AFTER|INSTEAD\s+OF)\s+(INSERT|UPDATE|DELETE)/i);
  if (match) {
    return {
      timing: match[1].toLowerCase() as TriggerDef['timing'],
      event: match[2].toLowerCase() as TriggerDef['event'],
    };
  }
  return { timing: 'after', event: 'insert' };
}

// ============================================================
// SQLite Adapter
// ============================================================

export class SqliteAdapter implements DatabaseAdapter {
  // ---- DSN contract (static) ----

  static readonly dsnFields: DsnField[] = [
    {
      name: 'path',
      label: 'Путь к файлу базы данных',
      type: 'text',
      default: './db.sqlite',
      placeholder: './data/myapp.db',
      required: true,
    },
  ];

  static buildDsn(values: Record<string, string>): string {
    return values.path;
  }

  // ---- DSN parsing (instance method, no connection required) ----

  /**
   * Extract a human-readable database name from a SQLite DSN (file path).
   *
   * Examples:
   *   './data/myapp.db'    → 'myapp'
   *   '/var/db/prod.sqlite' → 'prod'
   *   'local/db.sqlite3'    → 'db'
   *   './data/custom.ext'   → 'custom'
   *   './data/rawfile'      → 'rawfile'
   */
  extractDbName(dsn: string): string {
    const base = basename(dsn);
    const ext = extname(base);
    // Strip well-known SQLite extensions
    const knownExts = ['.db', '.sqlite', '.sqlite3'];
    if (knownExts.includes(ext.toLowerCase())) {
      return base.slice(0, -ext.length);
    }
    // Strip any other extension
    if (ext) return base.slice(0, -ext.length);
    return base;
  }

  // ---- Instance state ----

  private db: Database | null = null;
  private dsn = '';

  // ==========================================================
  // Connection management
  // ==========================================================

  async connect(dsn: string, options?: ConnectOptions): Promise<void> {
    const createIfNotExists = options?.createIfNotExists ?? false;
    try {
      this.dsn = dsn;
      this.db = new Database(dsn, { create: createIfNotExists, readwrite: true });
      // Enable foreign key enforcement
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON');
    } catch (err) {
      throw new DbsError({
        code: 'CONNECT',
        message: `Failed to connect to SQLite database`,
        cause: err instanceof Error ? err.message : String(err),
        engine: 'sqlite',
        dsn,
        hint: createIfNotExists
          ? 'Check that the path is writable and valid.'
          : 'Check that the file exists and is a valid SQLite database.',
      });
    }
  }

  async disconnect(): Promise<void> {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  /** Ensure the database is connected. */
  private ensureDb(): Database {
    if (!this.db) {
      throw new DbsError({
        code: 'CONNECT',
        message: 'Not connected to database',
        cause: 'Database connection not established',
        engine: 'sqlite',
        hint: 'Call connect(dsn) before reading the schema.',
      });
    }
    return this.db;
  }

  // ==========================================================
  // Schema reading (Snash)
  // ==========================================================

  async getTables(): Promise<string[]> {
    const db = this.ensureDb();
    const rows = db
      .query<{ name: string }, SQLQueryBindings[]>(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all();
    return rows.map((r) => r.name);
  }

  async getColumns(tableName: string): Promise<ColumnDef[]> {
    const db = this.ensureDb();

    // PRAGMA table_info returns: cid, name, type, notnull, dflt_value, pk
    const rows = db
      .query<
        {
          cid: number;
          name: string;
          type: string;
          notnull: number;
          dflt_value: string | null;
          pk: number;
        },
        SQLQueryBindings[]
      >(`PRAGMA table_info('${tableName}')`)
      .all();

    // Get CREATE TABLE SQL to check for AUTOINCREMENT
    const createSql = db
      .query<{ sql: string }, SQLQueryBindings[]>(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name=?",
      )
      .get(tableName);

    const autoIncrementColumns = new Set<string>();
    if (createSql?.sql) {
      // Look for AUTOINCREMENT keyword in CREATE TABLE statement
      const autoIncMatch = createSql.sql.match(
        /(["`\[]?\w+["`\]\]]?)\s+(?:INT|INTEGER)\s+PRIMARY\s+KEY\s+AUTOINCREMENT/gi,
      );
      if (autoIncMatch) {
        for (const m of autoIncMatch) {
          const nameMatch = m.match(/^(["`\[]?)(\w+)\1/);
          if (nameMatch) {
            autoIncrementColumns.add(nameMatch[2]);
          }
        }
      }
    }

    const uniqueColumns = new Set<string>();
    for (const index of db
      .query<{ name: string; origin: string }, SQLQueryBindings[]>(
        `PRAGMA index_list(${this.q(tableName)})`,
      )
      .all()) {
      if (index.origin !== 'u') continue;
      const info = db
        .query<{ name: string | null }, SQLQueryBindings[]>(
          `PRAGMA index_info(${this.q(index.name)})`,
        )
        .all();
      if (info.length === 1 && info[0].name) uniqueColumns.add(info[0].name);
    }

    return rows.map((row) => ({
      name: row.name,
      type: normaliseColumnType(row.type || ''),
      // PRIMARY KEY columns are implicitly NOT NULL in SQLite,
      // even when PRAGMA table_info reports notnull=0.
      nullable: row.notnull === 0 && row.pk === 0,
      primaryKey: row.pk > 0,
      unique: uniqueColumns.has(row.name),
      autoIncrement: autoIncrementColumns.has(row.name),
      defaultValue: row.dflt_value ?? undefined,
    }));
  }

  async getIndexes(tableName: string): Promise<IndexDef[]> {
    const db = this.ensureDb();

    // PRAGMA index_list returns: seq, name, unique, origin, partial
    const indexList = db
      .query<
        {
          seq: number;
          name: string;
          unique: number;
          origin: string;
          partial: number;
        },
        SQLQueryBindings[]
      >(`PRAGMA index_list('${tableName}')`)
      .all();

    const indexes: IndexDef[] = [];
    for (const idx of indexList) {
      const info = db
        .query<
          {
            seqno: number;
            cid: number;
            name: string | null;
            desc: number;
            coll: string;
            key: number;
          },
          SQLQueryBindings[]
        >(`PRAGMA index_xinfo(${this.q(idx.name)})`)
        .all()
        .filter((col) => col.key === 1);
      const columns = info.map((col) => col.name ?? '<expression>');
      if (idx.origin === 'pk') {
        if (columns.length > 1)
          indexes.push({ name: `pk_${tableName}`, columns, unique: true, primaryKey: true });
        continue;
      }
      if (idx.origin === 'u') {
        if (columns.length > 1)
          indexes.push({
            name: `unique_${tableName}_${columns.join('_')}`,
            columns,
            unique: true,
            constraint: true,
          });
        continue;
      }
      const sql = db
        .query<{ sql: string }, SQLQueryBindings[]>(
          "SELECT sql FROM sqlite_master WHERE type='index' AND name=?",
        )
        .get(idx.name)?.sql;
      const special =
        idx.partial === 1 ||
        info.some((col) => col.cid < 0 || col.desc !== 0 || col.coll !== 'BINARY');
      indexes.push({
        name: idx.name,
        columns,
        unique: idx.unique === 1,
        type: 'btree',
        ...(special && sql ? { sql } : {}),
      });
    }

    return indexes;
  }

  async getForeignKeys(tableName: string): Promise<FKDef[]> {
    const db = this.ensureDb();

    // PRAGMA foreign_key_list returns: id, seq, table, from, to, on_update, on_delete, match
    const rows = db
      .query<
        {
          id: number;
          seq: number;
          table: string;
          from: string;
          to: string;
          on_update: string;
          on_delete: string;
          match: string;
        },
        SQLQueryBindings[]
      >(`PRAGMA foreign_key_list('${tableName}')`)
      .all();

    // Group by id (foreign key constraint)
    const grouped = new Map<
      number,
      {
        columns: string[];
        refColumns: string[];
        refTable: string;
        onUpdate: string;
        onDelete: string;
      }
    >();

    for (const row of rows) {
      let group = grouped.get(row.id);
      if (!group) {
        group = {
          columns: [],
          refColumns: [],
          refTable: row.table,
          onUpdate: row.on_update,
          onDelete: row.on_delete,
        };
        grouped.set(row.id, group);
      }
      group.columns.push(row.from);
      group.refColumns.push(row.to);
    }

    const fks: FKDef[] = [];
    for (const [id, g] of grouped) {
      fks.push({
        name: `fk_${tableName}_${g.refTable}_${id}`,
        columns: g.columns,
        refTable: g.refTable,
        refColumns: g.refColumns,
        onDelete: normaliseFKAction(g.onDelete),
        onUpdate: normaliseFKAction(g.onUpdate),
      });
    }

    return fks;
  }

  async getTriggers(tableName: string): Promise<TriggerDef[]> {
    const db = this.ensureDb();

    const rows = db
      .query<{ name: string; sql: string }, SQLQueryBindings[]>(
        "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND tbl_name=?",
      )
      .all(tableName);

    return rows.map((row) => {
      const { timing, event } = parseTriggerTimingEvent(row.sql || '');
      return {
        name: row.name,
        timing,
        event,
        body: row.sql || '',
      };
    });
  }

  async getViews(): Promise<ViewDef[]> {
    const db = this.ensureDb();

    const rows = db
      .query<{ name: string; sql: string }, SQLQueryBindings[]>(
        "SELECT name, sql FROM sqlite_master WHERE type='view' ORDER BY name",
      )
      .all();

    return rows.map((row) => ({
      name: row.name,
      definition: row.sql || '',
    }));
  }

  async getProcedures(): Promise<ProcedureDef[]> {
    // SQLite does not support stored procedures
    return [];
  }

  async getEnums(): Promise<EnumDef[]> {
    // SQLite does not support ENUM types natively
    return [];
  }

  // ==========================================================
  // Records reading — reads all rows from a table
  // ==========================================================

  async getTableRecords(tableName: string): Promise<RecordData> {
    const db = this.ensureDb();

    // Get column names from PRAGMA table_info
    const cols = db
      .query<{ name: string }, SQLQueryBindings[]>(`PRAGMA table_info('${tableName}')`)
      .all();
    const columns = cols.map((c) => c.name);

    // Read all rows
    const rows = db.query(`SELECT * FROM "${tableName}"`).all() as Record<string, unknown>[];

    const recordRows = rows.map((row) => ({
      values: columns.map((col) => {
        const val = row[col];
        if (val === null || val === undefined) return null;
        return val as string | number;
      }),
    }));

    return { tableName, columns, rows: recordRows };
  }

  // ==========================================================
  // Schema migration
  // ==========================================================
  // The adapter reads the current schema, compares it with the
  // target SchemaIR, generates SQLite-specific SQL, executes it
  // (unless dryRun), and returns a MigrationPlan.

  async getChecks(tableName: string): Promise<string[]> {
    const sql = this.ensureDb()
      .query<{ sql: string }, SQLQueryBindings[]>(
        "SELECT sql FROM sqlite_master WHERE type='table' AND name=?",
      )
      .get(tableName)?.sql;
    return sql ? readChecks(sql) : [];
  }

  async migrateToSchema(target: SchemaIR, options?: MigrateOptions): Promise<MigrationPlan> {
    const db = this.ensureDb();
    const dryRun = options?.dryRun ?? false;
    const plan: MigrationPlan = [];
    const foreignKeys = db
      .query<{ foreign_keys: number }, SQLQueryBindings[]>('PRAGMA foreign_keys')
      .get()!.foreign_keys;
    const legacyAlter = db
      .query<{ legacy_alter_table: number }, SQLQueryBindings[]>('PRAGMA legacy_alter_table')
      .get()!.legacy_alter_table;
    try {
      // Obtain the write lock BEFORE introspection; never execute a stale plan.
      if (!dryRun)
        db.exec('PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON; BEGIN IMMEDIATE');
      const normalized = await this.normalizeTarget(target);
      const current = new Map(
        (await this.readCurrentSchema()).map((t) => [t.name.toLowerCase(), t]),
      );
      for (const table of normalized) {
        const old = current.get(table.name.toLowerCase());
        if (!old) {
          plan.push(...this.planCreateTable(table));
          plan.push(...this.planIndexChanges(table.name, [], table.indexes));
        } else {
          const oldCols = this.colMap(old.columns),
            newCols = this.colMap(table.columns);
          const removed = old.columns.filter((c) => !newCols.has(c.name.toLowerCase()));
          if (removed.length && options?.allowDestructive === false)
            throw new Error(
              `Refusing to remove columns from "${table.name}": ${removed.map((c) => c.name).join(', ')}`,
            );
          const modified = table.columns.filter(
            (c) =>
              oldCols.has(c.name.toLowerCase()) &&
              !this.colEq(oldCols.get(c.name.toLowerCase())!, c),
          );
          const added = table.columns.filter((c) => !oldCols.has(c.name.toLowerCase()));
          const keyChanged =
            this.pkKey(old) !== this.pkKey(table) ||
            old.indexes.some(
              (i) =>
                i.constraint &&
                !table.indexes.some((t) => t.unique && i.columns.join() === t.columns.join()),
            );
          const checksChanged =
            JSON.stringify((old.checks ?? []).map(canonicalSql).sort()) !==
            JSON.stringify((table.checks ?? []).map(canonicalSql).sort());
          const needsRebuild =
            removed.length > 0 ||
            modified.length > 0 ||
            keyChanged ||
            checksChanged ||
            this.hasFKChanges(old.foreignKeys, table.foreignKeys) ||
            added.some(
              (c) =>
                c.primaryKey ||
                c.unique ||
                (c.defaultValue !== undefined &&
                  !/^('(?:[^']|'')*'|-?[0-9.]+|null|true|false)$/i.test(sqlDefault(c)!)),
            );
          if (needsRebuild) {
            plan.push(...this.planTableRebuild(table, old));
            plan.push(...this.planIndexChanges(table.name, [], table.indexes));
          } else {
            for (const col of added)
              plan.push({
                type: 'add_column',
                table: table.name,
                column: col.name,
                sql: this.sqlAddColumn(table.name, col),
              });
            plan.push(...this.planIndexChanges(table.name, old.indexes, table.indexes));
          }
        }
      }
      for (const table of normalized) {
        const old = current.get(table.name.toLowerCase());
        const rebuilt = plan.some((op) => op.table === table.name && op.type === 'rebuild');
        for (const trigger of old?.triggers ?? []) {
          const desired = table.triggers.find((t) => t.name === trigger.name);
          if (!rebuilt && (!desired || canonicalSql(trigger.body) !== canonicalSql(desired.body)))
            plan.push({
              type: 'drop_trigger',
              table: table.name,
              sql: `DROP TRIGGER ${this.q(trigger.name)}`,
            });
        }
        for (const trigger of table.triggers) {
          const existing = old?.triggers.find((t) => t.name === trigger.name);
          if (rebuilt || !existing || canonicalSql(existing.body) !== canonicalSql(trigger.body))
            plan.push({ type: 'create_trigger', table: table.name, sql: trigger.body });
        }
      }
      const views = await this.getViews();
      for (const view of target.views) {
        const existing = views.find((v) => v.name === view.name);
        if (!existing || canonicalSql(existing.definition) !== canonicalSql(view.definition)) {
          if (existing)
            plan.push({
              type: 'drop_view',
              table: view.name,
              sql: `DROP VIEW ${this.q(view.name)}`,
            });
          plan.push({ type: 'create_view', table: view.name, sql: view.definition });
        }
      }
      const filter = options?.recordsFilter;
      if (filter)
        plan.push(
          ...this.planInsertRecords(
            target.records.filter((r) => filter.includes('*') || filter.includes(r.tableName)),
          ),
        );
      if (!dryRun) {
        for (const op of plan) {
          try {
            db.run(op.sql);
          } catch (error) {
            throw new DbsError({
              code: 'MIGRATE',
              message: `Migration operation failed on table "${op.table}"`,
              cause: error instanceof Error ? error.message : String(error),
              engine: 'sqlite',
              operation: op.type,
              table: op.table,
              column: op.column,
            });
          }
        }
        if (db.query('PRAGMA foreign_key_check').all().length)
          throw new Error('Migration would violate foreign keys');
        db.exec('COMMIT');
      }
      return plan;
    } catch (error) {
      if (!dryRun && db.inTransaction) db.exec('ROLLBACK');
      throw error;
    } finally {
      if (!dryRun)
        db.exec(`PRAGMA legacy_alter_table = ${legacyAlter}; PRAGMA foreign_keys = ${foreignKeys}`);
    }
  }

  /** Validate and canonicalize the target using SQLite's own DDL parser. */
  private async normalizeTarget(target: SchemaIR): Promise<TableDefinition[]> {
    const adapter = new SqliteAdapter();
    await adapter.connect(':memory:');
    const db = adapter.ensureDb();
    db.exec('PRAGMA foreign_keys = OFF');
    try {
      for (const table of target.tables) {
        const checks = [
          ...(table.checks ?? []),
          ...table.columns.flatMap((c) => c.checks ?? []),
          ...target.extensions
            .filter((e) => e.type === 'check' && e.tableName === table.name)
            .map((e) => (e as { condition: string }).condition),
        ];
        for (const op of this.planCreateTable({ ...table, checks })) db.run(op.sql);
        for (const op of this.planIndexChanges(table.name, [], table.indexes)) db.run(op.sql);
      }
      for (const ext of target.extensions) {
        if (ext.type === 'check') continue;
        if (
          ext.type !== 'raw' ||
          !/^CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(ext.sql.trim()) ||
          splitSqlStatements(ext.sql).length !== 1
        )
          throw new Error(
            'Unsupported SQLite extension: only CHECK and raw CREATE INDEX are supported',
          );
        const before = db
          .query<{ name: string }, SQLQueryBindings[]>(
            "SELECT name FROM sqlite_master WHERE type='index'",
          )
          .all()
          .map((i) => i.name);
        db.run(ext.sql);
        const created = db
          .query<{ name: string; tbl_name: string }, SQLQueryBindings[]>(
            "SELECT name, tbl_name FROM sqlite_master WHERE type='index'",
          )
          .all()
          .filter((i) => !before.includes(i.name));
        if (created.length !== 1 || !target.tables.some((t) => t.name === created[0].tbl_name))
          throw new Error('Raw index must belong to a managed table');
      }
      const tables = await adapter.readCurrentSchema();
      for (const table of tables)
        table.triggers = target.tables.find((t) => t.name === table.name)?.triggers ?? [];
      return tables;
    } finally {
      await adapter.disconnect();
    }
  }

  private pkKey(table: TableDefinition): string {
    return (
      table.indexes.find((i) => i.primaryKey)?.columns ??
      table.columns.filter((c) => c.primaryKey).map((c) => c.name)
    )
      .map((c) => c.toLowerCase())
      .join(',');
  }

  // ---- Internal: read the current schema from DB ----

  private async readCurrentSchema(): Promise<TableDefinition[]> {
    const tableNames = await this.getTables();
    const tables: TableDefinition[] = [];

    for (const name of tableNames) {
      const [columns, indexes, foreignKeys] = await Promise.all([
        this.getColumns(name),
        this.getIndexes(name),
        this.getForeignKeys(name),
      ]);

      tables.push({
        name,
        columns,
        indexes,
        foreignKeys,
        triggers: await this.getTriggers(name),
        checks: await this.getChecks(name),
      });
    }

    return tables;
  }

  // ---- Internal: plan CREATE TABLE operation ----

  private planCreateTable(table: TableDefinition): MigrationOp[] {
    const pk =
      table.indexes.find((i) => i.primaryKey)?.columns ??
      table.columns.filter((c) => c.primaryKey).map((c) => c.name);
    const defs = table.columns.map((col) => {
      const parts = [this.q(col.name), col.type.toUpperCase()];
      if (pk.length === 1 && pk[0] === col.name) {
        parts.push('PRIMARY KEY');
        if (col.autoIncrement) parts.push('AUTOINCREMENT');
      }
      if (!col.nullable && (pk.length !== 1 || pk[0] !== col.name)) parts.push('NOT NULL');
      if (col.unique && !col.primaryKey) parts.push('UNIQUE');
      if (col.defaultValue !== undefined) parts.push(`DEFAULT ${sqlDefault(col)}`);
      return '  ' + parts.join(' ');
    });
    if (pk.length > 1) defs.push(`  PRIMARY KEY (${pk.map((c) => this.q(c)).join(', ')})`);
    for (const fk of table.foreignKeys) {
      let sql = `  FOREIGN KEY (${fk.columns.map((c) => this.q(c)).join(', ')}) REFERENCES ${this.q(fk.refTable)} (${fk.refColumns.map((c) => this.q(c)).join(', ')})`;
      if (fk.onDelete) sql += ` ON DELETE ${fk.onDelete.toUpperCase()}`;
      if (fk.onUpdate) sql += ` ON UPDATE ${fk.onUpdate.toUpperCase()}`;
      defs.push(sql);
    }
    for (const check of table.checks ?? []) defs.push(`  CHECK (${check})`);
    return [
      {
        type: 'create_table',
        table: table.name,
        sql: `CREATE TABLE ${this.q(table.name)} (\n${defs.join(',\n')}\n)`,
      },
    ];
  }

  // ---- Internal: diff columns between current and target ----

  private planIndexChanges(
    tableName: string,
    current: IndexDef[],
    target: IndexDef[],
  ): MigrationOp[] {
    const ops: MigrationOp[] = [];
    const curMap = new Map<string, IndexDef>();
    for (const idx of current.filter((i) => !i.primaryKey && !i.constraint))
      curMap.set(idx.name.toLowerCase(), idx);
    const tgtMap = new Map<string, IndexDef>();
    for (const idx of target.filter(
      (i) =>
        !i.primaryKey &&
        !current.some(
          (c) => c.constraint && c.unique === i.unique && c.columns.join() === i.columns.join(),
        ),
    ))
      tgtMap.set(idx.name.toLowerCase(), idx);

    // DROP: indexes in current but not in target
    for (const [name, idx] of curMap) {
      if (!tgtMap.has(name)) {
        ops.push({
          type: 'drop_index',
          table: tableName,
          index: idx.name,
          sql: `DROP INDEX ${this.q(idx.name)}`,
        });
      }
    }

    // CREATE: indexes in target but not in current (or definition changed)
    for (const [name, idx] of tgtMap) {
      const cur = curMap.get(name);
      if (!cur) {
        ops.push(this.opCreateIndex(tableName, idx));
      } else if (!this.idxEq(cur, idx)) {
        // Drop old, create new
        ops.push({
          type: 'drop_index',
          table: tableName,
          index: cur.name,
          sql: `DROP INDEX ${this.q(cur.name)}`,
        });
        ops.push(this.opCreateIndex(tableName, idx));
      }
    }

    return ops;
  }

  // ---- Internal: diff foreign keys ----

  /** Build a structural key for FK comparison (ignores name). */
  private fkKey(fk: FKDef): string {
    const cols = fk.columns.map((c) => c.toLowerCase()).join(',');
    const refCols = fk.refColumns.map((c) => c.toLowerCase()).join(',');
    const onDel = (fk.onDelete ?? 'no action').toLowerCase();
    const onUpd = (fk.onUpdate ?? 'no action').toLowerCase();
    return `${cols}|${fk.refTable.toLowerCase()}|${refCols}|${onDel}|${onUpd}`;
  }

  private hasFKChanges(current: FKDef[], target: FKDef[]): boolean {
    const curKeys = new Set(current.map((fk) => this.fkKey(fk)));
    const tgtKeys = new Set(target.map((fk) => this.fkKey(fk)));
    if (curKeys.size !== tgtKeys.size) return true;
    for (const k of curKeys) {
      if (!tgtKeys.has(k)) return true;
    }
    return false;
  }

  /**
   * Generate table rebuild operations for SQLite.
   *
   * SQLite does not support ALTER TABLE ADD/DROP FOREIGN KEY,
   * so FK changes require rebuilding the table:
   *   1. CREATE TABLE _dbs_rebuild_X (target columns + FKs inline)
   *   2. INSERT INTO _dbs_rebuild_X SELECT target_columns FROM original
   *   3. DROP TABLE original
   *   4. ALTER TABLE _dbs_rebuild_X RENAME TO original
   *
   * Returns multiple MigrationOps (one per SQL statement).
   */
  private planTableRebuild(target: TableDefinition, current: TableDefinition): MigrationOp[] {
    const tableName = target.name;
    const tempName = `_dbs_rebuild_${tableName}`;
    const ops: MigrationOp[] = [];
    const create = this.planCreateTable({ ...target, name: tempName })[0];
    ops.push({ type: 'rebuild', table: tableName, sql: create.sql });
    const common = current.columns.filter((c) =>
      target.columns.some((t) => t.name.toLowerCase() === c.name.toLowerCase()),
    );
    if (!common.length) {
      const row = this.ensureDb()
        .query<{ n: number }, SQLQueryBindings[]>(`SELECT count(*) AS n FROM ${this.q(tableName)}`)
        .get();
      if (row?.n)
        throw new Error(`Cannot rebuild populated table "${tableName}" without shared columns`);
    } else {
      const cols = common.map((c) => this.q(c.name)).join(', ');
      ops.push({
        type: 'rebuild',
        table: tableName,
        sql: `INSERT INTO ${this.q(tempName)} (${cols}) SELECT ${cols} FROM ${this.q(tableName)}`,
      });
    }
    // Preserve high-water marks even if the largest row IDs were deleted.
    const sequence =
      current.columns.some((c) => c.autoIncrement) && target.columns.some((c) => c.autoIncrement)
        ? this.ensureDb()
            .query<{ seq: number }, SQLQueryBindings[]>(
              'SELECT seq FROM sqlite_sequence WHERE name=?',
            )
            .get(tableName)?.seq
        : undefined;
    ops.push({ type: 'rebuild', table: tableName, sql: `DROP TABLE ${this.q(tableName)}` });
    ops.push({
      type: 'rebuild',
      table: tableName,
      sql: `ALTER TABLE ${this.q(tempName)} RENAME TO ${this.q(tableName)}`,
    });
    if (sequence !== undefined) {
      const literal = `'${tableName.replace(/'/g, "''")}'`;
      ops.push({
        type: 'rebuild',
        table: tableName,
        sql: `UPDATE sqlite_sequence SET seq = MAX(seq, ${sequence}) WHERE name = ${literal}`,
      });
      ops.push({
        type: 'rebuild',
        table: tableName,
        sql: `INSERT INTO sqlite_sequence (name, seq) SELECT ${literal}, ${sequence} WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = ${literal})`,
      });
    }
    return ops;
  }

  // ==========================================================
  // Records insertion
  // ==========================================================

  /**
   * Generate INSERT OR IGNORE statements for Records parsed from DBML.
   * Uses INSERT OR IGNORE to avoid duplicate-key errors.
   */
  private planInsertRecords(records: RecordData[]): MigrationOp[] {
    const ops: MigrationOp[] = [];

    for (const rec of records) {
      if (rec.rows.length === 0) continue;

      const tableName = rec.tableName;
      const colNames = rec.columns.map((c) => this.q(c)).join(', ');

      for (const row of rec.rows) {
        // Build SQL with inline values for display and execution
        const values = row.values.map((v) => {
          if (v === null) return 'NULL';
          if (typeof v === 'number') return String(v);
          return `'${String(v).replace(/'/g, "''")}'`;
        });

        const sql = `INSERT OR IGNORE INTO ${this.q(tableName)} (${colNames}) VALUES (${values.join(', ')})`;

        ops.push({
          type: 'insert_records' as const,
          table: tableName,
          sql,
        });
      }
    }

    return ops;
  }

  // ==========================================================
  // SQL generators (SQLite-specific)
  // ==========================================================

  private sqlAddColumn(tableName: string, col: ColumnDef): string {
    const parts: string[] = [];
    parts.push(`ALTER TABLE ${this.q(tableName)}`);
    parts.push(`ADD COLUMN ${this.q(col.name)} ${col.type.toUpperCase()}`);
    if (!col.nullable) parts.push('NOT NULL');
    if (col.unique) parts.push('UNIQUE');
    if (col.defaultValue !== undefined) parts.push(`DEFAULT ${sqlDefault(col)}`);
    return parts.join(' ');
  }

  private opCreateIndex(tableName: string, idx: IndexDef): MigrationOp {
    if (
      idx.sql &&
      (!/^CREATE\s+(?:UNIQUE\s+)?INDEX\b/i.test(idx.sql.trim()) ||
        splitSqlStatements(idx.sql).length !== 1)
    )
      throw new Error('An index must contain exactly one CREATE INDEX statement');
    const unique = idx.unique ? 'UNIQUE ' : '';
    const cols = idx.columns.map((c) => this.q(c)).join(', ');
    return {
      type: 'create_index',
      table: tableName,
      index: idx.name,
      sql: idx.sql ?? `CREATE ${unique}INDEX ${this.q(idx.name)} ON ${this.q(tableName)} (${cols})`,
    };
  }

  private q(name: string): string {
    return quoteId(name);
  }

  private colMap(cols: ColumnDef[]): Map<string, ColumnDef> {
    const m = new Map<string, ColumnDef>();
    for (const c of cols) m.set(c.name.toLowerCase(), c);
    return m;
  }

  private colEq(a: ColumnDef, b: ColumnDef): boolean {
    return (
      a.name.toLowerCase() === b.name.toLowerCase() &&
      a.type.toUpperCase() === b.type.toUpperCase() &&
      a.nullable === b.nullable &&
      a.primaryKey === b.primaryKey &&
      a.unique === b.unique &&
      a.autoIncrement === b.autoIncrement &&
      canonicalSql(sqlDefault(a) ?? 'NULL') === canonicalSql(sqlDefault(b) ?? 'NULL')
    );
  }

  private idxEq(a: IndexDef, b: IndexDef): boolean {
    if (a.sql || b.sql) return !!a.sql && !!b.sql && canonicalSql(a.sql) === canonicalSql(b.sql);
    if (a.unique !== b.unique) return false;
    if (a.columns.length !== b.columns.length) return false;
    for (let i = 0; i < a.columns.length; i++) {
      if (a.columns[i].toLowerCase() !== b.columns[i].toLowerCase()) return false;
    }
    return true;
  }

  private fkEq(a: FKDef, b: FKDef): boolean {
    if (a.columns.length !== b.columns.length) return false;
    for (let i = 0; i < a.columns.length; i++) {
      if (a.columns[i].toLowerCase() !== b.columns[i].toLowerCase()) return false;
    }
    if (a.refTable.toLowerCase() !== b.refTable.toLowerCase()) return false;
    if (a.refColumns.length !== b.refColumns.length) return false;
    for (let i = 0; i < a.refColumns.length; i++) {
      if (a.refColumns[i].toLowerCase() !== b.refColumns[i].toLowerCase()) return false;
    }
    if ((a.onDelete ?? 'no action') !== (b.onDelete ?? 'no action')) return false;
    if ((a.onUpdate ?? 'no action') !== (b.onUpdate ?? 'no action')) return false;
    return true;
  }
}
