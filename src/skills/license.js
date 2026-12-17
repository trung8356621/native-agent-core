'use strict';

const path = require('node:path');

/**
 * Best-effort SPDX detection from license text. A result is a hint for the host and the user,
 * not legal advice. Unknown licenses block activation unless the host acknowledges them.
 */
const LICENSE_RULES = [
  { spdx: 'MIT', test: /permission is hereby granted, free of charge, to any person obtaining a copy/i, redistributable: true },
  { spdx: 'Apache-2.0', test: /apache license[\s,]+version 2\.0/i, redistributable: true },
  { spdx: 'BSD-3-Clause', test: /redistribution and use in source and binary forms[\s\S]*neither the name/i, redistributable: true },
  { spdx: 'BSD-2-Clause', test: /redistribution and use in source and binary forms/i, redistributable: true },
  { spdx: 'ISC', test: /permission to use, copy, modify, and\/or distribute this software for any purpose/i, redistributable: true },
  { spdx: 'MPL-2.0', test: /mozilla public license,? (version|v\.?) ?2\.0/i, redistributable: true },
  { spdx: 'Unlicense', test: /this is free and unencumbered software released into the public domain/i, redistributable: true },
  { spdx: 'CC0-1.0', test: /cc0 1\.0 universal/i, redistributable: true },
  { spdx: 'AGPL-3.0', test: /gnu affero general public license/i, redistributable: 'conditional' },
  { spdx: 'LGPL-3.0', test: /gnu lesser general public license/i, redistributable: 'conditional' },
  { spdx: 'GPL-3.0', test: /gnu general public license[\s\S]{0,200}version 3/i, redistributable: 'conditional' },
  { spdx: 'GPL-2.0', test: /gnu general public license[\s\S]{0,200}version 2/i, redistributable: 'conditional' },
  { spdx: 'CC-BY-4.0', test: /creative commons attribution 4\.0/i, redistributable: 'conditional' },
  { spdx: 'CC-BY-NC-4.0', test: /creative commons attribution-noncommercial/i, redistributable: false },
];

const SPDX_SHORT = {
  mit: 'MIT', 'apache-2.0': 'Apache-2.0', apache2: 'Apache-2.0', 'bsd-3-clause': 'BSD-3-Clause', 'bsd-2-clause': 'BSD-2-Clause',
  isc: 'ISC', 'mpl-2.0': 'MPL-2.0', unlicense: 'Unlicense', 'cc0-1.0': 'CC0-1.0', 'gpl-3.0': 'GPL-3.0', 'gpl-2.0': 'GPL-2.0',
  'agpl-3.0': 'AGPL-3.0', 'lgpl-3.0': 'LGPL-3.0', 'cc-by-4.0': 'CC-BY-4.0', 'cc-by-nc-4.0': 'CC-BY-NC-4.0',
};

function ruleFor(spdx) {
  return LICENSE_RULES.find((r) => r.spdx === spdx) || null;
}

function normalizeSpdx(value) {
  if (!value || typeof value !== 'string') return null;
  const key = value.trim().toLowerCase();
  return SPDX_SHORT[key] || null;
}

function classifyText(text) {
  const body = String(text || '');
  for (const rule of LICENSE_RULES) if (rule.test.test(body)) return { spdx: rule.spdx, redistributable: rule.redistributable, confidence: 'high' };
  const pointer = /\b(MIT|Apache-2\.0|BSD-3-Clause|BSD-2-Clause|ISC|MPL-2\.0|GPL-3\.0|GPL-2\.0)\b\s+License/i.exec(body);
  if (pointer) {
    const spdx = normalizeSpdx(pointer[1]);
    const rule = ruleFor(spdx);
    return { spdx, redistributable: rule ? rule.redistributable : 'unknown', confidence: 'medium' };
  }
  return { spdx: null, redistributable: 'unknown', confidence: 'none' };
}

/** Pick the license that governs the selected scope: in-scope first, then nearest ancestor, then root. */
function detectLicense(files, scopePaths = ['']) {
  const licenseFiles = files.filter((f) => /^(license|licence|copying)(\.[a-z]+)?$/i.test(path.posix.basename(f.path)));
  if (!licenseFiles.length) return { spdx: null, redistributable: 'unknown', confidence: 'none', path: null, files: [] };
  const ranked = licenseFiles.map((f) => {
    const dir = path.posix.dirname(f.path) === '.' ? '' : path.posix.dirname(f.path);
    const depth = dir ? dir.split('/').length : 0;
    const inScope = scopePaths.some((s) => s && (dir === s || dir.startsWith(`${s}/`)));
    return { f, score: (inScope ? 200 : 0) + (dir === '' ? 100 : 0) - depth };
  }).sort((a, b) => b.score - a.score);
  const per = licenseFiles.map((f) => ({ path: f.path, ...classifyText(f.text) }));
  const primary = per.find((p) => p.path === ranked[0].f.path);
  // A short per-folder notice that points to the root license inherits the root result.
  const root = per.find((p) => !p.path.includes('/') && p.spdx);
  const chosen = primary.spdx ? primary : (root || primary);
  return { spdx: chosen.spdx, redistributable: chosen.redistributable, confidence: chosen.confidence, path: chosen.path, files: per };
}

function extractAuthors(files) {
  const authors = new Set();
  for (const f of files) {
    const re = /^[ \t#*>-]*copyright\s+(?:\(c\)\s*|©\s*)?(?:\d{4}(?:\s*[-–]\s*\d{4})?,?\s*)?([^\n<]{2,80})/gim;
    let m;
    while ((m = re.exec(String(f.text || '')))) {
      const name = m[1].replace(/\s+all rights reserved\.?/i, '').replace(/[.,;\s]+$/, '').trim();
      if (name && !/^(holder|owner|notice|and|the|law)\b/i.test(name) && !/holders?|permission notice/i.test(name) && ![...authors].some((a) => a.toLowerCase() === name.toLowerCase())) authors.add(name);
      if (authors.size >= 10) break;
    }
  }
  return [...authors];
}

module.exports = { detectLicense, extractAuthors, classifyText, normalizeSpdx, LICENSE_RULES };
