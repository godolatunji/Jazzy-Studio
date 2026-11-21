import { types } from "cassandra-driver";
import _ from "lodash";

const { dataTypes } = types;

/**
 * The shape the driver uses to describe a column type: `code` is one of
 * `types.dataTypes` and `info` carries the element/field types for
 * collections, tuples and user defined types.
 */
export interface CassandraTypeInfo {
  code: number;
  info?: any;
}

const STRINGIFIED_SCALARS = new Set<number>([
  dataTypes.uuid,
  dataTypes.timeuuid,
  dataTypes.bigint,
  dataTypes.counter,
  dataTypes.varint,
  dataTypes.decimal,
  dataTypes.inet,
  dataTypes.date,
  dataTypes.time,
  dataTypes.duration,
]);

function bufferToHex(value: Buffer | Uint8Array): string {
  return "0x" + Buffer.from(value).toString("hex");
}

function isDriverScalar(value: unknown): boolean {
  return (
    value instanceof types.Uuid ||
    value instanceof types.Long ||
    value instanceof types.BigDecimal ||
    value instanceof types.Integer ||
    value instanceof types.InetAddress ||
    value instanceof types.LocalDate ||
    value instanceof types.LocalTime ||
    value instanceof types.Duration
  );
}

/**
 * Converts a value without type information into something that survives a
 * structured clone and renders sensibly: driver classes become strings,
 * containers are walked recursively.
 */
export function toPlainValue(value: unknown): any {
  if (value === null || value === undefined) return null;
  if (isDriverScalar(value)) return String(value);
  if (value instanceof Date) return isNaN(value.getTime()) ? null : value.toISOString();
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) return bufferToHex(value);
  if (typeof value === "bigint") return value.toString();
  if (value instanceof types.Tuple) return value.elements.map((v) => toPlainValue(v));
  if (value instanceof types.Vector) return Array.from(value.elements as ArrayLike<unknown>).map((v) => toPlainValue(v));
  if (value instanceof Map) {
    const result: Record<string, any> = {};
    value.forEach((v, k) => {
      result[mapKeyToString(toPlainValue(k))] = toPlainValue(v);
    });
    return result;
  }
  if (value instanceof Set) return Array.from(value).map((v) => toPlainValue(v));
  if (Array.isArray(value)) return value.map((v) => toPlainValue(v));
  if (typeof value === "object") {
    if (!_.isPlainObject(value)) {
      // Unknown class instance: fall back to its string form
      const str = String(value);
      if (str !== "[object Object]") return str;
    }
    return _.mapValues(value as Record<string, unknown>, (v) => toPlainValue(v));
  }
  return value;
}

function mapKeyToString(key: unknown): string {
  if (typeof key === "string") return key;
  if (key !== null && typeof key === "object") return JSON.stringify(key);
  return String(key);
}

function elementsOf(value: unknown): unknown[] {
  if (value instanceof types.Tuple) return value.elements;
  if (value instanceof Set) return Array.from(value);
  if (Array.isArray(value)) return value;
  return null;
}

function convertMap(value: unknown, keyType: CassandraTypeInfo, valueType: CassandraTypeInfo): Record<string, any> {
  const result: Record<string, any> = {};
  if (value instanceof Map) {
    value.forEach((v, k) => {
      // A key that is already a string was stringified by the driver, leave it alone
      const key = typeof k === "string" ? k : mapKeyToString(convertValueByType(k, keyType));
      result[key] = convertValueByType(v, valueType);
    });
    return result;
  }
  // The driver builds plain object maps with `map[key] = value`, so the keys
  // are always strings already.
  Object.entries(value as Record<string, unknown>).forEach(([k, v]) => {
    result[k] = convertValueByType(v, valueType);
  });
  return result;
}

/**
 * Converts a value decoded by cassandra-driver into a plain JS value, using
 * the column type to walk collections, tuples and user defined types.
 *
 * Driver classes (Uuid, Long, BigDecimal, ...) do not survive the structured
 * clone between the utility process and the renderer, so they become strings.
 * Timestamps become ISO strings and blobs become `0x...` hex literals.
 */
export function convertValueByType(value: unknown, type?: CassandraTypeInfo | null): any {
  if (value === null || value === undefined) return null;
  if (!type || typeof type.code !== "number") return toPlainValue(value);

  const { code, info } = type;

  if (STRINGIFIED_SCALARS.has(code)) {
    return typeof value === "string" ? value : String(value);
  }

  switch (code) {
    case dataTypes.timestamp:
      if (value instanceof Date) {
        return isNaN(value.getTime()) ? null : value.toISOString();
      }
      return typeof value === "string" ? value : toPlainValue(value);
    case dataTypes.blob:
      if (Buffer.isBuffer(value) || value instanceof Uint8Array) return bufferToHex(value);
      return toPlainValue(value);
    case dataTypes.list:
    case dataTypes.set: {
      const items = elementsOf(value);
      if (!items) return toPlainValue(value);
      return items.map((item) => convertValueByType(item, info));
    }
    case dataTypes.map: {
      if (!_.isObject(value) || Array.isArray(value)) return toPlainValue(value);
      const [keyType, valueType] = Array.isArray(info) ? info : [];
      return convertMap(value, keyType, valueType);
    }
    case dataTypes.tuple: {
      const items = elementsOf(value);
      if (!items) return toPlainValue(value);
      const itemTypes: CassandraTypeInfo[] = Array.isArray(info) ? info : [];
      return items.map((item, i) => convertValueByType(item, itemTypes[i]));
    }
    case dataTypes.udt: {
      if (!_.isObject(value) || Array.isArray(value)) return toPlainValue(value);
      const fields: { name: string; type: CassandraTypeInfo }[] = info?.fields ?? [];
      const fieldTypes = new Map(fields.map((f) => [f.name, f.type]));
      const source = value as Record<string, unknown>;
      const result: Record<string, any> = {};
      Object.keys(source).forEach((key) => {
        result[key] = convertValueByType(source[key], fieldTypes.get(key));
      });
      return result;
    }
    default:
      return toPlainValue(value);
  }
}

/** Renders a driver type description as CQL, eg `map<text, frozen<item_ref>>` */
export function typeInfoToString(type?: CassandraTypeInfo | null): string {
  if (!type) return "unknown";
  const { code, info } = type;
  switch (code) {
    case dataTypes.list:
      return `list<${typeInfoToString(info)}>`;
    case dataTypes.set:
      return `set<${typeInfoToString(info)}>`;
    case dataTypes.map:
      return `map<${typeInfoToString(info?.[0])}, ${typeInfoToString(info?.[1])}>`;
    case dataTypes.tuple:
      return `tuple<${(info ?? []).map((t: CassandraTypeInfo) => typeInfoToString(t)).join(", ")}>`;
    case dataTypes.udt:
      return info?.name ?? "udt";
    case dataTypes.custom:
      return typeof info === "string" ? info : "custom";
    default: {
      const name = Object.keys(dataTypes).find((k) => dataTypes[k] === code);
      return name ?? "unknown";
    }
  }
}
