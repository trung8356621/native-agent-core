'use strict';

const { EventEmitter } = require('node:events');
const { createCapabilityTaxonomy, isTaxonomy } = require('./taxonomy');
const { createToolRegistry, isToolRegistry } = require('./tools');
const { deriveKnowledgeLayer } = require('./knowledge');
const { deriveRequirementsLayer, deriveExecutionLayer } = require('./requirements');
const { resolveSkillRequirements } = require('./matcher');
const { computeReadiness, securityDimension } = require('./readiness');
const { computeToolDemand } = require('./demand');
const { resolveKnowledgeContext } = require('./knowledge-context');
const { diffSkillLayers } = require('./layer-diff');
const { hashJson, nowIso } = require('./util');

/**
 * Skill ecosystem: joins skills (knowledge + requirements), the host capability taxonomy and
 * the tool registry, and keeps readiness current.
 *
 * - Layers are derived from stored versions on demand and cached by content hash; stored versions
 *   are never rewritten (schema 1.0 versions are migrated in memory).
 * - Readiness is recomputed when the taxonomy, tools, tool state or skills change, and on start().
 *   A `readiness.changed` event says why; nothing runs a tool and nothing calls a model.
 * - Imported content can only add knowledge and requirements. Taxonomy definitions and tools are
 *   registered by host code; proposed tags stay unverified until the host approves them.
 */
class SkillEcosystem extends EventEmitter {
  constructor(options = {}) {
    super();
    this.on('error', () => {});
    this.taxonomy = isTaxonomy(options.taxonomy) ? options.taxonomy : createCapabilityTaxonomy(options.taxonomy || []);
    this.tools = isToolRegistry(options.tools) ? options.tools : createToolRegistry(options.tools || []);
    this.manager = options.manager || null;
    this.preferences = options.preferences || null;
    this.now = options.now;
    this.layerCache = new Map();
    this.revision = 0;
    this.lastReason = 'created';
    this.unsubscribe = [
      this.taxonomy.on('change', (e) => this.invalidate(e.reason, { capability: e.capability })),
      this.tools.on('change', (e) => this.invalidate(e.reason, { tool: e.tool, scope: e.scope })),
    ];
    if (this.manager && typeof this.manager.on === 'function') {
      const onSkill = (e) => this.invalidate(e.type === 'skill.activated' ? 'skill_updated' : e.type.replace('.', '_'), { skill: e.skillId });
      for (const t of ['skill.activated', 'skill.deactivated', 'skill.rolled_back', 'port.completed']) this.manager.on(t, onSkill);
    }
  }

  /** Mark readiness as stale and notify listeners. Cheap: results are computed on request. */
  invalidate(reason, detail = {}) {
    this.revision += 1;
    this.lastReason = reason;
    if (reason === 'capability_registered' || reason === 'capability_contract_changed' || reason === 'capability_removed') this.layerCache.clear();
    const event = { type: 'readiness.changed', reason, revision: this.revision, at: nowIso(this.now), ...detail };
    this.emit('readiness.changed', event);
    this.emit('event', event);
    return event;
  }

  /** Recompute on application start (the host calls this once its tools and states are set). */
  start() { return this.invalidate('application_started'); }

  dispose() { for (const u of this.unsubscribe) u(); this.removeAllListeners(); }

  /**
   * Knowledge, requirements and execution layers of a stored version (or any Native Skill doc).
   * `extras`: { report, catalogSkill, sourceFiles }.
   */
  layersFor(doc, extras = {}) {
    const key = `${hashJson({ id: doc.id, v: doc.native_version, h: doc.provenance && doc.provenance.ported_at, s: doc.source && doc.source.content_hash, r: !!extras.report })}|${this.taxonomy.fingerprint()}`;
    if (this.layerCache.has(key)) return this.layerCache.get(key);
    const knowledge = deriveKnowledgeLayer(doc, { taxonomy: this.taxonomy, report: extras.report || null, sourceFiles: extras.sourceFiles || null });
    const requirements = deriveRequirementsLayer(doc, { taxonomy: this.taxonomy, catalogSkill: extras.catalogSkill || null, knowledge });
    const execution = deriveExecutionLayer(doc, requirements);
    for (const r of requirements.items) {
      if (r.proposed_capability) this.taxonomy.propose({ id: r.proposed_capability }, { origin: r.origin, evidence: r.original.map((o) => o.name) });
    }
    const layers = { skill_id: doc.id, version: doc.native_version, schema_version: doc.schema_version, knowledge, requirements, execution };
    if (this.layerCache.size > 500) this.layerCache.clear();
    this.layerCache.set(key, layers);
    return layers;
  }

