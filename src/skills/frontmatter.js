'use strict';

/**
 * Minimal, dependency-free YAML frontmatter reader for SKILL.md and agent files.
 * Supports the subset used by skill manifests: maps, lists, quoted and plain scalars,
 * folded (>) and literal (|) block scalars, inline [a, b] lists and simple {a: b} maps.
 * It never executes tags or anchors and never throws: problems are returned as `errors`.
 */

const MAX_FRONTMATTER_CHARS = 64 * 1024;
const MAX_DEPTH = 16;

function splitFrontmatter(text) {
  const source = String(text == null ? '' : text).replace(/^﻿/, '');
  const match = /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(source);
  if (!match) {
    if (/^---[ \t]*\r?\n/.test(source)) return { raw: null, body: source, unterminated: true };
    return { raw: null, body: source, unterminated: false };
  }
  return { raw: match[1], body: source.slice(match[0].length), unterminated: false };
}

function parseFrontmatter(text) {
  const { raw, body, unterminated } = splitFrontmatter(text);
  const errors = [];
  if (unterminated) errors.push({ code: 'frontmatter_unterminated', message: 'Frontmatter starts with --- but has no closing ---.' });
  if (raw == null) return { data: {}, body, errors, present: false };
  if (raw.length > MAX_FRONTMATTER_CHARS) {
    errors.push({ code: 'frontmatter_too_large', message: 'Frontmatter exceeds 64 KiB and was ignored.' });
    return { data: {}, body, errors, present: true };
  }
  const lines = raw.split(/\r?\n/).map((line) => line.replace(/\t/g, '  '));
  let data = {};
  try {
    const parsed = parseBlock(lines, 0, 0, errors, 0);
    if (parsed.value && typeof parsed.value === 'object' && !Array.isArray(parsed.value)) data = parsed.value;
    else if (parsed.value !== null && parsed.value !== undefined) errors.push({ code: 'frontmatter_not_mapping', message: 'Frontmatter must be a key/value mapping.' });
  } catch (err) {
    errors.push({ code: 'frontmatter_malformed', message: String(err.message || err) });
  }
  return { data, body, errors, present: true };
}

function indentOf(line) {
  const m = /^( *)/.exec(line);
  return m ? m[1].length : 0;
}

function isBlank(line) {
  return /^\s*(#.*)?$/.test(line);
}

function nextContent(lines, i) {
  while (i < lines.length && isBlank(lines[i])) i++;
  return i;
}

function parseBlock(lines, start, indent, errors, depth) {
  if (depth > MAX_DEPTH) throw new Error('Frontmatter nesting is too deep.');
  let i = nextContent(lines, start);
  if (i >= lines.length) return { value: null, next: i };
  const first = lines[i];
  const firstIndent = indentOf(first);
  if (firstIndent < indent) return { value: null, next: i };
  const blockIndent = firstIndent;
  if (/^\s*-(\s|$)/.test(first)) return parseList(lines, i, blockIndent, errors, depth);
  return parseMap(lines, i, blockIndent, errors, depth);
}

function parseMap(lines, start, indent, errors, depth) {
  const out = {};
  let i = start;
  while (i < lines.length) {
    i = nextContent(lines, i);
    if (i >= lines.length) break;
    const line = lines[i];
    const lineIndent = indentOf(line);
    if (lineIndent < indent) break;
    if (lineIndent > indent) {
      errors.push({ code: 'frontmatter_indentation', message: `Unexpected indentation at line ${i + 1}.` });
      i++;
      continue;
    }
    const m = /^\s*("[^"]*"|'[^']*'|[^:#][^:]*?)\s*:(?:\s+(.*)|\s*)$/.exec(line);
    if (!m) {
      errors.push({ code: 'frontmatter_malformed_line', message: `Cannot parse line ${i + 1}.` });
      i++;
      continue;
    }
    const key = unquote(m[1].trim());
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      errors.push({ code: 'frontmatter_forbidden_key', message: `Key ${key} is not allowed.` });
      i++;
      continue;
    }
    const rest = m[2] === undefined ? '' : stripComment(m[2]).trim();
    if (Object.prototype.hasOwnProperty.call(out, key)) errors.push({ code: 'frontmatter_duplicate_key', message: `Duplicate key ${key}.` });
    if (rest === '' ) {
      const child = parseBlock(lines, i + 1, indent + 1, errors, depth + 1);
      out[key] = child.value === null ? null : child.value;
      i = child.next;
    } else if (/^[>|][+-]?\d*$/.test(rest)) {
      const block = parseBlockScalar(lines, i + 1, indent, rest);
      out[key] = block.value;
      i = block.next;
    } else {
      out[key] = parseScalar(rest, errors);
      i++;
    }
  }
  return { value: out, next: i };
}

