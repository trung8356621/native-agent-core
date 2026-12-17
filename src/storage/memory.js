'use strict';

const crypto = require('node:crypto');

function assertAppId(appId) {
  if (typeof appId !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(appId)) {
    const err = new Error('appId is required and must be a short slug.');
    err.kind = 'unsupported';
    throw err;
  }
}

/** In-memory stores namespaced by appId. Nothing is shared across app instances. */
function createMemoryStorage(appId) {
  assertAppId(appId);
  const settings = new Map();
  const secrets = new Map();
  const sessions = new Map();
  const conversations = new Map();
  return {
    appId,
    settings: {
      get: () => ({ ...(settings.get(appId) || {}) }),
      update(patch) {
        const next = { ...(settings.get(appId) || {}), ...(patch || {}) };
        settings.set(appId, next);
        return { ...next };
      },
    },
    credentials: {
      get(name) { return secrets.get(`${appId}:${name}`) || null; },
      set(name, value) {
        if (value == null || value === '') secrets.delete(`${appId}:${name}`);
        else secrets.set(`${appId}:${name}`, String(value));
      },
      has(name) { return secrets.has(`${appId}:${name}`); },
    },
    sessions: {
      get: (id) => sessions.get(`${appId}:${id}`) || null,
      save(record) { sessions.set(`${appId}:${record.id}`, { ...record, appId }); return record; },
      delete: (id) => sessions.delete(`${appId}:${id}`),
    },
    conversations: {
      create(meta = {}) {
        const id = crypto.randomUUID();
        const conv = { id, appId, messages: [], ...meta, createdAt: new Date().toISOString() };
        conversations.set(`${appId}:${id}`, conv);
        return conv;
      },
      get: (id) => conversations.get(`${appId}:${id}`) || null,
      save(conv) { conversations.set(`${appId}:${conv.id}`, conv); return conv; },
    },
  };
}

function createConsoleLogger({ redact = defaultRedact } = {}) {
  return {
    info: (msg, extra) => console.error(redact(String(msg)), extra ? redact(safe(extra)) : ''),
    warn: (msg, extra) => console.error(redact(String(msg)), extra ? redact(safe(extra)) : ''),
    error: (msg, extra) => console.error(redact(String(msg)), extra ? redact(safe(extra)) : ''),
  };
}

function safe(value) {
  try { return JSON.stringify(value); } catch { return '[unserializable]'; }
}

function defaultRedact(text) {
  return String(text)
    .replace(/(authorization|token|secret|password|api[_-]?key|cookie)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._\-]+/g, 'Bearer [redacted]');
}

module.exports = { createMemoryStorage, createConsoleLogger, defaultRedact, assertAppId };
