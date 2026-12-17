'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * Dedicated Antigravity environment for a consumer application (B-18).
 *
 * `agy acp --gemini-dir <abs> --app-data-dir <name>` (official flags) makes the runtime read its shared config
 * (`<gemini-dir>/config/config.json`, MCP config, plugins) and CLI settings (`<gemini-dir>/<name>/settings.json`)
 * from a folder owned by this app, so the personal Antigravity policies (global ALLOW grants, EAGER
 * auto-execution, non-workspace file access ALLOW) are not inherited and the personal configuration is never
 * modified. Authentication is unchanged: agy resolves it itself through the OS keyring; this app never reads,
 * copies or moves credentials, tokens or auth databases.
 *
 * This is configuration hygiene, not a security boundary: the native process still runs as the Windows user.
 */
const APP_DATA_DIR = 'native-agent';

/** Restrictive CLI settings using only documented keys (antigravity.google/docs/settings, CLI tab). */
const SETTINGS = Object.freeze({
  agentMode: '', // default mode: in "auto" mode agy reads outside the workspace without asking
  toolPermission: 'request-review', // every non-workspace action goes to session/request_permission
  allowNonWorkspaceAccess: false,
  enableTerminalSandbox: true, // no effect before Windows 11 24H2 (B-17), kept for supported systems
  artifactReviewPolicy: 'asks-for-review',
  permissions: {
    // Deny > Ask > Allow. Shell, file writes and URL access are never needed for read-only SEO analysis.
    deny: ['command(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)'],
    // B-18: the docs say an explicit ask rule outranks every mode, so every read should become
    // session/request_permission (which the Desktop policy rejects). Live 2026-12-05 on Windows 10: agy 1.5.24
    // ignored it and read files inside and outside the workspace without asking. Kept as defense in depth for
    // runtimes that honor it; it is NOT a working control on agy 1.5.24 / Windows 10.
    ask: ['read_file(*)'],
    allow: [],
  },
});

function personalGeminiDir(home = os.homedir()) {
  return path.join(home, '.gemini');
}

/**
 * Creates (or re-asserts) the dedicated environment under the app's runtime folder and returns the flags.
 * The settings file is rewritten on every spawn so an edit cannot loosen the policy between runs.
 */
function prepareAgyEnvironment(runtimeDir, { home = os.homedir(), fsImpl = fs, appDataDir = APP_DATA_DIR } = {}) {
  const geminiDir = path.resolve(runtimeDir, 'agy-env');
  const personal = path.resolve(personalGeminiDir(home));
  const rel = path.relative(personal, geminiDir);
  if (geminiDir === personal || (rel && !rel.startsWith('..') && !path.isAbsolute(rel))) {
    throw new Error('Refusing to use the personal Antigravity folder for the agent runtime.');
  }
  const dataDir = String(appDataDir || APP_DATA_DIR);
  const cliDir = path.join(geminiDir, dataDir);
  fsImpl.mkdirSync(cliDir, { recursive: true });
  fsImpl.writeFileSync(path.join(cliDir, 'settings.json'), JSON.stringify(SETTINGS, null, 2) + '\n', 'utf8');
  return { geminiDir, appDataDir: dataDir, settingsFile: path.join(cliDir, 'settings.json') };
}

module.exports = { APP_DATA_DIR, SETTINGS, prepareAgyEnvironment, personalGeminiDir };
