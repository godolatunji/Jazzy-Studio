import _ from "lodash";
import { ErrorFrame, ValueFrame } from "surrealdb";
import rawLog from "@bksLogger";
import { BeeCursor, TableColumn } from "@/lib/db/models";
import { toPlainValue } from "./utils";

const log = rawLog.scope("surrealdb-cursor");

/** The subset of a SurrealDB `Query` the cursor needs. */
export interface SurrealStreamableQuery {
  stream(): AsyncIterable<unknown>;
  signal?(signal: AbortSignal | undefined): SurrealStreamableQuery;
}

/** A connection borrowed from a {@link SurrealPool}. */
export interface SurrealPoolConnection {
  query(sql: string, bindings?: Record<string, unknown>): SurrealStreamableQuery;
  release(): Promise<void>;
}

/** Hands out connections to run queries on. */
export interface SurrealPool {
  connect(): Promise<SurrealPoolConnection>;
}

export interface SurrealDBCursorOptions {
  query: string;
  conn: SurrealPool;
  chunkSize: number;
  bindings?: Record<string, unknown>;
  /**
   * Columns the rows should be laid out in. When left out they are taken
   * from the first value the query returns.
   */
  columns?: TableColumn[];
}

/**
 * Streams the results of a SurrealQL query.
 *
 * The query is sent exactly once, as written; rows are read from the
 * frame stream the SDK returns. Running the query again per chunk with its
 * own LIMIT / START would repeat side effects and break the user's ordering.
 */
export class SurrealDBCursor extends BeeCursor {
  private readonly options: SurrealDBCursorOptions;
  private connection?: SurrealPoolConnection;
  private iterator?: AsyncIterator<unknown>;
  private abort?: AbortController;
  private fields?: TableColumn[];
  private singleValue = false;
  private done = false;
  private exhausted = false;

  constructor(options: SurrealDBCursorOptions) {
    super(options.chunkSize);
    this.options = options;
    this.fields = options.columns?.length ? options.columns : undefined;
  }

  get columns(): TableColumn[] | null {
    return this.fields ?? null;
  }

  async start(): Promise<void> {
    this.abort = new AbortController();
    this.connection = await this.options.conn.connect();

    let query = this.connection.query(this.options.query, this.options.bindings);
    if (typeof query.signal === "function") {
      query = query.signal(this.abort.signal);
    }

    this.iterator = query.stream()[Symbol.asyncIterator]();
  }

  async read(): Promise<any[][]> {
    if (!this.iterator) {
      throw new Error("Cursor has not been started");
    }

    const values: unknown[] = [];

    while (!this.done && values.length < this.chunkSize) {
      const next = await this.iterator.next();
      if (next.done) {
        this.done = true;
        this.exhausted = true;
        break;
      }

      const frame = next.value;
      if (frame instanceof ErrorFrame) {
        this.done = true;
        frame.throw();
      }
      if (frame instanceof ValueFrame) {
        values.push(frame.value);
      }
    }

    if (values.length && !this.fields) {
      this.inferColumns(values[0]);
    }

    return values.map((value) => this.toRow(value));
  }

  async cancel(): Promise<void> {
    this.done = true;

    // only abandon a query that is still running
    if (!this.exhausted && this.abort && !this.abort.signal.aborted) {
      this.abort.abort();
    }

    try {
      await this.iterator?.return?.();
    } catch (error) {
      log.debug("Ignoring error while ending the stream", error);
    }
    this.iterator = undefined;

    if (this.connection) {
      const connection = this.connection;
      this.connection = undefined;
      await connection.release();
    }
  }

  private inferColumns(value: unknown) {
    if (_.isPlainObject(value)) {
      this.fields = Object.keys(value as object).map((columnName) => ({
        columnName,
        dataType: "unknown",
      }));
    } else {
      // eg. SELECT VALUE id FROM ..., or RETURN 1
      this.singleValue = true;
      this.fields = [{ columnName: "value", dataType: "unknown" }];
    }
  }

  private toRow(value: unknown): any[] {
    if (this.singleValue) {
      return [toPlainValue(value)];
    }

    const record = (_.isPlainObject(value) ? value : {}) as Record<string, unknown>;
    return this.fields.map((field) => toPlainValue(record[field.columnName]));
  }
}
