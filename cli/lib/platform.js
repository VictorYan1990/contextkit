'use strict';

/**
 * Where is this consumer checkout, as far as symlinks are concerned?
 *
 *   posix           Linux or macOS on a native filesystem
 *   wsl-linux-fs    WSL, checkout on the distro's own filesystem (ext4)
 *   wsl-windows-fs  WSL, checkout on a Windows volume mounted through DrvFs
 *   windows         native Windows
 *
 * Decided from the filesystem the checkout is mounted on (/proc/self/mountinfo),
 * not from path prefixes such as /mnt/c: drives can be mounted anywhere.
 * `windowsHosted` means Windows-native tools may open the checkout, so its
 * links must be native NTFS symlinks, not WSL-only LX symlinks.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/** Undo mountinfo's octal escapes (\040 space, \134 backslash). */
const unescapeMount = (s) => s.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));

/** Parse /proc/self/mountinfo into [{ mountPoint, fsType, source, options }]. */
function parseMountInfo(text) {
  const mounts = [];
  for (const line of text.split('\n')) {
    const sep = line.indexOf(' - ');
    if (sep === -1) continue;
    const pre = line.slice(0, sep).split(' ');
    const post = line.slice(sep + 3).split(' ');
    if (pre.length < 5 || post.length < 2) continue;
    mounts.push({
      mountPoint: unescapeMount(pre[4]),
      fsType: post[0],
      source: unescapeMount(post[1]),
      options: `${pre[5] || ''},${post[2] || ''}`,
    });
  }
  return mounts;
}

/** The mount that contains `p` (longest mount-point prefix; later mounts win ties). */
function mountFor(p, mounts) {
  let best = null;
  for (const m of mounts) {
    const mp = m.mountPoint;
    const inside = p === mp || mp === '/' || p.startsWith(mp.endsWith('/') ? mp : `${mp}/`);
    if (inside && (!best || mp.length >= best.mountPoint.length)) best = m;
  }
  return best;
}

/** True for a Windows volume as WSL mounts it: drvfs (WSL 1), 9p or virtiofs with a DrvFs source (WSL 2). */
function isWindowsMount(m) {
  if (!m) return false;
  if (m.fsType === 'drvfs') return true;
  if (/(^|[,;])aname=drvfs([,;]|$)/.test(m.options)) return true;
  return ['9p', 'virtiofs'].includes(m.fsType) && /^[A-Za-z]:[\\/]?$|^drvfs/i.test(m.source);
}

const isWsl = ({ platform, release, env }) => platform === 'linux'
  && (/microsoft|wsl/i.test(release) || Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP));

/** First existing powershell.exe: $CONTEXTKIT_POWERSHELL, then PATH, then System32 on each Windows mount. */
function findPowerShell({ env, mounts, exists }) {
  if (env.CONTEXTKIT_POWERSHELL) return exists(env.CONTEXTKIT_POWERSHELL) ? env.CONTEXTKIT_POWERSHELL : null;
  const sep = env.PATH && env.PATH.includes(';') ? ';' : ':';
  const candidates = (env.PATH || '').split(sep).filter(Boolean).map((d) => path.join(d, 'powershell.exe'));
  for (const m of mounts.filter(isWindowsMount)) {
    candidates.push(path.posix.join(m.mountPoint, 'Windows/System32/WindowsPowerShell/v1.0/powershell.exe'));
  }
  return candidates.find(exists) || null;
}

function defaultProbe() {
  return {
    platform: process.platform,
    release: os.release(),
    env: process.env,
    mountinfo: () => fs.readFileSync('/proc/self/mountinfo', 'utf8'),
    realpath: (p) => fs.realpathSync(p),
    exists: (p) => fs.existsSync(p),
    interopEnabled: () => {
      try {
        return /^enabled/m.test(fs.readFileSync('/proc/sys/fs/binfmt_misc/WSLInterop', 'utf8'))
          || /^enabled/m.test(fs.readFileSync('/proc/sys/fs/binfmt_misc/WSLInterop-late', 'utf8'));
      } catch {
        return fs.existsSync('/proc/sys/fs/binfmt_misc/WSLInterop') || fs.existsSync('/proc/sys/fs/binfmt_misc/WSLInterop-late');
      }
    },
  };
}

/**
 * Detect the environment of `root`. Returns
 *   { kind, windowsHosted, powershell: path|null, reason: string|null }
 * where `powershell` is set only when Windows-side checks can actually run,
 * and `reason` says why they cannot when `windowsHosted` is true.
 * `probe` is injectable for tests.
 */
function detect(root, probe = defaultProbe()) {
  const { env } = probe;
  const disabled = /^(0|off|false|no)$/i.test(env.CONTEXTKIT_INTEROP || '');
  if (probe.platform === 'win32') {
    const ps = disabled ? null : findPowerShell({ env, mounts: [], exists: probe.exists }) || 'powershell.exe';
    return { kind: 'windows', windowsHosted: true, powershell: ps, reason: disabled ? 'CONTEXTKIT_INTEROP is off' : null };
  }
  if (!isWsl(probe)) return { kind: 'posix', windowsHosted: false, powershell: null, reason: null };

  let mounts = [];
  let real = root;
  try {
    mounts = parseMountInfo(probe.mountinfo());
    real = probe.realpath(root);
  } catch { /* fall through: unknown mount means not Windows-hosted */ }
  const mount = mountFor(real, mounts);
  if (!isWindowsMount(mount)) return { kind: 'wsl-linux-fs', windowsHosted: false, powershell: null, reason: null };

  let reason = null;
  let ps = null;
  if (disabled) reason = 'CONTEXTKIT_INTEROP is off';
  else if (!probe.interopEnabled()) reason = 'WSL interop is disabled ([interop] enabled=false in /etc/wsl.conf)';
  else if (!(ps = findPowerShell({ env, mounts, exists: probe.exists }))) reason = 'powershell.exe not found on PATH or under any Windows mount';
  return { kind: 'wsl-windows-fs', windowsHosted: true, powershell: ps, reason, mount: mount.mountPoint };
}

module.exports = { parseMountInfo, mountFor, isWindowsMount, isWsl, findPowerShell, detect, defaultProbe };
