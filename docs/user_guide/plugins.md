---
title: Plugins
summary: "Extend Jazzy Studio with powerful plugins that add new functionality and enhance your database workflow."
icon: material/puzzle
---

# Plugins

Plugins extend Jazzy Studio with additional functionality, bringing new tools and capabilities directly into your database workflow. Think of them as specialized add-ons that enhance what you can do with your data.

![Plugin Manager showing available plugins](../assets/images/plugin-manager-modal.png)

## What are Plugins?

Plugins are mini-applications that run inside Jazzy Studio to provide specialized functionality. They appear as new tabs or sidebar panels, integrating seamlessly with the rest of the interface.

Each plugin operates in its own secure environment while having access to your database connections and query capabilities through a controlled interface.

## Who Can Use Plugins?

Plugins are available to **all Jazzy Studio users**. Jazzy Studio has no paid tier, so no plugin is locked behind a subscription.

## Available Plugins

### AI Shell

**Included**

![AI Shell answering user's question](../assets/images/ai-shell.png)

The AI Shell plugin brings artificial intelligence directly into your database workflow. Ask questions about your data in plain English and get intelligent responses powered by AI.

The AI Shell appears as a new tab type that you can open alongside your regular query tabs, with a built-in result viewer for any queries it runs.

## Installing Plugins

1. Go to Tools > Manage Plugins
2. Find the plugin you want to install
3. Click **Install**

## Updating Plugins

Jazzy Studio automatically checks for plugin updates everytime you start the application. When updates are available, Jazzy Studio will automatically download and install them. Or you can disable this behaviour by:

1. Go to Tools > Manage Plugins
2. Find the plugin
3. Uncheck **Auto-update**

## Uninstalling Plugins

1. Go to Tools > Manage Plugins
2. Find the plugin
3. Click **Uninstall**

## Installing a Specific Plugin Version

Sometimes you might need a specific plugin version - maybe the latest plugin requires a newer Jazzy Studio version than you have, you can't update the app for some reason, or you need to downgrade to an older plugin version. Here's how to manually install any plugin version:

1. **Disable auto-update first**
    - Go to Tools > Manage Plugins
    - Find the plugin you want to install a specific version of
    - Uncheck **Auto-update** (this prevents Jazzy Studio from updating it back to the latest version)

2. **Find the plugin in Plugin Manager**
    - Go to Tools > Manage Plugins
    - Find your plugin and click the **GitHub link**

3. **Navigate to releases**
    - Go to the **Releases** page on GitHub
    - Browse available versions

4. **Check version compatibility**
    - Click on a release to see its assets
    - Look for `manifest.json` in the release notes or assets
    - Check the `minAppVersion` field to ensure compatibility with your Jazzy Studio version
    - Note the plugin `id` from the manifest

5. **Download the plugin**
    - Download the ZIP file (e.g., `bks-ai-shell-1.2.0.zip`, not the source code archive)

6. **Install manually**
    - Navigate to your plugins directory:

        === "Linux"
            ```bash
            ~/.config/jazzy-studio/plugins/
            ```

        === "macOS"
            ```bash
            ~/Library/Application Support/jazzy-studio/plugins/
            ```

        === "Windows"
            ```
            %APPDATA%\jazzy-studio\plugins\
            ```

        === "Portable"
            ```bash
            /path/to/jazzy-studio/jazzy_studio_data/plugins/
            ```

    - Find the existing plugin folder and delete it
    - Create a new folder with the same plugin ID
    - Extract the downloaded ZIP file contents into this new folder

7. **Restart Jazzy Studio**

    The specific plugin version should now be installed and ready to use.

## Disabling Plugins

Plugins can be disabled in a variety of ways. By default, all registries are disabled (Official, Commmunity, Custom, and Unlisted). Disabling a registry means that all loading processes for that registry are skipped, and any plugins from that registry that are already installed are automatically disabled. There are controls in the browse section of the plugin modal to control these values, but they can also be manually set in the [ini config](./configuration.md). This is an excerpt from the default configuration:

```ini
[pluginSystem]
; Disable plugin system entirely
disabled = false

; Disabled all official plugin functionality (installing, fetching the plugin list from
; the registry, and load). These plugins can be found at https://github.com/beekeeper-studio/
; beekeeper-studio-plugins/blob/main/plugins.json
officialDisabled = true

; Disable all community plugin functionality (installing, fetching the plugin list from the
; registry, and loading). These plugins can be found at https://github.com/beekeeper-studio/
; beekeeper-studio-plugins/blob/main/community-plugins.json
communityDisabled = true

; Disable third party registries, these are configured below via the [pluginSystem.registries] sections
thirdPartyRegistriesDisabled = true

; Disable unlisted plugin loading, these are plugins that are manually added to the
; plugin directory
unlistedDisabled = true
```

You can also explicitly disable a specific plugin by its id. In the ini config file:
```ini
; The plugin id can be found in the plugin's manifest.json, found in its repo or in the registry
[plugin.plugin-id]
disabled = true
```

## Custom Registries

Custom registries allow you to distribute as many plugins as you'd like to your team. Once set up, any plugins in your registry will show up in the plugin browse section. Here's how you can set up a custom registry:

1. **Create your registry**
    - Create a GitHub repository. Visibility doesn't matter, for a private registry, configure a GitHub token later (step 3).
    - Add a JSON file, name it what you want, for example `plugins.json`
    - Add your plugins to that file, you can check out the format from the community registry [here](https://github.com/beekeeper-studio/beekeeper-studio-plugins/blob/main/community-plugins.json). Each plugin needs an `id`, `name`, `author`, `description`, and `repo`.

2. **Add the registry to the app**

    - In your [config](./configuration.md) add a section for your registry
```ini
; Replace custom-name with the name of your repo, this is only used internally and must be unique
[pluginSystem.registries.custom-name]
; The owner of the github repo
owner = owner-name
; The repository name
repo = repository-name
; The name of the file you created above
file = plugins.json
```

    !!! tip
        For fleet deployments, use the `system.config.ini` to configure this for every machine. User configs are overriden by those settings.

3. **Enable custom registries**
    - In your [config](./configuration.md), make sure `pluginSystem.thirdPartyRegistriesDisabled` is `false`.
    - You can also enable this by toggling custom registries in the plugin browse section, you may have to expand the settings at the top.
    - If your registry is in a private repo, ensure you've added a GitHub token with the correct access. This also increases your rate-limit with GitHub, so if you've been having issues with that, configuring this might help
    ![Plugin manager showing enabled custom registries and a GitHub token](../assets/images/plugin-registries-enabled.png)

4. **Install your plugins**
    - You can now install plugins from your own registry! These will be marked as `Custom` in the install UI.
    ![Plugin manager showing a custom plugin in the browse section](../assets/images/plugin-custom.png)

## Feature Requests

Have ideas for new plugins or features?

-   Submit feature requests on the [GitHub repository](https://github.com/godolatunji/Jazzy-Studio/issues)
-   Email [godolatunji@gmail.com](mailto:godolatunji@gmail.com)

!!! tip
    Interested in developing your own plugins? Check out the [Plugin Development documentation](../plugin_development/index.md) to get started!
