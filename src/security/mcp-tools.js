'use strict';

/**
 * Session-scoped registry of the MCP tools a host declared for one session.
 *
 * Providers report a host MCP tool under their own spelling (OpenCode 2.5.1 sends `server_tool`, others
 * `mcp__server__tool`, `mcp_server_tool` or `server.tool`). A provider's built-in inventory cannot know those
 * names, so the tool monitor would flag every host MCP call as `tool.unexpected` before its permission request.
 *
 * The registry only recognizes tools the host declared itself, for servers registered on this session:
 * - a declared tool is an `appTools` key in the qualified form `server/tool` whose server is one of the
 *   session's MCP servers (bare keys and servers of other sessions are ignored);
 * - only server-qualified spellings resolve; a bare tool name never does;
 * - a spelling that resolves to two declared tools (`a` + `b_c` and `a_b` + `c` both give `a_b_c`) resolves
 *   to nothing (fail closed), and so does a spelling that is also one of the provider's own tool names.
 *
 * Recognition is not permission: a recognized tool still goes through the permission engine like any other
 * request (operation `app` with its capability), and the default stays deny.
 */

const SPELLINGS = Object.freeze([
  (s, t) => `${s}_${t}`,
  (s, t) => `mcp__${s}__${t}`,
  (s, t) => `mcp_${s}_${t}`,
  (s, t) => `${s}.${t}`,
  (s, t) => `${s}/${t}`,
]);

/**
 * @param {object} opts
 * @param {string[]} [opts.servers] MCP server names registered on this session
 * @param {Record<string,string>} [opts.appTools] host declaration: `server/tool` → capability id
 * @returns {{ size: number, tools: {server: string, tool: string}[], resolve: (name: string) => ({server: string, tool: string}|null), ambiguous: (name: string) => boolean }}
 */
function createMcpToolRegistry({ servers = [], appTools = null } = {}) {
  const registered = new Set((Array.isArray(servers) ? servers : []).map((s) => String(s || '')).filter(Boolean));
  const tools = [];
  if (appTools && typeof appTools === 'object') {
    for (const key of Object.keys(appTools)) {
      const slash = key.indexOf('/');
      if (slash <= 0 || slash === key.length - 1 || key.indexOf('/', slash + 1) !== -1) continue;
      const server = key.slice(0, slash);
      const tool = key.slice(slash + 1);
      if (!registered.has(server)) continue;
      tools.push({ server, tool });
    }
  }
  const bySpelling = new Map();
  for (const entry of tools) {
    const id = `${entry.server}/${entry.tool}`;
    for (const spell of SPELLINGS) {
      const name = spell(entry.server, entry.tool);
      if (!bySpelling.has(name)) bySpelling.set(name, new Map());
      bySpelling.get(name).set(id, entry);
    }
  }
  const matches = (name) => (typeof name === 'string' && bySpelling.has(name) ? [...bySpelling.get(name).values()] : []);
  return Object.freeze({
    size: tools.length,
    tools: tools.map((t) => ({ ...t })),
    resolve(name) {
      const hit = matches(name);
      return hit.length === 1 ? { ...hit[0] } : null;
    },
    ambiguous(name) { return matches(name).length > 1; },
  });
}

/**
 * Tool inventory check for one session: the provider's own tools, plus the host MCP tools declared for this
 * session. Fail closed:
 * - a name the provider always denies (`isDenied`) is never recognized, whatever the host declared;
 * - a name in the provider's published native tool list (`nativeTools`) that is also a declared MCP spelling
 *   is refused: the monitor cannot tell which of the two ran;
 * - a spelling two declared tools share is refused unless the provider itself knows the name.
 * @param {((name: string, call?: object) => boolean)|null} providerKnown
 * @param {ReturnType<typeof createMcpToolRegistry>|null} registry
 * @param {{ isDenied?: (name: string) => boolean, nativeTools?: readonly string[] }} [opts]
 */
function sessionToolCheck(providerKnown, registry, { isDenied = null, nativeTools = null } = {}) {
  if (typeof providerKnown !== 'function') return null;
  if (!registry || !registry.size) return providerKnown;
  const native = new Set(Array.isArray(nativeTools) ? nativeTools : []);
  return (name, call) => {
    if (typeof isDenied === 'function' && isDenied(name)) return false;
    const declared = !!registry.resolve(name) || registry.ambiguous(name);
    if (declared && native.has(name)) return false;
    if (providerKnown(name, call)) return true;
    return !!registry.resolve(name);
  };
}

module.exports = { createMcpToolRegistry, sessionToolCheck };
