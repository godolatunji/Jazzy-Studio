---
title: Data Storage Location
summary: "Where Jazzy Studio stores your SQL queries and connections when you save them."
---

When you save connections and SQL queries in Jazzy Studio they are persisted to a SQLite database in the application configuration directory.

## Database Location

The database is named `app.db` and is stored in the `userData` folder which the operating system provides for Jazzy Studio to store settings and preferences.

### UserData directory locations:

- Windows: `<User Directory>\AppData\Roaming\jazzy-studio`
- MacOS: `~/Library/Application Support/Jazzy Studio`
    - Note: The ~/Library directory is typically hidden in Finder. However, you can use Go -> Go to Folder to open this directory.
- Linux: `~/.config/jazzy-studio`

## Access the Jazzy Studio Database....From Jazzy Studio

If you navigate to `Help -> Add Jazzy Studio's Database` the app will add a new database connection for you to use - Jazzy Studio's database itself.

You can use this connection to explore your saved data, export SQL queries, or do whatever you need.
