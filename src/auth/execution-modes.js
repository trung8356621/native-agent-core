'use strict';

/**
 * How a provider's sign-in relates to each execution mode (Phase E). Signing in never grants a secured profile:
 * secured profiles still require their own verification at session start.
 *
 * `auth`: 'personal' (the user's provider sign-in is used), 'anonymous' (no account), 'application'
 * (an app-owned profile), 'none' (mode not available).
 */
const MODES = Object.freeze({
  'google-antigravity': {
    normal: { available: true, auth: 'personal', note: 'Dedicated agy configuration folder; the sign-in comes from the OS keyring.' },
    restricted: { available: true, auth: 'personal', note: 'Private job (own gemini dir/HOME, deny rules, hooks); the Google sign-in is resolved by agy from the OS keyring. Verified by canaries on 1.5.32, 1.6.0, 1.6.1 and 1.6.2.' },
    skillPorting: { available: true, auth: 'personal', note: 'Same private job with every tool rejected.' },
    anonymous: { available: false, auth: 'none', note: 'Antigravity requires a Google account.' },
  },
  opencode: {
    normal: { available: true, auth: 'personal', note: 'Shared OpenCode setup of the user, including an OpenCode account if signed in.' },
    restricted: { available: true, auth: 'anonymous', note: 'Private job (own HOME/XDG, ask gate). The personal sign-in, plugins, saved approvals and history are not inherited, so only free models are available.' },
    skillPorting: { available: true, auth: 'anonymous', note: 'Private job, free models only; currently limited by the anonymous free quota.' },
    anonymous: { available: true, auth: 'anonymous', note: 'Free OpenCode models without an account (shared anonymous quota).' },
  },
  'openai-codex': {
    normal: { available: true, auth: 'application', note: 'ChatGPT sign-in stored in the application\'s own Codex profile.' },
    restricted: { available: false, auth: 'none', note: 'No verified secured profile for Codex in this release.' },
    skillPorting: { available: false, auth: 'none', note: 'No verified secured profile for Codex in this release.' },
    anonymous: { available: false, auth: 'none', note: 'Codex requires a ChatGPT account.' },
  },
  'anthropic-claude-code': {
    normal: { available: false, auth: 'none', note: 'Policy-blocked in this release.' },
    restricted: { available: false, auth: 'none', note: 'Policy-blocked in this release.' },
    skillPorting: { available: false, auth: 'none', note: 'Policy-blocked in this release.' },
    anonymous: { available: false, auth: 'none', note: 'Policy-blocked in this release.' },
  },
});

const UNKNOWN = Object.freeze({
  normal: { available: 'unknown', auth: 'unknown' },
  restricted: { available: 'unknown', auth: 'unknown' },
  skillPorting: { available: 'unknown', auth: 'unknown' },
  anonymous: { available: 'unknown', auth: 'unknown' },
});

function executionModes(providerId, adapter) {
  return (adapter && adapter.executionModes) || MODES[providerId] || UNKNOWN;
}

module.exports = { executionModes, EXECUTION_MODES: MODES };
