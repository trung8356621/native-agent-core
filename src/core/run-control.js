'use strict';

/**
 * Run correlation, execution budgets and machine-readable outcomes (0.2.0, additive).
 *
 * - externalRunId: an opaque id chosen by the host (batch, job, ticket). It is copied onto events,
 *   security/audit events and turn outcomes. It never replaces sessionId, turnId or correlationId.
 * - Budgets: optional limits for one session (all of its turns). Core enforces them where it can see
 *   the work happen; see BUDGET_LIMITATIONS and docs for what cannot be stopped.
 * - Outcomes: one of RUN_OUTCOMES, or 'error' for an error Core cannot classify (its code is kept).
 *   Outcomes are derived from structured signals only (error codes, permission decisions, provider
 *   process state, budget counters), never from model text.
 */

const RUN_OUTCOMES = Object.freeze([
  'completed', 'cancelled', 'permission_denied', 'quota_exhausted',
  'budget_exceeded', 'provider_disconnected', 'timeout', 'security_violation',
]);

const BUDGET_KEYS = Object.freeze(['maxTurns', 'maxToolCalls', 'maxDurationMs', 'maxConsecutiveErrors', 'maxTokens']);

const BUDGET_LIMITATIONS = Object.freeze([
  'maxToolCalls is checked when a tool call is announced or asks for permission; the call over the limit is refused and the turn is cancelled, and no further turn starts once the limit is reached. A call the provider runs without asking may already have started when the turn is cancelled.',
  'maxDurationMs is a deadline for the whole session budget, measured from the first run. When it passes, the running turn is cancelled and no further turn starts. Work already dispatched to an MCP server or tool is not rolled back; the host must stop it with its own cancellation signal.',
  'maxTokens uses the token usage the provider reports at the end of a turn (ACP PromptResponse.usage). It blocks the next turn; it cannot stop a turn mid-way. Providers that report no usage are not limited (tokens stay null).',
  'maxConsecutiveErrors counts failed tool results and failed turns in a row. Tools rejected by the permission layer are not counted. A successful tool result or a completed turn ending in success resets the count.',
  'Cancellation is cooperative: Core rejects pending permission requests and asks the provider to cancel. Side effects already committed are not undone.',
]);

const MAX_RUN_ID = 200;

function tagged(kind, message, extra = {}) {
  const err = new Error(message);
  err.kind = kind;
  err.code = kind;
  Object.assign(err, extra);
  return err;
}

/** Validates an optional externalRunId. Returns null when absent. */
function normalizeRunId(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !value.trim() || value.length > MAX_RUN_ID || /[\u0000-\u001f\u007f]/.test(value)) {
    throw tagged('invalid_config', `externalRunId must be a non-empty string of at most ${MAX_RUN_ID} printable characters.`);
  }
  return value;
}

/** Validates optional budget limits. Returns null when no limit is set. */
function normalizeBudget(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw tagged('invalid_config', 'budget must be an object.');
  const out = {};
  for (const [key, raw] of Object.entries(value)) {
    if (!BUDGET_KEYS.includes(key)) throw tagged('invalid_config', `Unknown budget limit: ${key}.`);
    if (raw === undefined || raw === null) continue;
    if (!Number.isSafeInteger(raw) || raw < 0) throw tagged('invalid_config', `budget.${key} must be a non-negative integer.`);
    out[key] = raw;
  }
  return Object.keys(out).length ? Object.freeze(out) : null;
}

/** Sums the token fields of an ACP usage object. Returns null when nothing usable is reported. */
function tokensOf(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const n = (v) => (Number.isFinite(v) && v >= 0 ? v : null);
  const input = n(usage.inputTokens);
  const output = n(usage.outputTokens);
  const thought = n(usage.thoughtTokens);
  const total = n(usage.totalTokens) ?? (input === null && output === null ? null : (input || 0) + (output || 0) + (thought || 0));
  if (total === null) return null;
  return { input: input || 0, output: output || 0, total };
}

/** Budget counters of one session. */
class BudgetTracker {
  constructor(limits, now = Date.now) {
    this.limits = limits || null;
    this.now = now;
    this.turns = 0;
    this.toolCalls = 0;
    this.consecutiveErrors = 0;
    this.tokens = null;
    this.startedAt = null;
    this.exceeded = null;
    this.seenCalls = new Set();
    this.rejectedCalls = new Set();
  }

  get active() { return !!this.limits; }

  limit(key) { return this.limits && Number.isSafeInteger(this.limits[key]) ? this.limits[key] : null; }

  start() { if (this.startedAt === null) this.startedAt = this.now(); }

  elapsedMs() { return this.startedAt === null ? 0 : Math.max(0, this.now() - this.startedAt); }

  remainingMs() {
    const max = this.limit('maxDurationMs');
    return max === null ? null : Math.max(0, max - this.elapsedMs());
  }

  mark(limit, value, max) {
    if (!this.exceeded) this.exceeded = { limit, value, max };
    return this.exceeded;
  }

