'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { AcpProxyConnection } = require('../acp/acp-proxy');
const opencodeSecurity = require('./opencode-security');
const { DeepSeekHarnessConnection, detectHarness } = require('./deepseek-harness');
const { antigravityProviderSecurity } = require('./antigravity-security');
const { createMockJob, MOCK_SECURITY_LIMITATIONS } = require('./mock-security');
const { genericMapper } = require('../security/operations');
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

const { NativeAgentError } = require('../auth/errors');
const { CODEX_PERSONAL_SKILLS, personalSkillRules, withSkillRules } = require('./codex-skills');

/** Modes of codex-acp a host may request. `agent` (reviews its own requests) and `agent-full-access` (no sandbox) are left out. */
const CODEX_PERMISSION_MODES = Object.freeze({
  configId: 'mode',
  modes: Object.freeze({ 'read-only': 'read-only', 'workspace-write': 'workspace-write' }),
  defaultMode: 'read-only',
  limitations: Object.freeze([
    'The mode is enforced by Codex, not by this library. It is not an isolation guarantee for the operating system.',
    'workspace-write runs commands and edits files inside the workspace without a permission request.',
    'An approved command runs with the rights Codex gives it; this library does not check what the command does.',
  ]),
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

const DEEPSEEK_HARNESS_SECURITY = Object.freeze({
  verifiedPlatforms: [],
  findings: {
    default: 'SECURITY_BLOCKED: DeepSeek Harness là bản xem trước, chưa có sandbox hệ điều hành. Mọi công cụ bị tắt và bị cổng nội bộ chặn; chỉ bật cho thử nghiệm DEV cá nhân.',
  },
  findingIds: {
    default: 'deepseek-harness-dev-preview-no-os-sandbox',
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
  runtimeDir,
  clientInfo = CLIENT_INFO,
  permissionPlugin = null,
  appDataDir = 'native-agent',
  includeMock = false,
  mockAgentPath = null,
  platform = process.platform,
  release,
  env = process.env,
  deepseekHarness = null,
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
      if (gate) return { ...gate, version: d.version, installed: true };
      return { status: STATUS.INSTALLED, version: d.version, installed: true };
    },
    /**
     * Standard profile: the app's dedicated agy folder (0.1.x behavior, gated on Windows 10).
     * Secured profiles pass a private job (see antigravity-security.js) and get a dedicated process.
     */
    connect(detected, policy, { job = null } = {}) {
      if (job) return proxy(policy, job.runtime, { permissionPlugin: null });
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
    /** Provider security (Layer A) for the skill-porting and restricted profiles. */
    security: antigravityProviderSecurity({
      resolveBinary: () => resolveAgyBinary((settings() || {}).agyPath),
      sourceEnv: env,
    }),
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
    permissionModes: CODEX_PERMISSION_MODES,
    personalSkills: CODEX_PERSONAL_SKILLS,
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
    /** Runtime options that hide the user's own skills. Throws when that cannot be confirmed. */
    async disablePersonalSkills(detected) {
      const command = codexLoginBinary(detected);
      if (!command) throw new NativeAgentError('not_installed', 'Codex CLI was not found.');
      const cwd = ensureDir(path.join(runtimeDir, 'codex-home'));
      const skillRules = await personalSkillRules({ command, cwd, env: { ...filteredEnv(), CODEX_HOME: ensureDir(path.join(runtimeDir, 'codex-profile')) } });
      return { skillRules };
    },
    connect(detected, policy, { skillRules = [] } = {}) {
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
      if (skillRules.length) envOut.CODEX_CONFIG = withSkillRules(envOut.CODEX_CONFIG, skillRules);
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
    /**
     * Standard profile: shared `opencode acp` process with the user's OpenCode setup (0.1.x behavior).
     * Secured profiles pass a private job (see opencode-security.js) and get a dedicated process.
     */
    connect(detected, policy, { job = null } = {}) {
      if (job) return proxy(policy, job.runtime, { permissionPlugin: null });
      const cwd = path.join(runtimeDir, 'opencode-home');
      fs.mkdirSync(cwd, { recursive: true });
      return proxy(policy, { command: detected.binary, args: opencodeAcpArgs(), cwd, env: openCodeEnvironment(env) });
    },
    /** Provider security (Layer A) for the skill-porting and restricted profiles. */
    security: opencodeSecurity.opencodeProviderSecurity({
      resolveBinary: () => resolveOpencodeBinary((settings() || {}).opencodePath, { env, platform }),
      sourceEnv: env,
    }),
  });

  // Experimental and paid per token: listed only when the host supplies its spending gate (`authorize`).
  if (deepseekHarness && typeof deepseekHarness.authorize === 'function') {
    providers.push({
      id: 'deepseek-harness',
      kind: 'acp',
      label: 'DeepSeek Harness (ACP, thử nghiệm)',
      billing: 'Trừ vào số dư DeepSeek API của bạn, trong ngân sách của ứng dụng. Chỉ chạy tác vụ tách riêng, không có công cụ.',
      experimental: true,
      isolatedTasksOnly: true,
      taskInputs: 'embedded',
      capabilities: { ...unknownCapability(), streaming: true, cancellation: true, sessionResume: true, toolCalls: false, mcp: false, files: false, images: false },
      detect() { return detectHarness({ configuredDir: (settings() || {}).deepseekHarnessDir || '', platform }); },
      async availability() {
        const d = await this.detect();
        if (!d.available) return { status: STATUS.NOT_INSTALLED, reason: 'Chưa cài DeepSeek Harness.' };
        const gate = applyRiskAcceptance(securityGate(DEEPSEEK_HARNESS_SECURITY, platform, release), ((settings() || {}).riskAcceptance || {})['deepseek-harness']);
        if (gate) return { ...gate, version: d.version, installed: true };
        return { status: STATUS.INSTALLED, version: d.version, installed: true };
      },
      connect(detected, policy) {
        return new DeepSeekHarnessConnection({
          clientInfo, policy, trace: traceTo(runtimeDir), detected, runtimeDir, env,
          authorize: deepseekHarness.authorize, reuseTurns: deepseekHarness.reuseTurns || 1,
        });
      },
    });
  }

  if (includeMock && mockAgentPath) {
    providers.push({
      id: 'mock-acp',
      kind: 'acp',
      label: 'Mock ACP (dev — không phải AI thật)',
      billing: 'Không có (giả lập).',
      capabilities: { ...unknownCapability(), streaming: true, cancellation: true, sessionResume: true, toolCalls: true, mcp: true, mcpTransports: ['http'], files: false, images: false },
      async detect() { return { available: true, binary: process.execPath, version: 'mock' }; },
      async availability() { return { status: STATUS.AVAILABLE, version: 'mock' }; },
      /** Test double of provider security: private job dirs, generic ACP-kind mapping, always verified. */
      security: {
        providerId: 'mock-acp',
        enforcement: 'cooperative-provider-permission',
        profiles: ['skill-porting', 'restricted'],
        testedVersions: ['mock'],
        mapper: genericMapper,
        isKnownTool: (name) => !/^(execute|automation|unexpected)/.test(String(name)),
        restriction: () => null,
        providerRejected: (e) => Boolean(e && e.status === 'failed' && /Matches user-configured deny rule/.test(e.failure || '')),
        limitations: MOCK_SECURITY_LIMITATIONS,
        async prepareJob({ profile, workspace = null, baseDir = null, appId = 'app' } = {}) {
          return createMockJob({ profile, workspace, baseDir, appId, mockAgentPath, env: { ...filteredEnv(), ELECTRON_RUN_AS_NODE: '1' } });
        },
        sweep() { return []; },
      },
      connect(_detected, policy, { job = null } = {}) {
        if (job) return proxy(policy, job.runtime, { permissionPlugin: null });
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
  buildBuiltinProviders, codexLoginBinary, CLIENT_INFO, AGY_SECURITY, CODEX_SECURITY, CODEX_PERMISSION_MODES, OPENCODE_SECURITY,
  CODEX_CHATGPT_AUTH, OPENCODE_LOGIN_AUTH, OPENCODE_FREE_DATA_WARNING, onPath, unknownCapability,
};
