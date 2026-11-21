# Jazzy Studio

The first release of Jazzy Studio, a fork of the Beekeeper Studio community edition.

## What's different from Beekeeper Studio

- **Every feature is free.** There are no licenses, trials or paid tiers. Features that
  were paid upstream have been rebuilt as GPLv3 code, including:
  - drivers for Oracle, Snowflake, DuckDB, LibSQL / Turso, ClickHouse, Trino, Firebird,
    SQL Anywhere, MongoDB, Cassandra, ScyllaDB, DynamoDB and SurrealDB;
  - import from CSV, JSON, JSON Lines and Excel;
  - multi-table export, and backup and restore.
- **No hosted services.** Nothing in the app talks to Beekeeper Studio's servers. Cloud
  Workspaces aren't included. Azure Entra ID browser sign-in uses a local redirect
  instead of a relay server.
- **New name, icon and data folder.** Settings and saved connections live in a
  `jazzy-studio` folder, so Jazzy Studio and Beekeeper Studio can be installed side by side.

Report bugs at https://github.com/godolatunji/Jazzy-Studio/issues.
