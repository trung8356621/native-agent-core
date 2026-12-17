'use strict';

const os = require('node:os');

/**
 * Provider availability, from the user's real machine and account state. Only AVAILABLE and INSTALLED
 * (installed, sign-in checked when the runtime starts) may be used; every other state blocks the provider.
 */
const STATUS = Object.freeze({
  NOT_INSTALLED: 'not_installed',
  INSTALLED: 'installed',
  AUTH_REQUIRED: 'auth_required',
  AVAILABLE: 'available',
  INCOMPATIBLE: 'incompatible',
  SECURITY_BLOCKED: 'security_blocked',
  POLICY_BLOCKED: 'policy_blocked',
});

const USABLE = new Set([STATUS.AVAILABLE, STATUS.INSTALLED]);

function isUsable(status) {
  return USABLE.has(status);
}

/** Windows build number (e.g. 19045 = Windows 10 22H2, 26100 = Windows 11 24H2), null elsewhere. */
function windowsBuild(platform = process.platform, release = os.release()) {
  if (platform !== 'win32') return null;
  const parts = String(release).split('.');
  const build = Number(parts[2]);
  return Number.isInteger(build) ? build : null;
}

/**
 * Platform description used by security gates, e.g. `win32-10` (build < 22000), `win32-11-pre24h2`,
 * `win32-11-24h2+`, `darwin`, `linux`.
 */
function platformClass(platform = process.platform, release = os.release()) {
  if (platform !== 'win32') return platform;
  const build = windowsBuild(platform, release);
  if (build === null) return 'win32-unknown';
  if (build < 22000) return 'win32-10';
  if (build < 26100) return 'win32-11-pre24h2';
  return 'win32-11-24h2+';
}

/**
 * Security gate: a native provider may run only on platform classes where its file/shell isolation passed a
 * live decoy test. An empty list means it is verified nowhere and stays SECURITY_BLOCKED.
 */
function securityGate({ verifiedPlatforms = [], findings = {}, findingIds = {} }, platform = process.platform, release = os.release()) {
  const cls = platformClass(platform, release);
  if (verifiedPlatforms.includes(cls)) return null;
  return {
    status: STATUS.SECURITY_BLOCKED,
    reason: findings[cls] || findings.default || 'Chưa đạt kiểm thử bảo mật trên nền tảng này.',
    platform: cls,
    findingId: findingIds[cls] || findingIds.default || null,
    optIn: !!(findingIds[cls] || findingIds.default),
  };
}

/**
 * Personal-test opt-in (owner decision 2026-12-05): a provider blocked by a KNOWN security limitation may be
 * enabled by an explicit user choice tied to that exact finding. A new or changed finding needs a new choice.
 * Permissions are not widened: shell/write rejection and the dedicated runtime stay in force.
 */
function applyRiskAcceptance(gate, acceptance) {
  if (!gate || !gate.optIn || !gate.findingId) return gate;
  if (!acceptance || acceptance.findingId !== gate.findingId) return gate;
  return {
    status: STATUS.INSTALLED,
    riskAccepted: true,
    acceptedAt: acceptance.at || null,
    warning: gate.reason.replace(/^SECURITY_BLOCKED:\s*/, ''),
    findingId: gate.findingId,
    platform: gate.platform,
  };
}

module.exports = { STATUS, isUsable, windowsBuild, platformClass, securityGate, applyRiskAcceptance };
