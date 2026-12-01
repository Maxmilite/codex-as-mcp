import { execFile } from 'node:child_process';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * Root-fenced filesystem and shell escape hatches.
 *
 * Every path is checked against the realpath of its nearest existing ancestor
 * so symlinks cannot walk out of the directory configured via --cwd.
 */

const EXEC_TIMEOUT_MS = 10 * 60 * 1000;

const fail = (msg) => {
  throw new Error(msg);
};

export async function resolveInside(root, rel) {
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    fail(`${rel} is outside ${root}`);
  }

  let probe = abs;
  for (let depth = 0; depth < 64; depth++) {
    try {
      const real = await realpath(probe);
      if (real !== root && !real.startsWith(root + path.sep)) {
        fail(`${rel} resolves to ${real}, which is outside ${root}`);
      }
      return abs;
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  return abs;
}

export async function runExec(root, args = {}) {
  const cwd = args.cwd ? await resolveInside(root, String(args.cwd)) : root;
  const started = Date.now();
  return await new Promise((resolve) => {
    execFile(
      'bash',
      ['-lc', String(args.command ?? '')],
      { cwd, timeout: EXEC_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, env: process.env },
      (err, stdout, stderr) => {
        resolve({
          stdout,
          stderr,
          code: typeof err?.code === 'number' ? err.code : 0,
          signal: err?.signal ?? null,
          timedOut: Boolean(err?.killed) && Date.now() - started >= EXEC_TIMEOUT_MS,
        });
      },
    );
  });
}

export async function runRead(root, args = {}) {
  const full = await resolveInside(root, String(args.path ?? ''));
  let content;
  try {
    content = await readFile(full, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') fail(`File not found: ${args.path}`);
    if (err?.code === 'EISDIR') fail(`${args.path} is a directory; use codex_exec with ls to list it.`);
    throw err;
  }
  const lines = content.split('\n');
  const offset = Math.max(1, Number(args.offset ?? 1));
  const limit = Math.min(2000, Math.max(1, Number(args.limit ?? 400)));
  const slice = lines.slice(offset - 1, offset - 1 + limit);
  const numbered = slice.map((line, i) => `${String(offset + i).padStart(5)}  ${line}`).join('\n');
  const more =
    offset - 1 + slice.length < lines.length ? `\n… ${lines.length} lines total; pass offset to read further.` : '';
  return numbered + more;
}

export async function runWrite(root, args = {}) {
  const full = await resolveInside(root, String(args.path ?? ''));
  const content = String(args.content ?? '');
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, content, 'utf8');
  return `wrote ${args.path} (${Buffer.byteLength(content)} bytes)`;
}

export async function runEdit(root, args = {}) {
  const full = await resolveInside(root, String(args.path ?? ''));
  const before = await readFile(full, 'utf8');
  const oldText = String(args.oldText ?? '');
  const newText = String(args.newText ?? '');
  if (!oldText) fail('oldText must not be empty.');

  const count = before.split(oldText).length - 1;
  if (count === 0) {
    fail(`oldText was not found in ${args.path}. Read the file and copy exact characters including indentation.`);
  }
  if (count > 1 && !args.replaceAll) {
    fail(
      `oldText matches ${count} times in ${args.path}. Extend it with surrounding lines so it is unique, or set replaceAll. Nothing was written.`,
    );
  }
  const after = args.replaceAll ? before.split(oldText).join(newText) : before.replace(oldText, newText);
  await writeFile(full, after, 'utf8');
  return `edited ${args.path}: ${count} replacement(s)`;
}
