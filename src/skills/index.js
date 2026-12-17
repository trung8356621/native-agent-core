'use strict';

/**
 * Skill Engine (optional module). Import community AI skills, adapt them to the host's
 * capabilities with the existing Native Agent runtime, and manage versions.
 * Nothing here is loaded by createAgent(); consumers that do not use skills are unaffected.
 */
const errors = require('./errors');
const schema = require('./schema');
const sources = require('./sources');
const { discover } = require('./discovery');
const { parseFrontmatter } = require('./frontmatter');
const capabilities = require('./capabilities');
const porter = require('./porter');
const { validateNativeSkill, scanInjection } = require('./validator');
const store = require('./store');
const updates = require('./updates');
const context = require('./context');
const { createMockPortingAgent } = require('./mock-agent');
const { createSkillManager, SkillManager } = require('./manager');
const { detectLicense } = require('./license');
const { redactSecrets } = require('./util');

module.exports = {
  createSkillManager,
  SkillManager,
  createCapabilityRegistry: capabilities.createCapabilityRegistry,
  resolveCapabilities: capabilities.resolveCapabilities,
  createInMemorySkillStore: store.createInMemorySkillStore,
  createFileSystemSkillStore: store.createFileSystemSkillStore,
  scopeSkillStore: store.scopeStore,
  createMockPortingAgent,
  createAgentPortingAdapter: porter.createAgentPortingAdapter,
  buildPortingPrompt: porter.buildPortingPrompt,
  importGithubSource: sources.importGithub,
  importLocalSource: sources.importLocal,
  parseGithubSource: sources.parseGithubSource,
  describeSnapshot: sources.describeSnapshot,
  discoverSkills: discover,
  parseFrontmatter,
  detectLicense,
  validateNativeSkill,
  scanInjection,
  redactSecrets,
  diffNativeSkills: updates.diffNativeSkills,
  buildSkillContext: context.buildSkillContext,
  SkillError: errors.SkillError,
  SKILL_ERROR_CODES: Object.keys(errors.SKILL_ERROR_CODES),
  NATIVE_SKILL_SCHEMA_VERSION: schema.NATIVE_SKILL_SCHEMA_VERSION,
  NATIVE_SKILL_JSON_SCHEMA: schema.NATIVE_SKILL_JSON_SCHEMA,
  PORTING_TEMPLATE_VERSION: schema.PORTING_TEMPLATE_VERSION,
  SKILL_ENGINE_VERSION: schema.ENGINE_VERSION,
  DEFAULT_IMPORT_LIMITS: sources.DEFAULT_LIMITS,
};
