'use strict';

/**
 * Generic permission engine. Default deny. A consumer supplies the allowlist, server names and
 * whether matching tools are auto-allowed or asked. Unknown tools, shell, writes and other MCP
 * servers are rejected. This module never names a product tool.
 */

const NON_READ_KINDS = Object.freeze(['execute', 'edit', 'delete', 'move', 'fetch']);
/** Policy modes used by secured execution profiles (see src/security/profiles.js). */
const POLICY_MODES = Object.freeze(['reject_all', 'delegate']);

function spellings(tool, serverNames = []) {
  const alias = String(tool).replace(/\./g, '_');
  const out = [String(tool), alias];
  for (const server of serverNames) {
    if (!server) continue;
    out.push(`mcp_${server}_${alias}`);
    out.push(`mcp__${server}__${alias}`);
  }
  return out;
}

function safeJson(value) {
  if (value === undefined || value === null) return null;
  try { return typeof value === 'string' ? value : JSON.stringify(value); } catch { return null; }
}

function matchAllowedTool(toolCall, { allowedTools = [], serverNames = [], blockedKinds = NON_READ_KINDS } = {}) {
  if (!toolCall || typeof toolCall !== 'object') return null;
  if (typeof toolCall.kind === 'string' && blockedKinds.includes(toolCall.kind)) return null;
  const haystack = [toolCall.title, toolCall.name, toolCall.toolName, safeJson(toolCall.rawInput)]
    .filter((v) => typeof v === 'string')
    .join(' ');
  for (const tool of allowedTools) {
    for (const spelling of spellings(tool, serverNames)) {
      const escaped = spelling.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(^|[^A-Za-z0-9_.-])${escaped}($|[^A-Za-z0-9_-])`).test(haystack)) return tool;
    }
  }
  return null;
}

function pickOption(options, kinds) {
  for (const kind of kinds) {
    const found = (options || []).find((o) => o && o.kind === kind && typeof o.optionId === 'string');
    if (found) return found.optionId;
  }
  return null;
}

/**
 * @returns {{decision: 'allow'|'reject'|'ask', tool: string|null, optionId: string|null}}
 */
function decidePermission(params, policy = {}) {
  const options = Array.isArray(params && params.options) ? params.options : [];
  // Only one-time answers are ever selected. Without a reject_once option the request is answered
  // `cancelled` (optionId null) instead of falling back to a persistent provider decision.
  const rejectOnce = pickOption(options, ['reject_once']);
  const allowOnce = pickOption(options, ['allow_once']);
  // Secured profiles: the skill-porting profile rejects every request in the ACP process; the
  // restricted profile delegates every request to the host permission engine (src/security).
  if (policy.mode === 'reject_all') return { decision: 'reject', tool: null, optionId: rejectOnce };
  if (policy.mode === 'delegate') return { decision: 'ask', tool: null, optionId: null };
  if (typeof policy.decide === 'function') {
    return policy.decide(params, policy);
  }
  const tool = matchAllowedTool(params && params.toolCall, policy);
  if (!tool) return { decision: 'reject', tool: null, optionId: rejectOnce };
  const auto = policy.autoAllowTools === true || policy.autoAllow === true;
  if (auto && allowOnce) return { decision: 'allow', tool, optionId: allowOnce };
  if (policy.askTools === false) return { decision: 'reject', tool, optionId: rejectOnce };
  return { decision: 'ask', tool, optionId: null };
}

function normalizePolicy(input) {
  const raw = input && typeof input === 'object' ? input : {};
  return {
    autoAllowTools: raw.autoAllowTools === true || raw.autoAllow === true,
    askTools: raw.askTools !== false,
    allowedTools: Array.isArray(raw.allowedTools) ? raw.allowedTools.map(String) : [],
    serverNames: Array.isArray(raw.serverNames) ? raw.serverNames.map(String) : (raw.serverName ? [String(raw.serverName)] : []),
    blockedKinds: Array.isArray(raw.blockedKinds) ? raw.blockedKinds.map(String) : [...NON_READ_KINDS],
    permissionTimeoutMs: Number(raw.permissionTimeoutMs) > 0 ? Number(raw.permissionTimeoutMs) : 0,
    decide: typeof raw.decide === 'function' ? raw.decide : null,
    mode: POLICY_MODES.includes(raw.mode) ? raw.mode : null,
  };
}

/** Serializable policy for the ACP proxy child. Functions are not sent over IPC. */
function serializePolicy(policy = {}) {
  const n = normalizePolicy(policy);
  return {
    autoAllowTools: n.autoAllowTools,
    askTools: n.askTools,
    allowedTools: n.allowedTools,
    serverNames: n.serverNames,
    blockedKinds: n.blockedKinds,
    permissionTimeoutMs: n.permissionTimeoutMs,
    mode: n.mode,
  };
}

module.exports = {
  NON_READ_KINDS, POLICY_MODES, spellings, matchAllowedTool, decidePermission, pickOption, normalizePolicy, serializePolicy,
};
