---
title: Linux
summary: "Como instalar Jazzy Studio en sistemas Linux"
---


Hay varias formas de instalar Jazzy Studio en sistemas Linux.

Arquitecturas soportadas: `x86-64` (la mayoria de laptops y computadoras de escritorio) y `ARM64` (Raspberry Pi).

!!! info "Se recomienda AppImage"
    Los AppImages proporcionan la experiencia mas consistente en todas las distribuciones de Linux.

## AppImage

!!! info "Ubuntu requiere bibliotecas Fuse"
    En Ubuntu necesitaras instalar libfuse para que funcione el AppImage. Asi es como:
    Ubuntu < 22.04 usa: `sudo apt-get install fuse libfuse2`
    Ubuntu >= 22.04 usa: `sudo apt install libfuse2`

Los AppImages se pueden descargar y ejecutar directamente en la mayoria de las distribuciones de Linux sin ningun tipo de instalacion. Esto es ideal si no tienes acceso root, pero aun quieres usar Jazzy Studio.

La distribucion AppImage de Jazzy Studio proporciona actualizaciones automaticas.

Descarga el ultimo AppImage desde la [pagina de releases en GitHub](https://github.com/godolatunji/Jazzy-Studio/releases/latest).

Si deseas integrar el AppImage en el shell de tu sistema (para que aparezca en tu menu de aplicaciones), puedes [instalar AppImageLauncher](https://github.com/TheAssassin/AppImageLauncher/releases/latest).

## DEB

Los paquetes DEB para Debian y Ubuntu 22.04+ se adjuntan a cada version, tanto para sistemas x86_64 como ARM64.

Descarga el archivo `.deb` de tu arquitectura desde [la ultima version](https://github.com/godolatunji/Jazzy-Studio/releases/latest) e instalalo:

```bash
sudo apt install ./<archivo-descargado>.deb
```

No hay un repositorio apt, asi que descarga e instala cada nueva version de la misma forma.

## RPM

Los paquetes RPM se adjuntan a cada version, tanto para sistemas x86_64 como ARM64.

Descarga el archivo `.rpm` de tu arquitectura desde [la ultima version](https://github.com/godolatunji/Jazzy-Studio/releases/latest) e instalalo:

```bash
sudo dnf install ./<archivo-descargado>.rpm
# o, en sistemas antiguos
sudo yum install ./<archivo-descargado>.rpm
```

No hay un repositorio yum/dnf, asi que descarga e instala cada nueva version de la misma forma.

## Arch Linux (y derivados)

Los paquetes Pacman estan disponibles tanto para sistemas x86_64 como ARM64. Descargalos desde [la ultima version](https://github.com/godolatunji/Jazzy-Studio/releases/latest) e instalalos como paquetes locales:

```bash
sudo pacman -U ./<archivo-descargado>.pacman
```

## Flatpak

Los archivos Flatpak (.flatpak) se proporcionan por separado tanto para sistemas x86_64 como ARM64. Descargalos desde [la ultima version](https://github.com/godolatunji/Jazzy-Studio/releases/latest) e instalalos con:

```bash
flatpak install --user ./<archivo-descargado>.flatpak
```

## Snap

Los archivos Snap (.snap) se adjuntan a cada version. No se publican en la Snap Store, asi que instala el archivo descargado con `--dangerous`:

```bash
sudo snap install --dangerous ./<archivo-descargado>.snap
```

!!! warning
    Algunas funciones no estan disponibles en la version Snap de Jazzy Studio debido al modelo de seguridad de los paquetes Snap.

### Problemas de renderizado de fuentes

Hay algunos problemas de renderizado de fuentes con Snaps en la ultima version de Gnome con la version `snap` de Jazzy Studio. Esto solo es realmente visible en la pantalla de seleccion de archivos. [El issue de Snapcraft](https://forum.snapcraft.io/t/snapped-app-not-loading-fonts-on-fedora-and-arch/12484/66) da seguimiento al problema.

Si ves algo como esto, usa la version [AppImage](#appimage).



![Problemas de renderizado de fuentes con el paquete snap](../assets/images/linux-4.png)
Problemas de renderizado de fuentes en Gnome 3.38+ con el paquete snap
{: .text-muted .small .text-center }


### Acceso a claves SSH para Snap
Debido al modelo de seguridad de Snap, necesitas habilitar manualmente el acceso al directorio .ssh si deseas usar tuneles SSH.
Ejecuta `sudo snap connect jazzy-studio:ssh-keys :ssh-keys` (usa el nombre del snap que muestra `snap list` si es distinto).

- **Agente SSH**: Los Snaps no tienen forma de acceder a tu agente SSH, por lo que si necesitas usar el agente SSH, usa la version `deb` o `AppImage` de la aplicacion.

## Soporte de Wayland (incluyendo escalado fraccional)

Jazzy Studio es totalmente compatible con Wayland (probado solo en Gnome) con escalado fraccional tambien.

Si experimentas una interfaz de aplicacion borrosa usando el modo Wayland y escalado fraccional, habilita el modo nativo de Wayland a continuacion.

Sin embargo, el modo nativo de Wayland no esta habilitado por defecto debido a los problemas con los controladores de Nvidia y los renderizadores de Wayland .

Para habilitar el modo nativo de Wayland, crea un archivo `~/.config/bks-flags.conf`. Esta idea esta copiada de la [implementacion AUR de code-flags para VSCode en el wrapper visual-studio-code-bin](https://aur.archlinux.org/cgit/aur.git/commit/?h=visual-studio-code-bin&id=a0595836467bb205fcabb7e6d44ad7da82b29ed2).


### Habilitando soporte de Wayland

1. Crea ~/.config/bks-flags.conf
2. Agrega flags para habilitar el soporte de Wayland

```bash
# crear el archivo
touch ~/.config/bks-flags.conf
```

```bash
# agregar los flags
echo "--ozone-platform-hint=auto" >> ~/.config/bks-flags.conf
echo "--enable-features=UseOzonePlatform" >> ~/.config/bks-flags.conf
```
