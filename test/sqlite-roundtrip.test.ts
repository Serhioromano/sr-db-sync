import { afterEach, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SqliteAdapter } from '../src/adapters/sqlite.js';
import { snashSnapshot } from '../src/core/snapper.js';
import { parseDbml } from '../src/parser/dbml-parser.js';

const directories: string[] = [];
afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

async function fixture(sql: string) {
  const directory = mkdtempSync(join(tmpdir(), 'dbs-roundtrip-'));
  directories.push(directory);
  const path = join(directory, 'source.sqlite');
  const db = new Database(path, { create: true });
  db.exec(`PRAGMA foreign_keys=ON; ${sql}`);
  const adapter = new SqliteAdapter();
  await adapter.connect(path);
  const file = join(directory, 'schema.dbml');
  await snashSnapshot(adapter, { file, prefix: '', engine: 'sqlite' });
  const source = readFileSync(file, 'utf8');
  return { db, adapter, source, target: parseDbml(source), directory };
}

test('schema snapshot restores composite keys, unique constraints, CHECK, defaults and partial expression indexes', async () => {
  const { db, adapter, target, source, directory } = await fixture(`
    CREATE TABLE users (id TEXT PRIMARY KEY, login TEXT NOT NULL UNIQUE, email TEXT, role TEXT CHECK(role IN ('teacher','student')), label TEXT NOT NULL DEFAULT '', quote TEXT DEFAULT 'it''s ok', created TEXT DEFAULT CURRENT_TIMESTAMP);
    CREATE UNIQUE INDEX user_email ON users(lower(email)) WHERE email IS NOT NULL;
    CREATE TABLE members (room TEXT NOT NULL, identity TEXT NOT NULL, session TEXT NOT NULL, PRIMARY KEY(room, identity), UNIQUE(room, session));
    CREATE TABLE messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, room TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0);
    CREATE UNIQUE INDEX one_pin ON messages(room) WHERE pinned=1;
    CREATE TABLE files (id TEXT PRIMARY KEY, message TEXT REFERENCES messages(id) ON DELETE CASCADE, data BLOB);
  `);
  const restoredPath = join(directory, 'restored.sqlite');
  const restored = new SqliteAdapter();
  await restored.connect(restoredPath, { createIfNotExists: true });
  try {
    expect(source).not.toContain('column_-2');
    expect(await adapter.migrateToSchema(target, { dryRun: true })).toEqual([]);
    await restored.migrateToSchema(target);
    expect(await restored.migrateToSchema(target)).toEqual([]);
    const copy = new Database(restoredPath);
    try {
      copy.exec(
        "PRAGMA foreign_keys=ON; INSERT INTO users (id,login,email,role) VALUES ('a','alice','Alice@example.com','teacher')",
      );
      expect(() => copy.exec("INSERT INTO users (id,login) VALUES ('b','alice')")).toThrow();
      expect(() =>
        copy.exec("INSERT INTO users (id,login,email) VALUES ('b','bob','ALICE@example.com')"),
      ).toThrow();
      expect(() =>
        copy.exec("INSERT INTO users (id,login,role) VALUES ('b','bob','other')"),
      ).toThrow();
      const row = copy.query('SELECT label, quote, created FROM users').get() as {
        label: string;
        quote: string;
        created: string;
      };
      expect(row.label).toBe('');
      expect(row.quote).toBe("it's ok");
      expect(row.created).toMatch(/^\d{4}-/);
      copy.exec(
        "INSERT INTO members VALUES ('r','a','s'); INSERT INTO messages(id,room) VALUES ('m1','r'),('m2','r'); INSERT INTO messages(id,room,pinned) VALUES ('m3','r',1)",
      );
      expect(() => copy.exec("INSERT INTO members VALUES ('r','a','another')")).toThrow();
      expect(() => copy.exec("INSERT INTO members VALUES ('r','b','s')")).toThrow();
      expect(() => copy.exec("INSERT INTO members VALUES (NULL,'b','s2')")).toThrow();
      expect(() => copy.exec("INSERT INTO messages(id,room,pinned) VALUES ('m4','r',1)")).toThrow();
      copy.exec(
        "INSERT INTO files VALUES ('f','m1',X'001122FF'); DELETE FROM messages WHERE id='m1'",
      );
      expect(copy.query('SELECT * FROM files').all()).toEqual([]);
    } finally {
      copy.close();
    }
  } finally {
    db.close();
    await adapter.disconnect();
    await restored.disconnect();
  }
});

