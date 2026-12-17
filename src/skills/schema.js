'use strict';

const NATIVE_SKILL_SCHEMA_VERSION = '1.0';
const PORTING_TEMPLATE_VERSION = '1.1.0';
const ENGINE_VERSION = '0.2.0';

const ITEM_ID = '^[a-z0-9][a-z0-9._-]{0,79}$';

/**
 * JSON Schema (draft 2020-12) for a Native Skill version. Exported for hosts that validate with
 * their own tooling. The library validator in validator.js enforces the same contract plus
 * semantic checks (capabilities, provenance, permissions, injection) that JSON Schema cannot.
 */
const NATIVE_SKILL_JSON_SCHEMA = Object.freeze({
  $schema: 'https://json-schema.org/draft/2020-12/schema',
  $id: 'https://github.com/trung8356621/native-agent-core/schemas/native-skill-1.0.json',
  title: 'Native Skill',
  type: 'object',
  required: ['schema_version', 'id', 'name', 'description', 'source', 'native_version', 'knowledge', 'instructions', 'decision_rules',
    'required_capabilities', 'optional_capabilities', 'capability_mappings', 'input_schema', 'output_schema', 'references',
    'limitations', 'compatibility', 'provenance'],
  additionalProperties: false,
  properties: {
    schema_version: { const: NATIVE_SKILL_SCHEMA_VERSION },
    id: { type: 'string', pattern: '^[a-z0-9][a-z0-9-]{0,127}$' },
    name: { type: 'string', minLength: 1, maxLength: 200 },
    description: { type: 'string', maxLength: 2000 },
    category: { type: ['string', 'null'], maxLength: 100 },
    tags: { type: 'array', items: { type: 'string', maxLength: 60 }, maxItems: 30 },
    source: {
      type: 'object',
      required: ['kind', 'repository', 'commit_sha', 'path', 'content_hash', 'license'],
      properties: {
        kind: { enum: ['github', 'local'] },
        repository: { type: ['string', 'null'] },
        ref: { type: ['string', 'null'] },
        commit_sha: { type: ['string', 'null'] },
        path: { type: 'string' },
        entry: { type: 'string' },
        content_hash: { type: 'string' },
        manifest_hash: { type: 'string' },
        snapshot_id: { type: 'string' },
        license: { type: ['string', 'null'] },
        authors: { type: 'array', items: { type: 'string' } },
      },
    },
    native_version: { type: 'string', pattern: '^[1-9][0-9]*$' },
    knowledge: {
      type: 'array', maxItems: 300,
      items: { type: 'object', required: ['id', 'title', 'content'], properties: { id: { type: 'string', pattern: ITEM_ID }, title: { type: 'string' }, content: { type: 'string', maxLength: 20000 }, source_refs: { type: 'array', items: { type: 'string' } }, mandatory: { type: 'boolean' } } },
    },
    instructions: {
      type: 'array', maxItems: 300,
      items: { type: 'object', required: ['id', 'text'], properties: { id: { type: 'string', pattern: ITEM_ID }, order: { type: 'integer' }, text: { type: 'string', maxLength: 8000 }, capability_ids: { type: 'array', items: { type: 'string' } }, mandatory: { type: 'boolean' }, source_refs: { type: 'array', items: { type: 'string' } } } },
    },
    decision_rules: {
      type: 'array', maxItems: 300,
      items: { type: 'object', required: ['id', 'condition', 'action'], properties: { id: { type: 'string', pattern: ITEM_ID }, condition: { type: 'string', maxLength: 4000 }, action: { type: 'string', maxLength: 4000 }, mandatory: { type: 'boolean' }, source_refs: { type: 'array', items: { type: 'string' } } } },
    },
    required_capabilities: { type: 'array', items: { type: 'string' } },
    optional_capabilities: { type: 'array', items: { type: 'string' } },
    capability_mappings: { type: 'array', items: { type: 'object', required: ['requirement_id', 'status'] } },
    input_schema: { type: 'object' },
    output_schema: { type: 'object' },
    references: {
      type: 'array', maxItems: 200,
      items: { type: 'object', required: ['id', 'path', 'content_hash'], properties: { id: { type: 'string', pattern: ITEM_ID }, path: { type: 'string' }, title: { type: 'string' }, content_hash: { type: 'string' }, load: { enum: ['always', 'on_demand'] }, content: { type: 'string' }, size: { type: 'integer' } } },
    },
    limitations: { type: 'array', items: { type: 'string', maxLength: 2000 } },
    changes: { type: 'array', items: { type: 'object', required: ['type', 'description'], properties: { type: { enum: ['rewritten', 'removed', 'added', 'meaning_changed', 'substituted'] }, description: { type: 'string' }, source_ref: { type: ['string', 'null'] } } } },
    coverage: { type: 'array', items: { type: 'object', required: ['item', 'status'], properties: { item: { type: 'string' }, status: { enum: ['covered', 'partial', 'dropped'] }, note: { type: 'string' } } } },
    analysis: { type: 'object' },
    compatibility: { type: 'object' },
    provenance: {
      type: 'object',
      required: ['source_commit', 'native_version', 'porting_template_version', 'ported_at', 'capability_fingerprint'],
      properties: {
        source_commit: { type: ['string', 'null'] },
        source_manifest_hash: { type: 'string' },
        source_content_hash: { type: 'string' },
        native_version: { type: 'string' },
        parent_version: { type: ['string', 'null'] },
        provider: { type: ['string', 'null'] },
        model: { type: ['string', 'null'] },
        porting_template_version: { type: 'string' },
        engine_version: { type: 'string' },
        ported_at: { type: 'string' },
        capability_fingerprint: { type: 'string' },
        job_id: { type: ['string', 'null'] },
        validation: { type: 'object' },
      },
    },
  },
});

/** Shape requested from the porting agent. Library fields (source, provenance, references, compatibility) are filled by the library. */
const PORT_OUTPUT_CONTRACT = Object.freeze({
  analysis: { goal: 'string', expertise: ['string'], methodology: ['string'], steps: ['string'], assumptions: ['string'] },
  name: 'string',
  description: 'string',
  category: 'string|null',
  tags: ['string'],
  knowledge: [{ id: 'kebab-id', title: 'string', content: 'string', source_refs: ['source path'], mandatory: 'boolean' }],
  instructions: [{ id: 'kebab-id', order: 1, text: 'string', capability_ids: ['registered capability id'], mandatory: 'boolean', source_refs: ['source path'] }],
  decision_rules: [{ id: 'kebab-id', condition: 'string', action: 'string', mandatory: 'boolean', source_refs: ['source path'] }],
  capability_mappings: [{ requirement_id: 'requirement id from the request', capability_id: 'registered capability id or null', status: 'compatible|partial|unsupported|requires_review', handling: 'use_capability|substitute|knowledge_only|omit_optional|manual_review|unsupported', reason: 'string' }],
  input_schema: { type: 'object', properties: {} },
  output_schema: { type: 'object', properties: {} },
  limitations: ['string'],
  changes: [{ type: 'rewritten|removed|added|meaning_changed|substituted', description: 'string', source_ref: 'source path|null' }],
  coverage: [{ item: 'upstream section or requirement', status: 'covered|partial|dropped', note: 'string' }],
});

module.exports = {
  NATIVE_SKILL_SCHEMA_VERSION,
  PORTING_TEMPLATE_VERSION,
  ENGINE_VERSION,
  NATIVE_SKILL_JSON_SCHEMA,
  PORT_OUTPUT_CONTRACT,
  ITEM_ID_PATTERN: new RegExp(ITEM_ID),
};
