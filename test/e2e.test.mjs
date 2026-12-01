import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CodexBridge } from '../client/bridge.mjs';

/**
 * Full end-to-end tests:
 *   - Real Express + MCP StreamableHTTP Relay process
 *   - Real CodexBridge (AppServerClient + RelayClient + workspace gate)
 *   - Faithful fake Codex 0.172.0 app-server over stdio JSONL
 *   - Real dual auth (MCP_BEARER_TOKEN vs AGENT_TOKEN separation)
 *   - Approval gate, steer mid-flight, abort, compact, thread fork/revert
 *   - Keepalive auto-reconnect across full Relay restart!
 */

const PORT = 18992;
const AGENT_TOKEN = 'test-agent-secret-0123456789';
const MCP_TOKEN = 'test-mcp-bearer-9876543210';
const ROOT = path.resolve(import.meta.dirname, '..');
const FAKE_CODEX = path.join(ROOT, 'test', 'fake-codex-app-server.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, { timeout = 12_000, interval = 60 } = {}) {
  const started = Date.now();
  for (;;) {
    try {
      const value = await fn();
      if (value) return value;
    } catch {
      // retry
    }
    if (Date.now() - started > timeout) throw new Error('timed out waiting');
    await sleep(interval);
  }
}

async function mcpRaw(name, args, token = MCP_TOKEN) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
  };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`http://127.0.0.1:${PORT}/mcp`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const body = await res.text();
  if (res.status !== 200) return { status: res.status, body };
  const json =
    body.startsWith('event:') || body.startsWith('data:')
      ? JSON.parse(body.split('\n').find((l) => l.startsWith('data: ')).slice(6))
      : JSON.parse(body);
  return { status: res.status, result: json.result ?? { isError: true, content: [{ type: 'text', text: JSON.stringify(json.error) }] } };
}

async function mcp(name, args, token = MCP_TOKEN) {
  const out = await mcpRaw(name, args, token);
  assert.equal(out.status, 200, `Expected HTTP 200 for ${name}, got ${out.status}: ${out.body}`);
  return out.result;
}

const textOf = (result) => (result.content ?? []).map((b) => b.text ?? '').join('\n');

function startRelay(stateDir, extraEnv = {}) {
  const proc = spawn(process.execPath, ['server/index.mjs'], {
    cwd: ROOT,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(PORT),
      STATE_DIR: stateDir,
      AGENT_TOKEN,
      MCP_BEARER_TOKEN: MCP_TOKEN,
      POLL_HOLD_SEC: '2',
      AGENT_TTL_SEC: '8',
      RECONNECT_GRACE_SEC: '30',
      ...extraEnv,
    },
  });
  let logs = '';
  proc.stderr.on('data', (b) => {
    logs += b;
  });
  return { proc, getLogs: () => logs };
}

