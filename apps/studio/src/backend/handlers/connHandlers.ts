import _ from "lodash";
import rawLog from "@bksLogger";
import bksConfig from "@/common/bksConfig";
import ConnectionProvider from "@/backend/lib/connection-provider";
import { checkConnection, errorMessages, state } from "@/handlers/handlerState";
import { IConnection } from "@/common/interfaces/IConnection";
import { LocalWorkspace } from "@/common/interfaces/IWorkspace";
import { SavedConnection } from "@/common/appdb/models/saved_connection";
import { UsedConnection } from "@/common/appdb/models/used_connection";
import { UserSetting } from "@/common/appdb/models/user_setting";
import { TokenCache } from "@/common/appdb/models/token_cache";
import { UserPin } from "@/common/appdb/models/UserPin";
import { AzureAuthService } from "@/lib/db/authentication/azure";
import { findClient } from "@/lib/db/clients";
import { BasicDatabaseClient } from "@/lib/db/clients/BasicDatabaseClient";
import {
  CancelableQuery,
  DatabaseFilterOptions,
  ExtendedTableColumn,
  FieldDescriptor,
  FieldEditData,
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
  TableInsert,
  TableOrView,
  TablePartition,
  TableProperties,
  TableResult,
  TableTrigger,
  TableUpdateResult,
} from "@/lib/db/models";
import { DatabaseElement, IDbConnectionServerConfig } from "@/lib/db/types";
import {
  AlterPartitionsSpec,
  AlterTableSpec,
  CreateTableSpec,
  dialectFor,
  IndexAlterations,
  RelationAlterations,
  TableKey,
} from "@shared/lib/dialects/models";
import { SqlGenerator } from "@shared/lib/sql/SqlGenerator";
import { uuidv4 } from "@/lib/uuid";

const log = rawLog.scope("connHandlers");

type Auth = { input: string; mode: "pin" };
type WithSId<T = unknown> = T & { sId: string };

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function isLocalWorkspace(config: Pick<IConnection, "workspaceId">): boolean {
  return _.isNil(config.workspaceId) || config.workspaceId === LocalWorkspace.id;
}

function usesAzureSso(config: IConnection): boolean {
  return !!config?.azureAuthOptions?.azureAuthEnabled;
}

async function tokenCacheExists(id: Nullable<number> | undefined): Promise<boolean> {
  if (_.isNil(id)) return false;
  return !!(await TokenCache.findOneBy({ id }));
}

/**
 * Make sure an Azure SSO connection has a token cache, and return its id.
 *
 * A local connection keeps the pointer on its saved_connection row. A
 * workspace connection is shared with other people through the cloud, so the
 * pointer only ever lives on this machine's used_connection row; the authId on
 * the cloud copy (if any) belongs to someone else and is ignored.
 */
async function resolveAzureTokenCache(config: IConnection, persist: boolean): Promise<number> {
  if (isLocalWorkspace(config)) {
    if (await tokenCacheExists(config.authId)) {
      return config.authId;
    }
    const cache = await new TokenCache().save();
    if (persist && !_.isNil(config.id)) {
      const saved = await SavedConnection.findOneBy({ id: config.id });
      if (saved) {
        saved.authId = cache.id;
        await saved.save();
      }
    }
    return cache.id;
  }

  const used = _.isNil(config.id)
    ? null
    : await UsedConnection.findOneBy({ connectionId: config.id, workspaceId: config.workspaceId });
  if (used && await tokenCacheExists(used.authId)) {
    return used.authId;
  }
  const cache = await new TokenCache().save();
  if (persist && used) {
    used.authId = cache.id;
    await used.save();
  }
  return cache.id;
}

async function prepareConfig(config: IConnection, persist: boolean): Promise<IConnection> {
  const prepared: IConnection = _.cloneDeep(config);
  if (usesAzureSso(prepared)) {
    prepared.authId = await resolveAzureTokenCache(prepared, persist);
  } else if (!isLocalWorkspace(prepared)) {
    // never carry someone else's cache id around
    prepared.authId = null;
  }
  return prepared;
}

