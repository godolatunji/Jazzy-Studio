import * as fs from "fs";
import _ from "lodash";
import { BasicAuth, Trino } from "@trinodb/trino-js-client";
import { IdentifyResult } from "sql-query-identifier/lib/defines";
import rawLog from "@bksLogger";
import { AlterTableSpec, TableKey } from "@shared/lib/dialects/models";
import { TrinoData } from "@shared/lib/dialects/trino";
import { ChangeBuilderBase } from "@shared/lib/sql/change_builder/ChangeBuilderBase";
import { createCancelablePromise, isListFilter, joinFilters } from "@/common/utils";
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
import { buildDatabaseFilter, buildSchemaFilter, escapeString } from "./utils";

const log = rawLog.scope("trino");

const trinoContext = {
  getExecutionContext(): ExecutionContext {
    return null;
  },
  logQuery(_query: string, _options: QueryLogOptions, _context: ExecutionContext): Promise<number | string> {
    return null;
  },
};

type TrinoDriver = ReturnType<typeof Trino.create>;

export interface TrinoResult extends BaseQueryResult {
  columns: { name: string; type: string }[];
  rows: any[][] | Record<string, any>[];
  arrayMode: boolean;
  queryId?: string;
  updateCount?: number;
  statement?: IdentifyResult;
}

export function wrapIdentifier(value: string): string {
  if (value === "*") return value;
  return TrinoData.wrapIdentifier(value);
}

const STRING_TYPES = /^(var)?char\b|^varchar|^char|^json|^uuid|^ipaddress/i;
const NUMERIC_TYPES = /^(tinyint|smallint|integer|int|bigint|real|double|decimal)\b/i;

/**
 * Render a value as a Trino literal for a column of `dataType`. Trino doesn't
 * coerce between strings and other types, so non-string columns get a CAST.
 */
export function trinoLiteral(value: any, dataType?: string): string {
  if (_.isNil(value)) return "NULL";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  const str = typeof value === "object" ? JSON.stringify(value) : String(value);
  const quoted = `'${str.replace(/'/g, "''")}'`;
  if (!dataType || STRING_TYPES.test(dataType)) return quoted;
  if (NUMERIC_TYPES.test(dataType) && /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(str.trim())) {
    return /^decimal/i.test(dataType) ? `DECIMAL ${quoted}` : str.trim();
  }
  if (/^boolean/i.test(dataType) && /^(true|false)$/i.test(str.trim())) return str.trim().toUpperCase();
  return `CAST(${quoted} AS ${dataType})`;
}

function stripSemicolon(sql: string) {
  return sql.trim().replace(/;+\s*$/, "");
}

function trinoError(error: { message: string; errorName?: string }) {
  const err: any = new Error(error.errorName ? `${error.errorName}: ${error.message}` : error.message);
  err.trino = error;
  return err;
}

/** Streams Trino result pages, buffering to the requested chunk size. */
export class TrinoCursor extends BeeCursor {
  private iterator: AsyncIterator<any>;
  private buffer: any[][] = [];
  private done = false;
  private queryId: string;
  private _columns: TableColumn[] | null = null;

  constructor(private client: TrinoDriver, private query: string, chunkSize: number) {
    super(chunkSize);
  }

  get columns(): TableColumn[] | null {
    return this._columns;
  }

  async start(): Promise<void> {
    const iterable: any = await this.client.query(stripSemicolon(this.query));
    this.iterator = iterable[Symbol.asyncIterator]();
  }

  async read(): Promise<any[][]> {
    while (!this.done && this.buffer.length < this.chunkSize) {
      const { value, done } = await this.iterator.next();
      if (done) {
        this.done = true;
        break;
      }
      if (value?.error) {
        this.done = true;
        throw trinoError(value.error);
      }
      this.queryId = value?.id ?? this.queryId;
      if (value?.columns && !this._columns) {
        this._columns = value.columns.map((c: any) => ({ columnName: c.name, dataType: c.type }));
      }
      if (value?.data) this.buffer.push(...value.data);
    }
    return this.buffer.splice(0, this.chunkSize);
  }

