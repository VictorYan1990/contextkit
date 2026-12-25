'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const platform = require('../cli/lib/platform');
const winlinks = require('../cli/lib/winlinks');

const MOUNTINFO = [
  '60 1 8:48 / / rw,relatime - ext4 /dev/sdd rw,discard,errors=remount-ro',
  '79 82 0:36 / /usr/lib/wsl/drivers ro,nosuid,nodev,noatime - 9p drivers ro,aname=drivers;fmask=222',
  '131 82 0:69 / /mnt/c rw,noatime - 9p C:\\134 rw,aname=drvfs;path=C:\\;uid=1000;gid=1000;symlinkroot=/mnt/',
  '140 82 0:70 / /data/win\\040drive rw,noatime - drvfs D:\\134 rw,case=off',
  '150 82 0:71 / /mnt/e rw - virtiofs drvfsE rw',
].join('\n');

const probe = (over = {}) => ({
  platform: 'linux',
  release: '6.6.87.2-microsoft-standard-WSL2',
  env: { PATH: '/usr/bin:/mnt/c/WINDOWS/System32/WindowsPowerShell/v1.0' },
  mountinfo: () => MOUNTINFO,
  realpath: (p) => p,
  exists: (p) => p.endsWith('WindowsPowerShell/v1.0/powershell.exe'),
  interopEnabled: () => true,
  ...over,
});

test('parseMountInfo unescapes octal sequences and splits fields', () => {
  const m = platform.parseMountInfo(MOUNTINFO);
  assert.equal(m.length, 5);
  assert.deepEqual([m[2].mountPoint, m[2].fsType, m[2].source], ['/mnt/c', '9p', 'C:\\']);
  assert.equal(m[3].mountPoint, '/data/win drive');
});

test('mountFor picks the longest containing mount point', () => {
  const m = platform.parseMountInfo(MOUNTINFO);
  assert.equal(platform.mountFor('/mnt/c/Users/x/repo', m).mountPoint, '/mnt/c');
  assert.equal(platform.mountFor('/mnt/cx/repo', m).mountPoint, '/', 'prefix must end at a path boundary');
  assert.equal(platform.mountFor('/data/win drive/r', m).mountPoint, '/data/win drive');
  assert.equal(platform.mountFor('/home/u/repo', m).mountPoint, '/');
});

test('isWindowsMount recognises drvfs, 9p aname=drvfs, and virtiofs DrvFs; not ext4 or other 9p', () => {
  const m = platform.parseMountInfo(MOUNTINFO);
  assert.deepEqual(m.map(platform.isWindowsMount), [false, false, true, true, true]);
});

test('detect distinguishes the four environments by filesystem, not by path', () => {
  assert.equal(platform.detect('/home/u/r', probe({ platform: 'darwin', release: '23.0.0' })).kind, 'posix');
  assert.equal(platform.detect('/home/u/r', probe({ release: '6.8.0-generic', env: {} })).kind, 'posix');
  assert.equal(platform.detect('/home/u/r', probe()).kind, 'wsl-linux-fs');
  const win = platform.detect('/data/win drive/r', probe());
  assert.equal(win.kind, 'wsl-windows-fs', 'a drive mounted outside /mnt is still Windows-hosted');
  assert.equal(win.windowsHosted, true);
  assert.match(win.powershell, /powershell\.exe$/);
  // A symlink from the Linux side into a Windows volume resolves to the volume.
  assert.equal(platform.detect('/home/u/link-to-c', probe({ realpath: () => '/mnt/c/repo' })).kind, 'wsl-windows-fs');
  const native = platform.detect('C:\\repo', probe({ platform: 'win32', release: '10.0.26100', env: {} }));
  assert.deepEqual([native.kind, native.windowsHosted, native.powershell], ['windows', true, 'powershell.exe']);
});

test('detect reports why the Windows side cannot be reached', () => {
  const off = platform.detect('/mnt/c/r', probe({ interopEnabled: () => false }));
  assert.equal(off.powershell, null);
  assert.match(off.reason, /interop is disabled/);
  const nops = platform.detect('/mnt/c/r', probe({ exists: () => false }));
  assert.match(nops.reason, /powershell\.exe not found/);
  const optout = platform.detect('/mnt/c/r', probe({ env: { CONTEXTKIT_INTEROP: 'off' } }));
  assert.match(optout.reason, /CONTEXTKIT_INTEROP/);
  // Without Windows dirs on PATH, System32 on a Windows mount is found.
  const found = platform.detect('/mnt/c/r', probe({ env: { PATH: '/usr/bin' } }));
  assert.equal(found.powershell, '/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe');
});

test('classify maps reparse tags and flags each interop problem', () => {
  const base = { exists: true, relative: true, readable: true };
  const c = (rec) => winlinks.classify(rec);
  assert.deepEqual(c({ ...base, tag: 0xa000000c }), { kind: 'native', problem: null });
  assert.deepEqual(c({ ...base, tag: 0xa000001d, readable: false }), { kind: 'lx', problem: 'lx' });
  assert.deepEqual(c({ ...base, tag: 0xa0000003, relative: false }), { kind: 'junction', problem: 'junction' });
  assert.deepEqual(c({ ...base, tag: 0x8000001b }), { kind: 'other-reparse', problem: 'other-reparse' });
  assert.deepEqual(c({ exists: true, readable: true }), { kind: 'plain', problem: 'plain' });
  assert.deepEqual(c({ exists: false }), { kind: 'missing', problem: 'missing' });
  assert.deepEqual(c({ ...base, tag: 0xa000000c, relative: false }), { kind: 'native', problem: 'absolute' });
  assert.deepEqual(c({ ...base, tag: 0xa000000c, readable: false }), { kind: 'native', problem: 'dangling' });
  assert.deepEqual(c({ ...base, tag: 0xa000000c, probe: false }), { kind: 'native', problem: 'probe' });
  assert.equal(winlinks.tagHex(0xa000001d), '0xA000001D');
});

test('path normalisation and the PowerShell request round-trip', () => {
  assert.equal(winlinks.toWindows('../../.contextkit/skills/a b'), '..\\..\\.contextkit\\skills\\a b');
  assert.equal(winlinks.toPosixSep('..\\.agents\\skills'), '../.agents/skills');
  const lines = ['create\u001f.claude\\skills\u001f..\\.agents\\skills\u001f1', 'inspect\u001fé\u001f'];
  const b64 = winlinks.script(lines).match(/FromBase64String\('([^']+)'\)/)[1];
  assert.equal(Buffer.from(b64, 'base64').toString('utf8'), lines.join('\n'));
});