async function checkPin(auth?: Auth) {
  if (bksConfig.security?.lockMode !== "pin") return;
  if (!auth || auth.mode !== "pin" || !auth.input) {
    throw new Error("A PIN is required to connect");
  }
  const valid = await UserPin.verifyPin(auth.input);
  if (!valid) {
    throw new Error("Incorrect PIN");
  }
}

function databaseFor(config: IConnection): string | undefined {
  const fallback = findClient(config.connectionType)?.defaultDatabase;
  return config.defaultDatabase || fallback || undefined;
}

async function loadSettings() {
  try {
    return await UserSetting.all();
  } catch (err) {
    log.warn("Unable to load user settings", err);
    return {};
  }
}

function detachConnectionListeners(connection: BasicDatabaseClient<any, any> | null) {
  const connector: any = connection?.connector;
  if (connector && typeof connector.removeAllListeners === "function") {
    connector.removeAllListeners("connection-lost");
  }
}

function attachConnectionListeners(sId: string, connection: BasicDatabaseClient<any, any>) {
  const connector: any = connection?.connector;
  if (!connector || typeof connector.on !== "function") return;
  connector.on("connection-lost", () => {
    try {
      state(sId)?.port?.postMessage({ type: "conn/connection-lost" });
    } catch (err) {
      log.debug("Unable to report lost connection", err);
    }
  });
}

function buildGenerator(connection: BasicDatabaseClient<any, any>): SqlGenerator | null {
  try {
    const dialect = dialectFor(connection.connectionType);
    if (!dialect || !connection.server) return null;
    return new SqlGenerator(dialect, {
      dbConfig: connection.server.config,
      dbName: connection.database?.database,
    });
  } catch (err) {
    log.warn("Unable to create sql generator", err);
    return null;
  }
}

function transactionSettings(connectionType: string) {
  const key = connectionType === "postgresql" ? "postgres" : connectionType;
  const db: any = bksConfig.db || {};
  const specific = db[key] || {};
  const fallback = db.default || {};
  return {
    timeout: Number(specific.manualTransactionTimeout ?? fallback.manualTransactionTimeout ?? 600000),
    warning: Number(specific.autoRollbackWarningWindow ?? fallback.autoRollbackWarningWindow ?? 60000),
  };
}

function clearTransactionTimeout(sId: string, tabId: number) {
  const timeouts = state(sId)?.transactionTimeouts;
  if (!timeouts) return;
  const timer = timeouts.get(tabId);
  if (timer) clearTimeout(timer);
  timeouts.delete(tabId);
}

function post(sId: string, type: string) {
  try {
    state(sId)?.port?.postMessage({ type });
  } catch (err) {
    log.debug(`Unable to post ${type}`, err);
  }
}

/**
 * A manual transaction is rolled back after a stretch with no activity. The
 * renderer is warned shortly before, and can keep it alive with
 * conn/resetTransactionTimeout.
 */
function armTransactionTimeout(sId: string, tabId: number) {
  clearTransactionTimeout(sId, tabId);
  const st = state(sId);
  if (!st?.connection) return;

  const { timeout, warning } = transactionSettings(st.connection.connectionType);
  const warnAfter = Math.max(0, timeout - warning);

  const rollback = async () => {
    const current = state(sId);
    if (!current || current.transactionTimeouts.get(tabId) !== timer) return;
    current.transactionTimeouts.delete(tabId);
    try {
      await current.connection?.rollbackTransaction(tabId);
    } catch (err) {
      log.warn("Automatic rollback failed", err);
    }
    try {
      await current.connection?.releaseConnection(tabId);
    } catch (err) {
      log.warn("Releasing connection after automatic rollback failed", err);
    }
    post(sId, `transactionTimedOut/${tabId}`);
  };

  let timer: NodeJS.Timeout = setTimeout(() => {
    const current = state(sId);
    if (!current || current.transactionTimeouts.get(tabId) !== timer) return;
    post(sId, `transactionTimeoutWarning/${tabId}`);
    timer = setTimeout(rollback, timeout - warnAfter);
    current.transactionTimeouts.set(tabId, timer);
  }, warnAfter);

  st.transactionTimeouts.set(tabId, timer);
}

function bumpTransactionTimeout(sId: string, tabId?: number) {
  if (_.isNil(tabId)) return;
  if (state(sId)?.transactionTimeouts.has(tabId)) {
    armTransactionTimeout(sId, tabId);
  }
}

