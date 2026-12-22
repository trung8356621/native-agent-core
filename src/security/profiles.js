'use strict';

/**
 * Execution profiles. A profile is a mandatory restriction layer between provider security
 * (Layer A, owned by Native Agent Core) and application permissions (Layer B, owned by the
 * consumer). Application rules can narrow a profile but never widen it.
 */

const { OPERATIONS } = require('./operations');

const PROFILE_IDS = Object.freeze({ SKILL_PORTING: 'skill-porting', RESTRICTED: 'restricted', STANDARD: 'standard' });

const PROFILES = Object.freeze({
  'skill-porting': Object.freeze({
    id: 'skill-porting',
    description: 'Model returns structured output only. Every tool request is rejected; the host supplies all source material and owns all file operations.',
    forbiddenOperations: Object.freeze(Object.values(OPERATIONS)),
    interactive: false,
    secured: true,
    allowsPersistentRules: false,
    networkNote: 'Provider inference traffic is expected. No OS-level network isolation.',
  }),
  restricted: Object.freeze({
    id: 'restricted',
    description: 'Explicit application allowlist, mandatory exclusions, unknown requests delegated to the host when interactive. No shell, subagents or provider-persistent approvals.',
    forbiddenOperations: Object.freeze([OPERATIONS.SHELL, OPERATIONS.SUBAGENT, OPERATIONS.UNKNOWN]),
    interactive: true,
    secured: true,
    allowsPersistentRules: true,
  }),
  standard: Object.freeze({
    id: 'standard',
    description: 'Existing 0.1.x behavior: the provider runs with its own configuration and only asks for what its own rules mark "ask". The host permission policy sees only those requests.',
    forbiddenOperations: Object.freeze([OPERATIONS.UNKNOWN]),
    interactive: true,
    secured: false,
    allowsPersistentRules: true,
  }),
});

function getProfile(id) {
  const p = PROFILES[id || 'standard'];
  if (!p) {
    const err = new Error(`Unknown execution profile: ${id}`);
    err.kind = 'unsupported';
    throw err;
  }
  return p;
}

/** Capabilities a profile can ever grant (before application rules). */
function profileCapabilities(profileId) {
  const p = getProfile(profileId);
  return Object.values(OPERATIONS).filter((op) => op !== OPERATIONS.UNKNOWN && !p.forbiddenOperations.includes(op));
}

/**
 * Machine-readable security description of a session or provider in a profile.
 * @param {object} args
 * @returns {{ provider: string, providerVersion: string|null, profile: string, enforcement: string, verification: string, osIsolation: false, capabilities: string[], limitations: string[], problems: string[], checkedAt: string|null }}
 */
function describeSecurityProfile({ provider, providerVersion = null, profile = 'standard', enforcement = null, verification = 'not_verified', problems = [], limitations = [], checkedAt = null } = {}) {
  const p = getProfile(profile);
  const base = [
    'Cooperative enforcement: the provider process decides to ask for permission. This is not an OS sandbox or process isolation.',
    'Filesystem checks are point-in-time; a concurrent process can still race them.',
  ];
  if (p.id === 'skill-porting') base.push(p.networkNote);
  if (p.id === 'standard') base.push('Standard profile is the legacy path: tools the provider allows by its own rules run without a host decision.');
  return {
    provider,
    providerVersion,
    profile: p.id,
    enforcement: enforcement || (p.secured ? 'cooperative-provider-permission' : 'provider-default'),
    verification,
    osIsolation: false,
    capabilities: profileCapabilities(p.id),
    limitations: [...new Set([...base, ...limitations])],
    problems: problems.slice(0, 20),
    checkedAt,
  };
}

module.exports = { PROFILES, PROFILE_IDS, getProfile, profileCapabilities, describeSecurityProfile };
