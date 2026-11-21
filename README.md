<p align="center">
  <img src="branding/jazzy-studio-logo.png" alt="Jazzy Studio" width="560">
</p>

<p align="center">
  A cross-platform SQL editor and database manager for Linux, macOS and Windows.<br>
  Free and open source under the GPLv3, with every feature included.
</p>

---

## About this fork

Jazzy Studio is a fork of [Beekeeper Studio](https://github.com/beekeeper-studio/beekeeper-studio),
built from its GPLv3 community edition.

- The commercial, source-available code that ships with Beekeeper Studio has been
  removed. The features it provided are rebuilt here as new GPLv3 code.
- There are no licenses, trials, paid tiers or upgrade prompts. Every feature is
  available to everyone.
- Nothing in the app depends on Beekeeper Studio's servers. Cloud Workspaces,
  which need a hosted service, aren't part of this fork.

Jazzy Studio isn't affiliated with or endorsed by Beekeeper Studio. "Beekeeper
Studio" and its logos are trademarks of their owner and are used here only to
describe where this project came from.

## Features

- **SQL editor**: syntax highlighting, autocomplete, formatting, multiple tabs,
  saved queries in folders, query history, manual transactions, Vim keymap.
- **Data browser**: spreadsheet-style table view with filtering, sorting and inline
  editing; changes are staged before they're applied and can be copied as SQL.
- **Editable query results** and a **JSON row sidebar**.
- **Table designer**: create and alter tables, indexes, foreign keys and relations
  without writing DDL.
- **ER diagrams** drawn from your schema.
- **Import** from CSV, JSON, JSON Lines and Excel.
- **Export** tables, whole schemas or query results to CSV, JSON, SQL, Markdown and Excel.
- **Backup and restore** with your database's native tools.
- **SQL AI shell** that runs with your own model API key.
- **SSH tunnels, SSL**, AWS IAM, Azure Entra ID and Kerberos authentication.
- **Plugins and themes**, compatible with the Beekeeper Studio plugin SDK.

### Supported databases

PostgreSQL, MySQL, MariaDB, SQLite, SQL Server, Oracle, CockroachDB, Amazon Redshift,
BigQuery, ClickHouse, DuckDB, LibSQL / Turso, Firebird, Snowflake, Trino, MongoDB,
Cassandra, ScyllaDB, DynamoDB, SurrealDB, Redis, SQL Anywhere, TiDB, StarRocks,
GreengageDB and Bedrock.

## Getting started

Prebuilt downloads will be published on the
[releases page](https://github.com/godolatunji/Jazzy-Studio/releases). Until then,
build from source.

### Build from source

Requirements: Node 24 and pnpm (versions pinned in `mise.toml`; `mise install` sets
them up).

```bash
git clone https://github.com/godolatunji/Jazzy-Studio.git
cd Jazzy-Studio
pnpm install

pnpm bks:dev          # run in development mode with hot reload
pnpm bks:build        # production build
```

To package an installer for your platform:

```bash
cd apps/studio
pnpm run electron:build
```

### Tests

```bash
pnpm test:unit            # unit tests
pnpm test:integration     # integration tests (most need Docker)
pnpm test:e2e             # end-to-end tests (Playwright)
```

## Project layout

| Path | Contents |
| ---- | -------- |
| `apps/studio` | The Electron app: Vue 2.7 renderer, main process, utility process |
| `apps/studio/src/entrypoints` | Main, preload, renderer and utility entry points |
| `apps/studio/src/lib/db/clients` | Database clients |
| `apps/studio/src/backend` | Connection, import, export and backup handlers |
| `apps/ui-kit` | Shared UI component library |
| `docs` | Documentation site (MkDocs) |
| `branding` | Logo and icon sources |

## Contributing

Issues and pull requests are welcome on
[GitHub](https://github.com/godolatunji/Jazzy-Studio/issues). See
[CONTRIBUTING.md](CONTRIBUTING.md).

## Support

- Bugs and feature requests: [GitHub issues](https://github.com/godolatunji/Jazzy-Studio/issues)
- Email: [godolatunji@gmail.com](mailto:godolatunji@gmail.com)

## License

Jazzy Studio is free software, licensed under the
[GNU General Public License v3.0 or later](LICENSE). The UI kit in `apps/ui-kit` is
licensed under the [AGPL-3.0](apps/ui-kit/LICENSE).

It's based on Beekeeper Studio's community edition, copyright Beekeeper Studio and its
contributors, which is also licensed under the GPLv3. Beekeeper Studio itself
includes code from [Sqlectron](https://github.com/sqlectron/sqlectron-core), used under
the MIT license. Third-party assets bundled with the app are credited in
[ATTRIBUTIONS.md](ATTRIBUTIONS.md).

### Sqlectron license

```
Copyright (c) 2015 The SQLECTRON Team

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE
LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```
