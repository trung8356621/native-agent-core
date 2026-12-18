'use strict';

const { resolveOpencodeBinary, readVersion } = require('../../runtime/process-manager');
const { TESTED_VERSIONS } = require('../../providers/opencode-security');
const { AUTHENTICATION, SUPPORT, AUTH_SCOPE, LOGOUT_SCOPE, AVAILABILITY } = require('../states');
const { NativeAgentError } = require('../errors');
const { installationView, statusCommand } = require('./common');
const { looksLikePrompt } = require('../cli-runner');

/**
 * OpenCode CLI. Free OpenCode models work without an account; signing in to an OpenCode account is optional.
 * Credentials and session history share one store (`opencode.db`) for the OS user (scope: global).
 *
 * - status: `opencode auth list --format json --standalone` (integration `opencode`);
 * - sign-in: `opencode auth login opencode --method device --standalone` — hidden device-code flow
 *   (the bare `opencode auth login` shows the numbered terminal picker; it is never used);
 * - accounts: `auth switch opencode <credential>` / `auth logout opencode <credential>` with explicit ids only;
 * - models: `opencode models --standalone`;
 * - quota: not reported by the CLI (unknown).
 */
const PROVIDER_ID = 'opencode';
const INTEGRATION = 'opencode';
const ALLOWED_HOSTS = ['opencode.ai', '.opencode.ai'];
const MIN_VERSION = '2.5.0';
/** Lines of the device flow that are expected; any other question-like line stops the flow. */
const KNOWN_LINES = [
  /^Connect an integration$/i,
  /^Starting authorization/i,
  /^Authorization started$/i,
  /^Enter code:/i,
  /^https:\/\//i,
  /^Waiting for authorization/i,
  /^(Connected|Authorized|Authorization (complete|successful)|Logged in|Signed in|Done|Success)/i,
];

const PROVIDER_KEYS = [
  'OPENAI_API_KEY', 'CODEX_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY',
  'OPENROUTER_API_KEY', 'GROQ_API_KEY', 'MISTRAL_API_KEY', 'XAI_API_KEY', 'DEEPSEEK_API_KEY', 'TOGETHER_API_KEY', 'OPENCODE_API_KEY',
];

/** Strip the CLI's box-drawing decoration (`|`, `•`, `o`, `T`, `x`, `—`). */
function cleanLine(line) {
  return String(line).replace(/^\s*(?:[|│┌└•○●◇◆◒◐◓◑—–]|[ToxX](?=\s{2}))\s*/, '').trim();
}

