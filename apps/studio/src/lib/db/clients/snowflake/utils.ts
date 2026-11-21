import type { Connection, RowStatement, StatementOption, Column } from 'snowflake-sdk';
import _ from 'lodash';

export interface SnowflakeExecution {
  statement: RowStatement
  done: Promise<{ statement: RowStatement, rows: any[] }>
}

/**
 * Starts a statement and returns it right away (so it can be canceled) along
 * with a promise that settles once the statement finishes.
 */
export function startStatement(
  connection: Connection,
  options: Omit<StatementOption, 'complete'>
): SnowflakeExecution {
  let statement: RowStatement;
  const done = new Promise<{ statement: RowStatement, rows: any[] }>((resolve, reject) => {
    statement = connection.execute({
      ...options,
      complete: (err, stmt, rows) => {
        if (err) return reject(err);
        resolve({ statement: stmt as RowStatement, rows: rows ?? [] });
      },
    }) as RowStatement;
  });
  return { statement, done };
}

/** Escapes a value for a single-quoted Snowflake string literal. */
export function escapeSnowflakeString(value: unknown): string {
  return String(value).replaceAll('\\', '\\\\').replaceAll("'", "''");
}

export function quoteSnowflakeString(value: unknown): string {
  if (_.isNil(value)) return 'NULL';
  return `'${escapeSnowflakeString(value)}'`;
}

/**
 * Numbers are fetched as strings so values beyond the safe integer range keep
 * their precision. Values that survive a round trip through `Number` are
 * converted back so ordinary integers and floats stay numeric.
 */
export function normalizeNumber(value: any): any {
  if (typeof value !== 'string') return value;
  const n = Number(value);
  return Number.isFinite(n) && String(n) === value ? n : value;
}

export function numberColumnIndexes(columns: Column[] | undefined): number[] {
  if (!columns) return [];
  return columns.reduce((acc, c, idx) => {
    if (c.isNumber()) acc.push(idx);
    return acc;
  }, [] as number[]);
}

export function normalizeArrayRow(row: any[], numberIndexes: number[]): any[] {
  for (const idx of numberIndexes) {
    row[idx] = normalizeNumber(row[idx]);
  }
  return row;
}

export function normalizeObjectRow(row: Record<string, any>, numberNames: string[]): Record<string, any> {
  for (const name of numberNames) {
    if (name in row) row[name] = normalizeNumber(row[name]);
  }
  return row;
}

/** Split on commas that are not inside parentheses. */
function splitTopLevel(value: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of value) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      parts.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current);
  return parts.map((p) => p.trim()).filter((p) => !!p);
}

/**
 * Parses an INFORMATION_SCHEMA ARGUMENT_SIGNATURE such as
 * `(A NUMBER, B VARCHAR)` into name/type pairs.
 */
export function parseArgumentSignature(signature: string | null | undefined): { name: string, type: string }[] {
  if (!signature) return [];
  const inner = signature.trim().replace(/^\(/, '').replace(/\)$/, '');
  return splitTopLevel(inner).map((arg) => {
    const match = arg.match(/^("(?:[^"]|"")+"|\S+)\s+(.+)$/);
    if (!match) return { name: '', type: arg };
    return { name: match[1], type: match[2] };
  });
}

/** `(A NUMBER, B VARCHAR)` -> `(NUMBER, VARCHAR)`, the form GET_DDL expects. */
export function argumentTypesSignature(signature: string | null | undefined): string {
  return `(${parseArgumentSignature(signature).map((a) => a.type).join(', ')})`;
}

/** Turns INFORMATION_SCHEMA column type info into a readable type name. */
export function formatColumnType(row: Record<string, any>): string {
  const type = String(row.DATA_TYPE || '').toUpperCase();
  const length = row.CHARACTER_MAXIMUM_LENGTH;
  const precision = row.NUMERIC_PRECISION;
  const scale = row.NUMERIC_SCALE;
  if (type === 'TEXT') {
    return _.isNil(length) ? 'varchar' : `varchar(${length})`;
  }
  if (type === 'BINARY') {
    return _.isNil(length) ? 'binary' : `binary(${length})`;
  }
  if (type === 'NUMBER') {
    if (_.isNil(precision)) return 'number';
    return `number(${precision},${scale ?? 0})`;
  }
  return type.toLowerCase();
}

/** SHOW INDEXES returns its columns as text like `[A, B]`. */
export function parseShowColumnList(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (!value) return [];
  return String(value)
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .split(',')
    .map((c) => c.trim().replace(/^"(.*)"$/, '$1'))
    .filter((c) => !!c);
}

/** Accepts an account id, or a full `<account>.snowflakecomputing.com` host. */
export function normalizeAccount(account: string | undefined | null): string {
  if (!account) return account;
  return account
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/\.snowflakecomputing\.com$/i, '');
}
