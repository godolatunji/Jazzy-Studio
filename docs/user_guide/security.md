---
title: Security & Privacy
summary: Configuration and features to give you more control of your Jazzy Studio install
icon: material/security
---

## Security Approach

Jazzy Studio is a **desktop application** with no cloud service behind it. Your data stays between your machine and your databases.

- **Database credentials** are stored locally on your device and are never sent anywhere else.
- **SQL queries** run directly from your machine to your database.
- **Query results** are fetched directly to your device and are not processed or stored by any third party.
- **No account or sign-in** is needed, and no feature depends on a remote server run by the project.

---

## Security Features

Jazzy Studio offers several features designed to help you manage the privacy of your session, secure your environment, or enforce security settings for all users.


## Security Settings

Jazzy Studio has several security settings

{% ini-include section="security" %}

### PIN Lock Mode

Enabling PIN lock mode requires any Jazzy Studio user to enter a pin code before connecting to a database. Combine this setting with auto disconnect for extra security.

!!! warning "Don't forget your PIN"
    If you forget your PIN, the only way to recover it is by deleting your local installation, or disabling PIN mode entirely.

#### Reset Steps (if you forget your pin)

1. **Close Jazzy Studio completely**

2. **Delete the application data directory**:
   - **Windows**: `%APPDATA%\jazzy-studio\`
   - **macOS**: `~/Library/Application Support/jazzy-studio/`
   - **Linux**: `~/.config/jazzy-studio/`

3. **Restart Jazzy Studio** - it will start fresh with default settings


### SSH Config Match Rules

When connecting over an SSH tunnel, Jazzy Studio reads `~/.ssh/config` the same way `ssh` does, including `Match` blocks. `Match exec` decides whether a block applies by running an arbitrary command, so a config you don't fully control could execute commands when you connect.

Jazzy Studio already ignores `~/.ssh/config` entirely unless it is owned by you and is not writable by group or other users. To additionally skip `Match exec` sections, set `disableSshConfigMatchExec = true` in the `[security]` section of your config file. `Host` blocks and non-exec `Match` rules (`Match host`, `Match user`, etc.) are still applied — only `Match exec` is skipped.

### Enterprise Security Recommendations

To enforce security settings on all Jazzy Studio users you can deploy an administrator configuration file (`system.config.ini`) (see [Configuration docs](./configuration.md) for reference)

1. Create an ini file
2. enable `lockMode = pin`.
3. Enable all 3 auto-disconnect options with reasonable timeouts
4. Deploy this config file to the 'administrator configuration' location for your OS (see above)

This forces all users to set a PIN on first load of the app, requires pin entry when connecting to a database, and disconnects users when their system is locked, suspended, or idle.


## Privacy Mode

Jazzy Studio provides a Privacy Mode that hides sensitive data when you're sharing your screen, so you can keep private information private.

Go to View in the app menu and select the option to "Toggle Privacy Mode".

![image](../assets/images/privacy/privacy-mode-menu.png)

### What Gets Hidden?

Privacy Mode hides some fields that might be considered as sensitive:
- Host / Port / DB in Saved Connections
- Pop-up with the full URL on Hover
- Host / Port / DB in Connection Settings
- URL when hovering over the DB name after connecting

| Hidden Host / Port / DB in Saved Connections | The pop-up with the full URL on Hover |
|-|-|
|![image](../assets/images/privacy/privacy-mode-3.png) | ![image](../assets/images/privacy/privacy-mode-4.png)|
| Fig.3 - Hidden Feature 1 | Fig.4 - Hidden Feature 2 |

| Host / Port / DB in Connection Settings |  URL when hovering over the DB name after connecting |
| - | - |
|![image](../assets/images/privacy/privacy-mode-5.png) | ![image](../assets/images/privacy/privacy-mode-6.png) |
| Fig.5 - Hidden Feature 3 | Fig.6 - Hidden Feature 4 |


