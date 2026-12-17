'use strict';

const { createAgent, NativeAgent, SESSION_STATES } = require('./core/agent');
const { buildBuiltinProviders, CLIENT_INFO } = require('./providers/builtin');
const status = require('./providers/status');
const sessionConfig = require('./providers/session-config');
const quota = require('./providers/quota');
const { AcpConnection, ProviderError, classify } = require('./acp/acp-client');
const { AcpProxyConnection } = require('./acp/acp-proxy');
const { OpenAiResponsesConnection } = require('./api/openai-responses-connection');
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
const skills = require('./skills');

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
  OpenAiResponsesConnection,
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
  // Skill Engine (0.2.0, optional)
  skills,
  createSkillManager: skills.createSkillManager,
  createCapabilityRegistry: skills.createCapabilityRegistry,
  createInMemorySkillStore: skills.createInMemorySkillStore,
  createFileSystemSkillStore: skills.createFileSystemSkillStore,
  createMockPortingAgent: skills.createMockPortingAgent,
  SkillError: skills.SkillError,
};
