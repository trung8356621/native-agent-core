'use strict';

const net = require('node:net');
const { redactText } = require('../security/events');

/**
 * Authentication URLs come from provider output, which this library does not trust. A URL is handed to the
 * host for opening only when it is https, has no embedded credentials, is not an IP literal and its host is on
 * the provider's own allowlist. Entries starting with "." match subdomains.
 */
const MAX_URL_LENGTH = 4096;

function hostAllowed(hostname, allowedHosts) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  return (allowedHosts || []).some((entry) => {
    const e = String(entry).toLowerCase();
    if (e.startsWith('.')) return host.endsWith(e) && host.length > e.length;
    return host === e;
  });
}

/** Returns `{ ok: true, url, display }` or `{ ok: false, reason }`. Never throws. */
function validateAuthUrl(raw, { allowedHosts = [] } = {}) {
  const text = String(raw || '').trim();
  if (!text) return { ok: false, reason: 'empty' };
  if (text.length > MAX_URL_LENGTH) return { ok: false, reason: 'too_long' };
  if (/[\u0000-\u001f\u007f\s]/.test(text)) return { ok: false, reason: 'control_characters' };
  let url;
  try { url = new URL(text); } catch { return { ok: false, reason: 'malformed' }; }
  if (url.protocol !== 'https:') return { ok: false, reason: 'protocol_not_https' };
  if (url.username || url.password) return { ok: false, reason: 'embedded_credentials' };
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host)) return { ok: false, reason: 'ip_literal' };
  if (url.port && url.port !== '443') return { ok: false, reason: 'unexpected_port' };
  if (!hostAllowed(host, allowedHosts)) return { ok: false, reason: 'host_not_allowed', host };
  return { ok: true, url: url.toString(), display: displayUrl(url.toString()) };
}

/** Origin + path only: what may appear in diagnostics. Query strings carry codes and state. */
function displayUrl(raw) {
  try {
    const u = new URL(String(raw));
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return '[invalid-url]';
  }
}

const SENSITIVE_QUERY = /([?&#](?:code|state|user_code|device_code|token|access_token|refresh_token|id_token|code_challenge|code_verifier|nonce|session|key|client_secret)=)[^&#\s"']+/gi;

/**
 * Redaction for provider CLI output before it reaches diagnostics: secrets, query parameters, one-time codes,
 * e-mail addresses and the user's home folder.
 */
function redactAuthText(value) {
  return redactText(String(value == null ? '' : value))
    .replace(SENSITIVE_QUERY, '$1[redacted]')
    .replace(/(enter (?:this |the )?(?:one-time )?code[^:\n]*:?\s*)([A-Z0-9][A-Z0-9-]{3,})/gi, '$1[code]')
    .replace(/\b[A-Z0-9]{4}-[A-Z0-9]{4,5}\b/g, '[code]')
    .replace(/(authorization code[^:\n]*:\s*)\S+/gi, '$1[redacted]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]');
}

/** `jane.doe@example.com` → `j***@example.com`. Other identifiers are shortened. */
function maskAccount(value) {
  const text = String(value || '').trim();
  if (!text) return null;
  const at = text.indexOf('@');
  if (at > 0) return `${text[0]}***${text.slice(at)}`;
  return text.length <= 4 ? '***' : `${text.slice(0, 2)}***${text.slice(-2)}`;
}

module.exports = { validateAuthUrl, displayUrl, redactAuthText, maskAccount, hostAllowed, MAX_URL_LENGTH };
