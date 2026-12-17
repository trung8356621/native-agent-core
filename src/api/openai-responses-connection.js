'use strict';
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

/** Minimal OpenAI Responses client: no tools, shell, MCP or filesystem access. */
class OpenAiResponsesConnection extends EventEmitter {
  constructor({ baseUrl, apiKey, model, fetchImpl = globalThis.fetch, timeoutMs = 120000 }) {
    super(); Object.assign(this, { baseUrl: String(baseUrl || '').replace(/\/+$/, ''), apiKey, defaultModel: model, fetch: fetchImpl, timeoutMs });
    this.sessions = new Map(); this.controllers = new Map(); this.ready = false; this.info = null;
  }
  get running() { return this.ready; }
  async start() { this.ready = true; return (this.info = { name: 'OpenAI-compatible Responses API', version: 'responses-v1', authMethods: [] }); }
  stop() { for (const c of this.controllers.values()) c.abort(); this.controllers.clear(); this.ready = false; this.emit('exit'); }
  prepareSessionContext() {}
  resolvePermission() { return false; }
  options(model) { return [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: model, options: [{ value: model, name: model }] }]; }
  async newSession() { const sessionId = crypto.randomUUID(); this.sessions.set(sessionId, { model: this.defaultModel, messages: [] }); return { sessionId, configOptions: this.options(this.defaultModel) }; }
  async openSession({ sessionId }) { const s = this.sessions.get(sessionId); if (!s) throw apiError('session_not_found', 'API session is no longer available.'); return { sessionId, configOptions: this.options(s.model) }; }
  sessionConfigOptions(sessionId) { const s = this.sessions.get(sessionId); return s ? this.options(s.model) : []; }
  async setConfigOption(sessionId, configId, value) { const s = this.sessions.get(sessionId); if (!s || configId !== 'model' || !String(value || '').trim()) throw apiError('unsupported', 'Model configuration is invalid.'); s.model = String(value).trim(); return this.options(s.model); }
  async prompt(sessionId, text, options = null) {
    const s = this.sessions.get(sessionId); if (!s) throw apiError('session_not_found', 'API session is no longer available.');
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), this.timeoutMs); this.controllers.set(sessionId, controller);
    const resources = options && Array.isArray(options.resources) ? options.resources : [];
    const attached = resources.map((r) => `\n\n<attached_file name="${safeName(r.name || r.uri)}">\n${String(r.text || r.content || '')}\n</attached_file>`).join('');
    const input = [...s.messages, { role: 'user', content: String(text) + attached }];
    try {
      const res = await this.fetch(`${this.baseUrl}/responses`, { method: 'POST', signal: controller.signal, headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' }, body: JSON.stringify({ model: s.model, input, stream: false }) });
      const body = await safeJson(res); if (!res.ok) throw statusError(res.status);
      const answer = responseText(body); if (!answer) throw apiError('invalid_response', 'Provider returned an invalid Responses payload.');
      s.messages.push({ role: 'user', content: String(text) }, { role: 'assistant', content: answer });
      this.emit('session-event', sessionId, { type: 'message.delta', text: answer });
      if (body.usage) this.emit('session-event', sessionId, { type: 'usage.turn', usage: sanitizeUsage(body.usage) });
      this.emit('session-event', sessionId, { type: 'run.completed', stopReason: 'end_turn' }); return 'end_turn';
    } catch (err) { if (err.name === 'AbortError') throw apiError('timeout', 'Provider request timed out.'); throw err.kind ? err : apiError('provider_error', 'Provider request failed.'); }
    finally { clearTimeout(timer); this.controllers.delete(sessionId); }
  }
  cancel(sessionId) { const c = this.controllers.get(sessionId); if (!c) return false; c.abort(); return true; }
  async testConnection() {
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), Math.min(this.timeoutMs, 15000));
    try { const res = await this.fetch(`${this.baseUrl}/models`, { signal: controller.signal, headers: { authorization: `Bearer ${this.apiKey}` } }); const body = await safeJson(res); if (!res.ok) throw statusError(res.status); if (!body || !Array.isArray(body.data)) throw apiError('invalid_response', 'Provider returned an invalid model-list payload.'); return { ok: true, modelAvailable: body.data.some((m) => m && m.id === this.defaultModel), models: body.data.length }; }
    catch (err) { if (err.name === 'AbortError') throw apiError('timeout', 'Provider connection test timed out.'); throw err.kind ? err : apiError('provider_error', 'Provider connection test failed.'); }
    finally { clearTimeout(timer); }
  }
}
const safeName = (v) => String(v || 'input').replace(/[<>"']/g, '').slice(0, 120);
async function safeJson(res) { try { return await res.json(); } catch { return null; } }
function responseText(body) { if (typeof body?.output_text === 'string') return body.output_text; return (body?.output || []).flatMap((o) => o && Array.isArray(o.content) ? o.content : []).filter((c) => c && (c.type === 'output_text' || c.type === 'text')).map((c) => c.text || '').join(''); }
function sanitizeUsage(u) { return { input_tokens: Number(u.input_tokens) || 0, output_tokens: Number(u.output_tokens) || 0, total_tokens: Number(u.total_tokens) || 0 }; }
function apiError(kind, message) { const e = new Error(message); e.kind = kind; return e; }
function statusError(status) { if (status === 401 || status === 403) return apiError('auth_required', 'Provider rejected the API credential.'); if (status === 429) return apiError('provider_quota_exhausted', 'Provider rate limit or quota was reached.'); return apiError('provider_error', `Provider request failed (HTTP ${Number(status) || 0}).`); }
module.exports = { OpenAiResponsesConnection, responseText, statusError };
