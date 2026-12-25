'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { mkTmp, write, skill, makeModule, makeConsumer, ck, readlink, isLink, git } = require('./helpers');
const repair = require('../cli/lib/repair');
const doctor = require('../cli/lib/doctor');
const manifestLib = require('../cli/lib/manifest');
const { moduleList } = require('../cli/lib/sync');
const { TAGS } = require('../cli/lib/winlinks');

const WSL_ON_WINDOWS = { kind: 'wsl-windows-fs', windowsHosted: true, powershell: 'fake', reason: null };

/**
 * Stand-in for the PowerShell backend on a Linux temp dir. Links listed in
 * `lx` report the WSL-only tag, as WSL's own `ln -s` would leave them on DrvFs;
 * `create` swaps in a real symlink and marks it native. `failOn` simulates a
 * per-link Windows failure.
 */
function fakeBackend({ lx = new Set(), failOn = new Set() } = {}) {
  const calls = { inspect: 0, create: [] };
  return {
    lx,
    calls,
    inspect(root, entries) {
      calls.inspect += 1;
      return entries.map(({ path: rel, probe }) => {
        const abs = path.join(root, rel);
        const st = fs.lstatSync(abs, { throwIfNoEntry: false });
        if (!st) return { path: rel, exists: false };
        if (!st.isSymbolicLink()) return { path: rel, exists: true, dir: st.isDirectory(), readable: true };
        const isLx = lx.has(rel);
        const rec = {
          path: rel, exists: true, dir: !isLx && fs.existsSync(abs) && fs.statSync(abs).isDirectory(),
          tag: isLx ? TAGS.LX_SYMLINK : TAGS.SYMLINK, target: readlink(abs), relative: !path.isAbsolute(readlink(abs)),
          readable: !isLx && fs.existsSync(abs),
        };
        if (probe) rec.probe = !isLx && fs.existsSync(path.join(abs, probe));
        return rec;
      });
    },
    create(root, specs) {
      calls.create.push(...specs.map((s) => s.path));
      return specs.map((s) => {
        if (failOn.has(s.path)) return { path: s.path, ok: false, error: 'simulated failure' };
        const abs = path.join(root, s.path);
        const st = fs.lstatSync(abs, { throwIfNoEntry: false });
        if (st && !st.isSymbolicLink()) return { path: s.path, ok: false, error: 'exists and is not a link; left untouched' };
        if (st) fs.unlinkSync(abs);
        fs.symlinkSync(s.target, abs);
        lx.delete(s.path);
        return { path: s.path, ok: true };
      });
    },
  };
}

function installed() {
  const base = mkTmp('repair');
  const central = makeModule(path.join(base, 'central'), { name: 'central', kind: 'central', skills: ['alpha', 'beta'], personas: ['reviewer'] });
  const consumer = makeConsumer(path.join(base, 'consumer'));
  const r = ck(['init', '--source', central, '--no-doctor'], consumer);
  assert.equal(r.code, 0, r.out);
  git(['add', '-A'], consumer);
  git(['commit', '-q', '-m', 'contextkit'], consumer);
  const manifest = manifestLib.read(consumer);
  return { consumer, manifest, mods: moduleList(consumer, manifest) };
}

const ALL_LINKS = ['.claude/skills', '.claude/agents', '.cursor/skills', '.cursor/agents',
  '.agents/skills/alpha', '.agents/skills/beta', '.agents/personas/reviewer.md'];

