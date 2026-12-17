'use strict';

const path = require('node:path');
const { parseFrontmatter } = require('./frontmatter');
const { normalizeSpdx } = require('./license');
const { hashJson, slugify, resolveVirtual, redactSecrets } = require('./util');
const { inScope } = require('./sources');
const { skillError } = require('./errors');

const CATALOG_SCHEMA = 'native-agent-core/skill-catalog@1';
const SKILL_FILE = /^skill\.md$/i;

/**
 * Static requirement detectors. They describe what the upstream skill expects from its original
 * runtime. They are vendor-neutral vocabulary, not host capabilities.
 */
const TOOL_ALIASES = {
  bash: { kind: 'shell', name: 'shell' },
  shell: { kind: 'shell', name: 'shell' },
  powershell: { kind: 'shell', name: 'shell' },
  read: { kind: 'filesystem', name: 'filesystem.read' },
  grep: { kind: 'filesystem', name: 'filesystem.read' },
  glob: { kind: 'filesystem', name: 'filesystem.read' },
  ls: { kind: 'filesystem', name: 'filesystem.read' },
  write: { kind: 'filesystem', name: 'filesystem.write' },
  edit: { kind: 'filesystem', name: 'filesystem.write' },
  multiedit: { kind: 'filesystem', name: 'filesystem.write' },
  notebookedit: { kind: 'filesystem', name: 'filesystem.write' },
  webfetch: { kind: 'network', name: 'network.fetch' },
  websearch: { kind: 'network', name: 'web.search' },
  task: { kind: 'agent', name: 'subagent' },
  agent: { kind: 'agent', name: 'subagent' },
  todowrite: { kind: 'agent', name: 'task.tracking' },
};

const TEXT_DETECTORS = [
  { re: /\b(WebFetch|WebSearch|NotebookEdit|MultiEdit)\b/g, map: (m) => TOOL_ALIASES[m[1].toLowerCase()] },
  { re: /\bmcp__([a-z0-9-]+)__([a-z0-9_-]+)/gi, map: (m) => ({ kind: 'mcp', name: `mcp.${m[1].toLowerCase()}.${m[2].toLowerCase()}` }) },
  { re: /\b(?:python3?|pip3?\s+install|uv\s+(?:run|pip)|poetry\s+run)\b/gi, map: () => ({ kind: 'runtime', name: 'runtime.python' }) },
  { re: /\b(?:npx|npm\s+(?:install|run|exec)|pnpm\s+dlx|node\s+[\w./-]+\.(?:c|m)?js)\b/gi, map: () => ({ kind: 'runtime', name: 'runtime.node' }) },
  { re: /\b(?:docker\s+run|docker\s+compose)\b/gi, map: () => ({ kind: 'runtime', name: 'runtime.docker' }) },
  { re: /\b(?:playwright|puppeteer|headless\s+(?:chrome|chromium|browser)|chromium|selenium)\b/gi, map: () => ({ kind: 'browser', name: 'browser.automation' }) },
  { re: /\b(?:screenshot|screen\s+capture)s?\b/gi, map: () => ({ kind: 'browser', name: 'browser.screenshot' }) },
  { re: /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:API_KEY|KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS?|CLIENT_ID|CLIENT_SECRET))\b/g, map: (m) => ({ kind: 'credential', name: /^(YOUR|MY|EXAMPLE|SAMPLE|DUMMY)_/.test(m[1]) ? 'credential.api_key' : `credential.${m[1].toLowerCase()}` }) },
  { re: /\bAPI\s+key\b/gi, map: () => ({ kind: 'credential', name: 'credential.api_key' }) },
  { re: /\bOAuth\b/g, map: () => ({ kind: 'credential', name: 'credential.oauth' }) },
  { re: /\bhttps?:\/\/((?:[a-z0-9-]+\.)*(?:googleapis\.com|api\.[a-z0-9-]+\.[a-z.]+))/gi, map: (m) => ({ kind: 'external_api', name: m[1].toLowerCase() }) },
  { re: /\b(?:MCP\s+server|Model\s+Context\s+Protocol)\b/gi, map: () => ({ kind: 'mcp', name: 'mcp.server' }) },
];

