---
title: On Windows, AI-config links must be native relative NTFS symlinks; junctions, WSL-only LX links, and text-file links break
date: 2026-08-26
status: verified
tags: [ai-tooling, windows, wsl, symlinks, git]
---

# On Windows, AI-config links must be native relative NTFS symlinks; junctions, WSL-only LX links, and text-file links break

> **Corrected 2026-12-25.** The original table said WSL `ln -s` on `/mnt/c` with
> Developer Mode on gives a link Windows reads. That holds only for targets
> without `..`; every contextkit link has `..`, so it was wrong for this
> layout. Measurements are in `wsl-drvfs-symlink-conditions`. Rows and the
> Consequence below are fixed; the junction and `core.symlinks` findings stand.

## Claim

The four tool links (`.claude/skills`, `.claude/agents`, `.cursor/skills`,
`.cursor/agents`) and contextkit's per-item links must be **native NTFS
symlinks with relative targets** (reparse tag 0xA000000C) for Windows-native
tools to follow them. That needs Developer Mode (or elevation) to create them
from Windows, and repository-local `core.symlinks=true` so Git for Windows
checks them out as links. Junctions, WSL-only LX symlinks, and text-file
"links" all look plausible and all fail.

## Context

Setting up the `.agents/` + symlink layout on a Windows 11 machine with WSL2,
checkout under `/mnt/c`, used from both Windows-native tools (Cursor, Codex
Desktop, PowerShell, native Claude Code) and WSL.

## Evidence

| Method | Needs admin | Windows reads it | WSL reads it | Git-portable |
| --- | --- | --- | --- | --- |
| WSL `ln -s` on `/mnt/c`, Developer Mode **off** | no | **no** (LX link) | yes | yes (relative) |
| WSL `ln -s` on `/mnt/c`, Developer Mode on, target with `..` | no | **no** (LX link) | yes | yes (relative) |
| WSL `ln -s` on `/mnt/c`, Developer Mode on, target without `..` | no | yes | yes | yes (relative) |
| `CreateSymbolicLinkW` / `mklink /D` with relative `..\` target | no with Developer Mode, else yes | yes | yes | yes (relative) |
| Junction (`mklink /J`) | no | yes | yes | **no** (absolute) |

- A junction stores an **absolute** target, so git commits
  `/mnt/c/Users/<you>/repos/<repo>/.agents/skills` instead of `../.agents/skills`.
  Every other clone gets a dead link. Junctions are also directory-only.
- A WSL-only LX link shows in `dir` as `<JUNCTION>` with an unreadable `[...]`
  target and fails with *"The file cannot be accessed by the system"*. That was
  the "broken junction pointing at `C:\`" seen in one repo, not link rot.
- Git for Windows ships `core.symlinks=false` in its system config. With it,
  `git checkout` writes each link as a **plain text file containing the target
  path**, and tools see a file, not a directory. Setting it in the repository
  (`git config core.symlinks true`) overrides that without touching global
  config; WSL git ignores the setting's absence, so it is safe from both sides.

Enable Developer Mode once (elevated PowerShell), or via Settings → System →
For developers:

```powershell
Set-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\AppModelUnlock' `
  -Name AllowDevelopmentWithoutDevLicense -Value 1
```

Verification from Windows must open the path, not just list its parent:
`powershell.exe -NoProfile -Command "Get-ChildItem '<abs>\.claude\skills'"`.

## Consequence

- Create the links on the Windows side, relative, with `\` separators. From
  WSL that means calling Windows through interop; contextkit's `init`,
  `install`, and `update` do this automatically for a Windows-hosted checkout,
  and `contextkit doctor` reads each link's reparse tag from Windows.
- `contextkit doctor --fix` converts LX links, junctions, and absolute links at
  contextkit-owned paths to native relative symlinks in place and sets
  `core.symlinks=true` locally. It never replaces a real file or directory.
- Never `mklink /J`. If a platform cannot create symlinks at all, use
  `contextkit init --mode copy` (tracked copies with recorded hashes); the CLI
  never switches modes on its own.

## Promote?

Leave as knowledge; the `ai-layout` skill carries the procedure and cites this.
