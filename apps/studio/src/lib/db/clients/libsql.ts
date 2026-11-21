import * as fs from "fs";
import _ from "lodash";
import type Libsql from "libsql";
import rawLog from "@bksLogger";
import { loadLibsql } from "@shared/lib/knex-libsql";
import { IdentifyResult } from "sql-query-identifier/lib/defines";
import { NgQueryResult, SupportedFeatures } from "../models";
import { IDbConnectionDatabase, LibSQLOptions } from "../types";
import { IDbConnectionServer } from "../backendTypes";
import { BasicDatabaseClient } from "./BasicDatabaseClient";
import { SqliteClient } from "./sqlite";
import { SqliteCursor } from "./sqlite/SqliteCursor";
import { LibSQLBinaryTranscoder, Transcoder } from "../serialization/transcoders";

const log = rawLog.scope("libsql");

type LibsqlDatabase = Libsql.Database;

const REMOTE_URL = /^(libsql|https?|wss?):\/\//i;

/** Streams rows from a libsql connection (local file, replica or remote). */
class LibSQLCursor extends SqliteCursor {
  protected _createConnection(filename: string) {
    // Called from the SqliteCursor constructor, so it can only rely on the
    // constructor arguments (this.options), not on subclass fields.
    this.database = this.options.open(filename);
  }

  async cancel(): Promise<void> {
    // libsql's row iterator has no return(); dropping it is enough.
    this.iterator = undefined;
    if (!this.usingExternalConnection) {
      try {
        this.database.close();
      } catch (e) {
        log.warn("Error closing libsql cursor connection", e);
      }
    }
  }
}

/**
 * LibSQL (Turso) speaks SQLite, so this reuses the SQLite client and only
 * swaps the driver: local files and `:memory:` work as with SQLite, a
 * `libsql://`/`http(s)://`/`ws(s)://` URL opens a remote database (with an
 * optional auth token), and a local file with a sync URL is an embedded
 * replica that can be synced on demand.
 */
export class LibSQLClient extends SqliteClient {
  transcoders: Transcoder<any, any>[] = [LibSQLBinaryTranscoder];
  libsqlOptions: LibSQLOptions;
  isRemote = false;
  isReplica = false;

  constructor(server: IDbConnectionServer, database: IDbConnectionDatabase) {
    super(server, database);
    this.libsqlOptions = (server?.config?.libsqlOptions || {}) as LibSQLOptions;
    this.isRemote = REMOTE_URL.test(this.databasePath || "");
    this.isReplica = !this.isRemote && !this.isTempDB && !!this.libsqlOptions.syncUrl;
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
      transactions: true,
      filterTypes: ["standard"],
    };
  }

  async connect(): Promise<void> {
    await BasicDatabaseClient.prototype.connect.call(this);

    // Like SQLite, refuse to silently create a missing local file unless the
    // connection form asked for it. Replicas are created on first sync.
    const createFile = !!this.server?.config?.options?.createDatabaseFile;
    if (!this.isTempDB && !this.isRemote && !this.isReplica && !createFile && !fs.existsSync(this.databasePath)) {
      throw new Error(`Database file not found: ${this.databasePath}`);
    }

    await this.driverExecuteSingle("SELECT 1", { overrideReadonly: true });
    this.version = await this.driverExecuteSingle("SELECT sqlite_version() as version");
  }

  async disconnect(): Promise<void> {
    if (this._rawConnection) {
      try {
        this._rawConnection.close();
      } catch (e) {
        log.warn("Error closing libsql connection", e);
      }
      this._rawConnection = null;
    }
  }

  async syncDatabase(): Promise<void> {
    if (!this.isReplica) {
      throw new Error("Sync is only available for embedded replicas (a local file with a sync URL).");
    }
    const connection = this.acquireConnection() as unknown as LibsqlDatabase;
    await connection.sync();
  }

  async createDatabase(databaseName: string, charset: string, collation: string): Promise<string> {
    if (this.isRemote) {
      throw new Error("Creating databases on a remote LibSQL server is not supported.");
    }
    return await super.createDatabase(databaseName, charset, collation);
  }

  async listDatabases(): Promise<string[]> {
    if (this.isRemote) return [this.databasePath];
    return await super.listDatabases();
  }

  async executeQuery(queryText: string, options: any = {}): Promise<NgQueryResult[]> {
    const arrayMode: boolean = options.arrayMode;
    const result = await this.driverExecuteMultiple(queryText, options);
    const commands: IdentifyResult[] = this.identifyCommands(queryText);

    return (result || []).map(({ rows: data, columns, statement, changes }, i) => {
      const isSelect = Array.isArray(data) && (columns?.length > 0 || data.length > 0);
      let rows: any[];
      let fields: any[];

      if (isSelect && arrayMode) {
        // Remote connections can hand back objects even in raw mode.
        rows = (data as any[]).map((row: any) => {
          const values = Array.isArray(row) ? row : columns.map((c) => row[c.name]);
          return values.reduce((obj, val, idx) => {
            obj[`c${idx}`] = val;
            return obj;
          }, {} as Record<string, any>);
        });
        fields = columns.map((column, idx) => ({ id: `c${idx}`, name: column.name }));
      } else {
        rows = (data as any[]) || [];
        const names = columns?.length ? columns.map((c) => c.name) : Object.keys(rows[0] || {});
        fields = names.map((name) => ({ name, id: name }));
        if (rows.length && Array.isArray(rows[0])) {
          rows = rows.map((row) => _.zipObject(names, row));
        }
      }

      return {
        command: statement?.type || (isSelect && "SELECT"),
        rows,
        fields,
        rowCount: data && data.length,
        affectedRows: changes || 0,
        text: commands[i]?.text,
      };
    });
  }

  protected acquireConnection(): any {
    // In-memory databases and replicas keep one connection open: a fresh
    // :memory: connection is an empty database, and reopening a replica
    // would resync it every time.
    if (this.isTempDB || this.isReplica) {
      if (!this._rawConnection) {
        this._rawConnection = this.createRawConnection(this.isTempDB ? ":memory:" : this.databasePath);
      }
      return this._rawConnection;
    }
    return this.createRawConnection(this.databasePath);
  }

  protected createRawConnection(filename: string): any {
    const Database = loadLibsql();
    const opts: Record<string, any> = {};
    const { authToken, syncUrl, syncPeriod } = this.libsqlOptions;
    if (authToken && (this.isRemote || this.isReplica)) opts.authToken = authToken;
    if (this.isReplica && filename === this.databasePath) {
      opts.syncUrl = syncUrl;
      if (syncPeriod) opts.syncPeriod = Number(syncPeriod);
    }
    return new Database(filename, opts);
  }

  protected createCursor(...args: ConstructorParameters<typeof SqliteCursor>): SqliteCursor {
    const [database, query, params, chunkSize] = args;
    const source = typeof database === "string" && this.isReplica ? this.acquireConnection() : database;
    return new LibSQLCursor(source, query, params, chunkSize, {
      open: (filename: string) => this.createRawConnection(filename),
    });
  }

  protected _createDatabase(path: string) {
    const Database = loadLibsql();
    const db = new Database(path);
    db.close();
  }
}
