'use strict';

const { redactText } = require('../security/events');

/**
 * Machine-readable error contract (0.2.0). Every error thrown by the public API carries `code` (stable,
 * documented) and `kind` (same value; older releases only had `kind`). Codes are append-only.
 */
const ERROR_CODES = Object.freeze({
  AUTH_REQUIRED: 'auth_required',
  AUTH_EXPIRED: 'auth_expired',
  NOT_INSTALLED: 'not_installed',
  INCOMPATIBLE_VERSION: 'incompatible_version',
  PROVIDER_UNAVAILABLE: 'provider_unavailable',
  OFFLINE: 'offline',
  QUOTA_EXHAUSTED: 'quota_exhausted',
  RATE_LIMITED: 'rate_limited',
  TIMEOUT: 'timeout',
  CANCELLED: 'cancelled',
  BUSY: 'busy',
  PERMISSION_DENIED: 'permission_denied',
  UNSUPPORTED: 'unsupported',
  UNSUPPORTED_PROFILE: 'unsupported_profile',
  SECURITY_BLOCKED: 'security_blocked',
  SECURITY_VIOLATION: 'security_violation',
  POLICY_BLOCKED: 'policy_blocked',
  INVALID_STRUCTURED_OUTPUT: 'invalid_structured_output',
  INVALID_PROVIDER_CONFIG: 'invalid_provider_config',
  INVALID_CONFIG: 'invalid_config',
  LOGIN_IN_PROGRESS: 'login_in_progress',
  UNSAFE_URL: 'unsafe_url',
  UNEXPECTED_PROMPT: 'unexpected_prompt',
  CONFIRMATION_REQUIRED: 'confirmation_required',
  PROVIDER_ERROR: 'provider_error',
  BUDGET_EXCEEDED: 'budget_exceeded',
  PROVIDER_DISCONNECTED: 'provider_disconnected',
  RESUME_FAILED: 'resume_failed',
  SESSION_NOT_FOUND: 'session_not_found',
  WORKSPACE_UNAVAILABLE: 'workspace_unavailable',
  PERMISSION_MODE_UNAVAILABLE: 'permission_mode_unavailable',
  STORAGE_ERROR: 'storage_error',
  ISOLATION_UNAVAILABLE: 'isolation_unavailable',
});

/** What a host should offer the user next. */
const ACTIONS = Object.freeze({
  auth_required: 'login',
  auth_expired: 'login',
  not_installed: 'install',
  incompatible_version: 'update',
  provider_unavailable: 'choose_other_provider',
  offline: 'retry',
  quota_exhausted: 'wait_or_choose_other_provider',
  rate_limited: 'wait',
  timeout: 'retry',
  cancelled: 'none',
  busy: 'wait',
  permission_denied: 'none',
  unsupported: 'none',
  unsupported_profile: 'choose_other_profile',
  security_blocked: 'choose_other_provider',
  security_violation: 'none',
  policy_blocked: 'choose_other_provider',
  invalid_structured_output: 'retry',
  invalid_provider_config: 'fix_config',
  invalid_config: 'fix_config',
  login_in_progress: 'wait',
  unsafe_url: 'none',
  unexpected_prompt: 'update',
  confirmation_required: 'confirm',
  provider_error: 'retry',
  budget_exceeded: 'none',
  provider_disconnected: 'retry',
  resume_failed: 'choose_new_session',
  session_not_found: 'choose_new_session',
  workspace_unavailable: 'fix_config',
  permission_mode_unavailable: 'fix_config',
  storage_error: 'fix_config',
  isolation_unavailable: 'fix_config',
});

const RETRYABLE = new Set(['offline', 'timeout', 'rate_limited', 'busy', 'provider_error', 'invalid_structured_output', 'login_in_progress', 'provider_disconnected']);

/** Older kinds produced by 0.1.x code paths, mapped to the public code. Unknown kinds pass through. */
const LEGACY_KINDS = Object.freeze({
  unavailable: 'provider_unavailable',
  provider_quota_exhausted: 'quota_exhausted',
  terminal_auth_required: 'auth_required',
});

class NativeAgentError extends Error {
  constructor(code, message, { details = null, retryable, action, cause } = {}) {
    super(message);
    this.name = 'NativeAgentError';
    this.code = code;
    this.kind = code;
    this.retryable = typeof retryable === 'boolean' ? retryable : RETRYABLE.has(code);
    this.action = action || ACTIONS[code] || 'none';
    if (details) this.details = details;
    if (cause) this.cause = cause;
  }

  toJSON() {
    return errorInfo(this);
  }
}

function codeOf(err) {
  if (!err) return 'provider_error';
  const raw = typeof err.code === 'string' && ACTIONS[err.code] ? err.code : (err.kind || err.code);
  const code = String(raw || 'provider_error');
  return LEGACY_KINDS[code] || code;
}

/**
 * Plain, redacted, serializable view of any error: safe to send to a renderer or a log.
 * `{ code, kind, message, retryable, action, details? }`.
 */
function errorInfo(err) {
  const code = codeOf(err);
  const out = {
    code,
    kind: code,
    message: redactText(err && err.message ? err.message : String(err || 'Unknown error')).slice(0, 1000),
    retryable: err && typeof err.retryable === 'boolean' ? err.retryable : RETRYABLE.has(code),
    action: (err && err.action) || ACTIONS[code] || 'none',
  };
  if (err && err.details && typeof err.details === 'object') out.details = safeDetails(err.details);
  return out;
}

function safeDetails(details) {
  try {
    return JSON.parse(redactText(JSON.stringify(details)));
  } catch {
    return null;
  }
}

function createError(code, message, options) {
  return new NativeAgentError(code, message, options);
}

module.exports = { ERROR_CODES, ACTIONS, NativeAgentError, createError, errorInfo, codeOf, LEGACY_KINDS };
