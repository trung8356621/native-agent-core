'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { AcpProxyConnection } = require('../acp/acp-proxy');
const { OpenAiResponsesConnection } = require('../api/openai-responses-connection');
const { verifyOpenCodeIsolation } = require('./opencode-isolation');
const {
  resolveAgyBinary, readVersion, agyAcpArgs,
  resolveCodexBinary, resolveCodexAcpEntry, resolveBundledCodexNative,
  resolveOpencodeBinary, opencodeAcpArgs,
} = require('../runtime/process-manager');
const { prepareAgyEnvironment } = require('../runtime/agy-environment');
const { filteredEnv } = require('../runtime/env');
const { STATUS, securityGate, applyRiskAcceptance } = require('./status');

const CLIENT_INFO = { name: 'native-agent-core', title: 'Native Agent Core', version: '0.1.1' };

/** Official Codex ACP ChatGPT auth method id (`api-key` / gateway are never selected). */
const CODEX_CHATGPT_AUTH = 'chat-gpt';

/** Official OpenCode ACP auth method id (optional — free models work without login). */
const OPENCODE_LOGIN_AUTH = 'opencode-login';

function traceTo(runtimeDir) {
  return (entry) => {
    try {
      fs.mkdirSync(runtimeDir, { recursive: true });
      fs.appendFileSync(path.join(runtimeDir, 'acp-trace.jsonl'), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
    } catch { /* diagnostics only */ }
  };
}

function openCodeEnvironment(sourceEnv = process.env) {
  const envOut = { ...filteredEnv(sourceEnv) };
  for (const k of [
    'OPENAI_API_KEY', 'CODEX_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
    'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENROUTER_API_KEY', 'GROQ_API_KEY',
    'MISTRAL_API_KEY', 'XAI_API_KEY', 'DEEPSEEK_API_KEY', 'TOGETHER_API_KEY',
    'OPENCODE_API_KEY',
  ]) delete envOut[k];
  return envOut;
}

function onPath(names, env = process.env, platform = process.platform) {
  const dirs = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  const exts = platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of dirs) {
    for (const name of names) {
      for (const ext of exts) {
        const candidate = path.join(dir, name + ext);
        try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* next */ }
      }
    }
  }
  return null;
}

const AGY_SECURITY = Object.freeze({
  verifiedPlatforms: [],
  findings: {
    'win32-10': 'SECURITY_BLOCKED: trên Windows 10, agy 1.5.24 đọc file ngoài workspace và .env mà không xin quyền (B-18, D-32); không có sandbox hệ điều hành.',
    default: 'SECURITY_BLOCKED: chưa đạt kiểm thử decoy đọc file trên nền tảng này.',
  },
  findingIds: {
    'win32-10': 'agy-1.5.24-win32-10-B17-B18',
    default: 'agy-unverified-filesystem',
  },
});

const CODEX_SECURITY = Object.freeze({
  verifiedPlatforms: [],
  findings: {
    default: 'SECURITY_BLOCKED: Codex ACP chưa qua kiểm thử decoy đọc file trên nền tảng này; chỉ bật cho thử nghiệm cá nhân với tài khoản ChatGPT của bạn.',
  },
  findingIds: {
    default: 'codex-acp-unverified-filesystem',
  },
});

const OPENCODE_SECURITY = Object.freeze({
  verifiedPlatforms: [],
  findings: {
    default: 'SECURITY_BLOCKED: OpenCode ACP chưa qua kiểm thử decoy đọc file trên nền tảng này; chỉ bật cho thử nghiệm cá nhân (ưu tiên model miễn phí).',
  },
  findingIds: {
    default: 'opencode-acp-unverified-filesystem',
  },
});

const OPENCODE_FREE_DATA_WARNING =
  'Một số model miễn phí OpenCode có thể lưu hoặc dùng dữ liệu để cải thiện dịch vụ (tùy model). Không gửi secret ngoài phạm vi ứng dụng.';

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function codexLoginBinary(detected, { resolveNative = resolveBundledCodexNative } = {}) {
  const configured = detected && detected.codex;
  if (configured && !/\.(cmd|bat|ps1)$/i.test(configured)) return configured;
  return resolveNative() || configured || null;
}

