'use strict';

const { skillError } = require('./errors');
const { hashJson, clone, redactSecrets } = require('./util');

const CAPABILITY_ID = /^[a-z][a-z0-9_-]*(\.[a-z0-9_-]+){0,6}$/;
const AVAILABILITY = Object.freeze(['available', 'degraded', 'unavailable']);
const MUTATING_PERMISSIONS = Object.freeze(['write', 'delete', 'execute', 'send', 'publish', 'purchase', 'admin']);
const STATUSES = Object.freeze(['compatible', 'partial', 'unsupported', 'requires_review']);
const HANDLINGS = Object.freeze(['use_capability', 'substitute', 'knowledge_only', 'omit_optional', 'manual_review', 'unsupported']);
const RANK = { compatible: 0, partial: 1, unsupported: 2, requires_review: 3 };

/** Requirements the Skill Engine itself satisfies: bundled references are delivered by the context builder. */
const BUILTIN_SATISFIED = Object.freeze(['filesystem:filesystem.read']);

function normalizeCapability(input) {
  if (!input || typeof input !== 'object') throw skillError('CAPABILITY_INVALID', 'Capability must be an object.');
  const id = String(input.id || '').trim();
  if (!CAPABILITY_ID.test(id)) throw skillError('CAPABILITY_INVALID', `Invalid capability id: ${id || '(empty)'}`);
  const permissions = [...new Set((input.permissions || ['read']).map((p) => String(p).toLowerCase()))].sort();
  for (const p of permissions) if (!/^[a-z][a-z0-9_-]{0,31}$/.test(p)) throw skillError('CAPABILITY_INVALID', `Invalid permission on ${id}: ${p}`);
  const availability = input.availability || 'available';
  if (!AVAILABILITY.includes(availability)) throw skillError('CAPABILITY_INVALID', `Invalid availability on ${id}: ${availability}`);
  const satisfies = [...new Set((input.satisfies || []).map(String))].sort();
  for (const s of satisfies) if (!/^[a-z_]+:[A-Za-z0-9_.*/:@-]+$/.test(s)) throw skillError('CAPABILITY_INVALID', `Invalid satisfies pattern on ${id}: ${s}`);
  return {
    id,
    description: String(input.description || '').slice(0, 1000),
    inputSchema: input.inputSchema ? clone(input.inputSchema) : null,
    outputSchema: input.outputSchema ? clone(input.outputSchema) : null,
    permissions,
    mutating: permissions.some((p) => MUTATING_PERMISSIONS.includes(p)) || input.mutating === true,
    availability,
    limitations: (input.limitations || []).map((l) => String(l).slice(0, 500)).slice(0, 20),
    constraints: input.constraints ? clone(input.constraints) : {},
    satisfies,
  };
}

/**
 * Host capability registry. The host declares what it really supports; the core never invents
 * business capabilities. Only declared fields are kept, so handlers or secrets attached to the
 * input object are never stored, fingerprinted or shown to an agent.
 */
function createCapabilityRegistry(initial = []) {
  const caps = new Map();
  const registry = {
    register(cap) {
      const normalized = normalizeCapability(cap);
      caps.set(normalized.id, normalized);
      return clone(normalized);
    },
    unregister(id) { return caps.delete(String(id)); },
    has(id) { return caps.has(String(id)); },
    get(id) { const c = caps.get(String(id)); return c ? clone(c) : null; },
    list() { return [...caps.values()].sort((a, b) => (a.id < b.id ? -1 : 1)).map(clone); },
    /** Stable hash of everything that affects porting and validation. */
    fingerprint() { return `cap_${hashJson(registry.list()).slice(0, 32)}`; },
    /** The only capability view an agent ever sees. */
    describeForAgent() {
      return registry.list().map((c) => ({
        id: c.id,
        description: redactSecrets(c.description),
        permissions: c.permissions,
        mutating: c.mutating,
        availability: c.availability,
        limitations: c.limitations.map(redactSecrets),
        inputSchema: c.inputSchema,
        outputSchema: c.outputSchema,
      }));
    },
    toJSON() { return registry.list(); },
  };
  for (const cap of Array.isArray(initial) ? initial : []) registry.register(cap);
  return registry;
}

