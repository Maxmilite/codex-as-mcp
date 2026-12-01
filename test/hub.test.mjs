import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Hub } from '../server/hub.mjs';

test('Hub: sessionId prevents takeover loops and allows seamless same-session reattach', async () => {
  let clock = 1_000_000;
  const hub = new Hub({ ttlMs: 10_000, holdMs: 500, reconnectGraceMs: 60_000, now: () => clock });

  const h1 = hub.hello({ name: 'devbox', sessionId: 'sess-A', cwd: '/work' });
  assert.equal(h1.reattached, false);

  // Duplicate without --force rejects with 409 name_taken
  assert.throws(
    () => hub.hello({ name: 'devbox', sessionId: 'sess-B', cwd: '/other' }),
    (err) => err.code === 'name_taken' && err.status === 409,
  );

  // --force takeover succeeds; old sessionId gets session_replaced (not agent_expired)
  hub.hello({ name: 'devbox', sessionId: 'sess-B', cwd: '/other', force: true });
  assert.throws(
    () => hub.poll('devbox', { sessionId: 'sess-A' }),
    (err) => err.code === 'session_replaced' && err.status === 409,
  );

  // Old session calling bye must NOT drop the new session
  hub.bye('devbox', { sessionId: 'sess-A' });
  assert.equal(hub.list().length, 1);

  // Same session reattaches cleanly and increments reconnectCount
  const h2 = hub.hello({ name: 'devbox', sessionId: 'sess-B', cwd: '/other' });
  assert.equal(h2.reattached, true);
  assert.equal(h2.reconnectCount, 1);
});

test('Hub: in-flight task survives lease expiry within reconnectGraceMs and settles on reconnect', async () => {
  let clock = 1_000_000;
  const hub = new Hub({ ttlMs: 10_000, holdMs: 500, reconnectGraceMs: 60_000, now: () => clock });

  hub.hello({ name: 'devbox', sessionId: 'sess-1', cwd: '/repo' });
  const task = hub.createTask({ agent: 'devbox', kind: 'ask', summary: 'fix tests' });
  const { callId, done } = hub.issue({ agent: 'devbox', kind: 'ask', args: { prompt: 'fix tests' }, taskId: task.id });

  // Agent picks up the task
  const { calls } = await hub.poll('devbox', { busy: false, sessionId: 'sess-1' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].callId, callId);

  // Progress note updates task while running
  hub.progress('devbox', { sessionId: 'sess-1', taskId: task.id, note: 'running npm test' });
  assert.equal(hub.task(task.id).progress.at(-1).text, 'running npm test');

  // Network drops past ttlMs (15s > 10s), but within reconnectGraceMs (60s)
  clock += 15_000;
  hub.sweep();

  // Agent is no longer picked for NEW work, but task is STILL running in grace window
  assert.equal(hub.list().length, 0);
  assert.equal(hub.list({ includeReconnecting: true }).length, 1);
  const midSnap = hub.task(task.id);
  assert.equal(midSnap.status, 'running');
  assert.ok(midSnap.disconnectedSince != null);

  // Agent reconnects with the same sessionId 20s later and delivers the finished reply
  clock += 20_000;
  const re = hub.hello({ name: 'devbox', sessionId: 'sess-1', cwd: '/repo' });
  assert.equal(re.reattached, true);
  assert.equal(hub.task(task.id).disconnectedSince, null);

  hub.reply('devbox', callId, { ok: true, taskId: task.id, sessionId: 'sess-1', result: { text: 'all green' } });
  const settled = await done;
  assert.equal(settled.ok, true);
  assert.equal(hub.task(task.id).status, 'done');
  assert.equal(hub.task(task.id).result.text, 'all green');
});

test('Hub: task fails cleanly if agent never reconnects past reconnectGraceMs', async () => {
  let clock = 1_000_000;
  const hub = new Hub({ ttlMs: 10_000, holdMs: 500, reconnectGraceMs: 30_000, now: () => clock });

  hub.hello({ name: 'devbox', sessionId: 'sess-1', cwd: '/repo' });
  const task = hub.createTask({ agent: 'devbox', kind: 'ask', summary: 'long job' });
  hub.issue({ agent: 'devbox', kind: 'ask', args: { prompt: 'long job' }, taskId: task.id });
  await hub.poll('devbox', { busy: false, sessionId: 'sess-1' });

  // Expire lease -> enters offline grace at t=1_015_000
  clock += 15_000;
  hub.sweep();
  assert.equal(hub.task(task.id).status, 'running');

  // Exceed grace window (+35s > 30s)
  clock += 35_000;
  hub.sweep();
  assert.equal(hub.task(task.id).status, 'failed');
  assert.match(hub.task(task.id).error, /grace window/);
});

test('Hub: steer, status, and abort bypass busy=1 while ask waits in queue', async () => {
  const hub = new Hub({ ttlMs: 10_000, holdMs: 500 });
  hub.hello({ name: 'devbox', sessionId: 'sess-1', cwd: '/repo' });

  hub.issue({ agent: 'devbox', kind: 'ask', args: { prompt: 'second ask' } });
  hub.issue({ agent: 'devbox', kind: 'steer', args: { prompt: 'stop hedging' } });
  hub.issue({ agent: 'devbox', kind: 'status', args: {} });

  // Busy poll gets ONLY steer + status; second ask stays queued
  const busyRes = await hub.poll('devbox', { busy: true, sessionId: 'sess-1' });
  assert.deepEqual(
    busyRes.calls.map((c) => c.kind).sort(),
    ['status', 'steer'],
  );

  // Idle poll then gets the queued ask
  const idleRes = await hub.poll('devbox', { busy: false, sessionId: 'sess-1' });
  assert.deepEqual(
    idleRes.calls.map((c) => c.kind),
    ['ask'],
  );
});
