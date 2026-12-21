'use strict';

/**
 * Turns a provider permission request (ACP `session/request_permission`) into a normalized
 * operation and the resources it touches. Decisions are made on this normalized form, never on the
 * tool title a model chose.
 *
 * Each provider gets a mapper because tool names and arguments differ between providers. The
 * generic mapper only trusts the ACP `kind`. A request whose operation or resource cannot be
 * determined gets `operation: 'unknown'` or a problem, and the engine rejects it.
 */

const { tryCanonicalize } = require('./paths');

const OPERATIONS = Object.freeze({
  FILE_READ: 'file.read',
  FILE_WRITE: 'file.write',
  FILE_EDIT: 'file.edit',
  FILE_DELETE: 'file.delete',
  DIRECTORY_LIST: 'directory.list',
  SEARCH: 'search',
  SHELL: 'shell',
  NETWORK: 'network',
  SUBAGENT: 'subagent',
  MCP: 'mcp',
  APP: 'app',
  UNKNOWN: 'unknown',
});
const ALL_OPERATIONS = Object.freeze(Object.values(OPERATIONS));
const PATH_OPERATIONS = Object.freeze([OPERATIONS.FILE_READ, OPERATIONS.FILE_WRITE, OPERATIONS.FILE_EDIT, OPERATIONS.FILE_DELETE, OPERATIONS.DIRECTORY_LIST, OPERATIONS.SEARCH]);

/** ACP tool kinds (spec v1) → operation. `move` is treated as delete (the stricter half). */
const ACP_KIND_MAP = Object.freeze({
  read: OPERATIONS.FILE_READ,
  edit: OPERATIONS.FILE_EDIT,
  delete: OPERATIONS.FILE_DELETE,
  move: OPERATIONS.FILE_DELETE,
  search: OPERATIONS.SEARCH,
  execute: OPERATIONS.SHELL,
  fetch: OPERATIONS.NETWORK,
});

const PATH_KEYS = Object.freeze(['path', 'filePath', 'file_path', 'filepath', 'file', 'filename', 'target', 'targetPath', 'directory', 'dir', 'cwd', 'root']);

/**
 * Generic mapper: trusts only the ACP kind. Tool names are not standardized across providers.
 * @returns {{ operation: string, toolName: string|null, cwdDefault?: boolean }}
 */
const genericMapper = Object.freeze({
  id: 'generic',
  map(toolCall) {
    const kind = toolCall && typeof toolCall.kind === 'string' ? toolCall.kind : null;
    return { operation: ACP_KIND_MAP[kind] || OPERATIONS.UNKNOWN, toolName: toolName(toolCall) };
  },
});

function toolName(toolCall) {
  if (!toolCall || typeof toolCall !== 'object') return null;
  for (const key of ['name', 'toolName']) if (typeof toolCall[key] === 'string' && toolCall[key]) return toolCall[key];
  return null;
}

