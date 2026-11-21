// DynamoDB client. Tables are listed through the control plane API, data is
// read with Scan (table view) or PartiQL (query editor), and edits are applied
// with the item-level write APIs (PutItem / UpdateItem / DeleteItem).
import {
  DynamoDBClient as RawDynamoDBClient,
  DynamoDBClientConfig,
  ListTablesCommand,
  DescribeTableCommand,
  DescribeTableCommandOutput,
  CreateTableCommand,
  DeleteTableCommand,
  UpdateTableCommand,
  AttributeDefinition,
  KeySchemaElement,
  ScalarAttributeType,
  TableDescription,
  waitUntilTableExists,
  waitUntilTableNotExists,
} from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  ExecuteStatementCommand,
  ScanCommand,
  ScanCommandInput,
  GetCommand,
  PutCommand,
  UpdateCommand,
  DeleteCommand,
  BatchWriteCommand,
  TransactWriteCommand,
  NumberValue,
} from "@aws-sdk/lib-dynamodb";
import type { AwsCredentialIdentity, AwsCredentialIdentityProvider } from "@aws-sdk/types";
import { fromIni } from "@aws-sdk/credential-providers";
import { loadSharedConfigFiles } from "@smithy/shared-ini-file-loader";
import { spawn } from "child_process";
import _ from "lodash";
import rawLog from "@bksLogger";
import {
  BeeCursor,
  BksField,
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
  TableInsert,
  TableOrView,
  TableProperties,
  TableResult,
  TableTrigger,
  TableUpdateResult,
} from "../models";
import { AppContextProvider, BaseQueryResult, BasicDatabaseClient } from "./BasicDatabaseClient";
import { IDbConnectionServer } from "../backendTypes";
import { DatabaseElement, IamAuthOptions, IamAuthType, IDbConnectionDatabase } from "../types";
import { ChangeBuilderBase } from "@shared/lib/sql/change_builder/ChangeBuilderBase";
import { DynamoDBChangeBuilder } from "@shared/lib/sql/change_builder/DynamoDBChangeBuilder";
import { dynamoTypeLabel } from "@shared/lib/dialects/dynamodb";
import { CreateTableSpec, IndexAlterations, IndexColumn, TableKey } from "@shared/lib/dialects/models";
import { errorMessages } from "./utils";

const log = rawLog.scope("dynamodb");

const dynamoContext: AppContextProvider = {
  getExecutionContext() {
    return null;
  },
  async logQuery() {
    return null;
  },
};

/** Rows sampled from a table to discover its (schemaless) attributes. */
const COLUMN_SAMPLE_SIZE = 100;
/** Max rows a single PartiQL SELECT collects for the query editor. */
const MAX_QUERY_ROWS = 5000;
/** BatchWriteItem accepts at most 25 requests per call. */
const BATCH_WRITE_SIZE = 25;
/** Above this size, the (approximate) ItemCount is used instead of a counting scan. */
const COUNT_SCAN_MAX_BYTES = 50 * 1024 * 1024;

const READ_STATEMENTS = ["SELECT", "EXISTS"];

type DynamoItem = Record<string, any>;

interface DynamoQueryResult extends BaseQueryResult {
  rows: DynamoItem[];
}

interface ScanOptions {
  table: string;
  filters?: string | TableFilter[];
  selects?: string[];
  columns?: ExtendedTableColumn[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Split a PartiQL script on `;`, ignoring semicolons inside 'strings',
 * "identifiers" and -- / block comments.
 */
export function splitPartiQLStatements(text: string): string[] {
  const statements: string[] = [];
  let current = "";
  let quote: string | null = null;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (quote) {
      current += ch;
      if (ch === quote) {
        if (next === quote) {
          current += next;
          i += 2;
          continue;
        }
        quote = null;
      }
      i++;
      continue;
    }
    if (ch === "-" && next === "-") {
      const end = text.indexOf("\n", i);
      i = end === -1 ? text.length : end;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end === -1 ? text.length : end + 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      i++;
      continue;
    }
    if (ch === ";") {
      if (current.trim()) statements.push(current.trim());
      current = "";
      i++;
      continue;
    }
    current += ch;
    i++;
  }
  if (current.trim()) statements.push(current.trim());
  return statements;
}

function statementKeyword(statement: string): string {
  const match = statement.trim().match(/^\(*\s*([a-zA-Z]+)/);
  return match ? match[1].toUpperCase() : "";
}

export function isReadStatement(statement: string): boolean {
  return READ_STATEMENTS.includes(statementKeyword(statement));
}

/** Keep numbers that fit in a JS number as numbers, larger ones as strings. */
function wrapNumber(value: string): number | string {
  const num = Number(value);
  if (!Number.isFinite(num)) return value;
  if (Number.isInteger(num) && !Number.isSafeInteger(num)) return value;
  return num;
}

/** Make an unmarshalled value safe and readable for the grid (Sets become arrays). */
function toDisplayValue(value: any): any {
  if (value instanceof Set) {
    return Array.from(value).map(toDisplayValue);
  }
  if (Array.isArray(value)) {
    return value.map(toDisplayValue);
  }
  if (value instanceof Uint8Array) {
    return value;
  }
  if (_.isPlainObject(value)) {
    return _.mapValues(value, toDisplayValue);
  }
  return value;
}

function toDisplayItem(item: DynamoItem): DynamoItem {
  const out: DynamoItem = {};
  for (const [key, value] of Object.entries(item ?? {})) {
    out[key] = toDisplayValue(value);
  }
  return out;
}

/** Short DynamoDB type code for a JS value as unmarshalled by lib-dynamodb. */
function typeCodeOf(value: any): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "string") return "S";
  if (typeof value === "number" || typeof value === "bigint") return "N";
  if (typeof value === "boolean") return "BOOL";
  if (value instanceof Uint8Array) return "B";
  if (value instanceof Set) {
    const first = value.values().next().value;
    if (typeof first === "number" || typeof first === "bigint") return "NS";
    if (first instanceof Uint8Array) return "BS";
    return "SS";
  }
  if (Array.isArray(value)) return "L";
  if (typeof value === "object") {
    // NumberValue from wrapNumbers
    if (typeof value.toString === "function" && value.constructor?.name === "NumberValue") return "N";
    return "M";
  }
  return "S";
}

