// Scans a log for things that identify the player or their PC. A hit refuses the submission.
// Only the kind and line number are reported, never the matched text, and the log is never
// written anywhere.
//
// Placeholders are allowed where a scrubbed log puts them: <private>, <user>, [user], %USERNAME%,
// $HOME, ~, ***. The launcher's scrub replaces the home folder with <private>.

const PLACEHOLDER = /^(<[^>\r\n]*>|\[[^\]\r\n]*\]|%[A-Za-z_]+%|\$\{?[A-Za-z_]+\}?|~|\*+|public|default|default user|all users|shared)(?=$|[\s\\/.,;:)'"])/i;

const HOME = /(?:^|[^A-Za-z0-9_])(?:[A-Za-z]:)?[\\/]+(?:Users|home|Documents and Settings)[\\/]+([^\\/\r\n"'`\t]+)/gi;
const USER_KEY = /\b(?:user[ _-]?name|login[ _-]?name|logname)\s*[:=]\s*(?![<[%$*~])\S/i;
const USER_ENV = /\bUSER=(?![<[%$*~])\S/;
const EMAIL = /([A-Za-z0-9._%+-]+)@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g;
const MAC = /\b[0-9A-Fa-f]{2}([:-])(?:[0-9A-Fa-f]{2}\1){4}[0-9A-Fa-f]{2}\b/g;
const IPV4 = /(?<![\w.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\w]|\.\d)/g;
const IPV6_FULL = /(?<![\w:])[0-9A-Fa-f]{1,4}(?::[0-9A-Fa-f]{1,4}){7}(?![\w:])/g;
const IPV6_SHORT = /(?<![\w:])(?:[0-9A-Fa-f]{1,4}:){1,7}:(?:[0-9A-Fa-f]{1,4}(?::[0-9A-Fa-f]{1,4}){0,6})?(?![\w:])/g;
const GUID = /\b[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\b/g;
const SERIAL = /\b(?:serial(?:[ _-]?(?:number|no))?|s\/n|hwid|hardware[ _-]?id|machine[ _-]?id|uuid)\s*[:=#]\s*(?![<[%$*~])(?!0x[0-9A-Fa-f]{1,8}\b)[A-Za-z0-9_.-]{6,}/i;

const VERSION_BEFORE = /(?:version|ver\.?|build|driver|v)\s*[:=]?\s*$/i;

function publicIpv4(octets, before) {
  const [a, b] = octets;
  if (octets.some((o) => o > 255)) return false;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 168) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  // "version 1.2.3.4", "driver 31.0.15.5" read as versions, not addresses.
  if (VERSION_BEFORE.test(before)) return false;
  return true;
}

/** Checks one line; returns the kind of hit or null. */
export function scanLine(line) {
  for (const m of line.matchAll(HOME)) {
    if (!PLACEHOLDER.test(m[1].trimStart())) return 'home-path';
  }
  if (USER_KEY.test(line) || USER_ENV.test(line)) return 'user-name';
  for (const m of line.matchAll(EMAIL)) {
    if (m[1].toLowerCase() !== 'git') return 'email';
  }
  for (const m of line.matchAll(MAC)) {
    const hex = m[0].replace(/[:-]/g, '').toLowerCase();
    if (hex !== '000000000000' && hex !== 'ffffffffffff') return 'mac-address';
  }
  for (const m of line.matchAll(IPV4)) {
    const octets = m.slice(1, 5).map(Number);
    if (publicIpv4(octets, line.slice(Math.max(0, m.index - 12), m.index))) return 'ip-address';
  }
  for (const re of [IPV6_FULL, IPV6_SHORT]) {
    for (const m of line.matchAll(re)) {
      const v = m[0].toLowerCase();
      if (v !== '::' && v !== '::1' && !/^0+(:0+){7}$/.test(v)) return 'ip-address';
    }
  }
  for (const m of line.matchAll(GUID)) {
    if (!/^[0-]+$/.test(m[0])) return 'guid';
  }
  if (SERIAL.test(line)) return 'serial';
  return null;
}

export const KINDS = {
  'home-path': 'a home folder path with a user name',
  'user-name': 'a user name',
  email: 'an email address',
  'mac-address': 'a network (MAC) address',
  'ip-address': 'an IP address',
  guid: 'a GUID, which can identify a PC or install',
  serial: 'a serial number or hardware id',
};

/** First hit in the text as { kind, line } (1-based), or null. */
export function scanLog(text) {
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const kind = scanLine(lines[i]);
    if (kind) return { kind, line: i + 1 };
  }
  return null;
}