  async cancel(): Promise<void> {
    const wasDone = this.done;
    this.done = true;
    this.buffer = [];
    if (!wasDone && this.queryId) {
      try {
        await this.client.cancel(this.queryId);
      } catch (e) {
        log.debug("Unable to cancel trino query", e);
      }
    }
  }
}

export class TrinoClient extends BasicDatabaseClient<TrinoResult> {
  client: TrinoDriver;
  supportsTransaction = false;
  private versionInfo: string;

  constructor(server: IDbConnectionServer, database: IDbConnectionDatabase) {
    super(null, trinoContext, server, database);
    this.dialect = "psql";
    this.readOnlyMode = server?.config?.readOnlyMode || false;
  }

  // ********************************************************************
  // Connection
  // ********************************************************************

  private sslOptions() {
    const config = this.server.config;
    if (!config.ssl) return undefined;
    const ssl: Record<string, any> = {
      rejectUnauthorized: !!config.sslRejectUnauthorized,
    };
    if (config.sslCaFile) ssl.ca = fs.readFileSync(config.sslCaFile);
    if (config.sslCertFile) ssl.cert = fs.readFileSync(config.sslCertFile);
    if (config.sslKeyFile) ssl.key = fs.readFileSync(config.sslKeyFile);
    return ssl;
  }

  async connect(): Promise<void> {
    await super.connect();

    const config = this.server.config;
    const useTunnel = config.ssh && config.localHost && config.localPort;
    const host = useTunnel ? config.localHost : config.host || "localhost";
    const port = useTunnel ? config.localPort : config.port || 8080;
    const server = `${config.ssl ? "https" : "http"}://${host}:${port}`;

    this.client = Trino.create({
      server,
      catalog: this.db || undefined,
      source: "jazzy-studio",
      auth: new BasicAuth(config.user || config.osUser || "trino", config.password || undefined),
      ssl: this.sslOptions(),
    });

    const result = await this.driverExecuteSingle("SELECT version() AS version", { overrideReadonly: true });
    const row = result.rows[0] as Record<string, any>;
    this.versionInfo = row ? String(Object.values(row)[0] ?? "") : "";
  }

  async disconnect(): Promise<void> {
    this.client = null;
    await super.disconnect();
  }

  // ********************************************************************
  // Metadata
  // ********************************************************************

  async versionString(): Promise<string> {
    return this.versionInfo;
  }

  getBuilder(_table: string, _schema?: string): ChangeBuilderBase {
    // Trino schema changes depend on the connector; altering tables is disabled.
    return null;
  }

