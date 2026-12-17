'use strict';

/** Consumer permission policy. Default deny is enforced by the core when a tool is absent from allowedTools. */
module.exports = {
  allowedTools: ['rpa.observe'],
  serverNames: ['rpa'],
  autoAllowTools: false,
};