function bksTypeFor(code: string): BksField["bksType"] {
  switch (code) {
    case "N":
      return "NUMBER";
    case "BOOL":
      return "BOOLEAN";
    case "B":
      return "BINARY";
    case "S":
      return "STRING";
    default:
      return "UNKNOWN";
  }
}

function fieldsFromRows(rows: DynamoItem[]): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row ?? {})) {
      if (!seen.has(key)) {
        seen.add(key);
        names.push(key);
      }
    }
  }
  return names;
}

function partiqlLiteral(value: any): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  return `'${String(value).replaceAll("'", "''")}'`;
}

function wrapId(value: string): string {
  return `"${String(value).replaceAll('"', '""')}"`;
}

/** Reads AWS CLI credentials with `aws configure export-credentials`. */
function cliCredentials(cliPath: string, profile?: string): Promise<AwsCredentialIdentity> {
  const args = ["configure", "export-credentials", "--format", "process"];
  if (profile) args.push("--profile", profile);
  return new Promise((resolve, reject) => {
    const proc = spawn(cliPath, args, { shell: false });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (chunk) => (stdout += chunk.toString()));
    proc.stderr.on("data", (chunk) => (stderr += chunk.toString()));
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`AWS CLI exited with code ${code}: ${stderr || stdout}`));
        return;
      }
      try {
        const parsed = JSON.parse(stdout);
        resolve({
          accessKeyId: parsed.AccessKeyId,
          secretAccessKey: parsed.SecretAccessKey,
          sessionToken: parsed.SessionToken,
          expiration: parsed.Expiration ? new Date(parsed.Expiration) : undefined,
        });
      } catch (err) {
        reject(new Error(`Unable to parse AWS CLI credentials: ${err.message}`));
      }
    });
  });
}

// ---------------------------------------------------------------------------
// Cursor
// ---------------------------------------------------------------------------

type PageFetcher = (token: any, signal: AbortSignal) => Promise<{ items: DynamoItem[]; next: any }>;

/** Streams pages (Scan or PartiQL) and hands out positional rows in chunks. */
export class DynamoDBCursor extends BeeCursor {
  private buffer: DynamoItem[] = [];
  private nextToken: any = undefined;
  private exhausted = false;
  private cancelled = false;
  private started = false;
  private abort = new AbortController();
  private _columns: TableColumn[] | null;

  constructor(private fetchPage: PageFetcher, chunkSize: number, columns?: TableColumn[]) {
    super(chunkSize);
    this._columns = columns?.length ? columns : null;
  }

  get columns(): TableColumn[] | null {
    return this._columns;
  }

  private async fill(): Promise<void> {
    while (!this.cancelled && !this.exhausted && this.buffer.length < this.chunkSize) {
      const { items, next } = await this.fetchPage(this.nextToken, this.abort.signal);
      this.buffer.push(...items);
      this.nextToken = next;
      if (!next) this.exhausted = true;
    }
    if (!this._columns && this.buffer.length) {
      this._columns = fieldsFromRows(this.buffer).map((columnName) => ({ columnName, dataType: "unknown" }));
    }
  }

  async start(): Promise<void> {
    this.started = true;
    await this.fill();
  }

  async read(): Promise<any[][]> {
    if (this.cancelled) return [];
    if (!this.started) await this.start();
    if (this.buffer.length < this.chunkSize) await this.fill();
    if (this.cancelled) return [];
    const chunk = this.buffer.splice(0, this.chunkSize);
    const names = (this._columns ?? []).map((c) => c.columnName);
    return chunk.map((item) => {
      const display = toDisplayItem(item);
      return names.map((name) => display[name]);
    });
  }

  async cancel(): Promise<void> {
    this.cancelled = true;
    this.buffer = [];
    this.abort.abort();
  }
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

export class DynamoDBClient extends BasicDatabaseClient<DynamoQueryResult> {
  /** Low-level client, used for control plane calls (tables, indexes). */
  raw: RawDynamoDBClient;
  /** Document client, used for item reads and writes. */
  doc: DynamoDBDocumentClient;
  region: string;
  private describeCache = new Map<string, TableDescription>();

  constructor(server: IDbConnectionServer, database: IDbConnectionDatabase) {
    super(null, dynamoContext, server, database);
    this.dialect = "dynamodb";
    this.readOnlyMode = !!server?.config?.readOnlyMode;
  }

  // Connection ***************************************************************

  private async resolveCredentials(
    iam: IamAuthOptions
  ): Promise<AwsCredentialIdentity | AwsCredentialIdentityProvider | undefined> {
    if (!iam) return undefined;
    if (iam.authType === IamAuthType.CLI && iam.cliPath) {
      return await cliCredentials(iam.cliPath, iam.awsProfile);
    }
    if (iam.authType === IamAuthType.Key || (!iam.authType && iam.accessKeyId)) {
      if (!iam.accessKeyId || !iam.secretAccessKey) {
        throw new Error("Access key ID and secret access key are required");
      }
      return { accessKeyId: iam.accessKeyId, secretAccessKey: iam.secretAccessKey };
    }
    return fromIni({ profile: iam.awsProfile || "default" });
  }

  private async resolveRegion(iam: IamAuthOptions): Promise<string> {
    if (iam?.awsRegion) return iam.awsRegion;
    if (this.database?.database) return this.database.database;
    try {
      const { configFile } = await loadSharedConfigFiles();
      const region = configFile[iam?.awsProfile || "default"]?.region;
      if (region) return region;
    } catch (err) {
      log.debug("Unable to read AWS config files", err);
    }
    return "us-east-1";
  }

  async connect(): Promise<void> {
    await super.connect();
    const iam = this.server.config.iamAuthOptions || {};
    const endpoint = this.server.config.dynamoDbOptions?.endpoint || undefined;
    this.region = await this.resolveRegion(iam);

    const config: DynamoDBClientConfig = { region: this.region };
    if (endpoint) config.endpoint = endpoint;
    const credentials = await this.resolveCredentials(iam);
    if (credentials) config.credentials = credentials;

    this.raw = new RawDynamoDBClient(config);
    this.doc = DynamoDBDocumentClient.from(this.raw, {
      marshallOptions: {
        removeUndefinedValues: true,
        convertClassInstanceToMap: true,
      },
      unmarshallOptions: {
        wrapNumbers: wrapNumber,
      },
    });

    // Fail fast on bad credentials / endpoints.
    await this.raw.send(new ListTablesCommand({ Limit: 1 }));
  }

