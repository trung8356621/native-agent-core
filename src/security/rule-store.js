'use strict';

/**
 * Persistent permission rules owned by the application (never by the provider). A rule is scoped
 * by application, user, operation and one resource. Provider-native "Always allow" is never used.
 *
 * Store contract (sync or async methods both work):
 *   list({ appId, userId }) -> Rule[]
 *   add(rule) -> Rule
 *   remove(id) -> boolean
 * Rule: { id, appId, userId, operation, resourceType, resource, effect: 'allow'|'exclude', createdAt }
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function validRule(rule) {
  return rule && typeof rule === 'object'
    && typeof rule.appId === 'string' && rule.appId
    && typeof rule.userId === 'string' && rule.userId
    && typeof rule.operation === 'string' && rule.operation
    && typeof rule.resource === 'string' && rule.resource
    && (rule.effect === 'allow' || rule.effect === 'exclude');
}

function normalize(rule) {
  if (!validRule(rule)) throw new Error('invalid permission rule');
  return {
    id: rule.id || crypto.randomUUID(),
    appId: rule.appId,
    userId: rule.userId,
    operation: rule.operation,
    resourceType: rule.resourceType || 'path',
    resource: rule.resource,
    effect: rule.effect,
    createdAt: rule.createdAt || new Date().toISOString(),
  };
}

function createMemoryRuleStore(initial = []) {
  const rules = initial.map(normalize);
  return {
    list({ appId, userId } = {}) {
      return rules.filter((r) => (!appId || r.appId === appId) && (!userId || r.userId === userId)).map((r) => ({ ...r }));
    },
    add(rule) {
      const r = normalize(rule);
      const same = rules.findIndex((x) => x.appId === r.appId && x.userId === r.userId && x.operation === r.operation && x.resource === r.resource);
      if (same >= 0) rules.splice(same, 1);
      rules.push(r);
      return { ...r };
    },
    remove(id) {
      const i = rules.findIndex((r) => r.id === id);
      if (i < 0) return false;
      rules.splice(i, 1);
      return true;
    },
  };
}

/** JSON file store (atomic replace). Suitable for a single process; the file holds no secrets. */
function createJsonFileRuleStore(file) {
  if (!file || !path.isAbsolute(file)) throw new Error('rule store file must be an absolute path');
  const read = () => {
    try {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(data.rules) ? data.rules.filter(validRule) : [];
    } catch { return []; }
  };
  const write = (rules) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, rules }, null, 2)}\n`);
    fs.renameSync(tmp, file);
  };
  return {
    list({ appId, userId } = {}) {
      return read().filter((r) => (!appId || r.appId === appId) && (!userId || r.userId === userId));
    },
    add(rule) {
      const r = normalize(rule);
      const rules = read().filter((x) => !(x.appId === r.appId && x.userId === r.userId && x.operation === r.operation && x.resource === r.resource));
      rules.push(r);
      write(rules);
      return r;
    },
    remove(id) {
      const rules = read();
      const next = rules.filter((r) => r.id !== id);
      if (next.length === rules.length) return false;
      write(next);
      return true;
    },
  };
}

module.exports = { createMemoryRuleStore, createJsonFileRuleStore, validRule };
