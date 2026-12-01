import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

/**
 * Zero-dependency reader for Codex CLI named profiles (`codex -p <profile>`).
 *
 * Supports both:
 *   1. Profile-v2 overlay file: $CODEX_HOME/<profile>.config.toml
 *   2. Classic TOML section:    [profiles.<profile>] (and nested tables) inside $CODEX_HOME/config.toml
 *
 * Returns raw TOML-formatted `-c key=value` overrides so strings, numbers,
 * booleans, arrays, and inline tables are passed verbatim to `codex -c ...`.
 */

function stripTomlComment(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function splitTablePath(header) {
  const parts = [];
  let cur = '';
  let quote = null;
  let escaped = false;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i];
    if (quote) {
      if (quote === '"' && escaped) {
        cur += ch;
        escaped = false;
      } else if (quote === '"' && ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '.') {
      parts.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (cur.trim() || parts.length) parts.push(cur.trim());
  return parts.filter(Boolean);
}

function unquoteTomlScalar(raw) {
  const t = raw.trim();
  if (t.startsWith('"') && t.endsWith('"')) {
    try {
      return JSON.parse(t);
    } catch {
      return t.slice(1, -1);
    }
  }
  if (t.startsWith("'") && t.endsWith("'")) {
    return t.slice(1, -1);
  }
  return t;
}

function formatKeySegment(seg) {
  return /^[A-Za-z0-9_-]+$/.test(seg) ? seg : JSON.stringify(seg);
}

/**
 * Parse a TOML document into a list of `{ path: string[], rawValue: string }` entries.
 * Handles basic single-line values, quoted keys, multi-line arrays/inline-tables,
 * and skips `[[array_of_tables]]` blocks outside our target profile cleanly.
 */
export function parseTomlEntries(content) {
  const entries = [];
  const lines = content.split(/\r?\n/);
  let section = [];
  let pendingKey = null;
  let pendingVal = '';
  let bracketDepth = 0;

  const countBalance = (str) => {
    let delta = 0;
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (inDouble) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inDouble = false;
        continue;
      }
      if (inSingle) {
        if (ch === "'") inSingle = false;
        continue;
      }
      if (ch === '"') inDouble = true;
      else if (ch === "'") inSingle = true;
      else if (ch === '[' || ch === '{') delta++;
      else if (ch === ']' || ch === '}') delta--;
    }
    return delta;
  };

  for (const rawLine of lines) {
    const clean = stripTomlComment(rawLine).trim();
    if (!clean) continue;

    if (pendingKey) {
      pendingVal += ` ${clean}`;
      bracketDepth += countBalance(clean);
      if (bracketDepth <= 0) {
        entries.push({ path: pendingKey, rawValue: pendingVal.trim() });
        pendingKey = null;
        pendingVal = '';
        bracketDepth = 0;
      }
      continue;
    }

    if (clean.startsWith('[[')) {
      // Array of tables: record path with marker so it does not merge into parent section.
      const inner = clean.replace(/^\[\[/, '').replace(/\]\]$/, '').trim();
      section = [...splitTablePath(inner), '__aot__'];
      continue;
    }

    if (clean.startsWith('[') && clean.endsWith(']')) {
      const inner = clean.slice(1, -1).trim();
      section = splitTablePath(inner);
      continue;
    }

    const eq = clean.indexOf('=');
    if (eq <= 0) continue;
    const keyParts = splitTablePath(clean.slice(0, eq).trim());
    const val = clean.slice(eq + 1).trim();
    if (!keyParts.length || !val) continue;

    const fullPath = [...section, ...keyParts];
    const balance = countBalance(val);
    if (balance > 0) {
      pendingKey = fullPath;
      pendingVal = val;
      bracketDepth = balance;
    } else {
      entries.push({ path: fullPath, rawValue: val });
    }
  }

  return entries;
}

export function resolveCodexHome(codexHome = null, env = process.env) {
  return codexHome || env.CODEX_HOME || path.join(homedir(), '.codex');
}

/**
 * Load a named Codex profile into `-c key=value` CLI override strings.
 */
export async function loadCodexProfileOverrides(profileName, { codexHome = null, env = process.env } = {}) {
  const home = resolveCodexHome(codexHome, env);
  const collected = new Map(); // dottedKey -> rawValue
  const sources = [];

  // 1. Classic [profiles.<name>] inside $CODEX_HOME/config.toml
  const mainConfigPath = path.join(home, 'config.toml');
  try {
    const raw = await readFile(mainConfigPath, 'utf8');
    const entries = parseTomlEntries(raw);
    let matched = false;
    for (const e of entries) {
      if (e.path[0] === 'profiles' && e.path[1] === profileName && e.path.length >= 3 && !e.path.includes('__aot__')) {
        const key = e.path.slice(2).map(formatKeySegment).join('.');
        collected.set(key, e.rawValue);
        matched = true;
      }
    }
    if (matched) sources.push(`${mainConfigPath} [profiles.${profileName}]`);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  // 2. Profile-v2 overlay file: $CODEX_HOME/<name>.config.toml (takes precedence)
  const overlayPath = path.join(home, `${profileName}.config.toml`);
  try {
    const raw = await readFile(overlayPath, 'utf8');
    const entries = parseTomlEntries(raw);
    let matched = false;
    for (const e of entries) {
      if (!e.path.length || e.path.includes('__aot__')) continue;
      if (e.path[0] === 'profiles') continue;
      const key = e.path.map(formatKeySegment).join('.');
      collected.set(key, e.rawValue);
      matched = true;
    }
    if (matched) sources.push(overlayPath);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  const cliOverrides = [];
  for (const [key, rawValue] of collected) {
    cliOverrides.push(`${key}=${rawValue}`);
  }

  const summary = {
    model: collected.has('model') ? unquoteTomlScalar(collected.get('model')) : null,
    modelProvider: collected.has('model_provider') ? unquoteTomlScalar(collected.get('model_provider')) : null,
    effort: collected.has('model_reasoning_effort') ? unquoteTomlScalar(collected.get('model_reasoning_effort')) : null,
    sandbox: collected.has('sandbox_mode') ? unquoteTomlScalar(collected.get('sandbox_mode')) : null,
    serviceTier: collected.has('service_tier') ? unquoteTomlScalar(collected.get('service_tier')) : null,
  };

  return {
    found: sources.length > 0,
    sources,
    cliOverrides,
    summary,
  };
}
