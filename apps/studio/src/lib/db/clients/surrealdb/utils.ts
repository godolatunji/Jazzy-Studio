import _ from "lodash";
import {
  DateTime,
  Decimal,
  Duration,
  Geometry,
  jsonify,
  RecordId,
  StringRecordId,
  Uuid,
} from "surrealdb";
import { BksFieldType } from "@/lib/db/models";

const KIND_TO_BKS: Record<string, BksFieldType> = {
  record: "SURREALID",
  string: "STRING",
  number: "NUMBER",
  int: "INTEGER",
  float: "FLOAT",
  decimal: "DECIMAL",
  bool: "BOOLEAN",
  datetime: "DATETIME",
  duration: "DURATION",
  uuid: "UUID",
  object: "OBJECT",
  array: "ARRAY",
  set: "ARRAY",
  geometry: "GEOMETRY",
};

/**
 * Split `text` on `separator`, ignoring separators nested inside `<...>`,
 * `(...)`, `[...]`, `{...}` or quotes.
 */
export function splitTopLevel(text: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = "";

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (quote) {
      current += ch;
      if (ch === "\\" && i + 1 < text.length) {
        current += text[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }

    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      current += ch;
      continue;
    }

    if ("<([{⟨".includes(ch)) depth++;
    if (">)]}⟩".includes(ch)) depth = Math.max(0, depth - 1);

    if (depth === 0 && text.startsWith(separator, i)) {
      parts.push(current);
      current = "";
      i += separator.length - 1;
      continue;
    }

    current += ch;
  }

  parts.push(current);
  return parts;
}

/** Remove a single outer `option<...>` wrapper, if there is one. */
function unwrapOption(kind: string): string {
  const match = kind.match(/^option\s*<([\s\S]*)>$/i);
  return match ? match[1].trim() : kind;
}

/**
 * Map a SurrealDB field kind (as written in `DEFINE FIELD ... TYPE <kind>`)
 * to a BksFieldType. `option<...>` and `| none` only mark a field as optional,
 * so they are ignored. A union of two or more real types is UNKNOWN.
 */
export function kindToBksType(kind: string | null | undefined): BksFieldType {
  if (!_.isString(kind)) return "UNKNOWN";

  const trimmed = unwrapOption(kind.trim());
  if (!trimmed) return "UNKNOWN";

  const members = splitTopLevel(trimmed, "|")
    .map((member) => member.trim())
    .filter((member) => member && member.toLowerCase() !== "none");

  if (members.length !== 1) return "UNKNOWN";

  const member = members[0];

  // option<> nested inside a union, eg. `option<int> | none`
  if (/^option\s*</i.test(member)) {
    return kindToBksType(member);
  }

  // Parenthesised kinds, eg. `(int | none)`
  if (member.startsWith("(") && member.endsWith(")")) {
    return kindToBksType(member.slice(1, -1));
  }

  const base = member.split("<")[0].trim().toLowerCase();
  return KIND_TO_BKS[base] ?? "UNKNOWN";
}

function recordTable(value: RecordId | StringRecordId): string | null {
  if (value instanceof RecordId) {
    return value.table.name;
  }
  const text = value.toString();
  const separator = text.indexOf(":");
  if (separator <= 0) return null;
  return text.slice(0, separator).replace(/^⟨|⟩$/g, "").replace(/^`|`$/g, "");
}

/**
 * Guess a SurrealDB kind from a sampled value, used for schemaless tables.
 * A record id on the sampled table itself is the record's own id, so it is
 * reported as a string; record ids on other tables are record links.
 */
export function valueToKind(value: unknown, table: string): string | null {
  if (value === null || value === undefined) return null;

  if (value instanceof RecordId || value instanceof StringRecordId) {
    const tb = recordTable(value);
    if (!tb || tb === table) return "string";
    return `record<${tb}>`;
  }

  if (value instanceof Decimal) return "decimal";
  if (value instanceof DateTime || value instanceof Date) return "datetime";
  if (value instanceof Duration) return "duration";
  if (value instanceof Uuid) return "uuid";
  if (value instanceof Geometry) return "geometry";

  if (typeof value === "string") return "string";
  if (typeof value === "boolean") return "bool";
  // a sample can't tell an int from a float
  if (typeof value === "number" || typeof value === "bigint") return "number";

  if (Array.isArray(value)) return "array";
  if (value instanceof Set) return "set";
  if (_.isPlainObject(value)) return "object";

  return "any";
}