  /** Readiness of one skill version in a context ({ userId, siteId, permissions, now }). */
  readinessFor(doc, { context = {}, lifecycle = 'approved', validation = null, extras = {} } = {}) {
    const layers = this.layersFor(doc, extras);
    const resolution = resolveSkillRequirements(layers.requirements, { taxonomy: this.taxonomy, tools: this.tools, context: { now: this.now, ...context }, preferences: this.preferences });
    const security = securityDimension({ lifecycle, validation, violations: (doc.compatibility && doc.compatibility.violations) || [] });
    const readiness = computeReadiness({ skillId: doc.id, version: doc.native_version, knowledge: layers.knowledge, requirements: layers.requirements, resolution, security });
    readiness.revision = this.revision;
    readiness.execution_steps = layers.execution.steps.map((s) => ({ ...s, ready: s.requirement_ids.length > 0 && s.requirement_ids.every((id) => { const r = readiness.requirements.find((x) => x.requirement_id === id); return r && (r.state === 'available' || r.effective === 'alternative'); }) }));
    return readiness;
  }

  /** Installed skills from the manager: active versions (approved) and pending candidates. */
  async installed({ includeCandidates = true } = {}) {
    if (!this.manager) return [];
    const out = [];
    for (const s of await this.manager.list()) {
      if (s.active_version) {
        const doc = await this.manager.get(s.skill_id);
        out.push({ doc, lifecycle: 'approved', state: s, report: await this.manager.getReport(s.skill_id, s.active_version).catch(() => null) });
      } else if (includeCandidates && s.candidates && s.candidates.length) {
        const v = s.candidates[s.candidates.length - 1];
        const doc = await this.manager.get(s.skill_id, { version: v });
        out.push({ doc, lifecycle: 'awaiting_review', state: s, report: await this.manager.getReport(s.skill_id, v).catch(() => null) });
      } else if (s.previous_versions && s.previous_versions.length) {
        // Deactivated by the user: still installed (knowledge stays visible), but not usable until reactivated.
        const v = s.previous_versions[s.previous_versions.length - 1];
        const doc = await this.manager.get(s.skill_id, { version: v });
        out.push({ doc, lifecycle: 'inactive', state: s, report: await this.manager.getReport(s.skill_id, v).catch(() => null) });
      }
    }
    return out;
  }

  /** Readiness for every installed skill (deterministic order by skill id). */
  async readinessAll(context = {}, options = {}) {
    const items = await this.installed(options);
    return items
      .sort((a, b) => (a.doc.id < b.doc.id ? -1 : 1))
      .map((i) => this.readinessFor(i.doc, { context, lifecycle: i.lifecycle, validation: i.report ? i.report.validation : null, extras: { report: i.report } }));
  }

  /** Missing capabilities ranked by how many installed skills they would help. */
  async demand(context = {}, options = {}) {
    const readiness = await this.readinessAll(context, options);
    return computeToolDemand(readiness, { tools: this.tools, taxonomy: this.taxonomy });
  }

  /** Selective knowledge for a task, with available and missing capabilities in this context. */
  async knowledgeContext(query = {}, context = {}) {
    const items = await this.installed({ includeCandidates: !!query.includeCandidates });
    const entries = items
      .filter((i) => i.lifecycle === 'approved' || (query.includeCandidates && i.lifecycle === 'awaiting_review'))
      .map((i) => {
        const layers = this.layersFor(i.doc, { report: i.report });
        return {
          skill: { id: i.doc.id, name: i.doc.name, version: i.doc.native_version, source: { repository: i.doc.source.repository, commit: i.doc.source.commit_sha, path: i.doc.source.path, license: i.doc.source.license } },
          knowledge: layers.knowledge,
          readiness: this.readinessFor(i.doc, { context, lifecycle: i.lifecycle, extras: { report: i.report } }),
        };
      });
    return resolveKnowledgeContext(entries, query, { now: this.now });
  }

  /** Compare two versions layer by layer, including readiness in a context. */
  compareVersions(before, after, { context = {} } = {}) {
    const la = this.layersFor(before);
    const lb = this.layersFor(after);
    return diffSkillLayers(
      { ...la, readiness: this.readinessFor(before, { context }) },
      { ...lb, readiness: this.readinessFor(after, { context, lifecycle: 'awaiting_review' }) },
    );
  }
}

function createSkillEcosystem(options = {}) {
  return new SkillEcosystem(options);
}

module.exports = { createSkillEcosystem, SkillEcosystem };