function clearConnectionState(sId: string) {
  const st = state(sId);
  if (!st) return;
  for (const timer of st.transactionTimeouts.values()) {
    clearTimeout(timer);
  }
  st.transactionTimeouts.clear();
  detachConnectionListeners(st.connection);
  st.connectionAbortController?.abort();
  st.connectionAbortController = null;
  st.queries.clear();
  st.connection = null;
  st.server = null;
  st.usedConfig = null;
  st.database = null;
  st.generator = null;
}

function conn(sId: string): BasicDatabaseClient<any, any> {
  checkConnection(sId);
  return state(sId).connection;
}

// ---------------------------------------------------------------------------
// interface
// ---------------------------------------------------------------------------

export interface IConnectionHandlers {
  "conn/create": (args: WithSId<{ config: IConnection; auth?: Auth; osUser: string }>) => Promise<void>;
  "conn/test": (args: WithSId<{ config: IConnection; osUser: string }>) => Promise<string[]>;
  "conn/changeDatabase": (args: WithSId<{ newDatabase: string }>) => Promise<void>;
  "conn/clearConnection": (args: WithSId) => Promise<void>;
  "conn/getServerConfig": (args: WithSId) => Promise<IDbConnectionServerConfig>;

  "conn/supportedFeatures": (args: WithSId) => Promise<SupportedFeatures>;
  "conn/versionString": (args: WithSId) => Promise<string>;
  "conn/defaultSchema": (args: WithSId) => Promise<string | null>;
  "conn/listCharsets": (args: WithSId) => Promise<string[]>;
  "conn/getDefaultCharset": (args: WithSId) => Promise<string>;
  "conn/listCollations": (args: WithSId<{ charset: string }>) => Promise<string[]>;
  "conn/connect": (args: WithSId) => Promise<void>;
  "conn/disconnect": (args: WithSId) => Promise<void>;

  "conn/listTables": (args: WithSId<{ filter?: FilterOptions }>) => Promise<TableOrView[]>;
  "conn/listViews": (args: WithSId<{ filter?: FilterOptions }>) => Promise<TableOrView[]>;
  "conn/listRoutines": (args: WithSId<{ filter?: FilterOptions }>) => Promise<Routine[]>;
  "conn/listMaterializedViewColumns": (args: WithSId<{ table: string; schema?: string }>) => Promise<TableColumn[]>;
  "conn/listTableColumns": (args: WithSId<{ table: string; schema?: string; database?: string }>) => Promise<ExtendedTableColumn[]>;
  "conn/listTableTriggers": (args: WithSId<{ table: string; schema?: string }>) => Promise<TableTrigger[]>;
  "conn/listTableIndexes": (args: WithSId<{ table: string; schema?: string }>) => Promise<TableIndex[]>;
  "conn/listSchemas": (args: WithSId<{ filter?: SchemaFilterOptions }>) => Promise<string[]>;
  "conn/getTableReferences": (args: WithSId<{ table: string; schema?: string }>) => Promise<string[]>;
  "conn/getTableKeys": (args: WithSId<{ table: string; schema?: string }>) => Promise<TableKey[]>;
  "conn/getOutgoingKeys": (args: WithSId<{ table: string; schema?: string }>) => Promise<TableKey[]>;
  "conn/getIncomingKeys": (args: WithSId<{ table: string; schema?: string }>) => Promise<TableKey[]>;
  "conn/listTablePartitions": (args: WithSId<{ table: string; schema?: string }>) => Promise<TablePartition[]>;
  "conn/executeCommand": (args: WithSId<{ commandText: string }>) => Promise<NgQueryResult[]>;
  "conn/query": (args: WithSId<{ queryText: string; options?: any; tabId?: number; hasActiveTransaction?: boolean }>) => Promise<string>;
  "conn/getResultEditData": (args: WithSId<{ queryText: string; fields: FieldDescriptor[] }>) => Promise<FieldEditData[]>;
  "conn/getCompletions": (args: WithSId<{ cmd: string }>) => Promise<string[]>;
  "conn/getShellPrompt": (args: WithSId) => Promise<string>;
  "conn/executeQuery": (args: WithSId<{ queryText: string; options?: any }>) => Promise<NgQueryResult[]>;
  "conn/listDatabases": (args: WithSId<{ filter?: DatabaseFilterOptions }>) => Promise<string[]>;
  "conn/getTableProperties": (args: WithSId<{ table: string; schema?: string }>) => Promise<TableProperties | null>;
  "conn/getQuerySelectTop": (args: WithSId<{ table: string; limit: number; schema?: string }>) => Promise<string>;
  "conn/listMaterializedViews": (args: WithSId<{ filter?: FilterOptions }>) => Promise<TableOrView[]>;
  "conn/getPrimaryKey": (args: WithSId<{ table: string; schema?: string }>) => Promise<string | null>;
  "conn/getPrimaryKeys": (args: WithSId<{ table: string; schema?: string }>) => Promise<PrimaryKeyColumn[]>;

