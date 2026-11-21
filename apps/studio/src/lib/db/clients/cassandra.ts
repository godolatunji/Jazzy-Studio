import * as cassandra from "cassandra-driver";
import fs from "fs";
import _ from "lodash";
import rawLog from "@bksLogger";
import { IdentifyResult } from "sql-query-identifier/lib/defines";
import { CassandraChangeBuilder } from "@shared/lib/sql/change_builder/CassandraChangeBuilder";
import { ChangeBuilderBase } from "@shared/lib/sql/change_builder/ChangeBuilderBase";
import { CassandraData } from "@shared/lib/dialects/cassandra";
import { AlterTableSpec, IndexAlterations, TableKey } from "@shared/lib/dialects/models";
import { createCancelablePromise } from "@/common/utils";
import { errors } from "@/lib/errors";
import {
  BeeCursor,
  BksField,
  BksFieldType,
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
  TableInsert,
  TableOrView,
  TableProperties,
  TableResult,
  TableTrigger,
  TableUpdate,
  TableUpdateResult,
} from "../models";
import { DatabaseElement, IDbConnectionDatabase } from "../types";
import { IDbConnectionServer } from "../backendTypes";
import { AppContextProvider, BaseQueryResult, BasicDatabaseClient } from "./BasicDatabaseClient";
import { errorMessages } from "./utils";
import { CassandraTypeInfo, convertValueByType, typeInfoToString } from "./cassandra/valueConverter";

const log = rawLog.scope("cassandra");

const cassandraContext: AppContextProvider = {
  getExecutionContext() {
    return null;
  },
  async logQuery() {
    return null;
  },
};

/** Rows fetched for a single editor query before the result is truncated */
const MAX_QUERY_ROWS = 50000;
const QUERY_PAGE_SIZE = 5000;
const DEFAULT_REPLICATION = "{'class': 'SimpleStrategy', 'replication_factor': 1}";
const READ_ONLY_KEYWORDS = ["SELECT", "DESCRIBE", "DESC", "LIST", "USE"];

type DriverColumn = { name: string; type: CassandraTypeInfo };

export interface CassandraResult extends BaseQueryResult {
  columns: DriverColumn[];
  rows: Record<string, any>[];
  rowCount: number;
  pageState: string | null;
  command: string;
  truncated?: boolean;
}

export interface CassandraTableResult extends TableResult {
  pageState?: string | null;
}

interface SelectTopOptions {
  table: string;
  schema?: string;
  filters?: string | TableFilter[];
  orderBy?: OrderBy[];
  selects?: string[];
  limit?: number;
  /** column name -> CQL type, used to coerce filter values */
  columnTypes?: Record<string, string>;
  /** render values as CQL literals instead of `?` placeholders */
  inline?: boolean;
}

interface BuiltQuery {
  query: string;
  countQuery: string;
  params: any[];
}

// ---------------------------------------------------------------------------
// CQL text helpers
// ---------------------------------------------------------------------------

/**
 * Splits a CQL script into statements. Respects quoted strings and
 * identifiers, `$$` bodies, comments, and keeps a
 * `BEGIN BATCH ... APPLY BATCH` block together as one statement.
 */
export function splitCqlStatements(text: string): string[] {
  const statements: string[] = [];
  let current = "";
  let i = 0;

  const isBatchOpen = (stmt: string) => {
    const trimmed = stmt.trim();
    return /^BEGIN\s+((UNLOGGED|COUNTER)\s+)?BATCH\b/i.test(trimmed) && !/\bAPPLY\s+BATCH\s*$/i.test(trimmed);
  };

  const push = () => {
    const trimmed = current.trim();
    if (trimmed) statements.push(trimmed);
    current = "";
  };

  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];

    // line comments
    if ((ch === "-" && next === "-") || (ch === "/" && next === "/")) {
      const end = text.indexOf("\n", i);
      i = end === -1 ? text.length : end;
      continue;
    }
    // block comments
    if (ch === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
      current += " ";
      continue;
    }
    // $$ function bodies
    if (ch === "$" && next === "$") {
      const end = text.indexOf("$$", i + 2);
      const stop = end === -1 ? text.length : end + 2;
      current += text.slice(i, stop);
      i = stop;
      continue;
    }
    // quoted strings / identifiers, with doubled quote escapes
    if (ch === "'" || ch === '"') {
      let j = i + 1;
      while (j < text.length) {
        if (text[j] === ch) {
          if (text[j + 1] === ch) {
            j += 2;
            continue;
          }
          break;
        }
        j++;
      }
      current += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (ch === ";") {
      if (isBatchOpen(current)) {
        current += ch;
      } else {
        push();
      }
      i++;
      continue;
    }
    current += ch;
    i++;
  }
  push();
  return statements;
}

function firstKeyword(statement: string): string {
  const match = statement.trim().match(/^([A-Za-z]+)/);
  return match ? match[1].toUpperCase() : "";
}

function escapeCqlString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Renders a JS value as a CQL literal (used for generated, human-readable SQL) */
export function toCqlLiteral(value: any): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (value instanceof Date) return escapeCqlString(value.toISOString());
  if (Buffer.isBuffer(value)) return "0x" + value.toString("hex");
  if (value instanceof cassandra.types.Tuple) {
    return `(${value.elements.map((v) => toCqlLiteral(v)).join(", ")})`;
  }
  if (
    value instanceof cassandra.types.Long ||
    value instanceof cassandra.types.Integer ||
    value instanceof cassandra.types.BigDecimal
  ) {
    return value.toString();
  }
  if (
    value instanceof cassandra.types.Uuid ||
    value instanceof cassandra.types.Duration
  ) {
    return value.toString();
  }
  if (
    value instanceof cassandra.types.LocalDate ||
    value instanceof cassandra.types.LocalTime ||
    value instanceof cassandra.types.InetAddress
  ) {
    return escapeCqlString(value.toString());
  }
  if (Array.isArray(value)) return `[${value.map((v) => toCqlLiteral(v)).join(", ")}]`;
  if (value instanceof Set) return `{${Array.from(value).map((v) => toCqlLiteral(v)).join(", ")}}`;
  if (_.isPlainObject(value)) {
    return `{${Object.entries(value).map(([k, v]) => `${escapeCqlString(k)}: ${toCqlLiteral(v)}`).join(", ")}}`;
  }
  return escapeCqlString(String(value));
}

