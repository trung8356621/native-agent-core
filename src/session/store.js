'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { NativeAgentError } = require('../auth/errors');

/**
 * Durable session identities (never prompts, answers or credentials).
 *
 * Store contract (sync or async methods both work):
 *   get(id) -> record | null
 *   save(record) -> record
 *   delete(id) -> boolean
 *   list({ appId }) -> record[]
 */
function createMemorySessionStore() {
  const records = new Map();
  const copy = (r) => JSON.parse(JSON.stringify(r));
  return {
    get: (id) => (records.has(id) ? copy(records.get(id)) : null),
    save(record) { records.set(record.id, copy(record)); return record; },
    delete: (id) => records.delete(id),
    list: ({ appId } = {}) => [...records.values()].filter((r) => !appId || r.appId === appId).map(copy),
  };
}

/**
 * JSON file store with atomic replace, for one application process. A file that cannot be read as a session
 * store is an error: it is never treated as empty and never overwritten.
 */
function createJsonFileSessionStore(file) {
  if (!file || !path.isAbsolute(file)) throw new NativeAgentError('invalid_config', 'The session store file must be an absolute path.');
  const read = () => {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return [];
      throw new NativeAgentError('storage_error', `The session store could not be read (${err.code || 'unknown'}).`, { cause: err });
    }
    try {
      const data = JSON.parse(raw);
      if (data.version !== 1 || !Array.isArray(data.sessions) || !data.sessions.every((r) => r && typeof r.id === 'string')) throw new Error('unexpected shape');
      return data.sessions;
    } catch (err) {
      throw new NativeAgentError('storage_error', 'The session store file is damaged or has an unknown version. It was left unchanged.', { cause: err });
    }
  };
  const write = (sessions) => {
    const tmp = `${file}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(tmp, `${JSON.stringify({ version: 1, sessions }, null, 2)}\n`, { mode: 0o600 });
      replaceFile(tmp, file);
    } catch (err) {
      try { fs.rmSync(tmp, { force: true }); } catch { /* temporary file */ }
      throw new NativeAgentError('storage_error', `The session store could not be written (${err.code || 'unknown'}).`, { cause: err });
    }
  };
  return {
    get: (id) => read().find((r) => r.id === id) || null,
    save(record) {
      const sessions = read();
      const at = sessions.findIndex((r) => r.id === record.id);
      if (at >= 0) sessions[at] = record;
      else sessions.push(record);
      write(sessions);
      return record;
    },
    delete(id) {
      const sessions = read();
      const next = sessions.filter((r) => r.id !== id);
      if (next.length === sessions.length) return false;
      write(next);
      return true;
    },
    list: ({ appId } = {}) => read().filter((r) => !appId || r.appId === appId),
  };
}

/** Windows refuses a rename for a moment while a scanner holds the target. */
function replaceFile(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err) {
      if (attempt >= 5 || !['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
    }
  }
}

module.exports = { createMemorySessionStore, createJsonFileSessionStore };
