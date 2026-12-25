'use strict';

/**
 * Windows-side view of links, through powershell.exe (native Windows, or WSL
 * interop). Node cannot do this alone: from WSL every symlink looks the same,
 * and native Windows Node cannot even lstat a WSL-only (LX) symlink. One
 * powershell.exe call per batch compiles a small C# helper that reads reparse
 * points with FSCTL_GET_REPARSE_POINT and creates links with
 * CreateSymbolicLinkW(SYMBOLIC_LINK_FLAG_ALLOW_UNPRIVILEGED_CREATE), which
 * works without elevation when Developer Mode is on. See the knowledge entry
 * `windows-symlinks-and-junctions`.
 */

const { execFileSync } = require('node:child_process');

const TAGS = {
  SYMLINK: 0xa000000c, // IO_REPARSE_TAG_SYMLINK: native NTFS symlink
  MOUNT_POINT: 0xa0000003, // IO_REPARSE_TAG_MOUNT_POINT: junction
  LX_SYMLINK: 0xa000001d, // IO_REPARSE_TAG_LX_SYMLINK: WSL-only symlink
};
const TMP_SUFFIX = '.contextkit-tmp';

// C# 5 (.NET Framework, Windows PowerShell 5.1): no interpolation, no `out var`.
const HELPER = String.raw`
using System;
using System.IO;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class ContextkitLinks {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern SafeFileHandle CreateFileW(string n, uint a, uint s, IntPtr sa, uint d, uint f, IntPtr t);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool DeviceIoControl(SafeFileHandle h, uint c, IntPtr i, int il, byte[] o, int ol, out int r, IntPtr ov);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  [return: MarshalAs(UnmanagedType.I1)]
  static extern bool CreateSymbolicLinkW(string link, string target, int flags);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern uint GetFileAttributesW(string p);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool RemoveDirectoryW(string p);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool DeleteFileW(string p);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool MoveFileW(string a, string b);

  const uint INVALID = 0xFFFFFFFF, DIR = 0x10, REPARSE = 0x400;

  static string Q(string s) {
    if (s == null) return "null";
    var b = new StringBuilder("\"");
    foreach (char c in s) {
      if (c == '"' || c == '\\') { b.Append('\\'); b.Append(c); }
      else if (c < 0x20 || c > 0x7e) b.Append("\\u" + ((int)c).ToString("x4"));
      else b.Append(c);
    }
    return b.Append('"').ToString();
  }
  static string Err(int code) { return new System.ComponentModel.Win32Exception(code).Message + " (" + code + ")"; }

  static string Inspect(string p, string probe) {
    var o = new List<string>();
    o.Add("\"path\":" + Q(p));
    uint at = GetFileAttributesW(p);
    if (at == INVALID) {
      int e = Marshal.GetLastWin32Error();
      o.Add((e == 2 || e == 3) ? "\"exists\":false" : "\"exists\":false,\"error\":" + Q(Err(e)));
      return "{" + string.Join(",", o) + "}";
    }
    o.Add("\"exists\":true");
    o.Add("\"dir\":" + ((at & DIR) != 0 ? "true" : "false"));
    if ((at & REPARSE) != 0) {
      using (var h = CreateFileW(p, 0, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
        var buf = new byte[16384]; int n;
        if (h.IsInvalid || !DeviceIoControl(h, 0x000900A8, IntPtr.Zero, 0, buf, buf.Length, out n, IntPtr.Zero)) {
          o.Add("\"error\":" + Q(Err(Marshal.GetLastWin32Error())));
        } else {
          uint tag = BitConverter.ToUInt32(buf, 0);
          int len = BitConverter.ToUInt16(buf, 4);
          o.Add("\"tag\":" + tag);
          string target = null; bool rel = false;
          if (tag == 0xA000000C || tag == 0xA0000003) {
            int head = tag == 0xA000000C ? 20 : 16;
            int so = BitConverter.ToUInt16(buf, 8), sl = BitConverter.ToUInt16(buf, 10);
            int po = BitConverter.ToUInt16(buf, 12), pl = BitConverter.ToUInt16(buf, 14);
            target = pl > 0 ? Encoding.Unicode.GetString(buf, head + po, pl) : Encoding.Unicode.GetString(buf, head + so, sl);
            if (tag == 0xA000000C) rel = (BitConverter.ToUInt32(buf, 16) & 1) != 0;
          } else if (tag == 0xA000001D && len >= 4) {
            target = Encoding.UTF8.GetString(buf, 12, len - 4);
            rel = !target.StartsWith("/");
          }
          o.Add("\"target\":" + Q(target));
          o.Add("\"relative\":" + (rel ? "true" : "false"));
        }
      }
    }
    // Traverse the way a Windows-native tool would: list a directory, open a file.
    try {
      if ((at & DIR) != 0) Directory.GetFileSystemEntries(p); else File.OpenRead(p).Dispose();
      o.Add("\"readable\":true");
    } catch (Exception ex) { o.Add("\"readable\":false,\"readError\":" + Q(ex.Message)); }
    if (probe != "") {
      try { File.OpenRead(Path.Combine(p, probe)).Dispose(); o.Add("\"probe\":true"); }
      catch (Exception ex) { o.Add("\"probe\":false,\"probeError\":" + Q(ex.Message)); }
    }
    return "{" + string.Join(",", o) + "}";
  }

  static bool Remove(string p) {
    uint at = GetFileAttributesW(p);
    return (at & DIR) != 0 ? RemoveDirectoryW(p) : DeleteFileW(p);
  }

  // Create the native link beside the old one, then swap it in, so a failed
  // create never costs the existing link. Only ever replaces a reparse point.
  static string Create(string p, string target, bool dir) {
    string tmp = p + "${TMP_SUFFIX}";
    uint at = GetFileAttributesW(tmp);
    if (at != INVALID && (at & REPARSE) != 0) Remove(tmp);
    int flags = (dir ? 1 : 0) | 2;
    if (!CreateSymbolicLinkW(tmp, target, flags)) {
      int e = Marshal.GetLastWin32Error();
      if (e == 87 && CreateSymbolicLinkW(tmp, target, flags & 1)) e = 0; // Windows before 10 1703: no unprivileged flag
      if (e != 0) return "{\"path\":" + Q(p) + ",\"ok\":false,\"error\":" + Q(Err(e)) + ",\"code\":" + e + "}";
    }
    at = GetFileAttributesW(p);
    if (at != INVALID) {
      if ((at & REPARSE) == 0) { Remove(tmp); return "{\"path\":" + Q(p) + ",\"ok\":false,\"error\":\"exists and is not a link; left untouched\"}"; }
      if (!Remove(p)) { int e = Marshal.GetLastWin32Error(); Remove(tmp); return "{\"path\":" + Q(p) + ",\"ok\":false,\"error\":" + Q(Err(e)) + "}"; }
    }
    if (!MoveFileW(tmp, p)) return "{\"path\":" + Q(p) + ",\"ok\":false,\"error\":" + Q("old link removed, new one left at " + tmp + ": " + Err(Marshal.GetLastWin32Error())) + "}";
    return "{\"path\":" + Q(p) + ",\"ok\":true}";
  }

  // Input: one op per line, fields separated by U+001F: inspect|path|probe, create|path|target|dir.
  public static string Run(string input) {
    var outp = new List<string>();
    foreach (string line in input.Split('\n')) {
      if (line.Length == 0) continue;
      string[] f = line.Split('\u001f');
      outp.Add(f[0] == "inspect" ? Inspect(f[1], f[2]) : Create(f[1], f[2], f[3] == "1"));
    }
    return "[" + string.Join(",", outp) + "]";
  }
}
`;

