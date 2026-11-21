import * as fs from "fs";
import * as https from "https";
import { randomUUID } from "crypto";
import _ from "lodash";
import knexlib from "knex";
import { createClient, ClickHouseClient as ClickHouseDriver } from "@clickhouse/client";
import { IdentifyResult } from "sql-query-identifier/lib/defines";
import rawLog from "@bksLogger";
import { TableKey } from "@shared/lib/dialects/models";
import { ClickHouseData } from "@shared/lib/dialects/clickhouse";
import { ChangeBuilderBase } from "@shared/lib/sql/change_builder/ChangeBuilderBase";
import { ClickHouseChangeBuilder } from "@shared/lib/sql/change_builder/ClickHouseChangeBuilder";
import { ClickhouseKnexClient } from "@shared/lib/knex-clickhouse";
import { createCancelablePromise } from "@/common/utils";
import { errors } from "@/lib/errors";
import {
  BeeCursor,
  BksField,
  CancelableQuery,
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
  TableDelete,
  TableFilter,
  TableIndex,
  TableOrView,
  TableProperties,
  TableResult,
  TableTrigger,
  TableUpdate,
  TableUpdateResult,
} from "../models";
import { DatabaseElement, IDbConnectionDatabase } from "../types";
import { IDbConnectionServer } from "../backendTypes";
import { BasicDatabaseClient, BaseQueryResult, ExecutionContext, QueryLogOptions } from "./BasicDatabaseClient";
import { buildDatabaseFilter, buildInsertQueries, buildSelectTopQuery, errorMessages } from "./utils";
import { parseClickHouseEnumValues } from "./enumParsers";

const log = rawLog.scope("clickhouse");

const clickhouseContext = {
  getExecutionContext(): ExecutionContext {
    return null;
  },
  logQuery(_query: string, _options: QueryLogOptions, _context: ExecutionContext): Promise<number | string> {
    return null;
  },
};

export interface ClickHouseResult extends BaseQueryResult {
  columns: { name: string; type?: string }[];
  rows: any[][] | Record<string, any>[];
  arrayMode: boolean;
  /** true for SELECT ... FORMAT x, which comes back as one text value */
  formatted: boolean;
  returnsRows: boolean;
  affectedRows?: number;
  statement?: IdentifyResult;
}

// SELECT/WITH ... FORMAT <name>: ClickHouse renders the result itself, so we
// hand back the raw text instead of parsing JSON.
const RE_SELECT_FORMAT = /^\s*(select|with)\b.+\bformat\s+[a-z0-9_]+\s*$/is;
const RE_RETURNS_ROWS = /^\s*(\(\s*)*(select|with|show|desc|describe|explain|exists|check)\b/i;

export function wrapIdentifier(value: string): string {
  return ClickHouseData.wrapIdentifier(value);
}

/** Render a JS value as a ClickHouse literal. Backslashes are escapes in ClickHouse strings. */
export function clickhouseLiteral(value: any): string {
  if (_.isNil(value)) return "NULL";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (value instanceof Date) return `'${value.toISOString().replace("T", " ").replace("Z", "")}'`;
  if (Array.isArray(value)) return `[${value.map(clickhouseLiteral).join(", ")}]`;
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return `unhex('${Buffer.from(value).toString("hex")}')`;
  }
  const str = typeof value === "object" ? JSON.stringify(value) : String(value);
  return `'${str.replace(/\\/g, "\\\\").replace(/'/g, "''")}'`;
}

/** Replace `?` placeholders outside quotes with ClickHouse literals. */
export function inlineParams(query: string, params: any[] = []): string {
  if (!params?.length) return query;
  let out = "";
  let quote: string | null = null;
  let index = 0;
  for (let i = 0; i < query.length; i++) {
    const ch = query[i];
    if (quote) {
      out += ch;
      if (ch === "\\" && quote === "'") {
        out += query[++i] ?? "";
      } else if (ch === quote) {
        if (query[i + 1] === quote) {
          out += query[++i];
        } else {
          quote = null;
        }
      }
    } else if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out += ch;
    } else if (ch === "?" && index < params.length) {
      out += clickhouseLiteral(params[index++]);
    } else {
      out += ch;
    }
  }
  return out;
}

