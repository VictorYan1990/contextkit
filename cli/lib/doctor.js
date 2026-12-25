'use strict';

const fs = require('node:fs');
const path = require('node:path');
const git = require('./git');
const paths = require('./paths');
const manifestLib = require('./manifest');
const links = require('./links');
const agentsmd = require('./agentsmd');
const repair = require('./repair');
const winlinks = require('./winlinks');
const { toPosix } = paths;

const lstatSafe = (abs) => {
  try {
    return fs.lstatSync(abs, { throwIfNoEntry: false });
  } catch (err) {
    return { error: err.code };
  }
};

/**
 * Run all consumer checks. Returns { ok, checks: [{ level: 'ok'|'warn'|'fail', msg }] }.
 * Never writes. `opts` passes through to repair.survey (env/backend injection for tests).
 */
function run(root, opts = {}) {
  const checks = [];
  const ok = (msg) => checks.push({ level: 'ok', msg });
  const warn = (msg) => checks.push({ level: 'warn', msg });
  const fail = (msg) => checks.push({ level: 'fail', msg });
  const inGit = Boolean(git.toplevel(root));

  let manifest = null;
  try {
    manifest = manifestLib.read(root);
  } catch (err) {
    fail(err.message);
  }
  if (!manifest) {
    fail(`${paths.MANIFEST} not found in ${root}. Run \`contextkit init\`.`);
    return finish(checks);
  }
  ok(`${paths.MANIFEST}: source ${manifest.source} @ ${manifest.ref}, mode ${manifest.mode}`);

  // Clones
  const mods = [{ name: paths.CENTRAL, dir: paths.kitDir(root), spec: manifest }];
  for (const [name, spec] of Object.entries(manifest.modules)) mods.push({ name, dir: paths.moduleDir(root, name), spec });
  const present = [];
  for (const m of mods) {
    const rel = paths.moduleRel(m.name);
    if (!git.isRepo(m.dir)) {
      fail(`${rel} is missing. Run \`contextkit install\`.`);
      continue;
    }
    if (!fs.existsSync(path.join(m.dir, 'module.json'))) warn(`${rel} has no module.json (not a contextkit module?)`);
    const head = git.head(m.dir);
    if (m.spec.commit && head !== m.spec.commit) warn(`${rel} is at ${head.slice(0, 7)}, manifest pins ${m.spec.commit.slice(0, 7)}`);
    else ok(`${rel} @ ${head.slice(0, 7)}`);
    if (!git.pushDisabled(m.dir)) warn(`${rel}: push is not disabled on the managed clone; run \`contextkit install\` to harden it`);
    const branch = git.currentBranch(m.dir);
    if (branch) warn(`${rel}: HEAD is on branch "${branch}" (managed clones should be detached); run \`contextkit install\``);
    present.push(m);
  }

  // .gitignore
  const gi = path.join(root, '.gitignore');
  const giText = fs.existsSync(gi) ? fs.readFileSync(gi, 'utf8') : '';
  if (!/^\/?\.contextkit\/?\s*$/m.test(giText)) warn(`.gitignore does not list ${paths.KIT_DIR}/`);
  else ok(`.gitignore lists ${paths.KIT_DIR}/`);

  // Both-sides view of every kit link (Windows-side only when the checkout is Windows-hosted).
  let survey = null;
  try {
    survey = repair.survey(root, present, manifest, opts);
  } catch { /* item collision: reported below */ }
  const row = new Map((survey ? survey.rows : []).map((r) => [r.path, r]));
  // Problems only the Windows side or the survey can explain; the per-link checks below defer to it.
  const deferred = (rel) => ['lx', 'junction', 'other-reparse', 'unreadable', 'text-link'].includes(row.get(rel)?.problem);

  // Tool links
  for (const [link, target] of links.TOOL_LINKS) {
    const abs = path.join(root, link);
    if (deferred(link)) continue;
    const st = lstatSafe(abs);
    if (!st) { fail(`${link} missing`); continue; }
    if (st.error) { fail(`${link} cannot be read (${st.error})`); continue; }
    if (!st.isSymbolicLink()) { fail(`${link} is not a symlink (plain ${st.isDirectory() ? 'directory' : 'file'}). If checked out with core.symlinks=false, fix git config and re-checkout.`); continue; }
    const want = toPosix(path.relative(path.dirname(abs), path.join(root, target)));
    const got = toPosix(fs.readlinkSync(abs));
    if (got !== want) { fail(`${link} -> ${got}, expected ${want}${path.isAbsolute(got) ? ' (absolute target: junction or machine-specific link)' : ''}`); continue; }
    if (!fs.existsSync(abs)) { fail(`${link} -> ${got} does not resolve`); continue; }
    if (inGit) {
      if (git.isIgnored(root, link)) fail(`${link} is gitignored; Claude Code skips ignored skill dirs`);
      const mode = git.trackedMode(root, link);
      if (mode === null) warn(`${link} is not committed yet`);
      else if (mode !== '120000') fail(`${link} is tracked as mode ${mode}, expected 120000 (symlink)`);
    }
    ok(`${link} -> ${got}`);
  }

  // Items
  let all;
  try {
    all = links.desiredItems(present);
  } catch (err) {
    fail(err.message);
    return finish(checks);
  }
  const excludes = manifest.excludes || [];
  const overrides = manifest.overrides || {};
  const desired = links.activeItems(all, { excludes, overrides });
  const base = paths.agentsDir(root);

  // Ejected items are project-owned real files; report upstream drift.
  for (const [key, rec] of Object.entries(overrides)) {
    const dest = path.join(base, key);
    const st = fs.lstatSync(dest, { throwIfNoEntry: false });
    if (!st) fail(`${key} is ejected but missing from .agents/; run \`contextkit restore ${key} --force\` to re-link it`);
    else if (st.isSymbolicLink()) fail(`${key} is recorded as ejected but is a symlink; run \`contextkit eject ${key}\` again`);
    else if (!all.has(key)) warn(`${key} is ejected but no installed module provides it any more`);
    else if (rec.hash && links.hashPath(all.get(key).targetAbs) !== rec.hash) warn(`${key} is ejected and upstream has changed since (module ${all.get(key).module}); review and merge by hand`);
    else ok(`${key} ejected (project-owned, upstream unchanged)`);
  }
  for (const key of excludes) {
    if (!all.has(key)) warn(`${key} is excluded but no installed module provides it`);
  }
  if (excludes.length) ok(`${excludes.length} excluded: ${excludes.join(', ')}`);
  let wired = 0;
  for (const [key, item] of desired) {
    const dest = path.join(base, key);
    if (deferred(`${paths.AGENTS_DIR}/${key}`)) continue;
    const st = lstatSafe(dest);
    if (!st) { fail(`${key} (from ${item.module}) is not wired into .agents/`); continue; }
    if (st.error) { fail(`${key} cannot be read (${st.error})`); continue; }
    if (manifest.mode === 'copy') {
      if (!Object.hasOwn(manifest.copies || {}, key)) { fail(`${key} exists but is not recorded as a contextkit copy`); continue; }
      if (links.hashPath(dest) !== manifest.copies[key]) warn(`${key} copy differs from the recorded hash (locally modified?)`);
      wired += 1;
      continue;
    }
    if (!st.isSymbolicLink()) { fail(`${key} is project-owned but module "${item.module}" provides it (collision)`); continue; }
    const want = toPosix(path.relative(path.dirname(dest), item.targetAbs));
    const got = toPosix(fs.readlinkSync(dest));
    if (got !== want) { fail(`${key} -> ${got}, expected ${want}`); continue; }
    if (!fs.existsSync(dest)) { fail(`${key} -> ${got} dangles (missing clone?)`); continue; }
    if (item.kind === 'skill' && !fs.existsSync(path.join(dest, 'SKILL.md'))) { fail(`${key}/SKILL.md is missing or unreadable`); continue; }
    if (inGit) {
      const rel = `.agents/${key}`;
      const mode = git.trackedMode(root, rel);
      if (mode === '120000') { /* committed as a symlink */ } else if (mode !== null) {
        warn(`${rel} is tracked as mode ${mode}, but the working tree already has the link in its place — `
          + `if that replaced real content, restore it first (\`git checkout -- ${rel}\`) and run `
          + `\`contextkit eject ${item.name}\` instead of committing; otherwise commit to finish the switch.`);
      } else if (git.tracksChildren(root, rel)) {
        warn(`${rel}: git still tracks old files at this path, but the working tree already has the link in `
          + `their place — if that replaced real content, restore it first (\`git checkout -- ${rel}\`) and run `
          + `\`contextkit eject ${item.name}\` instead of committing; otherwise commit to replace them with the link.`);
      } else {
        warn(`${rel} link is not committed yet`);
      }
    }
    wired += 1;
  }
  if (wired) ok(`${wired}/${desired.size} kit item(s) wired`);
  // Stale kit links
  for (const sub of ['skills', 'personas']) {
    const dir = path.join(base, sub);
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir)) {
      const key = `${sub}/${name}`;
      if (lstatSafe(path.join(dir, name))?.error) continue; // reported by the Windows section
      if (links.isKitLink(path.join(dir, name)) && !desired.has(key)) fail(`${key} is a stale contextkit link (no module provides it). Run \`contextkit install\`.`);
    }
  }

  // AGENTS.md / CLAUDE.md
  const agentsFile = path.join(root, 'AGENTS.md');
  if (agentsmd.hasBlock(root)) {
    ok('AGENTS.md has the managed contextkit block');
    const text = fs.readFileSync(agentsFile, 'utf8');
    for (const s of agentsmd.findLegacySections(text)) {
      warn(`AGENTS.md: legacy "${s.heading}" section duplicates the managed block; run \`contextkit install\` to merge`);
    }
    for (const target of agentsmd.deadLinks(root, text)) {
      warn(`AGENTS.md links to a path that does not exist: ${target}`);
    }
  } else {
    fail('AGENTS.md is missing the managed contextkit block. Run `contextkit install`.');
  }
  if (fs.existsSync(path.join(root, 'CLAUDE.md'))) ok('CLAUDE.md present');
  else warn('CLAUDE.md missing (Claude Code will not load AGENTS.md)');

  if (survey) reportSurvey(survey, { ok, warn, fail });
  return finish(checks);
}

