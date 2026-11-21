import * as path from "path";
import * as os from "os";
import _ from "lodash";
import knexlib from "knex";
import type * as DuckDB from "@duckdb/node-api";
import { IdentifyResult } from "sql-query-identifier/lib/defines";
import rawLog from "@bksLogger";
import { TableKey } from "@shared/lib/dialects/models";
import { DuckDBData } from "@shared/lib/dialects/duckdb";
import { ChangeBuilderBase } from "@shared/lib/sql/change_builder/ChangeBuilderBase";
import { DuckDBChangeBuilder } from "@shared/lib/sql/change_builder/DuckDBChangeBuilder";
import { Client_DuckDB } from "@shared/lib/knex-duckdb";
import { loadDuckDB } from "@shared/lib/knex-duckdb/loadDuckDB";
import { createCancelablePromise } from "@/common/utils";
import { errors } from "@/lib/errors";
import {
  BeeCursor,
  BksField,
  BksFieldType,
  CancelableQuery,
  DatabaseEntity,
  DatabaseFilterOptions,
  ExtendedTableColumn,
  FilterOptions,
  NgQueryResult,
  OrderBy,
  PrimaryKeyColumn,
  Routine,
  SchemaFilterOptions,
  StreamResults,
  SupportedFeatures,
  TableChanges,
  TableColumn,
  TableFilter,
  TableIndex,
  TableOrView,
  TableProperties,
  TableResult,
  TableTrigger,
  TableUpdateResult,
} from "../models";
import { DatabaseElement, IDbConnectionDatabase } from "../types";
import { IDbConnectionServer } from "../backendTypes";
import { BasicDatabaseClient, BaseQueryResult, ExecutionContext, QueryLogOptions } from "./BasicDatabaseClient";
import {
  buildDeleteQueries,
  buildInsertQueries,
  buildSchemaFilter,
  buildSelectQueriesFromUpdates,
  buildSelectTopQuery as buildGenericSelectTopQuery,
  buildUpdateQueries,
  escapeString,
} from "./utils";
import { parseQuotedEnumValues } from "./enumParsers";
import { DuckDBBinaryTranscoder } from "../serialization/transcoders";

const log = rawLog.scope("duckdb");

const duckdbContext = {
  getExecutionContext(): ExecutionContext {
    return null;
  },
  logQuery(_query: string, _options: QueryLogOptions, _context: ExecutionContext): Promise<number | string> {
    return null;
  },
};

const MEMORY = ":memory:";
const DEFAULT_SCHEMA = "main";

export interface DuckDBResultColumn {
  name: string;
  type: string;
}

export interface DuckDBQueryResult extends BaseQueryResult {
  columns: DuckDBResultColumn[];
  rows: any[][] | Record<string, any>[];
  arrayMode: boolean;
  rowsChanged: number;
  statementType: string;
  returnsRows: boolean;
}

export function wrapIdentifier(value: string): string {
  if (value === "*") return value;
  if (_.isNil(value)) return value;
  return `"${String(value).replace(/"/g, '""')}"`;
}

function wrapTable(table: string, schema?: string): string {
  return schema ? `${wrapIdentifier(schema)}.${wrapIdentifier(table)}` : wrapIdentifier(table);
}

function isBinaryLike(value: unknown): value is Uint8Array {
  return Buffer.isBuffer(value) || value instanceof Uint8Array;
}

function blobLiteral(bytes: Uint8Array): string {
  const hex = Buffer.from(bytes).toString("hex").toUpperCase();
  return `'${hex.replace(/(..)/g, "\\x$1")}'::BLOB`;
}

/** Render a JS value as a DuckDB SQL literal. */
export function duckdbLiteral(value: any): string {
  if (_.isNil(value)) return "NULL";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (value instanceof Date) return `'${value.toISOString()}'`;
  if (isBinaryLike(value)) return blobLiteral(value);
  if (typeof value === "object") {
    if (isBinaryLike(value.bytes)) return blobLiteral(value.bytes);
    if (typeof value.toSQL === "function") return value.toSQL();
    return `'${JSON.stringify(value).replace(/'/g, "''")}'`;
  }
  return `'${String(value).replace(/'/g, "''")}'`;
}

/**
 * Replace `?` placeholders that sit outside of quoted strings and
 * identifiers with SQL literals, for showing a parameterised query as text.
 */
