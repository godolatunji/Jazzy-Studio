import rawLog from "@bksLogger";
import { IDbConnectionServer } from "@/lib/db/backendTypes";
import { IDbConnectionPublicServer } from "@/lib/db/serverTypes";
import { IDbConnectionDatabase, IDbConnectionServerConfig } from "@/lib/db/types";
import { BasicDatabaseClient } from "@/lib/db/clients/BasicDatabaseClient";
import { createClient } from "./client";

const log = rawLog.scope("db/server");

// SurrealDB addresses a database as `namespace::database` (see the store's
// changeDatabase action). Every other engine uses the name as given.
function buildDatabase(config: IDbConnectionServerConfig, dbName: string): IDbConnectionDatabase {
  let database = dbName;
  let namespace: string = null;

  if (config.client === "surrealdb") {
    namespace = config.surrealDbOptions?.namespace ?? null;
    if (dbName && dbName.includes("::")) {
      const idx = dbName.indexOf("::");
      namespace = dbName.slice(0, idx) || namespace;
      database = dbName.slice(idx + 2);
    }
  }

  return {
    database,
    namespace,
    connected: false,
    connecting: false,
  };
}

/**
 * A server holds the shared configuration (and SSH tunnel) for one saved
 * connection, plus one client per database opened against it.
 */
export function createServer(config: IDbConnectionServerConfig): IDbConnectionPublicServer {
  if (!config) {
    throw new Error("Missing server configuration");
  }

  if (!config.client) {
    throw new Error("Missing server client type");
  }

  const server: IDbConnectionServer = {
    db: {},
    sshTunnel: null,
    config,
  };

  const clients = () => server.db as unknown as Record<string, BasicDatabaseClient<any, any>>;

  function keyFor(dbName?: string): string {
    return dbName ?? "";
  }

  async function closeAll() {
    const entries = Object.entries(clients());
    for (const [name, client] of entries) {
      try {
        await client.disconnect();
      } catch (err) {
        log.warn(`Error disconnecting ${name}`, err);
      }
      delete server.db[name];
    }
    if (server.sshTunnel) {
      try {
        await server.sshTunnel.connection.shutdown();
      } catch (err) {
        log.warn("Error shutting down ssh tunnel", err);
      }
      server.sshTunnel = null;
    }
  }

  const publicServer: IDbConnectionPublicServer = {
    db(dbName: string) {
      return clients()[keyFor(dbName)];
    },

    disconnect() {
      closeAll().catch((err) => log.error("Error closing server", err));
    },

    end() {
      closeAll().catch((err) => log.error("Error closing server", err));
    },

    destroyConnection(dbName?: string) {
      const key = keyFor(dbName);
      const client = clients()[key];
      if (!client) return;
      delete server.db[key];
      client.disconnect().catch((err) => log.warn(`Error disconnecting ${key}`, err));
    },

    createConnection(dbName?: string, _cryptoSecret?: string) {
      const key = keyFor(dbName);
      const existing = clients()[key];
      if (existing) {
        return existing;
      }

      const database = buildDatabase(config, dbName);
      const client = createClient(server, database);
      server.db[key] = client;
      return client;
    },

    async versionString() {
      const first = Object.values(clients())[0];
      if (!first) return null;
      return await first.versionString();
    },

    getServerConfig() {
      return config;
    },
  };

  return publicServer;
}

export default createServer;
