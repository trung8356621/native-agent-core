'use strict';

/**
 * Electron adapter helpers. This module does not import Electron.
 * The host passes `safeStorage` from the Electron main process.
 */
function createSafeStorageCredentialStore({ appId, directory, safeStorage, fs = require('node:fs'), path = require('node:path') }) {
  if (!appId) throw new Error('appId is required');
  if (!safeStorage || typeof safeStorage.encryptString !== 'function') throw new Error('safeStorage is required');
  const root = path.join(directory, appId);
  fs.mkdirSync(root, { recursive: true });
  const fileFor = (name) => path.join(root, `${String(name).replace(/[^A-Za-z0-9._-]/g, '_')}.bin`);
  return {
    appId,
    has(name) { return fs.existsSync(fileFor(name)); },
    set(name, value) {
      const file = fileFor(name);
      if (value == null || value === '') { if (fs.existsSync(file)) fs.unlinkSync(file); return; }
      if (!safeStorage.isEncryptionAvailable()) throw new Error('OS encryption is not available; credential not saved.');
      fs.writeFileSync(file, safeStorage.encryptString(String(value)));
    },
    get(name) {
      const file = fileFor(name);
      if (!fs.existsSync(file)) return null;
      return safeStorage.decryptString(fs.readFileSync(file));
    },
  };
}

module.exports = { createSafeStorageCredentialStore };