function unknownCapability() {
  return {
    streaming: 'unknown',
    cancellation: 'unknown',
    sessionResume: 'unknown',
    toolCalls: 'unknown',
    mcp: 'unknown',
    mcpTransports: [],
    files: 'unknown',
    images: 'unknown',
  };
}

/**
 * Built-in provider registry extracted from the Desktop runtime.
 * Does not include product-local modes. Claude Code stays policy-blocked.
 */
function buildBuiltinProviders({
  settings = () => ({}),
  secret = () => null,
  fetchImpl = globalThis.fetch,
  runtimeDir,
  clientInfo = CLIENT_INFO,
  permissionPlugin = null,
  appDataDir = 'native-agent',
  includeMock = false,
  mockAgentPath = null,
  platform = process.platform,
  release,
  env = process.env,
} = {}) {
  if (!runtimeDir) throw new Error('runtimeDir is required');
  const providers = [];
  const proxy = (policy, runtime, extra = {}) => new AcpProxyConnection({
    clientInfo,
    policy,
    permissionPlugin,
    trace: traceTo(runtimeDir),
    runtime,
    ...extra,
  });

  providers.push({
    id: 'fosta', kind: 'api', label: 'Fosta (Experimental · Third-party)',
    billing: 'OpenAI-compatible third-party API. Prompt and task data are sent to the Fosta server; local low-sensitivity testing only.',
    taskInputs: 'embedded',
    thirdPartyWarning: 'Không dùng cho production, deployment, SSH/VPS, credential, dữ liệu khách hàng hoặc bí mật kinh doanh.',
    capabilities: { ...unknownCapability(), streaming: false, cancellation: true, sessionResume: false, toolCalls: false, mcp: false, mcpTransports: [], files: true, images: false },
    async detect() { return { available: !!secret('fosta'), version: 'Responses API' }; },
    async availability() { return secret('fosta') ? { status: STATUS.AVAILABLE, version: 'Responses API' } : { status: STATUS.AUTH_REQUIRED, reason: 'Chưa cấu hình API Key Fosta.' }; },
    connect() {
      const s = settings() || {};
      return new OpenAiResponsesConnection({ baseUrl: s.fostaBaseUrl, apiKey: secret('fosta'), model: s.fostaModel, fetchImpl });
    },
  });

  providers.push({
    id: 'google-antigravity',
    kind: 'acp',
    label: 'Google Antigravity (agy acp)',
    billing: 'Tài khoản Google của bạn, đăng nhập trong agy (Free/Pro/Ultra). Không dùng API trả phí.',
    taskInputs: 'embedded',
    capabilities: { ...unknownCapability(), streaming: true, cancellation: true, sessionResume: 'unknown', toolCalls: true, mcp: true, mcpTransports: ['http'], files: 'unknown', images: 'unknown' },
    async detect() {
      const binary = resolveAgyBinary((settings() || {}).agyPath);
      if (!binary) return { available: false, reason: 'agy_not_installed' };
      return { available: true, binary, version: await readVersion(binary) };
    },
    async availability() {
      const d = await this.detect();
      if (!d.available) return { status: STATUS.NOT_INSTALLED, reason: 'Chưa cài Antigravity CLI (agy).' };
      const gate = applyRiskAcceptance(securityGate(AGY_SECURITY, platform, release), ((settings() || {}).riskAcceptance || {})['google-antigravity']);
      if (gate) return { ...gate, version: d.version };
      return { status: STATUS.INSTALLED, version: d.version };
    },
    connect(detected, policy) {
      const s = settings() || {};
      const environment = prepareAgyEnvironment(runtimeDir, { appDataDir });
      const cwd = path.join(runtimeDir, 'agy-home');
      fs.mkdirSync(cwd, { recursive: true });
      return proxy(policy, {
        command: detected.binary,
        args: agyAcpArgs({ sandbox: s.sandbox !== false, logFile: path.join(runtimeDir, 'agy-acp.log'), environment }),
        cwd,
        env: filteredEnv(),
      });
    },
  });

  providers.push(planned('anthropic-claude-code', 'Claude Code (planned)', ['claude'],
    'POLICY_BLOCKED: cần chủ sản phẩm chấp nhận Commercial ToS của Anthropic và có câu trả lời cho các câu hỏi chính sách (B-03); sau đó phải qua kiểm thử decoy bảo mật.', env, platform));

  providers.push({
    id: 'openai-codex',
    kind: 'acp',
    label: 'OpenAI Codex (ChatGPT)',
    billing: 'Tài khoản ChatGPT cá nhân (subscription quota). Đăng nhập chính thức qua Codex — không dùng OpenAI API Key, không paid fallback.',
    preferredAuthMethodId: CODEX_CHATGPT_AUTH,
    preferInteractiveAuth: true,
    taskInputs: 'embedded',
    authLabel: 'ChatGPT',
    capabilities: { ...unknownCapability(), streaming: true, cancellation: true, sessionResume: 'unknown', toolCalls: true, mcp: true, mcpTransports: ['http'], files: 'unknown', images: 'unknown' },
    terminalAuth(detected) {
      const codexHome = ensureDir(path.join(runtimeDir, 'codex-profile'));
      const envOut = { ...filteredEnv(env), CODEX_HOME: codexHome };
      delete envOut.CODEX_API_KEY;
      delete envOut.OPENAI_API_KEY;
      const command = codexLoginBinary(detected);
      if (!command) {
        const err = new Error('Không tìm thấy Codex CLI (codex.exe) để đăng nhập ChatGPT.');
        err.kind = 'not_installed';
        throw err;
      }
      return { command, args: ['login'], displayCommand: 'codex login', cwd: codexHome, env: envOut };
    },
    async detect() {
      const adapter = resolveCodexAcpEntry();
      if (!adapter) return { available: false, reason: 'codex_acp_missing' };
      const s = settings() || {};
      const codex = resolveCodexBinary(s.codexPath, { env, platform });
      const version = codex ? await readVersion(codex) : `codex-acp@${readPkgVersion('@agentclientprotocol/codex-acp') || 'bundled'}`;
      return { available: true, adapter, codex, version };
    },
    async availability() {
      const d = await this.detect();
      if (!d.available) return { status: STATUS.NOT_INSTALLED, reason: 'Thiếu @agentclientprotocol/codex-acp.' };
      const gate = applyRiskAcceptance(securityGate(CODEX_SECURITY, platform, release), ((settings() || {}).riskAcceptance || {})['openai-codex']);
      if (gate) return { ...gate, version: d.version, installed: true };
      return { status: STATUS.INSTALLED, version: d.version, installed: true };
    },
    connect(detected, policy) {
      const cwd = path.join(runtimeDir, 'codex-home');
      const logs = path.join(runtimeDir, 'codex-logs');
      fs.mkdirSync(cwd, { recursive: true });
      fs.mkdirSync(logs, { recursive: true });
      const envOut = {
        ...filteredEnv(),
        ELECTRON_RUN_AS_NODE: '1',
        INITIAL_AGENT_MODE: 'read-only',
        APP_SERVER_LOGS: logs,
        CODEX_HOME: ensureDir(path.join(runtimeDir, 'codex-profile')),
      };
      if (detected.codex) envOut.CODEX_PATH = detected.codex;
      delete envOut.CODEX_API_KEY;
      delete envOut.OPENAI_API_KEY;
      delete envOut.DEFAULT_AUTH_REQUEST;
      return proxy(policy, { command: process.execPath, args: [detected.adapter], cwd, env: envOut });
    },
  });

  providers.push({
    id: 'opencode',
    kind: 'acp',
    label: 'OpenCode (ACP)',
    billing: 'Ưu tiên model miễn phí OpenCode (không API key). Đăng nhập OpenCode chỉ khi cần model/provider khác — không tự fallback trả phí.',
    preferredAuthMethodId: OPENCODE_LOGIN_AUTH,
    authOptional: true,
    freeOnlyDefault: true,
    freeDataWarning: OPENCODE_FREE_DATA_WARNING,
    capabilities: { ...unknownCapability(), streaming: true, cancellation: true, sessionResume: 'unknown', toolCalls: true, mcp: true, mcpTransports: ['http'], files: 'unknown', images: 'unknown' },
    terminalAuth(detected) {
      return { command: detected.binary, args: ['auth', 'login'], displayCommand: 'opencode', env: openCodeEnvironment(env) };
    },
    async detect() {
      const binary = resolveOpencodeBinary((settings() || {}).opencodePath, { env, platform });
      if (!binary) return { available: false, reason: 'opencode_not_installed' };
      return { available: true, binary, version: await readVersion(binary) };
    },
    async availability() {
      const d = await this.detect();
      if (!d.available) return { status: STATUS.NOT_INSTALLED, reason: 'Chưa cài OpenCode CLI (opencode).' };
      const gate = applyRiskAcceptance(securityGate(OPENCODE_SECURITY, platform, release), ((settings() || {}).riskAcceptance || {})['opencode']);
      if (gate) return { ...gate, version: d.version, installed: true };
      return { status: STATUS.INSTALLED, version: d.version, installed: true };
    },
    connect(detected, policy) {
      const cwd = path.join(runtimeDir, 'opencode-home');
      fs.mkdirSync(cwd, { recursive: true });
      return proxy(policy, { command: detected.binary, args: opencodeAcpArgs(), cwd, env: openCodeEnvironment(env) });
    },
    /**
     * No-tools isolation for a session directory: writes an opencode.json that denies every known
     * tool and checks the effective config and rules of every OpenCode agent (see opencode-isolation.js). Never throws; callers must fail closed when not verified.
     */
    async verifyIsolation({ workspace, mode = 'no_tools' } = {}) {
      if (mode !== 'no_tools') return { verified: false, mode, provider: 'opencode', workspace, problems: [`unsupported isolation mode: ${mode}`] };
      const s = settings() || {};
      const binary = resolveOpencodeBinary(s.opencodePath, { env, platform });
      // Host-reviewed OpenCode plugins (file or folder names) that may load in porting sessions.
      const trustedPlugins = (((s.isolation || {}).opencode || {}).trustedPlugins) || [];
      return verifyOpenCodeIsolation({ binary, workspace, env: openCodeEnvironment(env), trustedPlugins: Array.isArray(trustedPlugins) ? trustedPlugins : [] });
    },
  });

  if (includeMock && mockAgentPath) {
    providers.push({
      id: 'mock-acp',
      kind: 'acp',
      label: 'Mock ACP (dev — không phải AI thật)',
      billing: 'Không có (giả lập).',
      capabilities: { ...unknownCapability(), streaming: true, cancellation: true, sessionResume: true, toolCalls: true, mcp: true, mcpTransports: ['http'], files: false, images: false },
      async detect() { return { available: true, binary: process.execPath, version: 'mock' }; },
      async availability() { return { status: STATUS.AVAILABLE, version: 'mock' }; },
      /** The fake agent has no tools of its own; it only emits tool events when a test asks for them. */
      async verifyIsolation({ workspace, mode = 'no_tools' } = {}) {
        return { verified: mode === 'no_tools', mode, provider: 'mock-acp', workspace, agents: 1, problems: mode === 'no_tools' ? [] : [`unsupported isolation mode: ${mode}`] };
      },
      connect(_detected, policy) {
        return proxy(policy, {
          command: process.execPath,
          args: [mockAgentPath],
          cwd: process.cwd(),
          env: { ...filteredEnv(), ELECTRON_RUN_AS_NODE: '1' },
        });
      },
    });
  }
  return providers;
}

function planned(id, label, binaries, reason, env, platform) {
  return {
    id, kind: 'planned', label,
    billing: 'Gói đăng ký của người dùng (khi được phép). Không dùng API trả phí.',
    capabilities: unknownCapability(),
    async availability() {
      const binary = onPath(binaries, env, platform);
      return { status: STATUS.POLICY_BLOCKED, reason, installed: !!binary };
    },
  };
}

function readPkgVersion(name) {
  try {
    const resolved = require.resolve(`${name}/package.json`, { paths: [path.join(__dirname, '..', '..')] });
    return JSON.parse(fs.readFileSync(resolved, 'utf8')).version;
  } catch {
    return null;
  }
}

module.exports = {
  buildBuiltinProviders, codexLoginBinary, CLIENT_INFO, AGY_SECURITY, CODEX_SECURITY, OPENCODE_SECURITY,
  CODEX_CHATGPT_AUTH, OPENCODE_LOGIN_AUTH, OPENCODE_FREE_DATA_WARNING, onPath, unknownCapability,
};
