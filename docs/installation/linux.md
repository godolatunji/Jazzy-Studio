---
title: Linux
summary: "How to install Jazzy Studio on Linux systems"
---


There are several ways to install Jazzy Studio on Linux systems.

Supported Architectures: `x86-64` (most laptops and desktops) and `ARM64` (Raspberry Pi).

!!! info "AppImage is recommended"
    AppImages provide the most consistent experience across all Linux distributions.

## AppImage

!!! info "Ubuntu requires Fuse Libraries"
    In Ubuntu you will need to install libfuse for the AppImage to work. Here's how:
    Ubuntu < 22.04 use: `sudo apt-get install fuse libfuse2`
    Ubuntu >= 22.04 use: `sudo apt install libfuse2`

AppImages can be downloaded and run directly on most Linux distributions without any sort of installation. This is great if you don't have root access, but still want to use Jazzy Studio.

The AppImage distribution of Jazzy Studio provides automatic updates.

Download the latest AppImage from the [GitHub releases page](https://github.com/godolatunji/Jazzy-Studio/releases/latest).

If you want to integrate the AppImage into your system shell (so it appears in your Application menu), [install AppImageLauncher](https://github.com/TheAssassin/AppImageLauncher/releases/latest).

## DEB

DEB packages for Debian and Ubuntu 22.04+ are attached to each release, for both x86_64 and ARM64 systems.

Download the `.deb` file for your architecture from [the latest release](https://github.com/godolatunji/Jazzy-Studio/releases/latest), then install it:

```bash
sudo apt install ./<downloaded-file>.deb
```

There is no apt repository, so download and install each new release the same way.

## RPM

RPM packages are attached to each release, for both x86_64 and ARM64 systems.

Download the `.rpm` file for your architecture from [the latest release](https://github.com/godolatunji/Jazzy-Studio/releases/latest), then install it:

```bash
sudo dnf install ./<downloaded-file>.rpm
# or, on legacy systems
sudo yum install ./<downloaded-file>.rpm
```

There is no yum/dnf repository, so download and install each new release the same way.

## Arch Linux (and derivatives)

Pacman packages are provided for both x86_64 and ARM64 systems. Download them from [the latest release](https://github.com/godolatunji/Jazzy-Studio/releases/latest) and install them as local packages:

```bash
sudo pacman -U ./<downloaded-file>.pacman
```

## Flatpak

Flatpak (.flatpak) files are provided separately for both x86_64 and ARM64 systems. Download them from [the latest release](https://github.com/godolatunji/Jazzy-Studio/releases/latest), then install with:

```bash
flatpak install --user ./<downloaded-file>.flatpak
```

!!! note "SQLite file access"
    Flatpak sandboxes file access by default. If you need to open SQLite databases outside the sandbox, grant filesystem access with:
    ```bash
    sudo flatpak override io.github.godolatunji.jazzystudio --filesystem=host
    ```
    Replace `io.github.godolatunji.jazzystudio` with the app ID shown by `flatpak list` if it differs.
    See [Troubleshooting](../support/troubleshooting.md#i-get-permission-denied-or-unable-to-open-database-file-when-trying-to-access-a-sqlite-database) for more details.

## Snap

Snap (.snap) files are attached to each release. They aren't published to the Snap Store, so install the downloaded file with `--dangerous`:

```bash
sudo snap install --dangerous ./<downloaded-file>.snap
```

!!! warning
    Some features are unavailable in the Snap version of Jazzy Studio due to the security model of Snap packages.

### Font Rendering Issues

There are some font-rendering issues with Snaps on the latest version of Gnome with the `snap` version of Jazzy Studio. This is only really visible in the file-select screen. [The upstream Snapcraft issue](https://forum.snapcraft.io/t/snapped-app-not-loading-fonts-on-fedora-and-arch/12484/66) tracks it.

If you see something like this, use the [AppImage](#appimage) version instead.



![Font rendering issues with the snap package](../assets/images/linux-4.png)
Font rendering issues in Gnome 3.38+ with the snap package
{: .text-muted .small .text-center }


### SSH Key Access For The Snap
Due to the Snap security model, you need to manually enable access to the .ssh directory if you want to use SSH tunneling.
Run `sudo snap connect jazzy-studio:ssh-keys :ssh-keys` (use the snap name shown by `snap list` if it differs).

- **SSH Agent**: Snaps have no way to access your SSH Agent, so if you need to use the SSH agent, use the `deb` or `AppImage` version of the app.

## Wayland support (including fractional scaling)

Jazzy Studio fully supports Wayland (tested on Gnome only) with fractional scaling too.

If you are experiencing a blurry app UI using Wayland mode and fractional scaling -- enable native wayland mode below.

Wayland native mode is not enabled by default due to issues with Nvidia drivers and Wayland renderers.

To enable wayland native mode create a `~/.config/bks-flags.conf` file. This idea is copied from the [AUR implementation of code-flags for VSCode in the visual-studio-code-bin wrapper](https://aur.archlinux.org/cgit/aur.git/commit/?h=visual-studio-code-bin&id=a0595836467bb205fcabb7e6d44ad7da82b29ed2).


### Enabling Wayland support

1. Create ~/.config/bks-flags.conf
2. Add flags to enable wayland support

```bash
# create the file
touch ~/.config/bks-flags.conf
```

```bash
# add the flags
echo "--ozone-platform-hint=auto" >> ~/.config/bks-flags.conf
echo "--enable-features=UseOzonePlatform" >> ~/.config/bks-flags.conf
```

### Fixing weird colors on Wayland

If you experience incorrect colors when using Wayland (e.g. oranges appearing yellow, greys looking almost black, overly bright whites, or poor text readability), this is caused by a [Chromium/Electron bug with the Wayland color management protocol](https://github.com/electron/electron/issues/49566).

To fix this, add the following flag to your `~/.config/bks-flags.conf` file:

```bash
echo "--disable-features=WaylandWpColorManagerV1" >> ~/.config/bks-flags.conf
```

Then restart Jazzy Studio for the change to take effect.
