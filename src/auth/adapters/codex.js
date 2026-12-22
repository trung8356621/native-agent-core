'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { resolveCodexBinary, resolveBundledCodexNative, readVersion } = require('../../runtime/process-manager');
const { AUTHENTICATION, SUPPORT, AUTH_SCOPE, LOGOUT_SCOPE, AVAILABILITY } = require('../states');
const { NativeAgentError } = require('../errors');
const { installationView, statusCommand } = require('./common');
const { looksLikePrompt } = require('../cli-runner');

/**
 * OpenAI Codex (ChatGPT sign-in). Credentials are written to a CODEX_HOME owned by this application
 * (`<runtimeDir>/codex-profile`), the same folder the Codex ACP runtime reads — not the user's personal
 * `~/.codex` (scope: application).
 *
 * - status: `codex login status` (exit 0 signed in);
 * - sign-in: `codex login` (browser opened by Codex, local callback) or `codex login --device-auth`;
 *   API-key and access-token logins are never used;
 * - logout: `codex logout` (this application's profile only).
 */
const PROVIDER_ID = 'openai-codex';
const ALLOWED_HOSTS = ['auth.openai.com', 'chatgpt.com'];
const TESTED_VERSIONS = Object.freeze(['0.178.0']);
const KNOWN_LINES = [
  /^WARNING: proceeding, even though we could not create PATH aliases/i,
  /^Welcome to Codex/i,
  /^OpenAI's command-line coding agent/i,
  /^Follow these steps to sign in/i,
  /^\d\.\s+(Open this link|Enter this one-time code)/i,
  /^https:\/\//i,
  /^[A-Z0-9]{4}-[A-Z0-9]{4,5}$/,
  /^Continue only if you started this login/i,
  /^Starting local login server/i,
  /^If your browser did not open/i,
  /^On a remote or headless machine/i,
  /^Successfully logged in/i,
];

