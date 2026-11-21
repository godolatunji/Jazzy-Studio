---
title: MacOS (M1 e Intel)
summary: "Como instalar Jazzy Studio en MacOS. Jazzy Studio es compatible con procesadores Intel y M1."
---


## Descargar desde GitHub
Para instalar Jazzy Studio, descarga el archivo instalador `dmg` desde la [pagina de releases en GitHub](https://github.com/godolatunji/Jazzy-Studio/releases/latest), luego arrastra la aplicacion Jazzy Studio a tu carpeta de aplicaciones.

Ten en cuenta que, por defecto, MacOS te impedira instalar aplicaciones distribuidas por terceros (fuera de la Mac App Store). Para habilitar esto, navega a `Configuracion -> Seguridad y privacidad`, y habilita `App Store y desarrolladores identificados`:

## Apple Silicon vs Intel

Los instaladores de Jazzy Studio estan disponibles tanto para Macs con Intel como con Apple Silicon. Elige el instalador que corresponde a tu Mac al descargar desde la pagina de releases: los archivos para Apple Silicon incluyen `arm64` en su nombre.

!!! warning "Las bibliotecas de Oracle Database no son compatibles con Apple Silicon"
    Las bibliotecas y paquetes de Oracle Database **aun no** estan disponibles para Apple Silicon. Por lo tanto, si deseas conectar Jazzy Studio a tu Oracle Database, debes instalar la version Intel de Jazzy Studio y [ejecutarla en Rosetta 2](https://support.apple.com/en-us/HT211861)


### Elige tu arquitectura
Al descargar Jazzy Studio, asegurate de elegir la version que coincida con la arquitectura de tu MacOS.
