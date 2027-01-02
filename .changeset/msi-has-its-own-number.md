---
"cotal-ai": patch
---

On Windows, the `.msi` installer can be built for versions from 0.256.0 on. Windows Installer can't hold these versions, so the list of installed apps shows its own number for an `.msi` installation: 0.255.100 for 0.256.0. The app and the `cotal` command still show the real version. The `.exe` installer is unchanged.