  async disconnect(): Promise<void> {
    this.doc?.destroy();
    this.raw?.destroy();
    this.doc = null;
    this.raw = null;
    this.describeCache.clear();
    await super.disconnect();
  }

  private assertWritable(options?: PluginExecuteOptions) {
    if (this.readOnlyMode || options?.forceReadOnly) {
      throw new Error(errorMessages.readOnly);
    }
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
    const endpoint = this.server?.config?.dynamoDbOptions?.endpoint;
    return endpoint ? `DynamoDB (${endpoint})` : `DynamoDB (${this.region})`;
  }

  async defaultSchema(): Promise<string | null> {
    return null;
  }

  async listDatabases(_filter?: DatabaseFilterOptions): Promise<string[]> {
    return [this.region || this.database?.database].filter(Boolean);
  }

  async listSchemas(_filter?: SchemaFilterOptions): Promise<string[]> {
    return [];
  }

  async listTables(_filter?: FilterOptions): Promise<TableOrView[]> {
    const names: string[] = [];
    let start: string | undefined = undefined;
    do {
      const res = await this.raw.send(new ListTablesCommand({ ExclusiveStartTableName: start }));
      names.push(...(res.TableNames ?? []));
      start = res.LastEvaluatedTableName;
    } while (start);
    return names
      .sort((a, b) => a.localeCompare(b))
      .map((name) => ({ name, schema: null, entityType: "table" }));
  }

  async listViews(_filter?: FilterOptions): Promise<TableOrView[]> {
    return [];
  }

  async listMaterializedViews(_filter?: FilterOptions): Promise<TableOrView[]> {
    return [];
  }

  async listRoutines(_filter?: FilterOptions): Promise<Routine[]> {
    return [];
  }

  async listMaterializedViewColumns(_table: string, _schema?: string): Promise<TableColumn[]> {
    return [];
  }

  private async describe(table: string, fresh = false): Promise<TableDescription> {
    if (!fresh && this.describeCache.has(table)) return this.describeCache.get(table);
    const res: DescribeTableCommandOutput = await this.raw.send(new DescribeTableCommand({ TableName: table }));
    this.describeCache.set(table, res.Table);
    return res.Table;
  }

  private keySchema(desc: TableDescription): KeySchemaElement[] {
    const keys = [...(desc?.KeySchema ?? [])];
    // HASH first, then RANGE
    return keys.sort((a, b) => (a.KeyType === b.KeyType ? 0 : a.KeyType === "HASH" ? -1 : 1));
  }

  private attributeType(desc: TableDescription, name: string): string | undefined {
    return desc?.AttributeDefinitions?.find((d) => d.AttributeName === name)?.AttributeType;
  }

  private async sampleItems(table: string, limit = COLUMN_SAMPLE_SIZE): Promise<DynamoItem[]> {
    const res = await this.doc.send(new ScanCommand({ TableName: table, Limit: limit }));
    return res.Items ?? [];
  }

  async listTableColumns(table?: string, _schema?: string): Promise<ExtendedTableColumn[]> {
    if (!table) {
      const tables = await this.listTables();
      const all = await Promise.all(tables.map((t) => this.listTableColumns(t.name)));
      return all.flat();
    }

    const desc = await this.describe(table, true);
    const keys = this.keySchema(desc).map((k) => k.AttributeName);
    const types = new Map<string, string>();
    keys.forEach((k) => types.set(k, this.attributeType(desc, k) || "S"));

    const sample = await this.sampleItems(table);
    const others: string[] = [];
    for (const item of sample) {
      for (const [name, value] of Object.entries(item)) {
        if (!types.has(name)) {
          others.push(name);
          types.set(name, typeCodeOf(value));
        } else if (types.get(name) === "NULL" && value !== null) {
          types.set(name, typeCodeOf(value));
        }
      }
    }
    // Secondary index key attributes may not show up in a small sample.
    for (const def of desc?.AttributeDefinitions ?? []) {
      if (!types.has(def.AttributeName)) {
        others.push(def.AttributeName);
        types.set(def.AttributeName, def.AttributeType);
      }
    }
    others.sort((a, b) => a.localeCompare(b));

    return [...keys, ...others].map((columnName, i) => {
      const code = types.get(columnName);
      return {
        ordinalPosition: i,
        schemaName: null,
        tableName: table,
        columnName,
        dataType: dynamoTypeLabel(code),
        nullable: !keys.includes(columnName),
        primaryKey: keys.includes(columnName),
        bksField: { name: columnName, bksType: bksTypeFor(code) },
      };
    });
  }

  async listTableTriggers(_table: string, _schema?: string): Promise<TableTrigger[]> {
    return [];
  }

  private indexColumns(keys: KeySchemaElement[] = []): IndexColumn[] {
    return [...keys]
      .sort((a, b) => (a.KeyType === b.KeyType ? 0 : a.KeyType === "HASH" ? -1 : 1))
      .map((k) => ({ name: k.AttributeName, order: "ASC" }));
  }

