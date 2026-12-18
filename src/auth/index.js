'use strict';

const states = require('./states');
const errors = require('./errors');
const urlPolicy = require('./url-policy');
const cliRunner = require('./cli-runner');
const { ProviderAuthManager, createProviderAuth } = require('./manager');
const { antigravityAuthAdapter, parseAgyUsage } = require('./adapters/antigravity');
const { opencodeAuthAdapter } = require('./adapters/opencode');
const { codexAuthAdapter } = require('./adapters/codex');
const { claudeCodeAuthAdapter } = require('./adapters/claude-code');
const { mockAuthAdapter } = require('./adapters/mock');
const { executionModes, EXECUTION_MODES } = require('./execution-modes');
const { resolveProviderPreference, createProviderPreferences } = require('./selection');

/** Auth adapters for the built-in providers (same ids as buildBuiltinProviders). */
function buildBuiltinAuthAdapters({ settings = () => ({}), env = process.env, runtimeDir = null, platform = process.platform } = {}) {
  return [
    antigravityAuthAdapter({ settings, env }),
    opencodeAuthAdapter({ settings, env }),
    codexAuthAdapter({ settings, env, runtimeDir }),
    claudeCodeAuthAdapter({ env, platform }),
  ];
}

module.exports = {
  ...states,
  ...errors,
  ...urlPolicy,
  runHidden: cliRunner.runHidden,
  ownedProcesses: cliRunner.ownedProcesses,
  looksLikePrompt: cliRunner.looksLikePrompt,
  ProviderAuthManager,
  createProviderAuth,
  buildBuiltinAuthAdapters,
  antigravityAuthAdapter,
  opencodeAuthAdapter,
  codexAuthAdapter,
  claudeCodeAuthAdapter,
  mockAuthAdapter,
  parseAgyUsage,
  executionModes,
  EXECUTION_MODES,
  resolveProviderPreference,
  createProviderPreferences,
};