function opencodeAuthAdapter({ settings = () => ({}), env = process.env } = {}) {
  const binary = () => resolveOpencodeBinary((settings() || {}).opencodePath, { env });
  const childEnv = (ctx) => {
    const out = { ...ctx.env };
    for (const k of PROVIDER_KEYS) delete out[k];
    out.NO_COLOR = '1';
    out.BROWSER = out.BROWSER || 'none';
    return out;
  };

  async function connections(ctx) {
    const bin = binary();
    if (!bin) return null;
    const r = await statusCommand(ctx, bin, ['auth', 'list', '--format', 'json', '--standalone'], { env: childEnv(ctx), cwd: ctx.workDir, timeoutMs: 45000 });
    if (r.outcome !== 'exited' || r.code !== 0) return { error: `${r.outcome}${r.code != null ? `, exit ${r.code}` : ''}` };
    let list;
    try { list = JSON.parse(r.lines.join('\n')); } catch { return { error: 'unparsable' }; }
    const integration = (Array.isArray(list) ? list : []).find((x) => x && x.id === INTEGRATION);
    return { connections: ((integration && integration.connections) || []).filter((c) => c && c.type === 'credential') };
  }

  return {
    providerId: PROVIDER_ID,
    displayName: 'OpenCode',
    scope: AUTH_SCOPE.GLOBAL,
    authRequired: false,
    allowedHosts: ALLOWED_HOSTS,
    testedVersions: TESTED_VERSIONS,
    minVersion: MIN_VERSION,
    capabilities: {
      detection: SUPPORT.VERIFIED,
      version: SUPPORT.VERIFIED,
      statusCheck: SUPPORT.VERIFIED,
      accountInfo: SUPPORT.VERIFIED,
      browserLogin: SUPPORT.UNSUPPORTED,
      deviceCode: SUPPORT.SUPPORTED_UNVERIFIED,
      accountSelection: SUPPORT.SUPPORTED_UNVERIFIED,
      accountSwitch: SUPPORT.SUPPORTED_UNVERIFIED,
      logout: SUPPORT.SUPPORTED_UNVERIFIED,
      cancel: SUPPORT.VERIFIED,
      headless: SUPPORT.SUPPORTED_UNVERIFIED,
      models: SUPPORT.VERIFIED,
      usage: SUPPORT.UNSUPPORTED,
    },
    notes: [
      'Free OpenCode models work without signing in.',
      'Device-code start verified on 2.5.1 in a private profile; completion against a real account not verified.',
      'Secured (restricted / skill-porting) jobs use a private profile and stay anonymous: they never inherit the personal sign-in.',
    ],

    async detect() {
      const bin = binary();
      return installationView({ binary: bin, rawVersion: bin ? await readVersion(bin) : null, testedVersions: TESTED_VERSIONS, minVersion: MIN_VERSION });
    },

    methods(status) {
      const out = [];
      if (status && status.status === AUTHENTICATION.AUTHENTICATED) {
        out.push({ id: 'existing-session', kind: 'existing_session', label: 'Use the existing OpenCode account', support: SUPPORT.VERIFIED, scope: AUTH_SCOPE.GLOBAL });
      }
      out.push({ id: 'device', kind: 'device_code', label: 'Sign in with a device code', support: SUPPORT.SUPPORTED_UNVERIFIED, scope: AUTH_SCOPE.GLOBAL });
      return out;
    },

    async status(ctx) {
      const r = await connections(ctx);
      if (!r) return { status: AUTHENTICATION.UNKNOWN, detail: 'not_installed', required: false };
      if (r.error) return { status: AUTHENTICATION.UNKNOWN, detail: r.error, required: false };
      if (!r.connections.length) return { status: AUTHENTICATION.UNAUTHENTICATED, required: false, anonymous: true };
      return {
        status: AUTHENTICATION.AUTHENTICATED,
        required: false,
        method: r.connections[0].method || null,
        account: r.connections[0].label ? { id: String(r.connections[0].label), kind: 'opencode' } : null,
        accounts: r.connections.map((c) => ({ credentialId: String(c.id), id: c.label ? String(c.label) : null, method: c.method || null })),
      };
    },

    async listAccounts(ctx) {
      const s = await this.status(ctx);
      return s.accounts || [];
    },

    async login(ctx, methodId) {
      if (methodId === 'existing-session') return { confirmedBy: 'status' };
      if (methodId !== 'device') throw new NativeAgentError('unsupported', `Unsupported sign-in method: ${methodId}`);
      const bin = binary();
      if (!bin) throw new NativeAgentError('not_installed', 'OpenCode CLI is not installed.');
      let userCode = null;
      let url = null;
      let announced = false;
      let lastError = null;
      const handle = ctx.runHidden({
        command: bin,
        args: ['auth', 'login', INTEGRATION, '--method', 'device', '--standalone'],
        env: childEnv(ctx),
        cwd: ctx.workDir,
        timeoutMs: ctx.timeoutMs,
        purpose: 'login',
        onLine: (raw) => {
          const line = cleanLine(raw);
          if (!line) return;
          const code = /^Enter code:\s*([A-Z0-9][A-Z0-9-]{3,})/i.exec(line);
          if (code) userCode = code[1];
          const link = /(https:\/\/\S+)/.exec(line);
          if (link) url = link[1];
          if (/^Failed$|^Error\b|failed:|error:/i.test(line)) lastError = line;
          if (/^Waiting for authorization/i.test(line)) ctx.emit('auth.waiting', { phase: 'device_code' });
          if (!announced && userCode && url) {
            announced = true;
            ctx.deviceCode({ userCode, verificationUri: url });
          }
          const known = KNOWN_LINES.some((re) => re.test(line));
          if (!known && looksLikePrompt(line)) throw new NativeAgentError('unexpected_prompt', 'OpenCode asked an unexpected question during sign-in; the flow was stopped.', { details: { line: ctx.redact(line).slice(0, 200) } });
        },
      });
      ctx.onCancel(() => handle.cancel());
      const r = await handle.done;
      if (r.outcome === 'cancelled') throw new NativeAgentError('cancelled', 'Sign-in was cancelled.');
      if (r.outcome === 'timeout') throw new NativeAgentError('timeout', 'Sign-in was not completed in time.');
      if (r.error) throw r.error;
      if (r.code !== 0) throw new NativeAgentError('auth_required', `OpenCode sign-in did not complete${lastError ? `: ${ctx.redact(lastError)}` : ''}.`);
      return { confirmedBy: 'status' };
    },

    async switchAccount(ctx, credentialId) {
      const bin = binary();
      if (!bin) throw new NativeAgentError('not_installed', 'OpenCode CLI is not installed.');
      if (!/^[A-Za-z0-9_-]{4,80}$/.test(String(credentialId || ''))) throw new NativeAgentError('invalid_config', 'A credential id from listAccounts() is required.');
      const r = await statusCommand(ctx, bin, ['auth', 'switch', INTEGRATION, String(credentialId), '--standalone'], { env: childEnv(ctx), cwd: ctx.workDir, timeoutMs: 30000 });
      if (r.outcome !== 'exited' || r.code !== 0) throw new NativeAgentError('provider_error', `opencode auth switch did not complete (${r.outcome}${r.code != null ? `, exit ${r.code}` : ''}).`);
      return { changed: true };
    },

    async logout(ctx, { scope, credentialId = null }) {
      if (scope === LOGOUT_SCOPE.APPLICATION) return { scope, changed: false, note: 'This application keeps no OpenCode credentials of its own; the global sign-in is unchanged.' };
      if (scope === LOGOUT_SCOPE.REVOKE) throw new NativeAgentError('unsupported', 'Revoke access in the OpenCode console (opencode.ai).');
      const bin = binary();
      if (!bin) throw new NativeAgentError('not_installed', 'OpenCode CLI is not installed.');
      let id = credentialId;
      if (!id) {
        const accounts = await this.listAccounts(ctx);
        if (accounts.length !== 1) throw new NativeAgentError('invalid_config', 'Choose which OpenCode account to sign out (credentialId).', { details: { accounts: accounts.length } });
        id = accounts[0].credentialId;
      }
      if (!/^[A-Za-z0-9_-]{4,80}$/.test(String(id))) throw new NativeAgentError('invalid_config', 'Invalid credential id.');
      const r = await statusCommand(ctx, bin, ['auth', 'logout', INTEGRATION, String(id), '--standalone'], { env: childEnv(ctx), cwd: ctx.workDir, timeoutMs: 30000 });
      if (r.outcome !== 'exited' || r.code !== 0) throw new NativeAgentError('provider_error', `opencode auth logout did not complete (${r.outcome}${r.code != null ? `, exit ${r.code}` : ''}).`);
      return { scope, changed: true };
    },

    async models(ctx) {
      const bin = binary();
      if (!bin) return null;
      const r = await statusCommand(ctx, bin, ['models', '--standalone'], { env: childEnv(ctx), cwd: ctx.workDir, timeoutMs: 60000 });
      if (r.outcome !== 'exited' || r.code !== 0) throw new NativeAgentError('provider_unavailable', `opencode models failed (${r.outcome}${r.code != null ? `, exit ${r.code}` : ''}).`);
      return r.lines.map((l) => l.trim()).filter((l) => /^[a-z0-9][\w.-]*\/[\w.:-]+$/i.test(l)).map((id) => ({ id, name: id }));
    },

    async usage() {
      return { supported: false, availability: AVAILABILITY.UNKNOWN, groups: [], note: 'OpenCode does not report quota; a "Free usage limit reached" reply is detected per turn.' };
    },
  };
}

module.exports = { opencodeAuthAdapter, cleanLine, ALLOWED_HOSTS, KNOWN_LINES };
