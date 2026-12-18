'use strict';

const { EventEmitter } = require('node:events');
const path = require('node:path');
const { skillError, isSkillError, errorSummary } = require('./errors');
const { importGithub, importLocal, describeSnapshot, createGithubClient, parseGithubSource, DEFAULT_LIMITS, fileCategory } = require('./sources');
const { discover } = require('./discovery');
const { asRegistry } = require('./capabilities');
const { toPortingAgent, portOne } = require('./porter');
const { validateNativeSkill } = require('./validator');
const { createInMemorySkillStore, scopeStore } = require('./store');
const { diffManifests, textDiff, diffNativeSkills, customizationConflicts } = require('./updates');
const { buildSkillContext, rankSkillsForTask } = require('./context');
const { randomId, nowIso, slugify, redactSecrets, linkedSignal } = require('./util');

const PREVIEW_SCHEMA = 'native-agent-core/skill-preview@1';
const JOB_SCHEMA = 'native-agent-core/skill-job@1';

/**
 * Create a Skill Manager. Everything is optional except what an operation needs:
 *   agent        Native Agent runtime or { complete() } porting agent. Without it import,
 *                discovery, activation of existing versions and context building still work.
 *   capabilities Capability registry or array of capability declarations.
 *   storage      Skill store (get/put/delete/list). Defaults to in-memory.
 *   appId, namespace  Isolation scope inside the store.
 */
function createSkillManager(options = {}) {
  return new SkillManager(options);
}

class SkillManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.appId = options.appId || (options.agent && options.agent.appId) || 'app';
    this.namespace = options.namespace || 'default';
    this.store = scopeStore(options.storage || createInMemorySkillStore(), { appId: this.appId, namespace: this.namespace });
    this.capabilities = asRegistry(options.capabilities || []);
    /** Optional host capability taxonomy (functional vocabulary) sent to the porting agent. */
    this.taxonomy = options.taxonomy || null;
    this.agentOptions = options.agentOptions || {};
    this.rawAgent = options.agent || null;
    this.agent = null;
    this.agentError = null;
    try { this.agent = toPortingAgent(this.rawAgent, this.agentOptions); } catch (err) { this.agentError = err; }
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.auth = options.auth || null;
    this.limits = { ...DEFAULT_LIMITS, ...(options.limits || {}) };
    this.hostGuidance = options.hostGuidance || '';
    this.policy = { allowedPermissions: ['read'], allowMutating: false, ...(options.policy || {}) };
    this.now = options.now;
    this.maxAttempts = options.maxAttempts || 2;
    this.sourceBudget = options.sourceBudget;
    this.tokenizer = options.tokenizer;
    this.controllers = new Map();
    this.locks = new Map();
    this.on('error', () => { /* events never crash the host when nobody listens */ });
  }

  // -------------------------------------------------------------------------
  // helpers
  // -------------------------------------------------------------------------

  emitEvent(type, payload) {
    const event = { type, appId: this.appId, namespace: this.namespace, timestamp: nowIso(this.now), ...payload };
    this.emit(type, event);
    this.emit('event', event);
    return event;
  }

  async withLock(key, fn) {
    const prev = this.locks.get(key) || Promise.resolve();
    let release;
    const next = new Promise((r) => { release = r; });
    this.locks.set(key, prev.then(() => next));
    await prev;
    try { return await fn(); } finally {
      release();
      if (this.locks.get(key) === next) this.locks.delete(key);
    }
  }

  requireAgent() {
    if (this.agentError) throw this.agentError;
    if (!this.agent) throw skillError('PROVIDER_REQUIRED', 'No porting agent is configured. Import and discovery work without one.');
    return this.agent;
  }

  async getSnapshot(snapshotOrId) {
    if (snapshotOrId && typeof snapshotOrId === 'object' && snapshotOrId.contents) return snapshotOrId;
    const id = typeof snapshotOrId === 'string' ? snapshotOrId : snapshotOrId && (snapshotOrId.id || snapshotOrId.snapshotId);
    if (!id || !/^snap_[a-f0-9]{24}$/.test(id)) throw skillError('SOURCE_INVALID', 'Unknown source snapshot.');
    const snap = await this.store.get(`snapshots/${id}`);
    if (!snap) throw skillError('SOURCE_NOT_FOUND', `Snapshot ${id} is not stored.`);
    return snap;
  }

  async saveSnapshot(snapshot) {
    // The id is derived from the source, commit, scope and manifest hash: an existing record with
    // the same id holds the same files, so re-importing is idempotent and keeps the first record.
    const existing = await this.store.get(`snapshots/${snapshot.id}`);
    if (existing) return describeSnapshot(existing);
    await this.store.put(`snapshots/${snapshot.id}`, snapshot, { ifAbsent: true });
    return describeSnapshot(snapshot);
  }

  async readState(skillId) {
    return this.store.get(`skills/${skillId}/state`);
  }

  async writeState(state) {
    state.updated_at = nowIso(this.now);
    await this.store.put(`skills/${state.skill_id}/state`, state);
  }

  // -------------------------------------------------------------------------
  // import & discovery
  // -------------------------------------------------------------------------

  /** Import a GitHub repository (or subdirectory) as an immutable snapshot. Returns a JSON summary. */
  async importGithub(input = {}) {
    const opts = typeof input === 'string' ? { repository: input } : input;
    const snapshot = await importGithub({
      ...opts,
      fetchImpl: opts.fetchImpl || this.fetchImpl,
      auth: opts.auth || this.auth,
      limits: { ...this.limits, ...(opts.limits || {}) },
      now: this.now,
      onProgress: (p) => this.emitEvent('progress', { operation: 'import', ...p }),
    });
    const summary = await this.saveSnapshot(snapshot);
    this.emitEvent('import.completed', { snapshotId: snapshot.id, repository: snapshot.repository, commitSha: snapshot.commitSha });
    return summary;
  }

  /** Import a local skill folder or SKILL.md file. */
  async importLocal(input = {}) {
    const opts = typeof input === 'string' ? { path: input } : input;
    const snapshot = await importLocal({ ...opts, limits: { ...this.limits, ...(opts.limits || {}) }, now: this.now });
    const summary = await this.saveSnapshot(snapshot);
    this.emitEvent('import.completed', { snapshotId: snapshot.id, repository: null, commitSha: null });
    return summary;
  }

  /** Discover skills in a stored snapshot. Static analysis only; no agent call. */
  async discover(source) {
    const snapshot = await this.getSnapshot(source);
    const catalog = discover(snapshot);
    await this.store.put(`catalogs/${snapshot.id}`, catalog);
    return catalog;
  }

  async getCatalog(source) {
    const snapshot = await this.getSnapshot(source);
    return (await this.store.get(`catalogs/${snapshot.id}`)) || this.discover(snapshot);
  }

  // -------------------------------------------------------------------------
  // porting jobs
  // -------------------------------------------------------------------------

  /**
   * Port selected skills into candidate versions and return a preview. Nothing is activated.
   * Each skill is ported independently and checkpointed; one failure does not stop the batch.
   */
  async port(input = {}) {
    const snapshot = await this.getSnapshot(input.source || input.snapshotId);
    const catalog = await this.getCatalog(snapshot);
    const wanted = input.skillIds && input.skillIds.length ? input.skillIds : catalog.skills.map((s) => s.id);
    const unknown = wanted.filter((id) => !catalog.skills.some((s) => s.id === id));
    if (unknown.length) throw skillError('SKILL_NOT_FOUND', `Unknown skill id(s): ${unknown.join(', ')}`, { unknown });
    const job = {
      schema: JOB_SCHEMA,
      id: input.jobId && /^job_[a-f0-9]{20}$/.test(input.jobId) ? input.jobId : randomId('job'),
      type: 'port',
      status: 'running',
      snapshot_id: snapshot.id,
      created_at: nowIso(this.now),
      updated_at: nowIso(this.now),
      options: { maxAttempts: input.maxAttempts || this.maxAttempts, hostGuidance: input.hostGuidance != null ? String(input.hostGuidance) : null },
      items: wanted.map((skillId) => ({ skill_id: skillId, status: 'pending', attempts: 0, candidate_version: null, error: null })),
      preview_id: null,
    };
    await this.store.put(`jobs/${job.id}`, job);
    this.emitEvent('progress', { operation: 'port', jobId: job.id, stage: 'queued', total: job.items.length });
    return this.runJob(job, snapshot, catalog, input.signal);
  }

  /** Resume an interrupted, cancelled or partly failed job. Completed items are not ported again. */
  async resumePort(jobId, input = {}) {
    const job = await this.store.get(`jobs/${jobId}`);
    if (!job) throw skillError('JOB_NOT_FOUND', `Job ${jobId} was not found.`);
    for (const item of job.items) {
      if (item.status === 'running' || item.status === 'cancelled' || item.status === 'provider_required' || (item.status === 'failed' && input.retryFailed !== false)) item.status = 'pending';
    }
    job.status = 'running';
    await this.store.put(`jobs/${job.id}`, job);
    const snapshot = await this.getSnapshot(job.snapshot_id);
    const catalog = job.type === 'update' ? null : await this.getCatalog(snapshot);
    return this.runJob(job, snapshot, catalog, input.signal);
  }

  /** Cancel a running job. Already ported candidates are kept. */
  cancel(jobId) {
    const c = this.controllers.get(jobId);
    if (!c) return false;
    c.abort();
    return true;
  }

  async getJob(jobId) {
    return this.store.get(`jobs/${jobId}`);
  }

  async runJob(job, snapshot, catalog, externalSignal) {
    const controller = new AbortController();
    const linked = linkedSignal(externalSignal || null, 0);
    linked.signal.addEventListener('abort', () => controller.abort(), { once: true });
    this.controllers.set(job.id, controller);
    const agent = this.agent;
    const save = () => { job.updated_at = nowIso(this.now); return this.store.put(`jobs/${job.id}`, job); };
    // After a provider fails isolation, no further skill is sent to it in this job.
    let halted = null;
    try {
      for (const item of job.items) {
        if (item.status !== 'pending') continue;
        if (controller.signal.aborted) { item.status = 'cancelled'; continue; }
        if (halted) {
          item.status = 'failed';
          item.error = { ...halted, message: `Not attempted: ${halted.message}` };
          continue;
        }
        if (!agent) {
          // A configured agent that was refused (for example not isolated) is a failure, not a missing provider.
          item.status = this.agentError ? 'failed' : 'provider_required';
          item.error = errorSummary(this.agentError || skillError('PROVIDER_REQUIRED', 'No porting agent is configured.'));
          continue;
        }
        const skill = job.type === 'update' ? job.update.skill : catalog.skills.find((s) => s.id === item.skill_id);
        item.status = 'running';
        item.attempts += 1;
        await save();
        this.emitEvent('progress', { operation: job.type, jobId: job.id, skillId: item.skill_id, stage: 'porting' });
        try {
          const result = await this.withLock(item.skill_id, async () => {
            const state = (await this.readState(item.skill_id)) || newState(item.skill_id, this.now);
            const version = state.next_version;
            const previous = job.type === 'update' && state.active_version ? await this.store.get(`skills/${item.skill_id}/versions/${state.active_version}`) : null;
            const ported = await portOne({
              agent,
              skill,
              snapshot,
              registry: this.capabilities,
              taxonomy: this.taxonomy,
              policy: this.policy,
              hostGuidance: job.options.hostGuidance != null ? job.options.hostGuidance : this.hostGuidance,
              version,
              parentVersion: previous ? previous.native_version : null,
              previous,
              diff: job.type === 'update' ? job.update.diff : null,
              mode: job.type === 'update' ? 'update' : 'port',
              jobId: job.id,
              signal: controller.signal,
              maxAttempts: job.options.maxAttempts,
              sourceBudget: this.sourceBudget,
              now: this.now,
              onAttempt: (a) => this.emitEvent('progress', { operation: job.type, jobId: job.id, skillId: item.skill_id, stage: 'attempt', attempt: a.attempt, omittedSources: a.omitted.length, promptChars: a.promptChars || null }),
              onAttemptResult: (r) => {
                item.attempt_log = [...(Array.isArray(item.attempt_log) ? item.attempt_log : []), { ...r, at: nowIso(this.now) }].slice(-10);
                this.emitEvent('progress', { operation: job.type, jobId: job.id, skillId: item.skill_id, stage: 'attempt_result', ...r });
              },
            });
            await this.store.put(`skills/${item.skill_id}/versions/${version}`, ported.doc, { ifAbsent: true });
            await this.store.put(`skills/${item.skill_id}/reports/${version}`, {
              skill_id: item.skill_id,
              native_version: String(version),
              compatibility: ported.doc.compatibility,
              capability_mappings: ported.doc.capability_mappings,
              coverage: ported.doc.coverage,
              changes: ported.doc.changes,
              limitations: ported.doc.limitations,
              validation: ported.validation,
              omitted_sources: ported.omitted,
              created_at: nowIso(this.now),
            }, { ifAbsent: true });
            state.next_version = version + 1;
            state.candidates = [...new Set([...(state.candidates || []), String(version)])];
            state.source = trackingFor(skill, snapshot);
            state.name = ported.doc.name;
            state.removed = false;
            await this.writeState(state);
            return { version, doc: ported.doc, validation: ported.validation };
          });
          item.status = 'ported';
          item.candidate_version = String(result.version);
          item.error = null;
          this.emitEvent('progress', { operation: job.type, jobId: job.id, skillId: item.skill_id, stage: 'ported', version: String(result.version), compatibility: result.doc.compatibility.status });
        } catch (err) {
          const cancelled = (isSkillError(err) && err.code === 'CANCELLED') || controller.signal.aborted;
          item.status = cancelled ? 'cancelled' : (isSkillError(err) && err.code === 'PROVIDER_REQUIRED' ? 'provider_required' : 'failed');
          item.error = errorSummary(err, redactSecrets);
          if (err && err.details && err.details.errors) item.error.validation = err.details.errors.slice(0, 20);
          if (isSkillError(err) && (err.code === 'ISOLATION_BREACH' || err.code === 'PORTING_AGENT_NOT_ISOLATED' || err.code === 'RATE_LIMITED')) halted = errorSummary(err, redactSecrets);
          this.emitEvent('progress', { operation: job.type, jobId: job.id, skillId: item.skill_id, stage: item.status, error: item.error });
        }
        await save();
      }
      const statuses = job.items.map((i) => i.status);
      job.status = statuses.every((s) => s === 'ported') ? 'completed'
        : statuses.every((s) => s === 'provider_required') ? 'provider_required'
          : statuses.some((s) => s === 'cancelled') ? 'cancelled'
            : statuses.some((s) => s === 'ported') ? 'partial' : 'failed';
      const preview = await this.buildPreview(job);
      job.preview_id = preview.id;
      await save();
      this.emitEvent('port.completed', { jobId: job.id, previewId: preview.id, status: job.status });
      return preview;
    } finally {
      linked.dispose();
      this.controllers.delete(job.id);
    }
  }

  async buildPreview(job) {
    const items = [];
    for (const item of job.items) {
      const entry = { skill_id: item.skill_id, status: item.status, candidate_version: item.candidate_version, error: item.error, attempt_log: Array.isArray(item.attempt_log) ? item.attempt_log : [] };
      if (item.status === 'ported') {
        const doc = await this.store.get(`skills/${item.skill_id}/versions/${item.candidate_version}`);
        const report = await this.store.get(`skills/${item.skill_id}/reports/${item.candidate_version}`);
        const state = await this.readState(item.skill_id);
        const active = state && state.active_version ? await this.store.get(`skills/${item.skill_id}/versions/${state.active_version}`) : null;
        const custom = await this.store.get(`skills/${item.skill_id}/customizations`);
        Object.assign(entry, {
          name: doc.name,
          compatibility: doc.compatibility,
          missing_capabilities: doc.compatibility.missing_capabilities,
          capability_mappings: doc.capability_mappings,
          coverage: doc.coverage,
          changes: doc.changes,
          limitations: doc.limitations,
          validation: report ? report.validation : null,
          omitted_sources: report ? report.omitted_sources : [],
          license: { spdx: doc.source.license, redistributable: licenseStatus(doc) },
          active_version: state ? state.active_version : null,
          diff: active ? diffNativeSkills(active, doc) : null,
          conflicts: active ? customizationConflicts(custom, active, doc) : [],
          upstream_changes: job.type === 'update' ? job.update.diff.files.map(({ path: p, change, impact }) => ({ path: p, change, impact })) : null,
        });
      }
      items.push(entry);
    }
    const preview = {
      schema: PREVIEW_SCHEMA,
      id: job.preview_id || randomId('preview'),
      job_id: job.id,
      type: job.type,
      status: job.status,
      snapshot_id: job.snapshot_id,
      created_at: nowIso(this.now),
      items,
      activated: [],
      requires_provider: items.some((i) => i.status === 'provider_required'),
      note: 'Candidates are not active. Call activate() after the user confirms.',
    };
    await this.store.put(`previews/${preview.id}`, preview);
    return preview;
  }

  async getPreview(previewId) {
    const p = await this.store.get(`previews/${previewId}`);
    if (!p) throw skillError('PREVIEW_NOT_FOUND', `Preview ${previewId} was not found.`);
    return p;
  }

  // -------------------------------------------------------------------------
  // activation, history, rollback, customizations
  // -------------------------------------------------------------------------

  /**
   * Activate candidates from a preview (`activate(previewId, { skillIds })`) or one stored
   * version (`activate({ skillId, version })`). Unknown or restricted licenses need
   * `acknowledgeLicense: true`. Versions are re-validated against the current capabilities.
   */
  async activate(target, options = {}) {
    const requests = [];
    let preview = null;
    if (typeof target === 'string') {
      preview = await this.getPreview(target);
      for (const item of preview.items) {
        if (options.skillIds && !options.skillIds.includes(item.skill_id)) continue;
        if (item.status === 'ported') requests.push({ skillId: item.skill_id, version: item.candidate_version });
      }
    } else if (target && target.skillId) {
      requests.push({ skillId: target.skillId, version: String(target.version) });
    }
    if (!requests.length) throw skillError('ACTIVATION_BLOCKED', 'Nothing to activate.');
    const activated = [];
    const blocked = [];
    for (const req of requests) {
      await this.withLock(req.skillId, async () => {
        const state = await this.readState(req.skillId);
        const doc = await this.store.get(`skills/${req.skillId}/versions/${req.version}`);
        if (!state || !doc) { blocked.push({ skill_id: req.skillId, version: req.version, code: 'VERSION_NOT_FOUND' }); return; }
        const validation = validateNativeSkill(doc, { registry: this.capabilities, policy: this.policy });
        if (!validation.valid) { blocked.push({ skill_id: req.skillId, version: req.version, code: 'VALIDATION_FAILED', errors: validation.errors.slice(0, 20) }); return; }
        const lic = licenseStatus(doc);
        if (lic !== true && !options.acknowledgeLicense) {
          blocked.push({ skill_id: req.skillId, version: req.version, code: 'LICENSE_ACK_REQUIRED', license: doc.source.license, redistributable: lic });
          return;
        }
        if (state.active_version === req.version) { activated.push({ skill_id: req.skillId, version: req.version, unchanged: true }); return; }
        if (state.active_version) state.previous_versions = [...(state.previous_versions || []).filter((v) => v !== state.active_version), state.active_version];
        state.active_version = req.version;
        state.candidates = (state.candidates || []).filter((v) => v !== req.version);
        state.activated_at = nowIso(this.now);
        state.removed = false;
        state.license_acknowledged = lic !== true ? true : (state.license_acknowledged || false);
        await this.writeState(state);
        activated.push({ skill_id: req.skillId, version: req.version, warnings: validation.warnings.map((w) => w.code) });
        this.emitEvent('skill.activated', { skillId: req.skillId, version: req.version });
      });
    }
    if (preview) {
      preview.activated = [...new Set([...(preview.activated || []), ...activated.map((a) => a.skill_id)])];
      await this.store.put(`previews/${preview.id}`, preview);
    }
    if (!activated.length) throw skillError('ACTIVATION_BLOCKED', 'No candidate could be activated.', { blocked });
    return { activated, blocked };
  }

  /** Mark candidates as rejected. Their version records stay for audit. */
  async rejectPreview(previewId, options = {}) {
    const preview = await this.getPreview(previewId);
    const rejected = [];
    for (const item of preview.items) {
      if (item.status !== 'ported' || (options.skillIds && !options.skillIds.includes(item.skill_id))) continue;
      await this.withLock(item.skill_id, async () => {
        const state = await this.readState(item.skill_id);
        if (!state) return;
        state.candidates = (state.candidates || []).filter((v) => v !== item.candidate_version);
        state.rejected = [...new Set([...(state.rejected || []), item.candidate_version])];
        await this.writeState(state);
        rejected.push({ skill_id: item.skill_id, version: item.candidate_version });
        this.emitEvent('skill.rejected', { skillId: item.skill_id, version: item.candidate_version });
      });
    }
    return { rejected };
  }

  /** Roll back to an earlier version (default: the previously active one). Nothing is deleted. */
  async rollback(skillId, version = null) {
    return this.withLock(skillId, async () => {
      const state = await this.readState(skillId);
      if (!state) throw skillError('SKILL_NOT_FOUND', `Skill ${skillId} is not installed.`);
      const target = version != null ? String(version) : (state.previous_versions || []).slice(-1)[0];
      if (!target) throw skillError('VERSION_NOT_FOUND', 'There is no previous version to roll back to.');
      const doc = await this.store.get(`skills/${skillId}/versions/${target}`);
      if (!doc) throw skillError('VERSION_NOT_FOUND', `Version ${target} of ${skillId} was not found.`);
      const from = state.active_version;
      if (from === target) return { skill_id: skillId, from, to: target, unchanged: true };
      state.previous_versions = (state.previous_versions || []).filter((v) => v !== target);
      if (from) state.previous_versions.push(from);
      state.active_version = target;
      state.candidates = (state.candidates || []).filter((v) => v !== target);
      await this.writeState(state);
      this.emitEvent('skill.rolled_back', { skillId, from, to: target });
      return { skill_id: skillId, from, to: target };
    });
  }

  /** Deactivate a skill without deleting any version. */
  async deactivate(skillId) {
    return this.withLock(skillId, async () => {
      const state = await this.readState(skillId);
      if (!state) throw skillError('SKILL_NOT_FOUND', `Skill ${skillId} is not installed.`);
      if (state.active_version) state.previous_versions = [...(state.previous_versions || []).filter((v) => v !== state.active_version), state.active_version];
      state.active_version = null;
      await this.writeState(state);
      this.emitEvent('skill.deactivated', { skillId });
      return { skill_id: skillId, active_version: null };
    });
  }

  /**
   * Remove a skill from the library. Nothing is deleted: versions, reports and customizations stay
   * in storage for audit and the skill can be restored by importing or activating it again.
   */
  async uninstall(skillId) {
    return this.withLock(skillId, async () => {
      const state = await this.readState(skillId);
      if (!state) throw skillError('SKILL_NOT_FOUND', `Skill ${skillId} is not installed.`);
      if (state.active_version) state.previous_versions = [...(state.previous_versions || []).filter((v) => v !== state.active_version), state.active_version];
      state.active_version = null;
      state.removed = true;
      state.removed_at = nowIso(this.now);
      await this.writeState(state);
      this.emitEvent('skill.deactivated', { skillId, removed: true });
      return { skill_id: skillId, removed: true };
    });
  }

  async list({ includeRemoved = false } = {}) {
    const keys = await this.store.list('skills');
    const out = [];
    for (const key of keys.filter((k) => /^skills\/[^/]+\/state$/.test(k))) {
      const s = await this.store.get(key);
      if (s.removed && !includeRemoved) continue;
      out.push({
        skill_id: s.skill_id,
        name: s.name || s.skill_id,
        active_version: s.active_version,
        previous_versions: s.previous_versions || [],
        candidates: s.candidates || [],
        source: s.source ? { kind: s.source.kind, repository: s.source.repository, ref: s.source.ref, commit_sha: s.source.commit_sha, path: s.source.path } : null,
        update: s.update || null,
        removed: !!s.removed,
        activated_at: s.activated_at || null,
        updated_at: s.updated_at || null,
      });
    }
    return out;
  }

  /** Get a stored version (default: active). */
  async get(skillId, { version = null } = {}) {
    const state = await this.readState(skillId);
    if (!state) throw skillError('SKILL_NOT_FOUND', `Skill ${skillId} is not installed.`);
    const v = version != null ? String(version) : state.active_version;
    if (!v) throw skillError('VERSION_NOT_FOUND', `Skill ${skillId} has no active version.`);
    const doc = await this.store.get(`skills/${skillId}/versions/${v}`);
    if (!doc) throw skillError('VERSION_NOT_FOUND', `Version ${v} of ${skillId} was not found.`);
    return doc;
  }

  async history(skillId) {
    const state = await this.readState(skillId);
    if (!state) throw skillError('SKILL_NOT_FOUND', `Skill ${skillId} is not installed.`);
    const keys = await this.store.list(`skills/${skillId}/versions`);
    const versions = [];
    for (const key of keys) {
      const doc = await this.store.get(key);
      versions.push({
        version: doc.native_version,
        status: doc.native_version === state.active_version ? 'active' : (state.candidates || []).includes(doc.native_version) ? 'candidate' : (state.rejected || []).includes(doc.native_version) ? 'rejected' : 'previous',
        source_commit: doc.source.commit_sha,
        ported_at: doc.provenance.ported_at,
        compatibility: doc.compatibility.status,
        provider: doc.provenance.provider,
        model: doc.provenance.model,
      });
    }
    versions.sort((a, b) => Number(a.version) - Number(b.version));
    return { skill_id: skillId, active_version: state.active_version, versions };
  }

  async getReport(skillId, version) {
    const r = await this.store.get(`skills/${skillId}/reports/${version}`);
    if (!r) throw skillError('VERSION_NOT_FOUND', `No report for ${skillId} v${version}.`);
    return r;
  }

  /**
   * Store user customizations separately from versions. They are applied at context time, so
   * they survive upstream updates and rollbacks. Fields: disabled_items, overrides, extra_instructions,
   * extra_rules, notes.
   */
  async customize(skillId, patch = {}) {
    return this.withLock(skillId, async () => {
      const state = await this.readState(skillId);
      if (!state) throw skillError('SKILL_NOT_FOUND', `Skill ${skillId} is not installed.`);
      const current = (await this.store.get(`skills/${skillId}/customizations`)) || { disabled_items: [], overrides: {}, extra_instructions: [], extra_rules: [], notes: '' };
      const next = { ...current };
      if (Array.isArray(patch.disabled_items)) next.disabled_items = [...new Set(patch.disabled_items.map(String))];
      if (patch.overrides && typeof patch.overrides === 'object') next.overrides = { ...current.overrides, ...patch.overrides };
      if (Array.isArray(patch.extra_instructions)) next.extra_instructions = patch.extra_instructions.map((x, i) => ({ id: slugify(x.id || `user-i-${i + 1}`), text: String(x.text || '').slice(0, 4000), mandatory: x.mandatory !== false }));
      if (Array.isArray(patch.extra_rules)) next.extra_rules = patch.extra_rules.map((x, i) => ({ id: slugify(x.id || `user-r-${i + 1}`), condition: String(x.condition || '').slice(0, 2000), action: String(x.action || '').slice(0, 2000), mandatory: x.mandatory !== false }));
      if (typeof patch.notes === 'string') next.notes = patch.notes.slice(0, 4000);
      next.updated_at = nowIso(this.now);
      await this.store.put(`skills/${skillId}/customizations`, next);
      return next;
    });
  }

  async getCustomizations(skillId) {
    return (await this.store.get(`skills/${skillId}/customizations`)) || null;
  }

  // -------------------------------------------------------------------------
  // updates
  // -------------------------------------------------------------------------

  /**
   * Check upstream sources for installed skills. No agent call and no file downloads for GitHub:
   * one commit lookup and at most one tree listing per repository and ref.
   */
  async checkUpdates(input = {}) {
    const installed = (await this.list()).filter((s) => s.source && (!input.skillIds || input.skillIds.includes(s.skill_id)));
    const results = [];
    const cache = new Map();
    for (const item of installed) {
      const state = await this.readState(item.skill_id);
      const src = state.source;
      try {
        let result;
        if (src.kind === 'github') {
          if (/^[0-9a-f]{40}$/.test(src.ref || '')) {
            result = { status: 'pinned', latest_commit: src.commit_sha, changes: [] };
          } else {
            const key = `${src.repository}#${src.ref}`;
            if (!cache.has(key)) {
              const client = createGithubClient({ fetchImpl: input.fetchImpl || this.fetchImpl, auth: this.auth, limits: this.limits, signal: input.signal || null });
              const parsed = parseGithubSource({ repository: src.repository, ref: src.ref === 'HEAD' ? null : src.ref });
              const latest = await client.resolveCommit(parsed);
              cache.set(key, { latest, tree: latest === src.commit_sha ? null : (await client.tree(parsed, latest)).filter((e) => e.type === 'blob').map((e) => ({ path: e.path, blobSha: e.sha, sha256: null })) });
            }
            const { latest, tree } = cache.get(key);
            if (latest === src.commit_sha) result = { status: 'up_to_date', latest_commit: latest, changes: [] };
            else {
              const old = await this.getSnapshot(src.snapshot_id);
              const diff = diffManifests(old.files, tree, src);
              const entryGone = !tree.some((f) => f.path === src.entry);
              result = {
                status: entryGone ? 'removed_upstream' : diff.affectsContent || diff.licenseChanged ? 'update_available' : diff.changes.length ? 'unaffected_change' : 'up_to_date_newer_commit',
                latest_commit: latest,
                changes: diff.changes,
                affects_content: diff.affectsContent,
                affects_runtime: diff.affectsRuntime,
                license_changed: diff.licenseChanged,
              };
            }
          }
        } else {
          const fresh = await importLocal({ path: src.local_root, limits: this.limits, now: this.now });
          const old = await this.getSnapshot(src.snapshot_id);
          const diff = diffManifests(old.files, fresh.files, src);
          result = {
            status: diff.affectsContent || diff.licenseChanged ? 'update_available' : diff.changes.length ? 'unaffected_change' : 'up_to_date',
            latest_commit: null,
            changes: diff.changes,
            affects_content: diff.affectsContent,
            affects_runtime: diff.affectsRuntime,
            license_changed: diff.licenseChanged,
          };
        }
        const record = { skill_id: item.skill_id, current_commit: src.commit_sha, checked_at: nowIso(this.now), ...result };
        await this.withLock(item.skill_id, async () => {
          const s = await this.readState(item.skill_id);
          s.update = { status: record.status, latest_commit: record.latest_commit, checked_at: record.checked_at };
          await this.writeState(s);
          await this.store.put(`skills/${item.skill_id}/updates`, record);
        });
        results.push(record);
        if (record.status === 'update_available') this.emitEvent('update.available', { skillId: item.skill_id, latestCommit: record.latest_commit, changes: record.changes.length });
      } catch (err) {
        results.push({ skill_id: item.skill_id, status: 'error', error: errorSummary(err, redactSecrets) });
      }
    }
    this.emitEvent('update.checked', { checked: results.length, available: results.filter((r) => r.status === 'update_available').length });
    return results;
  }

  /**
   * Fetch the new upstream snapshot for one skill, diff it, and port the change into a new
   * candidate. The active version is never touched. Returns a preview (or `no_relevant_change`).
   */
  async prepareUpdate(skillId, input = {}) {
    const state = await this.readState(skillId);
    if (!state || !state.source) throw skillError('SKILL_NOT_FOUND', `Skill ${skillId} is not installed.`);
    const src = state.source;
    let fresh;
    if (src.kind === 'github') {
      fresh = await importGithub({
        repository: src.repository,
        ref: src.ref === 'HEAD' ? null : src.ref,
        paths: [src.path || '', ...src.tracked_paths.filter((p) => !(src.path === '' || p.startsWith(`${src.path}/`)))].filter((p, i, a) => a.indexOf(p) === i),
        fetchImpl: input.fetchImpl || this.fetchImpl,
        auth: this.auth,
        limits: this.limits,
        signal: input.signal,
        now: this.now,
      });
    } else {
      fresh = await importLocal({ path: src.local_root, limits: this.limits, now: this.now, signal: input.signal });
    }
    const old = await this.getSnapshot(src.snapshot_id);
    const manifest = diffManifests(old.files, fresh.files, src);
    if (!manifest.affectsContent && !manifest.licenseChanged) {
      return { status: 'no_relevant_change', skill_id: skillId, changes: manifest.changes, latest_commit: fresh.commitSha };
    }
    await this.saveSnapshot(fresh);
    const catalog = discover(fresh);
    const found = catalog.skills.find((s) => s.entry === src.entry);
    if (!found) return { status: 'removed_upstream', skill_id: skillId, changes: manifest.changes, latest_commit: fresh.commitSha };
    const skill = { ...found, id: skillId };
    const files = manifest.changes.map((c) => ({
      ...c,
      patch: c.impact === 'content' && fileCategory(c.path) === 'text' ? textDiff(old.contents[c.path] || '', fresh.contents[c.path] || '', { maxChars: 6000 }) : null,
    }));
    const job = {
      schema: JOB_SCHEMA,
      id: randomId('job'),
      type: 'update',
      status: 'running',
      snapshot_id: fresh.id,
      created_at: nowIso(this.now),
      updated_at: nowIso(this.now),
      options: { maxAttempts: input.maxAttempts || this.maxAttempts, hostGuidance: input.hostGuidance != null ? String(input.hostGuidance) : null },
      update: { skill, from_commit: src.commit_sha, to_commit: fresh.commitSha, diff: { from: src.commit_sha, to: fresh.commitSha, files } },
      items: [{ skill_id: skillId, status: 'pending', attempts: 0, candidate_version: null, error: null }],
      preview_id: null,
    };
    await this.store.put(`jobs/${job.id}`, job);
    return this.runJob(job, fresh, null, input.signal);
  }

  // -------------------------------------------------------------------------
  // workflows & context
  // -------------------------------------------------------------------------

  /** Bind skills to a host workflow: { skills: [{ id, version?, references? }], budget?, task? }. */
  async bindWorkflow(workflow, binding = {}) {
    const key = slugify(workflow);
    if (!workflow || key !== String(workflow)) throw skillError('VALIDATION_FAILED', 'Workflow name must be a lowercase slug.');
    const skills = (binding.skills || []).map((s) => (typeof s === 'string' ? { id: s } : s)).map((s, i) => ({
      id: String(s.id),
      version: s.version != null ? String(s.version) : null,
      references: s.references || 'none',
      priority: Number.isFinite(s.priority) ? s.priority : i,
    }));
    const record = { workflow: key, skills, budget: binding.budget || null, updated_at: nowIso(this.now) };
    await this.store.put(`workflows/${key}`, record);
    return record;
  }

  async getWorkflow(workflow) {
    return this.store.get(`workflows/${slugify(workflow)}`);
  }

  /**
   * Resolve skills and build a budgeted context. Reads storage only: no network, no agent.
   * Selection: workflow binding, skillIds, versions ({ id: version }), category, tags or task.
   */
  async buildContext(input = {}) {
    const selected = [];
    const add = (id, version, references, priority) => {
      if (!selected.some((s) => s.id === id)) selected.push({ id, version, references, priority });
    };
    let budget = input.budget || 4000;
    if (input.workflow) {
      const wf = await this.getWorkflow(input.workflow);
      if (!wf) throw skillError('SKILL_NOT_FOUND', `Workflow ${input.workflow} has no skill binding.`);
      for (const s of wf.skills) add(s.id, s.version, s.references, s.priority);
      if (!input.budget && wf.budget) budget = wf.budget;
    }
    for (const id of input.skillIds || []) add(id, input.versions && input.versions[id] ? String(input.versions[id]) : null, input.references || 'none', selected.length);
    if (input.category || input.tags || (input.task && !selected.length)) {
      const all = [];
      for (const s of await this.list()) {
        if (!s.active_version) continue;
        all.push(await this.get(s.skill_id));
      }
      let pool = all;
      if (input.category) pool = pool.filter((d) => d.category === input.category);
      if (input.tags) pool = pool.filter((d) => input.tags.some((t) => (d.tags || []).includes(t)));
      if (input.task && !input.category && !input.tags) pool = rankSkillsForTask(pool, input.task, input.maxSkills || 3);
      for (const d of pool.slice(0, input.maxSkills || 10)) add(d.id, null, input.references || 'auto', selected.length);
    }
    selected.sort((a, b) => a.priority - b.priority);
    const entries = [];
    const warnings = [];
    for (const s of selected) {
      let doc;
      try { doc = await this.get(s.id, { version: s.version }); } catch (err) {
        warnings.push({ code: 'skill_unavailable', skill_id: s.id, message: err.message });
        continue;
      }
      entries.push({ doc, customizations: await this.getCustomizations(s.id), references: s.references || input.references || 'none' });
    }
    const result = buildSkillContext({ entries, task: input.task || '', budget, strictBudget: !!input.strictBudget, tokenizer: this.tokenizer || undefined, registry: this.capabilities, now: this.now });
    result.warnings.unshift(...warnings);
    result.workflow = input.workflow || null;
    return result;
  }
}