function parseList(lines, start, indent, errors, depth) {
  const out = [];
  let i = start;
  while (i < lines.length) {
    i = nextContent(lines, i);
    if (i >= lines.length) break;
    const line = lines[i];
    const lineIndent = indentOf(line);
    if (lineIndent < indent) break;
    const m = /^(\s*)-(?:\s+(.*)|\s*)$/.exec(line);
    if (!m || lineIndent !== indent) break;
    const rest = m[2] === undefined ? '' : stripComment(m[2]).trim();
    if (rest === '') {
      const child = parseBlock(lines, i + 1, indent + 1, errors, depth + 1);
      out.push(child.value);
      i = child.next;
    } else if (/^("[^"]*"|'[^']*'|[^:#\s][^:]*?)\s*:(\s|$)/.test(rest) && !/^["'[{]/.test(rest)) {
      // "- key: value" starts a mapping item. Re-parse it as a map indented past the dash.
      const itemIndent = indent + (line.length - line.trimStart().length - indent) + 2;
      const synthetic = lines.slice();
      synthetic[i] = ' '.repeat(itemIndent) + rest;
      const child = parseMap(synthetic, i, itemIndent, errors, depth + 1);
      out.push(child.value);
      i = child.next;
    } else {
      out.push(parseScalar(rest, errors));
      i++;
    }
  }
  return { value: out, next: i };
}

function parseBlockScalar(lines, start, parentIndent, header) {
  const folded = header[0] === '>';
  const chomp = header.includes('-') ? 'strip' : (header.includes('+') ? 'keep' : 'clip');
  const collected = [];
  let i = start;
  let blockIndent = null;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') { collected.push(''); i++; continue; }
    const ind = indentOf(line);
    if (ind <= parentIndent) break;
    if (blockIndent === null) blockIndent = ind;
    if (ind < blockIndent) break;
    collected.push(line.slice(blockIndent));
    i++;
  }
  while (collected.length && collected[collected.length - 1] === '' && chomp !== 'keep') collected.pop();
  let value;
  if (folded) {
    value = '';
    for (let k = 0; k < collected.length; k++) {
      const piece = collected[k];
      if (piece === '') value += '\n';
      else if (k > 0 && collected[k - 1] !== '' && !/^\s/.test(piece)) value += ` ${piece}`;
      else value += (value && !value.endsWith('\n') ? '\n' : '') + piece;
    }
  } else {
    value = collected.join('\n');
  }
  if (chomp === 'clip' && value) value += '\n';
  return { value, next: i };
}

function stripComment(text) {
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '#' && (i === 0 || /\s/.test(text[i - 1]))) return text.slice(0, i);
  }
  return text;
}

function unquote(text) {
  if (text.length >= 2 && text[0] === '"' && text[text.length - 1] === '"') {
    try { return JSON.parse(text); } catch { return text.slice(1, -1); }
  }
  if (text.length >= 2 && text[0] === "'" && text[text.length - 1] === "'") return text.slice(1, -1).replace(/''/g, "'");
  return text;
}

function splitFlow(inner) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let current = '';
  for (const c of inner) {
    if (quote) { current += c; if (c === quote) quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; current += c; continue; }
    if (c === '[' || c === '{') depth++;
    if (c === ']' || c === '}') depth--;
    if (c === ',' && depth === 0) { parts.push(current.trim()); current = ''; continue; }
    current += c;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function parseScalar(text, errors) {
  const value = text.trim();
  if (value.startsWith('&') || value.startsWith('*') || value.startsWith('!')) {
    errors.push({ code: 'frontmatter_unsupported_feature', message: 'YAML anchors, aliases and tags are not supported.' });
    return value;
  }
  if ((value.startsWith('[') && !value.endsWith(']')) || (value.startsWith('{') && !value.endsWith('}')) || /^["'](?![\s\S]*["']$)/.test(value)) {
    errors.push({ code: 'frontmatter_malformed_value', message: `Unterminated value: ${value.slice(0, 40)}` });
    return null;
  }
  if (value.startsWith('[') && value.endsWith(']')) return splitFlow(value.slice(1, -1)).map((p) => parseScalar(p, errors));
  if (value.startsWith('{') && value.endsWith('}')) {
    const out = {};
    for (const part of splitFlow(value.slice(1, -1))) {
      const idx = part.indexOf(':');
      if (idx < 0) { errors.push({ code: 'frontmatter_malformed_line', message: `Bad inline map entry: ${part}` }); continue; }
      const key = unquote(part.slice(0, idx).trim());
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      out[key] = parseScalar(part.slice(idx + 1), errors);
    }
    return out;
  }
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) return unquote(value);
  if (/^(true|True|TRUE)$/.test(value)) return true;
  if (/^(false|False|FALSE)$/.test(value)) return false;
  if (/^(null|Null|NULL|~)$/.test(value)) return null;
  if (/^-?\d+$/.test(value) && value.length < 16) return Number(value);
  if (/^-?\d+\.\d+$/.test(value) && value.length < 24) return Number(value);
  return value;
}

module.exports = { parseFrontmatter, splitFrontmatter };
