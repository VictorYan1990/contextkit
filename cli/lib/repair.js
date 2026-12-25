'use strict';

/**
 * Survey and repair the links contextkit owns in a consumer, from both sides
 * when the checkout is Windows-hosted. Used by `doctor` (survey), `doctor --fix`
 * (repair), and `sync` (make the links it just wrote native on Windows).
 *
 * Only ever touches a path that is (a) one of the four tool links, (b) a kit
 * item `.agents/<sub>/<name>` that should be a link, or (c) a link under
 * `.agents/` whose target points into `.contextkit/`. A plain file or
 * directory at any of those paths is reported, never replaced.
 */

const fs = require('node:fs');
const path = require('node:path');
const git = require('./git');
const paths = require('./paths');
const links = require('./links');
const platform = require('./platform');
const winlinks = require('./winlinks');
const { toPosix } = paths;

const KIT_PREFIX = `../../${paths.KIT_DIR}/`;

/** Links that should exist in link mode: [{ path, target, dir, probe, key? }], paths and targets posix. */
function expectedLinks(root, modules, manifest) {
  const out = links.TOOL_LINKS.map(([link, target]) => ({
    path: link, target: toPosix(path.relative(path.dirname(link), target)), dir: true, probe: '',
  }));
  if (manifest.mode !== 'link') return out;
  const desired = links.activeItems(links.desiredItems(modules), { excludes: manifest.excludes || [], overrides: manifest.overrides || {} });
  for (const [key, item] of desired) {
    const rel = `${paths.AGENTS_DIR}/${key}`;
    out.push({
      key, path: rel, dir: item.type === 'dir', probe: item.kind === 'skill' ? 'SKILL.md' : '',
      target: toPosix(path.relative(path.join(root, path.dirname(rel)), item.targetAbs)),
    });
  }
  return out;
}

/** What Node sees at `abs`: { kind: missing|link|plain|unreadable, target?, resolves?, text? }. */
function nodeView(abs) {
  let st;
  try {
    st = fs.lstatSync(abs, { throwIfNoEntry: false });
  } catch (err) {
    return { kind: 'unreadable', error: err.code }; // native Windows Node on a WSL-only LX symlink: EACCES
  }
  if (!st) return { kind: 'missing' };
  if (st.isSymbolicLink()) return { kind: 'link', target: toPosix(fs.readlinkSync(abs)), resolves: fs.existsSync(abs) };
  const v = { kind: 'plain', dir: st.isDirectory() };
  if (st.isFile() && st.size < 1024) v.text = fs.readFileSync(abs, 'utf8').trim();
  return v;
}

/**
 * Decide one row. `want` is the expected relative target, `node` from nodeView,
 * `win` a winlinks inspect record (or null when Windows was not asked).
 * Returns { problem, action, detail }: action is 'create', 'recreate', or null.
 */
