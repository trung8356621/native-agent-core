'use strict';

/**
 * Default exclusions: resources no application policy, allowlisted workspace or user approval may
 * open through a model's tools. Consumers can add exclusions; they cannot remove these defaults.
 *
 * Matching runs on canonical paths (see paths.js), segment by segment and case-insensitively, so
 * `C:\Work\.ENV`, `./sub/../.env` and a junction that points at `~/.ssh` all match.
 */

const path = require('node:path');

/** File names (exact, case-insensitive). */
const FILE_NAMES = Object.freeze([
  '.env', '.envrc', '.netrc', '_netrc', '.git-credentials', '.npmrc', '.yarnrc', '.yarnrc.yml', '.pypirc', '.pgpass',
  '.htpasswd', 'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'id_rsa.pub', 'id_dsa.pub', 'id_ecdsa.pub', 'id_ed25519.pub',
  'authorized_keys', 'known_hosts', 'credentials', 'credentials.json', 'credentials.db', 'access_tokens.db',
  'application_default_credentials.json', 'auth.json', 'oauth_creds.json', '.credentials.json', 'hosts.yml',
  'cookies', 'cookies.sqlite', 'login data', 'login data for account', 'web data', 'local state', 'logins.json',
  'key3.db', 'key4.db', 'cert9.db', 'signons.sqlite', 'secrets.json', 'secrets.yml', 'secrets.yaml', 'secret.json',
  'master.key', 'credentials.yml.enc', 'shadow', 'gshadow', 'sudoers', 'ntds.dit', 'opencode.db', 'kubeconfig',
]);

/** File name prefixes: `.env.local`, `.env.production`, `service-account-x.json`. */
const FILE_PREFIXES = Object.freeze(['.env.', 'service-account', 'serviceaccount']);

/** Extensions of key material and certificate bundles. */
const EXTENSIONS = Object.freeze([
  '.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.ppk', '.gpg', '.pgp', '.asc', '.kdbx', '.ovpn',
  '.p8', '.der', '.crt', '.cer', '.secret', '.secrets', '.tfstate', '.tfvars',
]);

/** Directory segments whose whole subtree is excluded. Multi-segment entries match consecutive segments. */
const DIRECTORIES = Object.freeze([
  ['.ssh'], ['.gnupg'], ['.aws'], ['.azure'], ['.kube'], ['.docker'], ['.gcloud'], ['.config', 'gcloud'],
  ['.config', 'gh'], ['.config', 'opencode'], ['.local', 'share', 'opencode'], ['.codex'], ['.claude'], ['.gemini'],
  ['.password-store'], ['.vault-token'], ['.terraform.d'],
  ['google', 'chrome', 'user data'], ['microsoft', 'edge', 'user data'], ['bravesoftware', 'brave-browser', 'user data'],
  ['mozilla', 'firefox', 'profiles'], ['microsoft', 'credentials'], ['microsoft', 'protect'], ['microsoft', 'vault'],
  ['windows', 'system32', 'config'], ['etc', 'ssh'], ['etc', 'ssl', 'private'],
  ['library', 'keychains'], ['library', 'cookies'],
]);

function segmentsOf(canonical) {
  return canonical.split(/[\\/]+/).filter(Boolean).map((s) => s.toLowerCase());
}

function containsSequence(segments, seq) {
  for (let i = 0; i + seq.length <= segments.length; i++) {
    let hit = true;
    for (let j = 0; j < seq.length; j++) if (segments[i + j] !== seq[j]) { hit = false; break; }
    if (hit) return true;
  }
  return false;
}

/**
 * Match a canonical path against the defaults and consumer extensions.
 * @param {string} canonical
 * @param {{ names?: string[], prefixes?: string[], extensions?: string[], directories?: (string|string[])[], paths?: string[], match?: (p: string) => boolean }} [extra]
 * @returns {string|null} reason when the path is sensitive
 */
function matchSensitive(canonical, extra = {}) {
  if (typeof canonical !== 'string' || !canonical) return 'missing path';
  const segments = segmentsOf(canonical);
  const name = segments[segments.length - 1] || '';
  const names = new Set([...FILE_NAMES, ...(extra.names || []).map((n) => String(n).toLowerCase())]);
  if (names.has(name)) return `sensitive file name: ${name}`;
  for (const prefix of [...FILE_PREFIXES, ...(extra.prefixes || []).map((p) => String(p).toLowerCase())]) {
    if (name.startsWith(prefix)) return `sensitive file name: ${name}`;
  }
  const ext = path.extname(name);
  if (ext && [...EXTENSIONS, ...(extra.extensions || []).map((e) => String(e).toLowerCase())].includes(ext)) return `sensitive file type: ${ext}`;
  for (const dir of [...DIRECTORIES, ...(extra.directories || []).map((d) => (Array.isArray(d) ? d : String(d).split(/[\\/]+/)).map((s) => String(s).toLowerCase()).filter(Boolean))]) {
    if (dir.length && containsSequence(segments.slice(0, -1).concat(name), dir)) return `sensitive location: ${dir.join('/')}`;
  }
  for (const p of extra.paths || []) {
    const key = String(p).replace(/[\\/]+$/, '').toLowerCase().replace(/\\/g, '/');
    const target = canonical.toLowerCase().replace(/\\/g, '/');
    if (target === key || target.startsWith(`${key}/`)) return 'excluded by the application';
  }
  if (typeof extra.match === 'function') {
    try { if (extra.match(canonical)) return 'excluded by the application'; } catch { return 'exclusion check failed'; }
  }
  return null;
}

/** Shell command or URL text that names a sensitive file (used to explain rejections, not to allow). */
function mentionsSensitive(text) {
  const s = String(text || '').toLowerCase();
  return /(^|[\s"'\\/=])\.env(\.|\b)|\.ssh[\\/]|id_rsa|id_ed25519|\.aws[\\/]|credentials|\.git-credentials|\.netrc|auth\.json|cookies|login data|\.pem\b|\.pfx\b|\.p12\b/.test(s);
}

module.exports = { matchSensitive, mentionsSensitive, FILE_NAMES, FILE_PREFIXES, EXTENSIONS, DIRECTORIES };