const FIX = 'run `contextkit doctor --fix`';
const ADVICE = {
  'text-link': 'run `git config core.symlinks true`, then `git checkout -- <path>`',
  'other-reparse': 'remove it by hand and run `contextkit install`',
  unreadable: 'check it from WSL, or run `contextkit doctor --fix` from WSL',
  'win-unreadable': 'run `contextkit install` (missing clone?) and check the target exists',
  'skill-unreadable': 'run `contextkit install`; if it persists, check the file permissions from Windows',
};

/** Windows interoperability verdict, kept distinct: verified, problems found, or not verifiable. */
function reportSurvey(s, { ok, warn, fail }) {
  const where = { 'wsl-windows-fs': 'WSL, checkout on a Windows volume', windows: 'native Windows', 'wsl-linux-fs': 'WSL, checkout on the Linux filesystem', posix: null }[s.env.kind];
  if (where) ok(`environment: ${where}`);
  for (const r of s.rows) {
    if (['lx', 'junction', 'other-reparse', 'unreadable', 'text-link', 'win-unreadable', 'skill-unreadable'].includes(r.problem)) {
      fail(`${r.path}: ${r.detail}; ${r.action ? FIX : ADVICE[r.problem]}`);
    }
  }
  for (const r of s.extras) fail(`${r.path}: ${r.detail}; ${FIX}`);
  for (const r of s.foreign) {
    warn(`${r.path} is your own link, and WSL-only: Windows-native tools cannot open it. contextkit leaves it alone; `
      + `recreate it from Windows: mklink ${r.path.includes('/skills/') ? '/D ' : ''}"${winlinks.toWindows(r.path)}" "${winlinks.toWindows(r.target)}"`);
  }
  for (const rel of s.leftovers) warn(`${rel} is left over from an interrupted repair; ${FIX}`);
  if (s.gitSymlinks !== undefined) {
    if (s.gitSymlinks === 'true') ok('git: core.symlinks=true (repository-local)');
    else if (s.gitSymlinks === 'false') fail(`git: core.symlinks=false in .git/config; Git for Windows will check links out as plain text files. ${FIX}`);
    else warn(`git: core.symlinks is not set for this repository; Git for Windows defaults to false and would check links out as plain text files. ${FIX}`);
  }
  if (!s.env.windowsHosted) return;
  const n = s.rows.length + s.extras.length;
  if (s.windows === 'verified') ok(`Windows interop verified: ${n} link(s) are native NTFS symlinks that Windows opens`);
  else if (s.windows === 'unverified') {
    warn(`Windows interop NOT verified (${s.reason}). A link that works in WSL may still be a WSL-only LX symlink. `
      + 'Check from Windows: powershell.exe -NoProfile -Command "Get-ChildItem \'.claude\\skills\'"');
  }
}

function finish(checks) {
  return { ok: !checks.some((c) => c.level === 'fail'), checks };
}

module.exports = { run };