const toWindows = (p) => p.replace(/\//g, '\\');
const toPosixSep = (p) => (p == null ? p : p.replace(/\\/g, '/'));

/** The PowerShell program for one batch. Input travels base64-encoded, output as ASCII-only JSON. */
function script(lines) {
  const input = Buffer.from(lines.join('\n'), 'utf8').toString('base64');
  return [
    "$ErrorActionPreference = 'Stop'",
    `Add-Type -TypeDefinition @'\n${HELPER}\n'@`,
    `[ContextkitLinks]::Run([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${input}')))`,
  ].join('\n');
}

class InteropError extends Error {
  constructor(msg) {
    super(msg);
    this.name = 'InteropError';
  }
}

/**
 * Real backend: runs batches through `exe` (a powershell.exe path) with the
 * consumer root as working directory, so every path stays relative. WSL
 * interop translates a DrvFs working directory to its Windows path.
 */
function powershellBackend(exe) {
  const run = (root, lines) => {
    if (!lines.length) return [];
    const encoded = Buffer.from(script(lines), 'utf16le').toString('base64');
    let out;
    try {
      out = execFileSync(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
        cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000, windowsHide: true,
      });
    } catch (err) {
      const detail = (err.stderr || err.message || '').toString().trim().split('\n').slice(0, 3).join(' ');
      throw new InteropError(`powershell.exe failed: ${detail}`);
    }
    const json = out.slice(out.indexOf('['), out.lastIndexOf(']') + 1);
    try {
      return JSON.parse(json);
    } catch {
      throw new InteropError(`unexpected powershell.exe output: ${out.trim().slice(0, 200)}`);
    }
  };
  return {
    name: 'powershell',
    /** entries: [{ path (posix, relative to root), probe? }] -> raw records, same order. */
    inspect(root, entries) {
      const recs = run(root, entries.map((e) => ['inspect', toWindows(e.path), e.probe || ''].join('\u001f')));
      return recs.map((r, i) => ({ ...r, path: entries[i].path, target: toPosixSep(r.target) }));
    },
    /** specs: [{ path, target (posix, relative), dir }] -> [{ path, ok, error? }]. */
    create(root, specs) {
      const recs = run(root, specs.map((s) => ['create', toWindows(s.path), toWindows(s.target), s.dir ? '1' : '0'].join('\u001f')));
      return recs.map((r, i) => ({ ...r, path: specs[i].path }));
    },
  };
}

/**
 * Classify a raw inspect record:
 *   missing | native | lx | junction | other-reparse | plain
 * plus `problem` (null when a Windows-native tool can use it as a link).
 */
function classify(rec) {
  if (!rec || !rec.exists) return { kind: 'missing', problem: rec?.error ? 'unreadable' : 'missing' };
  let kind;
  if (rec.tag === undefined) kind = rec.error ? 'other-reparse' : 'plain';
  else if (rec.tag === TAGS.SYMLINK) kind = 'native';
  else if (rec.tag === TAGS.LX_SYMLINK) kind = 'lx';
  else if (rec.tag === TAGS.MOUNT_POINT) kind = 'junction';
  else kind = 'other-reparse';
  let problem = null;
  if (kind === 'lx') problem = 'lx';
  else if (kind === 'junction') problem = 'junction';
  else if (kind === 'other-reparse') problem = 'other-reparse';
  else if (kind === 'plain') problem = 'plain';
  else if (!rec.relative) problem = 'absolute';
  else if (!rec.readable) problem = 'dangling';
  else if (rec.probe === false) problem = 'probe';
  return { kind, problem };
}

const tagHex = (tag) => (tag === undefined ? null : `0x${tag.toString(16).toUpperCase().padStart(8, '0')}`);

module.exports = { TAGS, TMP_SUFFIX, HELPER, InteropError, powershellBackend, classify, script, tagHex, toWindows, toPosixSep };
