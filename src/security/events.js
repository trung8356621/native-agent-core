'use strict';

/**
 * Structured security events. Every string is redacted before it leaves the library: credentials
 * in key=value form, bearer tokens, long token-like strings and the user's home directory.
 */

const os = require('node:os');

const SECURITY_EVENT_TYPES = Object.freeze([
  'security.verified',
  'security.verification_failed',
  'permission.decided',
  'permission.requested',
  'tool.unauthorized_execution',
  'tool.missing_enforcement',
  'tool.ambiguous_state',
  'tool.unexpected',
  'workspace.unexpected_change',
  'state.unexpected_change',
  'state.not_verified',
  'job.cleanup',
  'job.cleanup_failed',
  'turn.discarded',
]);

let homeDirs = null;
function homes() {
  if (!homeDirs) {
    const list = [];
    try { list.push(os.homedir()); } catch { /* none */ }
    for (const k of ['USERPROFILE', 'HOME']) if (process.env[k]) list.push(process.env[k]);
    homeDirs = [...new Set(list.filter((h) => h && h.length > 3))].sort((a, b) => b.length - a.length);
  }
  return homeDirs;
}

function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

/** Redact secrets and the user's home path from text. */
function redactText(value) {
  let text = String(value == null ? '' : value);
  text = text
    .replace(/(authorization|token|secret|password|passwd|api[_-]?key|cookie|session[_-]?key)(["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1$2[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/g, 'Bearer [redacted]')
    .replace(/\b(sk|pk|rk|ghp|gho|ghu|ghs|github_pat|xox[abpr]|AKIA|AIza)[A-Za-z0-9_-]{12,}\b/g, '[redacted-token]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}\b/g, '[redacted-jwt]');
  for (const home of homes()) {
    text = text.replace(new RegExp(escapeRe(home), 'gi'), '~');
    text = text.replace(new RegExp(escapeRe(home.replace(/\\/g, '/')), 'gi'), '~');
    text = text.replace(new RegExp(escapeRe(home.replace(/\\/g, '\\\\')), 'gi'), '~');
  }
  return text;
}

function redactValue(value, depth = 0) {
  if (depth > 6) return '[truncated]';
  if (typeof value === 'string') return redactText(value).slice(0, 2000);
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redactValue(v, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 60)) {
      out[k] = /authorization|token|secret|password|api[_-]?key|cookie|credential/i.test(k) && typeof v === 'string' ? '[redacted]' : redactValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

/** Build a redacted security event. */
function securityEvent(type, data = {}) {
  return { type, at: new Date().toISOString(), ...redactValue(data) };
}

module.exports = { SECURITY_EVENT_TYPES, securityEvent, redactText, redactValue };
