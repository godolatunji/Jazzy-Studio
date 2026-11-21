import rawLog from "@bksLogger";
import { IDbConnectionServer } from "../backendTypes";
import { IDbConnectionDatabase } from "../types";
import { CassandraClient } from "./cassandra";

const log = rawLog.scope("scylladb");

/**
 * ScyllaDB speaks CQL and exposes the same `system_schema` tables as
 * Cassandra, so it reuses the Cassandra client. The only difference is where
 * the server version lives.
 */
export class ScyllaDBClient extends CassandraClient {
  constructor(server: IDbConnectionServer, database: IDbConnectionDatabase) {
    super(server, database);
  }

  async versionString(): Promise<string> {
    try {
      // system.local reports the Cassandra version Scylla is compatible with
      const result = await this.client.execute("SELECT version FROM system.versions WHERE key = 'local'");
      const version = result.rows?.[0]?.version;
      if (version) return version;
    } catch (e) {
      log.debug("system.versions is not available, falling back to system.local", e);
    }
    return await super.versionString();
  }
}
