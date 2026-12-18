'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { AUTHENTICATION, SUPPORT, AUTH_SCOPE, LOGOUT_SCOPE, AVAILABILITY } = require('../states');
const { NativeAgentError } = require('../errors');
const { installationView, statusCommand } = require('./common');
const { looksLikePrompt } = require('../cli-runner');
const { parseAgyUsage } = require('./antigravity');

const MOCK_CLI = path.join(__dirname, '..', 'mock-cli.js');

/**
 * Simulated provider for tests, demos and UI development. It drives a real hidden child process
 * (`mock-cli.js` under the current Node/Electron binary), so cancellation, timeouts and process cleanup are
 * exercised exactly like a real CLI. It never contacts a provider.
 *
 * @param {object} o
 * @param {string} o.providerId
 * @param {string} o.home       state folder of the simulated CLI
 * @param {string} [o.scenario] see mock-cli.js
 * @param {boolean} [o.installed=true]
 * @param {string} [o.version]
 * @param {string[]} [o.testedVersions]
 */
function mockAuthAdapter({
  providerId = 'mock-provider', displayName = 'Mock provider', home, scenario = 'ok', installed = true,
  version = 'mock-cli 1.0.0', testedVersions = ['1.0.0'], minVersion = null, delayMs = 300,
  scope = AUTH_SCOPE.GLOBAL, nodePath = process.execPath,
} = {}) {
  if (!home) throw new Error('home is required');
  const env = (ctx) => ({
    ...ctx.env, ELECTRON_RUN_AS_NODE: '1', MOCK_AUTH_HOME: home, MOCK_AUTH_SCENARIO: scenario,
    MOCK_AUTH_DELAY_MS: String(delayMs), MOCK_AUTH_VERSION: version,
  });
  const run = (ctx, args, timeoutMs = 15000) => {
    fs.mkdirSync(home, { recursive: true });
    return statusCommand(ctx, nodePath, [MOCK_CLI, ...args], { env: env(ctx), cwd: home, timeoutMs });
  };

  function flow(ctx, kind) {
    fs.mkdirSync(home, { recursive: true });
    let url = null;
    let code = null;
    let announced = false;
    const handle = ctx.runHidden({
      command: nodePath,
      args: [MOCK_CLI, 'login', kind],
      env: env(ctx),
      cwd: home,
      timeoutMs: ctx.timeoutMs,
      purpose: 'login',
      onLine: (line) => {
        const m = /^Enter code:\s*(\S+)/.exec(line);
        if (m) code = m[1];
        const u = /(https:\/\/\S+)/.exec(line);
        if (u) url = u[1];
        if (!announced && kind === 'device' && url && code) { announced = true; ctx.deviceCode({ userCode: code, verificationUri: url }); }
        if (!announced && kind === 'browser' && url) { announced = true; ctx.browserUrl(url, { opened: 'host' }); }
        if (/^Waiting for authorization/.test(line)) ctx.emit('auth.waiting', { phase: kind === 'device' ? 'device_code' : 'browser' });
        const known = /^(Starting authorization|Enter code:|https:\/\/|Waiting for authorization|Signed in|If your browser did not open)/.test(line);
        if (!known && looksLikePrompt(line)) throw new NativeAgentError('unexpected_prompt', 'The provider asked an unexpected question during sign-in; the flow was stopped.');
      },
    });
    ctx.onCancel(() => handle.cancel());
    return handle.done.then((r) => {
      if (r.outcome === 'cancelled') throw new NativeAgentError('cancelled', 'Sign-in was cancelled.');
      if (r.outcome === 'timeout') throw new NativeAgentError('timeout', 'Sign-in was not completed in time.');
      if (r.error) throw r.error;
      if (r.code !== 0) throw new NativeAgentError('auth_required', `Sign-in did not complete (exit ${r.code}).`);
      return { confirmedBy: 'status' };
    });
  }

  return {
    providerId,
    displayName,
    scope,
    simulated: true,
    allowedHosts: ['example.test'],
    testedVersions,
    minVersion,
    capabilities: {
      detection: SUPPORT.VERIFIED, version: SUPPORT.VERIFIED, statusCheck: SUPPORT.VERIFIED, accountInfo: SUPPORT.VERIFIED,
      browserLogin: SUPPORT.VERIFIED, deviceCode: SUPPORT.VERIFIED, accountSelection: SUPPORT.UNSUPPORTED, accountSwitch: SUPPORT.UNSUPPORTED,
      logout: SUPPORT.VERIFIED, cancel: SUPPORT.VERIFIED, headless: SUPPORT.VERIFIED, models: SUPPORT.VERIFIED, usage: SUPPORT.VERIFIED,
    },
    notes: ['Simulated provider: no real account, no network.'],
    async detect() {
      if (!installed) return installationView({ binary: null });
      return installationView({ binary: nodePath, rawVersion: version, testedVersions, minVersion });
    },
    methods(status) {
      const out = [];
      if (status && status.status === AUTHENTICATION.AUTHENTICATED) out.push({ id: 'existing-session', kind: 'existing_session', label: 'Use the existing sign-in', support: SUPPORT.VERIFIED, scope });
      out.push({ id: 'browser', kind: 'browser', label: 'Continue in the browser', support: SUPPORT.VERIFIED, scope, browser: 'opened_by_host' });
      out.push({ id: 'device', kind: 'device_code', label: 'Sign in with a device code', support: SUPPORT.VERIFIED, scope });
      return out;
    },
    async status(ctx) {
      if (!installed) return { status: AUTHENTICATION.UNKNOWN, detail: 'not_installed' };
      const r = await run(ctx, ['status']);
      if (r.outcome !== 'exited') return { status: AUTHENTICATION.UNKNOWN, detail: r.outcome };
      if (r.code === 0) {
        const m = /Signed in as (\S+)/.exec(r.lines.join('\n'));
        return { status: AUTHENTICATION.AUTHENTICATED, account: m ? { id: m[1], kind: 'mock' } : null, method: 'Mock OAuth' };
      }
      if (r.code === 2) return { status: AUTHENTICATION.EXPIRED };
      return { status: AUTHENTICATION.UNAUTHENTICATED };
    },
    async login(ctx, methodId) {
      if (methodId === 'existing-session') return { confirmedBy: 'status' };
      if (methodId !== 'browser' && methodId !== 'device') throw new NativeAgentError('unsupported', `Unsupported sign-in method: ${methodId}`);
      return flow(ctx, methodId);
    },
    async logout(ctx, { scope: s }) {
      if (s === LOGOUT_SCOPE.REVOKE) throw new NativeAgentError('unsupported', 'Revocation is done on the provider website.');
      if (s === LOGOUT_SCOPE.APPLICATION && scope === AUTH_SCOPE.GLOBAL) return { scope: s, changed: false, note: 'The simulated global sign-in is unchanged.' };
      const r = await run(ctx, ['logout']);
      return { scope: s, changed: r.code === 0 };
    },
    async models(ctx) {
      const r = await run(ctx, ['models']);
      return r.lines.map((l) => /^(\S+)\t(.+)$/.exec(l)).filter(Boolean).map((m) => ({ id: m[1], name: m[2] }));
    },
    async usage(ctx) {
      const r = await run(ctx, ['usage']);
      try { return { ...parseAgyUsage(JSON.parse(r.lines.join('\n'))), source: 'mock' }; } catch { return { supported: true, availability: AVAILABILITY.UNKNOWN, groups: [] }; }
    },
  };
}

module.exports = { mockAuthAdapter, MOCK_CLI };
