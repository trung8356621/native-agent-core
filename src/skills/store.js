'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { skillError } = require('./errors');
const { clone, stableStringify, isInside } = require('./util');

const SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

function assertKey(key) {
  const k = String(key || '');
  const segments = k.split('/');
  if (!k || segments.some((s) => !SEGMENT.test(s) || s === '..' || s.endsWith('.tmp'))) {
    throw skillError('STORAGE_ERROR', `Invalid storage key: ${k.slice(0, 120)}`);
  }
  return segments;
}

function assertPrefix(prefix) {
  const p = String(prefix || '');
  if (!p) return [];
  return assertKey(p.replace(/\/$/, ''));
}

/**
 * Skill storage contract (all methods async, values JSON serializable):
 *   get(key) -> value | null
 *   put(key, value, { ifAbsent }) -> void   (ifAbsent: fail with STORAGE_CONFLICT when a different value exists)
 *   delete(key) -> boolean
 *   list(prefix) -> string[] (keys under prefix, sorted)
 * Hosts can implement it over a database or an HTTP API.
 */
function createInMemorySkillStore() {
  const data = new Map();
  return {
    kind: 'memory',
    async get(key) {
      assertKey(key);
      return data.has(key) ? clone(data.get(key)) : null;
    },
    async put(key, value, options = {}) {
      assertKey(key);
      const serialized = stableStringify(value);
      if (options.ifAbsent && data.has(key)) {
        if (stableStringify(data.get(key)) === serialized) return;
        throw skillError('STORAGE_CONFLICT', `Immutable record already exists: ${key}`);
      }
      data.set(key, JSON.parse(JSON.stringify(value)));
    },
    async delete(key) {
      assertKey(key);
      return data.delete(key);
    },
    async list(prefix = '') {
      const segs = assertPrefix(prefix);
      const p = segs.length ? `${segs.join('/')}/` : '';
      return [...data.keys()].filter((k) => k.startsWith(p)).sort();
    },
  };
}

function fsyncDir(dir) {
  try {
    const fd = fs.openSync(dir, 'r');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  } catch { /* not supported on every platform (e.g. Windows directories) */ }
}

function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(from, to); return; } catch (err) {
      if (attempt >= 5 || !['EPERM', 'EBUSY', 'EACCES'].includes(err.code)) throw err;
      const until = Date.now() + 20 * (attempt + 1);
      while (Date.now() < until) { /* brief spin; Windows may hold a handle for a moment */ }
    }
  }
}

/**
 * JSON files under `root`. Writes go to a temporary file, are fsynced, then renamed into place,
 * so a crash leaves either the old record or the new one, never a torn file. Immutable records
 * use a hard link to create-if-absent atomically.
 */
function createFileSystemSkillStore({ root } = {}) {
  if (!root) throw skillError('STORAGE_ERROR', 'FileSystemSkillStore needs a root directory.');
  const base = path.resolve(String(root));
  fs.mkdirSync(base, { recursive: true });
  const fileFor = (key) => {
    const segs = assertKey(key);
    const file = path.join(base, ...segs) + '.json';
    if (!isInside(base, file)) throw skillError('PATH_UNSAFE', 'Storage key escapes the store root.');
    return file;
  };
  const readFile = (file) => {
    let text;
    try { text = fs.readFileSync(file, 'utf8'); } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw skillError('STORAGE_ERROR', `Cannot read skill store record (${err.code}).`);
    }
    try { return JSON.parse(text); } catch { throw skillError('STORAGE_ERROR', `Skill store record is corrupt: ${path.relative(base, file)}`); }
  };
  const writeTemp = (file, serialized) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeSync(fd, serialized);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    return tmp;
  };
  return {
    kind: 'filesystem',
    root: base,
    async get(key) { return readFile(fileFor(key)); },
    async put(key, value, options = {}) {
      const file = fileFor(key);
      const serialized = JSON.stringify(value, null, 2);
      const tmp = writeTemp(file, serialized);
      try {
        if (options.ifAbsent) {
          try {
            fs.linkSync(tmp, file);
          } catch (err) {
            if (err.code !== 'EEXIST') throw err;
            const existing = readFile(file);
            if (stableStringify(existing) !== stableStringify(JSON.parse(serialized))) {
              throw skillError('STORAGE_CONFLICT', `Immutable record already exists: ${key}`);
            }
          }
          fs.unlinkSync(tmp);
        } else {
          renameWithRetry(tmp, file);
        }
        fsyncDir(path.dirname(file));
      } catch (err) {
        try { fs.unlinkSync(tmp); } catch { /* already moved */ }
        if (err && err.name === 'SkillError') throw err;
        throw skillError('STORAGE_ERROR', `Cannot write skill store record (${err && err.code ? err.code : 'error'}).`);
      }
    },
    async delete(key) {
      const file = fileFor(key);
      try { fs.unlinkSync(file); return true; } catch (err) { if (err.code === 'ENOENT') return false; throw skillError('STORAGE_ERROR', `Cannot delete record (${err.code}).`); }
    },
    async list(prefix = '') {
      const segs = assertPrefix(prefix);
      const dir = path.join(base, ...segs);
      const out = [];
      const walk = (d, keyPrefix) => {
        let entries;
        try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          if (e.name.startsWith('.')) continue;
          if (e.isSymbolicLink()) continue;
          if (e.isDirectory()) walk(path.join(d, e.name), `${keyPrefix}${e.name}/`);
          else if (e.isFile() && e.name.endsWith('.json')) out.push(`${keyPrefix}${e.name.slice(0, -5)}`);
        }
      };
      walk(dir, segs.length ? `${segs.join('/')}/` : '');
      return out.sort();
    },
  };
}

/** Scope a store to `apps/<appId>/ns/<namespace>/`. Every key the Skill Engine uses goes through this. */
function scopeStore(store, { appId, namespace = 'default' } = {}) {
  if (!store || typeof store.get !== 'function' || typeof store.put !== 'function' || typeof store.list !== 'function' || typeof store.delete !== 'function') {
    throw skillError('STORAGE_ERROR', 'Skill storage must implement get, put, delete and list.');
  }
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(String(appId || ''))) throw skillError('STORAGE_ERROR', 'appId must be a short lowercase slug.');
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(String(namespace || ''))) throw skillError('STORAGE_ERROR', 'namespace must be a short lowercase slug.');
  const prefix = `apps/${appId}/ns/${namespace}`;
  const k = (key) => `${prefix}/${key}`;
  return {
    appId,
    namespace,
    get: (key) => store.get(k(key)),
    put: (key, value, options) => store.put(k(key), value, options),
    delete: (key) => store.delete(k(key)),
    async list(p = '') {
      const keys = await store.list(p ? k(p) : prefix);
      return keys.map((key) => key.slice(prefix.length + 1));
    },
  };
}

module.exports = { createInMemorySkillStore, createFileSystemSkillStore, scopeStore };