test('codex-as-mcp end to end: auth, codex app-server, approvals, steer, compact, threads, keepalive reconnect', async (t) => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'codex-bridge-state-'));
  const workDir = await mkdtemp(path.join(tmpdir(), 'codex-bridge-work-'));
  await writeFile(path.join(workDir, 'notes.txt'), 'alpha\nbeta\ngamma\n');
  const realWorkDir = await realpath(workDir);

  let relay = startRelay(stateDir);
  let bridge = null;

  t.after(async () => {
    await bridge?.shutdown().catch(() => {});
    relay?.proc?.kill('SIGKILL');
    await rm(stateDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  });

  await waitFor(() => fetch(`http://127.0.0.1:${PORT}/healthz`).then((r) => r.ok)).catch(() => {
    throw new Error(`relay failed to start:\n${relay.getLogs()}`);
  });

  // 1. Auth isolation: no token or AGENT_TOKEN must be rejected on /mcp
  assert.equal((await mcpRaw('codex_status', {}, null)).status, 401);
  assert.equal((await mcpRaw('codex_status', {}, AGENT_TOKEN)).status, 401);

  // 2. Cold status when no bridge connected
  const cold = await mcp('codex_status', {});
  assert.match(textOf(cold), /No codex-bridge agent is connected/);

  // 3. Connect real CodexBridge backed by fake Codex 0.172.0 app-server
  const approvals = [];
  let approvalDecision = 'accept';
  const stateEvents = [];

  bridge = new CodexBridge({
    root: workDir,
    mode: 'confirm',
    codexBin: process.execPath,
    codexArgs: [FAKE_CODEX],
    relayOptions: { pollTimeoutMs: 5000, minBackoffMs: 150, maxBackoffMs: 500 },
    ui: {
      onRelayState: (ev) => stateEvents.push(ev),
      confirmApproval: async (req) => {
        approvals.push(req);
        return approvalDecision;
      },
    },
  });

  await bridge.connect({ url: `http://127.0.0.1:${PORT}`, token: AGENT_TOKEN, name: 'linux-dev', cwd: workDir });
  await waitFor(() => fetch(`http://127.0.0.1:${PORT}/healthz`).then((r) => r.json()).then((h) => h.agents === 1));

  // 4. codex_ask drives real app-server handshake + thread/start + turn/start
  const ask1 = await mcp('codex_ask', { prompt: 'inspect the repo' });
  assert.match(textOf(ask1), /fake-codex\(gpt-6\.2\): ok/);
  assert.match(textOf(ask1), /thread=thr_/);

  // 5. codex_status shows live root, threadId, token usage, and keepalive stats
  const status1 = await mcp('codex_status', {});
  const statusText = textOf(status1);
  assert.match(statusText, new RegExp(realWorkDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(statusText, /context\s+50k \/ 200k tokens \(25%\)/);
  assert.match(statusText, /codex_app_server\/0\.172\.0-fake/);

  // 6. Codex protocol approval gate (confirm mode asks before shell execution)
  approvalDecision = 'decline';
  const askDenied = await mcp('codex_ask', { prompt: '[APPROVE_CMD:rm -rf dist] clean dist' });
  assert.equal(approvals.length, 1);
  assert.match(approvals[0].detail, /rm -rf dist/);
  assert.match(textOf(askDenied), /denied\(rm -rf dist\)/);

  approvalDecision = 'accept';
  const askApproved = await mcp('codex_ask', { prompt: '[APPROVE_CMD:npm test] run tests' });
  assert.equal(approvals.length, 2);
  assert.match(textOf(askApproved), /ran\(npm test\)=accept/);

  // 7. Workspace escape hatches + directory fence + confirmation gate
  const readRes = await mcp('codex_read', { path: 'notes.txt', offset: 2, limit: 2 });
  assert.match(textOf(readRes), /^\s+2\s+beta\n\s+3\s+gamma/m);

  const escaped = await mcp('codex_read', { path: '../../etc/hosts' });
  assert.equal(escaped.isError, true);
  assert.match(textOf(escaped), /outside/);

  approvalDecision = 'decline';
  const writeDenied = await mcp('codex_write', { path: 'notes.txt', content: 'clobbered' });
  assert.equal(writeDenied.isError, true);
  assert.equal(await readFile(path.join(workDir, 'notes.txt'), 'utf8'), 'alpha\nbeta\ngamma\n');

  approvalDecision = 'accept';
  const edited = await mcp('codex_edit', { path: 'notes.txt', oldText: 'beta', newText: 'BETA' });
  assert.match(textOf(edited), /1 replacement/);
  assert.equal(await readFile(path.join(workDir, 'notes.txt'), 'utf8'), 'alpha\nBETA\ngamma\n');

  // 8. Mid-flight codex_steer + async codex_task waitSec!
  // Wait window minimum is 5s in schema; start a 7s slow turn, waitSec=5 -> returns taskId,
  // then steer while busy, then collect with codex_task(waitSec=10)!
  const slowStart = await mcp('codex_ask', { prompt: '[SLOW:7000] run long suite', waitSec: 5 });
  const slowText = textOf(slowStart);
  const taskMatch = /task id:\s+(\S+)/.exec(slowText);
  assert.ok(taskMatch, `Expected task id in slow ask response:\n${slowText}`);
  const slowTaskId = taskMatch[1];
  assert.match(slowText, /running: npm test/, 'live progress was streamed to relay');

  const steerRes = await mcp('codex_steer', { prompt: 'skip flaky e2e and report unit results only' });
  assert.match(textOf(steerRes), /Steered active turn/);

  const slowDone = await mcp('codex_task', { taskId: slowTaskId, waitSec: 10 });
  assert.match(textOf(slowDone), /steered=\[skip flaky e2e and report unit results only\]/);

  // 9. Abort a slow turn cleanly via codex_task(abort=true)
  const abortStart = await mcp('codex_ask', { prompt: '[SLOW:20000] huge job', waitSec: 5 });
  const abortTaskId = /task id:\s+(\S+)/.exec(textOf(abortStart))[1];
  const abortAck = await mcp('codex_task', { taskId: abortTaskId, abort: true });
  assert.match(textOf(abortAck), /Asked linux-dev to interrupt/);
  const abortFinal = await mcp('codex_task', { taskId: abortTaskId, waitSec: 5 });
  assert.match(textOf(abortFinal), /was aborted/);

  // 10. Compaction reports before/after tokens
  const compacted = await mcp('codex_compact', {});
  assert.match(textOf(compacted), /context compacted: \d+ → \d+ tokens/);

  // 11. Thread management: list, fork, revert
  const listRes = await mcp('codex_thread', { action: 'list' });
  const turnIds = [...textOf(listRes).matchAll(/\b(turn_\d+)\b/g)].map((m) => m[1]);
  assert.ok(turnIds.length >= 2, `Expected >=2 turns in list:\n${textOf(listRes)}`);

  const forkRes = await mcp('codex_thread', { action: 'fork', lastTurnId: turnIds[turnIds.length - 1] });
  assert.match(textOf(forkRes), /Forked thread/);

  const listAfterFork = await mcp('codex_thread', { action: 'list' });
  const forkedTurns = [...textOf(listAfterFork).matchAll(/\b(turn_\d+)\b/g)].map((m) => m[1]);
  assert.equal(forkedTurns.length, 1);

  const revertRes = await mcp('codex_thread', { action: 'revert', beforeTurnId: forkedTurns[0] });
  assert.match(textOf(revertRes), /Reverted conversation history/);

  // 12. KEEPALIVE AUTO-RECONNECT ACROSS FULL RELAY RESTART!
  relay.proc.kill('SIGKILL');
  await sleep(600);
  assert.ok(
    stateEvents.some((e) => e.status === 'reconnecting'),
    'bridge detected relay drop and entered reconnecting state',
  );

  // Restart relay on the same port; bridge MUST automatically re-hello without user intervention!
  relay = startRelay(stateDir);
  await waitFor(() => fetch(`http://127.0.0.1:${PORT}/healthz`).then((r) => r.json()).then((h) => h.agents === 1), {
    timeout: 12_000,
  });

  assert.ok(bridge.relay.reconnects >= 1, `expected reconnects >= 1, got ${bridge.relay.reconnects}`);
  const afterRestart = await mcp('codex_ask', { prompt: 'still alive after relay restart?' });
  assert.match(textOf(afterRestart), /fake-codex\(gpt-6\.2\): ok/);

  // 13. Clean disconnect
  await bridge.disconnect();
  await waitFor(() => fetch(`http://127.0.0.1:${PORT}/healthz`).then((r) => r.json()).then((h) => h.agents === 0));
});