function rawInput(toolCall) {
  const raw = toolCall && toolCall.rawInput;
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function locationPaths(toolCall) {
  const out = [];
  for (const loc of Array.isArray(toolCall && toolCall.locations) ? toolCall.locations : []) {
    if (loc && typeof loc.path === 'string' && loc.path) out.push(loc.path);
  }
  for (const c of Array.isArray(toolCall && toolCall.content) ? toolCall.content : []) {
    if (c && c.type === 'diff' && typeof c.path === 'string' && c.path) out.push(c.path);
  }
  return out;
}

function inputPaths(raw) {
  const out = [];
  for (const key of PATH_KEYS) {
    const v = raw[key];
    if (typeof v === 'string' && v) out.push(v);
    else if (Array.isArray(v)) for (const x of v) if (typeof x === 'string' && x) out.push(x);
  }
  for (const key of ['paths', 'files', 'filePaths']) {
    const v = raw[key];
    if (Array.isArray(v)) for (const x of v) {
      if (typeof x === 'string' && x) out.push(x);
      else if (x && typeof x.path === 'string') out.push(x.path);
    }
  }
  return out;
}

/**
 * Normalize a permission request.
 * @param {object} params ACP request_permission params ({ toolCall, options })
 * @param {object} ctx
 * @param {string} ctx.cwd session directory (relative paths resolve against it)
 * @param {object} [ctx.mapper] provider mapper ({ map(toolCall) })
 * @param {string[]} [ctx.mcpServers] server names registered on the session
 * @param {Record<string,string>} [ctx.appTools] tool name → application capability id
 * @param {readonly string[]} [ctx.nativeTools] the provider's own tool names (a name also spelled like a registered MCP tool is refused)
 * @param {string} [ctx.platform]
 * @param {(p: string) => string} [ctx.realpath] for tests
 * @param {(p: string) => boolean} [ctx.exists] for tests
 */
function normalizeRequest(params, ctx = {}) {
  const toolCall = (params && params.toolCall) || {};
  const mapper = ctx.mapper || genericMapper;
  const mapped = safeMap(mapper, toolCall, ctx);
  const raw = rawInput(toolCall);
  const name = mapped.toolName || toolName(toolCall);
  const request = {
    toolCallId: typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : null,
    toolName: name,
    title: typeof toolCall.title === 'string' ? toolCall.title.slice(0, 300) : null,
    kind: typeof toolCall.kind === 'string' ? toolCall.kind : null,
    operation: mapped.operation || OPERATIONS.UNKNOWN,
    resources: [],
    problems: [],
    reason: typeof raw.description === 'string' ? raw.description.slice(0, 300) : (typeof raw.reason === 'string' ? raw.reason.slice(0, 300) : null),
    optionKinds: Array.isArray(params && params.options) ? params.options.map((o) => o && o.kind).filter(Boolean) : [],
  };

  const appTool = (key) => (key && ctx.appTools && Object.prototype.hasOwnProperty.call(ctx.appTools, key) ? ctx.appTools[key] : null);
  const mcp = mapped.mcp && (!(ctx.mcpServers || []).length || ctx.mcpServers.includes(mapped.mcp.server)) ? mapped.mcp : matchMcp(name, ctx.mcpServers || []);
  // A provider built-in whose name is also a spelling of a registered MCP tool (server `apply` + tool `patch`
  // = OpenCode `apply_patch`): which one runs is unknown. Neither mapping is used (fail closed, denied).
  const builtin = mapped.native || (Array.isArray(ctx.nativeTools) && ctx.nativeTools.includes(name));
  if (builtin && mcp && !mapped.mcp) {
    request.operation = OPERATIONS.UNKNOWN;
    request.problems.push(`tool name ${name} is both a provider tool and an MCP tool of a registered server`);
    return request;
  }
  // A bare alias cannot establish which server owns a tool in a multi-server session.
  const multiple = new Set(ctx.mcpServers || []).size > 1;
  const appCap = mcp
    ? appTool(`${mcp.server}/${mcp.tool}`) || (!multiple && (appTool(name) || appTool(mcp.tool)))
    : (!mapped.mcp && appTool(name));
  if (appCap) {
    request.operation = OPERATIONS.APP;
    request.resources.push({ type: 'capability', value: String(appCap) });
    if (mcp) request.mcp = { server: mcp.server, tool: mcp.tool };
    return request;
  }
  if (mcp) {
    request.operation = OPERATIONS.MCP;
    request.resources.push({ type: 'mcp', value: `${mcp.server}/${mcp.tool}` });
    return request;
  }

  switch (request.operation) {
    case OPERATIONS.SHELL: {
      const command = typeof raw.command === 'string' ? raw.command : (Array.isArray(raw.command) ? raw.command.join(' ') : null);
      if (!command) request.problems.push('shell request without a command');
      else request.resources.push({ type: 'command', value: command.slice(0, 2000) });
      break;
    }
    case OPERATIONS.NETWORK: {
      const url = typeof raw.url === 'string' ? raw.url : (typeof raw.uri === 'string' ? raw.uri : null);
      if (url) {
        let parsed = null;
        try { parsed = new URL(url); } catch { /* invalid */ }
        if (!parsed || !/^https?:$/.test(parsed.protocol)) request.problems.push('network request with an invalid or non-http URL');
        else request.resources.push({ type: 'url', value: parsed.href, origin: parsed.origin });
      } else if (typeof raw.query === 'string') {
        request.resources.push({ type: 'search', value: raw.query.slice(0, 500) });
      } else {
        request.problems.push('network request without a URL or query');
      }
      break;
    }
    case OPERATIONS.SUBAGENT: {
      request.resources.push({ type: 'subagent', value: String(raw.subagent_type || raw.agent || raw.description || 'subagent').slice(0, 200) });
      break;
    }
    default:
      break;
  }

  if (PATH_OPERATIONS.includes(request.operation)) {
    // A provider mapper that knows the tool's argument names supplies the paths itself.
    const fromInput = mapped.paths ? mapped.paths : inputPaths(raw);
    const fromLocations = mapped.paths ? [] : locationPaths(toolCall);
    const candidates = fromInput.length ? fromInput : fromLocations;
    if (!candidates.length && mapped.cwdDefault && ctx.cwd) candidates.push(ctx.cwd);
    if (!candidates.length) request.problems.push('the provider did not name the file or directory');
    const canonOpts = { cwd: ctx.cwd, platform: ctx.platform, realpath: ctx.realpath, exists: ctx.exists };
    const seen = new Set();
    for (const p of candidates) {
      const c = tryCanonicalize(p, canonOpts);
      if (!c.ok) { request.problems.push(`unsafe path (${c.code}): ${c.reason}`); continue; }
      const key = (ctx.platform || process.platform) === 'win32' ? c.path.toLowerCase() : c.path;
      if (seen.has(key)) continue;
      seen.add(key);
      request.resources.push({ type: 'path', value: c.path });
    }
    // Locations must agree with the arguments; a mismatch means we cannot tell what will be touched.
    if (fromInput.length && fromLocations.length) {
      for (const p of fromLocations) {
        const c = tryCanonicalize(p, canonOpts);
        const key = c.ok ? ((ctx.platform || process.platform) === 'win32' ? c.path.toLowerCase() : c.path) : null;
        if (!key || !seen.has(key)) { request.problems.push('the provider named different files in its arguments and locations'); break; }
      }
    }
  }
  if (request.operation === OPERATIONS.UNKNOWN) request.problems.push(`unknown operation for tool ${name || request.kind || 'unnamed'}`);
  return request;
}

function safeMap(mapper, toolCall, ctx) {
  try {
    const out = mapper.map(toolCall, ctx) || {};
    const mapped = { operation: ALL_OPERATIONS.includes(out.operation) ? out.operation : OPERATIONS.UNKNOWN, toolName: out.toolName || null, cwdDefault: out.cwdDefault === true, native: out.native === true };
    if (Array.isArray(out.paths)) mapped.paths = out.paths.filter((p) => typeof p === 'string' && p);
    if (out.mcp && typeof out.mcp.server === 'string' && out.mcp.server && typeof out.mcp.tool === 'string' && out.mcp.tool) mapped.mcp = { server: out.mcp.server, tool: out.mcp.tool };
    return mapped;
  } catch {
    return { operation: OPERATIONS.UNKNOWN, toolName: null };
  }
}

function matchMcp(name, servers) {
  if (!name) return null;
  let m = /^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/.exec(name);
  if (m && (!servers.length || servers.includes(m[1]))) return { server: m[1], tool: m[2] };
  // Two registered servers can claim one spelling (servers `a` and `a_b`: `a_b_c`). The owner is then unknown:
  // no server is chosen (fail closed; the request stays an unmapped operation, denied by default).
  const hits = new Map();
  for (const server of servers) {
    for (const prefix of [`mcp_${server}_`, `${server}_`, `${server}.`]) {
      if (name.startsWith(prefix) && name.length > prefix.length) hits.set(`${server}/${name.slice(prefix.length)}`, { server, tool: name.slice(prefix.length) });
    }
  }
  return hits.size === 1 ? [...hits.values()][0] : null;
}

module.exports = { OPERATIONS, ALL_OPERATIONS, PATH_OPERATIONS, ACP_KIND_MAP, genericMapper, normalizeRequest, toolName };
