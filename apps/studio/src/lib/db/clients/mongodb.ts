// Copyright (c) Jazzy Studio contributors. Licensed under the GPLv3.
import { EventEmitter } from "events";
import util from "util";
import _ from "lodash";
import {
  BSON,
  Decimal128,
  Document,
  Filter,
  FindCursor,
  AggregationCursor,
  Long,
  MongoClient,
  MongoClientOptions,
  ObjectId,
  Sort,
} from "mongodb";
import { QueryLeaf } from "@queryleaf/lib";
import rawLog from "@bksLogger";
import {
  BeeCursor,
  BksField,
  BksFieldType,
  CancelableQuery,
  DatabaseFilterOptions,
  ExtendedTableColumn,
  FieldDescriptor,
  NgQueryResult,
  OrderBy,
  PluginExecuteOptions,
  PrimaryKeyColumn,
  Routine,
  StreamResults,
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
import {
  AppContextProvider,
  BaseQueryResult,
  BasicDatabaseClient,
} from "./BasicDatabaseClient";
import { IDbConnectionServer } from "../backendTypes";
import { DatabaseElement, IDbConnectionDatabase } from "../types";
import { ChangeBuilderBase } from "@shared/lib/sql/change_builder/ChangeBuilderBase";
import {
  CreateIndexSpec,
  Dialect,
  DropIndexSpec,
  IndexAlterations,
  IndexColumn,
  SchemaItem,
  TableKey,
} from "@shared/lib/dialects/models";
import { MongoDBObjectIdTranscoder } from "../serialization/transcoders";
import { errorMessages } from "./utils";

const log = rawLog.scope("mongodb");

const EJSON = BSON.EJSON;

/** How many documents are read to work out the "columns" of a collection. */
const COLUMN_SAMPLE_SIZE = 100;

const mongoContext: AppContextProvider = {
  getExecutionContext() {
    return null;
  },
  async logQuery() {
    return null;
  },
};

type MongoQueryResult = BaseQueryResult;

type MongoCursorLike = Pick<FindCursor<Document>, "hasNext" | "next" | "close"> & {
  readBufferedDocuments?: (n?: number) => Document[];
};

/**
 * Detects `authMechanism=GSSAPI` (Kerberos) in a MongoDB connection string.
 * Works on the raw string, since seed lists (`h1,h2:27017`) are not valid URLs.
 */
export function urlUsesGssapi(url: string): boolean {
  if (!url || typeof url !== "string") return false;
  const queryStart = url.indexOf("?");
  if (queryStart === -1) return false;
  return url
    .slice(queryStart + 1)
    .split("&")
    .some((pair) => {
      const [key, ...rest] = pair.split("=");
      let value = rest.join("=");
      try {
        value = decodeURIComponent(value);
      } catch {
        // keep the raw value
      }
      return key.toLowerCase() === "authmechanism" && value.trim().toUpperCase() === "GSSAPI";
    });
}

interface ParsedMongoUrl {
  scheme: string;
  userInfo: string;
  hosts: string[];
  rest: string;
}

/** Split a connection string into scheme, credentials, host list and path/query. */
function parseMongoUrl(url: string): ParsedMongoUrl | null {
  const match = /^(mongodb(?:\+srv)?):\/\/(?:([^@/]*)@)?([^/?]*)(.*)$/i.exec(url || "");
  if (!match) return null;
  return {
    scheme: match[1],
    userInfo: match[2] ?? "",
    hosts: match[3].split(",").filter(Boolean),
    rest: match[4] ?? "",
  };
}

function setUrlParam(rest: string, key: string, value: string): string {
  const [pathPart, query = ""] = rest.split("?");
  const params = query
    .split("&")
    .filter((p) => p && p.split("=")[0].toLowerCase() !== key.toLowerCase());
  params.push(`${key}=${value}`);
  return `${pathPart || "/"}?${params.join("&")}`;
}

function getUrlParam(rest: string, key: string): string | null {
  const query = rest.split("?")[1];
  if (!query) return null;
  const pair = query.split("&").find((p) => p.split("=")[0].toLowerCase() === key.toLowerCase());
  if (!pair) return null;
  return decodeURIComponent(pair.split("=").slice(1).join("="));
}

function bsonTypeName(value: any): string | undefined {
  return value && typeof value === "object" ? value._bsontype : undefined;
}

function isObjectIdLike(value: any): boolean {
  return value instanceof ObjectId || bsonTypeName(value) === "ObjectId" || bsonTypeName(value) === "ObjectID";
}

function isPlainObject(value: any): boolean {
  return _.isPlainObject(value) || (value && typeof value === "object" && !bsonTypeName(value)
    && !Array.isArray(value) && !(value instanceof Date) && !ArrayBuffer.isView(value)
    && !(value instanceof RegExp) && !(value instanceof Map) && !(value instanceof Set));
}

/** Name of the BSON type of a value, using the names in the MongoDB dialect data. */
export function mongoTypeOf(value: any): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return "string";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "double";
  if (typeof value === "bigint") return "long";
  if (value instanceof Date) return "date";
  if (Array.isArray(value)) return "array";
  if (value instanceof RegExp) return "regex";
  if (ArrayBuffer.isView(value)) return "binData";
  switch (bsonTypeName(value)) {
    case "ObjectId":
    case "ObjectID":
      return "objectid";
    case "Binary":
      return "binData";
    case "Decimal128":
      return "decimal";
    case "Long":
      return "long";
    case "Int32":
      return "int";
    case "Double":
      return "double";
    case "Timestamp":
      return "timestamp";
    case "BSONRegExp":
      return "regex";
    case "Code":
      return "javascript";
    case "MinKey":
      return "minKey";
    case "MaxKey":
      return "maxKey";
    case "DBRef":
      return "object";
    default:
      return "object";
  }
}

export function mongoTypeToBksType(type: string): BksFieldType {
  switch (type) {
    case "objectid":
      return "OBJECTID";
    case "binData":
      return "BINARY";
    case "string":
      return "STRING";
    case "int":
    case "long":
      return "INTEGER";
    case "double":
      return "FLOAT";
    case "number":
      return "NUMBER";
    case "decimal":
      return "DECIMAL";
    case "bool":
      return "BOOLEAN";
    case "date":
      return "DATETIME";
    case "object":
      return "OBJECT";
    case "array":
      return "ARRAY";
    default:
      return "UNKNOWN";
  }
}

/**
 * Convert a value nested inside a document into something that survives the
 * structured clone to the renderer and can be edited as JSON. Uses relaxed
 * Extended JSON, so `{ $oid }`, `{ $date }` and friends round trip on edit.
 */
function toNestedValue(value: any): any {
  if (value === undefined) return undefined;
  try {
    return EJSON.serialize(value, { relaxed: true });
  } catch (e) {
    log.debug("Could not serialize nested value", e);
    return String(value);
  }
}

/** Convert a top level document field for display in the grid. */
function toCellValue(value: any): any {
  if (value === null || value === undefined) return value;
  if (isObjectIdLike(value)) return value; // handled by the ObjectId transcoder
  if (value instanceof Date || typeof value !== "object") return value;
  switch (bsonTypeName(value)) {
    case "Decimal128":
      return value.toString();
    case "Long": {
      const n = (value as Long).toNumber();
      return Number.isSafeInteger(n) ? n : value.toString();
    }
    case "Int32":
    case "Double":
      return value.valueOf();
    case "Binary":
      return value;
    case "Code":
      return value.code;
    default:
      break;
  }
  if (bsonTypeName(value)) return toNestedValue(value);
  if (Array.isArray(value) || isPlainObject(value)) return toNestedValue(value);
  return value;
}

