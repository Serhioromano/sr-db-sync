import type { ColumnDef } from '../core/types.js';

/** Split top-level SQL statements, respecting quoted strings and identifiers. */
export function splitSqlStatements(sql: string): string[] {
  const result: string[] = [];
  let start = 0,
    depth = 0,
    quote = '';
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (quote) {
      if (c === quote) {
        if (sql[i + 1] === quote) i++;
        else quote = '';
      }
    } else if (c === "'" || c === '"' || c === '`' || c === '[') {
      quote = c === '[' ? ']' : c;
    } else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if (c === ';' && depth === 0) {
      result.push(sql.slice(start, i).trim());
      start = i + 1;
    }
  }
  result.push(sql.slice(start).trim());
  return result.filter(Boolean);
}

/** Read balanced CHECK bodies without matching text inside SQL literals. */
export function readChecks(sql: string): string[] {
  const checks: string[] = [];
  let quote = '';
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    if (quote) {
      if (c === quote) {
        if (sql[i + 1] === quote) i++;
        else quote = '';
      }
      continue;
    }
    if (c === "'" || c === '"' || c === '`' || c === '[') {
      quote = c === '[' ? ']' : c;
      continue;
    }
    if (!/^CHECK\s*\(/i.test(sql.slice(i)) || /\w/.test(sql[i - 1] ?? '')) continue;
    const open = sql.indexOf('(', i);
    let depth = 1;
    let innerQuote = '';
    let end = open + 1;
    for (; end < sql.length && depth; end++) {
      const ch = sql[end];
      if (innerQuote) {
        if (ch === innerQuote) {
          if (sql[end + 1] === innerQuote) end++;
          else innerQuote = '';
        }
      } else if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
        innerQuote = ch === '[' ? ']' : ch;
      } else if (ch === '(') depth++;
      else if (ch === ')') depth--;
    }
    if (depth) throw new Error('Unbalanced CHECK constraint');
    checks.push(sql.slice(open + 1, end - 1).trim());
    i = end - 1;
  }
  return checks;
}

export function sqlDefault(col: ColumnDef): string | undefined {
  if (col.defaultValue === undefined) return undefined;
  if (col.defaultKind === 'string') return `'${col.defaultValue.replace(/'/g, "''")}'`;
  if (col.defaultKind === 'expression') return col.defaultValue;
  if (col.defaultValue.startsWith('`') && col.defaultValue.endsWith('`'))
    return col.defaultValue.slice(1, -1);
  return col.defaultValue;
}

export function quoteId(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

/** SQL whitespace is insignificant outside quoted literals/identifiers. */
export function canonicalSql(sql: string): string {
  const text = sql.trim().replace(/;$/, '');
  let result = '',
    quote = '',
    space = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      result += c;
      if (c === quote) {
        if (text[i + 1] === quote) result += text[++i];
        else quote = '';
      }
    } else if (/\s/.test(c)) space = true;
    else {
      if (space && result) result += ' ';
      space = false;
      result += c.toLowerCase();
      if (c === "'" || c === '"' || c === '`' || c === '[') quote = c === '[' ? ']' : c;
    }
  }
  return result;
}