function diagnose(want, node, win) {
  const w = win ? winlinks.classify(win) : null;
  if (node.kind === 'missing' && (!w || w.kind === 'missing')) return { problem: 'missing', action: 'create' };
  if (node.kind === 'plain' && (!w || w.kind === 'plain')) {
    if (node.text === want || node.text === winlinks.toWindows(want)) {
      return { problem: 'text-link', action: null, detail: 'plain text file holding the link target: checked out with core.symlinks=false' };
    }
    return { problem: 'plain', action: null, detail: `real ${node.dir ? 'directory' : 'file'}, not a link` };
  }
  if (w && w.kind === 'lx') {
    return win.target === want
      ? { problem: 'lx', action: 'recreate', detail: 'WSL-only LX symlink (IO_REPARSE_TAG_LX_SYMLINK); Windows-native tools cannot traverse it' }
      : { problem: 'lx', action: 'recreate', detail: `WSL-only LX symlink to ${win.target}, expected ${want}` };
  }
  if (w && w.kind === 'junction') return { problem: 'junction', action: 'recreate', detail: `junction to ${win.target} (absolute, not portable through git)` };
  if (w && w.kind === 'other-reparse') return { problem: 'other-reparse', action: null, detail: `unrecognised reparse point${win.tag !== undefined ? ` ${winlinks.tagHex(win.tag)}` : ''}${win.error ? `: ${win.error}` : ''}` };
  if (node.kind === 'unreadable') return { problem: 'unreadable', action: null, detail: `cannot be read (${node.error})` };
  if (node.kind === 'link' && node.target !== want) {
    return path.isAbsolute(node.target) || /^[A-Za-z]:[\\/]/.test(node.target)
      ? { problem: 'absolute', action: 'recreate', detail: `absolute target ${node.target}, expected ${want}` }
      : { problem: 'wrong-target', action: 'recreate', detail: `-> ${node.target}, expected ${want}` };
  }
  if (w && w.kind === 'native' && w.problem === 'absolute') return { problem: 'absolute', action: 'recreate', detail: `absolute target ${win.target}` };
  if (node.kind === 'link' && !node.resolves) return { problem: 'dangling', action: null, detail: `-> ${node.target} does not resolve (missing clone?)` };
  if (w && w.problem === 'dangling') return { problem: 'win-unreadable', action: null, detail: `native symlink, but Windows cannot open it: ${(win.readError || '').trim()}` };
  if (w && w.problem === 'probe') return { problem: 'skill-unreadable', action: null, detail: `SKILL.md is not readable from Windows: ${(win.probeError || '').trim()}` };
  return { problem: null, action: null };
}

/** Choose the real Windows backend for this environment, or null with a reason. */
function backendFor(env) {
  if (!env.windowsHosted) return { backend: null, reason: null };
  if (!env.powershell) return { backend: null, reason: env.reason };
  return { backend: winlinks.powershellBackend(env.powershell), reason: null };
}

/**
 * Survey every contextkit-owned link. Returns
 *   { env, windows: 'verified'|'problems'|'unverified'|'n/a', reason, rows, extras, leftovers, gitSymlinks }
 * rows: expected links with { path, target, dir, node, win, problem, action, detail }.
 * extras: other kit-owned links under .agents/ that Windows sees as LX (stale or otherwise).
 * foreign: project-owned links under .agents/ that Windows sees as LX (reported, never touched).
 * leftovers: `*.contextkit-tmp` links from an interrupted swap.
 * Never writes.
 */
function survey(root, modules, manifest, opts = {}) {
  const env = opts.env || platform.detect(root);
  const { backend, reason: noBackend } = opts.backend !== undefined ? { backend: opts.backend, reason: opts.reason || null } : backendFor(env);
  const rows = expectedLinks(root, modules, manifest).map((e) => ({ ...e, node: nodeView(path.join(root, e.path)) }));

  const known = new Set(rows.map((r) => r.path));
  const others = [];
  const leftovers = [];
  for (const dir of [...links.TOOL_LINKS.map(([l]) => path.posix.dirname(l)), `${paths.AGENTS_DIR}/skills`, `${paths.AGENTS_DIR}/personas`]) {
    let names = [];
    try { names = fs.readdirSync(path.join(root, dir)); } catch { /* absent */ }
    for (const name of names) {
      const rel = `${dir}/${name}`;
      if (name.endsWith(winlinks.TMP_SUFFIX)) leftovers.push(rel);
      else if (dir.startsWith(paths.AGENTS_DIR) && !known.has(rel)) others.push(rel);
    }
  }

  let windows = env.windowsHosted ? 'unverified' : 'n/a';
  let reason = env.windowsHosted ? noBackend : null;
  const extras = [];
  const foreign = [];
  if (backend) {
    try {
      const recs = backend.inspect(root, [...rows.map((r) => ({ path: r.path, probe: r.probe })), ...others.map((p) => ({ path: p }))]);
      rows.forEach((r, i) => { r.win = recs[i]; });
      others.forEach((p, i) => {
        const rec = recs[rows.length + i];
        if (winlinks.classify(rec).kind !== 'lx') return;
        if ((rec.target || '').startsWith(KIT_PREFIX)) {
          extras.push({ path: p, target: rec.target, dir: p.includes('/skills/'), win: rec, problem: 'lx', action: 'recreate', detail: 'WSL-only LX symlink (not a current kit item)' });
        } else {
          foreign.push({ path: p, target: rec.target });
        }
      });
      windows = 'verified';
    } catch (err) {
      reason = err.message;
    }
  }
  for (const r of rows) Object.assign(r, diagnose(r.target, r.node, r.win || null));
  if (windows === 'verified' && [...rows, ...extras].some((r) => r.win && winlinks.classify(r.win).problem && r.problem)) windows = 'problems';

  const gitSymlinks = env.windowsHosted && git.toplevel(root)
    ? git.tryGit(['config', '--local', '--get', 'core.symlinks'], { cwd: root })
    : undefined;
  return { env, windows, reason, rows, extras, foreign, leftovers, gitSymlinks, backend };
}

