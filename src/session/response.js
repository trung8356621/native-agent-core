'use strict';

/**
 * Separates the final answer of a turn from the commentary an agent writes between tool calls.
 *
 * `source` tells the host how sure the split is:
 *   last_message     the provider numbers its messages; the last one after the last tool call
 *   after_last_tool  no message ids; the text after the last tool call
 *   undivided        no message ids and no tool call; the whole text (it may contain commentary)
 */
class ResponseCollector {
  constructor() {
    this.messages = [];
    this.toolSinceMessage = false;
    this.toolSeen = false;
  }

  onEvent(event) {
    if (!event) return;
    if (event.type === 'tool.started' || event.type === 'approval.required') {
      this.toolSinceMessage = true;
      this.toolSeen = true;
      return;
    }
    if (event.type !== 'message.delta' || !event.text) return;
    const id = event.messageId || null;
    const last = this.messages[this.messages.length - 1];
    const sameMessage = last && last.id === id && (id !== null || !this.toolSinceMessage);
    if (sameMessage) {
      last.text += event.text;
    } else {
      this.messages.push({ id, text: event.text });
    }
    this.toolSinceMessage = false;
  }

  /** `finalText` is null unless the turn completed and ended with a message. */
  finish({ status, stopReason }) {
    const last = this.messages[this.messages.length - 1];
    const final = status === 'completed' && last && !this.toolSinceMessage ? last : null;
    let source = null;
    if (final) source = final.id ? 'last_message' : (this.toolSeen ? 'after_last_tool' : 'undivided');
    return {
      finalText: final ? final.text : null,
      finalSource: source,
      finalComplete: final !== null && (stopReason === undefined || stopReason === null || stopReason === 'end_turn'),
      messages: this.messages.map((m) => ({ id: m.id, text: m.text, role: m === final ? 'final' : 'intermediate' })),
    };
  }
}

module.exports = { ResponseCollector };
