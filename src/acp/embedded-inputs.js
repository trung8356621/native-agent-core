'use strict';

/**
 * Shell-free task input for providers that read files only through a shell (Codex on Windows: PowerShell
 * `Get-Content`, which the read-only permission policy rejects and Codex then answers by cancelling the turn).
 *
 * The consumer-provided input files of an isolated task workspace are attached to session/prompt as ACP embedded
 * `resource` blocks (promptCapabilities.embeddedContext). No shell is allowed, the permission policy is unchanged.
 *
 * Selection is deliberately narrow — the app reads, never the agent:
 *  - the workspace's real path must be inside the app's workspace root;
 *  - only direct children of the isolated task workspace (no recursion, no path from the prompt is ever resolved);
 *  - only names the task prompt itself references, with a plain file-name shape and a text extension;
 *  - only regular files: symlinks, junctions, hard links and anything whose real path leaves the workspace are skipped;
 *  - per-file and total size caps (oversized files are skipped, e.g. a full inventory the prompt says not to open).
 */
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const MIME = { '.json': 'application/json', '.jsonl': 'application/x-ndjson', '.ndjson': 'application/x-ndjson', '.md': 'text/markdown', '.txt': 'text/plain' };
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 3 * 1024 * 1024;

/** Transport note sent with the attachments (not part of any task prompt). */
const EMBEDDED_NOTE = 'The input files this task refers to are attached above as embedded context, byte-identical to the files in the workspace. Read them from the attached context. Shell commands are not available in this session.';

function referenced(promptText, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^A-Za-z0-9._-])${escaped}($|[^A-Za-z0-9_-])`).test(promptText);
}

/**
 * @returns {{ resources: Array<{uri, mimeType, text}>, files: Array<{name, bytes}>, skipped: Array<{name, reason}> }}
 */
function collectEmbeddedInputs(workspaceDir, promptText, { allowedRoot = null, maxFileBytes = MAX_FILE_BYTES, maxTotalBytes = MAX_TOTAL_BYTES } = {}) {
  const out = { resources: [], files: [], skipped: [] };
  const text = String(promptText || '');
  let root;
  try { root = fs.realpathSync.native(workspaceDir); } catch { return out; }
  // The workspace itself must really live under the app's workspace root (no junctioned workspace).
  if (allowedRoot) {
    let base;
    try { base = fs.realpathSync.native(allowedRoot); } catch { return out; }
    if (!root.toLowerCase().startsWith(base.toLowerCase() + path.sep)) { out.skipped.push({ name: '.', reason: 'workspace_outside_root' }); return out; }
  }
  let total = 0;
  const entries = fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const name = entry.name;
    if (!NAME.test(name) || !MIME[path.extname(name).toLowerCase()] || !referenced(text, name)) continue;
    const file = path.join(root, name);
    let st;
    try { st = fs.lstatSync(file); } catch { continue; }
    if (st.isSymbolicLink() || !st.isFile()) { out.skipped.push({ name, reason: 'not_regular_file' }); continue; }
    if (st.nlink > 1) { out.skipped.push({ name, reason: 'hard_link' }); continue; }
    let real;
    try { real = fs.realpathSync.native(file); } catch { out.skipped.push({ name, reason: 'unresolvable' }); continue; }
    if (path.dirname(real).toLowerCase() !== root.toLowerCase() || path.basename(real) !== name) { out.skipped.push({ name, reason: 'outside_workspace' }); continue; }
    if (st.size > maxFileBytes) { out.skipped.push({ name, reason: 'too_large' }); continue; }
    if (total + st.size > maxTotalBytes) { out.skipped.push({ name, reason: 'total_limit' }); continue; }
    // Read through the already-validated handle; re-check it is the same file (no swap between check and read).
    const fd = fs.openSync(real, 'r');
    try {
      const fst = fs.fstatSync(fd);
      if (fst.ino !== st.ino || fst.dev !== st.dev || !fst.isFile()) { out.skipped.push({ name, reason: 'changed' }); continue; }
      const body = fs.readFileSync(fd, 'utf8');
      total += Buffer.byteLength(body, 'utf8');
      out.resources.push({ uri: pathToFileURL(real).href, mimeType: MIME[path.extname(name).toLowerCase()], text: body });
      out.files.push({ name, bytes: Buffer.byteLength(body, 'utf8') });
    } finally { fs.closeSync(fd); }
  }
  return out;
}

module.exports = { collectEmbeddedInputs, EMBEDDED_NOTE, MAX_FILE_BYTES, MAX_TOTAL_BYTES };
