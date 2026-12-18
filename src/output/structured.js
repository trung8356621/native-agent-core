'use strict';

const { NativeAgentError } = require('../auth/errors');

/**
 * Structured output for consumers: pull one JSON value out of a model reply and check it against a small,
 * dependency-free subset of JSON Schema (type, required, properties, additionalProperties:false, items, enum,
 * minLength, maxLength, minItems, maxItems, minimum, maximum). Throws `invalid_structured_output` with issues.
 */
function extractJson(text) {
  const raw = String(text || '');
  const fences = [...raw.matchAll(/```(?:json|[\w.-]*json[\w.-]*)?\s*\n([\s\S]*?)```/gi)].map((m) => m[1]);
  const candidates = [...fences.reverse(), raw.trim()];
  const first = raw.search(/[[{]/);
  if (first >= 0) candidates.push(raw.slice(first, Math.max(raw.lastIndexOf('}'), raw.lastIndexOf(']')) + 1));
  for (const c of candidates) {
    if (!c || !c.trim()) continue;
    try { return { ok: true, value: JSON.parse(c) }; } catch { /* next */ }
  }
  return { ok: false };
}

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number' && Number.isInteger(v)) return 'integer';
  return typeof v;
}

function validateSchema(value, schema, at = '$', issues = []) {
  if (!schema || typeof schema !== 'object') return issues;
  const t = typeOf(value);
  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    const ok = types.some((x) => x === t || (x === 'number' && t === 'integer'));
    if (!ok) { issues.push({ path: at, message: `expected ${types.join('|')}, got ${t}` }); return issues; }
  }
  if (schema.enum && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) issues.push({ path: at, message: 'value not in enum' });
  if (t === 'string') {
    if (schema.minLength != null && value.length < schema.minLength) issues.push({ path: at, message: `shorter than ${schema.minLength}` });
    if (schema.maxLength != null && value.length > schema.maxLength) issues.push({ path: at, message: `longer than ${schema.maxLength}` });
  }
  if (t === 'number' || t === 'integer') {
    if (schema.minimum != null && value < schema.minimum) issues.push({ path: at, message: `below ${schema.minimum}` });
    if (schema.maximum != null && value > schema.maximum) issues.push({ path: at, message: `above ${schema.maximum}` });
  }
  if (t === 'array') {
    if (schema.minItems != null && value.length < schema.minItems) issues.push({ path: at, message: `fewer than ${schema.minItems} items` });
    if (schema.maxItems != null && value.length > schema.maxItems) issues.push({ path: at, message: `more than ${schema.maxItems} items` });
    if (schema.items) value.forEach((v, i) => validateSchema(v, schema.items, `${at}[${i}]`, issues));
  }
  if (t === 'object') {
    for (const key of schema.required || []) if (!(key in value)) issues.push({ path: `${at}.${key}`, message: 'required' });
    const props = schema.properties || {};
    for (const [k, v] of Object.entries(value)) {
      if (props[k]) validateSchema(v, props[k], `${at}.${k}`, issues);
      else if (schema.additionalProperties === false) issues.push({ path: `${at}.${k}`, message: 'unexpected property' });
    }
  }
  return issues.slice(0, 50);
}

/** @returns {{ value: unknown }} or throws NativeAgentError('invalid_structured_output'). */
function parseStructuredOutput(text, { schema = null } = {}) {
  const found = extractJson(text);
  if (!found.ok) throw new NativeAgentError('invalid_structured_output', 'The reply contains no JSON value.', { details: { issues: [{ path: '$', message: 'no JSON found' }] } });
  const issues = schema ? validateSchema(found.value, schema) : [];
  if (issues.length) throw new NativeAgentError('invalid_structured_output', `The reply does not match the schema (${issues.length} issue${issues.length > 1 ? 's' : ''}).`, { details: { issues } });
  return { value: found.value };
}

module.exports = { parseStructuredOutput, validateSchema, extractJson };
