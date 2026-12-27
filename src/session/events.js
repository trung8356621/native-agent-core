'use strict';

const EVENT_TYPES = Object.freeze([
  'session.created', 'session.ready', 'turn.started', 'message.delta', 'message.completed',
  'tool.started', 'tool.completed', 'permission.request', 'usage.updated',
  'turn.completed', 'turn.failed', 'turn.cancelled', 'session.closed',
  'turn.outcome', 'budget.exceeded',
  'session.resume_failed', 'session.permission_mode_changed', 'session.save_failed',
]);

/** Maps the extracted ACP event names onto the public contract without dropping the original type. */
function normalizeProviderEvent(event) {
  const type = event && event.type;
  const map = {
    'run.started': 'turn.started',
    'message.delta': 'message.delta',
    'tool.started': 'tool.started',
    'tool.completed': 'tool.completed',
    'approval.required': 'permission.request',
    'usage.updated': 'usage.updated',
    'usage.turn': 'usage.updated',
    'run.completed': 'turn.completed',
    'run.failed': 'turn.failed',
    'run.cancelled': 'turn.cancelled',
  };
  return { sourceType: type || 'unknown', type: map[type] || type || 'unknown' };
}

function envelope({ appId, sessionId, turnId, providerId, correlationId }, type, payload = {}) {
  return {
    type,
    appId,
    sessionId: sessionId || null,
    turnId: turnId || null,
    providerId: providerId || null,
    correlationId: correlationId || null,
    timestamp: new Date().toISOString(),
    ...payload,
  };
}

module.exports = { EVENT_TYPES, normalizeProviderEvent, envelope };