test('rebuild preserves values, BLOBs, foreign keys, triggers, views and AUTOINCREMENT high-water mark', async () => {
  const { db, adapter, source } = await fixture(`
    CREATE TABLE messages (seq INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL DEFAULT 'before', data BLOB);
    CREATE TABLE files (id INTEGER PRIMARY KEY, message INTEGER REFERENCES messages(seq) ON DELETE CASCADE);
    CREATE TABLE audit (count INTEGER); INSERT INTO audit VALUES (0);
    CREATE TRIGGER changed AFTER UPDATE ON messages BEGIN UPDATE audit SET count=count+1; END;
    CREATE VIEW message_text AS SELECT text FROM messages;
    INSERT INTO messages(seq,text,data) VALUES (10,'kept',X'001122FF'),(100,'deleted',NULL);
    DELETE FROM messages WHERE seq=100;
    INSERT INTO files VALUES (1,10);
  `);
  const target = parseDbml(source.replace("default: 'before'", "default: 'after'"));
  try {
    const preview = await adapter.migrateToSchema(target, { dryRun: true });
    expect(preview.some((op) => op.type === 'rebuild')).toBe(true);
    expect((db.query('SELECT text FROM messages').get() as { text: string }).text).toBe('kept');
    await adapter.migrateToSchema(target);
    expect(await adapter.migrateToSchema(target)).toEqual([]);
    expect(db.query('PRAGMA foreign_key_check').all()).toEqual([]);
    expect(db.query('SELECT hex(data) AS bytes FROM messages').get()).toEqual({
      bytes: '001122FF',
    });
    db.exec('INSERT INTO messages DEFAULT VALUES');
    expect(db.query('SELECT seq,text FROM messages ORDER BY seq DESC LIMIT 1').get()).toEqual({
      seq: 101,
      text: 'after',
    });
    db.exec("UPDATE messages SET text='changed' WHERE seq=10");
    expect(db.query('SELECT count FROM audit').get()).toEqual({ count: 1 });
    expect(db.query("SELECT text FROM message_text WHERE text='changed'").get()).toEqual({
      text: 'changed',
    });
    db.exec('DELETE FROM messages WHERE seq=10');
    expect(db.query('SELECT * FROM files').all()).toEqual([]);
  } finally {
    db.close();
    await adapter.disconnect();
  }
});

test('failed CHECK upgrade rolls back every operation and restores foreign-key enforcement', async () => {
  const { db, adapter, source } = await fixture(
    'CREATE TABLE users (id INTEGER PRIMARY KEY, age INTEGER); INSERT INTO users VALUES (1,-1)',
  );
  const target = parseDbml(
    'Table added {\n id integer [pk]\n}\n' + source + '\n// @dbs:check:users:positive:age >= 0\n',
  );
  try {
    await expect(adapter.migrateToSchema(target)).rejects.toThrow();
    expect(await adapter.getTables()).toEqual(['users']);
    expect(db.query('SELECT * FROM users').get()).toEqual({ id: 1, age: -1 });
    expect(await adapter.migrateToSchema(parseDbml(source))).toEqual([]);
  } finally {
    db.close();
    await adapter.disconnect();
  }
});

test('foreign-key violations introduced by a rebuild roll back instead of committing', async () => {
  const { db, adapter, source } = await fixture(
    'CREATE TABLE parents(id INTEGER PRIMARY KEY); CREATE TABLE children(id INTEGER PRIMARY KEY, parent_id INTEGER); INSERT INTO children VALUES (1,99)',
  );
  try {
    await expect(
      adapter.migrateToSchema(parseDbml(source + '\nRef: children.parent_id > parents.id\n')),
    ).rejects.toThrow('foreign keys');
    expect(await adapter.getForeignKeys('children')).toEqual([]);
    expect(db.query('SELECT * FROM children').get()).toEqual({ id: 1, parent_id: 99 });
  } finally {
    db.close();
    await adapter.disconnect();
  }
});

test('refuses removed columns for unattended migrations without changing data', async () => {
  const { db, adapter } = await fixture(
    "CREATE TABLE users(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO users VALUES (1,'kept')",
  );
  try {
    const target = parseDbml('Table users {\n id integer [pk]\n}');
    await expect(adapter.migrateToSchema(target, { allowDestructive: false })).rejects.toThrow(
      'Refusing to remove columns',
    );
    expect(db.query('SELECT name FROM users').get()).toEqual({ name: 'kept' });
    await adapter.migrateToSchema(target, { allowDestructive: true });
    expect((await adapter.getColumns('users')).map((c) => c.name)).toEqual(['id']);
  } finally {
    db.close();
    await adapter.disconnect();
  }
});

test('rejects multi-statement raw index extensions', async () => {
  const { db, adapter, source } = await fixture('CREATE TABLE users(id INTEGER PRIMARY KEY)');
  try {
    const target = parseDbml(
      source + '\n// @dbs:raw:CREATE INDEX user_idx ON users(id); DROP TABLE users;\n',
    );
    await expect(adapter.migrateToSchema(target)).rejects.toThrow('Unsupported SQLite extension');
    expect(await adapter.getTables()).toEqual(['users']);
  } finally {
    db.close();
    await adapter.disconnect();
  }
});
