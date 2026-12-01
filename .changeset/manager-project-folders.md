---
"cotal-ai": patch
"@cotal-ai/core": patch
"@cotal-ai/cli": patch
"@cotal-ai/manager": patch
---

Start a project on any computer in a new empty folder, or in one a folder source such as a clone sets up.
The Manager serves `make-dir` and `prepare-dir`, granted where `list-dir` is, and its contract advances to revision 59. `make-dir` creates the folder under a parent directory on the Manager's host and refuses a name that already exists. `prepare-dir` has a named folder source set up the folder as a job: the caller polls it with the same request key, the Manager checks the folder before and after the source runs, and the job's record lives in a new per-space bucket that survives a Manager restart for 7 days. `status` lists each folder source with its arguments and whether it works on that computer, so a launcher can build its form from it. Folder sources register on import, as runtimes do, and the Manager loads them from the installed extensions.