test('diagnose: each failure mode gets a problem and only link-shaped ones get an action', () => {
  const d = (node, win) => repair.diagnose('../.agents/skills', node, win);
  const lx = { exists: true, tag: TAGS.LX_SYMLINK, target: '../.agents/skills', relative: true, readable: false };
  assert.deepEqual(d({ kind: 'link', target: '../.agents/skills', resolves: true }, lx).action, 'recreate');
  assert.equal(d({ kind: 'unreadable', error: 'EACCES' }, lx).problem, 'lx', 'native Windows Node cannot lstat LX links');
  assert.equal(d({ kind: 'link', target: '/mnt/c/r/.agents/skills', resolves: true }, { exists: true, tag: TAGS.MOUNT_POINT, target: 'C:/r/.agents/skills' }).problem, 'junction');
  assert.deepEqual(d({ kind: 'link', target: '/abs/.agents/skills', resolves: true }, null), {
    problem: 'absolute', action: 'recreate', detail: 'absolute target /abs/.agents/skills, expected ../.agents/skills',
  });
  assert.equal(d({ kind: 'link', target: '../elsewhere', resolves: true }, null).problem, 'wrong-target');
  assert.deepEqual([d({ kind: 'plain', text: '../.agents/skills' }, null).problem, d({ kind: 'plain', text: '../.agents/skills' }, null).action], ['text-link', null]);
  assert.deepEqual([d({ kind: 'plain', dir: true }, null).problem, d({ kind: 'plain', dir: true }, null).action], ['plain', null]);
  assert.deepEqual(d({ kind: 'missing' }, null), { problem: 'missing', action: 'create' });
  assert.equal(d({ kind: 'link', target: '../.agents/skills', resolves: false }, null).problem, 'dangling');
  const native = { exists: true, tag: TAGS.SYMLINK, target: '../.agents/skills', relative: true, readable: true };
  assert.deepEqual(d({ kind: 'link', target: '../.agents/skills', resolves: true }, native), { problem: null, action: null });
  assert.equal(d({ kind: 'link', target: '../.agents/skills', resolves: true }, { ...native, probe: false }).problem, 'skill-unreadable');
});

test('repair converts WSL-only links in place, preserves targets, protects project content, and is idempotent', () => {
  const { consumer, manifest, mods } = installed();
  // Project-owned content that must survive: a real skill dir, and a project link (not into .contextkit) that is also LX.
  write(path.join(consumer, '.agents/skills/mine/SKILL.md'), skill('mine'));
  fs.symlinkSync('../../docs/shared-skill', path.join(consumer, '.agents/skills/shared'));
  const before = Object.fromEntries(ALL_LINKS.map((l) => [l, readlink(path.join(consumer, l))]));
  const backend = fakeBackend({ lx: new Set([...ALL_LINKS, '.agents/skills/shared']) });
  const opts = { env: WSL_ON_WINDOWS, backend };

  const s = repair.survey(consumer, mods, manifest, opts);
  assert.equal(s.windows, 'problems');
  assert.deepEqual(s.rows.filter((r) => r.problem === 'lx').map((r) => r.path).sort(), [...ALL_LINKS].sort());
  assert.equal(s.gitSymlinks, null, 'core.symlinks unset');
  const first = doctor.run(consumer, opts).checks.map((c) => c.msg).join('\n');
  assert.match(first, /\.claude\/skills: WSL-only LX symlink/);
  assert.match(first, /\.agents\/skills\/shared is your own link, and WSL-only.*mklink \/D/);
  assert.equal(doctor.run(consumer, opts).ok, false);

  const dry = repair.repair(consumer, mods, manifest, { ...opts, dryRun: true });
  assert.equal(dry.actions.length, ALL_LINKS.length + 1, 'every LX kit link plus core.symlinks');
  assert.equal(backend.calls.create.length, 0, 'dry run creates nothing');
  assert.throws(() => git(['config', '--local', '--get', 'core.symlinks'], consumer), 'dry run leaves core.symlinks unset');

  const r = repair.repair(consumer, mods, manifest, opts);
  assert.deepEqual(r.failures, []);
  assert.deepEqual([...backend.calls.create].sort(), [...ALL_LINKS].sort(), 'only kit links are recreated');
  for (const l of ALL_LINKS) assert.equal(readlink(path.join(consumer, l)), before[l], `${l} keeps its relative target`);
  assert.deepEqual(r.gitChanges, [], 'no git working-tree change');
  assert.equal(git(['config', '--local', '--get', 'core.symlinks'], consumer), 'true');
  assert.ok(fs.existsSync(path.join(consumer, '.agents/skills/mine/SKILL.md')), 'project skill untouched');
  assert.ok(backend.lx.has('.agents/skills/shared'), 'project-owned link untouched');
  assert.equal(readlink(path.join(consumer, '.agents/skills/shared')), '../../docs/shared-skill');

  const again = repair.repair(consumer, mods, manifest, opts);
  assert.deepEqual(again.actions, [], 'second run has nothing to do');
  const d = doctor.run(consumer, opts);
  assert.equal(d.ok, true, d.checks.filter((c) => c.level === 'fail').map((c) => c.msg).join('\n'));
  assert.match(d.checks.map((c) => c.msg).join('\n'), /Windows interop verified: 7 link/);
});