/**
 * Repair what `survey` found and can safely fix. opts.dryRun lists actions only.
 * opts.scope: 'all' (default) or 'windows' (only LX/junction/absolute conversions: used by sync,
 * which has just written every link itself). Returns { actions, failures, gitChanges }.
 */
function repair(root, modules, manifest, opts = {}) {
  const s = opts.survey || survey(root, modules, manifest, opts);
  const windowsOnly = opts.scope === 'windows';
  const todo = [...s.rows, ...s.extras].filter((r) => r.action && (!windowsOnly || ['lx', 'junction', 'absolute'].includes(r.problem)));
  const actions = [];
  const failures = [];

  for (const rel of s.leftovers) {
    actions.push({ path: rel, what: `remove leftover temporary link ${rel}` });
    if (!opts.dryRun) {
      try { fs.unlinkSync(path.join(root, rel)); } catch (err) { failures.push({ path: rel, error: err.message }); }
    }
  }
  const nativeOk = s.backend && s.windows !== 'unverified';
  for (const r of todo) {
    actions.push({ path: r.path, what: `${r.action} ${r.path} -> ${r.target}${nativeOk ? ' as a native NTFS symlink' : ''}`, problem: r.problem });
  }
  if (s.gitSymlinks !== undefined && s.gitSymlinks !== 'true') {
    actions.push({ path: '.git/config', what: 'set repository-local core.symlinks=true' });
  }
  if (opts.dryRun || !actions.length) return { actions, failures, gitChanges: [], survey: s };

  if (nativeOk) {
    for (const r of todo) fs.mkdirSync(path.join(root, path.dirname(r.path)), { recursive: true });
    let results;
    try {
      results = s.backend.create(root, todo.map((r) => ({ path: r.path, target: r.target, dir: r.dir })));
    } catch (err) {
      results = todo.map((r) => ({ path: r.path, ok: false, error: err.message }));
    }
    for (const res of results) if (!res.ok) failures.push({ path: res.path, error: res.error });
  } else {
    for (const r of todo) {
      try {
        const abs = path.join(root, r.path);
        links.ensureSymlink(abs, path.resolve(path.dirname(abs), r.target), r.dir ? 'dir' : 'file');
      } catch (err) {
        failures.push({ path: r.path, error: err.message });
      }
    }
  }
  if (s.gitSymlinks !== undefined && s.gitSymlinks !== 'true') {
    try { git.git(['config', '--local', 'core.symlinks', 'true'], { cwd: root }); } catch (err) { failures.push({ path: '.git/config', error: err.message }); }
  }
  const touched = todo.map((r) => r.path);
  const gitChanges = touched.length && git.toplevel(root)
    ? (git.tryGit(['status', '--porcelain', '--', ...touched], { cwd: root }) || '').split('\n').filter(Boolean)
    : [];
  return { actions, failures, gitChanges, survey: s };
}

module.exports = { expectedLinks, nodeView, diagnose, survey, repair, backendFor, KIT_PREFIX };
