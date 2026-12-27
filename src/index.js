'use strict';

const { createAgent, NativeAgent, SESSION_STATES, RESUME_POLICIES } = require('./core/agent');
const { buildBuiltinProviders, CLIENT_INFO } = require('./providers/builtin');
const status = require('./providers/status');
const sessionConfig = require('./providers/session-config');
const quota = require('./providers/quota');
const { AcpConnection, ProviderError, classify } = require('./acp/acp-client');
const { AcpProxyConnection } = require('./acp/acp-proxy');
const permission = require('./permission/policy');
const { McpRegistry } = require('./mcp/registry');
const storage = require('./storage/memory');
const processManager = require('./runtime/process-manager');
const { filteredEnv, BLOCKED_ENV } = require('./runtime/env');
const { prepareAgyEnvironment } = require('./runtime/agy-environment');
const { runInteractiveAuth } = require('./runtime/interactive-auth');
const { collectEmbeddedInputs, EMBEDDED_NOTE } = require('./acp/embedded-inputs');
const { createSafeStorageCredentialStore } = require('./electron/safe-storage');
const { EVENT_TYPES } = require('./session/events');
const sessionStore = require('./session/store');
const { PERMISSION_MODES } = require('./session/permission-modes');
const skills = require('./skills');
const security = require('./security');
const { SecuredConnection, createSecuredConnection } = require('./providers/secured-connection');
const { opencodeProviderSecurity } = require('./providers/opencode-security');
const { antigravityProviderSecurity } = require('./providers/antigravity-security');
const auth = require('./auth');
const structured = require('./output/structured');
const compat = require('./compat');
const runControl = require('./core/run-control');

module.exports = {
  createAgent,
  NativeAgent,
  SESSION_STATES,
  EVENT_TYPES,
  buildBuiltinProviders,
  CLIENT_INFO,
  ...status,
  sessionConfig,
  quota,
  AcpConnection,
  AcpProxyConnection,
  ProviderError,
  classify,
  permission,
  McpRegistry,
  createMemoryStorage: storage.createMemoryStorage,
  createConsoleLogger: storage.createConsoleLogger,
  redact: storage.defaultRedact,
  processManager,
  filteredEnv,
  BLOCKED_ENV,
  prepareAgyEnvironment,
  runInteractiveAuth,
  collectEmbeddedInputs,
  EMBEDDED_NOTE,
  createSafeStorageCredentialStore,
  // Permission engine and execution profiles (0.2.0)
  security,
  createPermissionEngine: security.createPermissionEngine,
  createMemoryRuleStore: security.createMemoryRuleStore,
  createJsonFileRuleStore: security.createJsonFileRuleStore,
  describeSecurityProfile: security.describeSecurityProfile,
  PROFILES: security.PROFILES,
  OPERATIONS: security.OPERATIONS,
  ToolMonitor: security.ToolMonitor,
  SecuredConnection,
  createSecuredConnection,
  opencodeProviderSecurity,
  antigravityProviderSecurity,
  // Skill Engine (0.2.0, optional)
  skills,
  createSkillManager: skills.createSkillManager,
  createCapabilityRegistry: skills.createCapabilityRegistry,
  createInMemorySkillStore: skills.createInMemorySkillStore,
  createFileSystemSkillStore: skills.createFileSystemSkillStore,
  createMockPortingAgent: skills.createMockPortingAgent,
  createSkillEcosystem: skills.createSkillEcosystem,
  createCapabilityTaxonomy: skills.createCapabilityTaxonomy,
  createToolRegistry: skills.createToolRegistry,
  SkillError: skills.SkillError,
  // Provider authentication, state model and errors (0.2.0)
  auth,
  createProviderAuth: auth.createProviderAuth,
  ProviderAuthManager: auth.ProviderAuthManager,
  buildBuiltinAuthAdapters: auth.buildBuiltinAuthAdapters,
  mockAuthAdapter: auth.mockAuthAdapter,
  validateAuthUrl: auth.validateAuthUrl,
  redactAuthText: auth.redactAuthText,
  INSTALLATION: auth.INSTALLATION,
  AUTHENTICATION: auth.AUTHENTICATION,
  AVAILABILITY: auth.AVAILABILITY,
  SECURITY: auth.SECURITY,
  AUTH_EVENTS: auth.AUTH_EVENTS,
  AUTH_SCOPE: auth.AUTH_SCOPE,
  LOGOUT_SCOPE: auth.LOGOUT_SCOPE,
  SUPPORT: auth.SUPPORT,
  ERROR_CODES: auth.ERROR_CODES,
  // Run correlation, budgets and outcomes (0.2.0, additive)
  RUN_OUTCOMES: runControl.RUN_OUTCOMES,
  BUDGET_KEYS: runControl.BUDGET_KEYS,
  BUDGET_LIMITATIONS: runControl.BUDGET_LIMITATIONS,
  classifyOutcome: runControl.classifyOutcome,
  NativeAgentError: auth.NativeAgentError,
  errorInfo: auth.errorInfo,
  resolveProviderPreference: auth.resolveProviderPreference,
  createProviderPreferences: auth.createProviderPreferences,
  parseStructuredOutput: structured.parseStructuredOutput,
  validateSchema: structured.validateSchema,
  // Backward-compatibility contract (0.2.0)
  CONTRACT_VERSION: compat.CONTRACT_VERSION,
  compatibility: compat,
  // Durable, strictly resumable sessions (0.3.0, additive)
  RESUME_POLICIES,
  PERMISSION_MODES,
  createMemorySessionStore: sessionStore.createMemorySessionStore,
  createJsonFileSessionStore: sessionStore.createJsonFileSessionStore,
};
