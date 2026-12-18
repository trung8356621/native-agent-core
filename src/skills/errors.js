'use strict';

/**
 * Stable error codes for the Skill Engine. Hosts should branch on `code`, never on `message`.
 * `kind` follows the runtime error vocabulary used by `createAgent()` so existing handlers keep working.
 */
const SKILL_ERROR_CODES = Object.freeze({
  SOURCE_INVALID: { kind: 'unsupported' },
  SOURCE_NOT_FOUND: { kind: 'unavailable' },
  SOURCE_TOO_LARGE: { kind: 'unsupported' },
  SOURCE_TOO_MANY_FILES: { kind: 'unsupported' },
  NETWORK_ERROR: { kind: 'offline' },
  RATE_LIMITED: { kind: 'unavailable' },
  AUTH_REQUIRED: { kind: 'auth_required' },
  TIMEOUT: { kind: 'timeout' },
  REDIRECT_BLOCKED: { kind: 'security_blocked' },
  PATH_UNSAFE: { kind: 'security_blocked' },
  SKILL_NOT_FOUND: { kind: 'unsupported' },
  PROVIDER_REQUIRED: { kind: 'unavailable' },
  INVALID_MODEL_OUTPUT: { kind: 'provider_error' },
  VALIDATION_FAILED: { kind: 'unsupported' },
  CAPABILITY_INVALID: { kind: 'unsupported' },
  CAPABILITY_CONFLICT: { kind: 'unsupported' },
  TOOL_INVALID: { kind: 'unsupported' },
  REQUIREMENT_INVALID: { kind: 'unsupported' },
  PERMISSION_ESCALATION: { kind: 'permission_denied' },
  PORTING_AGENT_NOT_ISOLATED: { kind: 'security_blocked' },
  ISOLATION_BREACH: { kind: 'security_blocked' },
  PROVIDER_CANCELLED: { kind: 'provider_error' },
  CANCELLED: { kind: 'cancelled' },
  JOB_NOT_FOUND: { kind: 'unsupported' },
  PREVIEW_NOT_FOUND: { kind: 'unsupported' },
  VERSION_NOT_FOUND: { kind: 'unsupported' },
  ACTIVATION_BLOCKED: { kind: 'permission_denied' },
  STORAGE_ERROR: { kind: 'provider_error' },
  STORAGE_CONFLICT: { kind: 'busy' },
  BUDGET_EXCEEDED: { kind: 'unsupported' },
});

class SkillError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'SkillError';
    this.code = SKILL_ERROR_CODES[code] ? code : 'VALIDATION_FAILED';
    this.kind = SKILL_ERROR_CODES[this.code].kind;
    if (details !== undefined) this.details = details;
  }

  toJSON() {
    return { name: this.name, code: this.code, kind: this.kind, message: this.message, details: this.details };
  }
}

function skillError(code, message, details) {
  return new SkillError(code, message, details);
}

function isSkillError(err) {
  return !!err && err.name === 'SkillError' && typeof err.code === 'string';
}

/** JSON-safe error summary used in job records and reports. */
function errorSummary(err, redact = (s) => s) {
  if (!err) return null;
  return {
    code: isSkillError(err) ? err.code : (err.code && typeof err.code === 'string' ? err.code : 'UNEXPECTED'),
    kind: err.kind || 'provider_error',
    message: redact(String(err.message || err)),
  };
}

module.exports = { SKILL_ERROR_CODES, SkillError, skillError, isSkillError, errorSummary };
