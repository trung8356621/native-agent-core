'use strict';

/**
 * Credentials that would switch a native runtime from the user's own sign-in to a paid API path,
 * or hand it a provider credential. They are never passed to the child process.
 */
const BLOCKED_ENV = [
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'VERTEX_AI_PROJECT',
  'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_API_KEY',
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN',
];

function filteredEnv(source = process.env, extraBlocked = []) {
  const env = {};
  const blocked = new Set([...BLOCKED_ENV, ...(Array.isArray(extraBlocked) ? extraBlocked : [])].map((k) => String(k).toUpperCase()));
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (blocked.has(key.toUpperCase())) continue;
    env[key] = value;
  }
  return env;
}

module.exports = { BLOCKED_ENV, filteredEnv };
