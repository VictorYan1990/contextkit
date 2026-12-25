---
title: WSL's ln -s on a Windows drive makes a native NTFS symlink only for a relative target without `..`; Developer Mode alone is not enough
date: 2026-12-25
status: verified
tags: [ai-tooling, windows, wsl, symlinks, drvfs]
---

# WSL's ln -s on a Windows drive makes a native NTFS symlink only for a relative target without `..`; Developer Mode alone is not enough

## Claim

On a DrvFs mount (`/mnt/c`), `symlink(2)` from WSL produces a native NTFS
symlink (`IO_REPARSE_TAG_SYMLINK`, 0xA000000C) only when the target is
relative, exists at creation time, and contains no `..` component. Otherwise it
silently writes a WSL-only LX symlink (`IO_REPARSE_TAG_LX_SYMLINK`, 0xA000001D)
that WSL follows and Windows-native programs cannot open. Every link a
contextkit consumer has (`../.agents/skills`, `../../.contextkit/skills/x`)
contains `..`, so WSL `ln -s`, WSL `git checkout`, and Node `fs.symlink` under
WSL all make LX links there, Developer Mode or not.

## Context

A consumer repo under `/mnt/c`, installed from WSL in link mode: all 11 links
worked from WSL, Codex Desktop (Windows-native) found no project skills, and
`contextkit doctor` passed. Developer Mode was on. A quick `ln -s` test in a
temp directory gave a native symlink, which made the repo's failure look
inexplicable.

## Evidence

Windows 11, WSL 2.7.12.0, kernel 6.18.33.2, Developer Mode on
(`AllowDevelopmentWithoutDevLicense = 1`), `/mnt/c` mounted as
`9p ... aname=drvfs;symlinkroot=/mnt/`. Tags read with
`fsutil reparsepoint query`, traversal with `Get-ChildItem` from Windows
PowerShell, 2026-12-25:

| `ln -s` target (from WSL) | Tag | Windows opens it |
| --- | --- | --- |
| `tgt` (same dir, exists) | 0xA000000C | yes |
| `tgt/f.txt` (file, exists) | 0xA000000C | yes |
| `./tgt`, `.hidden/x` | 0xA000000C | yes |
| `d_exists` (target is itself a native link) | 0xA000000C | yes |
| `../tgt` (exists) | 0xA000001D | no |
| `../../tgt`, `../c/f` (exist) | 0xA000001D | no |
| `tgt/../tgt` (never leaves the dir) | 0xA000001D | no |
| `nope` (missing at creation) | 0xA000001D | no, even after the target appears |
| `/mnt/c/.../tgt` (absolute) | 0xA000001D | no |
| `lxabs/sub` (through an LX link) | 0xA000001D | no |

- `contextkit init` from WSL produced 11 LX links; a WSL `git clone` of a repo
  that committed native ones also checked them out as LX.
- `dir` shows an LX link as `<JUNCTION> name [...]`; PowerShell shows no
  `LinkType`; opening it fails with "The file cannot be accessed by the system".
  Windows-native Node `lstat` fails with `EACCES`; Git for Windows reports it
  as a type change (`T`).
- Replacing each with `CreateSymbolicLinkW(link, "..\\.agents\\skills",
  SYMBOLIC_LINK_FLAG_DIRECTORY | SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE)`
  (no elevation) gave 0xA000000C links that Windows opens; WSL `readlink`
  returns `../.agents/skills` unchanged; WSL and Windows `git status` are both
  clean, mode stays 120000, and nothing needs committing.
- Windows PowerShell 5.1 `New-Item -ItemType SymbolicLink -Target ..\x`
  resolves the target against the *current* directory, not the link's, and
  fails or points elsewhere. `cmd /c mklink /D` and the API call keep it
  relative.

## Consequence

- "Works in WSL" says nothing about Windows. Verify from the Windows side: read
  the reparse tag, then open the path.
- In a Windows-hosted checkout, create links with the Windows API (relative
  target with `\` separators), not from WSL. contextkit does this through
  `powershell.exe` interop in `init`/`install`/`update`, and
  `contextkit doctor --fix` converts LX links in place.
- Any WSL-side `git clone` or `git checkout` that writes these links turns
  them back into LX links; run `contextkit install` (or `doctor --fix`)
  afterwards.
- Untested: whether other WSL builds relax the `..` rule. Re-measure with the
  table above before relying on a different behaviour.

## Promote?

Leave as knowledge; the `ai-layout` skill carries the procedure and cites it.