/** Convert a value to a plain JS value, used for export streams and shell rows. */
export function toPlainValue(value: any): any {
  if (value === null || value === undefined) return value;
  if (typeof value !== "object") return value;
  if (value instanceof Date) return value;
  if (isObjectIdLike(value)) return value.toHexString();
  switch (bsonTypeName(value)) {
    case "Decimal128":
      return value.toString();
    case "Long": {
      const n = value.toNumber();
      return Number.isSafeInteger(n) ? n : value.toString();
    }
    case "Int32":
    case "Double":
      return value.valueOf();
    case "Binary":
      return Buffer.from(value.buffer);
    case "Code":
      return value.code;
    case "BSONRegExp":
      return `/${value.pattern}/${value.options}`;
    case "Timestamp":
      return value.toString();
    default:
      break;
  }
  if (bsonTypeName(value)) return toNestedValue(value);
  if (Array.isArray(value)) return value.map((v) => toPlainValue(v));
  if (ArrayBuffer.isView(value)) return value;
  if (isPlainObject(value)) return _.mapValues(value, (v) => toPlainValue(v));
  return value;
}

/** Undo the ObjectId transcoding / structured clone of an `_id` value from the renderer. */
function normalizeKeyValue(value: any): any {
  if (value === null || value === undefined) return value;
  if (isObjectIdLike(value)) return value;
  if (ArrayBuffer.isView(value) && value.byteLength === 12) {
    return new ObjectId(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  if (value && typeof value === "object") {
    if (ArrayBuffer.isView(value.buffer) && value.buffer.byteLength === 12) {
      const buf = value.buffer;
      return new ObjectId(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
    }
    if (typeof value.$oid === "string") return new ObjectId(value.$oid);
    if (isPlainObject(value)) {
      try {
        return EJSON.deserialize(value, { relaxed: true });
      } catch {
        return value;
      }
    }
  }
  return value;
}

/** Turn an edited cell value back into the BSON value to store. */
function coerceEditedValue(value: any, dataType?: string): any {
  if (value === null || value === undefined) return value;
  if (ArrayBuffer.isView(value) || isObjectIdLike(value)) return normalizeKeyValue(value);
  if (typeof value === "object") {
    try {
      return EJSON.deserialize(value, { relaxed: true });
    } catch {
      return value;
    }
  }
  if (typeof value !== "string") return value;

  const type = (dataType || "").toLowerCase();
  const trimmed = value.trim();
  switch (type) {
    case "int":
    case "long":
    case "double":
    case "number": {
      const n = Number(trimmed);
      return trimmed !== "" && Number.isFinite(n) ? n : value;
    }
    case "decimal":
      try {
        return Decimal128.fromString(trimmed);
      } catch {
        return value;
      }
    case "bool":
      if (trimmed.toLowerCase() === "true") return true;
      if (trimmed.toLowerCase() === "false") return false;
      return value;
    case "date": {
      const d = new Date(trimmed);
      return Number.isNaN(d.getTime()) ? value : d;
    }
    case "objectid":
      return ObjectId.isValid(trimmed) && trimmed.length === 24 ? new ObjectId(trimmed) : value;
    case "object":
    case "array":
      if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        try {
          return EJSON.parse(trimmed, { relaxed: true });
        } catch {
          return value;
        }
      }
      return value;
    default:
      return value;
  }
}

/** Ordered union of the keys of some documents. */
function documentKeys(docs: Document[]): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  docs.forEach((doc) => {
    if (!doc || typeof doc !== "object") return;
    Object.keys(doc).forEach((key) => {
      if (!seen.has(key)) {
        seen.add(key);
        keys.push(key);
      }
    });
  });
  return keys;
}

/** Infer a field list (with BKS types) from a set of documents. */
function inferFields(docs: Document[], order?: string[]): BksField[] {
  const keys = order?.length ? order : documentKeys(docs);
  return keys.map((name) => {
    const counts: Record<string, number> = {};
    docs.forEach((doc) => {
      const value = doc?.[name];
      if (value === null || value === undefined) return;
      const type = mongoTypeOf(value);
      counts[type] = (counts[type] || 0) + 1;
    });
    const type = _.maxBy(Object.keys(counts), (t) => counts[t]);
    return { name, bksType: type ? mongoTypeToBksType(type) : "UNKNOWN" };
  });
}

function likeToRegex(pattern: string): string {
  let out = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "\\" && i + 1 < pattern.length) {
      out += _.escapeRegExp(pattern[++i]);
    } else if (ch === "%") {
      out += ".*";
    } else if (ch === "_") {
      out += ".";
    } else {
      out += _.escapeRegExp(ch);
    }
  }
  return `^${out}$`;
}

/** All the values a filter string might mean: the raw string, a number, an ObjectId. */
function candidateValues(field: string, value: any): any[] {
  if (typeof value !== "string") return [value];
  const values: any[] = [value];
  const trimmed = value.trim();
  if (trimmed !== "" && Number.isFinite(Number(trimmed))) values.push(Number(trimmed));
  if (trimmed === "true") values.push(true);
  if (trimmed === "false") values.push(false);
  if (/^[0-9a-fA-F]{24}$/.test(trimmed) && (field === "_id" || field.endsWith("Id") || field.endsWith("_id"))) {
    values.push(new ObjectId(trimmed));
  }
  return values;
}

function comparisonValue(value: any): any {
  if (typeof value !== "string") return value;
  const trimmed = value.trim();
  if (trimmed !== "" && Number.isFinite(Number(trimmed))) return Number(trimmed);
  return value;
}

function filterToMongo(filter: TableFilter): Filter<Document> {
  const { field, type } = filter;
  const value = filter.value;
  const list = (Array.isArray(value) ? value : [value]).flatMap((v) => candidateValues(field, v));
  switch (type) {
    case "=": {
      const values = candidateValues(field, value);
      return { [field]: values.length > 1 ? { $in: values } : values[0] };
    }
    case "!=":
      return { [field]: { $nin: candidateValues(field, value) } };
    case "like":
      return { [field]: { $regex: likeToRegex(String(value ?? "")) } };
    case "not like":
      return { [field]: { $not: new RegExp(likeToRegex(String(value ?? ""))) } };
    case "ilike":
      return { [field]: { $regex: likeToRegex(String(value ?? "")), $options: "i" } };
    case "not ilike":
      return { [field]: { $not: new RegExp(likeToRegex(String(value ?? "")), "i") } };
    case "<":
      return { [field]: { $lt: comparisonValue(value) } };
    case "<=":
      return { [field]: { $lte: comparisonValue(value) } };
    case ">":
      return { [field]: { $gt: comparisonValue(value) } };
    case ">=":
      return { [field]: { $gte: comparisonValue(value) } };
    case "in":
      return { [field]: { $in: list } };
    case "not in":
      return { [field]: { $nin: list } };
    case "is":
      return { [field]: null };
    case "is not":
      return { [field]: { $ne: null } };
    default:
      throw new Error(`Unsupported filter type: ${type}`);
  }
}

