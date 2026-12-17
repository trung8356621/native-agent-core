'use strict';

/**
 * Electron is optional. This file shows the host wiring without launching Electron.
 * A real app passes `safeStorage` from the Electron main process.
 */
const { createSafeStorageCredentialStore } = require('../..');

const memory = new Map();
const fakeSafeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (value) => Buffer.from(String(value), 'utf8'),
  decryptString: (buffer) => Buffer.from(buffer).toString('utf8'),
};

const store = createSafeStorageCredentialStore({
  appId: 'example-electron',
  directory: require('node:path').join(__dirname, '.workspace'),
  safeStorage: fakeSafeStorage,
});

store.set('demo', 'local-only');
memory.set('stored', store.get('demo') === 'local-only');
process.stdout.write('credentialRoundTrip=' + memory.get('stored') + '\n');
