'use strict';

const { permission } = require('../..');

const denied = permission.decidePermission({
  toolCall: { title: 'run_command', kind: 'execute' },
  options: [{ optionId: 'reject', kind: 'reject_once' }],
}, { allowedTools: ['demo.echo'], autoAllowTools: true });

const allowed = permission.decidePermission({
  toolCall: { title: 'demo.echo' },
  options: [
    { optionId: 'allow', kind: 'allow_once' },
    { optionId: 'reject', kind: 'reject_once' },
  ],
}, { allowedTools: ['demo.echo'], autoAllowTools: true });

process.stdout.write('shell=' + denied.decision + ' allowlisted=' + allowed.decision + '\n');
