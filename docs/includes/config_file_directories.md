!!! note "Configuration File Locations"

    Jazzy Studio looks for specific files in specific locations. This is not configurable. Note that the user and admin files have different names

    === "MacOS"
        | Config | Location |
        | ---- | ------ |
        | User | ~/Library/Application Support/jazzy-studio/user.config.ini |
        | Admin | /Library/Application Support/jazzy-studio/system.config.ini |

    === "Linux"
        | Config | Location |
        | ---- | ----- |
        | User | ~/.config/jazzy-studio/user.config.ini |
        | Admin | /etc/jazzy-studio/system.config.ini |

    === "Windows"
        | Config | Location |
        | ---- | ----- |
        | User | %APPDATA%\jazzy-studio\user.config.ini |
        | Admin | C:\ProgramData\jazzy-studio\system.config.ini |

    === "Local Development"

        Put a `local.config.ini` in the root of the Jazzy Studio project directory. This is used only during app development and takes the place of both user and admin files.