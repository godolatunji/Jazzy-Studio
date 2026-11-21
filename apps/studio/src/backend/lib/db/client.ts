import { IDbConnectionServer } from "@/lib/db/backendTypes";
import { ConnectionType, IDbConnectionDatabase } from "@/lib/db/types";
import { BasicDatabaseClient } from "@/lib/db/clients/BasicDatabaseClient";

import { PostgresClient } from "@/lib/db/clients/postgresql";
import { GreengageClient } from "@/lib/db/clients/greengage";
import { RedshiftClient } from "@/lib/db/clients/redshift";
import { CockroachClient } from "@/lib/db/clients/cockroach";
import { MysqlClient } from "@/lib/db/clients/mysql";
import { MariaDBClient } from "@/lib/db/clients/mariadb";
import { TiDBClient } from "@/lib/db/clients/tidb";
import { StarRocksClient } from "@/lib/db/clients/starrocks";
import { BedrockClient } from "@/lib/db/clients/bedrock";
import { SqliteClient } from "@/lib/db/clients/sqlite";
import { SQLServerClient } from "@/lib/db/clients/sqlserver";
import { BigQueryClient } from "@/lib/db/clients/bigquery";
import { RedisClient } from "@/lib/db/clients/redis";

import { OracleClient } from "@/lib/db/clients/oracle";
import { FirebirdClient } from "@/lib/db/clients/firebird";
import { SqlAnywhereClient } from "@/lib/db/clients/sqlanywhere";
import { SnowflakeClient } from "@/lib/db/clients/snowflake";
import { DuckDBClient } from "@/lib/db/clients/duckdb";
import { LibSQLClient } from "@/lib/db/clients/libsql";
import { ClickHouseClient } from "@/lib/db/clients/clickhouse";
import { TrinoClient } from "@/lib/db/clients/trino";
import { MongoDBClient } from "@/lib/db/clients/mongodb";
import { CassandraClient } from "@/lib/db/clients/cassandra";
import { ScyllaDBClient } from "@/lib/db/clients/scylladb";
import { DynamoDBClient } from "@/lib/db/clients/dynamodb";
import { SurrealDBClient } from "@/lib/db/clients/surrealdb";

export type DatabaseClientConstructor = new (
  server: IDbConnectionServer,
  database: IDbConnectionDatabase
) => BasicDatabaseClient<any, any>;

/**
 * Every connection type the app knows about, mapped to the client class that
 * talks to it. `satisfies` keeps this in step with `DatabaseTypes`: adding a
 * type there without a client here is a compile error.
 */
export const clients = {
  postgresql: PostgresClient,
  greengage: GreengageClient,
  redshift: RedshiftClient,
  cockroachdb: CockroachClient,
  mysql: MysqlClient,
  mariadb: MariaDBClient,
  tidb: TiDBClient,
  starrocks: StarRocksClient,
  bedrock: BedrockClient,
  sqlite: SqliteClient,
  sqlserver: SQLServerClient,
  bigquery: BigQueryClient,
  redis: RedisClient,
  oracle: OracleClient,
  firebird: FirebirdClient,
  sqlanywhere: SqlAnywhereClient,
  snowflake: SnowflakeClient,
  duckdb: DuckDBClient,
  libsql: LibSQLClient,
  clickhouse: ClickHouseClient,
  trino: TrinoClient,
  mongodb: MongoDBClient,
  cassandra: CassandraClient,
  scylladb: ScyllaDBClient,
  dynamodb: DynamoDBClient,
  surrealdb: SurrealDBClient,
} satisfies Record<ConnectionType, unknown>;

export function findClientClass(connectionType: ConnectionType | string): DatabaseClientConstructor | undefined {
  return clients[connectionType as ConnectionType] as unknown as DatabaseClientConstructor | undefined;
}

export function createClient(server: IDbConnectionServer, database: IDbConnectionDatabase): BasicDatabaseClient<any, any> {
  const connectionType = server.config.client;
  const ClientClass = findClientClass(connectionType);
  if (!ClientClass) {
    throw new Error(`Unsupported connection type: ${connectionType}`);
  }
  return new ClientClass(server, database);
}

export default createClient;