  "conn/createDatabase": (args: WithSId<{ databaseName: string; charset: string; collation: string }>) => Promise<string>;
  "conn/createDatabaseSQL": (args: WithSId) => Promise<string>;
  "conn/getTableCreateScript": (args: WithSId<{ table: string; schema?: string }>) => Promise<string>;
  "conn/getViewCreateScript": (args: WithSId<{ view: string; schema?: string }>) => Promise<string[]>;
  "conn/getMaterializedViewCreateScript": (args: WithSId<{ view: string; schema?: string }>) => Promise<string[]>;
  "conn/getRoutineCreateScript": (args: WithSId<{ routine: string; type: string; schema?: string; id?: string }>) => Promise<string[]>;
  "conn/createTable": (args: WithSId<{ table: CreateTableSpec }>) => Promise<void>;
  "conn/getCollectionValidation": (args: WithSId<{ collection: string }>) => Promise<any>;
  "conn/setCollectionValidation": (args: WithSId<{ params: any }>) => Promise<void>;

  "conn/alterTableSql": (args: WithSId<{ change: AlterTableSpec }>) => Promise<string>;
  "conn/alterTable": (args: WithSId<{ change: AlterTableSpec }>) => Promise<void>;
  "conn/alterIndexSql": (args: WithSId<{ changes: IndexAlterations }>) => Promise<string | null>;
  "conn/alterIndex": (args: WithSId<{ changes: IndexAlterations }>) => Promise<void>;
  "conn/alterRelationSql": (args: WithSId<{ changes: RelationAlterations }>) => Promise<string | null>;
  "conn/alterRelation": (args: WithSId<{ changes: RelationAlterations }>) => Promise<void>;
  "conn/alterPartitionSql": (args: WithSId<{ changes: AlterPartitionsSpec }>) => Promise<string | null>;
  "conn/alterPartition": (args: WithSId<{ changes: AlterPartitionsSpec }>) => Promise<void>;

  "conn/applyChangesSql": (args: WithSId<{ changes: TableChanges }>) => Promise<string>;
  "conn/applyChanges": (args: WithSId<{ changes: TableChanges; tabId?: number }>) => Promise<TableUpdateResult[]>;
  "conn/setTableDescription": (args: WithSId<{ table: string; description: string; schema?: string }>) => Promise<string>;
  "conn/setElementName": (args: WithSId<{ elementName: string; newElementName: string; typeOfElement: DatabaseElement; schema?: string }>) => Promise<void>;
  "conn/dropElement": (args: WithSId<{ elementName: string; typeOfElement: DatabaseElement; schema?: string }>) => Promise<void>;
  "conn/truncateElement": (args: WithSId<{ elementName: string; typeOfElement: DatabaseElement; schema?: string }>) => Promise<void>;
  "conn/truncateAllTables": (args: WithSId<{ schema?: string }>) => Promise<void>;

  "conn/getTableLength": (args: WithSId<{ table: string; schema?: string; database?: string }>) => Promise<number>;
  "conn/selectTop": (args: WithSId<{ table: string; offset: number; limit: number; orderBy: OrderBy[]; filters: string | TableFilter[]; schema?: string; selects?: string[]; database?: string }>) => Promise<TableResult>;
  "conn/selectTopSql": (args: WithSId<{ table: string; offset: number; limit: number; orderBy: OrderBy[]; filters: string | TableFilter[]; schema?: string; selects?: string[] }>) => Promise<string>;
  "conn/selectTopStream": (args: WithSId<{ table: string; orderBy: OrderBy[]; filters: string | TableFilter[]; chunkSize: number; schema?: string }>) => Promise<Omit<StreamResults, "cursor">>;
  "conn/queryStream": (args: WithSId<{ query: string; chunkSize: number }>) => Promise<Omit<StreamResults, "cursor">>;

