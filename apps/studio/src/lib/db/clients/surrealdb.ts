import _ from "lodash";
import {
  DateTime,
  escapeIdent,
  RecordId,
  StringRecordId,
  Surreal,
  toSurqlString,
  type AuthProvider,
} from "surrealdb";
import rawLog from "@bksLogger";
import { TableKey } from "@shared/lib/dialects/models";
import { RECORD_ID_REGEX } from "@shared/lib/dialects/surrealdb";
import { ChangeBuilderBase } from "@shared/lib/sql/change_builder/ChangeBuilderBase";
import { SurrealDBChangeBuilder } from "@shared/lib/sql/change_builder/SurrealDBChangeBuilder";
import {
  BksField,
  BksFieldType,
  CancelableQuery,
  DatabaseFilterOptions,
  ExtendedTableColumn,
  FilterOptions,
  NgQueryResult,
  OrderBy,
  PluginExecuteOptions,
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
import { IDbConnectionServer } from "../backendTypes";
import { DatabaseElement, IDbConnectionDatabase, SurrealAuthType } from "../types";
import {
  AppContextProvider,
  BaseQueryResult,
  BasicDatabaseClient,
  TableColumnMap,
} from "./BasicDatabaseClient";
import { errorMessages } from "./utils";
import {
  SurrealDBDateTimeTranscoder,
  SurrealDBDecimalTranscoder,
  SurrealDBDurationTranscoder,
  SurrealDBGeometryTranscoder,
  SurrealDBJsonTranscoder,
  SurrealDBRecordTranscoder,
  SurrealDBUuidTranscoder,
} from "../serialization/surreal_transcoders";
import {
  BooleanTranscoder,
  FloatTranscoder,
  IntegerTranscoder,
  NumberTranscoder,
} from "../serialization/transcoders";
import { SurrealDBCursor, SurrealPool } from "./surrealdb/SurrealDBCursor";
import {
  kindToBksType,
  parseFieldDefault,
  parseFieldKind,
  parseIndexDefinition,
  recordTargets,
  toPlainValue,
  unquoteIdent,
  valueToKind,
} from "./surrealdb/utils";

const log = rawLog.scope("surrealdb");

/** How many records are read to guess the fields of a schemaless table. */
const SAMPLE_SIZE = 50;

/** Statements that never write, allowed in read-only mode. */
const READ_ONLY_STATEMENTS = ["SELECT", "INFO", "SHOW", "USE", "BEGIN", "COMMIT", "CANCEL", "EXPLAIN"];

const surrealContext: AppContextProvider = {
  getExecutionContext() {
    return null;
  },
  async logQuery() {
    return null;
  },
};

interface SurrealQueryResult extends BaseQueryResult {
  rows: Record<string, any>[];
  statement: string;
}

type Bindings = Record<string, unknown>;

type InfoMap = Record<string, string>;

interface TableInfo {
  fields: InfoMap;
  indexes: InfoMap;
  events: InfoMap;
}

/** INFO output is a map of name => DEFINE statement; STRUCTURE output is a list of objects. */
function toInfoMap(value: unknown): InfoMap {
  if (!value) return {};
  if (Array.isArray(value)) {
    return Object.fromEntries(
      value
        .filter((item) => item && item.name)
        .map((item) => [String(item.name), item.definition ?? item.sql ?? JSON.stringify(toPlainValue(item))])
    );
  }
  if (_.isPlainObject(value)) {
    return _.mapValues(value as Record<string, unknown>, (v) => String(v));
  }
  return {};
}

/**
 * Split a SurrealQL script into its statements, keeping quotes, comments and
 * blocks intact. Used to look at each statement's leading keyword.
 */
export function splitSurrealStatements(text: string): string[] {
  const statements: string[] = [];
  let current = "";
  let depth = 0;
  let quote: string | null = null;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];

    if (quote) {
      current += ch;
      if (ch === "\\" && next !== undefined) {
        current += next;
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }

    // comments
    if ((ch === "-" && next === "-") || (ch === "/" && next === "/") || ch === "#") {
      const end = text.indexOf("\n", i);
      i = end === -1 ? text.length : end;
      current += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 1;
      current += " ";
      continue;
    }

    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
    } else if (ch === "⟨") {
      quote = "⟩";
    } else if (ch === "{" || ch === "(" || ch === "[") {
      depth++;
    } else if (ch === "}" || ch === ")" || ch === "]") {
      depth = Math.max(0, depth - 1);
    }

    if (ch === ";" && depth === 0) {
      if (current.trim()) statements.push(current.trim());
      current = "";
      continue;
    }

    current += ch;
  }

  if (current.trim()) statements.push(current.trim());
  return statements;
}

function leadingKeyword(statement: string): string {
  const match = statement.replace(/^[\s(]+/, "").match(/^([A-Za-z]+)/);
  return match ? match[1].toUpperCase() : "";
}

function isReadOnlyStatement(statement: string): boolean {
  const keyword = leadingKeyword(statement);
  if (!READ_ONLY_STATEMENTS.includes(keyword)) return false;
  // a subquery can write, eg. SELECT * FROM (CREATE person)
  return !/\b(CREATE|UPDATE|UPSERT|DELETE|INSERT|RELATE|DEFINE|REMOVE|ALTER|REBUILD|KILL)\b/i.test(
    statement.replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, "''")
  );
}

/** Escape a (possibly nested `a.b`) field path. */
function escapeFieldPath(field: string): string {
  if (!field || field === "*") return field;
  return escapeIdent(field);
}