function newState(skillId, now) {
  return {
    skill_id: skillId,
    active_version: null,
    previous_versions: [],
    candidates: [],
    rejected: [],
    next_version: 1,
    source: null,
    created_at: nowIso(now),
    updated_at: nowIso(now),
  };
}

function trackingFor(skill, snapshot) {
  const scriptPaths = skill.requirements.filter((r) => r.kind === 'script' && r.resolved).map((r) => r.name);
  const skillDir = skill.path;
  const licensePaths = ((snapshot.license && snapshot.license.files) || []).map((f) => f.path)
    .filter((p) => { const d = path.posix.dirname(p) === '.' ? '' : path.posix.dirname(p); return d === '' || skillDir === d || skillDir.startsWith(`${d}/`); });
  return {
    kind: snapshot.kind,
    repository: snapshot.repository,
    ref: snapshot.ref,
    commit_sha: snapshot.commitSha,
    snapshot_id: snapshot.id,
    entry: skill.entry,
    path: skill.path,
    skillPath: skill.path,
    tracked_paths: skill.trackedFiles.map((f) => f.path),
    trackedPaths: skill.trackedFiles.map((f) => f.path),
    scriptPaths,
    licensePaths,
    local_root: snapshot.location ? snapshot.location.root : null,
  };
}

function licenseStatus(doc) {
  const spdx = doc.source.license;
  if (!spdx) return 'unknown';
  const permissive = ['MIT', 'Apache-2.0', 'BSD-2-Clause', 'BSD-3-Clause', 'ISC', 'MPL-2.0', 'Unlicense', 'CC0-1.0'];
  if (permissive.includes(spdx)) return true;
  if (spdx === 'CC-BY-NC-4.0') return false;
  return 'conditional';
}

module.exports = { createSkillManager, SkillManager, PREVIEW_SCHEMA, JOB_SCHEMA };