  "conn/duplicateTable": (args: WithSId<{ tableName: string; duplicateTableName: string; schema?: string }>) => Promise<void>;
  "conn/duplicateTableSql": (args: WithSId<{ tableName: string; duplicateTableName: string; schema?: string }>) => Promise<string>;
  "conn/getInsertQuery": (args: WithSId<{ tableInsert: TableInsert; runAsUpsert?: boolean }>) => Promise<string>;
  "conn/syncDatabase": (args: WithSId) => Promise<void>;
  "conn/getQueryForFilter": (args: WithSId<{ filter: TableFilter }>) => Promise<string>;
  "conn/getFilteredDataCount": (args: WithSId<{ table: string; schema: string | null; filter: string }>) => Promise<string>;

  "conn/azureCancelAuth": (args: WithSId) => Promise<void>;
  "conn/azureGetAccountName": (args: WithSId<{ authId: number }>) => Promise<string | null>;
  "conn/azureSignOut": (args: WithSId<{ config: IConnection }>) => Promise<void>;

  "conn/reserveConnection": (args: WithSId<{ tabId: number }>) => Promise<void>;
  "conn/releaseConnection": (args: WithSId<{ tabId: number }>) => Promise<void>;
  "conn/startTransaction": (args: WithSId<{ tabId: number }>) => Promise<void>;
  "conn/commitTransaction": (args: WithSId<{ tabId: number }>) => Promise<void>;
  "conn/rollbackTransaction": (args: WithSId<{ tabId: number }>) => Promise<void>;
  "conn/resetTransactionTimeout": (args: WithSId<{ tabId: number }>) => Promise<void>;
}

// ---------------------------------------------------------------------------
// handlers
// ---------------------------------------------------------------------------

