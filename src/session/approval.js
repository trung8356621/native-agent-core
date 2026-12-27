'use strict';

/**
 * What the user is asked to approve, in full. The provider announces a tool call first (with its diff) and may
 * then ask for permission with paths only, so the announced call is remembered and merged into the request.
 *
 * Nothing is dropped silently: `complete` is false when a part was cut, withheld or never sent by the provider.
 * This module describes a request. It never decides one and never interprets a shell command.
 */
const LIMITS = Object.freeze({ toolCalls: 200, changes: 500, textChars: 1000000, totalChars: 4000000, inputChars: 200000, inputItems: 1000, inputDepth: 8 });
const FILE_KINDS = new Set(['edit', 'delete', 'move']);
const CREDENTIAL_KEY = /authorization|token|secret|password|api[_-]?key|cookie/i;
const MERGED_KEYS = ['title', 'name', 'kind', 'rawInput', 'locations', 'content'];

function present(value) {
  if (value === undefined || value === null) return false;
  return !(Array.isArray(value) && value.length === 0);
}

/** ACP update semantics: a field that is sent replaces the previous value; an absent field keeps it. */
function mergeToolCall(previous, update) {
  const out = { ...(previous || {}) };
  for (const key of MERGED_KEYS) if (present(update && update[key])) out[key] = update[key];
  return out;
}

/** Remembers announced tool calls of one session until they end. Bounded: the oldest entry is dropped first. */
class ToolCallMemory {
  constructor(limit = LIMITS.toolCalls) {
    this.limit = limit;
    this.calls = new Map();
  }

  record(update) {
    const id = update && update.toolCallId;
    if (typeof id !== 'string') return;
    if (update.status === 'completed' || update.status === 'failed') { this.calls.delete(id); return; }
    const next = mergeToolCall(this.calls.get(id), update);
    this.calls.delete(id);
    this.calls.set(id, next);
    if (this.calls.size > this.limit) this.calls.delete(this.calls.keys().next().value);
  }

  get(id) { return this.calls.get(id) || null; }

  clear() { this.calls.clear(); }
}

function copyInput(value, notes, at = '', depth = 0) {
  if (typeof value === 'string') {
    if (value.length <= LIMITS.inputChars) return value;
    notes.truncated = true;
    return value.slice(0, LIMITS.inputChars);
  }
  if (!value || typeof value !== 'object') return value === undefined ? null : value;
  if (depth >= LIMITS.inputDepth) { notes.truncated = true; return null; }
  if (Array.isArray(value)) {
    if (value.length > LIMITS.inputItems) notes.truncated = true;
    return value.slice(0, LIMITS.inputItems).map((v, i) => copyInput(v, notes, `${at}[${i}]`, depth + 1));
  }
  const entries = Object.entries(value);
  if (entries.length > LIMITS.inputItems) notes.truncated = true;
  const out = {};
  for (const [key, v] of entries.slice(0, LIMITS.inputItems)) {
    const where = at ? `${at}.${key}` : key;
    if (CREDENTIAL_KEY.test(key)) { notes.redactedKeys.push(where); continue; }
    out[key] = copyInput(v, notes, where, depth + 1);
  }
  return out;
}

function operationOf(block) {
  const kind = block._meta && typeof block._meta.kind === 'string' ? block._meta.kind : null;
  if (['add', 'update', 'delete'].includes(kind)) return kind;
  return block.oldText === null || block.oldText === undefined ? 'add' : 'update';
}

function readChanges(content) {
  const changes = [];
  let budget = LIMITS.totalChars;
  let truncated = false;
  const take = (text) => {
    if (typeof text !== 'string') return { text: null, cut: false };
    const max = Math.min(LIMITS.textChars, budget);
    const cut = text.length > max;
    const kept = cut ? text.slice(0, max) : text;
    budget -= kept.length;
    return { text: kept, cut };
  };
  for (const block of Array.isArray(content) ? content : []) {
    if (!block || block.type !== 'diff') continue;
    if (changes.length >= LIMITS.changes) { truncated = true; break; }
    const before = take(block.oldText);
    const after = take(block.newText);
    const cut = before.cut || after.cut;
    if (cut) truncated = true;
    changes.push({ path: typeof block.path === 'string' ? block.path : null, operation: operationOf(block), oldText: before.text, newText: after.text, truncated: cut });
  }
  return { changes, truncated };
}

const samePath = (a, b) => (process.platform === 'win32'
  ? a.replace(/\//g, '\\').toLowerCase() === b.replace(/\//g, '\\').toLowerCase()
  : a === b);

/**
 * @returns {object} ApprovalDetails, see docs/PERMISSIONS.md
 */
function describeApproval(params, announced = null) {
  const call = mergeToolCall(announced, (params && params.toolCall) || {});
  const kind = typeof call.kind === 'string' ? call.kind : null;
  const locations = (Array.isArray(call.locations) ? call.locations : [])
    .filter((l) => l && typeof l.path === 'string')
    .map((l) => ({ path: l.path, ...(Number.isInteger(l.line) ? { line: l.line } : {}) }));
  const { changes, truncated: changesCut } = readChanges(call.content);
  const notes = { truncated: false, redactedKeys: [] };
  const raw = call.rawInput && typeof call.rawInput === 'object' && !Array.isArray(call.rawInput) ? call.rawInput : {};
  const command = copyInput(raw.command !== undefined ? raw.command : raw.cmd, notes);
  const rawInput = present(call.rawInput) ? copyInput(call.rawInput, notes) : null;

  let changesStatus = 'unknown';
  if (changes.length) {
    const uncovered = locations.some((l) => !changes.some((c) => c.path && samePath(c.path, l.path)));
    changesStatus = changesCut || uncovered || changes.some((c) => !c.path) ? 'partial' : 'complete';
  } else if (FILE_KINDS.has(kind)) changesStatus = 'missing';

  return {
    toolCallId: typeof call.toolCallId === 'string' ? call.toolCallId : ((params && params.toolCall && params.toolCall.toolCallId) || null),
    title: typeof call.title === 'string' ? call.title : null,
    name: typeof call.name === 'string' ? call.name : null,
    kind,
    command,
    cwd: typeof raw.cwd === 'string' ? raw.cwd : null,
    locations,
    rawInput,
    changes,
    changesStatus,
    truncated: notes.truncated || changesCut,
    redactedKeys: notes.redactedKeys,
    complete: !notes.truncated && !changesCut && notes.redactedKeys.length === 0 && changesStatus !== 'missing' && changesStatus !== 'partial',
  };
}

/** File changes of a finished tool call, for changes the provider made without asking. Empty when it reports none. */
function describeChanges(call) {
  const { changes, truncated } = readChanges(call && call.content);
  return changes.length ? { changes, changesTruncated: truncated } : {};
}

module.exports = { ToolCallMemory, describeChanges, describeApproval, mergeToolCall, APPROVAL_LIMITS: LIMITS };