  async listTableIndexes(table: string, _schema?: string): Promise<TableIndex[]> {
    const desc = await this.describe(table, true);
    const indexes: TableIndex[] = [
      {
        id: "PRIMARY",
        table,
        schema: null,
        name: "PRIMARY",
        columns: this.indexColumns(desc.KeySchema),
        unique: true,
        primary: true,
      },
    ];
    for (const gsi of desc.GlobalSecondaryIndexes ?? []) {
      indexes.push({
        id: gsi.IndexName,
        table,
        schema: null,
        name: gsi.IndexName,
        columns: this.indexColumns(gsi.KeySchema),
        unique: false,
        primary: false,
      });
    }
    for (const lsi of desc.LocalSecondaryIndexes ?? []) {
      indexes.push({
        id: lsi.IndexName,
        table,
        schema: null,
        name: lsi.IndexName,
        columns: this.indexColumns(lsi.KeySchema),
        unique: false,
        primary: false,
      });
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

  async getPrimaryKey(table: string, schema?: string): Promise<string | null> {
    const keys = await this.getPrimaryKeys(table, schema);
    return keys.length === 1 ? keys[0].columnName : null;
  }

  async getPrimaryKeys(table: string, _schema?: string): Promise<PrimaryKeyColumn[]> {
    const desc = await this.describe(table);
    return this.keySchema(desc).map((k, i) => ({ columnName: k.AttributeName, position: i + 1 }));
  }

  async getTableProperties(table: string, schema?: string): Promise<TableProperties | null> {
    const desc = await this.describe(table, true);
    const indexes = await this.listTableIndexes(table, schema);
    const billing = desc.BillingModeSummary?.BillingMode
      ?? (desc.ProvisionedThroughput?.ReadCapacityUnits ? "PROVISIONED" : "PAY_PER_REQUEST");
    const parts = [
      `Status: ${desc.TableStatus}`,
      `Items: ${desc.ItemCount ?? 0} (approximate)`,
      `Billing mode: ${billing}`,
    ];
    if (billing === "PROVISIONED" && desc.ProvisionedThroughput) {
      parts.push(
        `Read capacity: ${desc.ProvisionedThroughput.ReadCapacityUnits}`,
        `Write capacity: ${desc.ProvisionedThroughput.WriteCapacityUnits}`
      );
    }
    if (desc.StreamSpecification?.StreamEnabled) {
      parts.push(`Stream: ${desc.StreamSpecification.StreamViewType}`);
    }
    if (desc.TableArn) parts.push(`ARN: ${desc.TableArn}`);
    return {
      description: parts.join("\n"),
      size: desc.TableSizeBytes,
      indexes,
      relations: [],
      triggers: [],
      createdAt: desc.CreationDateTime ? new Date(desc.CreationDateTime).toISOString() : undefined,
    };
  }

  // Structure ****************************************************************

  async listCharsets(): Promise<string[]> {
    return [];
  }

  async getDefaultCharset(): Promise<string> {
    return null;
  }

  async listCollations(_charset: string): Promise<string[]> {
    return [];
  }

  async createDatabase(_databaseName: string, _charset: string, _collation: string): Promise<string> {
    throw new Error("DynamoDB does not support creating databases");
  }

  async createDatabaseSQL(): Promise<string> {
    throw new Error("DynamoDB does not support creating databases");
  }

  async getTableCreateScript(table: string, _schema?: string): Promise<string> {
    // There is no DDL for DynamoDB; show the equivalent CreateTable input.
    const desc = await this.describe(table, true);
    const input: Record<string, any> = {
      TableName: desc.TableName,
      AttributeDefinitions: desc.AttributeDefinitions,
      KeySchema: desc.KeySchema,
      BillingMode: desc.BillingModeSummary?.BillingMode ?? "PROVISIONED",
    };
    if (input.BillingMode === "PROVISIONED" && desc.ProvisionedThroughput) {
      input.ProvisionedThroughput = {
        ReadCapacityUnits: desc.ProvisionedThroughput.ReadCapacityUnits,
        WriteCapacityUnits: desc.ProvisionedThroughput.WriteCapacityUnits,
      };
    }
    if (desc.GlobalSecondaryIndexes?.length) {
      input.GlobalSecondaryIndexes = desc.GlobalSecondaryIndexes.map((g) => ({
        IndexName: g.IndexName,
        KeySchema: g.KeySchema,
        Projection: g.Projection,
      }));
    }
    if (desc.LocalSecondaryIndexes?.length) {
      input.LocalSecondaryIndexes = desc.LocalSecondaryIndexes.map((l) => ({
        IndexName: l.IndexName,
        KeySchema: l.KeySchema,
        Projection: l.Projection,
      }));
    }
    return JSON.stringify(input, null, 2);
  }

  async getViewCreateScript(_view: string, _schema?: string): Promise<string[]> {
    return [];
  }

  async getRoutineCreateScript(_routine: string, _type: string, _schema?: string): Promise<string[]> {
    return [];
  }

  /** Creates a table with a single string partition key named `id`. */
  async createTable(spec: CreateTableSpec): Promise<void> {
    this.assertWritable();
    await this.raw.send(new CreateTableCommand({
      TableName: spec.table,
      AttributeDefinitions: [{ AttributeName: "id", AttributeType: "S" }],
      KeySchema: [{ AttributeName: "id", KeyType: "HASH" }],
      BillingMode: "PAY_PER_REQUEST",
    }));
    await waitUntilTableExists({ client: this.raw, maxWaitTime: 120 }, { TableName: spec.table });
  }

  getBuilder(table: string, schema?: string): ChangeBuilderBase {
    return new DynamoDBChangeBuilder(table, schema);
  }

  async alterTableSql(): Promise<string> {
    return "";
  }

  async alterTable(): Promise<void> {
    throw new Error("DynamoDB is schemaless; attributes are added and removed per item");
  }

  async alterIndexSql(changes: IndexAlterations): Promise<string | null> {
    const lines = [
      ...changes.additions.map((a) => `-- Create global secondary index ${a.name} on (${a.columns.map((c) => c.name).join(", ")})`),
      ...changes.drops.map((d) => `-- Delete global secondary index ${d.name}`),
    ];
    return lines.join("\n");
  }

  async alterIndex(changes: IndexAlterations): Promise<void> {
    this.assertWritable();
    const { table } = changes;
    const desc = await this.describe(table, true);
    const billing = desc.BillingModeSummary?.BillingMode
      ?? (desc.ProvisionedThroughput?.ReadCapacityUnits ? "PROVISIONED" : "PAY_PER_REQUEST");
    let columnTypes: Map<string, string> | null = null;

    // DynamoDB accepts one index create/delete per UpdateTable call.
    for (const drop of changes.drops ?? []) {
      await this.raw.send(new UpdateTableCommand({
        TableName: table,
        GlobalSecondaryIndexUpdates: [{ Delete: { IndexName: drop.name } }],
      }));
    }

    for (const add of changes.additions ?? []) {
      if (!add.columns?.length || add.columns.length > 2) {
        throw new Error("A global secondary index needs a partition key and an optional sort key");
      }
      const keySchema: KeySchemaElement[] = add.columns.map((c, i) => ({
        AttributeName: c.name,
        KeyType: i === 0 ? "HASH" : "RANGE",
      }));
      const definitions: AttributeDefinition[] = [];
      for (const col of add.columns) {
        let type = this.attributeType(desc, col.name);
        if (!type) {
          if (!columnTypes) {
            const cols = await this.listTableColumns(table);
            columnTypes = new Map(cols.map((c) => [c.columnName, c.dataType]));
          }
          const label = columnTypes.get(col.name);
          type = label === "Number" ? "N" : label === "Binary" ? "B" : "S";
        }
        definitions.push({ AttributeName: col.name, AttributeType: type as ScalarAttributeType });
      }
      const name = add.name || `${add.columns.map((c) => c.name).join("_")}_index`;
      await this.raw.send(new UpdateTableCommand({
        TableName: table,
        AttributeDefinitions: definitions,
        GlobalSecondaryIndexUpdates: [{
          Create: {
            IndexName: name,
            KeySchema: keySchema,
            Projection: { ProjectionType: "ALL" },
            ...(billing === "PROVISIONED"
              ? { ProvisionedThroughput: { ReadCapacityUnits: 1, WriteCapacityUnits: 1 } }
              : {}),
          },
        }],
      }));
    }
    this.describeCache.delete(table);
  }

  async alterRelationSql(): Promise<string | null> {
    return null;
  }

  async alterRelation(): Promise<void> {
    throw new Error("DynamoDB does not support relations");
  }

  async setTableDescription(_table: string, _description: string, _schema?: string): Promise<string> {
    throw new Error("DynamoDB does not support table descriptions");
  }

  async setElementNameSql(): Promise<string> {
    return "";
  }

  async setElementName(): Promise<void> {
    throw new Error("DynamoDB does not support renaming tables");
  }

  async dropElement(elementName: string, typeOfElement: DatabaseElement, _schema?: string): Promise<void> {
    this.assertWritable();
    if (typeOfElement !== DatabaseElement.TABLE) {
      throw new Error(`DynamoDB cannot drop elements of type ${typeOfElement}`);
    }
    await this.raw.send(new DeleteTableCommand({ TableName: elementName }));
    await waitUntilTableNotExists({ client: this.raw, maxWaitTime: 120 }, { TableName: elementName });
    this.describeCache.delete(elementName);
  }

  async truncateElementSql(): Promise<string> {
    return "";
  }

  /** Deletes every item in a table, keeping the table and its indexes. */
  async truncateElement(elementName: string, typeOfElement: DatabaseElement, _schema?: string): Promise<void> {
    this.assertWritable();
    if (typeOfElement !== DatabaseElement.TABLE) {
      throw new Error(`DynamoDB cannot truncate elements of type ${typeOfElement}`);
    }
    const keys = (await this.getPrimaryKeys(elementName)).map((k) => k.columnName);
    const names = Object.fromEntries(keys.map((k, i) => [`#k${i}`, k]));
    let start: DynamoItem | undefined = undefined;
    do {
      const res = await this.doc.send(new ScanCommand({
        TableName: elementName,
        ProjectionExpression: Object.keys(names).join(", "),
        ExpressionAttributeNames: names,
        ExclusiveStartKey: start,
      }));
      await this.batchWrite(elementName, (res.Items ?? []).map((Key) => ({ DeleteRequest: { Key } })));
      start = res.LastEvaluatedKey;
    } while (start);
  }

  async truncateAllTables(_schema?: string): Promise<void> {
    this.assertWritable();
    for (const table of await this.listTables()) {
      await this.truncateElement(table.name, DatabaseElement.TABLE);
    }
  }

  async duplicateTable(_tableName: string, _duplicateTableName: string, _schema?: string): Promise<void> {
    throw new Error("DynamoDB does not support duplicating tables");
  }

  async duplicateTableSql(_tableName: string, _duplicateTableName: string, _schema?: string): Promise<string> {
    throw new Error("DynamoDB does not support duplicating tables");
  }

  // Queries ******************************************************************

  wrapIdentifier(value: string): string {
    return wrapId(value);
  }

  protected parseTableColumn(column: { columnName: string; dataType?: string }): BksField {
    const code = Object.entries({ Number: "N", Boolean: "BOOL", Binary: "B", String: "S" })
      .find(([label]) => label === column.dataType)?.[1];
    return { name: column.columnName, bksType: bksTypeFor(code) };
  }

  private checkStatements(statements: string[], options?: PluginExecuteOptions & Record<string, any>) {
    const readOnly = this.readOnlyMode || options?.forceReadOnly;
    if (readOnly && !options?.overrideReadonly && statements.some((s) => !isReadStatement(s))) {
      throw new Error(errorMessages.readOnly);
    }
  }

  private async runStatement(statement: string, signal?: AbortSignal): Promise<NgQueryResult> {
    const isRead = isReadStatement(statement);
    const rows: DynamoItem[] = [];
    let token: string | undefined = undefined;
    let truncated = false;
    do {
      const res = await this.doc.send(
        new ExecuteStatementCommand({ Statement: statement, NextToken: token }),
        { abortSignal: signal }
      );
      rows.push(...(res.Items ?? []).map(toDisplayItem));
      token = res.NextToken;
      if (token && rows.length >= MAX_QUERY_ROWS) {
        truncated = true;
        break;
      }
    } while (token);

    const fields = fieldsFromRows(rows).map((name) => ({ id: name, name }));
    return {
      command: statementKeyword(statement),
      rows,
      fields,
      rowCount: rows.length,
      affectedRows: isRead ? 0 : 1,
      truncated,
    };
  }

  private async executeStatements(
    queryText: string,
    options?: PluginExecuteOptions & Record<string, any>,
    signal?: AbortSignal
  ): Promise<NgQueryResult[]> {
    const statements = splitPartiQLStatements(queryText);
    this.checkStatements(statements, options);
    const results: NgQueryResult[] = [];
    for (const statement of statements) {
      if (signal?.aborted) break;
      results.push(await this.runStatement(statement, signal));
    }
    return results;
  }

  async executeQuery(queryText: string, options?: PluginExecuteOptions & Record<string, any>): Promise<NgQueryResult[]> {
    return this.executeStatements(queryText, options);
  }

  async query(queryText: string, _tabId?: number, options?: any): Promise<CancelableQuery> {
    const controller = new AbortController();
    return {
      execute: async () => {
        try {
          return await this.executeStatements(queryText, options, controller.signal);
        } catch (err) {
          if (controller.signal.aborted) {
            throw new Error("Query cancelled");
          }
          throw err;
        }
      },
      cancel: async () => {
        controller.abort();
      },
    };
  }

  async executeCommand(commandText: string): Promise<NgQueryResult[]> {
    return this.executeQuery(commandText);
  }

  protected async rawExecuteQuery(q: string, options: any): Promise<DynamoQueryResult | DynamoQueryResult[]> {
    const results = await this.executeStatements(q, options);
    const mapped = results.map((r) => ({
      columns: r.fields.map((f) => ({ name: f.name })),
      rows: r.rows,
      arrayMode: false,
    }));
    return options?.multiple ? mapped : mapped[0];
  }

  protected async checkIsConnected(): Promise<boolean> {
    try {
      await this.raw.send(new ListTablesCommand({ Limit: 1 }));
      return true;
    } catch {
      return false;
    }
  }

  // Table data ***************************************************************

  private coerceForColumn(value: any, dataType?: string): any {
    if (value === null || value === undefined) return value;
    if (typeof value !== "string") return value;
    switch (dataType) {
      case "Number": {
        const trimmed = value.trim();
        if (trimmed !== "" && Number.isFinite(Number(trimmed))) {
          const num = wrapNumber(trimmed);
          // Too large for a JS number: send the exact digits.
          return typeof num === "number" ? num : NumberValue.from(trimmed);
        }
        return value;
      }
      case "Boolean": {
        const lower = value.trim().toLowerCase();
        if (lower === "true") return true;
        if (lower === "false") return false;
        return value;
      }
      case "Map":
      case "List":
      case "String Set":
      case "Number Set": {
        try {
          const parsed = JSON.parse(value);
          if (dataType === "String Set" && Array.isArray(parsed)) return new Set(parsed.map(String));
          if (dataType === "Number Set" && Array.isArray(parsed)) return new Set(parsed.map(Number));
          return parsed;
        } catch {
          return value;
        }
      }
      default:
        return value;
    }
  }

  private async columnTypes(table: string): Promise<Map<string, string>> {
    const columns = await this.listTableColumns(table);
    return new Map(columns.map((c) => [c.columnName, c.dataType]));
  }

  /** Builds a Scan FilterExpression from table filters. */
  private buildFilterExpression(
    filters: TableFilter[],
    types: Map<string, string>,
    names: Record<string, string>,
    values: Record<string, any>
  ): string | undefined {
    if (!filters?.length) return undefined;
    let n = 0;
    const nameFor = (field: string) => {
      const existing = Object.entries(names).find(([, v]) => v === field)?.[0];
      if (existing) return existing;
      const key = `#f${Object.keys(names).length}`;
      names[key] = field;
      return key;
    };
    const valueFor = (field: string, value: any) => {
      const key = `:v${n++}`;
      values[key] = this.coerceForColumn(value, types.get(field));
      return key;
    };

    const parts = filters.map((filter) => {
      const name = nameFor(filter.field);
      const type = filter.type.toLowerCase();
      const list = _.isArray(filter.value) ? filter.value : [filter.value];
      switch (type) {
        case "=":
        case "<":
        case "<=":
        case ">":
        case ">=":
          return `${name} ${type} ${valueFor(filter.field, filter.value)}`;
        case "!=":
          return `${name} <> ${valueFor(filter.field, filter.value)}`;
        case "in":
          return `${name} IN (${list.map((v) => valueFor(filter.field, v)).join(", ")})`;
        case "not in":
          return `NOT (${name} IN (${list.map((v) => valueFor(filter.field, v)).join(", ")}))`;
        case "like":
        case "ilike":
          return `contains(${name}, ${valueFor(filter.field, String(filter.value ?? "").replace(/^%|%$/g, ""))})`;
        case "not like":
        case "not ilike":
          return `NOT contains(${name}, ${valueFor(filter.field, String(filter.value ?? "").replace(/^%|%$/g, ""))})`;
        case "is": {
          const nullValue = `:v${n++}`;
          values[nullValue] = null;
          return `(attribute_not_exists(${name}) OR ${name} = ${nullValue})`;
        }
        case "is not": {
          const nullValue = `:v${n++}`;
          values[nullValue] = null;
          return `(attribute_exists(${name}) AND ${name} <> ${nullValue})`;
        }
        default:
          throw new Error(`Unsupported filter operator: ${filter.type}`);
      }
    });

    return parts.reduce((acc, part, i) => {
      if (i === 0) return `(${part})`;
      const op = filters[i].op === "OR" ? "OR" : "AND";
      return `${acc} ${op} (${part})`;
    }, "");
  }

  private async buildScanInput({ table, filters, selects }: ScanOptions): Promise<ScanCommandInput> {
    const input: ScanCommandInput = { TableName: table };
    if (typeof filters === "string" && filters.trim()) {
      throw new Error("DynamoDB does not support raw filters in the table view; use the query editor");
    }
    const names: Record<string, string> = {};
    const values: Record<string, any> = {};
    const structured = Array.isArray(filters) ? filters.filter((f) => f.field && f.type) : [];
    const types = structured.length ? await this.columnTypes(table) : new Map<string, string>();
    const expression = this.buildFilterExpression(structured, types, names, values);
    if (expression) input.FilterExpression = expression;

    const projection = (selects ?? []).filter((s) => s && s !== "*");
    if (projection.length) {
      input.ProjectionExpression = projection
        .map((field) => {
          const existing = Object.entries(names).find(([, v]) => v === field)?.[0];
          if (existing) return existing;
          const key = `#p${Object.keys(names).length}`;
          names[key] = field;
          return key;
        })
        .join(", ");
    }
    if (Object.keys(names).length) input.ExpressionAttributeNames = names;
    if (Object.keys(values).length) input.ExpressionAttributeValues = values;
    return input;
  }

  private sortRows(rows: DynamoItem[], orderBy: OrderBy[]): DynamoItem[] {
    if (!orderBy?.length) return rows;
    return _.orderBy(
      rows,
      orderBy.map((o) => (row: DynamoItem) => row[o.field]),
      orderBy.map((o) => (o.dir?.toUpperCase() === "DESC" ? "desc" : "asc"))
    );
  }

  async selectTop(
    table: string,
    offset: number,
    limit: number,
    orderBy: OrderBy[],
    filters: string | TableFilter[],
    _schema?: string,
    selects?: string[]
  ): Promise<TableResult> {
    const input = await this.buildScanInput({ table, filters, selects });
    const wanted = offset + limit;
    const items: DynamoItem[] = [];
    let start: DynamoItem | undefined = undefined;
    do {
      const res = await this.doc.send(new ScanCommand({ ...input, ExclusiveStartKey: start }));
      items.push(...(res.Items ?? []));
      start = res.LastEvaluatedKey;
    } while (start && items.length < wanted);

    const page = this.sortRows(items.slice(offset, wanted).map(toDisplayItem), orderBy);
    const columns = await this.listTableColumns(table).catch(() => [] as ExtendedTableColumn[]);
    const projection = (selects ?? []).filter((s) => s && s !== "*");
    const fieldNames = projection.length
      ? projection
      : _.uniq([...columns.map((c) => c.columnName), ...fieldsFromRows(page)]);
    const byName = new Map(columns.map((c) => [c.columnName, c]));
    return {
      result: page,
      fields: fieldNames.map((name) => byName.get(name)?.bksField ?? { name, bksType: "UNKNOWN" }),
    };
  }

  async selectTopSql(
    table: string,
    _offset: number,
    _limit: number,
    _orderBy: OrderBy[],
    filters: string | TableFilter[],
    _schema?: string,
    selects?: string[]
  ): Promise<string> {
    const projection = (selects ?? []).filter((s) => s && s !== "*");
    const columns = projection.length ? projection.map(wrapId).join(", ") : "*";
    let where = "";
    if (typeof filters === "string" && filters.trim()) {
      where = ` WHERE ${filters}`;
    } else if (Array.isArray(filters) && filters.length) {
      const parts = filters.map((f) => {
        const field = wrapId(f.field);
        const list = _.isArray(f.value) ? f.value : [f.value];
        switch (f.type.toLowerCase()) {
          case "!=":
            return `${field} <> ${partiqlLiteral(f.value)}`;
          case "in":
            return `${field} IN [${list.map(partiqlLiteral).join(", ")}]`;
          case "not in":
            return `NOT ${field} IN [${list.map(partiqlLiteral).join(", ")}]`;
          case "like":
          case "ilike":
            return `contains(${field}, ${partiqlLiteral(f.value)})`;
          case "not like":
          case "not ilike":
            return `NOT contains(${field}, ${partiqlLiteral(f.value)})`;
          case "is":
            return `${field} IS MISSING`;
          case "is not":
            return `${field} IS NOT MISSING`;
          default:
            return `${field} ${f.type} ${partiqlLiteral(f.value)}`;
        }
      });
      where = " WHERE " + parts.reduce((acc, p, i) => (i === 0 ? p : `${acc} ${filters[i].op === "OR" ? "OR" : "AND"} ${p}`), "");
    }
    return `SELECT ${columns} FROM ${wrapId(table)}${where}`;
  }

  async getQuerySelectTop(table: string, _limit: number, _schema?: string): Promise<string> {
    return `SELECT * FROM ${wrapId(table)}`;
  }

  async getTableLength(table?: string, _schema?: string): Promise<number> {
    if (!table) return 0;
    const desc = await this.describe(table, true);
    if ((desc.TableSizeBytes ?? 0) > COUNT_SCAN_MAX_BYTES) {
      return desc.ItemCount ?? 0;
    }
    let count = 0;
    let start: DynamoItem | undefined = undefined;
    do {
      const res = await this.doc.send(new ScanCommand({ TableName: table, Select: "COUNT", ExclusiveStartKey: start }));
      count += res.Count ?? 0;
      start = res.LastEvaluatedKey;
    } while (start);
    return count;
  }

  async getFilteredDataCount(table: string, _schema: string | null, filter: string): Promise<string> {
    if (filter?.trim()) return "";
    return String(await this.getTableLength(table));
  }

  async getQueryForFilter(filter: TableFilter): Promise<string> {
    return (await this.selectTopSql("t", 0, 0, [], [filter])).replace(/^.*? WHERE /, "");
  }

  async selectTopStream(
    table: string,
    _orderBy: OrderBy[],
    filters: string | TableFilter[],
    chunkSize: number,
    _schema?: string
  ): Promise<StreamResults> {
    const input = await this.buildScanInput({ table, filters });
    const columns = await this.listTableColumns(table);
    const fetchPage: PageFetcher = async (token, signal) => {
      const res = await this.doc.send(
        new ScanCommand({ ...input, ExclusiveStartKey: token }),
        { abortSignal: signal }
      );
      return { items: res.Items ?? [], next: res.LastEvaluatedKey };
    };
    let totalRows: number | undefined;
    if (!input.FilterExpression) {
      totalRows = (await this.describe(table)).ItemCount;
    }
    return {
      totalRows,
      columns,
      cursor: new DynamoDBCursor(fetchPage, chunkSize, columns),
    };
  }

  async queryStream(query: string, chunkSize: number): Promise<StreamResults> {
    const statements = splitPartiQLStatements(query);
    if (statements.length !== 1) {
      throw new Error("Only a single PartiQL statement can be streamed");
    }
    this.checkStatements(statements);
    const statement = statements[0];
    const fetchPage: PageFetcher = async (token, signal) => {
      const res = await this.doc.send(
        new ExecuteStatementCommand({ Statement: statement, NextToken: token }),
        { abortSignal: signal }
      );
      return { items: res.Items ?? [], next: res.NextToken };
    };
    const cursor = new DynamoDBCursor(fetchPage, chunkSize);
    return {
      totalRows: undefined,
      get columns() {
        return cursor.columns ?? [];
      },
      cursor,
    };
  }

  // Edits ********************************************************************

  private async batchWrite(table: string, requests: any[]): Promise<void> {
    for (const chunk of _.chunk(requests, BATCH_WRITE_SIZE)) {
      let pending: any[] = chunk;
      let attempt = 0;
      while (pending.length) {
        const res = await this.doc.send(new BatchWriteCommand({ RequestItems: { [table]: pending } }));
        pending = res.UnprocessedItems?.[table] ?? [];
        if (pending.length) {
          attempt++;
          if (attempt > 8) throw new Error(`Unable to write ${pending.length} item(s) to ${table}`);
          await new Promise((r) => setTimeout(r, Math.min(100 * 2 ** attempt, 3000)));
        }
      }
    }
  }

  private prepareItem(row: DynamoItem, types: Map<string, string>): DynamoItem {
    const item: DynamoItem = {};
    for (const [key, value] of Object.entries(row)) {
      if (value === undefined) continue;
      item[key] = this.coerceForColumn(value, types.get(key));
    }
    return item;
  }

  private async keyFor(table: string, primaryKeys: { column: string; value: any }[]): Promise<DynamoItem> {
    const desc = await this.describe(table);
    const key: DynamoItem = {};
    for (const k of this.keySchema(desc)) {
      const pk = primaryKeys.find((p) => p.column === k.AttributeName);
      if (!pk) throw new Error(`Missing key attribute ${k.AttributeName} for ${table}`);
      key[k.AttributeName] = this.coerceForColumn(pk.value, dynamoTypeLabel(this.attributeType(desc, k.AttributeName)));
    }
    return key;
  }

  /** Bulk insert (overwrites items with the same key), batched 25 at a time. */
  async insertRows(inserts: TableInsert[]): Promise<void> {
    this.assertWritable();
    for (const insert of inserts) {
      const types = await this.columnTypes(insert.table);
      await this.batchWrite(
        insert.table,
        insert.data.map((row) => ({ PutRequest: { Item: this.prepareItem(row, types) } }))
      );
    }
  }

  async applyChangesSql(changes: TableChanges): Promise<string> {
    const lines: string[] = [];
    for (const ins of changes.inserts ?? []) {
      for (const row of ins.data) {
        const body = Object.entries(row)
          .map(([k, v]) => `'${k.replaceAll("'", "''")}': ${partiqlLiteral(v)}`)
          .join(", ");
        lines.push(`INSERT INTO ${wrapId(ins.table)} VALUE {${body}}`);
      }
    }
    for (const upd of changes.updates ?? []) {
      const where = upd.primaryKeys.map((pk) => `${wrapId(pk.column)} = ${partiqlLiteral(pk.value)}`).join(" AND ");
      lines.push(`UPDATE ${wrapId(upd.table)} SET ${wrapId(upd.column)} = ${partiqlLiteral(upd.value)} WHERE ${where}`);
    }
    for (const del of changes.deletes ?? []) {
      const where = del.primaryKeys.map((pk) => `${wrapId(pk.column)} = ${partiqlLiteral(pk.value)}`).join(" AND ");
      lines.push(`DELETE FROM ${wrapId(del.table)} WHERE ${where}`);
    }
    return lines.join(";\n");
  }

  async executeApplyChanges(changes: TableChanges): Promise<TableUpdateResult[]> {
    this.assertWritable();
    const typeCache = new Map<string, Map<string, string>>();
    const typesFor = async (table: string) => {
      if (!typeCache.has(table)) typeCache.set(table, await this.columnTypes(table));
      return typeCache.get(table);
    };

    for (const insert of changes.inserts ?? []) {
      const desc = await this.describe(insert.table);
      const hashKey = this.keySchema(desc)[0]?.AttributeName;
      const types = await typesFor(insert.table);
      for (const row of insert.data) {
        await this.doc.send(new PutCommand({
          TableName: insert.table,
          Item: this.prepareItem(row, types),
          ...(hashKey
            ? { ConditionExpression: "attribute_not_exists(#pk)", ExpressionAttributeNames: { "#pk": hashKey } }
            : {}),
        }));
      }
    }

    const updated: DynamoItem[] = [];
    for (const update of changes.updates ?? []) {
      const types = await typesFor(update.table);
      const key = await this.keyFor(update.table, update.primaryKeys);
      const dataType = update.columnObject?.dataType ?? types.get(update.column);
      const value = this.coerceForColumn(update.value, dataType);

      if (Object.prototype.hasOwnProperty.call(key, update.column)) {
        // Key attributes can't be updated in place: copy to the new key, delete the old item.
        const existing = await this.doc.send(new GetCommand({ TableName: update.table, Key: key, ConsistentRead: true }));
        if (!existing.Item) throw new Error(`Item not found in ${update.table}`);
        const replacement = { ...existing.Item, [update.column]: value };
        await this.doc.send(new TransactWriteCommand({
          TransactItems: [
            { Delete: { TableName: update.table, Key: key } },
            { Put: { TableName: update.table, Item: replacement } },
          ],
        }));
        updated.push(toDisplayItem(replacement));
        continue;
      }

      const res = await this.doc.send(new UpdateCommand({
        TableName: update.table,
        Key: key,
        ...(value === undefined
          ? { UpdateExpression: "REMOVE #c", ExpressionAttributeNames: { "#c": update.column } }
          : {
            UpdateExpression: "SET #c = :v",
            ExpressionAttributeNames: { "#c": update.column },
            ExpressionAttributeValues: { ":v": value },
          }),
        ReturnValues: "ALL_NEW",
      }));
      if (res.Attributes) updated.push(toDisplayItem(res.Attributes));
    }

    for (const del of changes.deletes ?? []) {
      const key = await this.keyFor(del.table, del.primaryKeys);
      await this.doc.send(new DeleteCommand({ TableName: del.table, Key: key }));
    }

    return updated;
  }

  async getInsertQuery(tableInsert: TableInsert): Promise<string> {
    return this.applyChangesSql({ inserts: [tableInsert], updates: [], deletes: [] });
  }

  async getImportSQL(importedData: any[], tableName: string): Promise<string> {
    return this.applyChangesSql({ inserts: [{ table: tableName, data: importedData }], updates: [], deletes: [] });
  }
}