/**
 * Convert a value returned by the SDK into a plain value that survives a
 * structured clone (the IPC trip to the renderer): record ids become
 * `table:id` strings, datetimes ISO strings, geometries GeoJSON, and so on.
 */
export function toPlainValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value !== "object") return value;
  return jsonify(value);
}

/** Strip the quoting SurrealDB puts around identifiers in INFO output. */
export function unquoteIdent(name: string): string {
  const trimmed = name.trim();
  if (trimmed.startsWith("⟨") && trimmed.endsWith("⟩")) {
    return trimmed.slice(1, -1).replace(/\\⟩/g, "⟩");
  }
  if (trimmed.startsWith("`") && trimmed.endsWith("`")) {
    return trimmed.slice(1, -1).replace(/\\`/g, "`");
  }
  return trimmed;
}

const FIELD_CLAUSES = [
  "FLEXIBLE",
  "READONLY",
  "VALUE",
  "ASSERT",
  "DEFAULT",
  "PERMISSIONS",
  "COMMENT",
  "REFERENCE",
  "COMPUTED",
];

/**
 * Read the kind out of a `DEFINE FIELD ... TYPE <kind> ...` statement.
 * Returns null when the field has no TYPE clause.
 */
export function parseFieldKind(definition: string): string | null {
  if (!_.isString(definition)) return null;
  // keywords are upper case in INFO output; a lower case `type` is a name
  const typeMatch = /\sTYPE\s/.exec(definition);
  if (!typeMatch) return null;

  const rest = definition.slice(typeMatch.index + typeMatch[0].length);
  let depth = 0;
  let quote: string | null = null;

  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if ("<([{".includes(ch)) depth++;
    if (">)]}".includes(ch)) depth = Math.max(0, depth - 1);

    if (depth === 0 && /\s/.test(ch)) {
      const next = rest.slice(i + 1);
      const word = next.match(/^([A-Z]+)\b/);
      if (word && FIELD_CLAUSES.includes(word[1])) {
        return rest.slice(0, i).trim();
      }
    }
  }

  return rest.trim().replace(/;$/, "").trim() || null;
}

/** Read the DEFAULT expression out of a `DEFINE FIELD` statement. */
export function parseFieldDefault(definition: string): string | null {
  if (!_.isString(definition)) return null;
  const match = definition.match(
    /\sDEFAULT\s+(?:ALWAYS\s+)?([\s\S]+?)(?=\s+(?:READONLY|VALUE|ASSERT|PERMISSIONS|COMMENT|REFERENCE)\b|;?$)/
  );
  return match ? match[1].trim() : null;
}

/** Read the target tables of every `record<...>` in a kind. */
export function recordTargets(kind: string | null | undefined): string[] {
  if (!_.isString(kind)) return [];
  const targets: string[] = [];
  const pattern = /record\s*<([^<>]+)>/gi;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(kind)) !== null) {
    match[1]
      .split("|")
      .map((t) => unquoteIdent(t))
      .filter(Boolean)
      .forEach((t) => targets.push(t));
  }
  return _.uniq(targets);
}

export interface ParsedIndex {
  name: string;
  columns: string[];
  unique: boolean;
}

/** Parse a `DEFINE INDEX <name> ON <table> FIELDS|COLUMNS a, b [UNIQUE]` statement. */
export function parseIndexDefinition(name: string, definition: string): ParsedIndex {
  const columns: string[] = [];
  const match = _.isString(definition)
    ? definition.match(/\s(?:FIELDS|COLUMNS)\s+([\s\S]+?)(?=\s+(?:UNIQUE|SEARCH|MTREE|HNSW|FULLTEXT|COUNT|COMMENT|CONCURRENTLY|DEFER)\b|;?$)/i)
    : null;
  if (match) {
    splitTopLevel(match[1], ",")
      .map((c) => unquoteIdent(c))
      .filter(Boolean)
      .forEach((c) => columns.push(c));
  }
  return {
    name: unquoteIdent(name),
    columns,
    unique: _.isString(definition) && /\sUNIQUE\b/i.test(definition),
  };
}