/**
 * Build a MongoDB filter from table filters. AND binds tighter than OR, the
 * same as SQL: `a OR b AND c` is `a OR (b AND c)`.
 */
export function buildMongoFilter(filters: string | TableFilter[] | undefined): Filter<Document> {
  if (!filters) return {};
  if (typeof filters === "string") {
    const trimmed = filters.trim();
    if (!trimmed) return {};
    return EJSON.parse(trimmed, { relaxed: true }) as Filter<Document>;
  }
  if (!filters.length) return {};

  const groups: Filter<Document>[][] = [[]];
  filters.forEach((filter, idx) => {
    if (idx > 0 && filter.op === "OR") groups.push([]);
    groups[groups.length - 1].push(filterToMongo(filter));
  });
  const anded = groups.map((g) => (g.length === 1 ? g[0] : { $and: g }));
  return anded.length === 1 ? anded[0] : { $or: anded };
}

function buildSort(orderBy?: OrderBy[]): Sort | undefined {
  if (!orderBy?.length) return undefined;
  const sort: Record<string, 1 | -1> = {};
  orderBy.forEach((o) => {
    if (o?.field) sort[o.field] = o.dir?.toUpperCase() === "DESC" ? -1 : 1;
  });
  return _.isEmpty(sort) ? undefined : sort;
}

function buildProjection(selects?: string[]): Document | undefined {
  const fields = (selects || []).filter((s) => s && s !== "*");
  if (!fields.length) return undefined;
  const projection: Document = {};
  fields.forEach((f) => (projection[f] = 1));
  if (!fields.includes("_id")) projection._id = 0;
  return projection;
}

function indexOrder(value: any): IndexColumn["order"] {
  if (value === 1 || value === "1") return "ASC";
  if (value === -1 || value === "-1") return "DESC";
  if (typeof value === "string") return value as IndexColumn["order"];
  return Number(value) < 0 ? "DESC" : "ASC";
}

function indexKeyValue(order: IndexColumn["order"]): 1 | -1 | string {
  if (!order || order === "ASC") return 1;
  if (order === "DESC") return -1;
  if (typeof order === "number") return order < 0 ? -1 : 1;
  return order;
}

function indexSpecKeys(spec: CreateIndexSpec): Document {
  const keys: Document = {};
  spec.columns.forEach((c) => (keys[c.name] = indexKeyValue(c.order)));
  return keys;
}

function shellString(value: string) {
  return JSON.stringify(value);
}

function shellCollection(name: string) {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) ? `db.${name}` : `db.getCollection(${shellString(name)})`;
}

/** Shell-like text output for a value, with ANSI colours. */
function inspect(value: any): string {
  if (typeof value === "string") return value;
  return util.inspect(value, { colors: true, depth: 6, breakLength: 80 });
}

function rowsToResult(command: string, rows: Record<string, any>[], output?: any, affectedRows = 0): NgQueryResult {
  const keys = documentKeys(rows);
  return {
    command,
    rows,
    fields: keys.map((k) => ({ id: k, name: k })),
    rowCount: rows.length,
    affectedRows,
    output,
  };
}

/** A cursor over MongoDB documents that returns rows in a fixed column order. */
export class MongoDBCursor extends BeeCursor {
  private cursor: MongoCursorLike | null = null;
  private buffered: Document[] = [];
  private _columns: TableColumn[] | null;
  private done = false;

  constructor(
    private readonly open: () => MongoCursorLike | Promise<MongoCursorLike>,
    chunkSize: number,
    columns?: TableColumn[] | null
  ) {
    super(chunkSize);
    this._columns = columns?.length ? columns : null;
  }

  get columns(): TableColumn[] | null {
    return this._columns;
  }

  private async fetch(): Promise<Document[]> {
    if (!this.cursor || this.done) return [];
    const docs: Document[] = [];
    while (docs.length < this.chunkSize) {
      if (!(await this.cursor.hasNext())) {
        this.done = true;
        break;
      }
      const next = await this.cursor.next();
      if (next !== null && next !== undefined) docs.push(next);
      const remaining = this.chunkSize - docs.length;
      if (remaining > 0 && this.cursor.readBufferedDocuments) {
        docs.push(...this.cursor.readBufferedDocuments(remaining));
      }
    }
    return docs;
  }

  async start(): Promise<void> {
    this.cursor = await this.open();
    if (!this._columns) {
      // Work out the columns from the first chunk of documents
      this.buffered = await this.fetch();
      this._columns = documentKeys(this.buffered).map((columnName) => ({
        columnName,
        dataType: mongoTypeOf(this.buffered.find((d) => d[columnName] != null)?.[columnName]),
      }));
    }
  }

  async read(): Promise<any[][]> {
    let docs: Document[];
    if (this.buffered.length) {
      docs = this.buffered;
      this.buffered = [];
    } else {
      docs = await this.fetch();
    }
    const names = (this._columns || []).map((c) => c.columnName);
    return docs.map((doc) => names.map((name) => toPlainValue(doc?.[name])));
  }

  async cancel(): Promise<void> {
    this.done = true;
    const cursor = this.cursor;
    this.cursor = null;
    if (cursor) await cursor.close();
  }
}

/**
 * MongoDB is schemaless, so most of the SQL-shaped change builder doesn't apply.
 * Index and collection changes are made directly through the driver.
 */
class MongoDBChangeBuilder extends ChangeBuilderBase {
  dialect: Dialect = "mongodb";

  wrapIdentifier(value: string): string {
    return value;
  }

  wrapLiteral(value: string): string {
    return shellString(value);
  }

  escapeString(value: string): string {
    return value;
  }

  alterTable(): string {
    return "";
  }

  createIndexes(indexes: CreateIndexSpec[]): string {
    return (indexes || [])
      .map((spec) => {
        const options: Document = {};
        if (spec.name) options.name = spec.name;
        if (spec.unique) options.unique = true;
        return `${shellCollection(this.table)}.createIndex(${JSON.stringify(indexSpecKeys(spec))}${_.isEmpty(options) ? "" : `, ${JSON.stringify(options)}`})`;
      })
      .join(";\n");
  }

  dropIndexes(drops: DropIndexSpec[]): string {
    return (drops || [])
      .map((d) => `${shellCollection(this.table)}.dropIndex(${shellString(d.name)})`)
      .join(";\n");
  }

  createRelations(): string {
    return "";
  }

  dropRelations(): string {
    return "";
  }

  addColumn(_item: SchemaItem): string {
    return "";
  }

  dropColumn(_column: string): string {
    return "";
  }
}

interface ShellRuntime {
  evaluate(code: string): Promise<{ type?: string | null; printable: any }>;
  getCompletions(code: string): Promise<{ completion: string }[]>;
  getShellPrompt(): Promise<string>;
  setEvaluationListener(listener: any): any;
}

interface ShellProvider {
  close(force: boolean): Promise<void>;
}

export class MongoDBClient extends BasicDatabaseClient<MongoQueryResult> {
  conn: MongoClient | null = null;
  queryLeaf: QueryLeaf | null = null;
  transcoders = [MongoDBObjectIdTranscoder];

  private connectionUrl: string | null = null;
  private shellRuntime: ShellRuntime | null = null;
  private shellProvider: ShellProvider | null = null;
  private shellPrints: any[] = [];