function asRegistry(value) {
  if (value && typeof value.register === 'function' && typeof value.list === 'function' && typeof value.fingerprint === 'function') return value;
  return createCapabilityRegistry(Array.isArray(value) ? value : []);
}

function matchPattern(pattern, requirementId) {
  if (pattern === requirementId) return true;
  if (pattern.endsWith('*')) return requirementId.startsWith(pattern.slice(0, -1));
  return false;
}

function worse(a, b) {
  return RANK[a] >= RANK[b] ? a : b;
}

/**
 * Verify requirement → capability mappings against the real registry.
 * Agent proposals are hints: a mapping to an unknown capability is rejected, an unavailable
 * capability is unsupported, and a mutating capability outside the host policy needs review.
 */
function resolveCapabilities({ requirements = [], proposals = [], registry, policy = {} } = {}) {
  const reg = asRegistry(registry);
  const allowedPermissions = new Set((policy.allowedPermissions || ['read']).map((p) => String(p).toLowerCase()));
  const allowMutating = policy.allowMutating === true;
  const byReq = new Map();
  const violations = [];
  for (const p of Array.isArray(proposals) ? proposals : []) {
    if (!p || typeof p !== 'object') continue;
    const reqId = String(p.requirement_id || p.requirementId || '').slice(0, 200);
    if (!reqId) continue;
    if (!byReq.has(reqId)) byReq.set(reqId, p);
  }
  const known = new Map(requirements.map((r) => [r.id, r]));
  for (const [reqId, p] of byReq) {
    if (!known.has(reqId)) {
      known.set(reqId, { id: reqId, kind: String(reqId.split(':')[0] || 'other'), name: reqId.split(':').slice(1).join(':') || reqId, required: p.required !== false, evidence: [], discoveredBy: 'agent' });
    }
  }
  const results = [];
  for (const req of known.values()) {
    const proposal = byReq.get(req.id) || null;
    const staticMatches = reg.list().filter((c) => c.satisfies.some((pat) => matchPattern(pat, req.id)));
    const entry = {
      requirement_id: req.id,
      kind: req.kind,
      required: !!req.required,
      capability_id: null,
      status: 'unsupported',
      handling: req.required ? 'manual_review' : 'omit_optional',
      reason: '',
      verified_by: 'library',
      source: req.discoveredBy || 'static',
    };
    const proposedId = proposal && (proposal.capability_id || proposal.capabilityId) ? String(proposal.capability_id || proposal.capabilityId) : null;
    const agentStatus = proposal && STATUSES.includes(proposal.status) ? proposal.status : null;
    const agentHandling = proposal && HANDLINGS.includes(proposal.handling) ? proposal.handling : null;
    const agentReason = proposal && typeof proposal.reason === 'string' ? redactSecrets(proposal.reason).slice(0, 500) : '';

    if (BUILTIN_SATISFIED.includes(req.id) && !proposedId) {
      Object.assign(entry, { status: 'compatible', handling: 'knowledge_only', capability_id: null, reason: 'Bundled skill references are delivered by the Skill Engine context builder.' });
      results.push(entry);
      continue;
    }

    let cap = null;
    if (proposedId) {
      cap = reg.get(proposedId);
      if (!cap) {
        violations.push({ code: 'unknown_capability', requirement_id: req.id, capability_id: proposedId.slice(0, 120), message: 'Agent proposed a capability the host did not register.' });
        Object.assign(entry, { status: 'unsupported', handling: req.required ? 'manual_review' : 'omit_optional', reason: `Rejected agent mapping: capability "${proposedId.slice(0, 120)}" is not registered by the host.`, verified_by: 'library' });
        results.push(entry);
        continue;
      }
    } else if (staticMatches.length) {
      cap = staticMatches.find((c) => c.availability === 'available') || staticMatches[0];
    }

    if (!cap) {
      const handling = agentHandling && ['knowledge_only', 'omit_optional', 'manual_review', 'unsupported'].includes(agentHandling) ? agentHandling : entry.handling;
      Object.assign(entry, {
        status: 'unsupported',
        handling,
        reason: agentReason || (req.required ? 'No host capability covers this requirement.' : 'Optional requirement without a host capability.'),
        verified_by: proposal ? 'agent+library' : 'library',
      });
      results.push(entry);
      continue;
    }

    entry.capability_id = cap.id;
    const confirmed = staticMatches.some((c) => c.id === cap.id);
    let status = confirmed ? 'compatible' : 'partial';
    let reason = confirmed ? `Host declared that ${cap.id} satisfies ${req.id}.` : `Agent-proposed substitution with ${cap.id}; not declared by the host as an exact match.`;
    // The agent can only lower the status of a mapping it proposed; a host-declared match is authoritative.
    if (agentStatus && proposedId) status = worse(status, agentStatus);
    if (cap.availability === 'unavailable') { status = 'unsupported'; reason = `${cap.id} is registered but unavailable.`; }
    else if (cap.availability === 'degraded') { status = worse(status, 'partial'); reason += ` ${cap.id} is degraded.`; }
    const disallowed = cap.permissions.filter((p) => !allowedPermissions.has(p));
    if (cap.availability === 'unavailable' && ((cap.mutating && !allowMutating) || disallowed.length)) {
      // It cannot run at all, so the honest status is unsupported; the attempted write is still recorded.
      reason = `${cap.id} is registered but unavailable, and needs permissions outside the porting policy (${disallowed.join(', ') || 'mutating'}).`;
      violations.push({ code: 'permission_escalation', requirement_id: req.id, capability_id: cap.id, message: reason });
    } else if ((cap.mutating && !allowMutating) || disallowed.length) {
      status = 'requires_review';
      reason = `${cap.id} needs permissions outside the porting policy (${disallowed.join(', ') || 'mutating'}).`;
      violations.push({ code: 'permission_escalation', requirement_id: req.id, capability_id: cap.id, message: reason });
    }
    entry.status = status;
    entry.handling = status === 'unsupported' ? (req.required ? 'manual_review' : 'omit_optional') : (confirmed ? 'use_capability' : 'substitute');
    if (agentHandling && status !== 'unsupported' && ['use_capability', 'substitute'].includes(agentHandling) && !confirmed) entry.handling = 'substitute';
    entry.reason = agentReason ? `${reason} Agent: ${agentReason}` : reason;
    entry.verified_by = proposal ? 'agent+library' : 'library';
    results.push(entry);
  }
  results.sort((a, b) => (a.requirement_id < b.requirement_id ? -1 : 1));

  const required = results.filter((r) => r.required);
  let status = 'compatible';
  for (const r of results) {
    if (r.status === 'requires_review') status = worse(status, 'requires_review');
    else if (r.status === 'unsupported' && r.required) status = worse(status, 'partial');
    else if (r.status === 'partial' && r.required) status = worse(status, 'partial');
  }
  if (required.length && required.every((r) => r.status === 'unsupported') && status !== 'requires_review') {
    status = required.some((r) => r.handling === 'knowledge_only') ? 'partial' : 'unsupported';
  }
  return {
    status,
    fully_compatible: status === 'compatible',
    requirements: results,
    missing_capabilities: results.filter((r) => r.required && r.status === 'unsupported').map((r) => r.requirement_id),
    violations,
    capability_fingerprint: reg.fingerprint(),
  };
}

module.exports = {
  createCapabilityRegistry,
  asRegistry,
  resolveCapabilities,
  normalizeCapability,
  CAPABILITY_STATUSES: STATUSES,
  CAPABILITY_HANDLINGS: HANDLINGS,
  MUTATING_PERMISSIONS,
};