  /** Called before a turn reaches the model. Returns the exceeded limit or null. */
  beforeTurn() {
    if (!this.active) return null;
    const checks = [
      ['maxTurns', this.turns],
      ['maxToolCalls', this.toolCalls],
      ['maxDurationMs', this.elapsedMs()],
      ['maxTokens', this.tokens ? this.tokens.total : null],
      ['maxConsecutiveErrors', this.consecutiveErrors],
    ];
    for (const [key, value] of checks) {
      const max = this.limit(key);
      if (max !== null && value !== null && value >= max) return this.mark(key, value, max);
    }
    return null;
  }

  turnStarted() { this.turns += 1; }

  /** A tool call was announced or asked for permission. Returns the exceeded limit or null. */
  toolCall(id) {
    const key = id ? String(id) : `anon-${this.toolCalls + 1}`;
    if (this.seenCalls.has(key)) return this.exceeded && this.exceeded.limit === 'maxToolCalls' ? this.exceeded : null;
    this.seenCalls.add(key);
    this.toolCalls += 1;
    const max = this.limit('maxToolCalls');
    return max !== null && this.toolCalls > max ? this.mark('maxToolCalls', this.toolCalls, max) : null;
  }

  rejected(id) { if (id) this.rejectedCalls.add(String(id)); }

  /** A tool result. Returns the exceeded limit or null. */
  toolResult(id, status) {
    if (status === 'completed') { this.consecutiveErrors = 0; this.lastToolFailed = false; return null; }
    if (status !== 'failed' || (id && this.rejectedCalls.has(String(id)))) return null;
    this.lastToolFailed = true;
    return this.error();
  }

  error() {
    this.consecutiveErrors += 1;
    const max = this.limit('maxConsecutiveErrors');
    return max !== null && this.consecutiveErrors >= max ? this.mark('maxConsecutiveErrors', this.consecutiveErrors, max) : null;
  }

  turnSucceeded() { if (!this.lastToolFailed) this.consecutiveErrors = 0; this.lastToolFailed = false; }

  addUsage(usage) {
    const t = tokensOf(usage);
    if (!t) return null;
    this.tokens = this.tokens
      ? { input: this.tokens.input + t.input, output: this.tokens.output + t.output, total: this.tokens.total + t.total }
      : t;
    return t;
  }

  /** Read-only view for hosts and outcomes. */
  status() {
    return {
      limits: this.limits ? { ...this.limits } : null,
      turns: this.turns,
      toolCalls: this.toolCalls,
      consecutiveErrors: this.consecutiveErrors,
      tokens: this.tokens ? { ...this.tokens } : null,
      elapsedMs: this.elapsedMs(),
      exceeded: this.exceeded ? { ...this.exceeded } : null,
    };
  }
}

const ERROR_TO_OUTCOME = Object.freeze({
  cancelled: 'cancelled',
  permission_denied: 'permission_denied',
  quota_exhausted: 'quota_exhausted',
  rate_limited: 'quota_exhausted',
  budget_exceeded: 'budget_exceeded',
  provider_disconnected: 'provider_disconnected',
  timeout: 'timeout',
  security_violation: 'security_violation',
});

/**
 * Classifies a run result or a thrown error into an outcome. Uses `outcome` when the value already
 * carries one (results and errors of session.run do). Unknown errors keep their code with status 'error'.
 * @param {object} value a run result or an Error
 * @param {object} [hints] { cancelReason, denied, disconnected, budget }
 */
function classifyOutcome(value, hints = {}) {
  if (value && value.outcome && typeof value.outcome === 'object' && value.outcome.status) return value.outcome;
  const base = {
    externalRunId: hints.externalRunId || null,
    turnId: (value && value.turnId) || hints.turnId || null,
    permissionDenials: hints.denied || 0,
    budget: hints.budget || null,
  };
  if (value instanceof Error || (value && (value.kind || value.code) && !value.status)) {
    const code = String(value.code || value.kind || 'provider_error');
    let status = ERROR_TO_OUTCOME[code] || null;
    if (code === 'offline' && hints.disconnected) status = 'provider_disconnected';
    if (!status && hints.cancelReason === 'budget') status = 'budget_exceeded';
    return outcome(status || 'error', code, base, hints);
  }
  const s = value && value.status;
  if (s === 'completed' && hints.cancelReason !== 'budget') return outcome('completed', 'completed', base, hints);
  if (s === 'completed' || s === 'cancelled') {
    if (hints.cancelReason === 'budget') return outcome('budget_exceeded', 'budget_exceeded', base, hints);
    if (hints.cancelReason === 'timeout') return outcome('timeout', 'timeout', base, hints);
    if (!hints.cancelReason && hints.denied) return outcome('permission_denied', 'permission_denied', base, hints);
    return outcome('cancelled', 'cancelled', base, hints);
  }
  return outcome('error', String(s || 'unknown'), base, hints);
}

function outcome(status, code, base, hints) {
  return {
    status,
    code,
    reason: hints.reason || null,
    retryable: status === 'timeout' || status === 'provider_disconnected' || (status === 'error' && ['offline', 'busy', 'provider_error'].includes(code)),
    ...base,
  };
}

module.exports = {
  RUN_OUTCOMES, BUDGET_KEYS, BUDGET_LIMITATIONS,
  BudgetTracker, normalizeBudget, normalizeRunId, tokensOf, classifyOutcome, tagged,
};