function likeToRegex(pattern: string): string {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\/*]/g, "\\$&");
  return `^${escaped.replace(/%/g, ".*").replace(/_/g, ".")}$`;
}

/**
 * SQL LIKE for SurrealQL. The common shapes use the string functions; any
 * other pattern is matched as a regex literal.
 */
function likeMatcher(target: string, pattern: string, param: (value: unknown) => string): string {
  if (!/[%_]/.test(pattern)) return `${target} = ${param(pattern)}`;
  let match = pattern.match(/^%([^%_]*)%$/);
  if (match) return `string::contains(${target}, ${param(match[1])})`;
  match = pattern.match(/^([^%_]*)%$/);
  if (match) return `string::starts_with(${target}, ${param(match[1])})`;
  match = pattern.match(/^%([^%_]*)$/);
  if (match) return `string::ends_with(${target}, ${param(match[1])})`;
  return `${target} = /${likeToRegex(pattern)}/`;
}

function fieldsFromRows(rows: Record<string, any>[]): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!seen.has(key)) {
        seen.add(key);
        names.push(key);
      }
    }
  }
  return names;
}

/** Turn one statement's result into rows the result table can show. */
function resultToRows(result: unknown): Record<string, any>[] {
  if (result === null || result === undefined) return [];
  if (Array.isArray(result)) {
    return result.map((item) =>
      _.isPlainObject(item) ? (toPlainValue(item) as Record<string, any>) : { value: toPlainValue(item) }
    );
  }
  if (_.isPlainObject(result)) {
    return [toPlainValue(result) as Record<string, any>];
  }
  return [{ result: toPlainValue(result) }];
}

export class SurrealDBClient extends BasicDatabaseClient<SurrealQueryResult> {
  surreal: Surreal | null = null;
  namespace: string | undefined;
  databaseName: string | undefined;

  transcoders = [
    SurrealDBRecordTranscoder,
    SurrealDBDecimalTranscoder,
    SurrealDBDateTimeTranscoder,
    SurrealDBDurationTranscoder,
    SurrealDBUuidTranscoder,
    SurrealDBJsonTranscoder,
    SurrealDBGeometryTranscoder,
    IntegerTranscoder,
    FloatTranscoder,
    NumberTranscoder,
    BooleanTranscoder,
  ];

  /** Cursors borrow the shared connection; queries over it are multiplexed. */
  private readonly pool: SurrealPool = {
    connect: async () => {
      const surreal = this.requireConnection();
      return {
        query: (sql: string, bindings?: Bindings) => surreal.query(sql, bindings),
        release: async () => {
          // the shared connection stays open
        },
      };
    },
  };

  constructor(server: IDbConnectionServer, database: IDbConnectionDatabase) {
    super(null, surrealContext, server, database);
    this.dialect = "generic";
    this.readOnlyMode = server?.config?.readOnlyMode || false;

    // The renderer addresses a database as `namespace::database`
    const raw = database?.database ?? "";
    if (raw.includes("::")) {
      const [ns, ...rest] = raw.split("::");
      this.namespace = ns || undefined;
      this.databaseName = rest.join("::") || undefined;
    } else {
      this.namespace = database?.namespace || server?.config?.surrealDbOptions?.namespace || undefined;
      this.databaseName = raw || undefined;
    }
  }

  // Connection ******************************************************************

  async connect(signal?: AbortSignal): Promise<void> {
    // opens the ssh tunnel, if there is one
    await super.connect(signal);

    const config = this.server.config;
    const options = config.surrealDbOptions ?? {};
    const protocol = options.protocol || "ws";
    const host = this.server.sshTunnel ? config.localHost : config.host || "localhost";
    const port = this.server.sshTunnel ? config.localPort : config.port || 8000;
    const url = `${protocol}://${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}/rpc`;

    const surreal = new Surreal();
    try {
      await surreal.connect(url, {
        namespace: this.namespace,
        database: this.databaseName,
        authentication: this.buildAuthentication(),
      });
      await surreal.ready;
    } catch (error) {
      await surreal.close().catch(() => undefined);
      await super.disconnect();
      throw new Error(`Database Connection Error: ${error?.message ?? String(error)}`);
    }

    this.surreal = surreal;
  }

  async disconnect(): Promise<void> {
    if (this.surreal) {
      const surreal = this.surreal;
      this.surreal = null;
      try {
        await surreal.close();
      } catch (error) {
        log.warn("Error closing SurrealDB connection", error);
      }
    }
    await super.disconnect();
  }

  private buildAuthentication(): AuthProvider | undefined {
    const config = this.server.config;
    const options = config.surrealDbOptions ?? {};
    const username = config.user ?? "";
    const password = config.password ?? "";

    switch (options.authType) {
      case SurrealAuthType.Token:
        return options.token || undefined;
      case SurrealAuthType.Anonymous:
        return undefined;
      case SurrealAuthType.Namespace:
        return { namespace: this.namespace, username, password };
      case SurrealAuthType.Database:
        return { namespace: this.namespace, database: this.databaseName, username, password };
      case SurrealAuthType.RecordAccess:
        throw new Error("Record access authentication is not supported");
      case SurrealAuthType.Root:
        return { username, password };
      default:
        return username ? { username, password } : undefined;
    }
  }

  private requireConnection(): Surreal {
    if (!this.surreal) {
      throw new Error("Not connected to SurrealDB");
    }
    return this.surreal;
  }

  protected async checkIsConnected(): Promise<boolean> {
    return !!this.surreal?.isConnected;
  }

