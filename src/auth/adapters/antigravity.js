'use strict';

const path = require('node:path');
const fs = require('node:fs');
const { resolveAgyBinary, readVersion, agyAcpArgs } = require('../../runtime/process-manager');
const { prepareAgyEnvironment } = require('../../runtime/agy-environment');
const { TESTED_VERSIONS } = require('../../providers/antigravity-security');
const { AUTHENTICATION, SUPPORT, AUTH_SCOPE, LOGOUT_SCOPE, AVAILABILITY } = require('../states');
const { NativeAgentError } = require('../errors');
const { installationView, statusCommand } = require('./common');

/**
 * Google Antigravity CLI (`agy`). Sign-in lives in the OS keyring of the current user and is shared with every
 * other program that uses agy (scope: global).
 *
 * - status: `agy login --status` (exit 0 signed in, 1 not), verified on 1.6.0;
 * - sign-in: ACP `authenticate` with the advertised `oauth-personal` method — the official programmatic path;
 *   agy opens the Google page itself. API-key and Agent Platform methods are never offered;
 * - quota: `agy usage --json` (buckets with remaining fraction and reset time), no inference;
 * - models: `agy models`;
 * - logout: `agy logout` (global, requires explicit confirmation).
 */
const PROVIDER_ID = 'google-antigravity';
const GOOGLE_METHOD = 'oauth-personal';
const REFUSED_ACP_METHODS = ['gemini-api-key', 'agent-platform', 'terminal-login'];
/** agy ≤ 1.5.29 ignored permission rules over ACP (vendor changelog 1.5.30). */
const MIN_VERSION = '1.5.30';
const ALLOWED_HOSTS = ['accounts.google.com', 'antigravity.google'];

function antigravityAuthAdapter({ settings = () => ({}), env = process.env } = {}) {
  const binary = () => resolveAgyBinary((settings() || {}).agyPath, { env });

  return {
    providerId: PROVIDER_ID,
    displayName: 'Google Antigravity',
    scope: AUTH_SCOPE.GLOBAL,
    allowedHosts: ALLOWED_HOSTS,
    testedVersions: TESTED_VERSIONS,
    minVersion: MIN_VERSION,
    capabilities: {
      detection: SUPPORT.VERIFIED,
      version: SUPPORT.VERIFIED,
      statusCheck: SUPPORT.VERIFIED,
      accountInfo: SUPPORT.VERIFIED,
      browserLogin: SUPPORT.SUPPORTED_UNVERIFIED,
      deviceCode: SUPPORT.UNSUPPORTED,
      accountSelection: SUPPORT.REQUIRES_USER,
      accountSwitch: SUPPORT.REQUIRES_USER,
      logout: SUPPORT.SUPPORTED_UNVERIFIED,
      cancel: SUPPORT.SUPPORTED_UNVERIFIED,
      headless: SUPPORT.UNSUPPORTED,
      models: SUPPORT.VERIFIED,
      usage: SUPPORT.VERIFIED,
    },
    notes: [
      'Sign-in is shared with every program that uses agy for this Windows user.',
      '`agy login --no-browser` (paste an authorization code) exists but is not used: the browser flow is available.',
      'Account switching = sign in again and pick another Google account on the Google page.',
    ],

    async detect() {
      const bin = binary();
      return installationView({ binary: bin, rawVersion: bin ? await readVersion(bin) : null, testedVersions: TESTED_VERSIONS, minVersion: MIN_VERSION });
    },

    methods(status) {
      const out = [];
      if (status && status.status === AUTHENTICATION.AUTHENTICATED) {
        out.push({ id: 'existing-session', kind: 'existing_session', label: 'Use the existing sign-in', support: SUPPORT.VERIFIED, scope: AUTH_SCOPE.GLOBAL });
      }
      out.push({ id: 'google', kind: 'browser', label: 'Continue with Google', support: SUPPORT.SUPPORTED_UNVERIFIED, scope: AUTH_SCOPE.GLOBAL, browser: 'opened_by_provider' });
      return out;
    },

    async status(ctx) {
      const bin = binary();
      if (!bin) return { status: AUTHENTICATION.UNKNOWN, detail: 'not_installed' };
      const r = await statusCommand(ctx, bin, ['login', '--status'], { env: ctx.env, cwd: ctx.workDir });
      if (r.outcome !== 'exited') return { status: AUTHENTICATION.UNKNOWN, detail: r.outcome };
      const text = r.lines.join('\n');
      if (r.code === 0) {
        const m = /Signed in as\s+(.+?)(?:\s+\(([^)]+)\))?\.?\s*$/m.exec(text);
        return { status: AUTHENTICATION.AUTHENTICATED, account: m ? { id: m[1].trim(), kind: 'google' } : null, method: m && m[2] ? m[2] : 'Google OAuth' };
      }
      if (/expired|re-?authenticate|sign in again/i.test(text)) return { status: AUTHENTICATION.EXPIRED };
      if (r.code === 1) return { status: AUTHENTICATION.UNAUTHENTICATED };
      return { status: AUTHENTICATION.ERROR, detail: `exit ${r.code}` };
    },

    /** ACP `authenticate(oauth-personal)` in a hidden, dedicated `agy acp` process. */
    async login(ctx, methodId) {
      if (methodId === 'existing-session') return { confirmedBy: 'status' };
      if (methodId !== 'google') throw new NativeAgentError('unsupported', `Unsupported sign-in method: ${methodId}`);
      const bin = binary();
      if (!bin) throw new NativeAgentError('not_installed', 'Antigravity CLI (agy) is not installed.');
      const authDir = path.join(ctx.runtimeDir, 'auth', 'antigravity');
      fs.mkdirSync(authDir, { recursive: true });
      const environment = prepareAgyEnvironment(authDir, { appDataDir: 'native-agent-auth' });
      const conn = ctx.connectAcp({
        command: bin,
        args: agyAcpArgs({ sandbox: true, environment }),
        cwd: authDir,
        env: ctx.env,
      }, { timeoutMs: ctx.timeoutMs });
      const stop = () => { try { conn.stop(); } catch { /* gone */ } };
      ctx.onCancel(stop);
      try {
        const info = await conn.start();
        const methods = ((info && info.authMethods) || []).map((m) => m.id);
        if (!methods.includes(GOOGLE_METHOD)) {
          throw new NativeAgentError('unexpected_prompt', `Antigravity no longer advertises ${GOOGLE_METHOD} (advertised: ${methods.filter((m) => !REFUSED_ACP_METHODS.includes(m)).join(', ') || 'none'}).`);
        }
        ctx.emit('auth.browser_required', { opened: 'provider', url: null, hint: 'The Google sign-in page opens in your default browser.' });
        ctx.emit('auth.waiting', { phase: 'browser' });
        await conn.authenticate(GOOGLE_METHOD);
        return { confirmedBy: 'status' };
      } finally {
        stop();
      }
    },

    async logout(ctx, { scope }) {
      if (scope === LOGOUT_SCOPE.APPLICATION) return { scope, changed: false, note: 'This application keeps no Antigravity credentials of its own; the global sign-in is unchanged.' };
      if (scope === LOGOUT_SCOPE.REVOKE) throw new NativeAgentError('unsupported', 'Revoke access on the Google account page (myaccount.google.com/permissions).', { details: { url: 'https://myaccount.google.com/permissions' } });
      const bin = binary();
      if (!bin) throw new NativeAgentError('not_installed', 'Antigravity CLI (agy) is not installed.');
      const r = await statusCommand(ctx, bin, ['logout'], { env: ctx.env, cwd: ctx.workDir, timeoutMs: 30000 });
      if (r.outcome !== 'exited' || r.code !== 0) throw new NativeAgentError('provider_error', `agy logout did not complete (${r.outcome}${r.code != null ? `, exit ${r.code}` : ''}).`);
      return { scope, changed: true };
    },

    async models(ctx) {
      const bin = binary();
      if (!bin) return null;
      const r = await statusCommand(ctx, bin, ['models'], { env: ctx.env, cwd: ctx.workDir, timeoutMs: 45000 });
      if (r.outcome !== 'exited' || r.code !== 0) throw new NativeAgentError('provider_unavailable', `agy models failed (${r.outcome}${r.code != null ? `, exit ${r.code}` : ''}).`);
      return r.lines
        .map((l) => /^([a-z0-9][a-z0-9._-]+)\t(.+)$/i.exec(l))
        .filter(Boolean)
        .map((m) => ({ id: m[1], name: m[2].trim() }));
    },

    async usage(ctx) {
      const bin = binary();
      if (!bin) return { supported: true, availability: AVAILABILITY.UNKNOWN, groups: [] };
      const r = await statusCommand(ctx, bin, ['usage', '--json'], { env: ctx.env, cwd: ctx.workDir, timeoutMs: 45000 });
      if (r.outcome !== 'exited' || r.code !== 0) return { supported: true, availability: AVAILABILITY.UNKNOWN, groups: [], detail: r.outcome };
      let data;
      try { data = JSON.parse(r.lines.join('\n')); } catch { return { supported: true, availability: AVAILABILITY.UNKNOWN, groups: [], detail: 'unparsable' }; }
      return parseAgyUsage(data);
    },
  };
}

