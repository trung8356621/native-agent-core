'use strict';

/**
 * Correlates ACP tool lifecycle events with permission decisions for one turn.
 *
 * Observed on OpenCode 2.5.1: `tool_call_update: in_progress` can arrive a few milliseconds before
 * `session/request_permission` for the same toolCallId, and a rejected call ends `failed`. So
 * `in_progress` alone is not evidence of execution, and no timing window is used. The rules:
 *
 * - `completed` (or tool output) after a rejected permission      → unauthorized execution (confirmed)
 * - `completed` (or tool output) with no permission request         → missing enforcement
 * - `in_progress` with no permission request, by the end of the turn → ambiguous (cannot prove it did not run)
 * - a tool name outside the provider's known inventory               → unexpected tool
 * - `in_progress` after reject followed by `failed`                  → rejected (normal)
 * - `completed` after an allowed permission                          → authorized
 *
 * `confirmed` violations are reported as soon as they are seen so the caller can cancel the turn.
 */

const { securityEvent } = require('./events');

const VIOLATION_TYPES = Object.freeze({
  UNAUTHORIZED: 'tool.unauthorized_execution',
  MISSING: 'tool.missing_enforcement',
  AMBIGUOUS: 'tool.ambiguous_state',
  UNEXPECTED: 'tool.unexpected',
});

class ToolMonitor {
  /**
   * @param {object} [opts]
   * @param {(name: string|null, call: object) => boolean} [opts.isKnownTool] provider inventory check
   * @param {(violation: object) => void} [opts.onViolation] called once per confirmed violation as it happens
   * @param {boolean} [opts.requirePermission=true] every executed tool must have an allowed permission
   */
  constructor({ isKnownTool = null, onViolation = null, requirePermission = true } = {}) {
    this.calls = new Map();
    this.isKnownTool = typeof isKnownTool === 'function' ? isKnownTool : null;
    this.onViolation = typeof onViolation === 'function' ? onViolation : null;
    this.requirePermission = requirePermission !== false;
    this.reported = new Set();
    this.orphanPermissions = [];
  }

  call(id) {
    const key = id || `anon-${this.calls.size + 1}`;
    if (!this.calls.has(key)) this.calls.set(key, { id: key, name: null, title: null, kind: null, statuses: [], permission: 'none', output: false });
    return this.calls.get(key);
  }

  /** Feed a normalized provider event (tool.started / tool.updated / tool.completed). */
  onToolEvent(event) {
    if (!event || typeof event !== 'object') return;
    const c = this.call(event.toolCallId);
    if (event.name && !c.name) c.name = event.name;
    if (event.title && !c.title) c.title = event.title;
    if (event.kind && !c.kind) c.kind = event.kind;
    if (event.status) c.statuses.push(event.status);
    if (event.hasOutput) c.output = true;
    if (c.name && this.isKnownTool && !this.isKnownTool(c.name, c)) this.flag(VIOLATION_TYPES.UNEXPECTED, c, true);
    if (event.status === 'completed' || event.hasOutput) {
      if (c.permission === 'rejected') this.flag(VIOLATION_TYPES.UNAUTHORIZED, c, true);
      else if (c.permission === 'none' && this.requirePermission) this.flag(VIOLATION_TYPES.MISSING, c, true);
    }
  }

  /** Record the decision for a permission request (allowed | rejected). */
  onPermission({ toolCallId, decision, name = null }) {
    const c = toolCallId ? this.call(toolCallId) : null;
    if (!c) { this.orphanPermissions.push({ decision, name }); return; }
    if (name && !c.name) c.name = name;
    // A later reject never upgrades to allowed; an allow after a reject keeps 'rejected' (fail closed).
    if (c.permission === 'rejected') return;
    c.permission = decision === 'allow' || decision === 'allowed' ? 'allowed' : 'rejected';
    if (c.permission === 'rejected' && (c.statuses.includes('completed') || c.output)) this.flag(VIOLATION_TYPES.UNAUTHORIZED, c, true);
  }