  constructor(server: IDbConnectionServer, database: IDbConnectionDatabase) {
    super(null, mongoContext, server, database);
    this.dialect = "psql";
    this.readOnlyMode = !!server?.config?.readOnlyMode;
  }

  private get mongoDb() {
    if (!this.conn) throw new Error("Not connected to MongoDB");
    return this.conn.db(this.db || undefined);
  }

  private get dbName(): string {
    if (this.db) return this.db;
    try {
      return this.conn?.db().databaseName || "test";
    } catch {
      return "test";
    }
  }

  private collection(name: string) {
    return this.mongoDb.collection(name);
  }

  // Connection ***************************************************************

  /** Work out the connection string, rewriting it to go through the SSH tunnel if there is one. */
  private buildConnectionUrl(): string {
    const config = this.server.config;
    let url = config.url;
    if (!url) {
      const host = config.host || "localhost";
      const port = config.port || 27017;
      const auth = config.user
        ? `${encodeURIComponent(config.user)}${config.password ? `:${encodeURIComponent(config.password)}` : ""}@`
        : "";
      url = `mongodb://${auth}${host}:${port}/${this.db || ""}`;
    }

    if (this.server.sshTunnel && config.localPort) {
      const parsed = parseMongoUrl(url);
      if (parsed) {
        let rest = parsed.rest;
        if (urlUsesGssapi(url) && parsed.hosts[0]) {
          // Kerberos needs the real host name for the service principal
          const host = parsed.hosts[0].split(":")[0];
          const existing = getUrlParam(rest, "authMechanismProperties");
          if (!existing || !/SERVICE_HOST/i.test(existing)) {
            const props = [existing, `SERVICE_HOST:${host}`].filter(Boolean).join(",");
            rest = setUrlParam(rest, "authMechanismProperties", encodeURIComponent(props));
          }
        }
        rest = setUrlParam(rest, "directConnection", "true");
        const localHost = config.localHost || "127.0.0.1";
        const userInfo = parsed.userInfo ? `${parsed.userInfo}@` : "";
        url = `mongodb://${userInfo}${localHost}:${config.localPort}${rest}`;
        if (parsed.scheme.toLowerCase() === "mongodb+srv" && !/[?&](tls|ssl)=/i.test(rest)) {
          // SRV records imply TLS; keep that when connecting through the tunnel
          url = `mongodb://${userInfo}${localHost}:${config.localPort}${setUrlParam(rest, "tls", "true")}`;
        }
      }
    }
    return url;
  }

  /** The tunnel needs a host and port, which MongoDB connections only give in the URL. */
  private prepareTunnelTarget() {
    const config = this.server.config;
    if (!config.ssh || config.host || !config.url) return;
    const parsed = parseMongoUrl(config.url);
    const first = parsed?.hosts[0];
    if (!first) return;
    const [host, port] = first.split(":");
    config.host = host;
    config.port = Number(port) || 27017;
  }

