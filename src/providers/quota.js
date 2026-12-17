'use strict';

// Shared Provider quota state (B-KF-20 detector + per-Provider/Model hold). No Provider call is ever made here.

/**
 * B-KF-20: some Providers (Antigravity) end a normal turn with a quota/limit notice as plain assistant text. Detect it
 * before the business parser so it is never reported as a format error. Only short replies with no result fence are
 * checked, so a real survey answer (always a fenced block) is never mistaken for a quota notice.
 */
const QUOTA_NOTICE = /\b(?:(?:individual|daily|weekly|monthly|usage|request|account)\s+)?(?:quota|usage limit|rate limit)\s+(?:has been\s+)?(?:reached|exceeded|exhausted)\b|\bout of quota\b|\bupgrade your (?:subscription|plan) to increase your limits\b/i;
function providerQuotaNotice(text, at = new Date()) {
  const raw = String(text || '').trim();
  if (!raw || raw.length > 1500 || /```|^\s*[{[]/.test(raw) || !QUOTA_NOTICE.test(raw)) return null;
  const reset = /\bresets?\s+in\s+((?:\d+\s*d\s*)?(?:\d+\s*h\s*)?(?:\d+\s*m\s*)?(?:\d+\s*s)?)/i.exec(raw);
  let resetInMs = null;
  if (reset && reset[1].trim()) {
    const part = (unit) => { const m = new RegExp(`(\\d+)\\s*${unit}`, 'i').exec(reset[1]); return m ? Number(m[1]) : 0; };
    resetInMs = (((part('d') * 24 + part('h')) * 60 + part('m')) * 60 + part('s')) * 1000;
  }
  const base = at instanceof Date ? at.getTime() : Date.parse(at);
  return {
    notice: raw.replace(/^[^\w]+/u, '').slice(0, 300),
    reset_in: reset && reset[1].trim() ? reset[1].trim() : null,
    reset_at: resetInMs != null && Number.isFinite(base) ? new Date(base + resetInMs).toISOString() : null,
  };
}

/** A hold without a Provider-reported reset time never lasts forever: it lifts after this window (or on manual refresh). */
const QUOTA_FALLBACK_HOLD_MS = 60 * 60 * 1000;
const ID = /^[a-z0-9-]{1,64}$/;

/**
 * Settings shape: { [providerId]: [{ scope: 'model'|'provider', model, modelName, notice, reset_at, reset_estimated,
 * detected_at }] }. Scope is the Model that received the notice; 'provider' only when the Model is unknown. Account
 * is not reported by the runtimes, so a login/plan change is handled by the manual refresh.
 */
function sanitizeProviderQuota(input) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const [id, list] of Object.entries(input)) {
    if (!ID.test(id) || !Array.isArray(list)) continue;
    const rows = [];
    for (const e of list.slice(0, 50)) {
      if (!e || typeof e !== 'object' || !Number.isFinite(Date.parse(e.reset_at))) continue;
      const scope = e.scope === 'provider' ? 'provider' : 'model';
      const model = typeof e.model === 'string' && e.model.trim() ? e.model.trim().slice(0, 128) : null;
      if (scope === 'model' && !model) continue;
      rows.push({
        scope, model: scope === 'model' ? model : null,
        modelName: typeof e.modelName === 'string' ? e.modelName.slice(0, 128) : null,
        notice: typeof e.notice === 'string' ? e.notice.slice(0, 300) : null,
        reset_at: new Date(Date.parse(e.reset_at)).toISOString(),
        reset_estimated: e.reset_estimated === true,
        // Model the caller asked for (null = Provider default): matches again after a restart, before any session.
        selection: typeof e.selection === 'string' && e.selection.trim() ? e.selection.trim().slice(0, 128) : null,
        detected_at: Number.isFinite(Date.parse(e.detected_at)) ? new Date(Date.parse(e.detected_at)).toISOString() : null,
      });
    }
    if (rows.length) out[id] = rows;
  }
  return out;
}

/** Holds still in force (reset_at in the future); expired ones are simply ignored — no Provider check. */
function activeQuota(all, providerId, now = Date.now()) {
  return ((all && all[providerId]) || []).filter((e) => Date.parse(e.reset_at) > now);
}

/** The hold that blocks `model` of `providerId` (a provider-wide hold blocks every Model). */
function quotaFor(all, providerId, model, now = Date.now(), { selection } = {}) {
  return activeQuota(all, providerId, now).find((e) => e.scope === 'provider'
    || (model && e.model === model)
    || (selection === null && e.selection === null)) || null;
}

function recordQuota(all, providerId, { model = null, modelName = null, selection = null } = {}, quota, now = Date.now()) {
  const next = sanitizeProviderQuota(all);
  const scope = model ? 'model' : 'provider';
  const resetAt = quota && quota.reset_at ? quota.reset_at : new Date(now + QUOTA_FALLBACK_HOLD_MS).toISOString();
  const entry = {
    scope, model: model || null, modelName: modelName || null, notice: (quota && quota.notice) || null,
    reset_at: resetAt, reset_estimated: !(quota && quota.reset_at), detected_at: new Date(now).toISOString(),
    selection: selection || null,
  };
  const kept = activeQuota(next, providerId, now).filter((e) => !(e.scope === scope && e.model === entry.model));
  next[providerId] = [...kept, entry];
  return next;
}

function clearQuota(all, providerId, model = undefined) {
  const next = sanitizeProviderQuota(all);
  if (!next[providerId]) return next;
  next[providerId] = model === undefined ? [] : next[providerId].filter((e) => (e.model || null) !== (model || null));
  if (!next[providerId].length) delete next[providerId];
  return next;
}

function quotaMessage(providerId, e) {
  const who = e.scope === 'provider' ? `Provider ${providerId}` : `Model ${e.modelName || e.model} (${providerId})`;
  const until = e.reset_estimated ? `tạm khóa đến ${e.reset_at} (Provider không báo giờ reset; có thể Làm mới trong Settings)` : `reset lúc ${e.reset_at}`;
  return `${who} đang hết quota — ${until}. Chọn Provider/Model khác hoặc chờ reset; Desktop không tự đổi Provider/Model.`;
}

module.exports = { providerQuotaNotice, sanitizeProviderQuota, activeQuota, quotaFor, recordQuota, clearQuota, quotaMessage, QUOTA_FALLBACK_HOLD_MS };