/** Split a key expression like `a, toDate(b, 'UTC')` on top-level commas. */
export function splitKeyExpression(expression: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = "";
  for (const ch of expression) {
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
    } else if (ch === "," && depth === 0) {
      if (current.trim()) parts.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function stripSemicolon(sql: string) {
  return sql.trim().replace(/;+\s*$/, "");
}

function returnsRows(statement: IdentifyResult | undefined, text: string) {
  if (RE_RETURNS_ROWS.test(text)) return true;
  return ["LISTING", "INFORMATION"].includes(statement?.executionType) && !/^\s*insert\b/i.test(text);
}

async function streamToString(stream: NodeJS.ReadableStream): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream as any) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** Streams rows for export via resultSet.stream(), buffering to the requested chunk size. */
export class ClickHouseCursor extends BeeCursor {
  private abort = new AbortController();
  private resultSet: any;
  private iterator: AsyncIterator<any[]>;
  private buffer: any[][] = [];
  private done = false;
  private _columns: TableColumn[] | null = null;

  constructor(private client: ClickHouseDriver, private query: string, chunkSize: number) {
    super(chunkSize);
  }

  get columns(): TableColumn[] | null {
    return this._columns;
  }

  async start(): Promise<void> {
    const text = stripSemicolon(this.query);
    if (!RE_RETURNS_ROWS.test(text) || RE_SELECT_FORMAT.test(text)) {
      // Statements without a result set run exactly once and yield no rows.
      await this.client.command({ query: text, query_id: randomUUID(), abort_signal: this.abort.signal });
      this._columns = [];
      this.done = true;
      return;
    }
    this.resultSet = await this.client.query({
      query: text,
      format: "JSONCompactEachRowWithNamesAndTypes",
      query_id: randomUUID(),
      abort_signal: this.abort.signal,
    });
    this.iterator = this.resultSet.stream()[Symbol.asyncIterator]();
    const names = await this.nextRow();
    const types = await this.nextRow();
    this._columns = (names || []).map((name: string, idx: number) => ({
      columnName: name,
      dataType: types?.[idx],
    }));
  }

  private pending: any[] = [];

  private async nextRow(): Promise<any[] | undefined> {
    while (!this.pending.length) {
      const { value, done } = await this.iterator.next();
      if (done) return undefined;
      this.pending = (value || []).map((row: any) => row.json());
    }
    return this.pending.shift();
  }

  async read(): Promise<any[][]> {
    while (!this.done && this.buffer.length < this.chunkSize) {
      if (!this.pending.length) {
        const { value, done } = await this.iterator.next();
        if (done) {
          this.done = true;
          break;
        }
        this.pending = (value || []).map((row: any) => row.json());
      }
      this.buffer.push(...this.pending.splice(0, this.chunkSize - this.buffer.length));
    }
    return this.buffer.splice(0, this.chunkSize);
  }

  async cancel(): Promise<void> {
    this.done = true;
    this.buffer = [];
    this.pending = [];
    try {
      this.resultSet?.close();
    } catch {
      // already closed
    }
    this.abort.abort();
  }
}

export class ClickHouseClient extends BasicDatabaseClient<ClickHouseResult> {
  client: ClickHouseDriver;
  private versionInfo: string;

  constructor(server: IDbConnectionServer, database: IDbConnectionDatabase) {
    super(null, clickhouseContext, server, database);
    this.dialect = "generic";
    this.readOnlyMode = server?.config?.readOnlyMode || false;
    this.knex = knexlib({ client: ClickhouseKnexClient as any });
  }

  // ********************************************************************
  // Connection
  // ********************************************************************

  /**
   * Resolve the endpoint. The JS client reads a path segment in `url` as the
   * database name, so a configured URL is split into its origin (plus query
   * string) and a fallback database; an SSH tunnel replaces host and port.
   */
  private resolveEndpoint(): { url: string; database?: string } {
    const config = this.server.config;
    const scheme = config.ssl ? "https" : "http";
    let base: URL | null = null;
    if (config.url) {
      try {
        base = new URL(config.url);
      } catch {
        base = new URL(`${scheme}://${config.url}`);
      }
    }
    const pathDatabase = base ? decodeURIComponent(base.pathname.replace(/^\/+|\/+$/g, "")) || undefined : undefined;
    const protocol = base ? base.protocol.replace(":", "") : scheme;
    const search = base?.search || "";
    let hostPort: string;
    if (config.ssh && config.localHost && config.localPort) {
      hostPort = `${config.localHost}:${config.localPort}`;
    } else if (base) {
      hostPort = base.host;
    } else {
      hostPort = `${config.host || "localhost"}:${config.port || 8123}`;
    }
    return { url: `${protocol}://${hostPort}${search}`, database: this.db || pathDatabase };
  }

  /** TLS from the connection form: custom CA, optional client certificate (mutual TLS). */
  private tlsConfig(): { tls?: any; http_agent?: https.Agent } {
    const config = this.server.config;
    if (!config.ssl) return {};
    const ca = config.sslCaFile ? fs.readFileSync(config.sslCaFile) : undefined;
    const cert = config.sslCertFile ? fs.readFileSync(config.sslCertFile) : undefined;
    const key = config.sslKeyFile ? fs.readFileSync(config.sslKeyFile) : undefined;
    if (config.sslRejectUnauthorized === false) {
      // The client's `tls` option always verifies the server certificate, so
      // skipping verification needs a custom agent (which replaces `tls`).
      return {
        http_agent: new https.Agent({ keepAlive: true, rejectUnauthorized: false, ca, cert, key }),
      };
    }
    if (!ca) return {};
    return { tls: cert && key ? { ca_cert: ca, cert, key } : { ca_cert: ca } };
  }

  async connect(): Promise<void> {
    await super.connect();

    const { url, database } = this.resolveEndpoint();
    const config = this.server.config;
    this.client = createClient({
      url,
      username: config.user || "default",
      password: config.password || "",
      database,
      application: "JazzyStudio",
      request_timeout: 5 * 60 * 1000,
      clickhouse_settings: {
        // keep (U)Int64 and wider exact: they come back as JSON strings
        output_format_json_quote_64bit_integers: 1,
      },
      ...this.tlsConfig(),
    });

    // knex only builds SQL here (INSERT previews, filters); it never runs queries.
    this.knex = knexlib({ client: ClickhouseKnexClient as any });

    const result = await this.driverExecuteSingle("SELECT version() AS version", { overrideReadonly: true });
    this.versionInfo = (result.rows[0] as any)?.version;
  }

  async disconnect(): Promise<void> {
    try {
      await this.client?.close();
    } catch (e) {
      log.warn("Error closing clickhouse client", e);
    }
    this.client = null;
    await super.disconnect();
  }

  // ********************************************************************
  // Metadata
  // ********************************************************************

  async versionString(): Promise<string> {
    return this.versionInfo;
  }

  async getBuilder(table: string, schema?: string): Promise<ChangeBuilderBase> {
    const columns = await this.listTableColumns(table);
    return new ClickHouseChangeBuilder(table, schema, columns);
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
      transactions: false,
      filterTypes: ["standard"],
    };
  }

  wrapIdentifier(value: string): string {
    return wrapIdentifier(value);
  }

  private literal(value: string) {
    return clickhouseLiteral(value);
  }

  async listDatabases(filter?: DatabaseFilterOptions): Promise<string[]> {
    const dbFilter = buildDatabaseFilter(filter, "name");
    const { rows } = await this.meta(`
      SELECT name FROM system.databases
      WHERE name NOT IN ('information_schema', 'INFORMATION_SCHEMA')
      ${dbFilter ? `AND ${dbFilter}` : ""}
      ORDER BY name
    `);
    return rows.map((r) => r.name);
  }

  async listSchemas(_filter?: SchemaFilterOptions): Promise<string[]> {
    return [];
  }

  private async listByEngine(where: string, entityType: TableOrView["entityType"]): Promise<TableOrView[]> {
    const { rows } = await this.meta(`
      SELECT name, engine FROM system.tables
      WHERE database = currentDatabase()
        AND NOT is_temporary
        AND name NOT LIKE '.inner%'
        AND ${where}
      ORDER BY name
    `);
    // tables carry their engine (MergeTree, ReplacingMergeTree, ...) for the sidebar
    return rows.map((r) => (entityType === "table" ? { entityType, name: r.name, engine: r.engine } : { entityType, name: r.name }));
  }

  async listTables(_filter?: FilterOptions): Promise<TableOrView[]> {
    return await this.listByEngine("engine NOT IN ('View', 'MaterializedView', 'LiveView', 'WindowView')", "table");
  }

  async listViews(_filter?: FilterOptions): Promise<TableOrView[]> {
    return await this.listByEngine("engine = 'View'", "view");
  }

  async listMaterializedViews(_filter?: FilterOptions): Promise<TableOrView[]> {
    return await this.listByEngine("engine = 'MaterializedView'", "materialized-view");
  }

  async listMaterializedViewColumns(table: string, _schema?: string): Promise<TableColumn[]> {
    const { rows } = await this.meta(`
      SELECT name, type, table FROM system.columns
      WHERE database = currentDatabase() AND table = ${this.literal(table)}
      ORDER BY position
    `);
    return rows.map((r) => ({ columnName: r.name, dataType: r.type, tableName: r.table }));
  }

  async listRoutines(_filter?: FilterOptions): Promise<Routine[]> {
    try {
      const { rows } = await this.meta(`
        SELECT name FROM system.functions
        WHERE origin = 'SQLUserDefined'
        ORDER BY name
      `);
      return rows.map((r) => ({
        id: r.name,
        name: r.name,
        entityType: "routine",
        type: "function",
        returnType: "",
        routineParams: [],
      }));
    } catch (e) {
      log.debug("Unable to list user defined functions", e);
      return [];
    }
  }

  async getRoutineCreateScript(routine: string, _type: string, _schema?: string): Promise<string[]> {
    const { rows } = await this.meta(`
      SELECT create_query FROM system.functions WHERE name = ${this.literal(routine)}
    `);
    return rows.map((r) => r.create_query).filter((q) => !!q);
  }

  async listTableColumns(table?: string, _schema?: string): Promise<ExtendedTableColumn[]> {
    const { rows } = await this.meta(`
      SELECT table, name, type, position, default_kind, default_expression, comment
      FROM system.columns
      WHERE database = currentDatabase()
        ${table ? `AND table = ${this.literal(table)}` : ""}
      ORDER BY table, position
    `);
    return rows.map((row) => {
      const generated = ["MATERIALIZED", "ALIAS"].includes(row.default_kind);
      const defaultValue = row.default_kind === "DEFAULT" && row.default_expression !== "" ? row.default_expression : null;
      const enumValues = parseClickHouseEnumValues(row.type);
      return {
        tableName: row.table,
        columnName: row.name,
        dataType: row.type,
        ordinalPosition: Number(row.position),
        nullable: /^(LowCardinality\()?Nullable\(/.test(row.type),
        defaultValue,
        hasDefault: !_.isNil(defaultValue),
        generated,
        generationExpression: generated ? row.default_expression : undefined,
        comment: row.comment || null,
        bksField: this.parseTableColumn({ name: row.name, type: row.type }),
        ...(enumValues ? { enumValues } : {}),
      } as ExtendedTableColumn;
    });
  }

  async listTableTriggers(_table: string, _schema?: string): Promise<TableTrigger[]> {
    return [];
  }

  async listTableIndexes(table: string, _schema?: string): Promise<TableIndex[]> {
    const indexes: TableIndex[] = [];
    const pks = await this.getPrimaryKeys(table);
    if (pks.length) {
      indexes.push({
        id: "primary",
        name: "PRIMARY KEY",
        table,
        schema: null,
        unique: false,
        primary: true,
        columns: pks.map((pk) => ({ name: pk.columnName })),
      });
    }
    // The sorting key (ORDER BY) can be longer than the primary key prefix.
    const { rows: keys } = await this.meta(`
      SELECT sorting_key, primary_key FROM system.tables
      WHERE database = currentDatabase() AND name = ${this.literal(table)}
    `);
    const sortingKey: string = keys[0]?.sorting_key || "";
    if (sortingKey && sortingKey !== (keys[0]?.primary_key || "")) {
      indexes.push({
        id: "sorting",
        name: "SORTING KEY",
        table,
        schema: null,
        unique: false,
        primary: false,
        columns: splitKeyExpression(sortingKey).map((name) => ({ name })),
      });
    }
    try {
      const { rows } = await this.meta(`
        SELECT name, type, expr FROM system.data_skipping_indices
        WHERE database = currentDatabase() AND table = ${this.literal(table)}
        ORDER BY name
      `);
      rows.forEach((r) => {
        indexes.push({
          id: r.name,
          name: r.name,
          table,
          schema: null,
          unique: false,
          primary: false,
          columns: [{ name: r.expr }],
        });
      });
    } catch (e) {
      log.debug("Unable to list data skipping indices", e);
    }
    return indexes;
  }

  async getTableReferences(_table: string, _schema?: string): Promise<string[]> {
    return [];
  }

  async getOutgoingKeys(_table: string, _schema?: string): Promise<TableKey[]> {
    return [];
  }

  async getIncomingKeys(_table: string, _schema?: string): Promise<TableKey[]> {
    return [];
  }

  async getPrimaryKeys(table: string, _schema?: string): Promise<PrimaryKeyColumn[]> {
    const [{ rows: tables }, { rows: columns }] = await Promise.all([
      this.meta(`
        SELECT primary_key FROM system.tables
        WHERE database = currentDatabase() AND name = ${this.literal(table)}
      `),
      this.meta(`
        SELECT name FROM system.columns
        WHERE database = currentDatabase() AND table = ${this.literal(table)} AND is_in_primary_key = 1
        ORDER BY position
      `),
    ]);
    const order = splitKeyExpression(tables[0]?.primary_key || "");
    const names = _.sortBy(columns.map((c) => c.name as string), (name) => {
      const idx = order.indexOf(name);
      return idx === -1 ? Number.MAX_SAFE_INTEGER : idx;
    });
    return names.map((columnName, idx) => ({ columnName, position: idx + 1 }));
  }

  async getPrimaryKey(table: string, schema?: string): Promise<string | null> {
    const keys = await this.getPrimaryKeys(table, schema);
    return keys.length === 1 ? keys[0].columnName : null;
  }

  async getTableProperties(table: string, _schema?: string): Promise<TableProperties> {
    const [{ rows }, indexes] = await Promise.all([
      this.meta(`
        SELECT comment, total_rows, total_bytes, engine FROM system.tables
        WHERE database = currentDatabase() AND name = ${this.literal(table)}
      `),
      this.listTableIndexes(table),
    ]);
    const row = rows[0];
    return {
      description: row?.comment || null,
      size: _.isNil(row?.total_bytes) ? undefined : Number(row.total_bytes),
      indexes,
      relations: [],
      triggers: [],
      partitions: [],
    };
  }

  private async showCreate(name: string): Promise<string | undefined> {
    const { rows } = await this.meta(`SHOW CREATE TABLE ${wrapIdentifier(name)}`);
    const row = rows[0];
    return row ? (row.statement ?? Object.values(row)[0]) : undefined;
  }

  async getTableCreateScript(table: string, _schema?: string): Promise<string> {
    return await this.showCreate(table);
  }

  async getViewCreateScript(view: string, _schema?: string): Promise<string[]> {
    const sql = await this.showCreate(view);
    return sql ? [sql] : [];
  }

  async getMaterializedViewCreateScript(view: string, _schema?: string): Promise<string[]> {
    const sql = await this.showCreate(view);
    return sql ? [sql] : [];
  }

  async getQuerySelectTop(table: string, limit: number, _schema?: string): Promise<string> {
    return `SELECT * FROM ${wrapIdentifier(table)} LIMIT ${limit}`;
  }

  // ********************************************************************
  // Queries
  // ********************************************************************

  async query(queryText: string, _tabId?: number, _options?: any): Promise<CancelableQuery> {
    const cancelable = createCancelablePromise(errors.CANCELED_BY_USER);
    const abort = new AbortController();
    const queryIdPrefix = randomUUID();
    let running = false;

    return {
      execute: async (): Promise<NgQueryResult[]> => {
        running = true;
        try {
          const data = await Promise.race([
            cancelable.wait(),
            this.executeQuery(queryText, { arrayMode: true, abortSignal: abort.signal, queryIdPrefix }),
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
        abort.abort();
        cancelable.cancel();
        try {
          await this.client.command({
            query: `KILL QUERY WHERE query_id LIKE ${this.literal(`${queryIdPrefix}%`)} ASYNC`,
          });
        } catch (e) {
          log.warn("Unable to kill clickhouse query", e);
        }
      },
    };
  }

  async executeQuery(queryText: string, options: any = {}): Promise<NgQueryResult[]> {
    const arrayMode = !!options.arrayMode;
    const results = await this.driverExecuteMultiple(queryText, { ...options, arrayMode });
    return results.map((result) => {
      const fields = result.columns.map((c, idx) => {
        const field: any = { id: arrayMode ? `c${idx}` : c.name, name: c.name };
        if (!result.formatted && c.type) field.dataType = c.type;
        return field;
      });
      const rows = arrayMode
        ? (result.rows as any[][]).map((row) => _.zipObject(fields.map((f) => f.id), row))
        : result.rows;
      return {
        command: result.statement?.type || (result.returnsRows ? "SELECT" : "UNKNOWN"),
        text: result.statement?.text,
        rows,
        fields,
        rowCount: rows.length,
        affectedRows: result.returnsRows ? undefined : result.affectedRows,
      };
    });
  }

  async queryStream(query: string, chunkSize: number): Promise<StreamResults> {
    return { cursor: new ClickHouseCursor(this.client, query, chunkSize) };
  }

  private selectColumns(selects: string[] | undefined, columns: ExtendedTableColumn[]): string[] {
    // `SELECT *` skips MATERIALIZED and ALIAS columns, so list every column
    // explicitly to show them in the table view.
    if (!selects?.length || (selects.length === 1 && selects[0] === "*")) {
      return columns.length ? columns.map((c) => c.columnName) : ["*"];
    }
    return selects;
  }

  async getTableLength(table: string, _schema?: string): Promise<number> {
    const { countQuery } = buildSelectTopQuery(table, null, null, [], [], "total", [], ["*"], undefined, wrapIdentifier);
    const { rows } = await this.driverExecuteSingle(countQuery, { overrideReadonly: true });
    return Number((rows[0] as any)?.total ?? 0);
  }

  async selectTop(
    table: string,
    offset?: number,
    limit?: number,
    orderBy?: OrderBy[],
    filters?: string | TableFilter[],
    _schema?: string,
    selects?: string[]
  ): Promise<TableResult> {
    const columns = await this.listTableColumns(table);
    const { query, params } = buildSelectTopQuery(
      table, offset, limit, orderBy, filters, "total", columns, this.selectColumns(selects, columns), undefined, wrapIdentifier
    );
    const result = await this.driverExecuteSingle(inlineParams(query, params));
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
    _schema?: string,
    selects?: string[]
  ): Promise<string> {
    const { query, params } = buildSelectTopQuery(
      table, offset, limit, orderBy, filters, "total", [], selects?.length ? selects : ["*"], undefined, wrapIdentifier
    );
    return inlineParams(query, params);
  }

  async selectTopStream(
    table: string,
    orderBy: OrderBy[],
    filters: string | TableFilter[],
    chunkSize: number,
    _schema?: string
  ): Promise<StreamResults> {
    const columns = await this.listTableColumns(table);
    const { query, countQuery, params } = buildSelectTopQuery(
      table, null, null, orderBy, filters, "total", columns, this.selectColumns(undefined, columns), undefined, wrapIdentifier
    );
    const count = await this.driverExecuteSingle(inlineParams(countQuery, params), { overrideReadonly: true });
    return {
      totalRows: Number((count.rows[0] as any)?.total ?? 0),
      columns,
      cursor: new ClickHouseCursor(this.client, inlineParams(query, params), chunkSize),
    };
  }

  // ********************************************************************
  // Changes
  // ********************************************************************

  private whereClause(primaryKeys: { column: string; value: any }[]) {
    return primaryKeys.map(({ column, value }) => `${wrapIdentifier(column)} = ${clickhouseLiteral(value)}`).join(" AND ");
  }

  private updateSql(update: TableUpdate) {
    return `ALTER TABLE ${wrapIdentifier(update.table)} UPDATE ${wrapIdentifier(update.column)} = ${clickhouseLiteral(update.value)} WHERE ${this.whereClause(update.primaryKeys)}`;
  }

  /** Lightweight DELETE (ClickHouse 23.3+) where available, else an ALTER TABLE ... DELETE mutation. */
  private deleteSql(del: TableDelete, lightweight = this.supportsLightweightDelete()) {
    return lightweight
      ? `DELETE FROM ${wrapIdentifier(del.table)} WHERE ${this.whereClause(del.primaryKeys)}`
      : `ALTER TABLE ${wrapIdentifier(del.table)} DELETE WHERE ${this.whereClause(del.primaryKeys)}`;
  }

  private supportsLightweightDelete(): boolean {
    const [major, minor] = (this.versionInfo || "").split(".").map((n) => Number(n));
    if (!Number.isFinite(major)) return false;
    return major > 23 || (major === 23 && minor >= 3);
  }

  async applyChangesSql(changes: TableChanges): Promise<string> {
    await this.deserializeTableChanges(changes);
    const queries = [
      ...buildInsertQueries(this.knex, changes.inserts || []),
      ...(changes.updates || []).map((u) => this.updateSql(u)),
      ...(changes.deletes || []).map((d) => this.deleteSql(d)),
    ].filter((q) => !!q);
    return queries.length ? `${queries.join(";\n")};` : "";
  }

  async executeApplyChanges(changes: TableChanges): Promise<TableUpdateResult[]> {
    const results: TableUpdateResult[] = [];
    // ClickHouse has no transactions: apply each change in order. Mutations
    // wait for completion so the edited rows are visible right after.
    const mutation = { clickhouseSettings: { mutations_sync: "2" } };

    if (this.readOnlyMode && (changes.inserts?.length || changes.updates?.length || changes.deletes?.length)) {
      throw new Error(errorMessages.readOnly);
    }

    for (const insert of changes.inserts || []) {
      // JSONEachRow maps values by column name; omitted columns get their defaults.
      const logOptions: QueryLogOptions = { options: {}, status: "completed" };
      const table = wrapIdentifier(insert.table);
      try {
        await this.client.insert({
          table,
          values: insert.data,
          format: "JSONEachRow",
          query_id: randomUUID(),
        });
      } catch (e) {
        logOptions.status = "failed";
        logOptions.error = e.message;
        throw e;
      } finally {
        this.contextProvider.logQuery(`INSERT INTO ${table} FORMAT JSONEachRow`, logOptions, this.contextProvider.getExecutionContext());
      }
    }
    for (const update of changes.updates || []) {
      await this.driverExecuteSingle(this.updateSql(update), mutation);
      const { rows } = await this.driverExecuteSingle(
        `SELECT * FROM ${wrapIdentifier(update.table)} WHERE ${this.whereClause(update.primaryKeys)}`
      );
      if (rows[0]) results.push(rows[0] as any);
    }
    for (const del of changes.deletes || []) {
      if (this.supportsLightweightDelete()) {
        try {
          await this.driverExecuteSingle(this.deleteSql(del, true));
          continue;
        } catch (e) {
          // e.g. engines or projections that don't allow lightweight deletes
          log.warn("Lightweight DELETE failed, falling back to a mutation", e);
        }
      }
      await this.driverExecuteSingle(this.deleteSql(del, false), mutation);
    }
    return results;
  }

  async setTableDescription(table: string, description: string, _schema?: string): Promise<string> {
    await this.driverExecuteSingle(`ALTER TABLE ${wrapIdentifier(table)} MODIFY COMMENT ${this.literal(description || "")}`);
    const props = await this.getTableProperties(table);
    return props.description;
  }

  async setElementNameSql(elementName: string, newElementName: string, typeOfElement: DatabaseElement, _schema?: string): Promise<string> {
    switch (typeOfElement) {
      case DatabaseElement.TABLE:
      case DatabaseElement.VIEW:
      case DatabaseElement["MATERIALIZED-VIEW"]:
        return `RENAME TABLE ${wrapIdentifier(elementName)} TO ${wrapIdentifier(newElementName)}`;
      case DatabaseElement.DATABASE:
        return `RENAME DATABASE ${wrapIdentifier(elementName)} TO ${wrapIdentifier(newElementName)}`;
      default:
        return "";
    }
  }

  async dropElement(elementName: string, typeOfElement: DatabaseElement, _schema?: string): Promise<void> {
    const kinds: Record<string, string> = {
      [DatabaseElement.TABLE]: "TABLE",
      [DatabaseElement.VIEW]: "VIEW",
      [DatabaseElement["MATERIALIZED-VIEW"]]: "VIEW",
      [DatabaseElement.DATABASE]: "DATABASE",
    };
    const kind = kinds[typeOfElement];
    if (!kind) throw new Error(`Cannot drop ${typeOfElement} in ClickHouse`);
    await this.driverExecuteSingle(`DROP ${kind} ${wrapIdentifier(elementName)}`);
  }

  async truncateElementSql(elementName: string, typeOfElement: DatabaseElement, _schema?: string): Promise<string> {
    if (typeOfElement !== DatabaseElement.TABLE) return "";
    return `TRUNCATE TABLE ${wrapIdentifier(elementName)}`;
  }

  async truncateAllTables(_schema?: string): Promise<void> {
    const tables = await this.listTables();
    for (const table of tables) {
      await this.driverExecuteSingle(`TRUNCATE TABLE ${wrapIdentifier(table.name)}`);
    }
  }

  async duplicateTableSql(tableName: string, duplicateTableName: string, _schema?: string): Promise<string> {
    return [
      `CREATE TABLE ${wrapIdentifier(duplicateTableName)} AS ${wrapIdentifier(tableName)}`,
      `INSERT INTO ${wrapIdentifier(duplicateTableName)} SELECT * FROM ${wrapIdentifier(tableName)}`,
    ].join(";\n") + ";";
  }

  async duplicateTable(tableName: string, duplicateTableName: string, schema?: string): Promise<void> {
    await this.driverExecuteMultiple(await this.duplicateTableSql(tableName, duplicateTableName, schema));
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
    await this.driverExecuteSingle(`CREATE DATABASE ${wrapIdentifier(databaseName)}`);
    return databaseName;
  }

  async createDatabaseSQL(): Promise<string> {
    return `CREATE DATABASE "mydatabase"`;
  }

  // ********************************************************************
  // Driver
  // ********************************************************************

  /** Catalog query, always as JSON objects. */
  private async meta(sql: string): Promise<{ rows: Record<string, any>[] }> {
    const result = await this.driverExecuteSingle(sql, { overrideReadonly: true });
    return { rows: result.rows as Record<string, any>[] };
  }

  protected async rawExecuteQuery(q: string, options: any = {}): Promise<ClickHouseResult | ClickHouseResult[]> {
    if (!this.client) throw new Error("ClickHouse is not connected");
    const arrayMode = !!options.arrayMode;
    const statements: IdentifyResult[] = options.statements?.length ? options.statements : this.identifyCommands(q);
    const settings = options.clickhouseSettings;
    const abort_signal: AbortSignal | undefined = options.abortSignal;
    const results: ClickHouseResult[] = [];

    for (let i = 0; i < statements.length; i++) {
      const statement = statements[i];
      const text = stripSemicolon(statement.text);
      if (!text) continue;
      // a query_id per statement lets Cancel find it with KILL QUERY
      const query_id = `${options.queryIdPrefix || randomUUID()}-${i}`;
      const base = { query: text, query_id, abort_signal, clickhouse_settings: settings };

      if (RE_SELECT_FORMAT.test(text)) {
        const { stream } = await this.client.exec(base);
        const output = await streamToString(stream as any);
        results.push({
          columns: [{ name: "Result" }],
          rows: arrayMode ? [[output]] : [{ Result: output }],
          arrayMode,
          formatted: true,
          returnsRows: true,
          statement,
        });
      } else if (returnsRows(statement, text)) {
        // The first two rows are the column names and types, so an empty
        // result still describes its columns.
        const resultSet = await this.client.query({ ...base, format: "JSONCompactEachRowWithNamesAndTypes" });
        const [names = [], types = [], ...data] = (await resultSet.json()) as any[][];
        results.push({
          columns: names.map((name: string, idx: number) => ({ name, type: types[idx] })),
          rows: arrayMode ? data : data.map((row) => _.zipObject(names, row)),
          arrayMode,
          formatted: false,
          returnsRows: true,
          statement,
        });
      } else {
        const result: any = await this.client.command(base);
        const written = Number(result?.summary?.written_rows);
        results.push({
          columns: [],
          rows: [],
          arrayMode,
          formatted: false,
          returnsRows: false,
          affectedRows: Number.isFinite(written) ? written : undefined,
          statement,
        });
      }
    }

    return options.multiple ? results : results[0];
  }

  protected parseQueryResultColumns(qr: ClickHouseResult): BksField[] {
    return qr.columns.map((c) => ({ name: c.name, bksType: "UNKNOWN" }));
  }

  protected parseTableColumn(column: { name: string; type: string }): BksField {
    return { name: column.name, bksType: "UNKNOWN" };
  }
}