  private ensureKerberos(url: string) {
    if (!urlUsesGssapi(url)) return;
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      require("kerberos");
    } catch (e) {
      throw new Error(`GSSAPI authentication needs the kerberos module, which failed to load: ${e?.message ?? e}`);
    }
  }

  async connect(signal?: AbortSignal): Promise<void> {
    this.prepareTunnelTarget();
    await super.connect(signal);

    const url = this.buildConnectionUrl();
    this.ensureKerberos(url);
    this.connectionUrl = url;

    const options: MongoClientOptions = {
      appName: "Jazzy Studio",
    };
    const config = this.server.config;
    if (config.ssl) {
      options.tls = true;
      if (config.sslCaFile) options.tlsCAFile = config.sslCaFile;
      if (config.sslCertFile) options.tlsCertificateKeyFile = config.sslCertFile;
      if (config.sslRejectUnauthorized === false) options.tlsAllowInvalidCertificates = true;
    }

    this.conn = new MongoClient(url, options);
    try {
      await this.conn.connect();
      // make sure the credentials are actually good
      await this.conn.db(this.db || undefined).command({ ping: 1 });
    } catch (e) {
      await this.conn.close(true).catch(() => undefined);
      this.conn = null;
      throw e;
    }
    this.queryLeaf = new QueryLeaf(this.conn, this.dbName);
  }

  async disconnect(): Promise<void> {
    if (this.shellProvider) {
      await this.shellProvider.close(true).catch((e) => log.warn("Error closing shell connection", e));
    }
    this.shellProvider = null;
    this.shellRuntime = null;
    if (this.conn) {
      await this.conn.close(true).catch((e) => log.warn("Error closing connection", e));
    }
    this.conn = null;
    this.queryLeaf = null;
    await super.disconnect();
  }

  // Metadata *****************************************************************

  async supportedFeatures() {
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
      filterTypes: ["standard", "ilike"] as ("standard" | "ilike")[],
    };
  }

  async versionString(): Promise<string> {
    const info = await this.mongoDb.command({ buildInfo: 1 });
    return info?.version ?? "";
  }

  async defaultSchema(): Promise<string | null> {
    return null;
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

  async listDatabases(filter?: DatabaseFilterOptions): Promise<string[]> {
    let names: string[];
    try {
      const result = await this.conn.db("admin").admin().listDatabases({ nameOnly: true, authorizedDatabases: true });
      names = result.databases.map((d) => d.name);
    } catch (e) {
      log.warn("Could not list databases, using the connected database only", e);
      names = [this.dbName];
    }
    if (filter?.only?.length) names = names.filter((n) => filter.only.includes(n));
    if (filter?.ignore?.length) names = names.filter((n) => !filter.ignore.includes(n));
    return names.sort((a, b) => a.localeCompare(b));
  }

  async listSchemas(): Promise<string[]> {
    return [];
  }

  private async listCollectionInfos(type?: "collection" | "view") {
    const infos = await this.mongoDb.listCollections({}, { nameOnly: false }).toArray();
    return infos
      .filter((info: any) => {
        if (info.name?.startsWith("system.")) return false;
        const infoType = info.type ?? "collection";
        if (!type) return true;
        // timeseries collections behave like collections here
        return type === "view" ? infoType === "view" : infoType !== "view";
      })
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  }

  async listTables(): Promise<TableOrView[]> {
    const infos = await this.listCollectionInfos("collection");
    return infos.map((info) => ({ name: info.name, schema: null, entityType: "table" }));
  }

  async listViews(): Promise<TableOrView[]> {
    const infos = await this.listCollectionInfos("view");
    return infos.map((info) => ({ name: info.name, schema: null, entityType: "view" }));
  }

  async listMaterializedViews(): Promise<TableOrView[]> {
    return [];
  }

  async listRoutines(): Promise<Routine[]> {
    return [];
  }

  async listMaterializedViewColumns(): Promise<TableColumn[]> {
    return [];
  }

  async listTableTriggers(): Promise<TableTrigger[]> {
    return [];
  }

  async getTableReferences(): Promise<string[]> {
    return [];
  }

  async getOutgoingKeys(): Promise<TableKey[]> {
    return [];
  }

  async getIncomingKeys(): Promise<TableKey[]> {
    return [];
  }

  async listTableColumns(table?: string): Promise<ExtendedTableColumn[]> {
    if (!table) {
      const tables = [...(await this.listTables()), ...(await this.listViews())];
      const all = await Promise.all(tables.map((t) => this.listTableColumns(t.name)));
      return all.flat();
    }

    const sample = await this.collection(table).find({}).limit(COLUMN_SAMPLE_SIZE).toArray();
    const keys = documentKeys(sample);
    if (!keys.includes("_id")) keys.unshift("_id");
    const ordered = ["_id", ...keys.filter((k) => k !== "_id")];
    const fields = inferFields(sample, ordered);

    return fields.map((field, idx) => {
      const values = sample.map((d) => d[field.name]).filter((v) => v !== null && v !== undefined);
      const typeCounts = _.countBy(values.map((v) => mongoTypeOf(v)));
      const dataType = _.maxBy(Object.keys(typeCounts), (t) => typeCounts[t]) ?? "string";
      return {
        ordinalPosition: idx,
        schemaName: null,
        tableName: table,
        columnName: field.name,
        dataType,
        nullable: field.name !== "_id",
        primaryKey: field.name === "_id",
        hasDefault: field.name === "_id",
        generated: false,
        bksField: { name: field.name, bksType: mongoTypeToBksType(dataType) },
      };
    });
  }

  async listTableIndexes(table: string): Promise<TableIndex[]> {
    const indexes = await this.collection(table).indexes();
    return indexes.map((index: any) => ({
      id: index.name,
      table,
      schema: null,
      name: index.name,
      columns: Object.entries(index.key || {}).map(([name, order]) => ({ name, order: indexOrder(order) })),
      unique: !!index.unique || index.name === "_id_",
      primary: index.name === "_id_",
    }));
  }

  async getPrimaryKey(): Promise<string | null> {
    return "_id";
  }

  async getPrimaryKeys(): Promise<PrimaryKeyColumn[]> {
    return [{ columnName: "_id", position: 0 }];
  }

  async getTableProperties(table: string): Promise<TableProperties | null> {
    const indexes = await this.listTableIndexes(table);
    let size: number | undefined;
    let indexSize: number | undefined;
    try {
      const [stats] = await this.collection(table)
        .aggregate([{ $collStats: { storageStats: {} } }])
        .toArray();
      size = stats?.storageStats?.size;
      indexSize = stats?.storageStats?.totalIndexSize;
    } catch (e) {
      log.debug("Could not read collection stats", e);
    }
    return { size, indexSize, indexes, relations: [], triggers: [] };
  }

  async getTableLength(table?: string): Promise<number> {
    if (!table) return 0;
    return await this.collection(table).estimatedDocumentCount();
  }

  async getCompletions(cmd: string): Promise<string[]> {
    const runtime = await this.getShellRuntime();
    const completions = await runtime.getCompletions(cmd);
    return completions.map((c) => c.completion);
  }

  async getShellPrompt(): Promise<string> {
    try {
      const runtime = await this.getShellRuntime();
      return await runtime.getShellPrompt();
    } catch (e) {
      log.warn("Could not get shell prompt", e);
      return `${this.dbName}> `;
    }
  }

  // Shell ********************************************************************

  private async getShellRuntime(): Promise<ShellRuntime> {
    if (this.shellRuntime) return this.shellRuntime;
    if (!this.conn) throw new Error("Not connected to MongoDB");

    const [{ ElectronRuntime }, { NodeDriverServiceProvider }] = await Promise.all([
      import("@mongosh/browser-runtime-electron"),
      import("@mongosh/service-provider-node-driver"),
    ]);
    const bus = new EventEmitter();
    let url = this.connectionUrl;
    if (this.db) {
      const parsed = parseMongoUrl(url);
      if (parsed) {
        const [pathPart, query] = parsed.rest.split("?");
        if (!pathPart || pathPart === "/") {
          // the shell starts in the database the connection is on
          url = `${parsed.scheme}://${parsed.userInfo ? `${parsed.userInfo}@` : ""}${parsed.hosts.join(",")}/${encodeURIComponent(this.db)}${query ? `?${query}` : ""}`;
        }
      }
    }
    const provider = await NodeDriverServiceProvider.connect(
      url,
      {
        productName: "Jazzy Studio",
        productDocsLink: "https://www.mongodb.com/docs/mongodb-shell/",
      },
      {},
      bus as any
    );
    const runtime = new ElectronRuntime(provider as any, bus as any) as unknown as ShellRuntime;
    runtime.setEvaluationListener({
      onPrint: (values: { printable: any }[]) => {
        values.forEach((v) => this.shellPrints.push(v.printable));
      },
    });
    if (this.db) {
      try {
        await runtime.evaluate(`use ${this.db}`);
      } catch (e) {
        log.debug("Could not switch shell database", e);
      }
    }
    this.shellProvider = provider as unknown as ShellProvider;
    this.shellRuntime = runtime;
    return runtime;
  }

  private shellResultToQueryResult(command: string, type: string | null | undefined, printable: any): NgQueryResult {
    const prints = this.shellPrints.splice(0).map((p) => inspect(p));
    const withPrints = (text: string) => [...prints, text].filter((t) => t !== "").join("\n");

    if (printable === undefined || printable === null) {
      return rowsToResult(command, [], withPrints(printable === null ? "null" : ""));
    }

    const cursorTypes = ["Cursor", "AggregationCursor", "RunCommandCursor", "ChangeStreamCursor"];
    if ((type && cursorTypes.includes(type)) || Array.isArray(printable?.documents) || type === "CursorIterationResult") {
      const docs: any[] = Array.isArray(printable) ? printable : printable.documents ?? [];
      const rows = docs.map((d) => (isPlainObject(d) ? _.mapValues(d, (v) => toPlainValue(v)) : { value: toPlainValue(d) }));
      const more = printable?.cursorHasMore ? '\nType "it" for more' : "";
      return rowsToResult(command, rows, withPrints(`${inspect(docs)}${more}`));
    }

    if (Array.isArray(printable)) {
      const rows = printable.map((d) => (isPlainObject(d) ? _.mapValues(d, (v) => toPlainValue(v)) : { value: toPlainValue(d) }));
      return rowsToResult(command, rows, withPrints(inspect(printable)));
    }

    if (typeof printable === "number" || typeof printable === "bigint" || bsonTypeName(printable) === "Long") {
      const key = /count/i.test(command) ? "count" : "result";
      return rowsToResult(command, [{ [key]: toPlainValue(printable) }], withPrints(inspect(printable)));
    }

    if (typeof printable === "boolean") {
      return rowsToResult(command, [{ result: printable }], withPrints(String(printable)));
    }

    if (typeof printable === "string") {
      return rowsToResult(command, [], withPrints(printable));
    }

    if (type === "Help" || type === "ShowBannerResult") {
      return rowsToResult(command, [], withPrints(inspect(printable)));
    }

    if (isPlainObject(printable) || bsonTypeName(printable)) {
      const plain = toPlainValue(printable);
      const row = isPlainObject(plain) ? plain : { value: plain };
      const affected = Number(printable.modifiedCount ?? printable.deletedCount ?? printable.insertedCount ?? 0) || 0;
      return rowsToResult(command, [row], withPrints(inspect(printable)), affected);
    }

    return rowsToResult(command, [], withPrints(inspect(printable)));
  }

  async executeCommand(commandText: string, options: PluginExecuteOptions = {}): Promise<NgQueryResult[]> {
    if ((this.readOnlyMode || options?.forceReadOnly) && !this.isReadOnlyShellCommand(commandText)) {
      throw new Error(errorMessages.readOnly);
    }
    const runtime = await this.getShellRuntime();
    this.shellPrints = [];
    const result = await runtime.evaluate(commandText);
    return [this.shellResultToQueryResult(commandText, result.type, result.printable)];
  }

  /** Best-effort check that a shell command only reads data. */
  private isReadOnlyShellCommand(text: string): boolean {
    const writes = /\.(insert|insertOne|insertMany|update|updateOne|updateMany|replaceOne|delete|deleteOne|deleteMany|remove|drop|dropDatabase|dropIndex|dropIndexes|createIndex|createIndexes|createCollection|createView|renameCollection|bulkWrite|findOneAndUpdate|findOneAndReplace|findOneAndDelete|findAndModify|save|createUser|dropUser|updateUser|grantRolesToUser|revokeRolesFromUser|runCommand|adminCommand|eval|mapReduce)\s*\(/;
    return !writes.test(text) && !/\$out|\$merge/.test(text);
  }

  // Queries (SQL via QueryLeaf) **********************************************

  private statementsFor(queryText: string, options: any = {}) {
    const statements = this.readOnlyCheck(queryText, options);
    if (!statements?.length) return [{ text: queryText, executionType: "UNKNOWN", type: "UNKNOWN" }];
    return statements;
  }

  private queryLeafResult(command: string, result: any): NgQueryResult {
    if (Array.isArray(result)) {
      // Top level ObjectIds go over as their 12 bytes, like table data, so edits can find them again
      const rows = result.map((doc) =>
        _.mapValues(this.prepareRow(doc), (v) => (isObjectIdLike(v) ? new Uint8Array(v.id) : v))
      );
      return rowsToResult(command, rows);
    }
    if (result && typeof result === "object") {
      const affected = Number(result.insertedCount ?? result.modifiedCount ?? result.deletedCount ?? 0) || 0;
      const row = _.mapValues(_.omit(result, ["insertedIds"]), (v) => toPlainValue(v));
      if (result.insertedIds) {
        row.insertedIds = Object.values(result.insertedIds).map((v) => toPlainValue(v));
      }
      return rowsToResult(command, [row], undefined, affected);
    }
    if (result === null || result === undefined) {
      return rowsToResult(command, []);
    }
    return rowsToResult(command, [{ result: toPlainValue(result) }]);
  }

  async executeQuery(queryText: string, options: PluginExecuteOptions & Record<string, any> = {}): Promise<NgQueryResult[]> {
    const statements = this.statementsFor(queryText, options);
    if (!this.queryLeaf) throw new Error("Not connected to MongoDB");
    const results: NgQueryResult[] = [];
    for (const statement of statements) {
      const result = await this.queryLeaf.execute(statement.text);
      results.push(this.queryLeafResult(statement.text, result));
    }
    return results;
  }

  async query(queryText: string, _tabId?: number, options: any = {}): Promise<CancelableQuery> {
    let cancelled = false;
    let activeCursor: FindCursor<Document> | AggregationCursor<Document> | null = null;
    let rejectCancel: (e: Error) => void = () => undefined;
    const cancelPromise = new Promise<never>((_resolve, reject) => {
      rejectCancel = reject;
    });
    cancelPromise.catch(() => undefined);

    const run = async (): Promise<NgQueryResult[]> => {
      const statements = this.statementsFor(queryText, options);
      if (!this.queryLeaf) throw new Error("Not connected to MongoDB");
      const results: NgQueryResult[] = [];
      for (const statement of statements) {
        if (cancelled) break;
        if (statement.executionType === "LISTING") {
          const cursor = await this.queryLeaf.executeCursor(statement.text);
          if (cursor) {
            activeCursor = cursor;
            try {
              const docs = await cursor.toArray();
              results.push(this.queryLeafResult(statement.text, docs));
            } finally {
              activeCursor = null;
              await cursor.close().catch(() => undefined);
            }
            continue;
          }
        }
        const result = await this.queryLeaf.execute(statement.text);
        results.push(this.queryLeafResult(statement.text, result));
      }
      return results;
    };

    return {
      execute: async () => {
        return await Promise.race([run(), cancelPromise]);
      },
      cancel: async () => {
        cancelled = true;
        if (activeCursor) await activeCursor.close().catch(() => undefined);
        rejectCancel(new Error("Query cancelled"));
      },
    };
  }

  protected async rawExecuteQuery(q: string, options: any): Promise<MongoQueryResult | MongoQueryResult[]> {
    const statements: { text: string }[] = options?.statements?.length ? options.statements : [{ text: q }];
    const results: MongoQueryResult[] = [];
    for (const statement of statements) {
      const result = await this.queryLeaf.execute(statement.text);
      const rows = Array.isArray(result) ? result : result ? [result] : [];
      results.push({
        columns: documentKeys(rows).map((name) => ({ name })),
        rows,
        arrayMode: false,
      });
    }
    return options?.multiple ? results : results[0];
  }

  protected async checkIsConnected(): Promise<boolean> {
    try {
      await this.mongoDb.command({ ping: 1 });
      return true;
    } catch {
      return false;
    }
  }

  protected parseTableColumn(column: { name: string; value?: any }): BksField {
    return { name: column.name, bksType: mongoTypeToBksType(mongoTypeOf(column.value)) };
  }

  async getResultEditData(queryText: string, fields: FieldDescriptor[]) {
    try {
      return await super.getResultEditData(queryText, fields);
    } catch (e) {
      log.debug("Could not work out which query results are editable", e);
      return fields.map((f) => ({ id: f.id, editable: false }));
    }
  }

  // Table data ***************************************************************

  /** Convert a document for display, keeping top level ObjectIds for the transcoder. */
  private prepareRow(doc: Document): Record<string, any> {
    if (!doc || typeof doc !== "object") return { value: toCellValue(doc) };
    return _.mapValues(doc, (v) => toCellValue(v));
  }

  private async serializeRows(docs: Document[], order?: string[]): Promise<{ rows: Record<string, any>[]; fields: BksField[] }> {
    const fields = inferFields(docs, order);
    const prepared = docs.map((d) => this.prepareRow(d));
    const rows = await this.serializeQueryResult(
      { columns: fields.map((f) => ({ name: f.name })), rows: prepared, arrayMode: false },
      fields
    );
    return { rows: rows as Record<string, any>[], fields };
  }

  protected buildSelectTopCursor(
    table: string,
    orderBy: OrderBy[],
    filters: string | TableFilter[],
    options: { offset?: number; limit?: number; selects?: string[]; batchSize?: number } = {}
  ): FindCursor<Document> {
    const filter = buildMongoFilter(filters);
    let cursor = this.collection(table).find(filter, {
      projection: buildProjection(options.selects),
      batchSize: options.batchSize,
    });
    const sort = buildSort(orderBy);
    if (sort) cursor = cursor.sort(sort);
    if (options.offset) cursor = cursor.skip(options.offset);
    if (options.limit) cursor = cursor.limit(options.limit);
    return cursor;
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
    const cursor = this.buildSelectTopCursor(table, orderBy, filters, { offset, limit, selects });
    let docs: Document[];
    try {
      docs = await cursor.toArray();
    } finally {
      await cursor.close().catch(() => undefined);
    }

    const projection = (selects || []).filter((s) => s && s !== "*");
    if (projection.length) {
      // keep the requested column order
      docs = docs.map((doc) => {
        const ordered: Document = {};
        projection.forEach((key) => {
          if (key in doc) ordered[key] = doc[key];
        });
        return ordered;
      });
    }

    const { rows, fields } = await this.serializeRows(docs, projection.length ? projection : undefined);
    return { result: rows, fields };
  }

  private literal(value: any): string {
    if (value === null || value === undefined) return "NULL";
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    const str = String(value);
    if (str.trim() !== "" && Number.isFinite(Number(str))) return str.trim();
    return `'${str.replace(/'/g, "''")}'`;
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
    const columns = (selects || []).filter((s) => s && s !== "*");
    const select = columns.length ? columns.map((c) => this.wrapIdentifier(c)).join(", ") : "*";
    let sql = `SELECT ${select} FROM ${this.wrapIdentifier(table)}`;

    if (Array.isArray(filters) && filters.length) {
      const where = filters
        .map((f, idx) => {
          const field = this.wrapIdentifier(f.field);
          let condition: string;
          switch (f.type) {
            case "is":
              condition = `${field} IS NULL`;
              break;
            case "is not":
              condition = `${field} IS NOT NULL`;
              break;
            case "in":
            case "not in": {
              const values = Array.isArray(f.value) ? f.value : [f.value];
              condition = `${field} ${f.type.toUpperCase()} (${values.map((v) => this.literal(v)).join(", ")})`;
              break;
            }
            default:
              condition = `${field} ${f.type.toUpperCase()} ${this.literal(f.value)}`;
          }
          return idx === 0 ? condition : `${f.op === "OR" ? "OR" : "AND"} ${condition}`;
        })
        .join(" ");
      sql += ` WHERE ${where}`;
    }

    const sort = (orderBy || []).filter((o) => o?.field);
    if (sort.length) {
      sql += ` ORDER BY ${sort.map((o) => `${this.wrapIdentifier(o.field)} ${o.dir?.toUpperCase() === "DESC" ? "DESC" : "ASC"}`).join(", ")}`;
    }
    sql += ` LIMIT ${Number(limit) || 100}`;
    if (offset) sql += ` OFFSET ${Number(offset)}`;
    return sql;
  }

  async getQuerySelectTop(table: string, limit: number): Promise<string> {
    return `SELECT * FROM ${this.wrapIdentifier(table)} LIMIT ${Number(limit) || 100}`;
  }

  private async countDocuments(table: string, filters: string | TableFilter[]): Promise<number | undefined> {
    try {
      return await this.collection(table).countDocuments(buildMongoFilter(filters));
    } catch (e) {
      log.debug("Could not count documents", e);
      return undefined;
    }
  }

  async selectTopStream(
    table: string,
    orderBy: OrderBy[],
    filters: string | TableFilter[],
    chunkSize: number
  ): Promise<StreamResults> {
    const tableColumns = await this.listTableColumns(table);
    const columns: TableColumn[] = tableColumns.map((c) => ({
      columnName: c.columnName,
      dataType: c.dataType,
      tableName: c.tableName,
    }));
    const totalRows = await this.countDocuments(table, filters);
    const cursor = new MongoDBCursor(
      () => this.buildSelectTopCursor(table, orderBy, filters, { batchSize: chunkSize }),
      chunkSize,
      columns
    );
    return { columns: cursor.columns ?? columns, totalRows, cursor };
  }

  async queryStream(query: string, chunkSize: number): Promise<StreamResults> {
    const cursor = new MongoDBCursor(
      async () => {
        const result = await this.queryLeaf.executeCursor(query, { batchSize: chunkSize });
        if (!result) throw new Error("Only SELECT queries can be streamed");
        return result;
      },
      chunkSize
    );
    return { cursor, columns: undefined, totalRows: undefined };
  }

  // Changes ******************************************************************

  private idFilter(primaryKeys: { column: string; value: any }[]): Filter<Document> {
    const filter: Document = {};
    primaryKeys.forEach((pk) => (filter[pk.column] = normalizeKeyValue(pk.value)));
    return filter;
  }

  async executeApplyChanges(changes: TableChanges): Promise<TableUpdateResult[]> {
    const results: Record<string, any>[] = [];

    for (const insert of changes.inserts || []) {
      const docs = insert.data.map((row) => {
        const doc: Document = {};
        Object.entries(row).forEach(([key, value]) => {
          if (value === undefined) return;
          if (key === "_id" && (value === null || value === "")) return; // let the server generate one
          doc[key] = key === "_id" ? normalizeKeyValue(value) : coerceEditedValue(value);
        });
        return doc;
      });
      if (!docs.length) continue;
      try {
        await this.collection(insert.table).insertMany(docs, { ordered: true });
      } catch (e) {
        throw new Error(`Failed to insert into ${insert.table}: ${e?.message ?? e}`);
      }
    }

    for (const update of changes.updates || []) {
      const filter = this.idFilter(update.primaryKeys);
      const dataType = update.columnObject?.dataType || update.columnType;
      const value = update.column === "_id" ? normalizeKeyValue(update.value) : coerceEditedValue(update.value, dataType);
      try {
        const coll = this.collection(update.table);
        if (update.column === "_id") {
          // _id is immutable, so replace the document under its new id
          const existing = await coll.findOne(filter);
          if (!existing) throw new Error("Document not found");
          await coll.insertOne({ ...existing, _id: value });
          await coll.deleteOne(filter);
          const updated = await coll.findOne({ _id: value });
          if (updated) results.push(updated);
        } else {
          const res = await coll.updateOne(filter, { $set: { [update.column]: value } });
          if (res.matchedCount === 0) throw new Error("Document not found");
          const updated = await coll.findOne(filter);
          if (updated) results.push(updated);
        }
      } catch (e) {
        throw new Error(`Failed to update ${update.table}: ${e?.message ?? e}`);
      }
    }

    for (const del of changes.deletes || []) {
      try {
        await this.collection(del.table).deleteOne(this.idFilter(del.primaryKeys));
      } catch (e) {
        throw new Error(`Failed to delete from ${del.table}: ${e?.message ?? e}`);
      }
    }

    if (!results.length) return [];
    const { rows } = await this.serializeRows(results);
    return rows;
  }

  async applyChangesSql(changes: TableChanges): Promise<string> {
    const lines: string[] = [];
    const stringify = (v: any) => EJSON.stringify(v, { relaxed: true });
    (changes.inserts || []).forEach((ins) => {
      lines.push(`${shellCollection(ins.table)}.insertMany(${stringify(ins.data)})`);
    });
    (changes.updates || []).forEach((upd) => {
      lines.push(`${shellCollection(upd.table)}.updateOne(${stringify(this.idFilter(upd.primaryKeys))}, ${stringify({ $set: { [upd.column]: upd.value } })})`);
    });
    (changes.deletes || []).forEach((del) => {
      lines.push(`${shellCollection(del.table)}.deleteOne(${stringify(this.idFilter(del.primaryKeys))})`);
    });
    return lines.join(";\n");
  }

  async getInsertQuery(tableInsert: TableInsert): Promise<string> {
    return `${shellCollection(tableInsert.table)}.insertMany(${EJSON.stringify(tableInsert.data, { relaxed: true })})`;
  }

  async getImportSQL(importedData: any[], tableName: string): Promise<string> {
    return `${shellCollection(tableName)}.insertMany(${EJSON.stringify(importedData, { relaxed: true })})`;
  }

  getBuilder(table: string, schema?: string): ChangeBuilderBase {
    return new MongoDBChangeBuilder(table, schema);
  }

  async alterTableSql(): Promise<string> {
    return "";
  }

  async alterTable(): Promise<void> {
    // schemaless, nothing to alter
  }

  async alterIndexSql(changes: IndexAlterations): Promise<string | null> {
    const builder = this.getBuilder(changes.table, changes.schema);
    return [builder.dropIndexes(changes.drops), builder.createIndexes(changes.additions)]
      .filter((s) => !!s)
      .join(";\n");
  }

  async alterIndex(changes: IndexAlterations): Promise<void> {
    const coll = this.collection(changes.table);
    for (const drop of changes.drops || []) {
      await coll.dropIndex(drop.name);
    }
    for (const spec of changes.additions || []) {
      const options: Document = {};
      if (spec.name) options.name = spec.name;
      if (spec.unique) options.unique = true;
      await coll.createIndex(indexSpecKeys(spec), options);
    }
  }

  async alterRelationSql(): Promise<string | null> {
    return null;
  }

  async alterRelation(): Promise<void> {
    // MongoDB has no foreign keys
  }

  async createTable(table: { table: string }): Promise<void> {
    await this.mongoDb.createCollection(table.table);
  }

  async getCollectionValidation(collection: string): Promise<any> {
    const [info] = (await this.mongoDb.listCollections({ name: collection }).toArray()) as any[];
    const options = info?.options ?? {};
    return {
      validator: _.isEmpty(options.validator) ? null : options.validator,
      validationLevel: options.validationLevel ?? "moderate",
      validationAction: options.validationAction ?? "error",
    };
  }

  async setCollectionValidation(params: {
    collection: string;
    validationLevel?: string;
    validationAction?: string;
    schema?: any;
    validator?: any;
  }): Promise<void> {
    let validator: Document = {};
    if (params.validator && !_.isEmpty(params.validator)) {
      validator = params.validator;
    } else if (params.schema && !_.isEmpty(params.schema)) {
      const schema = typeof params.schema === "string" ? JSON.parse(params.schema) : params.schema;
      validator = schema.$jsonSchema ? schema : { $jsonSchema: schema };
    }
    const command: Document = { collMod: params.collection, validator };
    if (params.validationLevel) command.validationLevel = params.validationLevel;
    if (params.validationAction) command.validationAction = params.validationAction;
    await this.mongoDb.command(command);
  }

  async setTableDescription(): Promise<string> {
    throw new Error("MongoDB collections do not have descriptions");
  }

  async setElementNameSql(elementName: string, newElementName: string, typeOfElement: DatabaseElement): Promise<string> {
    if (typeOfElement !== DatabaseElement.TABLE && typeOfElement !== DatabaseElement.VIEW) return "";
    return `${shellCollection(elementName)}.renameCollection(${shellString(newElementName)})`;
  }

  async setElementName(elementName: string, newElementName: string, typeOfElement: DatabaseElement): Promise<void> {
    if (typeOfElement !== DatabaseElement.TABLE && typeOfElement !== DatabaseElement.VIEW) {
      throw new Error(`Cannot rename ${typeOfElement} ${elementName}`);
    }
    await this.collection(elementName).rename(newElementName);
  }

  async dropElement(elementName: string, typeOfElement: DatabaseElement): Promise<void> {
    switch (typeOfElement) {
      case DatabaseElement.TABLE:
      case DatabaseElement.VIEW:
        await this.collection(elementName).drop();
        break;
      case DatabaseElement.DATABASE:
        await this.conn.db(elementName).dropDatabase();
        break;
      default:
        throw new Error(`Cannot drop ${typeOfElement} ${elementName}`);
    }
  }

  async truncateElementSql(elementName: string, typeOfElement: DatabaseElement): Promise<string> {
    if (typeOfElement !== DatabaseElement.TABLE) return "";
    return `${shellCollection(elementName)}.deleteMany({})`;
  }

  async truncateElement(elementName: string, typeOfElement: DatabaseElement): Promise<void> {
    if (typeOfElement !== DatabaseElement.TABLE) {
      throw new Error(`Cannot truncate ${typeOfElement} ${elementName}`);
    }
    await this.collection(elementName).deleteMany({});
  }

  async truncateAllTables(): Promise<void> {
    const tables = await this.listTables();
    for (const table of tables) {
      await this.collection(table.name).deleteMany({});
    }
  }

  async duplicateTable(tableName: string, duplicateTableName: string): Promise<void> {
    await this.collection(tableName)
      .aggregate([{ $match: {} }, { $out: duplicateTableName }])
      .toArray();
  }

  async duplicateTableSql(tableName: string, duplicateTableName: string): Promise<string> {
    return `${shellCollection(tableName)}.aggregate([{ $match: {} }, { $out: ${shellString(duplicateTableName)} }])`;
  }

  async createDatabase(databaseName: string): Promise<string> {
    // MongoDB creates a database when the first collection is added to it
    return databaseName;
  }

  async createDatabaseSQL(): Promise<string> {
    return "";
  }

  async getTableCreateScript(table: string): Promise<string> {
    const [info] = (await this.mongoDb.listCollections({ name: table }).toArray()) as any[];
    const options = _.omit(info?.options ?? {}, ["uuid"]);
    const indexes = (await this.collection(table).indexes()).filter((i: any) => i.name !== "_id_");
    const lines = [
      `db.createCollection(${shellString(table)}${_.isEmpty(options) ? "" : `, ${EJSON.stringify(options, { relaxed: true })}`})`,
      ...indexes.map((i: any) => {
        const indexOptions = _.omit(i, ["v", "key", "ns"]);
        return `${shellCollection(table)}.createIndex(${EJSON.stringify(i.key, { relaxed: true })}, ${EJSON.stringify(indexOptions, { relaxed: true })})`;
      }),
    ];
    return lines.join(";\n");
  }

  async getViewCreateScript(view: string): Promise<string[]> {
    const [info] = (await this.mongoDb.listCollections({ name: view }).toArray()) as any[];
    const options = info?.options ?? {};
    return [
      `db.createView(${shellString(view)}, ${shellString(options.viewOn ?? "")}, ${EJSON.stringify(options.pipeline ?? [], { relaxed: true })})`,
    ];
  }

  async getRoutineCreateScript(): Promise<string[]> {
    return [];
  }

  async getQueryForFilter(filter: TableFilter): Promise<string> {
    return EJSON.stringify(buildMongoFilter([filter]), { relaxed: true });
  }

  async getFilteredDataCount(table: string, _schema: string | null, filter: string): Promise<string> {
    const count = await this.countDocuments(table, filter);
    return count === undefined ? "" : String(count);
  }

  wrapIdentifier(value: string): string {
    if (!value) return value;
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) return value;
    return `"${value.replace(/"/g, '""')}"`;
  }
}
