---
"cotal-ai": patch
"@cotal-ai/workspace": patch
---

On Windows, `cotal update --self` works again after an earlier one was cut off, for example because its window was closed while the new version was being installed. Before, every later update was refused until you deleted a file named `.cotal-update-child` by hand. The next update now asks Windows whether anything of the interrupted install still runs. When nothing does, it restores the previous version and continues. A computer that is blocked already needs that file deleted once more, because the installed version decides.
