'use strict';

const { readVersion } = require('../../runtime/process-manager');
const { AUTHENTICATION, SUPPORT, AUTH_SCOPE, AVAILABILITY } = require('../states');
const { NativeAgentError } = require('../errors');
const { installationView, onPath } = require('./common');

/**
 * Claude Code stays policy-blocked in this release (see docs/PROVIDERS.md). Only installation is detected;
 * no sign-in, status or model call is made.
 */
function claudeCodeAuthAdapter({ env = process.env, platform = process.platform } = {}) {
  const binary = () => onPath(['claude'], env, platform);
  const blocked = () => { throw new NativeAgentError('policy_blocked', 'Claude Code is not enabled in this release (policy review pending).'); };
  return {
    providerId: 'anthropic-claude-code',
    displayName: 'Claude Code',
    scope: AUTH_SCOPE.GLOBAL,
    allowedHosts: [],
    testedVersions: [],
    minVersion: null,
    policyBlocked: true,
    capabilities: {
      detection: SUPPORT.VERIFIED,
      version: SUPPORT.SUPPORTED_UNVERIFIED,
      statusCheck: SUPPORT.NEEDS_VERIFICATION,
      accountInfo: SUPPORT.NEEDS_VERIFICATION,
      browserLogin: SUPPORT.NEEDS_VERIFICATION,
      deviceCode: SUPPORT.NEEDS_VERIFICATION,
      accountSelection: SUPPORT.NEEDS_VERIFICATION,
      accountSwitch: SUPPORT.NEEDS_VERIFICATION,
      logout: SUPPORT.NEEDS_VERIFICATION,
      cancel: SUPPORT.NEEDS_VERIFICATION,
      headless: SUPPORT.NEEDS_VERIFICATION,
      models: SUPPORT.NEEDS_VERIFICATION,
      usage: SUPPORT.NEEDS_VERIFICATION,
    },
    notes: ['Policy-blocked: requires an Owner decision on the provider terms before any sign-in support is built.'],
    async detect() {
      const bin = binary();
      // `.cmd` shims cannot be run without a shell; report installed with an unknown version.
      const native = bin && !/\.(cmd|bat)$/i.test(bin);
      return installationView({ binary: bin, rawVersion: native ? await readVersion(bin) : null });
    },
    methods() { return []; },
    async status() { return { status: AUTHENTICATION.UNKNOWN, detail: 'policy_blocked' }; },
    async login() { blocked(); },
    async logout() { blocked(); },
    async models() { return null; },
    async usage() { return { supported: false, availability: AVAILABILITY.UNAVAILABLE, groups: [] }; },
  };
}

module.exports = { claudeCodeAuthAdapter };
