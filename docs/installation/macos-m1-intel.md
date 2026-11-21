---
title: MacOS (M1 & Intel)
summary: "How to install Jazzy Studio on MacOS. Jazzy Studio supports both Intel and M1 processors."
---


## Download From GitHub
To install Jazzy Studio download the `dmg` installer file from the [GitHub releases page](https://github.com/godolatunji/Jazzy-Studio/releases/latest), then drag the Jazzy Studio application into your application drawer.

Note that by default MacOS will prevent you from installing third-party distributed apps (through the Mac app store). To enable this, navigate to `Settings -> Security and Privacy`, and enable `App Store and Identified Developers`:

## Apple Silicon vs Intel

Jazzy Studio installers are available for both Intel and Apple silicon Macs. Choose the installer that matches your Mac when downloading from the releases page: Apple silicon files have `arm64` in their name.

!!! warning "Oracle Database Libraries Do Not Support Apple Silicon"
    Oracle Database libraries and packages are **not** available yet for Apple Silicon. So if you want to connect Jazzy Studio to your Oracle Database you must install the Intel version of Jazzy Studio and [run it in Rosetta 2](https://support.apple.com/en-us/HT211861)


### Choose Your Architecture
When downloading Jazzy Studio, be sure to choose the version that matches your MacOS architecture.