/** `agy usage --json` → groups of quota windows. A group is exhausted when any of its windows has 0 left. */
function parseAgyUsage(data) {
  const groups = (((data || {}).command || {}).data || {}).groups || [];
  const out = groups.map((g) => {
    const windows = (g.buckets || []).map((b) => ({
      id: String(b.id || ''),
      name: String(b.name || ''),
      window: String(b.window || ''),
      remainingFraction: typeof b.remaining_fraction === 'number' ? b.remaining_fraction : null,
      resetAt: b.reset_time && Number.isFinite(Date.parse(b.reset_time)) ? new Date(Date.parse(b.reset_time)).toISOString() : null,
    }));
    const exhausted = windows.filter((w) => w.remainingFraction === 0);
    return {
      name: String(g.name || ''),
      windows,
      availability: windows.length === 0 ? AVAILABILITY.UNKNOWN : (exhausted.length ? AVAILABILITY.QUOTA_EXHAUSTED : AVAILABILITY.AVAILABLE),
      resetAt: exhausted.map((w) => w.resetAt).filter(Boolean).sort().pop() || null,
    };
  });
  const any = out.some((g) => g.availability === AVAILABILITY.AVAILABLE);
  const all = out.length > 0 && out.every((g) => g.availability === AVAILABILITY.QUOTA_EXHAUSTED);
  return {
    supported: true,
    source: 'agy usage --json',
    availability: any ? AVAILABILITY.AVAILABLE : (all ? AVAILABILITY.QUOTA_EXHAUSTED : AVAILABILITY.UNKNOWN),
    groups: out,
  };
}

module.exports = { antigravityAuthAdapter, parseAgyUsage, GOOGLE_METHOD, MIN_VERSION, ALLOWED_HOSTS };