/** Strips `frozen<...>` wrappers and returns the outer type name */
function baseType(cqlType?: string): string {
  if (!cqlType) return "";
  let t = cqlType.trim().toLowerCase();
  const frozen = t.match(/^frozen\s*<(.*)>$/);
  if (frozen) t = frozen[1].trim();
  const generic = t.match(/^([a-z_]+)\s*</);
  return generic ? generic[1] : t;
}

const NATIVE_TYPES = new Set([
  "ascii", "bigint", "blob", "boolean", "counter", "date", "decimal", "double", "duration",
  "float", "inet", "int", "smallint", "text", "time", "timestamp", "timeuuid", "tinyint",
  "uuid", "varchar", "varint",
]);

/**
 * Converts a value coming from the UI (usually a string) into something the
 * driver can encode for the given column type when the statement is prepared.
 */
export function coerceValue(value: any, cqlType?: string): any {
  if (value === null || value === undefined) return null;
  if (!cqlType || typeof value !== "string") return value;
  const type = baseType(cqlType);
  const trimmed = value.trim();
  try {
    switch (type) {
      case "int":
      case "smallint":
      case "tinyint":
      case "float":
      case "double":
        return trimmed === "" ? null : Number(trimmed);
      case "bigint":
      case "counter":
        return cassandra.types.Long.fromString(trimmed);
      case "varint":
        return cassandra.types.Integer.fromString(trimmed);
      case "decimal":
        return cassandra.types.BigDecimal.fromString(trimmed);
      case "boolean":
        return ["true", "1", "yes", "t"].includes(trimmed.toLowerCase());
      case "blob":
        return Buffer.from(trimmed.replace(/^0x/i, ""), "hex");
      case "date":
        return cassandra.types.LocalDate.fromString(trimmed);
      case "time":
        return cassandra.types.LocalTime.fromString(trimmed);
      case "inet":
        return cassandra.types.InetAddress.fromString(trimmed);
      case "duration":
        return cassandra.types.Duration.fromString(trimmed);
      case "tuple": {
        const parsed = JSON.parse(trimmed);
        return Array.isArray(parsed) ? cassandra.types.Tuple.fromArray(parsed) : parsed;
      }
      default:
        if (NATIVE_TYPES.has(type)) return value;
        // collections and user defined types arrive as JSON text from the editor
        return JSON.parse(trimmed);
    }
  } catch (e) {
    log.debug(`Could not coerce value for type ${cqlType}`, e);
    return value;
  }
}

export function cqlTypeToBksType(cqlType?: string): BksFieldType {
  switch (baseType(cqlType)) {
    case "int":
    case "smallint":
    case "tinyint":
    case "bigint":
    case "counter":
    case "varint":
      return "INTEGER";
    case "float":
    case "double":
      return "FLOAT";
    case "decimal":
      return "DECIMAL";
    case "boolean":
      return "BOOLEAN";
    case "uuid":
    case "timeuuid":
      return "UUID";
    case "timestamp":
    case "date":
      return "DATETIME";
    case "duration":
      return "DURATION";
    case "text":
    case "varchar":
    case "ascii":
    case "inet":
    case "time":
      return "STRING";
    case "list":
    case "set":
    case "tuple":
    case "vector":
      return "ARRAY";
    case "map":
      return "OBJECT";
    case "blob":
      return "UNKNOWN";
    default:
      // user defined types are objects
      return cqlType ? "OBJECT" : "UNKNOWN";
  }
}

const KIND_ORDER: Record<string, number> = {
  partition_key: 0,
  clustering: 1,
  static: 2,
  regular: 3,
};

function convertRow(row: any, columns: DriverColumn[]): Record<string, any> {
  const result: Record<string, any> = {};
  columns.forEach((col) => {
    result[col.name] = convertValueByType(row?.[col.name], col.type);
  });
  return result;
}

// ---------------------------------------------------------------------------
// Cursor
// ---------------------------------------------------------------------------

export class CassandraCursor extends BeeCursor {
  private pageState: string | null = null;
  private done = false;
  private driverColumns: DriverColumn[] | null = null;

  constructor(
    private client: cassandra.Client,
    private query: string,
    private params: any[],
    chunkSize: number,
    private prepare = true
  ) {
    super(chunkSize);
  }

  get columns(): TableColumn[] | null {
    if (!this.driverColumns) return null;
    return this.driverColumns.map((c) => ({
      columnName: c.name,
      dataType: typeInfoToString(c.type),
    }));
  }

  async start(): Promise<void> {
    this.done = false;
    this.pageState = null;
  }

  async read(): Promise<any[][]> {
    // Filtered pages can come back empty while more pages remain
    while (!this.done) {
      const result = await this.client.execute(this.query, this.params, {
        prepare: this.prepare,
        fetchSize: this.chunkSize,
        pageState: this.pageState ?? undefined,
      });
      this.driverColumns = (result.columns as DriverColumn[]) ?? this.driverColumns ?? [];
      this.pageState = result.pageState ?? null;
      if (!this.pageState) this.done = true;
      const rows = (result.rows ?? []).map((row) => {
        const converted = convertRow(row, this.driverColumns);
        return this.driverColumns.map((c) => converted[c.name]);
      });
      if (rows.length) return rows;
    }
    return [];
  }