const SCRIPT_REF = /(?:^|[\s`"'(/])((?:[\w.-]+\/)*[\w.-]+\.(?:py|sh|ps1|js|cjs|mjs|ts|rb|pl))(?=$|[\s`"'),:;])/g;
const PATH_REF = /(?:^|[\s`"'(])((?:\$\{[A-Z_]+\}\/)?(?:\.\/|\.\.\/)*(?:references|reference|refs|assets|templates|examples|docs|agents|skills|knowledge|prompts|schema)\/[\w./-]+\.[a-z0-9]{1,6})(?=$|[\s`"'),:;#])/g;
const MD_LINK = /!?\[[^\]\n]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/g;
const OPTIONAL_HINT = /\b(optional(ly)?|if (available|configured|installed|present|enabled)|when (available|configured|installed)|extension|fallback|nice to have)\b/i;
const MAX_EVIDENCE = 5;

function roleFor(relInSkill, category) {
  const segs = relInSkill.split('/');
  const base = segs[segs.length - 1];
  if (segs.length === 1 && SKILL_FILE.test(base)) return 'instructions';
  if (/^(license|licence|copying|notice)(\.[a-z]+)?$/i.test(base)) return 'license';
  if (category === 'script') return 'script';
  const top = segs.length > 1 ? segs[0].toLowerCase() : '';
  if (['references', 'reference', 'refs', 'knowledge', 'docs'].includes(top)) return category === 'text' ? 'reference' : 'asset';
  if (['examples', 'example', 'samples'].includes(top)) return 'example';
  if (['templates', 'template'].includes(top)) return 'template';
  if (['assets', 'static', 'images', 'img'].includes(top)) return /\.(md|markdown|txt)$/i.test(base) ? 'template' : 'asset';
  if (['scripts', 'bin', 'tools', 'hooks'].includes(top)) return 'script';
  if (['agents'].includes(top)) return 'agent';
  if (category === 'text' && /\.(md|markdown|mdx|txt)$/i.test(base)) return 'document';
  if (category === 'text') return 'data';
  return 'asset';
}

function lineOf(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
  return line;
}

function excerptAt(text, index) {
  const start = text.lastIndexOf('\n', index) + 1;
  let end = text.indexOf('\n', index);
  if (end < 0) end = text.length;
  return redactSecrets(text.slice(start, end).trim()).slice(0, 160);
}

function sectionsOf(body) {
  const out = [];
  let m;
  let inFence = false;
  const lines = body.split(/\r?\n/);
  let offset = 0;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (!inFence && (m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line))) out.push({ level: m[1].length, heading: m[2].trim(), offset });
    offset += line.length + 1;
  }
  return out;
}

function headingAt(sections, offset) {
  let current = null;
  for (const s of sections) { if (s.offset <= offset) current = s; else break; }
  return current ? current.heading : null;
}

function asList(value) {
  if (value == null) return [];
  if (Array.isArray(value)) return value.flatMap(asList);
  if (typeof value === 'string') return value.split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
  return [];
}

function sanitizeMetadata(data) {
  const out = {};
  for (const [k, v] of Object.entries(data || {})) {
    if (typeof v === 'string') out[k] = redactSecrets(v).slice(0, 2000);
    else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k] = v;
    else if (Array.isArray(v)) out[k] = v.slice(0, 50).map((x) => (typeof x === 'string' ? redactSecrets(x).slice(0, 500) : x));
    else if (typeof v === 'object') out[k] = sanitizeMetadata(v);
  }
  return out;
}

function firstParagraph(body) {
  for (const block of body.split(/\r?\n\s*\r?\n/)) {
    const t = block.trim();
    if (t && !t.startsWith('#') && !t.startsWith('```') && !t.startsWith('|')) return t.replace(/\s+/g, ' ').slice(0, 300);
  }
  return '';
}

/**
 * Discover skills, agent definitions and documents in a snapshot. Pure function: no I/O, no AI.
 * Not every Markdown file is a skill: a skill is a folder that contains SKILL.md.
 */
function discover(snapshot, options = {}) {
  if (!snapshot || !Array.isArray(snapshot.files) || !snapshot.contents) throw skillError('SOURCE_INVALID', 'discover() requires a source snapshot.');
  const contents = snapshot.contents;
  const fileIndex = new Map(snapshot.files.map((f) => [f.path, f]));
  const diagnostics = [];
  const scopedFiles = snapshot.files.filter((f) => !f.outsideScope);

  // 1. Skill roots.
  const entries = scopedFiles.filter((f) => SKILL_FILE.test(path.posix.basename(f.path)) && contents[f.path] != null);
  const roots = entries.map((f) => ({ entry: f.path, dir: path.posix.dirname(f.path) === '.' ? '' : path.posix.dirname(f.path) }));
  roots.sort((a, b) => a.dir.length - b.dir.length || (a.dir < b.dir ? -1 : 1));

  const ownerOf = (filePath) => {
    let best = null;
    for (const r of roots) {
      if (r.dir === '' || filePath === r.dir || filePath.startsWith(`${r.dir}/`)) {
        if (!best || r.dir.length > best.dir.length) best = r;
      }
    }
    return best;
  };

  // 2. Agent definitions: Markdown with frontmatter under an agents/ folder.
  const agents = [];
  for (const f of scopedFiles) {
    if (!/(^|\/)agents\/[^/]+\.md$/i.test(f.path) || contents[f.path] == null) continue;
    const fm = parseFrontmatter(contents[f.path]);
    if (!fm.present) continue;
    for (const e of fm.errors) diagnostics.push({ severity: 'warning', code: e.code, path: f.path, message: e.message });
    const name = typeof fm.data.name === 'string' ? fm.data.name : path.posix.basename(f.path, '.md');
    agents.push({
      id: slugify(name),
      name,
      path: f.path,
      description: typeof fm.data.description === 'string' ? redactSecrets(fm.data.description).trim().slice(0, 500) : firstParagraph(fm.body),
      tools: asList(fm.data.tools || fm.data['allowed-tools']),
      model: typeof fm.data.model === 'string' ? fm.data.model : null,
      relatedSkills: [],
      requirements: [],
    });
  }

  // 3. Parse each skill.
  const skills = roots.map((root) => parseSkill(root, { snapshot, contents, fileIndex, ownerOf, diagnostics }));

  // 4. Duplicate IDs.
  const byId = new Map();
  for (const s of skills) {
    if (!byId.has(s.id)) byId.set(s.id, []);
    byId.get(s.id).push(s);
  }
  const taken = new Set(skills.map((s) => s.id));
  for (const [id, group] of byId) {
    if (group.length < 2) continue;
    group.sort((a, b) => a.path.split('/').length - b.path.split('/').length || (a.path < b.path ? -1 : 1));
    const canonical = group[0];
    for (const dup of group.slice(1)) {
      const parent = slugify(path.posix.dirname(dup.path).replace(/\//g, '-'), 'root');
      let next = `${id}--${parent}`;
      let n = 2;
      while (taken.has(next)) next = `${id}--${parent}-${n++}`;
      taken.add(next);
      const identical = dup.relativeContentHash === canonical.relativeContentHash;
      dup.id = next;
      dup.duplicateOf = canonical.id;
      dup.diagnostics.push({ severity: 'warning', code: identical ? 'duplicate_id_mirror' : 'duplicate_id', path: dup.entry, message: `Skill id ${id} also defined at ${canonical.entry}; renamed to ${next}.` });
      diagnostics.push({ severity: 'warning', code: identical ? 'duplicate_id_mirror' : 'duplicate_id', path: dup.entry, message: `Duplicate skill id ${id} (${identical ? 'identical mirror' : 'different content'}) renamed to ${next}.` });
    }
  }

  // 5. Relationships: sub-skills, related skills, agents, shared references.
  const ids = skills.map((s) => s.id);
  const skillNames = new Set(skills.map((s) => s.name).filter(Boolean));
  for (const s of skills) {
    const text = s.textForRelations;
    for (const other of skills) {
      if (other === s) continue;
      if (other.path && s.path !== other.path && (s.path === '' || other.path.startsWith(`${s.path}/`))) {
        const nestedOwner = ownerOf(other.entry);
        if (nestedOwner && nestedOwner.dir === other.path) {
          const parentOfOther = roots.filter((r) => r.dir !== other.path && (r.dir === '' || other.path.startsWith(`${r.dir}/`))).sort((a, b) => b.dir.length - a.dir.length)[0];
          if (parentOfOther && parentOfOther.dir === s.path) s.subSkills.push(other.id);
        }
      }
      const name = other.name;
      if (name && name.length >= 4 && /[-_]/.test(name) && name !== s.name) {
        const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (new RegExp(`(^|[^A-Za-z0-9_-])${escaped}($|[^A-Za-z0-9_-])`).test(text) && !s.relatedSkills.includes(other.id)) s.relatedSkills.push(other.id);
      }
      if (s.references.some((r) => r.resolved === other.entry) && !s.relatedSkills.includes(other.id)) s.relatedSkills.push(other.id);
    }
    for (const a of agents) {
      if (a.id === s.id || s.references.some((r) => r.resolved === a.path) || mentionsAgent(text, a, skillNames)) {
        s.agents.push(a.path);
        if (!a.relatedSkills.includes(s.id)) a.relatedSkills.push(s.id);
      }
    }
    void ids;
  }
  for (const a of agents) {
    const agentText = contents[a.path] || '';
    a.requirements = finalizeRequirements(detectRequirements(a.path, agentText, a.tools, sectionsOf(agentText)));
  }
  // Agent tool requirements flow to the skills that delegate to them, as optional.
  for (const s of skills) {
    for (const agentPath of s.agents) {
      const a = agents.find((x) => x.path === agentPath);
      if (!a) continue;
      for (const req of a.requirements) {
        if (!s.requirements.some((r) => r.id === req.id)) s.requirements.push({ ...req, required: false, via: `agent:${a.id}` });
      }
    }
    s.profile = profileOf(s);
    s.portability = portabilityOf(s);
  }

  const shared = new Map();
  for (const s of skills) {
    for (const p of s.sharedReferences) {
      if (!shared.has(p)) shared.set(p, []);
      shared.get(p).push(s.id);
    }
  }

  // 6. Documents not owned by a skill or agent.
  const agentPaths = new Set(agents.map((a) => a.path));
  const documents = [];
  for (const f of scopedFiles) {
    if (!/\.(md|markdown|mdx)$/i.test(f.path) || contents[f.path] == null) continue;
    if (agentPaths.has(f.path) || ownerOf(f.path)) continue;
    const base = path.posix.basename(f.path).toLowerCase();
    const kind = /^readme/.test(base) ? 'readme'
      : /^changelog|^history/.test(base) ? 'changelog'
        : /^(security|privacy|code_of_conduct|contributing|governance)/.test(base) ? 'policy'
          : /^(agents|claude|gemini)\.md$/.test(base) ? 'agent_instructions'
            : 'knowledge';
    documents.push({ path: f.path, kind, size: f.size });
  }

  for (const s of skills) {
    delete s.textForRelations;
    delete s.relativeContentHash;
  }
  if (!skills.length) diagnostics.push({ severity: 'info', code: 'no_skills', path: null, message: 'No SKILL.md found in the selected source.' });

  const stats = {
    skills: skills.length,
    agents: agents.length,
    documents: documents.length,
    profiles: skills.reduce((acc, s) => { acc[s.profile] = (acc[s.profile] || 0) + 1; return acc; }, {}),
  };
  void options;
  return {
    schema: CATALOG_SCHEMA,
    snapshotId: snapshot.id,
    repository: snapshot.repository,
    commitSha: snapshot.commitSha,
    manifestHash: snapshot.manifestHash,
    license: snapshot.license,
    skills,
    agents,
    documents,
    sharedReferences: [...shared.entries()].map(([p, usedBy]) => ({ path: p, usedBy })),
    diagnostics,
    stats,
  };
}

function parseSkill(root, { snapshot, contents, fileIndex, ownerOf, diagnostics }) {
  const text = contents[root.entry];
  const fm = parseFrontmatter(text);
  const local = [];
  for (const e of fm.errors) local.push({ severity: 'warning', code: e.code, path: root.entry, message: e.message });
  const data = fm.data || {};
  const dirName = root.dir ? path.posix.basename(root.dir) : (snapshot.repository ? snapshot.repository.split('/')[1] : 'skill');
  let name = typeof data.name === 'string' && data.name.trim() ? data.name.trim() : null;
  if (!name) {
    name = dirName;
    local.push({ severity: 'warning', code: 'missing_name', path: root.entry, message: 'SKILL.md has no name; using the folder name.' });
  }
  const id = slugify(name, slugify(dirName, 'skill'));
  if (id !== name) local.push({ severity: 'info', code: 'id_normalized', path: root.entry, message: `Skill name "${name}" normalized to id "${id}".` });
  let description = typeof data.description === 'string' ? data.description.replace(/\s+/g, ' ').trim() : '';
  if (!description) {
    description = firstParagraph(fm.body);
    local.push({ severity: 'warning', code: 'missing_description', path: root.entry, message: 'SKILL.md has no description; using the first paragraph.' });
  }
  const meta = data.metadata && typeof data.metadata === 'object' && !Array.isArray(data.metadata) ? data.metadata : {};

  // Files owned by this skill (nested skills own their own files).
  const files = [];
  for (const f of snapshot.files) {
    if (f.outsideScope) continue;
    if (!(root.dir === '' || f.path.startsWith(`${root.dir}/`))) continue;
    const owner = ownerOf(f.path);
    if (!owner || owner.dir !== root.dir) continue;
    if (root.dir === '' && /(^|\/)agents\/[^/]+\.md$/i.test(f.path)) continue;
    const rel = root.dir ? f.path.slice(root.dir.length + 1) : f.path;
    files.push({ path: f.path, role: roleFor(rel, f.category), size: f.size, contentIncluded: f.contentIncluded });
  }

  // References: walk Markdown links and path mentions from SKILL.md through referenced docs.
  const references = [];
  const sharedReferences = [];
  const graph = new Map();
  const queue = [root.entry];
  const visited = new Set();
  const scriptRefs = new Map();
  while (queue.length) {
    const from = queue.shift();
    if (visited.has(from)) continue;
    visited.add(from);
    const body = contents[from];
    if (body == null) continue;
    const edges = [];
    for (const target of extractTargets(body)) {
      if (target.external) continue;
      const fromOwner = ownerOf(from);
      const baseDir = fromOwner ? fromOwner.dir : root.dir;
      const resolved = resolveTarget(from, target, baseDir, fileIndex);
      const status = resolved
        ? (fileIndex.get(resolved).outsideScope ? 'outside_scope' : 'ok')
        : (targetInScope(from, target, baseDir, snapshot.paths) ? 'missing' : 'outside_scope');
      if (!resolved && status === 'missing' && target.kind === 'script') {
        local.push({ severity: 'info', code: 'unresolved_script_mention', path: from, message: `Script mention not found in source: ${target.raw}` });
        continue;
      }
      const ref = { from, target: target.raw, resolved: resolved || null, status, kind: target.kind };
      if (!references.some((r) => r.from === ref.from && r.target === ref.target)) references.push(ref);
      if (resolved) {
        edges.push(resolved);
        const inSkill = root.dir === '' || resolved.startsWith(`${root.dir}/`);
        if (!inSkill && !sharedReferences.includes(resolved) && !SKILL_FILE.test(path.posix.basename(resolved))) sharedReferences.push(resolved);
        if (/\.(md|markdown|mdx|txt)$/i.test(resolved) && contents[resolved] != null && !SKILL_FILE.test(path.posix.basename(resolved))) queue.push(resolved);
      }
      if (target.kind === 'script') scriptRefs.set(target.raw, resolved || null);
    }
    graph.set(from, edges);
  }
  for (const r of references) {
    if (r.status === 'missing') local.push({ severity: 'warning', code: 'missing_reference', path: r.from, message: `Reference not found: ${r.target}` });
  }
  for (const cycle of findCycles(graph)) {
    local.push({ severity: 'info', code: 'circular_reference', path: cycle[0], message: `Circular reference: ${cycle.join(' -> ')}` });
  }

  // Requirements: frontmatter tools + text detectors over the skill's own Markdown.
  const reqText = [];
  for (const f of files) {
    if (contents[f.path] == null) continue;
    if (!['instructions', 'reference', 'document', 'template', 'example'].includes(f.role)) continue;
    reqText.push(f.path);
  }
  let requirements = [];
  for (const p of reqText) {
    const body = contents[p];
    const declared = p === root.entry ? asList(data['allowed-tools'] || data.tools || data.allowed_tools) : [];
    requirements.push(...detectRequirements(p, body, declared, sectionsOf(body)));
  }
  for (const [raw, resolved] of scriptRefs) {
    const ext = path.posix.extname(raw).toLowerCase();
    const runtime = ext === '.py' ? 'runtime.python' : ext === '.ps1' ? 'runtime.powershell' : ext === '.sh' ? 'runtime.shell' : ext === '.rb' ? 'runtime.ruby' : ext === '.pl' ? 'runtime.perl' : 'runtime.node';
    const evidence = findEvidence(contents, reqText, raw);
    const optional = evidence.every((e) => e.optional);
    requirements.push({ id: `script:${resolved || raw}`, kind: 'script', name: resolved || raw, required: !optional, evidence: evidence.slice(0, MAX_EVIDENCE), resolved: !!resolved });
    requirements.push({ id: `runtime:${runtime}`, kind: 'runtime', name: runtime, required: !optional, evidence: evidence.slice(0, 1) });
  }
  requirements = finalizeRequirements(requirements);
  if (files.some((f) => f.role === 'script')) {
    if (!requirements.some((r) => r.kind === 'script')) {
      requirements.push({ id: 'script:bundled', kind: 'script', name: 'bundled scripts', required: false, evidence: [] });
    }
  }

  const io = detectIo(data, fm.body);
  const license = normalizeSpdx(typeof data.license === 'string' ? data.license : (typeof meta.license === 'string' ? meta.license : null))
    || (snapshot.license && snapshot.license.spdx) || null;
  const tracked = files.map((f) => f.path).concat(sharedReferences);
  const trackedFiles = tracked.map((p) => {
    const f = fileIndex.get(p);
    return { path: p, sha256: f ? f.sha256 : null, blobSha: f ? f.blobSha : null };
  });
  const relativeContentHash = hashJson(files.map((f) => {
    const src = fileIndex.get(f.path);
    return { p: root.dir ? f.path.slice(root.dir.length + 1) : f.path, h: src.sha256 || src.blobSha };
  }));
  for (const d of local) {
    if (!diagnostics.some((x) => x.code === d.code && x.path === d.path && x.message === d.message)) diagnostics.push(d);
  }
  const sizeChars = files.reduce((n, f) => n + (contents[f.path] ? contents[f.path].length : 0), 0);
  const textForRelations = files.filter((f) => contents[f.path] != null && f.role !== 'license').map((f) => contents[f.path]).join('\n');
  return {
    id,
    name,
    description: redactSecrets(description).slice(0, 1000),
    path: root.dir,
    entry: root.entry,
    category: typeof meta.category === 'string' ? meta.category : (typeof data.category === 'string' ? data.category : null),
    tags: asList(data.tags || meta.tags).slice(0, 20),
    version: typeof meta.version === 'string' || typeof meta.version === 'number' ? String(meta.version) : (typeof data.version === 'string' ? data.version : null),
    author: typeof meta.author === 'string' ? meta.author : (typeof data.author === 'string' ? data.author : null),
    license,
    metadata: sanitizeMetadata(data),
    files,
    sections: sectionsOf(fm.body).map(({ level, heading }) => ({ level, heading })).slice(0, 200),
    references,
    sharedReferences,
    relatedSkills: [],
    subSkills: [],
    agents: [],
    requirements,
    io,
    profile: 'knowledge',
    portability: 'knowledge_only',
    contentHash: hashJson(trackedFiles),
    trackedFiles,
    sizeChars,
    diagnostics: local,
    duplicateOf: null,
    relativeContentHash,
    textForRelations,
  };
}

function extractTargets(body) {
  const out = [];
  const seen = new Set();
  const add = (raw, kind) => {
    const clean = raw.replace(/[#?].*$/, '').replace(/[).,;:]+$/, '');
    if (!clean || seen.has(`${kind}:${clean}`)) return;
    const external = /^[a-z][a-z0-9+.-]*:/i.test(clean) || clean.startsWith('//') || /^(www\.)?[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}\//i.test(clean);
    // Placeholders such as [text](url) are not file references.
    if (!external && !/\.[a-z0-9]{1,6}$/i.test(clean) && !clean.endsWith('/')) return;
    seen.add(`${kind}:${clean}`);
    out.push({ raw: clean, kind, external });
  };
  let m;
  MD_LINK.lastIndex = 0;
  while ((m = MD_LINK.exec(body))) {
    const target = m[1];
    if (target.startsWith('#') || /^mailto:/i.test(target)) continue;
    add(safeDecode(target), /\.(py|sh|ps1|js|cjs|mjs|ts|rb|pl)$/i.test(target) ? 'script' : 'link');
  }
  PATH_REF.lastIndex = 0;
  while ((m = PATH_REF.exec(body))) add(m[1], /\.(py|sh|ps1|js|cjs|mjs|ts|rb|pl)$/i.test(m[1]) ? 'script' : 'mention');
  SCRIPT_REF.lastIndex = 0;
  while ((m = SCRIPT_REF.exec(body))) {
    if (/^(e\.g|i\.e|node\.js|next\.js|vue\.js|react\.js)$/i.test(m[1])) continue;
    add(m[1], 'script');
  }
  return out;
}

function safeDecode(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

function stripVar(target) {
  const m = /^\$\{([A-Z_]+)\}\/(.*)$/.exec(target);
  if (!m) return { rootRelative: false, rest: target };
  // ${..._SKILL_DIR} style variables point at the skill folder; other variables at the source root.
  return { rootRelative: !/SKILL/.test(m[1]), skillRelative: /SKILL/.test(m[1]), rest: m[2] };
}

function resolveTarget(from, target, skillDir, fileIndex) {
  if (target.external) return null;
  const { rootRelative, skillRelative, rest } = stripVar(target.raw);
  const candidates = [];
  if (skillRelative) candidates.push(resolveVirtual(`${skillDir ? `${skillDir}/` : ''}SKILL.md`, rest));
  else if (!rootRelative) {
    candidates.push(resolveVirtual(from, rest));
    if (skillDir) candidates.push(resolveVirtual(`${skillDir}/SKILL.md`, rest));
  }
  candidates.push(resolveVirtual('ROOT', rest));
  for (const c of candidates) if (c && fileIndex.has(c)) return c;
  if (target.kind === 'script') {
    const base = path.posix.basename(rest);
    const matches = [...fileIndex.keys()].filter((p) => path.posix.basename(p) === base);
    if (matches.length === 1) return matches[0];
  }
  return null;
}

function targetInScope(from, target, skillDir, paths) {
  const { rest, skillRelative } = stripVar(target.raw);
  const candidate = skillRelative ? resolveVirtual(`${skillDir ? `${skillDir}/` : ''}SKILL.md`, rest) : (resolveVirtual(from, rest) || resolveVirtual(`${skillDir ? `${skillDir}/` : ''}SKILL.md`, rest));
  return candidate ? inScope(candidate, paths) : false;
}

function findCycles(graph) {
  const cycles = [];
  const state = new Map();
  const stack = [];
  const visit = (node) => {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) || []) {
      if (!graph.has(next)) continue;
      if (state.get(next) === 1) {
        const start = stack.indexOf(next);
        cycles.push([...stack.slice(start), next]);
      } else if (!state.get(next)) visit(next);
    }
    stack.pop();
    state.set(node, 2);
  };
  for (const node of graph.keys()) if (!state.get(node)) visit(node);
  return cycles.slice(0, 20);
}

function findEvidence(contents, paths, needle) {
  const out = [];
  for (const p of paths) {
    const body = contents[p];
    if (!body) continue;
    let idx = body.indexOf(needle);
    while (idx >= 0 && out.length < MAX_EVIDENCE) {
      const sections = sectionsOf(body);
      const excerpt = excerptAt(body, idx);
      const heading = headingAt(sections, idx);
      out.push({ path: p, line: lineOf(body, idx), excerpt, optional: OPTIONAL_HINT.test(excerpt) || OPTIONAL_HINT.test(heading || '') });
      idx = body.indexOf(needle, idx + needle.length);
    }
  }
  return out;
}

function detectRequirements(filePath, body, declaredTools, sections) {
  const out = [];
  for (const tool of declaredTools) {
    const key = String(tool).replace(/\(.*$/, '').trim().toLowerCase();
    const mapped = TOOL_ALIASES[key] || (key.startsWith('mcp__') ? { kind: 'mcp', name: `mcp.${key.split('__').slice(1).join('.')}` } : { kind: 'tool', name: `tool.${slugify(key)}` });
    out.push({ id: `${mapped.kind}:${mapped.name}`, kind: mapped.kind, name: mapped.name, required: true, declared: true, evidence: [{ path: filePath, line: 1, excerpt: `declared tool: ${String(tool).slice(0, 60)}`, optional: false }] });
  }
  for (const det of TEXT_DETECTORS) {
    det.re.lastIndex = 0;
    let m;
    while ((m = det.re.exec(body))) {
      const mapped = det.map(m);
      if (!mapped) continue;
      const excerpt = excerptAt(body, m.index);
      const heading = headingAt(sections, m.index);
      const optional = OPTIONAL_HINT.test(excerpt) || OPTIONAL_HINT.test(heading || '');
      out.push({ id: `${mapped.kind}:${mapped.name}`, kind: mapped.kind, name: mapped.name, required: !optional, evidence: [{ path: filePath, line: lineOf(body, m.index), excerpt, optional }] });
    }
  }
  return out;
}

function finalizeRequirements(list) {
  const map = new Map();
  for (const r of list) {
    const existing = map.get(r.id);
    if (!existing) {
      map.set(r.id, { id: r.id, kind: r.kind, name: r.name, required: !!r.required, declared: !!r.declared, evidence: (r.evidence || []).slice(0, MAX_EVIDENCE), ...(r.resolved !== undefined ? { resolved: r.resolved } : {}), ...(r.via ? { via: r.via } : {}) });
      continue;
    }
    existing.required = existing.required || !!r.required;
    existing.declared = existing.declared || !!r.declared;
    for (const e of r.evidence || []) if (existing.evidence.length < MAX_EVIDENCE) existing.evidence.push(e);
  }
  return [...map.values()].map((r) => ({ ...r, evidence: r.evidence.map(({ path: p, line, excerpt }) => ({ path: p, line, excerpt })) }))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
}

function detectIo(data, body) {
  const inputs = [];
  const outputs = [];
  const hint = typeof data['argument-hint'] === 'string' ? data['argument-hint'] : (typeof data.argument_hint === 'string' ? data.argument_hint : null);
  if (hint) for (const m of hint.matchAll(/[[<]([^\]>]+)[\]>]/g)) inputs.push({ name: slugify(m[1], 'input'), source: 'argument-hint', description: m[1] });
  if (data.inputs && typeof data.inputs === 'object') for (const k of Object.keys(data.inputs)) inputs.push({ name: slugify(k), source: 'frontmatter', description: String(data.inputs[k]).slice(0, 200) });
  const sections = sectionsOf(body);
  for (const s of sections) {
    if (/\b(output|deliverables?|report format|returns?|result)\b/i.test(s.heading)) outputs.push({ name: slugify(s.heading), source: 'section', description: s.heading });
    if (/\b(input|arguments?|parameters?|usage)\b/i.test(s.heading)) inputs.push({ name: slugify(s.heading), source: 'section', description: s.heading });
  }
  return { inputs: inputs.slice(0, 20), outputs: outputs.slice(0, 20) };
}

const RUNTIME_KINDS = new Set(['script', 'runtime', 'browser', 'shell', 'credential', 'external_api', 'mcp']);
const DATA_KINDS = new Set(['network', 'filesystem', 'agent', 'tool']);

/** knowledge: no required external needs; host_data: needs data/tools a host can supply; external_runtime: needs code, browsers or credentials. */
const DELEGATION = /\b(sub-?agents?|agents?|delegat\w*|spawn\w*|dispatch\w*|Task tool)\b/i;

/**
 * Does a skill's text delegate to this agent definition? A bare name mention is enough only when no
 * skill shares the agent's name; otherwise the line must read as delegation ("spawn the x agent"),
 * so a pointer to the skill of the same name does not pull in the agent's tools and source.
 */
function mentionsAgent(text, agent, skillNames) {
  const name = agent.name || '';
  if (name.length < 4 || !/[-_]/.test(name)) return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|[^A-Za-z0-9_-])${escaped}($|[^A-Za-z0-9_-])`);
  if (!re.test(text)) return false;
  if (!skillNames.has(name)) return true;
  return String(text).split('\n').some((line) => re.test(line) && DELEGATION.test(line));
}

function profileOf(skill) {
  const required = skill.requirements.filter((r) => r.required);
  if (required.some((r) => RUNTIME_KINDS.has(r.kind))) return 'external_runtime';
  if (required.some((r) => DATA_KINDS.has(r.kind) && r.name !== 'filesystem.read') || skill.io.inputs.length) return 'host_data';
  return 'knowledge';
}

/** Static estimate of how a skill can be ported. The porting agent and validator have the final say. */
function portabilityOf(skill) {
  const required = skill.requirements.filter((r) => r.required);
  const kinds = new Set(required.map((r) => r.kind));
  if (kinds.has('credential') || kinds.has('external_api') || kinds.has('mcp')) return 'needs_external_service';
  if (kinds.has('script') || kinds.has('runtime') || kinds.has('browser') || kinds.has('shell')) return 'needs_substitution';
  if (required.some((r) => r.name !== 'filesystem.read') || skill.io.inputs.length) return 'needs_host_data';
  return 'knowledge_only';
}

module.exports = { discover, portabilityOf, CATALOG_SCHEMA, extractTargets, detectRequirements, profileOf, sectionsOf };
