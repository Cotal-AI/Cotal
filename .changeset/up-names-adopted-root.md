---
"@cotal-ai/cli": patch
---

`cotal up` in a new folder no longer puts its records in an ancestor folder whose `.cotal` is empty. It makes the folder's own `.cotal` and says it is using the folder as its own project root, as it already does under the home folder; `up -f` and `up --restore` there refuse until the folder is prepared. An ancestor `.cotal` that holds personas, a channels file or a space's records is still the project root, and `up` now says on stderr, before it starts anything, when it uses a project root in a folder above, naming `--root <dir>` to choose another.