  async supportedFeatures(): Promise<SupportedFeatures> {
    return {
      customRoutines: false,
      comments: false,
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

  private get catalog(): string {
    return this.db;
  }

  private infoSchema(): string {
    return `${wrapIdentifier(this.catalog)}.information_schema`;
  }

  private qualified(table: string, schema?: string): string {
    return [this.catalog, schema, table].filter((p) => !!p).map(wrapIdentifier).join(".");
  }

  private literal(value: string) {
    return `'${escapeString(value)}'`;
  }

  async listDatabases(filter?: DatabaseFilterOptions): Promise<string[]> {
    const dbFilter = buildDatabaseFilter(filter, "catalog_name");
    const { rows } = await this.meta(`
      SELECT catalog_name FROM system.metadata.catalogs
      ${dbFilter ? `WHERE ${dbFilter}` : ""}
      ORDER BY catalog_name
    `);
    return rows.map((r) => r.catalog_name);
  }

  async listSchemas(filter?: SchemaFilterOptions): Promise<string[]> {
    const schemaFilter = buildSchemaFilter(filter, "schema_name");
    const { rows } = await this.meta(`
      SELECT schema_name FROM ${this.infoSchema()}.schemata
      WHERE schema_name <> 'information_schema'
      ${schemaFilter ? `AND ${schemaFilter}` : ""}
      ORDER BY schema_name
    `);
    return rows.map((r) => r.schema_name);
  }

  private async listTablesOfType(tableType: string, entityType: TableOrView["entityType"], filter?: FilterOptions) {
    const schemaFilter = buildSchemaFilter(filter, "table_schema");
    const { rows } = await this.meta(`
      SELECT table_schema, table_name FROM ${this.infoSchema()}.tables
      WHERE table_type = '${tableType}'
        AND table_schema <> 'information_schema'
        ${schemaFilter ? `AND ${schemaFilter}` : ""}
      ORDER BY table_schema, table_name
    `);
    return rows.map((r) => ({ schema: r.table_schema, name: r.table_name, entityType }));
  }

  async listTables(filter?: FilterOptions): Promise<TableOrView[]> {
    return await this.listTablesOfType("BASE TABLE", "table", filter);
  }

  async listViews(filter?: FilterOptions): Promise<TableOrView[]> {
    return await this.listTablesOfType("VIEW", "view", filter);
  }

  async listMaterializedViews(filter?: FilterOptions): Promise<TableOrView[]> {
    const schemaFilter = buildSchemaFilter(filter, "schema_name");
    try {
      const { rows } = await this.meta(`
        SELECT schema_name, name FROM system.metadata.materialized_views
        WHERE catalog_name = ${this.literal(this.catalog)}
        ${schemaFilter ? `AND ${schemaFilter}` : ""}
        ORDER BY schema_name, name
      `);
      return rows.map((r) => ({ schema: r.schema_name, name: r.name, entityType: "materialized-view" }));
    } catch (e) {
      log.debug("Unable to list materialized views", e);
      return [];
    }
  }

  async listMaterializedViewColumns(table: string, schema?: string): Promise<TableColumn[]> {
    const columns = await this.listTableColumns(table, schema);
    return columns.map((c) => ({
      columnName: c.columnName,
      dataType: c.dataType,
      schemaName: c.schemaName,
      tableName: c.tableName,
    }));
  }

  async listRoutines(_filter?: FilterOptions): Promise<Routine[]> {
    return [];
  }

  async getRoutineCreateScript(_routine: string, _type: string, _schema?: string): Promise<string[]> {
    return [];
  }

  async listTableColumns(table?: string, schema?: string): Promise<ExtendedTableColumn[]> {
    const clauses = ["table_schema <> 'information_schema'"];
    if (schema) clauses.push(`table_schema = ${this.literal(schema)}`);
    if (table) clauses.push(`table_name = ${this.literal(table)}`);
    const { rows } = await this.meta(`
      SELECT table_schema, table_name, column_name, data_type, is_nullable, column_default, ordinal_position
      FROM ${this.infoSchema()}.columns
      WHERE ${clauses.join(" AND ")}
      ORDER BY table_schema, table_name, ordinal_position
    `);
    return rows.map((row) => ({
      schemaName: row.table_schema,
      tableName: row.table_name,
      columnName: row.column_name,
      dataType: row.data_type,
      ordinalPosition: Number(row.ordinal_position),
      nullable: row.is_nullable === "YES",
      defaultValue: row.column_default ?? null,
      hasDefault: !_.isNil(row.column_default),
      generated: false,
      bksField: this.parseTableColumn({ name: row.column_name, type: row.data_type }),
    }));
  }

  async listTableTriggers(_table: string, _schema?: string): Promise<TableTrigger[]> {
    return [];
  }

  async listTableIndexes(_table: string, _schema?: string): Promise<TableIndex[]> {
    return [];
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

  async getPrimaryKeys(_table?: string, _schema?: string): Promise<PrimaryKeyColumn[]> {
    return [];
  }

  async getPrimaryKey(_table?: string, _schema?: string): Promise<string | null> {
    return null;
  }

  async getTableProperties(table: string, schema?: string): Promise<TableProperties> {
    let description: string = null;
    try {
      const { rows } = await this.meta(`
        SELECT comment FROM system.metadata.table_comments
        WHERE catalog_name = ${this.literal(this.catalog)}
          AND schema_name = ${this.literal(schema)}
          AND table_name = ${this.literal(table)}
      `);
      description = rows[0]?.comment ?? null;
    } catch (e) {
      log.debug("Unable to read table comment", e);
    }
    return { description, indexes: [], relations: [], triggers: [], partitions: [] };
  }

  private async showCreate(kind: string, name: string, schema?: string): Promise<string | undefined> {
    const { rows } = await this.meta(`SHOW CREATE ${kind} ${this.qualified(name, schema)}`);
    const row = rows[0];
    return row ? (Object.values(row)[0] as string) : undefined;
  }

  async getTableCreateScript(table: string, schema?: string): Promise<string> {
    return await this.showCreate("TABLE", table, schema);
  }

  async getViewCreateScript(view: string, schema?: string): Promise<string[]> {
    const sql = await this.showCreate("VIEW", view, schema);
    return sql ? [sql] : [];
  }

  async getMaterializedViewCreateScript(view: string, schema?: string): Promise<string[]> {
    const sql = await this.showCreate("MATERIALIZED VIEW", view, schema);
    return sql ? [sql] : [];
  }

  async getQuerySelectTop(table: string, limit: number, schema?: string): Promise<string> {
    return `SELECT * FROM ${this.qualified(table, schema)} LIMIT ${limit}`;
  }

  // ********************************************************************
  // Queries
  // ********************************************************************

  async query(queryText: string, _tabId?: number, _options?: any): Promise<CancelableQuery> {
    const cancelable = createCancelablePromise(errors.CANCELED_BY_USER);
    const tracker: { queryId?: string } = {};
    let running = false;

    return {
      execute: async (): Promise<NgQueryResult[]> => {
        running = true;
        try {
          const data = await Promise.race([
            cancelable.wait(),
            this.executeQuery(queryText, { tracker }),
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
        if (!running || !tracker.queryId) {
          throw new Error("Query not ready to be canceled");
        }
        cancelable.cancel();
        await this.client.cancel(tracker.queryId);
      },
    };
  }

  async executeQuery(queryText: string, options: any = {}): Promise<NgQueryResult[]> {
    const arrayMode = !!options.arrayMode;
    const results = await this.driverExecuteMultiple(queryText, { ...options, arrayMode: true });
    return results.map((result) => {
      const names = result.columns.map((c) => c.name);
      // Key rows by column name unless names collide (or arrayMode was asked for).
      const byPosition = arrayMode || _.uniq(names).length !== names.length;
      const fields = result.columns.map((c, idx) => ({
        id: byPosition ? `c${idx}` : c.name,
        name: c.name,
        dataType: c.type,
      }));
      const ids = fields.map((f) => f.id);
      const rows = (result.rows as any[][]).map((row) => _.zipObject(ids, row));
      const isSelect = result.columns.length > 0;
      return {
        command: result.statement?.type || (isSelect ? "SELECT" : "UNKNOWN"),
        text: result.statement?.text,
        rows,
        fields,
        rowCount: rows.length,
        affectedRows: isSelect ? undefined : result.updateCount,
      };
    });
  }

  async queryStream(query: string, chunkSize: number): Promise<StreamResults> {
    return { cursor: new TrinoCursor(this.client, query, chunkSize) };
  }

  private buildSelect(
    table: string,
    schema: string | undefined,
    offset: number | null,
    limit: number | null,
    orderBy: OrderBy[] | undefined,
    filters: string | TableFilter[] | undefined,
    columns: ExtendedTableColumn[],
    selects?: string[]
  ) {
    const selected = selects?.length ? selects : ["*"];
    const where = this.buildWhere(filters, columns);
    const order = orderBy?.length
      ? `ORDER BY ${orderBy.map((o) => `${wrapIdentifier(o.field)} ${o.dir?.toUpperCase() === "DESC" ? "DESC" : "ASC"}`).join(", ")}`
      : "";
    const from = `FROM ${this.qualified(table, schema)} ${where}`;
    // Trino requires OFFSET before LIMIT
    const query = [
      `SELECT ${selected.map(wrapIdentifier).join(", ")}`,
      from,
      order,
      _.isNumber(offset) && offset > 0 ? `OFFSET ${offset}` : "",
      _.isNumber(limit) ? `LIMIT ${limit}` : "",
    ].filter((p) => !!p).join(" ");
    const countQuery = `SELECT count(*) AS total ${from}`;
    return { query, countQuery };
  }

  private buildWhere(filters: string | TableFilter[] | undefined, columns: ExtendedTableColumn[]): string {
    if (_.isString(filters)) return filters.trim() ? `WHERE ${filters}` : "";
    if (!filters?.length) return "";
    const typeOf = (field: string) => columns.find((c) => c.columnName === field)?.dataType;
    const parts = filters.map((filter) => {
      const field = wrapIdentifier(filter.field);
      const type = filter.type.toUpperCase();
      if (isListFilter(filter.type)) {
        const values = _.isArray(filter.value) ? filter.value : [filter.value];
        return `${field} ${type} (${values.map((v) => trinoLiteral(v, typeOf(filter.field))).join(", ")})`;
      }
      if (filter.type.includes("is")) {
        return `${field} ${type} NULL`;
      }
      const likeLike = /like/i.test(filter.type);
      return `${field} ${type} ${trinoLiteral(filter.value, likeLike ? "varchar" : typeOf(filter.field))}`;
    });
    return `WHERE ${joinFilters(parts, filters)}`;
  }

  async getTableLength(table: string, schema?: string): Promise<number> {
    const { countQuery } = this.buildSelect(table, schema, null, null, [], [], []);
    const { rows } = await this.driverExecuteSingle(countQuery, { overrideReadonly: true });
    const row = rows[0] as Record<string, any>;
    return Number(row?.total ?? 0);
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
    const { query } = this.buildSelect(table, schema, offset, limit, orderBy, filters, columns, selects);
    const result = await this.driverExecuteSingle(query);
    const fields = this.parseQueryResultColumns(result);
    return { result: result.rows, fields };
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
    const columns = _.isArray(filters) && filters.length ? await this.listTableColumns(table, schema) : [];
    return this.buildSelect(table, schema, offset, limit, orderBy, filters, columns, selects).query;
  }

  async selectTopStream(
    table: string,
    orderBy: OrderBy[],
    filters: string | TableFilter[],
    chunkSize: number,
    schema?: string
  ): Promise<StreamResults> {
    const columns = await this.listTableColumns(table, schema);
    const { query, countQuery } = this.buildSelect(table, schema, null, null, orderBy, filters, columns);
    const count = await this.driverExecuteSingle(countQuery, { overrideReadonly: true });
    const row = count.rows[0] as Record<string, any>;
    return {
      totalRows: Number(row?.total ?? 0),
      columns,
      cursor: new TrinoCursor(this.client, query, chunkSize),
    };
  }

  // ********************************************************************
  // Changes. Editing is disabled for Trino in the UI; these run plain SQL
  // for connectors that support INSERT/UPDATE/DELETE.
  // ********************************************************************

  async executeApplyChanges(changes: TableChanges): Promise<TableUpdateResult[]> {
    const typesFor = _.memoize(
      async (table: string, schema?: string) => {
        const cols = await this.listTableColumns(table, schema);
        return (name: string) => cols.find((c) => c.columnName === name)?.dataType;
      },
      (table: string, schema?: string) => `${schema}.${table}`
    );
    const where = (keys: { column: string; value: any }[], typeOf: (n: string) => string) =>
      keys.map((k) => `${wrapIdentifier(k.column)} = ${trinoLiteral(k.value, typeOf(k.column))}`).join(" AND ");

    for (const insert of changes.inserts || []) {
      const typeOf = await typesFor(insert.table, insert.schema);
      for (const row of insert.data) {
        const cols = Object.keys(row);
        await this.driverExecuteSingle(
          `INSERT INTO ${this.qualified(insert.table, insert.schema)} (${cols.map(wrapIdentifier).join(", ")}) VALUES (${cols.map((c) => trinoLiteral(row[c], typeOf(c))).join(", ")})`
        );
      }
    }
    for (const update of changes.updates || []) {
      const typeOf = await typesFor(update.table, update.schema);
      await this.driverExecuteSingle(
        `UPDATE ${this.qualified(update.table, update.schema)} SET ${wrapIdentifier(update.column)} = ${trinoLiteral(update.value, typeOf(update.column))} WHERE ${where(update.primaryKeys, typeOf)}`
      );
    }
    for (const del of changes.deletes || []) {
      const typeOf = await typesFor(del.table, del.schema);
      await this.driverExecuteSingle(
        `DELETE FROM ${this.qualified(del.table, del.schema)} WHERE ${where(del.primaryKeys, typeOf)}`
      );
    }
    return [];
  }

  async applyChangesSql(_changes: TableChanges): Promise<string> {
    return null;
  }

  async alterTableSql(_change: AlterTableSpec): Promise<string> {
    return null;
  }

  async alterTable(_change: AlterTableSpec): Promise<void> {
    return null;
  }

  async setTableDescription(_table: string, _description: string, _schema?: string): Promise<string> {
    return null;
  }

  async setElementNameSql(_elementName: string, _newElementName: string, _typeOfElement: DatabaseElement, _schema?: string): Promise<string> {
    return null;
  }

  async dropElement(elementName: string, typeOfElement: DatabaseElement, schema?: string): Promise<void> {
    const target = typeOfElement === DatabaseElement.SCHEMA
      ? [this.catalog, elementName].filter((p) => !!p).map(wrapIdentifier).join(".")
      : this.qualified(elementName, schema);
    await this.driverExecuteSingle(`DROP ${typeOfElement} ${target}`);
  }

  async truncateElementSql(_elementName: string, _typeOfElement: DatabaseElement, _schema?: string): Promise<string> {
    return null;
  }

  async truncateAllTables(_schema?: string): Promise<void> {
    return null;
  }

  async duplicateTable(_tableName: string, _duplicateTableName: string, _schema?: string): Promise<void> {
    return null;
  }

  async duplicateTableSql(_tableName: string, _duplicateTableName: string, _schema?: string): Promise<string> {
    return null;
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

  async createDatabase(_databaseName?: string, _charset?: string, _collation?: string): Promise<string> {
    // Catalogs are configured on the Trino server, not created by clients.
    return null;
  }

  async createDatabaseSQL(): Promise<string> {
    return null;
  }

  // ********************************************************************
  // Driver
  // ********************************************************************

  private async meta(sql: string): Promise<{ rows: Record<string, any>[] }> {
    const result = await this.driverExecuteSingle(sql, { overrideReadonly: true });
    return { rows: result.rows as Record<string, any>[] };
  }

  protected async rawExecuteQuery(q: string, options: any = {}): Promise<TrinoResult | TrinoResult[]> {
    if (!this.client) throw new Error("Trino is not connected");
    const arrayMode = !!options.arrayMode;
    const statements: IdentifyResult[] = options.statements?.length ? options.statements : this.identifyCommands(q);
    const results: TrinoResult[] = [];

    for (const statement of statements) {
      const text = stripSemicolon(statement.text);
      if (!text) continue;
      const iterable: any = await this.client.query(text);
      let columns: { name: string; type: string }[] = [];
      const data: any[][] = [];
      let queryId: string;
      let updateCount: number;
      for await (const page of iterable) {
        if (page?.error) {
          throw trinoError(page.error);
        }
        queryId = page?.id ?? queryId;
        if (options.tracker && queryId) options.tracker.queryId = queryId;
        if (page?.columns?.length && !columns.length) columns = page.columns;
        if (page?.data) data.push(...page.data);
        if (!_.isNil(page?.updateCount)) updateCount = Number(page.updateCount);
      }
      const names = columns.map((c) => c.name);
      results.push({
        columns,
        rows: arrayMode ? data : data.map((row) => _.zipObject(names, row)),
        arrayMode,
        queryId,
        updateCount,
        statement,
      });
    }

    return options.multiple ? results : results[0];
  }

  protected parseQueryResultColumns(qr: TrinoResult): BksField[] {
    return qr.columns.map((c) => this.parseTableColumn(c));
  }

  protected parseTableColumn(column: { name: string; type: string }): BksField {
    return { name: column.name, bksType: /^varbinary/i.test(column.type || "") ? "BINARY" : "UNKNOWN" };
  }
}
