'use strict';

/**
 * Provider discovery and GUI-style sign-in with a simulated provider (no account, no network).
 * A real host renders the events: method choice, "open browser", device code, waiting, done.
 *
 *   node examples/provider-auth/index.js
 */
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { createProviderAuth, mockAuthAdapter, errorInfo } = require('../..');

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nac-auth-example-'));
  const auth = createProviderAuth({
    runtimeDir: dir,
    adapters: [mockAuthAdapter({ providerId: 'demo-provider', displayName: 'Demo provider', home: path.join(dir, 'demo') })],
    // Electron: (url) => shell.openExternal(url). Only validated https URLs on the provider allowlist arrive here.
    openExternal: (url) => console.log(`  [host] open browser: ${new URL(url).origin}…`),
  });
  auth.on('auth', (e) => {
    if (e.type === 'auth.device_code_required') console.log(`  ${e.type}: show code ${e.userCode} and a button for ${e.display}`);
    else console.log(`  ${e.type}${e.error ? ` (${e.error.code})` : ''}`);
  });

  const before = await auth.getProviderHealth('demo-provider');
  console.log('installation:', before.installation.status, before.installation.version, '| auth:', before.authentication.status, '| availability:', before.availability.status, '| security:', before.security.status);

  const methods = await auth.getAuthMethods('demo-provider');
  console.log('methods:', methods.map((m) => `${m.id} (${m.kind}, ${m.support})`).join(', '));

  const login = auth.beginLogin('demo-provider', { methodId: 'device', timeoutMs: 60000 });
  const result = await login.result;
  console.log('signed in as', result.status.account.display);

  console.log('models:', (await auth.listModels('demo-provider')).models.map((m) => m.id).join(', '));
  try {
    await auth.logout('demo-provider', { scope: 'global' });
  } catch (err) {
    console.log('global logout needs confirmation:', errorInfo(err).code);
  }
  await auth.shutdown();
  fs.rmSync(dir, { recursive: true, force: true });
}

main().catch((err) => { console.error(errorInfo(err)); process.exit(1); });
