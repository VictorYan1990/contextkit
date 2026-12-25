'use strict';

const fs = require('node:fs');
const path = require('node:path');
const log = require('../lib/log');
const paths = require('../lib/paths');
const doctor = require('../lib/doctor');
const manifestLib = require('../lib/manifest');
const repair = require('../lib/repair');
const { moduleList } = require('../lib/sync');
const { validate } = require('../lib/validate');

function check(root) {
  const { ok, checks } = doctor.run(root);
  for (const c of checks) {
    if (c.level === 'ok') log.ok(c.msg);
    else if (c.level === 'warn') log.warn(c.msg);
    else log.fail(c.msg);
  }
  log.info(ok ? 'doctor: all checks passed' : 'doctor: FAILED');
  return ok ? 0 : 1;
}

/**
 * Recreate only the contextkit-owned links that are missing, point at the wrong
 * or an absolute target, are junctions, or are WSL-only LX symlinks on a
 * Windows-hosted checkout; set repository-local core.symlinks there. Never
 * touches a real file or directory, never changes link mode to copy.
 */
function fix(root, dryRun) {
  const manifest = manifestLib.read(root);
  if (!manifest) throw new Error(`${paths.MANIFEST} not found in ${root}. Run \`contextkit init\`.`);
  const mods = moduleList(root, manifest).filter((m) => fs.existsSync(m.dir));
  const r = repair.repair(root, mods, manifest, { dryRun });
  const s = r.survey;
  if (s.env.windowsHosted && s.windows === 'unverified') {
    log.warn(`Windows side not reachable (${s.reason}); links can be checked and fixed from WSL only, `
      + 'and links created from WSL may be WSL-only. Run `contextkit doctor --fix` from Windows, or enable interop.');
  }
  for (const a of r.actions) log.step(`${dryRun ? 'would ' : ''}${a.what}${a.problem ? ` [${a.problem}]` : ''}`);
  for (const row of [...s.rows].filter((x) => x.problem && !x.action)) log.warn(`not fixed automatically: ${row.path}: ${row.detail || row.problem}`);
  for (const f of r.failures) log.fail(`${f.path}: ${f.error}`);
  if (!r.actions.length) log.ok('nothing to fix');
  if (dryRun) return 0;
  if (r.gitChanges.length) log.warn(`git sees changes in repaired paths (review before committing):\n  ${r.gitChanges.join('\n  ')}`);
  else if (r.actions.length) log.ok('git: no working-tree changes from the repair (targets and mode 120000 preserved)');
  log.info('');
  const code = check(root);
  return r.failures.length ? 1 : code;
}

module.exports = {
  summary: 'Check links, manifest, clones, collisions, and Windows interop; exit 1 on failure. Writes only with --fix.',
  usage: 'doctor [--fix [--dry-run]]',
  run({ root, flags }) {
    // Inside a module repo (no manifest, has module.json): validate instead.
    if (!fs.existsSync(paths.manifestPath(root)) && fs.existsSync(path.join(root, 'module.json'))) {
      const { errors, warnings, summary } = validate(root);
      for (const w of warnings) log.warn(w);
      for (const e of errors) log.fail(e);
      log.info(`module checkout: ${summary}`);
      return errors.length ? 1 : 0;
    }
    if (flags.fix) return fix(root, Boolean(flags['dry-run']));
    if (flags['dry-run']) throw new Error('--dry-run only applies with --fix');
    return check(root);
  },
};