export function inlineParams(query: string, params: any[] = []): string {
  if (!params?.length) return query;
  let result = "";
  let quote: string | null = null;
  let index = 0;
  for (let i = 0; i < query.length; i++) {
    const ch = query[i];
    if (quote) {
      result += ch;
      if (ch === quote) {
        if (query[i + 1] === quote) {
          result += query[++i];
        } else {
          quote = null;
        }
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      result += ch;
    } else if (ch === "?" && index < params.length) {
      result += duckdbLiteral(params[index++]);
    } else {
      result += ch;
    }
  }
  return result;
}

/**
 * Build the SELECT (and COUNT) used by the table view. Every selected column
 * is quoted like any other identifier, `*` is left alone.
 */
export function buildSelectTopQuery(
  table: string,
  offset: number,
  limit: number,
  orderBy: OrderBy[],
  filters: string | TableFilter[],
  schema?: string,
  countTitle = "total",
  columns: any[] = [],
  selects: string[] = ["*"]
): { query: string; countQuery: string; params: any[] } {
  const selected = selects?.length ? selects : ["*"];
  return buildGenericSelectTopQuery(
    table,
    offset,
    limit,
    orderBy,
    filters,
    countTitle,
    columns || [],
    selected,
    schema,
    wrapIdentifier
  );
}

/**
 * DuckDB's `expressions` column on duckdb_indexes() is the text form of a
 * list, e.g. `[a, '((b + c))']`. Split it on top-level commas and unquote.
 */
export function parseIndexExpressions(expressions: string | null): string[] {
  if (!expressions) return [];
  const body = expressions.trim().replace(/^\[/, "").replace(/\]$/, "");
  const parts: string[] = [];
  let current = "";
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      current += ch;
      if (ch === quote) {
        if (body[i + 1] === quote) {
          current += body[++i];
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
    } else if (ch === "(" || ch === "[") {
      depth++;
      current += ch;
    } else if (ch === ")" || ch === "]") {
      depth--;
      current += ch;
    } else if (ch === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());

  return parts.map((part) => {
    const single = /^'(.*)'$/s.exec(part);
    if (single) return single[1].replace(/''/g, "'");
    const double = /^"(.*)"$/s.exec(part);
    if (double) return double[1].replace(/""/g, '"');
    return part;
  });
}

// One DuckDB instance per database file, shared by every client in this
// process: a file can only be opened read-write by a single instance.
interface SharedInstance {
  instance: DuckDB.DuckDBInstance;
  refs: number;
}
const sharedInstances = new Map<string, Promise<SharedInstance>>();

function instanceKey(databasePath: string) {
  return databasePath === MEMORY ? null : path.resolve(databasePath);
}

async function acquireInstance(databasePath: string): Promise<SharedInstance> {
  const duck = loadDuckDB();
  const key = instanceKey(databasePath);
  if (!key) {
    // every in-memory connection is its own database
    return { instance: await duck.DuckDBInstance.create(MEMORY), refs: 1 };
  }
  let pending = sharedInstances.get(key);
  if (!pending) {
    pending = duck.DuckDBInstance.create(key).then((instance) => ({ instance, refs: 0 }));
    sharedInstances.set(key, pending);
    pending.catch(() => sharedInstances.delete(key));
  }
  const shared = await pending;
  shared.refs++;
  return shared;
}

function releaseInstance(databasePath: string, shared: SharedInstance) {
  shared.refs--;
  if (shared.refs > 0) return;
  const key = instanceKey(databasePath);
  if (key) sharedInstances.delete(key);
  try {
    shared.instance.closeSync();
  } catch (e) {
    log.warn("Error closing duckdb instance", e);
  }
}

function plainValue(value: any, keepBlob: boolean): any {
  if (value === null || value === undefined) return value;
  const type = typeof value;
  if (type !== "object") return value;
  if (isBinaryLike(value)) return value;
  const { DuckDBBlobValue } = loadDuckDB();
  if (value instanceof DuckDBBlobValue) {
    return keepBlob ? value : Buffer.from(value.bytes);
  }
  return value.toString();
}

function columnTypeName(type: DuckDB.DuckDBType): string {
  return type?.alias ?? type?.toString() ?? "UNKNOWN";
}

const BINARY_TYPES = ["BLOB", "BYTEA", "BINARY", "VARBINARY"];

function bksTypeFor(dataType: string | null | undefined): BksFieldType {
  return BINARY_TYPES.includes((dataType || "").toUpperCase()) ? "BINARY" : "UNKNOWN";
}

/** Streams rows from a dedicated connection so the export can run alongside other queries. */
export class DuckDBCursor extends BeeCursor {
  private connection: DuckDB.DuckDBConnection;
  private result: DuckDB.DuckDBResult;
  private buffer: any[][] = [];
  private done = false;
  private _columns: TableColumn[] | null = null;

  constructor(
    private connect: () => Promise<DuckDB.DuckDBConnection>,
    private query: string,
    private params: any[],
    chunkSize: number
  ) {
    super(chunkSize);
  }

  get columns(): TableColumn[] | null {
    return this._columns;
  }

  async start(): Promise<void> {
    this.connection = await this.connect();
    this.result = await this.connection.stream(this.query, this.params?.length ? this.params : undefined);
    const names = this.result.columnNames();
    const types = this.result.columnTypes();
    this._columns = names.map((name, idx) => ({ columnName: name, dataType: columnTypeName(types[idx]) }));
  }

  async read(): Promise<any[][]> {
    while (!this.done && this.buffer.length < this.chunkSize) {
      const chunk = await this.result.fetchChunk();
      if (!chunk || chunk.rowCount === 0) {
        this.done = true;
        break;
      }
      const rows = chunk.getRows().map((row) => row.map((v) => plainValue(v, false)));
      this.buffer.push(...rows);
    }
    return this.buffer.splice(0, this.chunkSize);
  }

  async cancel(): Promise<void> {
    this.done = true;
    this.buffer = [];
    if (this.connection) {
      try {
        this.connection.interrupt();
      } catch {
        // nothing running
      }
      this.connection.closeSync();
      this.connection = null;
    }
  }
}

// knex borrows the client's DuckDB connection, so it must never close it.
class BorrowedConnectionDuckDBKnex extends (Client_DuckDB as any) {
  async destroyRawConnection(_connection: unknown) {
    // the connection belongs to DuckDBClient
  }
}

// A knex instance that only builds SQL, used before a connection exists.
const builderKnex = knexlib({ client: Client_DuckDB as any, useNullAsDefault: true });

export class DuckDBClient extends BasicDatabaseClient<DuckDBQueryResult> {
  databasePath: string;
  instance: SharedInstance;
  connection: DuckDB.DuckDBConnection;
  transcoders = [DuckDBBinaryTranscoder];
  private versionInfo: string;
  private _defaultSchema = DEFAULT_SCHEMA;

  constructor(server: IDbConnectionServer, database: IDbConnectionDatabase) {
    super(builderKnex, duckdbContext, server, database);
    this.dialect = "psql";
    this.readOnlyMode = server?.config?.readOnlyMode || false;
    this.databasePath = _.isEmpty(database?.database) ? MEMORY : database.database;
    this.createUpsertFunc = this.createUpsertSQL.bind(this);
  }

  // ********************************************************************
  // Connection
  // ********************************************************************

  async connect(): Promise<void> {
    await super.connect();

    this.instance = await acquireInstance(this.databasePath);
    try {
      this.connection = await this.instance.instance.connect();
    } catch (e) {
      releaseInstance(this.databasePath, this.instance);
      this.instance = null;
      throw e;
    }

    this.knex = knexlib({
      client: BorrowedConnectionDuckDBKnex as any,
      connection: { connectionInstance: this.connection } as any,
      pool: { min: 1, max: 1 },
      useNullAsDefault: true,
    });

    const result = await this.driverExecuteSingle(
      "SELECT version() AS version, current_schema() AS schema",
      { overrideReadonly: true }
    );
    const row = result.rows[0] as Record<string, any>;
    this.versionInfo = row?.version;
    this._defaultSchema = row?.schema || DEFAULT_SCHEMA;
  }

  async disconnect(): Promise<void> {
    this.database.connecting = false;
    const knex = this.knex;
    this.knex = builderKnex;
    if (knex && knex !== builderKnex) {
      try {
        await knex.destroy();
      } catch (e) {
        log.warn("Error destroying duckdb knex pool", e);
      }
    }
    if (this.connection) {
      try {
        this.connection.closeSync();
      } catch (e) {
        log.warn("Error closing duckdb connection", e);
      }
      this.connection = null;
    }
    if (this.instance) {
      releaseInstance(this.databasePath, this.instance);
      this.instance = null;
    }
    await this.connector.disconnect();
  }

  private async newConnection(): Promise<DuckDB.DuckDBConnection> {
    if (!this.instance) throw new Error("DuckDB is not connected");
    return await this.instance.instance.connect();
  }

  // ********************************************************************
  // Metadata
  // ********************************************************************

  async versionString(): Promise<string> {
    return this.versionInfo;
  }

  async defaultSchema(): Promise<string> {
    return this._defaultSchema;
  }

  getBuilder(table: string, schema?: string): ChangeBuilderBase {
    return new DuckDBChangeBuilder(table, schema || this._defaultSchema);
  }

  async supportedFeatures(): Promise<SupportedFeatures> {
    return {
      customRoutines: false,
      comments: true,
      properties: true,
      partitions: false,
      editPartitions: false,
      backups: false,
      backDirFormat: false,
      restore: false,
      indexNullsNotDistinct: false,
      transactions: true,
      filterTypes: ["standard"],
    };
  }

  wrapIdentifier(value: string): string {
    return wrapIdentifier(value);
  }

  private schemaOrDefault(schema?: string) {
    return schema || this._defaultSchema;
  }

  private literal(value: string) {
    return `'${escapeString(value)}'`;
  }

  async listDatabases(_filter?: DatabaseFilterOptions): Promise<string[]> {
    const { rows } = await this.metaQuery(`
      SELECT database_name FROM duckdb_databases()
      WHERE NOT internal
      ORDER BY database_name
    `);
    return rows.map((r) => r.database_name);
  }

  async listSchemas(filter?: SchemaFilterOptions): Promise<string[]> {
    const schemaFilter = buildSchemaFilter(filter, "schema_name");
    const { rows } = await this.metaQuery(`
      SELECT DISTINCT schema_name FROM duckdb_schemas()
      WHERE database_name = current_database()
        AND schema_name NOT IN ('information_schema', 'pg_catalog')
        ${schemaFilter ? `AND ${schemaFilter}` : ""}
      ORDER BY schema_name
    `);
    return rows.map((r) => r.schema_name);
  }

  async listTables(filter?: FilterOptions): Promise<TableOrView[]> {
    const schemaFilter = buildSchemaFilter(filter, "schema_name");
    const { rows } = await this.metaQuery(`
      SELECT schema_name, table_name FROM duckdb_tables()
      WHERE database_name = current_database()
        AND NOT internal
        ${schemaFilter ? `AND ${schemaFilter}` : ""}
      ORDER BY schema_name, table_name
    `);
    return rows.map((r) => ({ schema: r.schema_name, name: r.table_name, entityType: "table" }));
  }

  async listViews(filter?: FilterOptions): Promise<TableOrView[]> {
    const schemaFilter = buildSchemaFilter(filter, "schema_name");
    const { rows } = await this.metaQuery(`
      SELECT schema_name, view_name FROM duckdb_views()
      WHERE database_name = current_database()
        AND NOT internal
        ${schemaFilter ? `AND ${schemaFilter}` : ""}
      ORDER BY schema_name, view_name
    `);
    return rows.map((r) => ({ schema: r.schema_name, name: r.view_name, entityType: "view" }));
  }

  async listMaterializedViews(_filter?: FilterOptions): Promise<TableOrView[]> {
    return [];
  }

  async listMaterializedViewColumns(_table: string, _schema?: string): Promise<TableColumn[]> {
    return [];
  }

  async listRoutines(filter?: FilterOptions): Promise<Routine[]> {
    const schemaFilter = buildSchemaFilter(filter, "schema_name");
    const { rows } = await this.metaQuery(`
      SELECT schema_name, function_name, function_type, parameters, return_type
      FROM duckdb_functions()
      WHERE database_name = current_database()
        AND NOT internal
        AND function_type IN ('macro', 'table_macro')
        ${schemaFilter ? `AND ${schemaFilter}` : ""}
      ORDER BY schema_name, function_name
    `);
    return rows.map((r, idx) => ({
      id: `${r.schema_name}.${r.function_name}.${idx}`,
      schema: r.schema_name,
      name: r.function_name,
      entityType: "routine",
      type: "function",
      returnType: r.function_type === "table_macro" ? "TABLE" : (r.return_type || ""),
      routineParams: (r.parameters || []).map((p: string) => ({ name: p, type: "", length: null })),
    }));
  }

  async getRoutineCreateScript(routine: string, _type: string, schema?: string): Promise<string[]> {
    const { rows } = await this.metaQuery(`
      SELECT schema_name, function_name, function_type, parameters, macro_definition
      FROM duckdb_functions()
      WHERE database_name = current_database()
        AND schema_name = ${this.literal(this.schemaOrDefault(schema))}
        AND function_name = ${this.literal(routine)}
        AND function_type IN ('macro', 'table_macro')
    `);
    return rows.map((r) => {
      const params = (r.parameters || []).join(", ");
      const table = r.function_type === "table_macro" ? "TABLE " : "";
      return `CREATE MACRO ${wrapTable(r.function_name, r.schema_name)}(${params}) AS ${table}${r.macro_definition};`;
    });
  }

  async listTableColumns(table?: string, schema?: string): Promise<ExtendedTableColumn[]> {
    const clauses = ["database_name = current_database()"];
    if (table) {
      clauses.push(`table_name = ${this.literal(table)}`);
      clauses.push(`schema_name = ${this.literal(this.schemaOrDefault(schema))}`);
    } else if (schema) {
      clauses.push(`schema_name = ${this.literal(schema)}`);
    }
    const { rows } = await this.metaQuery(`
      SELECT schema_name, table_name, column_name, column_index, data_type,
             column_default, is_nullable, comment
      FROM duckdb_columns()
      WHERE ${clauses.join(" AND ")}
      ORDER BY schema_name, table_name, column_index
    `);
    return rows.map((row) => {
      const defaultValue = row.column_default;
      const enumValues = parseQuotedEnumValues(row.data_type);
      return {
        schemaName: row.schema_name,
        tableName: row.table_name,
        columnName: row.column_name,
        dataType: row.data_type,
        ordinalPosition: Number(row.column_index),
        nullable: !!row.is_nullable,
        defaultValue,
        hasDefault: !_.isNil(defaultValue),
        generated: false,
        comment: row.comment ?? null,
        bksField: this.parseTableColumn({ column_name: row.column_name, data_type: row.data_type }),
        ...(enumValues ? { enumValues } : {}),
      } as ExtendedTableColumn;
    });
  }

  async listTableTriggers(_table: string, _schema?: string): Promise<TableTrigger[]> {
    return [];
  }

  async listTableIndexes(table: string, schema?: string): Promise<TableIndex[]> {
    const schemaName = this.schemaOrDefault(schema);
    const where = `
      database_name = current_database()
      AND schema_name = ${this.literal(schemaName)}
      AND table_name = ${this.literal(table)}
    `;
    const [indexes, constraints] = await Promise.all([
      this.metaQuery(`
        SELECT index_name, is_unique, is_primary, expressions
        FROM duckdb_indexes()
        WHERE ${where}
        ORDER BY index_name
      `),
      this.metaQuery(`
        SELECT constraint_name, constraint_type, constraint_index, constraint_column_names
        FROM duckdb_constraints()
        WHERE ${where}
          AND constraint_type IN ('PRIMARY KEY', 'UNIQUE')
        ORDER BY constraint_index
      `),
    ]);

    const result: TableIndex[] = indexes.rows.map((row) => ({
      id: row.index_name,
      name: row.index_name,
      table,
      schema: schemaName,
      unique: !!row.is_unique,
      primary: !!row.is_primary,
      columns: parseIndexExpressions(row.expressions).map((name) => ({ name })),
    }));

    constraints.rows.forEach((row) => {
      const columns = (row.constraint_column_names || []).map((name: string) => ({ name }));
      result.push({
        id: row.constraint_name,
        name: row.constraint_name,
        table,
        schema: schemaName,
        unique: true,
        primary: row.constraint_type === "PRIMARY KEY",
        columns,
      });
    });

    return result;
  }

  async getTableReferences(table: string, schema?: string): Promise<string[]> {
    const keys = await this.getOutgoingKeys(table, schema);
    return _.uniq(keys.map((k) => k.toTable));
  }

  private foreignKeySql(where: string) {
    return `
      SELECT
        constraint_name,
        schema_name AS from_schema,
        table_name AS from_table,
        unnest(constraint_column_names) AS from_column,
        schema_name AS to_schema,
        referenced_table AS to_table,
        unnest(referenced_column_names) AS to_column,
        generate_subscripts(constraint_column_names, 1) AS ordinal_position
      FROM duckdb_constraints()
      WHERE database_name = current_database()
        AND constraint_type = 'FOREIGN KEY'
        AND ${where}
      ORDER BY table_name, constraint_index, ordinal_position
    `;
  }

  async getOutgoingKeys(table: string, schema?: string): Promise<TableKey[]> {
    const { rows } = await this.metaQuery(this.foreignKeySql(`
      schema_name = ${this.literal(this.schemaOrDefault(schema))}
      AND table_name = ${this.literal(table)}
    `));
    return this.parseForeignKeys(rows);
  }

  async getIncomingKeys(table: string, schema?: string): Promise<TableKey[]> {
    const { rows } = await this.metaQuery(this.foreignKeySql(`
      schema_name = ${this.literal(this.schemaOrDefault(schema))}
      AND referenced_table = ${this.literal(table)}
    `));
    return this.parseForeignKeys(rows);
  }

  async getPrimaryKeys(table: string, schema?: string): Promise<PrimaryKeyColumn[]> {
    const { rows } = await this.metaQuery(`
      SELECT unnest(constraint_column_names) AS column_name,
             generate_subscripts(constraint_column_names, 1) AS position
      FROM duckdb_constraints()
      WHERE database_name = current_database()
        AND constraint_type = 'PRIMARY KEY'
        AND schema_name = ${this.literal(this.schemaOrDefault(schema))}
        AND table_name = ${this.literal(table)}
      ORDER BY position
    `);
    return rows.map((r) => ({ columnName: r.column_name, position: Number(r.position) }));
  }

  async getPrimaryKey(table: string, schema?: string): Promise<string | null> {
    const keys = await this.getPrimaryKeys(table, schema);
    return keys.length === 1 ? keys[0].columnName : null;
  }

  async getTableProperties(table: string, schema?: string): Promise<TableProperties> {
    const schemaName = this.schemaOrDefault(schema);
    const [info, indexes, relations] = await Promise.all([
      this.metaQuery(`
        SELECT comment, estimated_size FROM duckdb_tables()
        WHERE database_name = current_database()
          AND schema_name = ${this.literal(schemaName)}
          AND table_name = ${this.literal(table)}
      `),
      this.listTableIndexes(table, schemaName),
      this.getTableKeys(table, schemaName),
    ]);
    const row = info.rows[0];
    return {
      description: row?.comment ?? null,
      size: _.isNil(row?.estimated_size) ? undefined : Number(row.estimated_size),
      indexes,
      relations,
      triggers: [],
      partitions: [],
    };
  }

  async getTableCreateScript(table: string, schema?: string): Promise<string> {
    const { rows } = await this.metaQuery(`
      SELECT sql FROM duckdb_tables()
      WHERE database_name = current_database()
        AND schema_name = ${this.literal(this.schemaOrDefault(schema))}
        AND table_name = ${this.literal(table)}
    `);
    return rows[0]?.sql;
  }

  async getViewCreateScript(view: string, schema?: string): Promise<string[]> {
    const { rows } = await this.metaQuery(`
      SELECT sql FROM duckdb_views()
      WHERE database_name = current_database()
        AND schema_name = ${this.literal(this.schemaOrDefault(schema))}
        AND view_name = ${this.literal(view)}
    `);
    return rows.map((r) => r.sql);
  }

  async getQuerySelectTop(table: string, limit: number, schema?: string): Promise<string> {
    return `SELECT * FROM ${wrapTable(table, this.schemaOrDefault(schema))} LIMIT ${limit}`;
  }

  // ********************************************************************
  // Queries
  // ********************************************************************

  async query(queryText: string, _tabId?: number, _options?: any): Promise<CancelableQuery> {
    const cancelable = createCancelablePromise(errors.CANCELED_BY_USER);
    let running = false;

    return {
      execute: async (): Promise<NgQueryResult[]> => {
        running = true;
        try {
          const data = await Promise.race([
            cancelable.wait(),
            this.executeQuery(queryText, { arrayMode: true }),
          ]);
          return data || [];
        } catch (err) {
          if (cancelable.canceled) {
            err.sqlectronError = "CANCELED_BY_USER";
          }
          throw err;
        } finally {
          running = false;
          cancelable.discard();
        }
      },
      cancel: async (): Promise<void> => {
        if (!running) {
          throw new Error("Query not ready to be canceled");
        }
        this.connection?.interrupt();
        cancelable.cancel();
      },
    };
  }

  async executeQuery(queryText: string, options: any = {}): Promise<NgQueryResult[]> {
    const arrayMode = !!options?.arrayMode;
    const results = await this.driverExecuteMultiple(queryText, { ...options, arrayMode });
    const commands = this.identifyCommands(queryText);

    return results.map((result, idx) => {
      const command: IdentifyResult = commands[idx];
      const fields = result.columns.map((column, i) => ({
        id: arrayMode ? `c${i}` : column.name,
        name: column.name,
        type: column.type,
      }));
      const rows = result.rows.map((row: any) => {
        if (arrayMode) {
          const obj: Record<string, any> = {};
          (row as any[]).forEach((value, i) => {
            obj[`c${i}`] = plainValue(value, false);
          });
          return obj;
        }
        return _.mapValues(row, (value) => plainValue(value, false));
      });
      const isModification = !result.returnsRows;
      return {
        command: command?.type || result.statementType,
        text: command?.text,
        rows,
        fields,
        rowCount: rows.length,
        affectedRows: isModification ? result.rowsChanged : undefined,
      };
    });
  }

  async executeCommand(commandText: string): Promise<NgQueryResult[]> {
    return await this.executeQuery(commandText);
  }

  async queryStream(query: string, chunkSize: number): Promise<StreamResults> {
    return {
      cursor: new DuckDBCursor(() => this.newConnection(), query, [], chunkSize),
    };
  }

  async getTableLength(table: string, schema?: string): Promise<number> {
    const { countQuery, params } = buildSelectTopQuery(table, null, null, [], [], this.schemaOrDefault(schema));
    const { rows } = await this.driverExecuteSingle(countQuery, { params, overrideReadonly: true });
    return Number((rows[0] as any)?.total ?? 0);
  }

  async selectTop(
    table: string,
    offset?: number,
    limit?: number,
    orderBy?: OrderBy[],
    filters?: string | TableFilter[],
    schema?: string,
    selects?: string[]
  ): Promise<TableResult> {
    const columns = await this.listTableColumns(table, schema);
    const { query, params } = buildSelectTopQuery(
      table, offset, limit, orderBy, filters, this.schemaOrDefault(schema), "total", columns, selects
    );
    const result = await this.driverExecuteSingle(query, { params });
    const fields = this.parseQueryResultColumns(result);
    const rows = await this.serializeQueryResult(result, fields);
    return { result: rows, fields };
  }

  async selectTopSql(
    table: string,
    offset: number,
    limit: number,
    orderBy: OrderBy[],
    filters: string | TableFilter[],
    schema?: string,
    selects?: string[]
  ): Promise<string> {
    const { query, params } = buildSelectTopQuery(
      table, offset, limit, orderBy, filters, this.schemaOrDefault(schema), "total", [], selects
    );
    return inlineParams(query, params);
  }

  async selectTopStream(
    table: string,
    orderBy: OrderBy[],
    filters: string | TableFilter[],
    chunkSize: number,
    schema?: string
  ): Promise<StreamResults> {
    const schemaName = this.schemaOrDefault(schema);
    const columns = await this.listTableColumns(table, schemaName);
    const { query, countQuery, params } = buildSelectTopQuery(
      table, null, null, orderBy, filters, schemaName, "total", columns
    );
    const count = await this.driverExecuteSingle(countQuery, { params, overrideReadonly: true });
    return {
      totalRows: Number((count.rows[0] as any)?.total ?? 0),
      columns,
      cursor: new DuckDBCursor(() => this.newConnection(), query, params, chunkSize),
    };
  }

  // ********************************************************************
  // Changes
  // ********************************************************************

  async executeApplyChanges(changes: TableChanges): Promise<TableUpdateResult[]> {
    let results: TableUpdateResult[] = [];
    const connection = await this.newConnection();
    const options = { connection };
    try {
      await this.driverExecuteSingle("BEGIN TRANSACTION", options);
      try {
        for (const sql of buildInsertQueries(this.knex, changes.inserts || [])) {
          await this.driverExecuteSingle(sql, options);
        }
        if (changes.updates?.length) {
          for (const sql of buildUpdateQueries(this.knex, changes.updates)) {
            await this.driverExecuteSingle(sql, options);
          }
          for (const sql of buildSelectQueriesFromUpdates(this.knex, changes.updates)) {
            const result = await this.driverExecuteSingle(sql, options);
            const fields = this.parseQueryResultColumns(result);
            const rows = await this.serializeQueryResult(result, fields);
            if (rows[0]) results.push(rows[0]);
          }
        }
        for (const sql of buildDeleteQueries(this.knex, changes.deletes || [])) {
          await this.driverExecuteSingle(sql, options);
        }
        await this.driverExecuteSingle("COMMIT", options);
      } catch (ex) {
        log.error("applyChanges failed, rolling back", ex);
        results = [];
        await this.driverExecuteSingle("ROLLBACK", options).catch((e) => log.warn(e));
        throw ex;
      }
    } finally {
      connection.closeSync();
    }
    return results;
  }

  protected createUpsertSQL(entity: DatabaseEntity, data: Record<string, any>[]): string {
    const columns = Object.keys(data[0] || {});
    const values = data
      .map((row) => `(${columns.map((c) => duckdbLiteral(row[c])).join(", ")})`)
      .join(", ");
    return `INSERT OR REPLACE INTO ${wrapTable(entity.name, entity.schema)} (${columns.map(wrapIdentifier).join(", ")}) VALUES ${values}`;
  }

  async setTableDescription(table: string, description: string, schema?: string): Promise<string> {
    await this.driverExecuteSingle(
      `COMMENT ON TABLE ${wrapTable(table, this.schemaOrDefault(schema))} IS ${description ? this.literal(description) : "NULL"}`
    );
    const props = await this.getTableProperties(table, schema);
    return props.description;
  }

  async setElementNameSql(elementName: string, newElementName: string, typeOfElement: DatabaseElement, schema?: string): Promise<string> {
    const target = wrapTable(elementName, this.schemaOrDefault(schema));
    const newName = wrapIdentifier(newElementName);
    switch (typeOfElement) {
      case DatabaseElement.TABLE:
        return `ALTER TABLE ${target} RENAME TO ${newName};`;
      case DatabaseElement.VIEW:
        return `ALTER VIEW ${target} RENAME TO ${newName};`;
      default:
        return "";
    }
  }

  async dropElement(elementName: string, typeOfElement: DatabaseElement, schema?: string): Promise<void> {
    const target = typeOfElement === DatabaseElement.SCHEMA || typeOfElement === DatabaseElement.DATABASE
      ? wrapIdentifier(elementName)
      : wrapTable(elementName, this.schemaOrDefault(schema));
    const kind = typeOfElement === DatabaseElement.DATABASE ? "DATABASE" : DuckDBData.wrapLiteral(typeOfElement);
    if (typeOfElement === DatabaseElement.DATABASE) {
      await this.driverExecuteSingle(`DETACH DATABASE ${target}`);
      return;
    }
    await this.driverExecuteSingle(`DROP ${kind} ${target}`);
  }

  async truncateElementSql(elementName: string, typeOfElement: DatabaseElement, schema?: string): Promise<string> {
    if (typeOfElement !== DatabaseElement.TABLE) return "";
    return `TRUNCATE TABLE ${wrapTable(elementName, this.schemaOrDefault(schema))}`;
  }

  async truncateAllTables(schema?: string): Promise<void> {
    const tables = await this.listTables({ schema: this.schemaOrDefault(schema) });
    if (!tables.length) return;
    const sql = tables.map((t) => `TRUNCATE TABLE ${wrapTable(t.name, t.schema)};`).join("\n");
    await this.driverExecuteMultiple(sql);
  }

  async duplicateTableSql(tableName: string, duplicateTableName: string, schema?: string): Promise<string> {
    const schemaName = this.schemaOrDefault(schema);
    return `CREATE TABLE ${wrapTable(duplicateTableName, schemaName)} AS SELECT * FROM ${wrapTable(tableName, schemaName)};`;
  }

  async duplicateTable(tableName: string, duplicateTableName: string, schema?: string): Promise<void> {
    await this.driverExecuteSingle(await this.duplicateTableSql(tableName, duplicateTableName, schema));
  }

  async listCharsets(): Promise<string[]> {
    return [];
  }

  async getDefaultCharset(): Promise<string> {
    return null;
  }

  async listCollations(_charset: string): Promise<string[]> {
    return [];
  }

  async createDatabase(databaseName: string, _charset: string, _collation: string): Promise<string> {
    const dir = this.databasePath === MEMORY ? os.tmpdir() : path.dirname(this.databasePath);
    const dbPath = path.join(dir, `${databaseName}.duckdb`);
    const instance = await loadDuckDB().DuckDBInstance.create(dbPath);
    instance.closeSync();
    return dbPath;
  }

  async createDatabaseSQL(): Promise<string> {
    throw new Error("DuckDB databases are files; create one from the connection screen.");
  }

  // ********************************************************************
  // Import
  // ********************************************************************

  protected async runWithConnection<T>(child: (c: any) => Promise<T>): Promise<T> {
    const connection = await this.newConnection();
    try {
      return await child(connection);
    } finally {
      connection.closeSync();
    }
  }

  async importBeginCommand(_table: TableOrView, { executeOptions }: any): Promise<any> {
    return this.rawExecuteQuery("BEGIN TRANSACTION", executeOptions);
  }

  async importTruncateCommand(table: TableOrView, { executeOptions }: any): Promise<any> {
    return this.rawExecuteQuery(`DELETE FROM ${wrapTable(table.name, this.schemaOrDefault(table.schema))}`, executeOptions);
  }

  async importLineReadCommand(_table: TableOrView, sqlString: string | string[], { executeOptions }: any): Promise<any> {
    const sql = _.isArray(sqlString) ? sqlString.join(";") : sqlString;
    return this.rawExecuteQuery(sql, { ...executeOptions, multiple: true });
  }

  async importCommitCommand(_table: TableOrView, { executeOptions }: any): Promise<any> {
    return this.rawExecuteQuery("COMMIT", executeOptions);
  }

  async importRollbackCommand(_table: TableOrView, { executeOptions }: any): Promise<any> {
    return this.rawExecuteQuery("ROLLBACK", executeOptions).catch((e) => log.warn(e));
  }

  // ********************************************************************
  // Driver
  // ********************************************************************

  /** Run catalog queries, returning plain JS values (lists become arrays). */
  private async metaQuery(sql: string): Promise<{ rows: Record<string, any>[] }> {
    const connection = this.connection;
    if (!connection) throw new Error("DuckDB is not connected");
    const logOptions: QueryLogOptions = { options: {}, status: "completed" };
    try {
      const result = await connection.run(sql);
      return { rows: await result.getRowObjectsJS() };
    } catch (e) {
      logOptions.status = "failed";
      logOptions.error = e.message;
      throw e;
    } finally {
      this.contextProvider.logQuery(sql, logOptions, this.contextProvider.getExecutionContext());
    }
  }

  protected async rawExecuteQuery(q: string, options: any = {}): Promise<DuckDBQueryResult | DuckDBQueryResult[]> {
    const connection: DuckDB.DuckDBConnection = options.connection || this.connection;
    if (!connection) throw new Error("DuckDB is not connected");
    const arrayMode = !!options.arrayMode;
    const params: any[] = (options.params || []).map((p: any) => {
      if (isBinaryLike(p)) return new (loadDuckDB().DuckDBBlobValue)(p);
      return p;
    });
    const { StatementType, ResultReturnType } = loadDuckDB();

    const extracted = await connection.extractStatements(q);
    const results: DuckDBQueryResult[] = [];
    for (let i = 0; i < extracted.count; i++) {
      const prepared = await extracted.prepare(i);
      try {
        if (params.length && extracted.count === 1) {
          prepared.bind(params);
        }
        const result = await prepared.run();
        const names = result.columnNames();
        const types = result.columnTypes();
        const returnsRows = result.returnType === ResultReturnType.QUERY_RESULT;
        const rawRows = returnsRows ? (arrayMode ? await result.getRows() : await result.getRowObjects()) : [];
        const rows = (rawRows as any[]).map((row) =>
          arrayMode ? (row as any[]).map((v) => plainValue(v, true)) : _.mapValues(row, (v) => plainValue(v, true))
        );
        results.push({
          columns: returnsRows ? names.map((name, idx) => ({ name, type: columnTypeName(types[idx]) })) : [],
          rows,
          arrayMode,
          rowsChanged: Number(result.rowsChanged || 0),
          statementType: StatementType[result.statementType] as string,
          returnsRows,
        });
      } finally {
        prepared.destroySync();
      }
    }

    return options.multiple ? results : results[0];
  }

  protected parseQueryResultColumns(qr: DuckDBQueryResult): BksField[] {
    return qr.columns.map((c) => ({ name: c.name, bksType: bksTypeFor(c.type) }));
  }

  protected parseTableColumn(column: { column_name: string; data_type: string }): BksField {
    return { name: column.column_name, bksType: bksTypeFor(column.data_type) };
  }
}

