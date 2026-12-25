# Windows and WSL: manual test matrix

`npm test` covers environment detection, reparse-tag classification, diagnosis,
and repair with a simulated Windows backend. It cannot create a real NTFS or
WSL-only symlink, so run this matrix by hand on a Windows machine with WSL when
link handling changes. Background:
[`wsl-drvfs-symlink-conditions`](../knowledge/ai-tooling/wsl-drvfs-symlink-conditions.md).

## Setup

- Windows 10 1703+ or 11, Developer Mode on, WSL 2, Node ≥ 18 in WSL, and (for
  rows marked *Win*) Node and Git for Windows on the Windows side.
- `T=/mnt/c/Users/<you>/AppData/Local/Temp`; `CK="node <checkout>/cli/bin/contextkit.js"`;
  from Windows, `node \\wsl.localhost\<distro>\<checkout>\cli\bin\contextkit.js`.
- Read a link's tag from WSL: `cmd.exe /c "fsutil reparsepoint query .claude\skills"`
  (0xa000000c native, 0xa000001d WSL-only). `cmd.exe /c dir .claude` shows
  `<SYMLINKD>` vs `<JUNCTION> … [...]`.

## Matrix

| # | Where | Steps | Expect |
| --- | --- | --- | --- |
| 1 | WSL, `$T/a` (Windows drive) | `git init`, commit, `$CK init --source <url>` | "Windows: 11 link(s) made native", "core.symlinks=true", doctor "Windows interop verified"; every link 0xa000000c |
| 2 | WSL | commit 1, `git clone $T/a $T/b`, `cd $T/b && $CK install` | clone leaves 0xa000001d links; install converts them; `git status` clean in WSL and from Windows |
| 3 | *Win* | WSL `git clone`, copy `.contextkit/`, Windows `node … doctor` then `node … install` | doctor names each "WSL-only LX symlink" (no `EACCES` crash); install converts; doctor passes |
| 4 | WSL | in 2 before install: `$CK doctor --fix --dry-run`, then `--fix`, then `--fix` again | dry run lists links + core.symlinks, writes nothing; fix reports "no working-tree changes"; second run "nothing to fix" |
| 5 | WSL | `CONTEXTKIT_INTEROP=0 $CK install` on a Windows-drive repo | warns the Windows side is not reachable; doctor says "Windows interop NOT verified", never "verified" |
| 6 | WSL, `~/r` (Linux fs) | `$CK init` | "environment: WSL, checkout on the Linux filesystem"; no Windows checks; no git config written |
| 7 | WSL | in 1, replace `.agents/skills/<own>` with a real dir and an LX link into `../../docs/x` | `--fix` leaves both untouched |
| 8 | WSL | in 1, `git -c core.symlinks=false checkout -- .cursor/skills` from Windows Git | doctor: "plain text file holding the link target" with the git fix; `--fix` does not replace it |
| 9 | *Win* | Codex Desktop / Cursor on repo 1 | project skills discovered (`codex debug prompt-input` lists them) |
| 10 | Developer Mode **off** | repeat 1 | conversion fails with a privilege error per link; links stay as WSL made them; nothing switches to copy mode |

Record the Windows build, WSL version (`wsl.exe --version`), and results in the
knowledge entry above when behaviour differs.
