import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

/**
 * Zero-dependency reader for Codex CLI named profiles (`codex -p <profile>`).
 *
 * Supports both:
 *   1. Classic TOML section:    [profiles.<profile>] (and nested tables) inside $CODEX_HOME/config.toml
 *   2. Profile-v2 overlay file: $CODEX_HOME/<profile>.config.toml
 *
 * Emits `-c key=value` overrides safely: Codex CLI's `-c` parser splits the LHS
 * naively on `.`, so any table containing keys with `.`, `/`, or other non-bare
 * characters (e.g. `[tui.model_availability_nux]` with `"gpt-6.2" = 1`, or
 * `[projects."/home/user/repo"]`) is emitted as a TOML inline table on the RHS,
 * which Codex parses with its full TOML parser.
 */

const BARE_KEY_RE = /^[A-Za-z0-9_-]+$/;

export function expandHome(p) {
  if (!p) return p;
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return path.join(homedir(), p.slice(2));
  return p;
}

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
  return BARE_KEY_RE.test(seg) ? seg : JSON.stringify(seg);
}

/**
 * Parse a TOML document into a list of `{ path: string[], rawValue: string }` entries.
 * Handles single-line values, quoted/dotted keys, multi-line arrays/inline-tables,
 * and multi-line basic/literal strings (`"""` / `'''`).
 */
export function parseTomlEntries(content) {
  const entries = [];
  const lines = content.split(/\r?\n/);
  let section = [];
  let pendingKey = null;
  let pendingVal = '';
  let bracketDepth = 0;
  let multilineDelim = null; // '"""' | "'''" | null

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
    if (multilineDelim) {
      const endIdx = rawLine.indexOf(multilineDelim);
      if (endIdx >= 0) {
        pendingVal += `\n${rawLine.slice(0, endIdx)}`;
        // Convert multiline string to single-line JSON/TOML basic string so `-c` stays single-line safe.
        const body = pendingVal.replace(/^\n/, '');
        entries.push({ path: pendingKey, rawValue: JSON.stringify(body) });
        pendingKey = null;
        pendingVal = '';
        multilineDelim = null;
      } else {
        pendingVal += `\n${rawLine}`;
      }
      continue;
    }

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
    const rawRhs = rawLine.slice(rawLine.indexOf('=') + 1).trim();
    const val = clean.slice(eq + 1).trim();
    if (!keyParts.length || !rawRhs) continue;

    const fullPath = [...section, ...keyParts];

    if (rawRhs.startsWith('"""') || rawRhs.startsWith("'''")) {
      const delim = rawRhs.slice(0, 3);
      const afterOpen = rawRhs.slice(3);
      const closeIdx = afterOpen.indexOf(delim);
      if (closeIdx >= 0) {
        entries.push({ path: fullPath, rawValue: JSON.stringify(afterOpen.slice(0, closeIdx)) });
      } else {
        pendingKey = fullPath;
        pendingVal = afterOpen;
        multilineDelim = delim;
      }
      continue;
    }

    if (!val) continue;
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

const LEAF = Symbol('tomlLeaf');

function insertIntoTree(root, keyPath, rawValue) {
  let node = root;
  for (let i = 0; i < keyPath.length - 1; i++) {
    const seg = keyPath[i];
    if (!node.has(seg) || node.get(seg)?.[LEAF]) {
      node.set(seg, new Map());
    }
    node = node.get(seg);
  }
  node.set(keyPath[keyPath.length - 1], { [LEAF]: true, rawValue });
}

function serializeInlineTable(map) {
  const parts = [];
  for (const [k, v] of map) {
    const key = formatKeySegment(k);
    if (v?.[LEAF]) {
      parts.push(`${key} = ${v.rawValue}`);
    } else if (v instanceof Map) {
      parts.push(`${key} = ${serializeInlineTable(v)}`);
    }
  }
  return `{ ${parts.join(', ')} }`;
}

function treeToCliOverrides(node, prefix = [], out = []) {
  // Check whether any direct child key needs quoting (contains `.`, `/`, spaces, etc.).
  // If so, we MUST serialize this whole table as a TOML inline table on the RHS so
  // Codex CLI's naive `.` splitter on the LHS never splits a quoted key in half.
  const hasNonBareChild = [...node.keys()].some((k) => !BARE_KEY_RE.test(k));
  if (prefix.length > 0 && hasNonBareChild) {
    out.push(`${prefix.join('.')}=${serializeInlineTable(node)}`);
    return out;
  }

  for (const [k, v] of node) {
    if (!BARE_KEY_RE.test(k)) {
      // Top-level non-bare key cannot be passed cleanly via -c; skip safely.
      continue;
    }
    const nextPrefix = [...prefix, k];
    if (v?.[LEAF]) {
      out.push(`${nextPrefix.join('.')}=${v.rawValue}`);
    } else if (v instanceof Map) {
      treeToCliOverrides(v, nextPrefix, out);
    }
  }
  return out;
}

export function resolveCodexHome(codexHome = null, env = process.env) {
  return expandHome(codexHome || env.CODEX_HOME || path.join(homedir(), '.codex'));
}

/**
 * Load a named Codex profile into `-c key=value` CLI override strings.
 */
export async function loadCodexProfileOverrides(profileName, { codexHome = null, env = process.env } = {}) {
  const home = resolveCodexHome(codexHome, env);
  const tree = new Map();
  const topScalars = new Map();
  const sources = [];

  const record = (relPath, rawValue) => {
    insertIntoTree(tree, relPath, rawValue);
    if (relPath.length === 1) topScalars.set(relPath[0], rawValue);
  };

  // 1. Classic [profiles.<name>] inside $CODEX_HOME/config.toml
  const mainConfigPath = path.join(home, 'config.toml');
  try {
    const raw = await readFile(mainConfigPath, 'utf8');
    const entries = parseTomlEntries(raw);
    let matched = false;
    for (const e of entries) {
      if (e.path[0] === 'profiles' && e.path[1] === profileName && e.path.length >= 3 && !e.path.includes('__aot__')) {
        record(e.path.slice(2), e.rawValue);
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
      record(e.path, e.rawValue);
      matched = true;
    }
    if (matched) sources.push(overlayPath);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  const cliOverrides = treeToCliOverrides(tree);

  const summary = {
    model: topScalars.has('model') ? unquoteTomlScalar(topScalars.get('model')) : null,
    modelProvider: topScalars.has('model_provider') ? unquoteTomlScalar(topScalars.get('model_provider')) : null,
    effort: topScalars.has('model_reasoning_effort') ? unquoteTomlScalar(topScalars.get('model_reasoning_effort')) : null,
    sandbox: topScalars.has('sandbox_mode') ? unquoteTomlScalar(topScalars.get('sandbox_mode')) : null,
    serviceTier: topScalars.has('service_tier') ? unquoteTomlScalar(topScalars.get('service_tier')) : null,
  };

  return {
    found: sources.length > 0,
    sources,
    cliOverrides,
    summary,
  };
}
