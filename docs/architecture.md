# Architecture

## The problem

AI coding agents load guidance from a small set of hardcoded locations in each
repository. The guidance that matters most — how to review, how to plan, how a
particular person wants to be spoken to, what was learned the hard way about a
tool — is the same across repositories, yet it is usually re-typed per repo and
drifts. contextkit makes that material a **dependency**: versioned in one place,
installed with one command, updated deliberately.

## Content types

| Type | Loaded | Answers |
| --- | --- | --- |
| **Skill** | Layer 1 metadata always; body on demand or by `/name` | "When X happens, what do I do?" |
| **Persona** | On demand, or as a subagent through `.claude/agents` / `.cursor/agents` | "Who am I for this task?" |
| **Rule** | Every session, via the consumer's `AGENTS.md` | "How do I always behave?" |
| **Knowledge** | On demand, cited from skills or read when relevant | "What is true, and how do we know?" |

The distinction is operational, not taxonomic: a skill is a procedure, a rule is
unconditional, a persona is a role, knowledge is evidence. When a piece of text
does not fit, it is usually two pieces.

## Two-layer loading

1. **Layer 1 — the tool's engine.** Before the model sees anything, Claude Code
   scans `.claude/skills/`; Cursor scans `.agents/skills/` and `.cursor/skills/`.
   Whatever is not in those directories does not exist for the model. This is
   code; prose cannot change it.
2. **Layer 2 — the model.** `AGENTS.md`, rule files, and skill bodies are
   instructions the model follows after Layer 1 has decided what is available.

contextkit therefore has two jobs: get content into the Layer 1 locations
(links), and get the always-on parts read at Layer 2 (the managed block in
`AGENTS.md`). The `ai-layout` skill states the facts; `knowledge/ai-tooling/` holds the evidence.

## Modules

A **module** is a git repository with `module.json` and any of `skills/`,
`personas/`, `rules/`, `knowledge/`. There are two kinds:

- **central** — this repository. Domain-neutral; every consumer gets it.
- **module** — a sub-module for one domain, team, or person. Its own repository,
  history, `.gitignore`, and CI. Registered in central's `modules.json` for
  name-based install, or installed by URL from anywhere (GitHub, Azure DevOps).

Modules do not depend on each other; the CLI only requires that skill and
persona names not collide within one consumer.

## Install flow (`contextkit init`)

```
consumer repo                              contextkit repo(s)
─────────────                              ──────────────────
contextkit.json  ◀── pin (source, ref, commit, modules)
.contextkit/     ◀── git clone --depth 1 ── central
.contextkit/modules/<m>/ ◀── git clone ─── sub-module m
.agents/skills/<s>    ── symlink ──▶ .contextkit/**/skills/<s>
.agents/personas/<p>  ── symlink ──▶ .contextkit/**/personas/<p>.md
.claude/skills, .cursor/skills  ── symlink ──▶ ../.agents/skills
.claude/agents, .cursor/agents  ── symlink ──▶ ../.agents/personas
AGENTS.md        ◀── managed block (rules, knowledge, modules, self-check)
CLAUDE.md        ◀── created if missing (@AGENTS.md)
.gitignore       ◀── + .contextkit/
```

Committed: `contextkit.json`, `AGENTS.md`, `CLAUDE.md`, every symlink.
Ignored: `.contextkit/`. After a fresh clone the links dangle until
`contextkit install` recreates the clone — the same contract as `node_modules`.

`--mode copy` replaces every symlink with a copy plus a recorded hash, for
platforms that cannot create symlinks. `update` refuses to overwrite a copy
whose hash no longer matches, so local edits are never silently lost.

## Windows-hosted checkouts

A symlink that works in WSL is not necessarily one Windows can follow. On a
Windows drive, WSL writes a WSL-only LX symlink for any target containing `..`,
and every contextkit link has one, so Developer Mode alone does not help (see
`knowledge/ai-tooling/wsl-drvfs-symlink-conditions.md`). The CLI therefore
classifies where the checkout lives (`cli/lib/platform.js`, from
`/proc/self/mountinfo`):

| Environment | Links created by | Verified from Windows |
| --- | --- | --- |
| Linux, macOS | Node `fs.symlink` | n/a |
| WSL, repo on the Linux filesystem | Node `fs.symlink` | n/a |
| WSL, repo on a Windows drive | Node, then converted through `powershell.exe` interop | yes, through interop |
| Native Windows | WSL-only links converted first, then Node `fs.symlink` | yes |

The conversion (`cli/lib/winlinks.js`) compiles a small C# helper in one
`powershell.exe` call per batch. It reads each link's reparse tag and target
with `FSCTL_GET_REPARSE_POINT` and creates replacements with
`CreateSymbolicLinkW(..., SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE)` at a
temporary name before swapping them in, so a failed create never costs the old
link. Targets stay byte-for-byte the same relative path, so git sees no change.
`sync` (every `init`/`install`/`update`/…) runs this for the links it owns;
`doctor` reports *verified*, the specific incompatibility, or *not verified*
when interop is unavailable; `doctor --fix [--dry-run]` repairs. Set
`CONTEXTKIT_INTEROP=0` to opt out, `CONTEXTKIT_POWERSHELL` to choose the
executable. Copy mode is never chosen automatically.

## What the CLI will never do

Touch files it does not own. Its write set in a consumer is exactly:
`contextkit.json`; the block between `<!-- contextkit:begin -->` and
`<!-- contextkit:end -->` in `AGENTS.md`; `CLAUDE.md` if absent; a `.gitignore`
line if absent; the links (or copies) it created under `.agents/`, `.claude/`,
`.cursor/`; `.contextkit/` itself; and, on a Windows-hosted checkout,
`core.symlinks=true` in the repository's own `.git/config` (never global
config).

One deliberate exception: two hand-written `AGENTS.md` sections that the
managed block supersedes, `## Agent config layout` and
`## Session start: Layer 1 skill check` (the headings the former `ai-layout-scaffold`
skill produced before contextkit). `init` and `install` remove them and place
the block where the first one was, so an agent never reads two layout tables or
two self-check instructions. The removed text is only ever the scaffold's own,
and git history keeps it.