test('repair survives a partial failure and finishes on the next run', () => {
  const { consumer, manifest, mods } = installed();
  const backend = fakeBackend({ lx: new Set(ALL_LINKS), failOn: new Set(['.agents/skills/beta']) });
  const opts = { env: WSL_ON_WINDOWS, backend };
  const r = repair.repair(consumer, mods, manifest, opts);
  assert.deepEqual(r.failures.map((f) => f.path), ['.agents/skills/beta']);
  assert.equal(readlink(path.join(consumer, '.agents/skills/beta')), '../../.contextkit/skills/beta', 'failed link is left as it was');
  assert.deepEqual([...backend.lx], ['.agents/skills/beta']);
  const r2 = repair.repair(consumer, mods, manifest, { env: WSL_ON_WINDOWS, backend: fakeBackend({ lx: backend.lx }) });
  assert.deepEqual(r2.failures, []);
  assert.deepEqual(r2.actions.map((a) => a.path), ['.agents/skills/beta'], 'only the remaining link');
});

test('repair never replaces a real file or directory at a kit path, and reports text-file links', () => {
  const { consumer, manifest, mods } = installed();
  fs.unlinkSync(path.join(consumer, '.cursor/skills'));
  fs.writeFileSync(path.join(consumer, '.cursor/skills'), '../.agents/skills'); // what core.symlinks=false checks out
  fs.unlinkSync(path.join(consumer, '.cursor/agents'));
  write(path.join(consumer, '.cursor/agents/notes.md'), 'mine');
  const opts = { env: WSL_ON_WINDOWS, backend: fakeBackend() };
  const r = repair.repair(consumer, mods, manifest, opts);
  assert.deepEqual(r.actions.map((a) => a.path), ['.git/config']);
  assert.equal(fs.readFileSync(path.join(consumer, '.cursor/agents/notes.md'), 'utf8'), 'mine');
  const msgs = doctor.run(consumer, opts).checks.map((c) => c.msg).join('\n');
  assert.match(msgs, /\.cursor\/skills: plain text file holding the link target.*git config core\.symlinks true/);
  assert.match(msgs, /\.cursor\/agents is not a symlink \(plain directory\)/);
});

test('doctor says "not verified" instead of passing silently when Windows is unreachable', () => {
  const { consumer } = installed();
  const d = doctor.run(consumer, { env: { ...WSL_ON_WINDOWS, powershell: null, reason: 'WSL interop is disabled' }, backend: null, reason: 'WSL interop is disabled' });
  const warn = d.checks.filter((c) => c.level === 'warn').map((c) => c.msg).join('\n');
  assert.match(warn, /Windows interop NOT verified \(WSL interop is disabled\)/);
  assert.doesNotMatch(d.checks.map((c) => c.msg).join('\n'), /interop verified/);
});

test('doctor --fix on a POSIX checkout restores missing and absolute links, touches nothing else', () => {
  const { consumer } = installed();
  fs.unlinkSync(path.join(consumer, '.claude/skills'));
  fs.unlinkSync(path.join(consumer, '.agents/skills/alpha'));
  fs.symlinkSync(path.join(consumer, '.contextkit/skills/alpha'), path.join(consumer, '.agents/skills/alpha'));
  write(path.join(consumer, '.agents/skills/mine/SKILL.md'), skill('mine'));
  assert.equal(ck(['doctor'], consumer).code, 1);
  const dry = ck(['doctor', '--fix', '--dry-run'], consumer);
  assert.equal(dry.code, 0, dry.out);
  assert.match(dry.out, /would create \.claude\/skills -> \.\.\/\.agents\/skills/);
  assert.match(dry.out, /would recreate \.agents\/skills\/alpha -> \.\.\/\.\.\/\.contextkit\/skills\/alpha/);
  assert.equal(isLink(path.join(consumer, '.claude/skills')), false, 'dry run wrote nothing');
  const r = ck(['doctor', '--fix'], consumer);
  assert.equal(r.code, 0, r.out);
  assert.equal(readlink(path.join(consumer, '.claude/skills')), '../.agents/skills');
  assert.equal(readlink(path.join(consumer, '.agents/skills/alpha')), '../../.contextkit/skills/alpha');
  assert.ok(fs.existsSync(path.join(consumer, '.agents/skills/mine/SKILL.md')));
  assert.match(r.out, /doctor: all checks passed/);
  assert.match(ck(['doctor', '--fix'], consumer).out, /nothing to fix/);
  assert.match(ck(['doctor', '--dry-run'], consumer).out, /only applies with --fix/);
});