  async cancel(): Promise<void> {
    this.done = true;
  }
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class CassandraClient extends BasicDatabaseClient<CassandraResult> {
  client: cassandra.Client;

  constructor(server: IDbConnectionServer, database: IDbConnectionDatabase) {
    super(null, cassandraContext, server, database);
    this.dialect = "generic";
    this.readOnlyMode = server?.config?.readOnlyMode || false;
  }

  // Connection ***************************************************************

  protected buildClientOptions(): cassandra.ClientOptions {
    const config = this.server.config;
    const host = config.localHost || config.host || "localhost";
    const port = Number(config.localPort || config.port || 9042);

    const options: cassandra.ClientOptions = {
      contactPoints: [host],
      localDataCenter: config.cassandraOptions?.localDataCenter || "datacenter1",
      protocolOptions: { port },
      keyspace: this.db || undefined,
      socketOptions: {
        connectTimeout: 15000,
      },
    };

    if (config.user) {
      options.authProvider = new cassandra.auth.PlainTextAuthProvider(config.user, config.password || "");
    }

    if (config.ssh && config.localHost) {
      // Peers advertise their own addresses, which are not reachable through
      // the tunnel, so send every connection to the tunnel endpoint.
      // The typings only declare the interface, but the driver checks for an
      // instance of its AddressTranslator class.
      const Translator = (cassandra.policies.addressResolution as any).AddressTranslator;
      const translator: cassandra.policies.addressResolution.AddressTranslator = new Translator();
      translator.translate = (_address: string, _port: number, callback: (endpoint: string) => void) => {
        callback(`${host}:${port}`);
      };
      options.policies = { addressResolution: translator };
    }

    if (config.ssl) {
      const sslOptions: Record<string, any> = {
        rejectUnauthorized: config.sslRejectUnauthorized ?? false,
      };
      if (config.sslCaFile) sslOptions.ca = [fs.readFileSync(config.sslCaFile)];
      if (config.sslCertFile) sslOptions.cert = fs.readFileSync(config.sslCertFile);
      if (config.sslKeyFile) sslOptions.key = fs.readFileSync(config.sslKeyFile);
      options.sslOptions = sslOptions;
    }

    return options;
  }

  async connect(): Promise<void> {
    await super.connect();
    this.client = new cassandra.Client(this.buildClientOptions());
    await this.client.connect();
  }

  async disconnect(): Promise<void> {
    if (this.client) {
      await this.client.shutdown();
      this.client = null;
    }
    await super.disconnect();
  }

  // Metadata *****************************************************************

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

  async versionString(): Promise<string> {
    const result = await this.client.execute("SELECT release_version FROM system.local");
    return result.rows?.[0]?.release_version ?? "";
  }

  async defaultSchema(): Promise<string | null> {
    return null;
  }

  getBuilder(table: string, schema?: string): ChangeBuilderBase | Promise<ChangeBuilderBase> {
    return this.listTableColumns(table, schema).then((columns) => {
      const builder = new CassandraChangeBuilder(table, columns);
      if (schema) builder.schema = schema;
      return builder;
    });
  }

  wrapIdentifier(value: string): string {
    return CassandraData.wrapIdentifier(value);
  }

  protected keyspaceOf(schema?: string): string | null {
    return schema || this.db || null;
  }

  protected tableRef(table: string, schema?: string): string {
    const keyspace = schema || this.db;
    return keyspace
      ? `${this.wrapIdentifier(keyspace)}.${this.wrapIdentifier(table)}`
      : this.wrapIdentifier(table);
  }

  protected async systemQuery(query: string, params: any[] = []): Promise<any[]> {
    const result = await this.client.execute(query, params, { prepare: params.length > 0 });
    return result.rows ?? [];
  }

  // Listing ******************************************************************

  async listDatabases(_filter?: DatabaseFilterOptions): Promise<string[]> {
    const rows = await this.systemQuery("SELECT keyspace_name FROM system_schema.keyspaces");
    return rows.map((r) => r.keyspace_name).sort();
  }

  async listSchemas(_filter?: SchemaFilterOptions): Promise<string[]> {
    return [];
  }

  async listTables(filter?: FilterOptions): Promise<TableOrView[]> {
    const keyspace = this.keyspaceOf(filter?.schema);
    if (!keyspace) return [];
    const rows = await this.systemQuery(
      "SELECT table_name FROM system_schema.tables WHERE keyspace_name = ?",
      [keyspace]
    );
    return rows
      .map((r) => ({ name: r.table_name, entityType: "table" as const }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async listViews(filter?: FilterOptions): Promise<TableOrView[]> {
    const keyspace = this.keyspaceOf(filter?.schema);
    if (!keyspace) return [];
    const rows = await this.systemQuery(
      "SELECT view_name FROM system_schema.views WHERE keyspace_name = ?",
      [keyspace]
    );
    return rows
      .map((r) => ({ name: r.view_name, entityType: "view" as const }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  async listMaterializedViews(_filter?: FilterOptions): Promise<TableOrView[]> {
    // Cassandra materialized views are listed as views
    return [];
  }

  async listMaterializedViewColumns(table: string, schema?: string): Promise<TableColumn[]> {
    return await this.listTableColumns(table, schema);
  }

  async listRoutines(filter?: FilterOptions): Promise<Routine[]> {
    const keyspace = this.keyspaceOf(filter?.schema);
    if (!keyspace) return [];

    const functions = await this.systemQuery(
      "SELECT function_name, argument_names, argument_types, return_type FROM system_schema.functions WHERE keyspace_name = ?",
      [keyspace]
    );
    const aggregates = await this.systemQuery(
      "SELECT aggregate_name, argument_types, return_type FROM system_schema.aggregates WHERE keyspace_name = ?",
      [keyspace]
    );

    const routines: Routine[] = [
      ...functions.map((f) => ({
        id: `${f.function_name}(${(f.argument_types ?? []).join(", ")})`,
        name: f.function_name,
        entityType: "routine" as const,
        type: "function" as const,
        returnType: f.return_type,
        routineParams: (f.argument_names ?? []).map((name: string, i: number) => ({
          name,
          type: f.argument_types?.[i],
        })),
      })),
      ...aggregates.map((a) => ({
        id: `${a.aggregate_name}(${(a.argument_types ?? []).join(", ")})`,
        name: a.aggregate_name,
        entityType: "routine" as const,
        type: "aggregate" as const,
        returnType: a.return_type,
        routineParams: (a.argument_types ?? []).map((type: string, i: number) => ({
          name: `arg${i + 1}`,
          type,
        })),
      })),
    ];
    return routines.sort((a, b) => a.name.localeCompare(b.name));
  }

  async listTableColumns(table?: string, schema?: string): Promise<ExtendedTableColumn[]> {
    const keyspace = this.keyspaceOf(schema);
    if (!keyspace) return [];

    const rows = table
      ? await this.systemQuery(
        "SELECT table_name, column_name, type, kind, position FROM system_schema.columns WHERE keyspace_name = ? AND table_name = ?",
        [keyspace, table]
      )
      : await this.systemQuery(
        "SELECT table_name, column_name, type, kind, position FROM system_schema.columns WHERE keyspace_name = ?",
        [keyspace]
      );

    const sorted = _.sortBy(rows, [
      (r) => r.table_name,
      (r) => KIND_ORDER[r.kind] ?? 4,
      (r) => (r.kind === "partition_key" || r.kind === "clustering" ? r.position : 0),
      (r) => r.column_name,
    ]);

    const positions: Record<string, number> = {};
    return sorted.map((r) => {
      const position = positions[r.table_name] ?? 0;
      positions[r.table_name] = position + 1;
      const isKey = r.kind === "partition_key" || r.kind === "clustering";
      return {
        ordinalPosition: position,
        schemaName: schema || undefined,
        tableName: r.table_name,
        columnName: r.column_name,
        dataType: r.type,
        nullable: !isKey,
        primaryKey: isKey,
        hasDefault: false,
        generated: false,
        extra: r.kind === "static" ? "static" : undefined,
        bksField: this.parseTableColumn({ column_name: r.column_name, type: r.type }),
      };
    });
  }

  protected parseTableColumn(column: { column_name: string; type: string }): BksField {
    return {
      name: column.column_name,
      bksType: cqlTypeToBksType(column.type),
    };
  }

  async listTableTriggers(_table: string, _schema?: string): Promise<TableTrigger[]> {
    return [];
  }

  async listTableIndexes(table: string, schema?: string): Promise<TableIndex[]> {
    const keyspace = this.keyspaceOf(schema);
    if (!keyspace) return [];
    const rows = await this.systemQuery(
      "SELECT index_name, kind, options FROM system_schema.indexes WHERE keyspace_name = ? AND table_name = ?",
      [keyspace, table]
    );
    return rows.map((r) => {
      const target: string = r.options?.target ?? "";
      // targets look like `col`, `"Col"`, `keys(col)`, `values(col)`, `full(col)`
      const columnName = target.replace(/^[a-z_]+\((.*)\)$/i, "$1").replace(/^"(.*)"$/, "$1");
      return {
        id: r.index_name,
        table,
        schema: schema ?? null,
        name: r.index_name,
        columns: columnName ? [{ name: columnName, order: "ASC" as const }] : [],
        unique: false,
        primary: false,
      };
    });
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

  async getPrimaryKeys(table: string, schema?: string): Promise<PrimaryKeyColumn[]> {
    const columns = await this.listTableColumns(table, schema);
    return columns
      .filter((c) => c.primaryKey)
      .map((c, i) => ({ columnName: c.columnName, position: i }));
  }

  async getPrimaryKey(table: string, schema?: string): Promise<string | null> {
    const keys = await this.getPrimaryKeys(table, schema);
    return keys.length === 1 ? keys[0].columnName : null;
  }

  async getTableProperties(table: string, schema?: string): Promise<TableProperties | null> {
    const keyspace = this.keyspaceOf(schema);
    let description: string | undefined;
    if (keyspace) {
      const rows = await this.systemQuery(
        "SELECT comment FROM system_schema.tables WHERE keyspace_name = ? AND table_name = ?",
        [keyspace, table]
      );
      description = rows[0]?.comment || undefined;
    }
    return {
      description,
      indexes: await this.listTableIndexes(table, schema),
      relations: [],
      triggers: [],
    };
  }

  // Scripts ******************************************************************

  async getTableCreateScript(table: string, schema?: string): Promise<string> {
    const keyspace = this.keyspaceOf(schema);
    const columns = await this.listTableColumns(table, schema);
    const clustering = keyspace
      ? await this.systemQuery(
        "SELECT column_name, clustering_order, kind, position FROM system_schema.columns WHERE keyspace_name = ? AND table_name = ?",
        [keyspace, table]
      )
      : [];
    return this.buildCreateStatement(`TABLE ${this.tableRef(table, keyspace)}`, columns, clustering, true);
  }

  private buildCreateStatement(
    head: string,
    columns: ExtendedTableColumn[],
    clusteringRows: any[],
    includeTypes: boolean,
    asSelect?: string
  ): string {
    const partition = _.sortBy(clusteringRows.filter((r) => r.kind === "partition_key"), "position")
      .map((r) => this.wrapIdentifier(r.column_name));
    const clusteringCols = _.sortBy(clusteringRows.filter((r) => r.kind === "clustering"), "position");
    const clusteringKeys = clusteringCols.map((r) => this.wrapIdentifier(r.column_name));

    const partitionPart = partition.length > 1 ? `(${partition.join(", ")})` : partition[0];
    const primaryKey = [partitionPart, ...clusteringKeys].filter(Boolean).join(", ");

    const lines: string[] = [];
    if (includeTypes) {
      columns.forEach((c) => {
        lines.push(`  ${this.wrapIdentifier(c.columnName)} ${c.dataType}${c.extra === "static" ? " STATIC" : ""}`);
      });
    }
    if (primaryKey) lines.push(`  PRIMARY KEY (${primaryKey})`);

    const order = clusteringCols
      .map((r) => `${this.wrapIdentifier(r.column_name)} ${String(r.clustering_order || "asc").toUpperCase()}`);
    const withClause = order.length ? `\nWITH CLUSTERING ORDER BY (${order.join(", ")})` : "";

    if (asSelect) {
      return `CREATE MATERIALIZED VIEW ${head} AS\n${asSelect}\nPRIMARY KEY (${primaryKey})${withClause};`;
    }
    return `CREATE ${head} (\n${lines.join(",\n")}\n)${withClause};`;
  }

  async getViewCreateScript(view: string, schema?: string): Promise<string[]> {
    const keyspace = this.keyspaceOf(schema);
    if (!keyspace) return [];
    const rows = await this.systemQuery(
      "SELECT base_table_name, where_clause, include_all_columns FROM system_schema.views WHERE keyspace_name = ? AND view_name = ?",
      [keyspace, view]
    );
    const viewRow = rows[0];
    if (!viewRow) return [];
    const columns = await this.listTableColumns(view, schema);
    const keyRows = await this.systemQuery(
      "SELECT column_name, clustering_order, kind, position FROM system_schema.columns WHERE keyspace_name = ? AND table_name = ?",
      [keyspace, view]
    );
    const selectList = viewRow.include_all_columns
      ? "*"
      : columns.map((c) => this.wrapIdentifier(c.columnName)).join(", ");
    const select = `SELECT ${selectList}\nFROM ${this.tableRef(viewRow.base_table_name, keyspace)}\nWHERE ${viewRow.where_clause}`;
    return [this.buildCreateStatement(this.tableRef(view, keyspace), columns, keyRows, false, select)];
  }

  async getMaterializedViewCreateScript(view: string, schema?: string): Promise<string[]> {
    return await this.getViewCreateScript(view, schema);
  }

  async getRoutineCreateScript(routine: string, type: string, schema?: string): Promise<string[]> {
    const keyspace = this.keyspaceOf(schema);
    if (!keyspace) return [];
    const name = `${this.wrapIdentifier(keyspace)}.${this.wrapIdentifier(routine)}`;

    if (type === "aggregate") {
      const rows = await this.systemQuery(
        "SELECT argument_types, state_func, state_type, final_func, initcond FROM system_schema.aggregates WHERE keyspace_name = ? AND aggregate_name = ?",
        [keyspace, routine]
      );
      return rows.map((r) => [
        `CREATE AGGREGATE ${name} (${(r.argument_types ?? []).join(", ")})`,
        `SFUNC ${r.state_func}`,
        `STYPE ${r.state_type}`,
        r.final_func ? `FINALFUNC ${r.final_func}` : null,
        r.initcond ? `INITCOND ${r.initcond}` : null,
      ].filter(Boolean).join("\n") + ";");
    }

    const rows = await this.systemQuery(
      "SELECT argument_names, argument_types, return_type, language, body, called_on_null_input FROM system_schema.functions WHERE keyspace_name = ? AND function_name = ?",
      [keyspace, routine]
    );
    return rows.map((r) => {
      const args = (r.argument_names ?? [])
        .map((arg: string, i: number) => `${this.wrapIdentifier(arg)} ${r.argument_types?.[i]}`)
        .join(", ");
      return [
        `CREATE FUNCTION ${name} (${args})`,
        r.called_on_null_input ? "CALLED ON NULL INPUT" : "RETURNS NULL ON NULL INPUT",
        `RETURNS ${r.return_type}`,
        `LANGUAGE ${r.language}`,
        `AS $$${r.body}$$;`,
      ].join("\n");
    });
  }

  // Create structure *********************************************************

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
    await this.driverExecuteSingle(
      `CREATE KEYSPACE ${this.wrapIdentifier(databaseName)} WITH replication = ${DEFAULT_REPLICATION}`
    );
    return databaseName;
  }

  async createDatabaseSQL(): Promise<string> {
    return `CREATE KEYSPACE keyspace_name WITH replication = ${DEFAULT_REPLICATION};`;
  }

  // Changes ******************************************************************

  async alterTable(change: AlterTableSpec): Promise<void> {
    const sql = await this.alterTableSql(change);
    if (!sql) return;
    // the driver only accepts one statement per request
    for (const statement of splitCqlStatements(sql)) {
      await this.driverExecuteSingle(statement);
    }
  }

  async alterIndexSql(changes: IndexAlterations): Promise<string | null> {
    const { table, schema, additions = [], drops = [] } = changes;
    const keyspace = this.keyspaceOf(schema);
    const statements: string[] = [];
    additions.forEach((spec) => {
      const column = spec.columns?.[0]?.name;
      if (!column) return;
      const name = spec.name ? `${this.wrapIdentifier(spec.name)} ` : "";
      statements.push(`CREATE INDEX IF NOT EXISTS ${name}ON ${this.tableRef(table, keyspace)} (${this.wrapIdentifier(column)})`);
    });
    drops.forEach((spec) => {
      const name = keyspace
        ? `${this.wrapIdentifier(keyspace)}.${this.wrapIdentifier(spec.name)}`
        : this.wrapIdentifier(spec.name);
      statements.push(`DROP INDEX IF EXISTS ${name}`);
    });
    return statements.length ? statements.join(";\n") + ";" : null;
  }

  async alterIndex(changes: IndexAlterations): Promise<void> {
    const sql = await this.alterIndexSql(changes);
    if (!sql) return;
    for (const statement of splitCqlStatements(sql)) {
      await this.driverExecuteSingle(statement);
    }
  }

  async alterRelationSql(): Promise<string | null> {
    return null;
  }

  async alterRelation(): Promise<void> {
    throw new Error("Relations are not supported in Cassandra");
  }

  async setTableDescription(table: string, description: string, schema?: string): Promise<string> {
    await this.driverExecuteSingle(
      `ALTER TABLE ${this.tableRef(table, schema)} WITH comment = ${escapeCqlString(description ?? "")}`
    );
    return description;
  }

  async setElementNameSql(_elementName: string, _newElementName: string, _typeOfElement: DatabaseElement, _schema?: string): Promise<string> {
    // Cassandra can't rename tables, views or keyspaces
    return "";
  }

  async dropElement(elementName: string, typeOfElement: DatabaseElement, schema?: string): Promise<void> {
    let sql: string;
    switch (typeOfElement) {
      case DatabaseElement.TABLE:
        sql = `DROP TABLE ${this.tableRef(elementName, schema)}`;
        break;
      case DatabaseElement.VIEW:
      case DatabaseElement["MATERIALIZED-VIEW"]:
        sql = `DROP MATERIALIZED VIEW ${this.tableRef(elementName, schema)}`;
        break;
      case DatabaseElement.DATABASE:
      case DatabaseElement.SCHEMA:
        sql = `DROP KEYSPACE ${this.wrapIdentifier(elementName)}`;
        break;
      default:
        throw new Error(`Cannot drop ${typeOfElement} in Cassandra`);
    }
    await this.driverExecuteSingle(sql);
  }

  async truncateElementSql(elementName: string, typeOfElement: DatabaseElement, schema?: string): Promise<string> {
    if (typeOfElement !== DatabaseElement.TABLE) return "";
    return `TRUNCATE ${this.tableRef(elementName, schema)}`;
  }

  async truncateAllTables(schema?: string): Promise<void> {
    const tables = await this.listTables({ schema });
    for (const table of tables) {
      await this.driverExecuteSingle(`TRUNCATE ${this.tableRef(table.name, schema)}`);
    }
  }

  async duplicateTable(_tableName: string, _duplicateTableName: string, _schema?: string): Promise<void> {
    throw new Error("Duplicating tables is not supported in Cassandra");
  }

  async duplicateTableSql(_tableName: string, _duplicateTableName: string, _schema?: string): Promise<string> {
    throw new Error("Duplicating tables is not supported in Cassandra");
  }

  protected async columnTypeMap(table: string, schema?: string): Promise<Record<string, string>> {
    const columns = await this.listTableColumns(table, schema);
    return Object.fromEntries(columns.map((c) => [c.columnName, c.dataType]));
  }

  private whereForKeys(primaryKeys: { column: string; value: any }[], types: Record<string, string>) {
    const params: any[] = [];
    const clause = primaryKeys.map((pk) => {
      params.push(coerceValue(pk.value, types[pk.column]));
      return `${this.wrapIdentifier(pk.column)} = ?`;
    }).join(" AND ");
    return { clause, params };
  }

  async executeApplyChanges(changes: TableChanges): Promise<TableUpdateResult[]> {
    const typeCache = new Map<string, Record<string, string>>();
    const typesFor = async (table: string, schema?: string) => {
      const key = `${schema ?? ""}.${table}`;
      if (!typeCache.has(key)) typeCache.set(key, await this.columnTypeMap(table, schema));
      return typeCache.get(key);
    };

    for (const insert of changes.inserts ?? []) {
      await this.insertRows(insert, await typesFor(insert.table, insert.schema));
    }

    const results: TableUpdateResult[] = [];
    for (const update of changes.updates ?? []) {
      const types = await typesFor(update.table, update.schema);
      const updated = await this.updateRow(update, types);
      if (updated) results.push(updated);
    }

    for (const del of changes.deletes ?? []) {
      await this.deleteRow(del, await typesFor(del.table, del.schema));
    }

    return results;
  }

  private async execWrite(query: string, params: any[]) {
    if (this.readOnlyMode) throw new Error(errorMessages.readOnly);
    log.debug("executing", query);
    await this.client.execute(query, params, { prepare: true });
  }

  private async insertRows(insert: TableInsert, types: Record<string, string>) {
    for (const row of insert.data) {
      const columns = Object.keys(row);
      if (!columns.length) continue;
      const query = `INSERT INTO ${this.tableRef(insert.table, insert.schema)} (${columns.map((c) => this.wrapIdentifier(c)).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;
      await this.execWrite(query, columns.map((c) => coerceValue(row[c], types[c])));
    }
  }

  private async updateRow(update: TableUpdate, types: Record<string, string>) {
    if (update.primaryKeys.some((pk) => pk.column === update.column)) {
      throw new Error("Primary key columns cannot be updated in Cassandra");
    }
    const where = this.whereForKeys(update.primaryKeys, types);
    const table = this.tableRef(update.table, update.schema);
    await this.execWrite(
      `UPDATE ${table} SET ${this.wrapIdentifier(update.column)} = ? WHERE ${where.clause}`,
      [coerceValue(update.value, types[update.column]), ...where.params]
    );

    const result = await this.client.execute(`SELECT * FROM ${table} WHERE ${where.clause}`, where.params, { prepare: true });
    const row = result.rows?.[0];
    return row ? convertRow(row, result.columns as DriverColumn[]) : null;
  }

  private async deleteRow(del: TableDelete, types: Record<string, string>) {
    const where = this.whereForKeys(del.primaryKeys, types);
    await this.execWrite(`DELETE FROM ${this.tableRef(del.table, del.schema)} WHERE ${where.clause}`, where.params);
  }

  async applyChangesSql(changes: TableChanges): Promise<string> {
    const statements: string[] = [];
    for (const insert of changes.inserts ?? []) {
      statements.push(await this.getInsertQuery(insert));
    }
    for (const update of changes.updates ?? []) {
      const types = await this.columnTypeMap(update.table, update.schema);
      const where = update.primaryKeys
        .map((pk) => `${this.wrapIdentifier(pk.column)} = ${toCqlLiteral(coerceValue(pk.value, types[pk.column]))}`)
        .join(" AND ");
      statements.push(`UPDATE ${this.tableRef(update.table, update.schema)} SET ${this.wrapIdentifier(update.column)} = ${toCqlLiteral(coerceValue(update.value, types[update.column]))} WHERE ${where};`);
    }
    for (const del of changes.deletes ?? []) {
      const types = await this.columnTypeMap(del.table, del.schema);
      const where = del.primaryKeys
        .map((pk) => `${this.wrapIdentifier(pk.column)} = ${toCqlLiteral(coerceValue(pk.value, types[pk.column]))}`)
        .join(" AND ");
      statements.push(`DELETE FROM ${this.tableRef(del.table, del.schema)} WHERE ${where};`);
    }
    return statements.join("\n");
  }

  async getInsertQuery(tableInsert: TableInsert, _runAsUpsert = false): Promise<string> {
    // Cassandra INSERTs are always upserts
    const types = await this.columnTypeMap(tableInsert.table, tableInsert.schema);
    return tableInsert.data.map((row) => {
      const columns = Object.keys(row);
      const values = columns.map((c) => toCqlLiteral(coerceValue(row[c], types[c])));
      return `INSERT INTO ${this.tableRef(tableInsert.table, tableInsert.schema)} (${columns.map((c) => this.wrapIdentifier(c)).join(", ")}) VALUES (${values.join(", ")});`;
    }).join("\n");
  }

  async getImportSQL(importedData: any[], tableName: string, schema: string = null): Promise<string | string[]> {
    return await this.getInsertQuery({ table: tableName, schema, data: importedData });
  }

  // Table data ***************************************************************

  private buildSelectTopQueries(options: SelectTopOptions): BuiltQuery {
    const { table, schema, filters, orderBy, selects, limit, columnTypes = {}, inline = false } = options;
    const params: any[] = [];
    const bind = (value: any, column: string) => {
      const coerced = coerceValue(value, columnTypes[column]);
      if (inline) return toCqlLiteral(coerced);
      params.push(coerced);
      return "?";
    };

    const keyspace = schema || this.db;
    const from = keyspace
      ? `${this.wrapIdentifier(keyspace)}.${this.wrapIdentifier(table)}`
      : this.wrapIdentifier(table);

    const columns = !selects?.length || selects.includes("*")
      ? "*"
      : selects.map((s) => this.wrapIdentifier(s)).join(", ");

    let where = "";
    if (typeof filters === "string") {
      where = filters.trim();
    } else if (Array.isArray(filters) && filters.length) {
      where = filters.map((filter) => {
        const column = this.wrapIdentifier(filter.field);
        const type = (filter.type || "=").toLowerCase();
        switch (type) {
          case "is":
            throw new Error("Cassandra does not support filtering on null values");
          case "is not":
            return `${column} IS NOT NULL`;
          case "in":
          case "not in": {
            const values = Array.isArray(filter.value)
              ? filter.value
              : String(filter.value ?? "").split(",").map((v) => v.trim());
            const list = values.map((v) => bind(v, filter.field)).join(", ");
            return `${column} ${type.toUpperCase()} (${list})`;
          }
          case "ilike":
          case "like":
            return `${column} LIKE ${bind(filter.value, filter.field)}`;
          case "not ilike":
          case "not like":
            throw new Error("Cassandra does not support NOT LIKE filters");
          default:
            return `${column} ${filter.type} ${bind(filter.value, filter.field)}`;
        }
      }).join(" AND ");
    }

    const whereClause = where ? ` WHERE ${where}` : "";
    const orderClause = orderBy?.length
      ? ` ORDER BY ${orderBy.map((o) => `${this.wrapIdentifier(o.field)} ${o.dir?.toUpperCase() === "DESC" ? "DESC" : "ASC"}`).join(", ")}`
      : "";
    const limitClause = limit ? ` LIMIT ${Number(limit)}` : "";
    const allowFiltering = where ? " ALLOW FILTERING" : "";

    return {
      query: `SELECT ${columns} FROM ${from}${whereClause}${orderClause}${limitClause}${allowFiltering}`,
      countQuery: `SELECT COUNT(*) FROM ${from}${whereClause}${allowFiltering}`,
      params,
    };
  }

  /**
   * Reads up to `count` rows starting at `pageState`. Pages can hold fewer
   * rows than asked for (ALLOW FILTERING does that), so keep paging until
   * there are enough rows or the results run out.
   */
  private async fetchRows(query: string, params: any[], count: number, pageState: string | null) {
    const rows: any[] = [];
    let columns: DriverColumn[] = [];
    let state = pageState;
    do {
      const result = await this.client.execute(query, params, {
        prepare: true,
        fetchSize: count - rows.length,
        pageState: state ?? undefined,
      });
      columns = (result.columns as DriverColumn[]) ?? columns;
      rows.push(...(result.rows ?? []));
      state = result.pageState ?? null;
    } while (state && rows.length < count);
    return { rows, columns, pageState: state };
  }

  async selectTop(
    table: string,
    offset: number | string | null,
    limit: number,
    orderBy: OrderBy[],
    filters: string | TableFilter[],
    schema?: string,
    selects?: string[]
  ): Promise<CassandraTableResult> {
    const tableColumns = await this.listTableColumns(table, schema);
    const columnTypes = Object.fromEntries(tableColumns.map((c) => [c.columnName, c.dataType]));
    const { query, params } = this.buildSelectTopQueries({ table, schema, filters, orderBy, selects, columnTypes });

    // `offset` is a page state from a previous call, or a row offset
    let pageState: string | null = typeof offset === "string" && offset ? offset : null;
    const rowOffset = typeof offset === "number" ? offset : 0;

    if (rowOffset > 0) {
      const skipped = await this.fetchRows(query, params, rowOffset, pageState);
      pageState = skipped.pageState;
      if (!pageState) {
        return { result: [], fields: this.fieldsFor(tableColumns, []), pageState: null };
      }
    }

    // The table view asks for one row more than it shows, to find out if
    // there is a next page. The page state has to point after the rows that
    // are shown, so fetch those first and peek at the extra row separately.
    const pageSize = limit > 1 ? limit - 1 : limit;
    const page = await this.fetchRows(query, params, pageSize, pageState);
    const rows = [...page.rows];
    let columns = page.columns;

    if (limit > 1 && page.pageState) {
      const peek = await this.fetchRows(query, params, 1, page.pageState);
      rows.push(...peek.rows);
      if (peek.columns?.length) columns = peek.columns;
    }

    return {
      result: rows.map((row) => convertRow(row, columns)),
      fields: this.fieldsFor(tableColumns, columns),
      pageState: page.pageState,
    };
  }

  private fieldsFor(tableColumns: ExtendedTableColumn[], driverColumns: DriverColumn[]): BksField[] {
    if (driverColumns?.length) {
      const known = new Map(tableColumns.map((c) => [c.columnName, c.bksField]));
      return driverColumns.map((c) => known.get(c.name) ?? { name: c.name, bksType: "UNKNOWN" });
    }
    return tableColumns.map((c) => c.bksField);
  }

  async selectTopSql(
    table: string,
    _offset: number,
    limit: number,
    orderBy: OrderBy[],
    filters: string | TableFilter[],
    schema?: string,
    selects?: string[]
  ): Promise<string> {
    let columnTypes: Record<string, string> = {};
    try {
      columnTypes = await this.columnTypeMap(table, schema);
    } catch (e) {
      log.debug("could not read column types", e);
    }
    return this.buildSelectTopQueries({ table, schema, filters, orderBy, selects, limit, columnTypes, inline: true }).query;
  }

  async getQuerySelectTop(table: string, limit: number, schema?: string): Promise<string> {
    return `SELECT * FROM ${this.tableRef(table, schema)} LIMIT ${limit};`;
  }

  async getTableLength(table?: string, schema?: string): Promise<number> {
    if (!table) return 0;
    try {
      const result = await this.client.execute(`SELECT COUNT(*) FROM ${this.tableRef(table, schema)}`);
      return Number(result.rows?.[0]?.count ?? 0);
    } catch (e) {
      // counting scans the whole table and can time out on large tables
      log.warn("Could not count rows", e);
      return 0;
    }
  }

  async getFilteredDataCount(table: string, schema: string | null, filter: string): Promise<string> {
    try {
      const { countQuery, params } = this.buildSelectTopQueries({ table, schema, filters: filter });
      const result = await this.client.execute(countQuery, params, { prepare: params.length > 0 });
      return String(result.rows?.[0]?.count ?? "");
    } catch (e) {
      log.error(e);
      return "";
    }
  }

  async getQueryForFilter(filter: TableFilter): Promise<string> {
    const query = this.buildSelectTopQueries({ table: "t", filters: [filter], inline: true }).query;
    const match = query.match(/ WHERE (.*) ALLOW FILTERING$/);
    return match ? match[1] : "";
  }

  async selectTopStream(
    table: string,
    orderBy: OrderBy[],
    filters: string | TableFilter[],
    chunkSize: number,
    schema?: string
  ): Promise<StreamResults> {
    const columns = await this.listTableColumns(table, schema);
    const columnTypes = Object.fromEntries(columns.map((c) => [c.columnName, c.dataType]));
    const { query, params } = this.buildSelectTopQueries({ table, schema, filters, orderBy, columnTypes });
    const totalRows = await this.getTableLength(table, schema);
    return {
      totalRows,
      columns,
      cursor: new CassandraCursor(this.client, query, params, chunkSize, true),
    };
  }

  async queryStream(query: string, chunkSize: number): Promise<StreamResults> {
    const statements = splitCqlStatements(query);
    if (statements.length !== 1) {
      throw new Error("Streaming needs exactly one CQL statement");
    }
    this.readOnlyCheck(statements[0], {});
    return {
      totalRows: undefined,
      cursor: new CassandraCursor(this.client, statements[0], [], chunkSize, false),
    };
  }

  // Queries ******************************************************************

  protected readOnlyCheck(q: string, options: any = {}): IdentifyResult[] {
    const readOnly = this.readOnlyMode || options?.forceReadOnly;
    if (readOnly && !options?.overrideReadonly) {
      const statements = splitCqlStatements(q);
      if (statements.some((s) => !READ_ONLY_KEYWORDS.includes(firstKeyword(s)))) {
        throw new Error(errorMessages.readOnly);
      }
    }
    return [];
  }

  async query(queryText: string, _tabId?: number, options: any = {}): Promise<CancelableQuery> {
    const cancelable = createCancelablePromise(errors.CANCELED_BY_USER);
    return {
      execute: async () => {
        try {
          return await Promise.race([
            cancelable.wait(),
            this.executeQuery(queryText, options),
          ]);
        } finally {
          cancelable.discard();
        }
      },
      cancel: async () => {
        // The driver can't cancel a request in flight, stop waiting for it
        cancelable.cancel();
      },
    };
  }

  async executeQuery(queryText: string, options: any = {}): Promise<NgQueryResult[]> {
    const results = await this.driverExecuteMultiple(queryText, { ...options, fetchAll: true });
    return results.map((result) => ({
      command: result.command,
      rows: result.rows,
      fields: result.columns.map((c) => ({
        id: c.name,
        name: c.name,
        dataType: typeInfoToString(c.type),
      })),
      rowCount: result.rowCount,
      affectedRows: 0,
      truncated: result.truncated,
    }));
  }

  protected async rawExecuteQuery(q: string, options: any = {}): Promise<CassandraResult | CassandraResult[]> {
    const statements = splitCqlStatements(q);
    const results: CassandraResult[] = [];

    for (const statement of statements) {
      results.push(await this.executeStatement(statement, options));
    }

    return options.multiple ? results : results[0];
  }

  private async executeStatement(statement: string, options: any = {}): Promise<CassandraResult> {
    log.debug("executing", statement);
    const params = options.params ?? [];
    const queryOptions: cassandra.QueryOptions = {
      prepare: params.length > 0,
      fetchSize: QUERY_PAGE_SIZE,
    };

    let result = await this.client.execute(statement, params, queryOptions);
    const columns = (result.columns as DriverColumn[]) ?? [];
    const rows = (result.rows ?? []).map((row) => convertRow(row, columns));
    let truncated = false;

    // Editor queries read every page, up to a limit
    while (options.fetchAll && result.pageState) {
      if (rows.length >= MAX_QUERY_ROWS) {
        truncated = true;
        break;
      }
      result = await this.client.execute(statement, params, { ...queryOptions, pageState: result.pageState });
      rows.push(...(result.rows ?? []).map((row) => convertRow(row, columns)));
    }

    return {
      command: firstKeyword(statement),
      columns,
      rows,
      rowCount: rows.length,
      pageState: result.pageState ?? null,
      arrayMode: false,
      truncated,
    };
  }
}