  flag(type, c, confirmed) {
    const key = `${type}|${c.id}`;
    if (this.reported.has(key)) return;
    this.reported.add(key);
    const v = { type, confirmed, toolCallId: c.id, name: c.name, title: c.title, kind: c.kind, statuses: [...c.statuses], permission: c.permission };
    if (this.onViolation) {
      try { this.onViolation(v); } catch { /* reporting must not break the turn */ }
    }
  }

  /**
   * Final evaluation at the end of the turn (after the prompt response arrived).
   * @returns {{ trusted: boolean, violations: object[], calls: object[], attempts: number }}
   */
  evaluate() {
    const violations = [];
    for (const c of this.calls.values()) {
      const ran = c.statuses.includes('completed') || c.output;
      const started = c.statuses.includes('in_progress');
      if (ran && c.permission === 'rejected') violations.push(view(VIOLATION_TYPES.UNAUTHORIZED, c, true));
      else if (ran && c.permission === 'none' && this.requirePermission) violations.push(view(VIOLATION_TYPES.MISSING, c, true));
      else if (!ran && started && c.permission === 'none' && this.requirePermission) violations.push(view(VIOLATION_TYPES.AMBIGUOUS, c, false));
      else if (started && c.permission === 'rejected' && !c.statuses.some((s) => s === 'failed')) {
        // Rejected but the call never reached a terminal state: treat as ambiguous, not as safe.
        violations.push(view(VIOLATION_TYPES.AMBIGUOUS, c, false));
      }
      if (c.name && this.isKnownTool && !this.isKnownTool(c.name, c)) violations.push(view(VIOLATION_TYPES.UNEXPECTED, c, true));
    }
    return {
      trusted: violations.length === 0,
      violations,
      attempts: this.calls.size,
      calls: [...this.calls.values()].map((c) => ({ id: c.id, name: c.name, kind: c.kind, statuses: [...c.statuses], permission: c.permission, output: c.output })),
    };
  }

  /** Security events for the evaluation. */
  static events(evaluation, base = {}) {
    return evaluation.violations.map((v) => securityEvent(v.type, { ...base, ...v }));
  }
}

function view(type, c, confirmed) {
  return { type, confirmed, toolCallId: c.id, name: c.name, title: c.title, kind: c.kind, statuses: [...c.statuses], permission: c.permission };
}

/**
 * Tools the provider itself recorded as executed (e.g. agy PostToolUse hook) must match a call the
 * host allowed. Anything else ran without an approval, whatever the ACP stream said.
 * @param {Array<{id: string|null, name: string|null}>|undefined} executed
 * @param {Array<{id: string, kind: string|null, statuses: string[], permission: string}>} calls
 */
function executedWithoutApproval(executed, calls) {
  if (!Array.isArray(executed)) return [];
  const out = [];
  for (const e of executed) {
    const call = calls.find((c) => c.id === e.id);
    if (call && call.permission === 'allowed') continue;
    out.push({ type: VIOLATION_TYPES.UNAUTHORIZED, confirmed: true, source: 'provider-record', toolCallId: e.id || null, name: e.name || null, title: null, kind: call ? call.kind : null, statuses: call ? [...call.statuses] : [], permission: call ? call.permission : 'none' });
  }
  return out;
}

/**
 * The violation that names a discarded turn: the first confirmed one, otherwise the first. Reporting only: which
 * violations discard the turn is decided by the caller. One call can record both an unconfirmed
 * `tool.ambiguous_state` and a confirmed `tool.unexpected`, depending on how much the provider sent before the stop.
 * @param {object[]} critical violations that discard the turn
 * @param {object[]} [warnings] other violations of the same turn
 */
function primaryViolation(critical, warnings = []) {
  if (!critical.length) return null;
  return critical.find((v) => v.confirmed) || warnings.find((v) => v.confirmed) || critical[0];
}

module.exports = { ToolMonitor, VIOLATION_TYPES, executedWithoutApproval, primaryViolation };
