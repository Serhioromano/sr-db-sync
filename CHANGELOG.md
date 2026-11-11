# Changelog

## [Unreleased]

### Fixed
- SQLite schema roundtrips now retain column/composite UNIQUE constraints, ordered
  composite primary keys, CHECK constraints, expression/partial/sorted indexes,
  and SQL string/expression defaults.
- Column changes rebuild tables rather than reporting success for skipped SQL.
  Rebuilds retain data, triggers, views and AUTOINCREMENT high-water marks.
- SQLite migrations acquire a write lock before introspection, apply one
  transaction, check foreign keys before commit, and roll back on errors.
- The programmatic API is bundled and exported at `sr-db-sync/api`.
- Current TypeScript/Bun types and optional interactive prompt values are checked.

### Added
- Adapter option `allowDestructive: false` refuses removed columns inside the
  transaction, for unattended deployment use.
- SQLite regression tests for real snapshot/restore, constraint enforcement,
  data preservation, failed upgrades and idempotence.

## [v1.0.23]

### Changed
- Now we support only `bun` runtime no others. It turned out to be a pain to support `npm` while using `Bun` object in code. And not to use it makes not sense.

## [v1.0.22]

### Added
- **Programmatic API** (`src/api.ts`) — importable functions `snash()` and `migrate()` for use in TypeScript/JavaScript code.
  - `snash(options)` — snapshot database schema to DBML file, returns `{ file, dbml }`.
  - `migrate(options)` — apply DBML schema to database, returns `{ plan, sql, summary, totalOps }`.
  - `createAdapter(engine)` — factory for creating adapter instances.
  - Re-exports: `parseDbml`, `generateDbml`, `parseRecordsFilter`, `DbsError`, and all core types (`SchemaIR`, `MigrationPlan`, etc.).
  - Options mirror CLI flags (`engine`, `dsn`, `file`, `prefix`, `recordsFilter`, `dryRun`).
  - Functions throw `DbsError` on failure — never call `process.exit()`.

## [v1.0.19]

### Added
- `--prefix` parameter for both `snash` and `migrate` commands.
  - **Snash:** Filters tables by prefix, strips prefix from table names (and FK refTable) in DBML output.
  - **Migrate:** Prepends prefix to table names (and FK refTable) from DBML before migration.
  - Interactive prompts for prefix in both snash and migrate flows.
  - Prefix saved to/loaded from `.dbs.json` profiles.
  - Prefix shown in confirmation summary.

### Changed
- `.pi/SYSTEM.md` — rewritten to be lean and essential: architecture summary, key files map, code conventions, test infra — everything an AI agent needs to orient itself in one read.

### Added
- `AI.md` — comprehensive documentation for AI agents: installation, all commands, flags, error codes, ANSI color scheme, output parsing strategies, and typical workflows.