export const ConnHandlers: IConnectionHandlers = {
  "conn/create": async function ({ config, auth, osUser, sId }) {
    if (!osUser) {
      throw new Error(errorMessages.noUsername);
    }
    await checkPin(auth);

    const st = state(sId);

    // a connection left behind by an earlier connect in this window
    const previous = st.connection;
    if (previous) clearConnectionState(sId);

    const prepared = await prepareConfig(config, true);
    const settings = await loadSettings();
    const server = ConnectionProvider.for(prepared, osUser, settings);
    const connection = server.createConnection(databaseFor(prepared));

    const abort = new AbortController();
    st.connectionAbortController = abort;
    try {
      await connection.connect(abort.signal);
    } catch (err) {
      try {
        server.disconnect?.();
      } catch (closeErr) {
        log.debug("Error closing failed server", closeErr);
      }
      throw err;
    } finally {
      if (st.connectionAbortController === abort) {
        st.connectionAbortController = null;
      }
    }

    if (previous && previous !== connection) {
      Promise.resolve(previous.disconnect?.()).catch((err) => log.warn("Error closing previous connection", err));
    }

    attachConnectionListeners(sId, connection);
    st.server = server;
    st.connection = connection;
    st.usedConfig = prepared;
    st.username = osUser;
    st.database = connection.database?.database ?? databaseFor(prepared) ?? null;
    st.generator = buildGenerator(connection);

    // Only a connection that actually connected counts as used. The Create
    // flag for SQLite has done its job once the file exists.
    try {
      const toRecord = _.cloneDeep(prepared);
      toRecord.options = { ...(toRecord.options || {}), createDatabaseFile: false };
      await UsedConnection.recordUse(toRecord);
    } catch (err) {
      log.error("Unable to record used connection", err);
    }
  },

  "conn/test": async function ({ config, osUser, sId: _sId }) {
    if (!osUser) {
      throw new Error(errorMessages.noUsername);
    }

    const prepared = await prepareConfig(config, isLocalWorkspace(config));
    const settings = await loadSettings();
    const server = ConnectionProvider.for(prepared, osUser, settings);
    const warnings = server.getServerConfig?.()?.sshConfigWarnings || [];
    const connection = server.createConnection(databaseFor(prepared));
    try {
      await connection.connect();
    } finally {
      try {
        server.disconnect?.();
      } catch (err) {
        log.debug("Error closing test connection", err);
      }
    }
    return warnings;
  },

  "conn/changeDatabase": async function ({ newDatabase, sId }) {
    const st = state(sId);
    if (!st.server) {
      throw new Error(errorMessages.noServer);
    }

    const previous = st.connection;
    const previousDatabase = st.database;

    let next = st.server.db(newDatabase);
    if (!next) {
      next = st.server.createConnection(newDatabase);
      await next.connect();
    }

    if (previous && previous !== next) {
      detachConnectionListeners(previous);
      st.server.destroyConnection(previousDatabase ?? previous.database?.database);
    }

    attachConnectionListeners(sId, next);
    st.connection = next;
    st.database = newDatabase;
    st.generator = buildGenerator(next);
  },

  "conn/clearConnection": async function ({ sId }) {
    clearConnectionState(sId);
  },

  "conn/getServerConfig": async function ({ sId }) {
    const st = state(sId);
    if (!st.server) {
      throw new Error(errorMessages.noServer);
    }
    return st.server.getServerConfig();
  },

  "conn/supportedFeatures": async ({ sId }) => await conn(sId).supportedFeatures(),
  "conn/versionString": async ({ sId }) => await conn(sId).versionString(),
  "conn/defaultSchema": async ({ sId }) => await conn(sId).defaultSchema(),
  "conn/listCharsets": async ({ sId }) => await conn(sId).listCharsets(),
  "conn/getDefaultCharset": async ({ sId }) => await conn(sId).getDefaultCharset(),
  "conn/listCollations": async ({ charset, sId }) => await conn(sId).listCollations(charset),
  "conn/connect": async ({ sId }) => await conn(sId).connect(),
  "conn/disconnect": async function ({ sId }) {
    // nothing to do: e.g. a window whose utility process restarted
    const connection = state(sId)?.connection;
    if (!connection) return;
    for (const tabId of [...state(sId).transactionTimeouts.keys()]) {
      clearTransactionTimeout(sId, tabId);
    }
    await connection.disconnect();
  },

  "conn/listTables": async ({ filter, sId }) => await conn(sId).listTables(filter),
  "conn/listViews": async ({ filter, sId }) => await conn(sId).listViews(filter),
  "conn/listRoutines": async ({ filter, sId }) => await conn(sId).listRoutines(filter),
  "conn/listMaterializedViewColumns": async ({ table, schema, sId }) => await conn(sId).listMaterializedViewColumns(table, schema),
  "conn/listTableColumns": async ({ table, schema, database, sId }) =>
    await (conn(sId) as any).listTableColumns(table, schema, database),
  "conn/listTableTriggers": async ({ table, schema, sId }) => await conn(sId).listTableTriggers(table, schema),
  "conn/listTableIndexes": async ({ table, schema, sId }) => await conn(sId).listTableIndexes(table, schema),
  "conn/listSchemas": async ({ filter, sId }) => await conn(sId).listSchemas(filter),
  "conn/getTableReferences": async ({ table, schema, sId }) => await conn(sId).getTableReferences(table, schema),
  "conn/getTableKeys": async ({ table, schema, sId }) => await conn(sId).getTableKeys(table, schema),
  "conn/getOutgoingKeys": async ({ table, schema, sId }) => await conn(sId).getOutgoingKeys(table, schema),
  "conn/getIncomingKeys": async ({ table, schema, sId }) => await conn(sId).getIncomingKeys(table, schema),
  "conn/listTablePartitions": async ({ table, schema, sId }) => await conn(sId).listTablePartitions(table, schema),
  "conn/executeCommand": async ({ commandText, sId }) => await conn(sId).executeCommand(commandText),

  "conn/query": async function ({ queryText, options, tabId, hasActiveTransaction, sId }) {
    const connection = conn(sId);
    const query: CancelableQuery = await connection.query(queryText, tabId, options);
    const id = uuidv4();
    state(sId).queries.set(id, query);
    if (hasActiveTransaction) {
      bumpTransactionTimeout(sId, tabId);
    }
    return id;
  },

  "conn/getResultEditData": async ({ queryText, fields, sId }) => await conn(sId).getResultEditData(queryText, fields),
  "conn/getCompletions": async ({ cmd, sId }) => await conn(sId).getCompletions(cmd),
  "conn/getShellPrompt": async ({ sId }) => await conn(sId).getShellPrompt(),
  "conn/executeQuery": async ({ queryText, options, sId }) => await conn(sId).executeQuery(queryText, options),
  "conn/listDatabases": async ({ filter, sId }) => await conn(sId).listDatabases(filter),
  "conn/getTableProperties": async ({ table, schema, sId }) => await conn(sId).getTableProperties(table, schema),
  "conn/getQuerySelectTop": async ({ table, limit, schema, sId }) => await conn(sId).getQuerySelectTop(table, limit, schema),
  "conn/listMaterializedViews": async ({ filter, sId }) => await conn(sId).listMaterializedViews(filter),
  "conn/getPrimaryKey": async ({ table, schema, sId }) => await conn(sId).getPrimaryKey(table, schema),
  "conn/getPrimaryKeys": async ({ table, schema, sId }) => await conn(sId).getPrimaryKeys(table, schema),

  "conn/createDatabase": async ({ databaseName, charset, collation, sId }) =>
    await conn(sId).createDatabase(databaseName, charset, collation),
  "conn/createDatabaseSQL": async ({ sId }) => await conn(sId).createDatabaseSQL(),
  "conn/getTableCreateScript": async ({ table, schema, sId }) => await conn(sId).getTableCreateScript(table, schema),
  "conn/getViewCreateScript": async ({ view, schema, sId }) => await conn(sId).getViewCreateScript(view, schema),
  "conn/getMaterializedViewCreateScript": async ({ view, schema, sId }) => await conn(sId).getMaterializedViewCreateScript(view, schema),
  "conn/getRoutineCreateScript": async ({ routine, type, schema, id, sId }) =>
    await conn(sId).getRoutineCreateScript(routine, type, schema, id),
  "conn/createTable": async ({ table, sId }) => await conn(sId).createTable(table),
  "conn/getCollectionValidation": async ({ collection, sId }) => await conn(sId).getCollectionValidation(collection),
  "conn/setCollectionValidation": async ({ params, sId }) => await conn(sId).setCollectionValidation(params),

  "conn/alterTableSql": async ({ change, sId }) => await conn(sId).alterTableSql(change),
  "conn/alterTable": async ({ change, sId }) => await conn(sId).alterTable(change),
  "conn/alterIndexSql": async ({ changes, sId }) => await conn(sId).alterIndexSql(changes),
  "conn/alterIndex": async ({ changes, sId }) => await conn(sId).alterIndex(changes),
  "conn/alterRelationSql": async ({ changes, sId }) => await conn(sId).alterRelationSql(changes),
  "conn/alterRelation": async ({ changes, sId }) => await conn(sId).alterRelation(changes),
  "conn/alterPartitionSql": async ({ changes, sId }) => await conn(sId).alterPartitionSql(changes),
  "conn/alterPartition": async ({ changes, sId }) => await conn(sId).alterPartition(changes),

  "conn/applyChangesSql": async ({ changes, sId }) => await conn(sId).applyChangesSql(changes),
  "conn/applyChanges": async function ({ changes, tabId, sId }) {
    const result = await conn(sId).applyChanges(changes, tabId);
    bumpTransactionTimeout(sId, tabId);
    return result;
  },
  "conn/setTableDescription": async ({ table, description, schema, sId }) =>
    await conn(sId).setTableDescription(table, description, schema),
  "conn/setElementName": async ({ elementName, newElementName, typeOfElement, schema, sId }) =>
    await conn(sId).setElementName(elementName, newElementName, typeOfElement, schema),
  "conn/dropElement": async ({ elementName, typeOfElement, schema, sId }) =>
    await conn(sId).dropElement(elementName, typeOfElement, schema),
  "conn/truncateElement": async ({ elementName, typeOfElement, schema, sId }) =>
    await conn(sId).truncateElement(elementName, typeOfElement, schema),
  "conn/truncateAllTables": async ({ schema, sId }) => await conn(sId).truncateAllTables(schema),

  "conn/getTableLength": async ({ table, schema, database, sId }) =>
    await (conn(sId) as any).getTableLength(table, schema, database),
  "conn/selectTop": async ({ table, offset, limit, orderBy, filters, schema, selects, database, sId }) =>
    await (conn(sId) as any).selectTop(table, offset, limit, orderBy, filters, schema, selects, database),
  "conn/selectTopSql": async ({ table, offset, limit, orderBy, filters, schema, selects, sId }) =>
    await conn(sId).selectTopSql(table, offset, limit, orderBy, filters, schema, selects),
  // A cursor holds a live driver handle and can't cross the message port;
  // streaming consumers (export, backup) run inside the utility process.
  "conn/selectTopStream": async function ({ table, orderBy, filters, chunkSize, schema, sId }) {
    const { columns, totalRows } = await conn(sId).selectTopStream(table, orderBy, filters, chunkSize, schema);
    return { columns, totalRows };
  },
  "conn/queryStream": async function ({ query, chunkSize, sId }) {
    const { columns, totalRows } = await conn(sId).queryStream(query, chunkSize);
    return { columns, totalRows };
  },

  "conn/duplicateTable": async ({ tableName, duplicateTableName, schema, sId }) =>
    await conn(sId).duplicateTable(tableName, duplicateTableName, schema),
  "conn/duplicateTableSql": async ({ tableName, duplicateTableName, schema, sId }) =>
    await conn(sId).duplicateTableSql(tableName, duplicateTableName, schema),
  "conn/getInsertQuery": async ({ tableInsert, runAsUpsert, sId }) => await conn(sId).getInsertQuery(tableInsert, runAsUpsert),
  "conn/syncDatabase": async ({ sId }) => await conn(sId).syncDatabase(),
  "conn/getQueryForFilter": async ({ filter, sId }) => await conn(sId).getQueryForFilter(filter),
  "conn/getFilteredDataCount": async ({ table, schema, filter, sId }) => await conn(sId).getFilteredDataCount(table, schema, filter),

  "conn/azureCancelAuth": async function ({ sId }) {
    const st = state(sId);
    st?.connectionAbortController?.abort();
    if (st) st.connectionAbortController = null;
  },

  "conn/azureGetAccountName": async function ({ authId }) {
    if (_.isNil(authId)) return null;
    const cache = await TokenCache.findOneBy({ id: authId });
    return cache?.name ?? null;
  },

  "conn/azureSignOut": async function ({ config }) {
    if (isLocalWorkspace(config)) {
      if (!_.isNil(config.authId)) {
        await AzureAuthService.ssoSignOut(config.authId);
      }
      if (!_.isNil(config.id)) {
        const saved = await SavedConnection.findOneBy({ id: config.id });
        if (saved && !_.isNil(saved.authId)) {
          saved.authId = null;
          await saved.save();
        }
      }
      return;
    }

    if (_.isNil(config.id)) return;
    const used = await UsedConnection.findOneBy({ connectionId: config.id, workspaceId: config.workspaceId });
    if (!used || _.isNil(used.authId)) return;
    await AzureAuthService.ssoSignOut(used.authId);
    used.authId = null;
    await used.save();
  },

  "conn/reserveConnection": async ({ tabId, sId }) => await conn(sId).reserveConnection(tabId),
  "conn/releaseConnection": async function ({ tabId, sId }) {
    clearTransactionTimeout(sId, tabId);
    await conn(sId).releaseConnection(tabId);
  },
  "conn/startTransaction": async function ({ tabId, sId }) {
    await conn(sId).startTransaction(tabId);
    armTransactionTimeout(sId, tabId);
  },
  "conn/commitTransaction": async function ({ tabId, sId }) {
    clearTransactionTimeout(sId, tabId);
    await conn(sId).commitTransaction(tabId);
  },
  "conn/rollbackTransaction": async function ({ tabId, sId }) {
    clearTransactionTimeout(sId, tabId);
    await conn(sId).rollbackTransaction(tabId);
  },
  "conn/resetTransactionTimeout": async function ({ tabId, sId }) {
    if (state(sId)?.transactionTimeouts.has(tabId)) {
      armTransactionTimeout(sId, tabId);
    }
  },
};
