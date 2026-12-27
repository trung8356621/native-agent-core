'use strict';

const { spawn } = require('node:child_process');
const { NativeAgentError } = require('../auth/errors');

/**
 * Turns off the skills in the user's own folders for one Codex runtime.
 *
 * Codex always reads `<home>/.agents/skills` and has no switch for the whole folder, so every user skill gets its
 * own rule and the list is read again to confirm. This hides skills from the agent. It is not isolation: Codex
 * still scans the folder, and a skill added after the runtime started is not covered until the next start.
 */
const CODEX_PERSONAL_SKILLS = Object.freeze({
  limitations: Object.freeze([
    'Personal skills are disabled one by one when the runtime starts; a skill added later is active until the next start.',
    'Codex still scans the personal skills folder. This is not a file access boundary.',
    'Repository and built-in skills stay active.',
    'Plugins of the signed-in account are turned off by a Codex setting that is not read back.',
    'Connectors of the signed-in account (for example Google Drive) are not skills and are not turned off.',
  ]),
});

function unavailable(message, cause) {
  return new NativeAgentError('isolation_unavailable', message, cause ? { cause } : {});
}

/** Reads the skill list from a short-lived `codex app-server`. No sign-in, model call or quota is used. */
function listSkills({ command, prefixArgs = [], env, cwd, rules = [], timeoutMs = 30000 }) {
  const args = [...prefixArgs, 'app-server'];
  if (rules.length) args.push('-c', `skills.config=[${rules.map((r) => `{path=${JSON.stringify(r.path)},enabled=false}`).join(',')}]`);
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.kill();
      if (err) reject(err); else resolve(value);
    };
    const timer = setTimeout(() => finish(unavailable('Codex did not list its skills in time.')), timeoutMs);
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    child.on('error', (err) => finish(unavailable('Codex could not be started to list its skills.', err)));
    child.on('exit', () => finish(unavailable('Codex stopped before listing its skills.')));
    child.stdin.on('error', () => { /* reported by exit */ });
    child.stdout.setEncoding('utf8');
    let buffer = '';
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1 && !message.error) {
          send({ method: 'initialized' });
          send({ id: 2, method: 'skills/list', params: { cwds: [cwd], forceReload: true } });
        } else if (message.id === 1 || message.id === 2) {
          const data = message.result && message.result.data;
          const skills = Array.isArray(data) ? data.flatMap((d) => (d && Array.isArray(d.skills) ? d.skills : [null])) : [null];
          const readable = skills.every((s) => s && typeof s.scope === 'string' && typeof s.path === 'string' && typeof s.enabled === 'boolean');
          finish(readable ? null : unavailable('Codex returned a skill list this version cannot read.'), skills);
        }
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'native-agent-core', version: '1' } } });
  });
}

/** @returns {Promise<Array<{path: string, enabled: false}>>} rules that were confirmed to disable every personal skill */
async function personalSkillRules(options) {
  const active = (skills) => skills.filter((s) => s.scope === 'user' && s.enabled);
  const rules = active(await listSkills(options)).map((s) => ({ path: s.path, enabled: false }));
  if (rules.length && active(await listSkills({ ...options, rules })).length) {
    throw unavailable('Some personal skills could not be disabled. The runtime was not started.');
  }
  return rules;
}

/**
 * Adds the rules to an existing CODEX_CONFIG value (JSON), which the ACP adapter applies to every session.
 * Plugins of the signed-in account bring their own skills, so they are turned off as well.
 */
function withSkillRules(existing, rules) {
  let config = {};
  if (existing) {
    try { config = JSON.parse(existing); } catch (err) { throw unavailable('CODEX_CONFIG is not valid JSON.', err); }
  }
  const skills = config.skills || {};
  return JSON.stringify({ ...config, features: { ...config.features, plugins: false }, skills: { ...skills, config: [...(Array.isArray(skills.config) ? skills.config : []), ...rules] } });
}

module.exports = { CODEX_PERSONAL_SKILLS, listSkills, personalSkillRules, withSkillRules };
