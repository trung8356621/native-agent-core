'use strict';

/** A custom provider implements detect, availability and connect. No product tool names belong here. */
function createEchoProvider() {
  return {
    id: 'echo',
    kind: 'local',
    label: 'Echo',
    capabilities: {
      streaming: false, cancellation: false, sessionResume: false, toolCalls: false,
      mcp: false, mcpTransports: [], files: false, images: false,
    },
    async availability() { return { status: 'available' }; },
  };
}

module.exports = { createEchoProvider };
