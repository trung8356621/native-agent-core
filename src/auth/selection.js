'use strict';

const { NativeAgentError } = require('./errors');
const { AUTHENTICATION, AVAILABILITY, INSTALLATION } = require('./states');

/**
 * Provider preferences kept by the host (Phase G). The library stores nothing itself: `store` is any object with
 * `get()` / `set(value)` (sync or async). Shape: `{ defaultProvider, models: { [providerId]: modelId }, lastSuccessful }`.
 */
function createProviderPreferences(store) {
  if (!store || typeof store.get !== 'function' || typeof store.set !== 'function') throw new NativeAgentError('invalid_config', 'A store with get() and set() is required.');
  const read = async () => sanitize(await store.get());
  const write = async (next) => { const clean = sanitize(next); await store.set(clean); return clean; };
  return {
    get: read,
    async setDefaultProvider(providerId) { const p = await read(); return write({ ...p, defaultProvider: id(providerId) }); },
    async setDefaultModel(providerId, model) { const p = await read(); return write({ ...p, models: { ...p.models, [id(providerId)]: model ? String(model).slice(0, 128) : null } }); },
    async recordSuccess(providerId, model = null) { const p = await read(); return write({ ...p, lastSuccessful: { providerId: id(providerId), model: model ? String(model).slice(0, 128) : null, at: new Date().toISOString() } }); },
  };
}

function id(value) {
  const s = String(value || '').trim();
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(s)) throw new NativeAgentError('invalid_config', `Invalid provider id: ${value}`);
  return s;
}

function sanitize(raw) {
  const v = raw && typeof raw === 'object' ? raw : {};
  const models = {};
  for (const [k, m] of Object.entries(v.models && typeof v.models === 'object' ? v.models : {})) {
    if (/^[a-z0-9][a-z0-9-]{0,63}$/.test(k) && (m === null || typeof m === 'string')) models[k] = m ? m.slice(0, 128) : null;
  }
  return {
    defaultProvider: typeof v.defaultProvider === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(v.defaultProvider) ? v.defaultProvider : null,
    models,
    lastSuccessful: v.lastSuccessful && typeof v.lastSuccessful === 'object' && typeof v.lastSuccessful.providerId === 'string' ? {
      providerId: v.lastSuccessful.providerId, model: typeof v.lastSuccessful.model === 'string' ? v.lastSuccessful.model : null, at: typeof v.lastSuccessful.at === 'string' ? v.lastSuccessful.at : null,
    } : null,
  };
}

/** Why a provider state cannot run a task now, or null. */
function blocker(state) {
  if (!state) return { code: 'provider_unavailable', reason: 'unknown_provider' };
  if (state.error) return { code: state.error.code || 'provider_unavailable', reason: 'health_error' };
  if (state.installation && state.installation.status === INSTALLATION.NOT_INSTALLED) return { code: 'not_installed', reason: 'not_installed' };
  if (state.installation && state.installation.status === INSTALLATION.INCOMPATIBLE) return { code: 'incompatible_version', reason: 'incompatible' };
  if (state.security && state.security.status === 'blocked') return { code: 'security_blocked', reason: state.security.reason || 'blocked' };
  const auth = state.authentication || {};
  if (auth.required !== false && auth.status === AUTHENTICATION.EXPIRED) return { code: 'auth_expired', reason: 'expired' };
  if (auth.required !== false && auth.status !== AUTHENTICATION.AUTHENTICATED) return { code: 'auth_required', reason: auth.status || 'unknown' };
  const av = state.availability || {};
  if (av.status === AVAILABILITY.QUOTA_EXHAUSTED) return { code: 'quota_exhausted', reason: av.reason || 'quota', resetAt: av.resetAt || null };
  if (av.status === AVAILABILITY.RATE_LIMITED) return { code: 'rate_limited', reason: 'rate_limited' };
  if (av.status === AVAILABILITY.OFFLINE) return { code: 'offline', reason: 'offline' };
  if (av.status === AVAILABILITY.UNAVAILABLE) return { code: 'provider_unavailable', reason: av.reason || 'unavailable' };
  return null;
}

/**
 * Chooses the provider for one task from an explicit request. Generic task contract:
 *   `{ providerId?, model?, candidates?: string[], allowFallback?: false }`
 * - With `providerId`: that provider or an error (no substitution).
 * - Without: the preferences' default provider.
 * - `candidates` + `allowFallback: true`: the first usable candidate, in the caller's order. This is the only
 *   fallback; it is never automatic, never retries a turn that already ran, and the result says what was skipped.
 */
function resolveProviderPreference({ request = {}, preferences = {}, states = [] } = {}) {
  const byId = new Map(states.filter(Boolean).map((s) => [s.providerId, s]));
  const prefs = sanitize(preferences);
  const first = request.providerId || prefs.defaultProvider;
  const order = request.allowFallback === true && Array.isArray(request.candidates) && request.candidates.length
    ? [...new Set([first, ...request.candidates].filter(Boolean))]
    : [first].filter(Boolean);
  if (!order.length) throw new NativeAgentError('provider_unavailable', 'No provider selected and no default provider configured.');
  const skipped = [];
  for (const pid of order) {
    const b = blocker(byId.get(pid));
    if (!b) {
      return { providerId: pid, model: (pid === first && request.model) || prefs.models[pid] || null, fallback: pid !== first, skipped };
    }
    skipped.push({ providerId: pid, ...b });
  }
  const top = skipped[0];
  throw new NativeAgentError(top.code, `Provider ${top.providerId} cannot run this task (${top.reason}).`, { details: { skipped } });
}

module.exports = { createProviderPreferences, resolveProviderPreference, providerBlocker: blocker };