  // Metadata ********************************************************************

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
      filterTypes: ["standard", "ilike"],
    };
  }

  async versionString(): Promise<string> {
    try {
      const { version } = await this.requireConnection().version();
      return version?.replace(/^surrealdb-/, "") ?? "";
    } catch (error) {
      log.warn("Could not get SurrealDB version", error);
      return "";
    }
  }

  async defaultSchema(): Promise<string | null> {
    return null;
  }

  getBuilder(table: string, schema?: string): ChangeBuilderBase {
    return new SurrealDBChangeBuilder(table, schema);
  }

  wrapIdentifier(value: string): string {
    return escapeFieldPath(value);
  }

  async listCharsets(): Promise<string[]> {
    return [];
  }

  async getDefaultCharset(): Promise<string> {
    return "";
  }

  async listCollations(_charset: string): Promise<string[]> {
    return [];
  }

  // Running queries *************************************************************

  private assertReadOnly(queryText: string, options: PluginExecuteOptions & Record<string, any> = {}) {
    if (options.overrideReadonly) return;
    if (!this.readOnlyMode && !options.forceReadOnly) return;
    const statements = splitSurrealStatements(queryText);
    if (!statements.every(isReadOnlyStatement)) {
      throw new Error(errorMessages.readOnly);
    }
  }

  /** Run a script and return one result per statement. Throws on the first failed statement. */
  private async run(queryText: string, bindings?: Bindings, signal?: AbortSignal): Promise<SurrealQueryResult[]> {
    let query = this.requireConnection().query(queryText, bindings);
    if (signal) query = query.signal(signal);

    const responses = await query.responses();
    const statements = splitSurrealStatements(queryText);

    for (const response of responses) {
      if (response.success === false) {
        throw (response as { error: Error }).error;
      }
    }

    return responses.map((response, index) => {
      const rows = response.success ? resultToRows(response.result) : [];
      return {
        columns: fieldsFromRows(rows).map((name) => ({ name })),
        rows,
        arrayMode: false,
        statement: statements[index] ?? queryText,
      };
    });
  }

  private toNgResults(results: SurrealQueryResult[]): NgQueryResult[] {
    return results.map((result) => ({
      command: leadingKeyword(result.statement) || result.statement,
      rows: result.rows,
      fields: result.columns.map((c) => ({ name: c.name, id: c.name })),
      rowCount: result.rows.length,
      affectedRows: 0,
    }));
  }

  protected async rawExecuteQuery(q: string, options: any = {}): Promise<SurrealQueryResult | SurrealQueryResult[]> {
    const results = await this.run(q, options?.bindings, options?.signal);
    return options?.multiple === false ? results[0] : results;
  }

  async query(queryText: string, _tabId?: number, options: any = {}): Promise<CancelableQuery> {
    const abort = new AbortController();
    return {
      execute: async () => {
        this.assertReadOnly(queryText, options);
        try {
          return this.toNgResults(await this.run(queryText, undefined, abort.signal));
        } catch (error) {
          if (abort.signal.aborted) {
            throw new Error("Query cancelled");
          }
          throw error;
        }
      },
      cancel: async () => {
        abort.abort();
      },
    };
  }

  async executeQuery(queryText: string, options: PluginExecuteOptions & Record<string, any> = {}): Promise<NgQueryResult[]> {
    this.assertReadOnly(queryText, options);
    return this.toNgResults(await this.run(queryText, options?.bindings));
  }

  async queryStream(query: string, chunkSize: number): Promise<StreamResults> {
    this.assertReadOnly(query);
    // The query runs once, inside the cursor. Columns come from its first row.
    return {
      totalRows: undefined,
      columns: undefined,
      cursor: new SurrealDBCursor({ query, conn: this.pool, chunkSize }),
    };
  }

  /** Run a script and return the results of each statement, untouched. */
  private async collect<T extends unknown[] = unknown[]>(queryText: string, bindings?: Bindings): Promise<T> {
    return (await this.requireConnection().query(queryText, bindings).collect()) as T;
  }

  // Namespaces, databases, tables ***********************************************

  private async withNamespace<T>(namespace: string | undefined, fn: () => Promise<T>): Promise<T> {
    if (!namespace || namespace === this.namespace) return fn();
    const surreal = this.requireConnection();
    await surreal.use({ namespace, database: undefined });
    try {
      return await fn();
    } finally {
      await surreal.use({ namespace: this.namespace, database: this.databaseName });
    }
  }

  /** Namespaces are shown in place of schemas. Listing them needs root access. */
  async listSchemas(_filter?: SchemaFilterOptions): Promise<string[]> {
    try {
      const [info] = await this.collect<[any]>("INFO FOR ROOT");
      return Object.keys(toInfoMap(info?.namespaces)).map(unquoteIdent).sort();
    } catch (error) {
      log.debug("Could not list namespaces", error);
      return this.namespace ? [this.namespace] : [];
    }
  }

  async listDatabases(filter?: DatabaseFilterOptions): Promise<string[]> {
    try {
      const names = await this.withNamespace(filter?.namespace, async () => {
        const [info] = await this.collect<[any]>("INFO FOR NS");
        return Object.keys(toInfoMap(info?.databases)).map(unquoteIdent);
      });
      return names
        .filter((name) => !filter?.only?.length || filter.only.includes(name))
        .filter((name) => !filter?.ignore?.includes(name))
        .sort();
    } catch (error) {
      log.debug("Could not list databases", error);
      return this.databaseName ? [this.databaseName] : [];
    }
  }

  async createDatabase(databaseName: string, _charset: string, _collation: string): Promise<string> {
    await this.collect(`DEFINE DATABASE ${escapeIdent(databaseName)}`);
    return databaseName;
  }

  async createDatabaseSQL(): Promise<string> {
    return "DEFINE DATABASE";
  }

  private async databaseInfo(): Promise<{ tables: InfoMap; functions: InfoMap }> {
    const [info] = await this.collect<[any]>("INFO FOR DB");
    return {
      tables: toInfoMap(info?.tables),
      functions: toInfoMap(info?.functions),
    };
  }

  private async tableInfo(table: string): Promise<TableInfo> {
    const [info] = await this.collect<[any]>(`INFO FOR TABLE ${escapeIdent(table)}`);
    return {
      fields: toInfoMap(info?.fields),
      indexes: toInfoMap(info?.indexes),
      events: toInfoMap(info?.events),
    };
  }

  private isView(definition: string): boolean {
    return /\sAS\s+SELECT\s/i.test(definition ?? "");
  }

  private filterEntities(names: string[], filter?: FilterOptions): string[] {
    return names
      .filter((name) => !filter?.only?.length || filter.only.includes(name))
      .filter((name) => !filter?.ignore?.includes(name))
      .filter((name) => !filter?.tables?.length || filter.tables.includes(name));
  }

  async listTables(filter?: FilterOptions): Promise<TableOrView[]> {
    const { tables } = await this.databaseInfo();
    const names = Object.entries(tables)
      .filter(([, definition]) => !this.isView(definition))
      .map(([name]) => unquoteIdent(name));
    return this.filterEntities(names, filter)
      .sort()
      .map((name) => ({ name, schema: null, entityType: "table" }));
  }

  async listViews(filter?: FilterOptions): Promise<TableOrView[]> {
    const { tables } = await this.databaseInfo();
    const names = Object.entries(tables)
      .filter(([, definition]) => this.isView(definition))
      .map(([name]) => unquoteIdent(name));
    return this.filterEntities(names, filter)
      .sort()
      .map((name) => ({ name, schema: null, entityType: "view" }));
  }

  async listMaterializedViews(_filter?: FilterOptions): Promise<TableOrView[]> {
    return [];
  }

  async listMaterializedViewColumns(_table: string, _schema?: string): Promise<TableColumn[]> {
    return [];
  }

  async listRoutines(_filter?: FilterOptions): Promise<Routine[]> {
    try {
      const { functions } = await this.databaseInfo();
      return Object.entries(functions).map(([rawName, definition]) => {
        const name = rawName.startsWith("fn::") ? rawName : `fn::${rawName}`;
        const params = definition.match(/\(([^)]*)\)/)?.[1] ?? "";
        return {
          id: name,
          name,
          schema: null,
          entityType: "routine",
          type: "function",
          returnType: definition.match(/\)\s*->\s*([^{\s]+)/)?.[1] ?? "any",
          routineParams: params
            .split(",")
            .map((p) => p.trim())
            .filter(Boolean)
            .map((p) => {
              const [paramName, ...type] = p.split(":");
              return { name: paramName.trim(), type: type.join(":").trim() || "any" };
            }),
        } as Routine;
      });
    } catch (error) {
      log.debug("Could not list functions", error);
      return [];
    }
  }

  async getRoutineCreateScript(routine: string, _type: string, _schema?: string): Promise<string[]> {
    const { functions } = await this.databaseInfo();
    const bare = routine.replace(/^fn::/, "");
    const definition = functions[routine] ?? functions[bare] ?? functions[`fn::${bare}`];
    return definition ? [`${definition};`] : [];
  }

  // Columns *********************************************************************

  private async sampleRecords(table: string, limit = SAMPLE_SIZE): Promise<Record<string, unknown>[]> {
    try {
      const [rows] = await this.collect<[unknown[]]>(`SELECT * FROM ${escapeIdent(table)} LIMIT ${limit}`);
      return (Array.isArray(rows) ? rows : []).filter((r) => _.isPlainObject(r)) as Record<string, unknown>[];
    } catch (error) {
      log.debug(`Could not sample records of ${table}`, error);
      return [];
    }
  }

  async listTableColumns(table?: string, schema?: string): Promise<ExtendedTableColumn[]> {
    if (!table) {
      const tables = [...(await this.listTables()), ...(await this.listViews())];
      const all = await Promise.all(tables.map((t) => this.listTableColumns(t.name, schema)));
      return all.flat();
    }

    const { tables } = await this.databaseInfo();
    const definition = tables[table] ?? tables[escapeIdent(table)] ?? "";
    const schemafull = /\sSCHEMAFULL\b/i.test(definition);
    const { fields } = await this.tableInfo(table);

    const columns: ExtendedTableColumn[] = [];
    const add = (columnName: string, dataType: string, extra: Partial<ExtendedTableColumn> = {}) => {
      const bksType: BksFieldType = columnName === "id" ? "SURREALID" : kindToBksType(dataType);
      columns.push({
        ordinalPosition: columns.length,
        schemaName: schema ?? null,
        tableName: table,
        columnName,
        dataType,
        nullable: /option\s*</i.test(dataType) || /\bnone\b/i.test(dataType),
        primaryKey: columnName === "id",
        bksField: { name: columnName, bksType },
        ...extra,
      });
    };

    const defined = Object.entries(fields)
      .map(([rawName, fieldDefinition]) => ({ name: unquoteIdent(rawName), definition: fieldDefinition }))
      // nested fields (address.city, tags[*], tags.*) belong to their parent
      .filter(({ name }) => !name.includes(".") && !name.includes("["));

    // SurrealDB adds `id` to every record, it is rarely defined explicitly
    const definedId = defined.find((f) => f.name === "id");
    add("id", definedId ? parseFieldKind(definedId.definition) ?? "any" : `record<${table}>`, {
      generated: false,
    });

    for (const { name, definition: fieldDefinition } of defined) {
      if (name === "id") continue;
      const defaultValue = parseFieldDefault(fieldDefinition);
      add(name, parseFieldKind(fieldDefinition) ?? "any", {
        hasDefault: !!defaultValue,
        defaultValue: defaultValue ?? undefined,
      });
    }

    if (!schemafull) {
      const known = new Set(columns.map((c) => c.columnName));
      const samples = await this.sampleRecords(table);
      for (const name of fieldsFromRows(samples)) {
        if (known.has(name)) continue;
        known.add(name);
        const sample = samples.map((row) => row[name]).find((value) => value !== null && value !== undefined);
        add(name, valueToKind(sample, table) ?? "any");
      }
    }

    return columns;
  }

  protected parseTableColumn(column: { columnName: string; dataType: string }): BksField {
    return {
      name: column.columnName,
      bksType: column.columnName === "id" ? "SURREALID" : kindToBksType(column.dataType),
    };
  }

  async getPrimaryKey(_table: string, _schema?: string): Promise<string | null> {
    return "id";
  }

  async getPrimaryKeys(_table: string, _schema?: string): Promise<PrimaryKeyColumn[]> {
    return [{ columnName: "id", position: 0 }];
  }

  // Relations, indexes, properties **********************************************

  async getOutgoingKeys(table: string, schema?: string): Promise<TableKey[]> {
    const columns = await this.listTableColumns(table, schema);
    const keys: TableKey[] = [];
    for (const column of columns) {
      if (column.columnName === "id") continue;
      for (const target of recordTargets(column.dataType)) {
        keys.push({
          constraintName: `${table}.${column.columnName}`,
          fromSchema: "",
          fromTable: table,
          fromColumn: column.columnName,
          toSchema: "",
          toTable: target,
          toColumn: "id",
          isComposite: false,
          onUpdate: undefined,
          onDelete: undefined,
        });
      }
    }
    return keys;
  }

  async getIncomingKeys(table: string, _schema?: string): Promise<TableKey[]> {
    const tables = await this.listTables();
    const keys = await Promise.all(
      tables.map((t) => this.getOutgoingKeys(t.name).catch(() => [] as TableKey[]))
    );
    return keys.flat().filter((key) => key.toTable === table);
  }

  async getTableReferences(table: string, schema?: string): Promise<string[]> {
    const keys = await this.getOutgoingKeys(table, schema);
    return _.uniq(keys.map((k) => k.toTable));
  }

  async listTableIndexes(table: string, schema?: string): Promise<TableIndex[]> {
    const { indexes } = await this.tableInfo(table);
    return Object.entries(indexes).map(([name, definition]) => {
      const parsed = parseIndexDefinition(name, definition);
      return {
        id: parsed.name,
        table,
        schema: schema ?? null,
        name: parsed.name,
        columns: parsed.columns.map((column) => ({ name: column, order: "ASC" as const })),
        unique: parsed.unique,
        primary: false,
      };
    });
  }

  async listTableTriggers(_table: string, _schema?: string): Promise<TableTrigger[]> {
    // SurrealDB has events, not triggers
    return [];
  }

  async getTableProperties(table: string, schema?: string): Promise<TableProperties | null> {
    const [indexes, relations, length] = await Promise.all([
      this.listTableIndexes(table, schema),
      this.getOutgoingKeys(table, schema),
      this.getTableLength(table, schema),
    ]);
    return {
      // SurrealDB doesn't report storage sizes, the record count is the best measure
      size: length,
      indexes,
      relations,
      triggers: [],
    };
  }

  async getTableCreateScript(table: string, _schema?: string): Promise<string> {
    const [{ tables }, info] = await Promise.all([this.databaseInfo(), this.tableInfo(table)]);
    const statements = [
      tables[table] ?? `DEFINE TABLE ${escapeIdent(table)}`,
      ...Object.values(info.fields),
      ...Object.values(info.indexes),
      ...Object.values(info.events),
    ];
    return statements.map((s) => `${s.replace(/;\s*$/, "")};`).join("\n");
  }

  async getViewCreateScript(view: string, _schema?: string): Promise<string[]> {
    const { tables } = await this.databaseInfo();
    const definition = tables[view];
    return definition ? [`${definition.replace(/;\s*$/, "")};`] : [];
  }

  async getQuerySelectTop(table: string, limit: number, _schema?: string): Promise<string> {
    return `SELECT * FROM ${escapeIdent(table)} LIMIT ${Number(limit) || 100}`;
  }

  // Structure changes ***********************************************************

  async setTableDescription(_table: string, _description: string, _schema?: string): Promise<string> {
    throw new Error("SurrealDB tables do not support descriptions");
  }

  async setElementNameSql(_elementName: string, _newElementName: string, _typeOfElement: DatabaseElement, _schema?: string): Promise<string> {
    // SurrealDB can't rename tables or databases
    return null;
  }

  async setElementName(elementName: string, newElementName: string, typeOfElement: DatabaseElement, _schema?: string): Promise<void> {
    throw new Error(`Cannot rename ${typeOfElement.toLowerCase()} ${elementName} to ${newElementName}: SurrealDB does not support renaming`);
  }

  private removeStatement(elementName: string, typeOfElement: DatabaseElement): string {
    switch (typeOfElement) {
      case DatabaseElement.DATABASE:
        return `REMOVE DATABASE ${escapeIdent(elementName)}`;
      case DatabaseElement.SCHEMA:
        return `REMOVE NAMESPACE ${escapeIdent(elementName)}`;
      default:
        return `REMOVE TABLE ${escapeIdent(elementName)}`;
    }
  }

  async dropElement(elementName: string, typeOfElement: DatabaseElement, _schema?: string): Promise<void> {
    await this.executeQuery(this.removeStatement(elementName, typeOfElement));
  }

  async truncateElementSql(elementName: string, typeOfElement: DatabaseElement, _schema?: string): Promise<string> {
    if (typeOfElement !== DatabaseElement.TABLE) return null;
    return `DELETE ${escapeIdent(elementName)}`;
  }

  async truncateElement(elementName: string, typeOfElement: DatabaseElement, schema?: string): Promise<void> {
    const sql = await this.truncateElementSql(elementName, typeOfElement, schema);
    if (!sql) {
      throw new Error(`Cannot truncate element ${elementName} of type ${typeOfElement}`);
    }
    await this.executeQuery(sql);
  }

  async truncateAllTables(_schema?: string): Promise<void> {
    const tables = await this.listTables();
    if (!tables.length) return;
    await this.executeQuery(tables.map((t) => `DELETE ${escapeIdent(t.name)};`).join("\n"));
  }

  async duplicateTableSql(tableName: string, duplicateTableName: string, _schema?: string): Promise<string> {
    const from = escapeIdent(tableName);
    const to = escapeIdent(duplicateTableName);
    const { tables } = await this.databaseInfo();
    const info = await this.tableInfo(tableName);

    // Re-point the definitions at the new table. `ON <table>` / `ON TABLE <table>`
    // is how DEFINE FIELD / INDEX / EVENT name the table they belong to.
    const onTable = new RegExp(`(\\sON\\s+(?:TABLE\\s+)?)${_.escapeRegExp(from)}(?=\\s|;|$)`, "i");
    const tableDefinition = (tables[tableName] ?? `DEFINE TABLE ${from}`).replace(
      new RegExp(`^(DEFINE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+|OVERWRITE\\s+)?)${_.escapeRegExp(from)}`, "i"),
      `$1${to}`
    );
    const children = [...Object.values(info.fields), ...Object.values(info.indexes)].map((d) =>
      d.replace(onTable, `$1${to}`)
    );

    return [
      tableDefinition,
      ...children,
      `INSERT INTO ${to} (SELECT * OMIT id FROM ${from})`,
    ]
      .map((s) => `${s.replace(/;\s*$/, "")};`)
      .join("\n");
  }

  async duplicateTable(tableName: string, duplicateTableName: string, schema?: string): Promise<void> {
    await this.executeQuery(await this.duplicateTableSql(tableName, duplicateTableName, schema));
  }

  async alterTable(change: Parameters<BasicDatabaseClient<SurrealQueryResult>["alterTable"]>[0]): Promise<void> {
    const sql = await this.alterTableSql(change);
    if (!sql) return;
    await this.executeQuery(sql);
  }

  // Table data ******************************************************************

  /** Convert a filter value typed into the grid to the column's type. */
  private coerceFilterValue(value: string, bksType: BksFieldType | undefined, columnName: string): unknown {
    if (value === null || value === undefined) return value;
    const text = String(value);

    if (columnName === "id" || bksType === "SURREALID") {
      return RECORD_ID_REGEX.test(text) ? new StringRecordId(text) : text;
    }

    switch (bksType) {
      case "STRING":
      case "UUID":
      case "DURATION":
      case "DECIMAL":
        return bksType === "DECIMAL" && /^[+-]?\d+(\.\d+)?$/.test(text.trim()) ? Number(text) : text;
      case "DATETIME":
        try {
          return new DateTime(text);
        } catch {
          return text;
        }
      case "BOOLEAN":
        if (text.toLowerCase() === "true") return true;
        if (text.toLowerCase() === "false") return false;
        return text;
      default:
        if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(text.trim())) return Number(text);
        if (bksType === "UNKNOWN" || bksType === undefined) {
          if (text === "true") return true;
          if (text === "false") return false;
        }
        return text;
    }
  }

  /**
   * Build a WHERE clause from grid filters. With `inline`, values are written
   * into the text as SurrealQL literals; otherwise they are bound as params.
   */
  private buildWhere(
    filters: string | TableFilter[] | undefined,
    columns: ExtendedTableColumn[],
    inline: boolean
  ): { where: string; bindings: Bindings } {
    const bindings: Bindings = {};
    if (!filters) return { where: "", bindings };

    if (_.isString(filters)) {
      return { where: filters.trim() ? `WHERE ${filters}` : "", bindings };
    }

    const types = new Map(columns.map((c) => [c.columnName, c.bksField?.bksType]));
    let counter = 0;
    const param = (value: unknown) => {
      if (inline) return toSurqlString(value);
      const name = `f${counter++}`;
      bindings[name] = value;
      return `$${name}`;
    };

    const clauses = filters.map((filter) => {
      const field = escapeFieldPath(filter.field);
      const type = types.get(filter.field);
      const coerce = (v: string) => this.coerceFilterValue(v, type, filter.field);
      const op = (filter.type || "=").toLowerCase();

      switch (op) {
        case "is":
          return `(${field} = NONE OR ${field} = NULL)`;
        case "is not":
          return `(${field} != NONE AND ${field} != NULL)`;
        case "in":
        case "not in": {
          const values = (Array.isArray(filter.value) ? filter.value : String(filter.value ?? "").split(","))
            .map((v) => (_.isString(v) ? v.trim() : v))
            .map(coerce);
          return `${field} ${op === "in" ? "IN" : "NOT IN"} ${param(values)}`;
        }
        case "like":
        case "not like":
        case "ilike":
        case "not ilike": {
          const insensitive = op.includes("ilike");
          const negate = op.startsWith("not");
          const pattern = String(filter.value ?? "");
          const target = insensitive ? `string::lowercase(<string> ${field})` : `<string> ${field}`;
          const value = insensitive ? pattern.toLowerCase() : pattern;
          const clause = `(${field} != NONE AND ${field} != NULL AND ${likeMatcher(target, value, param)})`;
          return negate ? `!${clause}` : clause;
        }
        case "=":
        case "!=":
        case "<":
        case "<=":
        case ">":
        case ">=": {
          const value = Array.isArray(filter.value) ? filter.value[0] : filter.value;
          return `${field} ${op} ${param(coerce(value))}`;
        }
        default:
          throw new Error(`Unsupported filter type: ${filter.type}`);
      }
    });

    if (!clauses.length) return { where: "", bindings };

    const joined = clauses.reduce((acc, clause, index) => {
      if (index === 0) return clause;
      const joiner = filters[index].op === "OR" ? "OR" : "AND";
      return `${acc} ${joiner} ${clause}`;
    }, "");

    return { where: `WHERE ${joined}`, bindings };
  }

  private buildOrderBy(orderBy: OrderBy[] | undefined): string {
    if (!orderBy?.length) return "";
    return `ORDER BY ${orderBy
      .map((o) => `${escapeFieldPath(o.field)} ${o.dir?.toUpperCase() === "DESC" ? "DESC" : "ASC"}`)
      .join(", ")}`;
  }

  private buildSelect(
    table: string,
    columns: ExtendedTableColumn[],
    options: {
      offset?: number;
      limit?: number;
      orderBy?: OrderBy[];
      filters?: string | TableFilter[];
      selects?: string[];
      inline: boolean;
    }
  ): { query: string; bindings: Bindings } {
    const { where, bindings } = this.buildWhere(options.filters, columns, options.inline);
    const selects = options.selects?.length && !options.selects.includes("*")
      ? options.selects.map(escapeFieldPath).join(", ")
      : "*";
    const parts = [`SELECT ${selects} FROM ${escapeIdent(table)}`, where, this.buildOrderBy(options.orderBy)];

    if (options.limit !== undefined && options.limit !== null) {
      parts.push(`LIMIT ${Math.max(0, Number(options.limit) || 0)}`);
    }
    if (options.offset) {
      parts.push(`START ${Math.max(0, Number(options.offset) || 0)}`);
    }

    return { query: parts.filter(Boolean).join(" "), bindings };
  }

  async getTableLength(table: string, _schema?: string): Promise<number> {
    const [rows] = await this.collect<[any[]]>(`SELECT count() FROM ${escapeIdent(table)} GROUP ALL`);
    return Number(rows?.[0]?.count ?? 0);
  }

  private async countFiltered(table: string, columns: ExtendedTableColumn[], filters?: string | TableFilter[]): Promise<number> {
    const { where, bindings } = this.buildWhere(filters, columns, false);
    const [rows] = await this.collect<[any[]]>(
      `SELECT count() FROM ${escapeIdent(table)} ${where} GROUP ALL`,
      bindings
    );
    return Number(rows?.[0]?.count ?? 0);
  }

  async selectTop(
    table: string,
    offset: number,
    limit: number,
    orderBy: OrderBy[],
    filters: string | TableFilter[],
    schema?: string,
    selects?: string[]
  ): Promise<TableResult> {
    const columns = await this.listTableColumns(table, schema);
    const { query, bindings } = this.buildSelect(table, columns, {
      offset,
      limit,
      orderBy,
      filters,
      selects,
      inline: false,
    });

    const [rows] = await this.collect<[unknown[]]>(query, bindings);
    const result = resultToRows(Array.isArray(rows) ? rows : rows ? [rows] : []);

    const byName = new Map(columns.map((c) => [c.columnName, c]));
    const names = selects?.length && !selects.includes("*")
      ? _.uniq([...selects, ...fieldsFromRows(result)])
      : _.uniq([...columns.map((c) => c.columnName), ...fieldsFromRows(result)]);

    return {
      result,
      fields: names.map((name) => ({
        name,
        bksType: byName.get(name)?.bksField?.bksType ?? "UNKNOWN",
      })),
    };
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
    const columns = filters && !_.isString(filters) && filters.length
      ? await this.listTableColumns(table, schema)
      : [];
    return this.buildSelect(table, columns, { offset, limit, orderBy, filters, selects, inline: true }).query;
  }

  async selectTopStream(
    table: string,
    orderBy: OrderBy[],
    filters: string | TableFilter[],
    chunkSize: number,
    schema?: string
  ): Promise<StreamResults> {
    const columns = await this.listTableColumns(table, schema);
    const totalRows = await this.countFiltered(table, columns, filters);
    const { query, bindings } = this.buildSelect(table, columns, { orderBy, filters, inline: false });
    const streamColumns: TableColumn[] = columns.map((c) => ({
      columnName: c.columnName,
      dataType: c.dataType,
      tableName: table,
    }));

    return {
      totalRows,
      columns: streamColumns,
      cursor: new SurrealDBCursor({
        query,
        bindings,
        conn: this.pool,
        chunkSize,
        columns: streamColumns,
      }),
    };
  }

  // Editing *********************************************************************

  private async columnMap(changes: TableChanges): Promise<TableColumnMap> {
    const tables = _.uniqBy(
      [...(changes.inserts ?? []), ...(changes.updates ?? []), ...(changes.deletes ?? [])].map((c) => ({
        table: c.table,
        schema: c.schema,
      })),
      (t) => this.getTableMapKey(t.table, t.schema)
    );

    const map: TableColumnMap = {};
    for (const { table, schema } of tables) {
      const columns = await this.listTableColumns(table, schema);
      map[this.getTableMapKey(table, schema)] = _.keyBy(columns, "columnName");
    }
    return map;
  }

  async applyChanges(changes: TableChanges, tabId?: number): Promise<TableUpdateResult[]> {
    await this.deserializeTableChanges(changes, await this.columnMap(changes));
    return await this.executeApplyChanges(changes, tabId);
  }

  async applyChangesSql(changes: TableChanges): Promise<string> {
    await this.deserializeTableChanges(changes, await this.columnMap(changes));
    return this.buildChangeStatements(changes, true).statements.join("\n");
  }

  /** The record id a grid value refers to. A bare id is taken to be on `table`. */
  private toRecordId(table: string, value: unknown): RecordId | StringRecordId {
    if (value instanceof RecordId || value instanceof StringRecordId) return value;
    if (value === null || value === undefined || value === "") {
      throw new Error(`Missing record id for ${table}`);
    }
    if (typeof value === "number" || typeof value === "bigint") {
      return new RecordId(table, value);
    }
    if (_.isPlainObject(value) || Array.isArray(value)) {
      return new RecordId(table, value as any);
    }
    const text = String(value);
    if (RECORD_ID_REGEX.test(text)) return new StringRecordId(text);
    if (/^\d+$/.test(text) && Number.isSafeInteger(Number(text))) {
      return new RecordId(table, Number(text));
    }
    return new RecordId(table, text);
  }

  private primaryKeyId(table: string, primaryKeys: { column: string; value: any }[]): RecordId | StringRecordId {
    const pk = primaryKeys?.find((k) => k.column === "id") ?? primaryKeys?.[0];
    return this.toRecordId(table, pk?.value);
  }

  /**
   * Build one statement per change. With `inline`, values are declared with
   * LET so the script can be copied and run on its own; otherwise they are
   * bound as params.
   */
  private buildChangeStatements(changes: TableChanges, inline: boolean) {
    const statements: string[] = [];
    const bindings: Bindings = {};
    const updatedIds: (RecordId | StringRecordId)[] = [];
    let counter = 0;

    const declare = (prefix: string, value: unknown) => {
      const name = `${prefix}_${counter++}`;
      if (inline) {
        statements.push(`LET $${name} = ${toSurqlString(value)};`);
      } else {
        bindings[name] = value;
      }
      return `$${name}`;
    };

    for (const insert of changes.inserts ?? []) {
      for (const row of insert.data ?? []) {
        const { id, ...content } = row;
        const data = declare("data", content);
        if (id === undefined || id === null || id === "") {
          statements.push(`CREATE ${escapeIdent(insert.table)} CONTENT ${data};`);
        } else {
          const target = declare("id", this.toRecordId(insert.table, id));
          statements.push(`CREATE ${target} CONTENT ${data};`);
        }
      }
    }

    for (const update of changes.updates ?? []) {
      const recordId = this.primaryKeyId(update.table, update.primaryKeys);
      const target = declare("id", recordId);
      const value = declare("value", update.value === undefined ? null : update.value);
      statements.push(`UPDATE ${target} SET ${escapeFieldPath(update.column)} = ${value};`);
      updatedIds.push(recordId);
    }

    for (const del of changes.deletes ?? []) {
      const target = declare("id", this.primaryKeyId(del.table, del.primaryKeys));
      statements.push(`DELETE ${target};`);
    }

    return { statements, bindings, updatedIds };
  }

  async executeApplyChanges(changes: TableChanges, _tabId?: number): Promise<TableUpdateResult[]> {
    const { statements, bindings, updatedIds } = this.buildChangeStatements(changes, false);
    if (!statements.length) return [];

    if (this.readOnlyMode) {
      throw new Error(errorMessages.readOnly);
    }

    // all or nothing
    await this.collect(
      ["BEGIN TRANSACTION;", ...statements, "COMMIT TRANSACTION;"].join("\n"),
      bindings
    );

    if (!updatedIds.length) return [];

    const [rows] = await this.collect<[unknown[]]>("SELECT * FROM $ids", { ids: updatedIds });
    return resultToRows(Array.isArray(rows) ? rows : []);
  }

  async getInsertQuery(tableInsert: Parameters<BasicDatabaseClient<SurrealQueryResult>["getInsertQuery"]>[0]): Promise<string> {
    return this.buildChangeStatements({ inserts: [tableInsert], updates: [], deletes: [] }, true).statements.join("\n");
  }

  async getQueryForFilter(filter: TableFilter): Promise<string> {
    return this.buildWhere([filter], [], true).where.replace(/^WHERE\s+/, "");
  }

  async getFilteredDataCount(table: string, _schema: string | null, filter: string): Promise<string> {
    try {
      return String(await this.countFiltered(table, [], filter));
    } catch (error) {
      log.error(error);
      return "";
    }
  }
}
