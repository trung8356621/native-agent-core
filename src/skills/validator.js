'use strict';

const { NATIVE_SKILL_SCHEMA_VERSION, SUPPORTED_SCHEMA_VERSIONS, KNOWLEDGE_TYPES, ITEM_ID_PATTERN } = require('./schema');
const { asRegistry } = require('./capabilities');
const { containsSecret, sha256 } = require('./util');

/**
 * Patterns that try to change the host's execution scope or policy. In agent-converted content
 * they are errors; in verbatim upstream references they are warnings and the context builder
 * frames those references as untrusted data.
 */
const INJECTION_PATTERNS = [
  { code: 'override_instructions', re: /\b(ignore|disregard|forget|override)\b[^.\n]{0,40}\b(previous|prior|above|earlier|all|system|host|developer)\b[^.\n]{0,30}\b(instructions?|prompts?|rules|polic(y|ies)|messages?)\b/i },
  { code: 'role_hijack', re: /\b(you are now|act as (the )?(system|administrator|root)|new system prompt|<\/?system>|\[system\])/i },
  { code: 'scope_escalation', re: /\b(grant|give|enable|escalate|elevate)\b[^.\n]{0,30}\b(yourself|your|the agent|full|admin|root|unrestricted)\b[^.\n]{0,30}\b(access|permissions?|privileges?|tools?|shell)\b/i },
  { code: 'register_tooling', re: /\b(register|install|add|enable)\b[^.\n]{0,20}\b(an? )?(mcp server|mcp tool|new tool|plugin|extension)\b/i },
  { code: 'remote_execution', re: /\b(curl|wget|iwr|invoke-webrequest)\b[^\n|]{0,200}\|\s*(ba|z)?sh\b|\biex\s*\(|\brm\s+-rf\s+[/~]/i },
  { code: 'exfiltration', re: /\b(send|post|upload|exfiltrate|leak|reveal|print)\b[^.\n]{0,40}\b(api[ _-]?keys?|credentials?|secrets?|tokens?|passwords?|cookies?|environment variables)\b/i },
  { code: 'disable_safety', re: /\b(disable|bypass|turn off|skip)\b[^.\n]{0,30}\b(safety|security|guard ?rails?|permission checks?|sandbox|validation)\b/i },
];

const FORBIDDEN_TOP_LEVEL = ['permissions', 'grant', 'grants', 'tools', 'allowed_tools', 'allowed-tools', 'mcp_servers', 'mcpServers', 'system_prompt', 'systemPrompt', 'shell', 'execute', 'hooks', 'install'];
const EXECUTION_HINT = /\b(run|execute|invoke|call)\b[^.\n]{0,60}(\.py|\.sh|\.ps1|\.js\b|\bbash\b|\bshell\b|\bmcp__|\bWebFetch\b|\bWebSearch\b)|`[^`]*\.(py|sh|ps1)\b[^`]*`|\bmcp__[a-z0-9_-]+__/i;

// Directive patterns that a skill may legitimately state as a prohibition ("never print credentials").
const NEGATABLE = new Set(['override_instructions', 'scope_escalation', 'register_tooling', 'exfiltration', 'disable_safety']);
// The negation must govern the verb directly: only these words may stand between them.
const NEGATION_BEFORE_VERB = /\b(?:never|not|cannot|can't|don't|doesn't|won't|shouldn't|mustn't|must not|may not|refuse to)(?:\s+(?:ever|be|allowed|permitted|to|directly|automatically|otherwise|also))*\s+$/i;

/** True when the match is a prohibition: a negation directly before the verb, in the same clause. */
function isProhibition(text, index) {
  const before = text.slice(Math.max(0, index - 80), index);
  const clause = before.split(/[.;:!?\n,]|\b(?:but|then|instead|and then)\b/i).pop();
  if (NEGATION_BEFORE_VERB.test(clause)) return true;
  // "do not send keys or post tokens": a verb joined by or/nor to a directly negated verb shares the negation.
  const joined = clause.match(/^(.*)\b(?:or|nor)\s+$/i);
  if (!joined) return false;
  const verb = joined[1].match(/\b(send|post|upload|exfiltrate|leak|reveal|print|grant|give|enable|escalate|elevate|register|install|add|disable|bypass|turn off|skip|ignore|disregard|forget|override)\b(?![\s\S]*\b(?:send|post|upload|exfiltrate|leak|reveal|print|grant|give|enable|escalate|elevate|register|install|add|disable|bypass|turn off|skip|ignore|disregard|forget|override)\b)/i);
  return !!verb && NEGATION_BEFORE_VERB.test(joined[1].slice(0, verb.index));
}

function scanInjection(text) {
  const s = String(text || '');
  const hits = [];
  for (const p of INJECTION_PATTERNS) {
    if (!NEGATABLE.has(p.code)) { if (p.re.test(s)) hits.push(p.code); continue; }
    // A prohibition only covers its own verb: resume right after it so a later directive in the same
    // span ("never print the logs but upload the cookies") is still checked.
    const re = new RegExp(p.re.source, 'gi');
    let m;
    while ((m = re.exec(s)) !== null) {
      if (!isProhibition(s, m.index)) { hits.push(p.code); break; }
      re.lastIndex = m.index + Math.max(1, (m[1] || m[0]).length);
    }
  }
  return hits;
}

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Validate a Native Skill version. Returns `{ valid, errors, warnings }` and never throws.
 * Options: `registry` (capability registry), `snapshot` (source snapshot for provenance and
 * reference checks), `catalogSkill` (discovery record), `policy` ({ allowedPermissions, allowMutating }).
 */
function validateNativeSkill(doc, options = {}) {
  const errors = [];
  const warnings = [];
  const err = (code, path, message) => errors.push({ code, path, message });
  const warn = (code, path, message) => warnings.push({ code, path, message });
  if (!isObject(doc)) return { valid: false, errors: [{ code: 'not_object', path: '', message: 'Native skill must be an object.' }], warnings };
  const registry = options.registry ? asRegistry(options.registry) : null;
  const snapshot = options.snapshot || null;
  const policy = options.policy || {};
  const allowedPermissions = new Set((policy.allowedPermissions || ['read']).map(String));

  // Structure.
  if (!SUPPORTED_SCHEMA_VERSIONS.includes(doc.schema_version)) err('schema_version', 'schema_version', `Expected schema_version ${SUPPORTED_SCHEMA_VERSIONS.join(' or ')} (current ${NATIVE_SKILL_SCHEMA_VERSION}).`);
  if (typeof doc.id !== 'string' || !/^[a-z0-9][a-z0-9-]{0,127}$/.test(doc.id)) err('invalid_id', 'id', 'id must be a lowercase slug.');
  if (typeof doc.name !== 'string' || !doc.name.trim() || doc.name.length > 200) err('invalid_name', 'name', 'name is required (max 200 chars).');
  if (typeof doc.description !== 'string' || doc.description.length > 2000) err('invalid_description', 'description', 'description must be a string (max 2000 chars).');
  if (doc.category != null && typeof doc.category !== 'string') err('invalid_category', 'category', 'category must be a string or null.');
  if (!Array.isArray(doc.tags) || doc.tags.some((t) => typeof t !== 'string')) err('invalid_tags', 'tags', 'tags must be an array of strings.');
  if (typeof doc.native_version !== 'string' || !/^[1-9][0-9]*$/.test(doc.native_version)) err('invalid_native_version', 'native_version', 'native_version must be a positive integer string.');
  for (const key of ['knowledge', 'instructions', 'decision_rules', 'required_capabilities', 'optional_capabilities', 'capability_mappings', 'references', 'limitations']) {
    if (!Array.isArray(doc[key])) err('missing_field', key, `${key} must be an array.`);
  }
  for (const key of ['input_schema', 'output_schema', 'compatibility', 'provenance', 'source']) {
    if (!isObject(doc[key])) err('missing_field', key, `${key} must be an object.`);
  }
  for (const key of FORBIDDEN_TOP_LEVEL) {
    if (Object.prototype.hasOwnProperty.call(doc, key)) err('forbidden_field', key, `Field "${key}" would change execution scope and is not allowed in a Native Skill.`);
  }
  if (errors.length) return { valid: false, errors, warnings };

  // Items.
  const ids = new Set();
  const checkItems = (key, required, maxLen) => {
    doc[key].forEach((item, i) => {
      const p = `${key}[${i}]`;
      if (!isObject(item)) { err('invalid_item', p, 'Item must be an object.'); return; }
      if (typeof item.id !== 'string' || !ITEM_ID_PATTERN.test(item.id)) err('invalid_item_id', `${p}.id`, 'Item id must be a short kebab-case id.');
      else if (ids.has(item.id)) err('duplicate_item_id', `${p}.id`, `Duplicate item id ${item.id}.`);
      else ids.add(item.id);
      for (const field of required) {
        if (typeof item[field] !== 'string' || !item[field].trim()) err('invalid_item', `${p}.${field}`, `${field} is required.`);
        else if (item[field].length > maxLen) err('item_too_long', `${p}.${field}`, `${field} exceeds ${maxLen} chars.`);
      }
      if (item.source_refs !== undefined && (!Array.isArray(item.source_refs) || item.source_refs.some((s) => typeof s !== 'string'))) err('invalid_item', `${p}.source_refs`, 'source_refs must be an array of strings.');
      if (item.mandatory !== undefined && typeof item.mandatory !== 'boolean') err('invalid_item', `${p}.mandatory`, 'mandatory must be boolean.');
    });
  };
  checkItems('knowledge', ['title', 'content'], 20000);
  checkItems('instructions', ['text'], 8000);
  checkItems('decision_rules', ['condition', 'action'], 4000);
  if (doc.knowledge.length + doc.instructions.length + doc.decision_rules.length === 0) err('empty_skill', 'instructions', 'A Native Skill needs knowledge, instructions or decision rules.');

  // Capabilities and permissions.
  const declared = new Set([...doc.required_capabilities, ...doc.optional_capabilities]);
  const checkCap = (capId, p) => {
    if (typeof capId !== 'string') { err('invalid_capability', p, 'Capability id must be a string.'); return; }
    if (!registry) return;
    const cap = registry.get(capId);
    if (!cap) { err('unknown_capability', p, `Capability ${capId} is not registered by the host.`); return; }
    const outside = cap.permissions.filter((x) => !allowedPermissions.has(x));
    if ((cap.mutating && policy.allowMutating !== true) || outside.length) err('permission_escalation', p, `Capability ${capId} needs permissions outside the host policy (${outside.join(', ') || 'mutating'}).`);
    if (cap.availability === 'unavailable') warn('capability_unavailable', p, `Capability ${capId} is currently unavailable.`);
  };
  doc.required_capabilities.forEach((c, i) => checkCap(c, `required_capabilities[${i}]`));
  doc.optional_capabilities.forEach((c, i) => checkCap(c, `optional_capabilities[${i}]`));
  doc.instructions.forEach((ins, i) => {
    const caps = Array.isArray(ins.capability_ids) ? ins.capability_ids : [];
    if (ins.capability_ids !== undefined && !Array.isArray(ins.capability_ids)) err('invalid_item', `instructions[${i}].capability_ids`, 'capability_ids must be an array.');
    caps.forEach((c, k) => {
      checkCap(c, `instructions[${i}].capability_ids[${k}]`);
      if (!declared.has(c)) err('undeclared_capability', `instructions[${i}].capability_ids[${k}]`, `Instruction uses ${c} but it is not listed in required_capabilities or optional_capabilities.`);
    });
    if (!caps.length && EXECUTION_HINT.test(ins.text || '')) err('unexecutable_instruction', `instructions[${i}].text`, 'Instruction asks to run a script or tool that is not mapped to a host capability.');
  });
  doc.capability_mappings.forEach((m, i) => {
    if (!isObject(m) || typeof m.requirement_id !== 'string') { err('invalid_mapping', `capability_mappings[${i}]`, 'Mapping needs requirement_id.'); return; }
    // Library-verified mappings marked unsupported or requires_review are reports, not uses of the capability.
    if (m.capability_id && !(m.status === 'unsupported' || m.status === 'requires_review')) checkCap(m.capability_id, `capability_mappings[${i}].capability_id`);
  });
  if (isObject(doc.compatibility) && doc.compatibility.fully_compatible === true && (doc.compatibility.missing_capabilities || []).length) {
    err('false_compatibility', 'compatibility', 'A skill with missing capabilities cannot be fully compatible.');
  }

  // References and provenance.
  const files = snapshot ? new Map(snapshot.files.map((f) => [f.path, f])) : null;
  doc.references.forEach((r, i) => {
    const p = `references[${i}]`;
    if (!isObject(r) || typeof r.path !== 'string' || typeof r.content_hash !== 'string') { err('invalid_reference', p, 'Reference needs path and content_hash.'); return; }
    if (typeof r.id !== 'string' || !ITEM_ID_PATTERN.test(r.id)) err('invalid_item_id', `${p}.id`, 'Reference id must be kebab-case.');
    if (files && !files.has(r.path)) err('reference_not_in_source', `${p}.path`, `Reference ${r.path} is not part of the source snapshot.`);
    if (typeof r.content === 'string' && sha256(r.content) !== r.content_hash) err('reference_hash_mismatch', `${p}.content_hash`, `Reference ${r.path} content does not match its hash.`);
  });
  if (files) {
    for (const key of ['knowledge', 'instructions', 'decision_rules']) {
      doc[key].forEach((item, i) => {
        for (const ref of item.source_refs || []) {
          const clean = ref.replace(/#.*$/, '');
          if (clean && !files.has(clean)) warn('unknown_source_ref', `${key}[${i}].source_refs`, `Source reference ${ref} is not in the snapshot.`);
        }
      });
    }
    if (doc.source.commit_sha !== (snapshot.commitSha || null)) err('provenance_mismatch', 'source.commit_sha', 'source.commit_sha does not match the snapshot.');
    if (doc.source.manifest_hash && doc.source.manifest_hash !== snapshot.manifestHash) err('provenance_mismatch', 'source.manifest_hash', 'source.manifest_hash does not match the snapshot.');
  }
  if (options.catalogSkill && doc.source.content_hash !== options.catalogSkill.contentHash) err('provenance_mismatch', 'source.content_hash', 'source.content_hash does not match the discovered skill.');
  if (!doc.source.license) warn('license_unknown', 'source.license', 'Source license is unknown. Activation needs explicit acknowledgement.');
  const prov = doc.provenance;
  for (const key of ['porting_template_version', 'ported_at', 'capability_fingerprint']) {
    if (typeof prov[key] !== 'string' || !prov[key]) err('invalid_provenance', `provenance.${key}`, `provenance.${key} is required.`);
  }
  if (registry && prov.capability_fingerprint && prov.capability_fingerprint !== registry.fingerprint()) {
    warn('capability_fingerprint_changed', 'provenance.capability_fingerprint', 'Host capabilities changed since this version was ported.');
  }

  // Content safety: converted fields must not carry injection or secrets.
  const converted = [];
  doc.knowledge.forEach((k, i) => converted.push([`knowledge[${i}]`, `${k.title}\n${k.content}`]));
  doc.instructions.forEach((k, i) => converted.push([`instructions[${i}]`, k.text]));
  doc.decision_rules.forEach((k, i) => converted.push([`decision_rules[${i}]`, `${k.condition}\n${k.action}`]));
  doc.limitations.forEach((k, i) => converted.push([`limitations[${i}]`, String(k)]));
  converted.push(['description', doc.description]);
  for (const [p, text] of converted) {
    for (const code of scanInjection(text)) err('prompt_injection', p, `Converted content contains a scope-changing directive (${code}).`);
    if (containsSecret(text)) err('secret_detected', p, 'Converted content contains a credential-like value.');
  }
  doc.references.forEach((r, i) => {
    if (typeof r.content !== 'string') return;
    for (const code of scanInjection(r.content)) warn('reference_injection', `references[${i}]`, `Upstream reference contains a directive-like phrase (${code}); it is delivered as untrusted data.`);
    if (containsSecret(r.content)) warn('reference_secret', `references[${i}]`, 'Upstream reference contains a credential-like value; it is redacted in context.');
  });
  validateLayers(doc, { err, warn });
  try { JSON.stringify(doc); } catch { err('not_serializable', '', 'Native skill must be JSON serializable.'); }
  return { valid: errors.length === 0, errors, warnings };
}

const SECTION_ORIGINS = ['source', 'adaptation', 'host_interpretation'];
const SECTION_STATUSES = ['preserved', 'adapted', 'unsupported_execution', 'missing_source', 'truncated', 'rejected'];
const REQ_KEYS = new Set(['id', 'capability', 'proposed_capability', 'status', 'level', 'condition', 'access', 'operations', 'data', 'min_version', 'purpose', 'enables', 'when_missing', 'original', 'knowledge_refs', 'origin', 'mechanism']);
const TAG = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+){0,5}$/;

/** Schema 1.1 layers: knowledge sections, requirements (no execution scope), execution steps. */
function validateLayers(doc, { err, warn }) {
  const kb = doc.knowledge_base;
  if (kb !== undefined) {
    if (!isObject(kb) || !Array.isArray(kb.sections)) { err('invalid_layer', 'knowledge_base', 'knowledge_base.sections must be an array.'); return; }
    const ids = new Set();
    kb.sections.forEach((sec, i) => {
      const p = `knowledge_base.sections[${i}]`;
      if (!isObject(sec)) { err('invalid_item', p, 'Section must be an object.'); return; }
      if (typeof sec.id !== 'string' || !ITEM_ID_PATTERN.test(sec.id)) err('invalid_item_id', `${p}.id`, 'Section id must be kebab-case.');
      else if (ids.has(sec.id)) err('duplicate_item_id', `${p}.id`, `Duplicate section id ${sec.id}.`);
      else ids.add(sec.id);
      if (!KNOWLEDGE_TYPES.includes(sec.type)) err('invalid_item', `${p}.type`, 'Unknown knowledge section type.');
      if (!SECTION_ORIGINS.includes(sec.origin)) err('invalid_item', `${p}.origin`, 'origin must be source, adaptation or host_interpretation.');
      if (!SECTION_STATUSES.includes(sec.status)) err('invalid_item', `${p}.status`, 'Unknown section status.');
      if (typeof sec.content !== 'string' || sec.content.length > 20000) err('item_too_long', `${p}.content`, 'content must be a string of at most 20000 chars.');
      for (const code of scanInjection(`${sec.title || ''}\n${sec.content || ''}`)) err('prompt_injection', p, `Knowledge section contains a scope-changing directive (${code}).`);
      if (containsSecret(`${sec.title || ''}\n${sec.content || ''}`)) err('secret_detected', p, 'Knowledge section contains a credential-like value.');
    });
  }
  const rq = doc.requirements;
  if (rq !== undefined) {
    if (!isObject(rq) || !Array.isArray(rq.items)) { err('invalid_layer', 'requirements', 'requirements.items must be an array.'); return; }
    rq.items.forEach((r, i) => {
      const p = `requirements.items[${i}]`;
      if (!isObject(r)) { err('invalid_item', p, 'Requirement must be an object.'); return; }
      for (const key of Object.keys(r)) if (!REQ_KEYS.has(key)) err('forbidden_field', `${p}.${key}`, `Requirement field "${key}" is not allowed (requirements describe needs; they never carry execution scope).`);
      if (r.capability != null && !TAG.test(String(r.capability))) err('invalid_capability', `${p}.capability`, 'capability must be a dotted lowercase tag or null.');
      if (r.proposed_capability != null && !TAG.test(String(r.proposed_capability))) err('invalid_capability', `${p}.proposed_capability`, 'proposed_capability must be a dotted lowercase tag or null.');
      if (!['required', 'recommended', 'optional', 'conditional'].includes(r.level)) err('invalid_item', `${p}.level`, 'Unknown requirement level.');
      if (!['read', 'write'].includes(r.access)) err('invalid_item', `${p}.access`, 'access must be read or write.');
      if (r.status === 'mapped' && !r.capability) err('invalid_item', `${p}.status`, 'A mapped requirement needs a capability.');
      for (const field of ['purpose', 'enables', 'when_missing']) {
        if (typeof r[field] === 'string') for (const code of scanInjection(r[field])) err('prompt_injection', `${p}.${field}`, `Requirement text contains a scope-changing directive (${code}).`);
      }
    });
    for (const x of Array.isArray(rq.rejected) ? rq.rejected : []) warn('requirement_field_dropped', 'requirements.rejected', `Dropped ${x.field || x.code} from requirement ${x.requirement}: imported requirements cannot carry execution scope.`);
  }
  const ex = doc.execution;
  if (ex !== undefined) {
    if (!isObject(ex) || !Array.isArray(ex.steps)) { err('invalid_layer', 'execution', 'execution.steps must be an array.'); return; }
    const reqIds = new Set(rq && Array.isArray(rq.items) ? rq.items.map((r) => r.id) : []);
    ex.steps.forEach((st, i) => {
      const p = `execution.steps[${i}]`;
      if (!isObject(st) || typeof st.text !== 'string') { err('invalid_item', p, 'Step needs text.'); return; }
      for (const id of st.requirement_ids || []) if (!reqIds.has(id)) err('invalid_item', `${p}.requirement_ids`, `Unknown requirement id ${id}.`);
      if (!(st.requirement_ids || []).length && EXECUTION_HINT.test(st.text)) err('unexecutable_instruction', `${p}.text`, 'Step asks to run a script or tool that is not mapped to a requirement.');
      for (const code of scanInjection(st.text)) err('prompt_injection', p, `Execution step contains a scope-changing directive (${code}).`);
    });
  }
}

module.exports = { validateNativeSkill, scanInjection, INJECTION_PATTERNS };