function codexAuthAdapter({ settings = () => ({}), env = process.env, runtimeDir = null, resolveNative = resolveBundledCodexNative } = {}) {
  const binary = () => {
    const configured = resolveCodexBinary((settings() || {}).codexPath, { env });
    if (configured && !/\.(cmd|bat|ps1)$/i.test(configured)) return configured;
    return resolveNative() || null;
  };
  const codexHome = (ctx) => {
    const dir = path.join(runtimeDir || ctx.runtimeDir, 'codex-profile');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  };
  const childEnv = (ctx) => {
    const out = { ...ctx.env, CODEX_HOME: codexHome(ctx), NO_COLOR: '1' };
    delete out.OPENAI_API_KEY;
    delete out.CODEX_API_KEY;
    delete out.CODEX_ACCESS_TOKEN;
    return out;
  };

  function loginFlow(ctx, args, kind) {
    const bin = binary();
    if (!bin) throw new NativeAgentError('not_installed', 'Codex CLI was not found.');
    let url = null;
    let userCode = null;
    let announced = false;
    const handle = ctx.runHidden({
      command: bin,
      args,
      env: childEnv(ctx),
      cwd: codexHome(ctx),
      timeoutMs: ctx.timeoutMs,
      purpose: 'login',
      onLine: (raw) => {
        const line = raw.trim();
        const link = /(https:\/\/[^\s)]+)/.exec(line);
        if (link && !url) url = link[1];
        const code = /^([A-Z0-9]{4}-[A-Z0-9]{4,5})$/.exec(line);
        if (code) userCode = code[1];
        if (kind === 'device' && !announced && url && userCode) {
          announced = true;
          ctx.deviceCode({ userCode, verificationUri: url });
          ctx.emit('auth.waiting', { phase: 'device_code' });
        }
        if (kind === 'browser' && !announced && url) {
          announced = true;
          ctx.browserUrl(url, { opened: 'provider' });
          ctx.emit('auth.waiting', { phase: 'browser' });
        }
        if (!KNOWN_LINES.some((re) => re.test(line)) && looksLikePrompt(line)) {
          throw new NativeAgentError('unexpected_prompt', 'Codex asked an unexpected question during sign-in; the flow was stopped.', { details: { line: ctx.redact(line).slice(0, 200) } });
        }
      },
    });
    ctx.onCancel(() => handle.cancel());
    return handle.done.then((r) => {
      if (r.outcome === 'cancelled') throw new NativeAgentError('cancelled', 'Sign-in was cancelled.');
      if (r.outcome === 'timeout') throw new NativeAgentError('timeout', 'Sign-in was not completed in time.');
      if (r.error) throw r.error;
      if (r.code !== 0) throw new NativeAgentError('auth_required', `Codex sign-in did not complete (exit ${r.code}).`);
      return { confirmedBy: 'status' };
    });
  }

  return {
    providerId: PROVIDER_ID,
    displayName: 'OpenAI Codex',
    scope: AUTH_SCOPE.APPLICATION,
    allowedHosts: ALLOWED_HOSTS,
    testedVersions: TESTED_VERSIONS,
    minVersion: null,
    capabilities: {
      detection: SUPPORT.VERIFIED,
      version: SUPPORT.VERIFIED,
      statusCheck: SUPPORT.VERIFIED,
      accountInfo: SUPPORT.UNSUPPORTED,
      browserLogin: SUPPORT.SUPPORTED_UNVERIFIED,
      deviceCode: SUPPORT.SUPPORTED_UNVERIFIED,
      accountSelection: SUPPORT.REQUIRES_USER,
      accountSwitch: SUPPORT.REQUIRES_USER,
      logout: SUPPORT.SUPPORTED_UNVERIFIED,
      cancel: SUPPORT.VERIFIED,
      headless: SUPPORT.SUPPORTED_UNVERIFIED,
      models: SUPPORT.SUPPORTED_UNVERIFIED,
      usage: SUPPORT.UNSUPPORTED,
    },
    notes: [
      'Sign-in is stored in this application\'s own Codex profile, not in ~/.codex.',
      'Device-code start verified on 0.178.0 in a private profile; completion not verified.',
      'Models are discovered from the Codex ACP session catalog (no CLI listing).',
    ],

    async detect() {
      const bin = binary();
      return installationView({ binary: bin, rawVersion: bin ? await readVersion(bin) : null, testedVersions: TESTED_VERSIONS });
    },

    methods(status) {
      const out = [];
      if (status && status.status === AUTHENTICATION.AUTHENTICATED) {
        out.push({ id: 'existing-session', kind: 'existing_session', label: 'Use the existing ChatGPT sign-in', support: SUPPORT.VERIFIED, scope: AUTH_SCOPE.APPLICATION });
      }
      out.push({ id: 'chatgpt-browser', kind: 'browser', label: 'Continue in the browser (ChatGPT)', support: SUPPORT.SUPPORTED_UNVERIFIED, scope: AUTH_SCOPE.APPLICATION, browser: 'opened_by_provider' });
      out.push({ id: 'chatgpt-device', kind: 'device_code', label: 'Sign in with a device code', support: SUPPORT.SUPPORTED_UNVERIFIED, scope: AUTH_SCOPE.APPLICATION });
      return out;
    },

    async status(ctx) {
      const bin = binary();
      if (!bin) return { status: AUTHENTICATION.UNKNOWN, detail: 'not_installed' };
      const r = await statusCommand(ctx, bin, ['login', 'status'], { env: childEnv(ctx), cwd: codexHome(ctx) });
      if (r.outcome !== 'exited') return { status: AUTHENTICATION.UNKNOWN, detail: r.outcome };
      const text = r.lines.join('\n');
      if (r.code === 0) {
        const apiKey = /api key/i.test(text);
        return { status: AUTHENTICATION.AUTHENTICATED, method: apiKey ? 'api_key' : 'chatgpt', ...(apiKey ? { warning: 'This profile is signed in with an API key; the library never selects API-key billing.' } : {}) };
      }
      if (/expired|refresh token/i.test(text)) return { status: AUTHENTICATION.EXPIRED };
      if (/not logged in/i.test(text)) return { status: AUTHENTICATION.UNAUTHENTICATED };
      return { status: AUTHENTICATION.ERROR, detail: `exit ${r.code}` };
    },

    async login(ctx, methodId) {
      if (methodId === 'existing-session') return { confirmedBy: 'status' };
      if (methodId === 'chatgpt-browser') return loginFlow(ctx, ['login'], 'browser');
      if (methodId === 'chatgpt-device') return loginFlow(ctx, ['login', '--device-auth'], 'device');
      throw new NativeAgentError('unsupported', `Unsupported sign-in method: ${methodId}`);
    },

    async logout(ctx, { scope }) {
      if (scope === LOGOUT_SCOPE.REVOKE) throw new NativeAgentError('unsupported', 'Revoke access in your ChatGPT account settings.');
      const bin = binary();
      if (!bin) throw new NativeAgentError('not_installed', 'Codex CLI was not found.');
      // Both application and global logout only touch this application's CODEX_HOME.
      const r = await statusCommand(ctx, bin, ['logout'], { env: childEnv(ctx), cwd: codexHome(ctx), timeoutMs: 30000 });
      if (r.outcome !== 'exited') throw new NativeAgentError('provider_error', `codex logout did not complete (${r.outcome}).`);
      return { scope: LOGOUT_SCOPE.APPLICATION, changed: r.code === 0 };
    },

    async models() { return null; },

    async usage() {
      return { supported: false, availability: AVAILABILITY.UNKNOWN, groups: [] };
    },
  };
}

module.exports = { codexAuthAdapter, ALLOWED_HOSTS, TESTED_VERSIONS };
