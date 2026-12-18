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
const taxonomy = require('./taxonomy');
const tools = require('./tools');
const knowledge = require('./knowledge');
const requirements = require('./requirements');
const matcher = require('./matcher');
const readiness = require('./readiness');
const { computeToolDemand } = require('./demand');
const { resolveKnowledgeContext } = require('./knowledge-context');
const layerDiff = require('./layer-diff');
const { createSkillEcosystem, SkillEcosystem } = require('./ecosystem');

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
  SUPPORTED_SCHEMA_VERSIONS: schema.SUPPORTED_SCHEMA_VERSIONS,
  // Skill ecosystem (knowledge / requirements / execution layers, capability tags, tools, readiness).
  createSkillEcosystem,
  SkillEcosystem,
  createCapabilityTaxonomy: taxonomy.createCapabilityTaxonomy,
  createToolRegistry: tools.createToolRegistry,
  deriveKnowledgeLayer: knowledge.deriveKnowledgeLayer,
  deriveRequirementsLayer: requirements.deriveRequirementsLayer,
  deriveExecutionLayer: requirements.deriveExecutionLayer,
  resolveSkillRequirements: matcher.resolveSkillRequirements,
  computeReadiness: readiness.computeReadiness,
  securityDimension: readiness.securityDimension,
  computeToolDemand,
  resolveKnowledgeContext,
  diffSkillLayers: layerDiff.diffSkillLayers,
  contractSatisfies: taxonomy.contractSatisfies,
  KNOWLEDGE_SECTION_TYPES: knowledge.KNOWLEDGE_SECTION_TYPES,
  KNOWLEDGE_ORIGINS: knowledge.KNOWLEDGE_ORIGINS,
  KNOWLEDGE_STATUSES: knowledge.KNOWLEDGE_STATUSES,
  REQUIREMENT_LEVELS: requirements.REQUIREMENT_LEVELS,
  REQUIREMENT_STATES: matcher.REQUIREMENT_STATES,
  READINESS_LABELS: readiness.READINESS_LABELS,
  TOOL_KINDS: tools.TOOL_KINDS,
  TOOL_IMPLEMENTATION: tools.TOOL_IMPLEMENTATION,
  TOOL_COSTS: tools.TOOL_COSTS,
  TOOL_CONNECTIONS: tools.TOOL_CONNECTIONS,
};
