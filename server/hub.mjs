import { randomBytes } from 'node:crypto';

/**
 * Pure in-memory relay state (no HTTP).
 *
 * Key upgrades over simple long-polling:
 *   1. Session identity (`sessionId`): distinguishes a reconnecting agent from
 *      a `--force` takeover by a different terminal, preventing takeover loops.
 *   2. Reconnect grace window (`reconnectGraceMs`): when an agent's lease
 *      expires mid-task due to a transient network drop, in-flight tasks stay
 *      alive so the agent can reconnect and deliver the finished result.
 *   3. Live progress reporting (`progress()`): updates running task progress
 *      and refreshes lease liveness during long Codex turns.
 *   4. Control-call bypass: `status`, `abort`, and `steer` are delivered
 *      immediately even while the agent reports `busy=1`.
 */

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const CONTROL_KINDS = new Set(['abort', 'status', 'steer']);
const MAX_PROGRESS_NOTES = 20;

export class HubError extends Error {
  constructor(message, { status = 400, code = 'bad_request' } = {}) {
    super(message);
    this.name = 'HubError';
    this.status = status;
    this.code = code;
  }
}

const id = () => randomBytes(6).toString('hex');

export class Hub {
  constructor({
    log = () => {},
    ttlMs = 45_000,
    holdMs = 25_000,
    reconnectGraceMs = 180_000,
    taskTtlMs = 3_600_000,
    now = Date.now,
  } = {}) {
    this.log = log;
    this.ttlMs = ttlMs;
    this.holdMs = holdMs;
    this.reconnectGraceMs = reconnectGraceMs;
    this.taskTtlMs = taskTtlMs;
    this.now = now;
    this.agents = new Map();
    this.calls = new Map();
    this.tasks = new Map();
    this.seq = 0;
  }

  // -- agent side -----------------------------------------------------------

  hello({ name, sessionId, cwd, model, effort, sandbox, mode, pid, force = false } = {}) {
    if (!name || !NAME_RE.test(name)) {
      throw new HubError(`agent name must match ${NAME_RE} — got ${JSON.stringify(name)}`);
    }
    this.sweep();
    const sid = sessionId || `s_${id()}`;
    const existing = this.agents.get(name);

    // Same bridge session reconnecting after a dropped poll, lease expiry, or
    // transient outage: reattach cleanly without failing in-flight tasks.
    if (existing && existing.sessionId === sid) {
      this.release(existing);
      const t = this.now();
      const wasOffline = !existing.online;
      existing.cwd = cwd ?? existing.cwd;
      existing.model = model ?? existing.model;
      existing.effort = effort ?? existing.effort;
      existing.sandbox = sandbox ?? existing.sandbox;
      existing.mode = mode ?? existing.mode;
      existing.pid = pid ?? existing.pid;
      existing.lastSeen = t;
      existing.online = true;
      existing.offlineAt = null;
      existing.reconnectedAt = t;
      existing.reconnectCount += 1;

      for (const task of this.tasks.values()) {
        if (task.agent === name && task.status === 'running') {
          task.disconnectedSince = null;
        }
      }

      this.log(
        `agent "${name}" reattached (session ${sid.slice(0, 10)}, reconnect #${existing.reconnectCount}${wasOffline ? ', recovered from offline grace' : ''})`,
      );
      return {
        name,
        sessionId: sid,
        reattached: true,
        reconnectCount: existing.reconnectCount,
        cwd: existing.cwd,
        model: existing.model,
        connectedAt: existing.connectedAt,
      };
    }

    if (existing && existing.online && this.isLive(existing) && !force) {
      const since = new Date(existing.connectedAt).toISOString().slice(11, 16);
      throw new HubError(
        `agent "${name}" is already connected (since ${since}Z, cwd ${existing.cwd}). ` +
          `Run /connect ${name} --force to take over.`,
        { status: 409, code: 'name_taken' },
      );
    }

    if (existing) {
      this.drop(name, 'replaced by a new connection');
    }

    const t = this.now();
    const agent = {
      name,
      sessionId: sid,
      cwd: cwd ?? '',
      model: model ?? '',
      effort: effort ?? '',
      sandbox: sandbox ?? '',
      mode: mode ?? 'confirm',
      pid: pid ?? null,
      connectedAt: t,
      reconnectedAt: null,
      reconnectCount: 0,
      lastSeen: t,
      online: true,
      offlineAt: null,
      queue: [],
      holders: [],
    };
    this.agents.set(name, agent);
    this.log(`agent "${name}" connected (cwd ${agent.cwd || '?'}, model ${agent.model || '?'})`);
    return {
      name,
      sessionId: sid,
      reattached: false,
      reconnectCount: 0,
      cwd: agent.cwd,
      model: agent.model,
      connectedAt: agent.connectedAt,
    };
  }

  /**
   * Heartbeat + work inbox in one held-GET request.
   *
   * While `busy=true`, only control calls (`abort`, `status`, `steer`) are
   * delivered; normal work stays queued until the agent is idle.
   */
  poll(name, { busy = false, sessionId = null, signal } = {}) {
    this.sweep();
    const agent = this.live(name, sessionId);
    agent.lastSeen = this.now();
    agent.online = true;
    agent.offlineAt = null;

    const deliverable = busy ? (call) => CONTROL_KINDS.has(call.kind) : () => true;
    const calls = this.take(agent, deliverable);
    if (calls.length) return Promise.resolve({ calls });

    return new Promise((resolve) => {
      // A newer poll from the same agent replaces any stale open connection.
      this.release(agent);

      let done = false;
      const finish = (payload) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        const at = agent.holders.indexOf(holder);
        if (at >= 0) agent.holders.splice(at, 1);
        resolve(payload);
      };
      const onAbort = () => finish({ calls: [] });
      const timer = setTimeout(() => finish({ calls: [] }), this.holdMs);
      const holder = { deliverable, finish: () => finish({ calls: this.take(agent, deliverable) }) };

      if (signal) {
        if (signal.aborted) return finish({ calls: [] });
        signal.addEventListener('abort', onAbort, { once: true });
      }
      agent.holders.push(holder);
    });
  }

  /** Agent sends keepalive metadata or mid-turn progress for an active task. */
  progress(name, { sessionId = null, taskId = null, note = '', cwd, model, effort, mode } = {}) {
    this.sweep();
    const agent = this.agents.get(name);
    if (!agent) {
      throw new HubError(`Agent "${name}" is not connected.`, { status: 409, code: 'agent_not_connected' });
    }
    if (sessionId && agent.sessionId && agent.sessionId !== sessionId) {
      throw new HubError(`Agent "${name}" session was replaced by another connection.`, { status: 409, code: 'session_replaced' });
    }

    const t = this.now();
    agent.lastSeen = t;
    agent.online = true;
    agent.offlineAt = null;
    if (cwd !== undefined) agent.cwd = cwd;
    if (model !== undefined) agent.model = model;
    if (effort !== undefined) agent.effort = effort;
    if (mode !== undefined) agent.mode = mode;

    if (taskId) {
      const task = this.tasks.get(taskId);
      if (task && task.agent === name && task.status === 'running') {
        task.disconnectedSince = null;
        task.lastProgressAt = t;
        if (note) {
          task.progress.push({ at: t, text: String(note).slice(0, 300) });
          if (task.progress.length > MAX_PROGRESS_NOTES) {
            task.progress.splice(0, task.progress.length - MAX_PROGRESS_NOTES);
          }
        }
      }
    }
    return { ok: true };
  }

  /** Agent reports the outcome of a dispatched call (idempotent). */
  reply(name, callId, payload = {}) {
    this.sweep();
    const agent = this.agents.get(name);
    if (agent) {
      agent.lastSeen = this.now();
      if (!payload.sessionId || agent.sessionId === payload.sessionId) {
        agent.online = true;
        agent.offlineAt = null;
      }
    }

    const call = this.calls.get(callId);
    if (!call) {
      // Late / retried reply after sync wait timed out or duplicate POST:
      // still settle the task if it is running and taskId was provided.
      if (payload.taskId) {
        const task = this.tasks.get(payload.taskId);
        if (task && task.agent === name && task.status === 'running') {
          this.settle(payload.taskId, payload);
          return { ok: true, settledLateTask: true };
        }
      }
      return { ok: true, ignored: true };
    }
    this.calls.delete(callId);

    if (call.taskId) this.settle(call.taskId, payload);
    call.resolve(payload);
    return { ok: true };
  }

  bye(name, { sessionId = null } = {}) {
    this.sweep();
    const agent = this.agents.get(name);
    if (!agent) return { ok: true, already_gone: true };
    if (sessionId && agent.sessionId !== sessionId) {
      return { ok: true, ignored: true };
    }
    this.drop(name, 'agent disconnected');
    return { ok: true };
  }

  // -- client side ----------------------------------------------------------

  /** Connected agents (online first, plus offline agents still in reconnect grace). */
  list({ includeReconnecting = false } = {}) {
    this.sweep();
    return [...this.agents.values()]
      .filter((a) => (a.online && this.isLive(a)) || (includeReconnecting && !a.online))
      .map((a) => ({
        name: a.name,
        cwd: a.cwd,
        model: a.model,
        effort: a.effort,
        sandbox: a.sandbox,
        mode: a.mode,
        online: a.online,
        offlineAt: a.offlineAt,
        connectedAt: a.connectedAt,
        reconnectedAt: a.reconnectedAt,
        reconnectCount: a.reconnectCount,
        lastSeen: a.lastSeen,
        queued: a.queue.length,
        tasks: [...this.tasks.values()].filter((t) => t.agent === a.name && t.status === 'running').length,
      }));
  }

  pick(name) {
    const live = this.list({ includeReconnecting: false });
    if (name) {
      const found = live.find((a) => a.name === name);
      if (!found) {
        const all = this.list({ includeReconnecting: true });
        const reconnecting = all.find((a) => a.name === name && !a.online);
        if (reconnecting) {
          throw new HubError(
            `Agent "${name}" lost connection and is currently reconnecting (offline ${Math.round((this.now() - reconnecting.offlineAt) / 1000)}s). Retry shortly.`,
            { status: 409, code: 'agent_reconnecting' },
          );
        }
        throw new HubError(
          live.length
            ? `Agent "${name}" is not connected. Connected: ${live.map((a) => a.name).join(', ')}.`
            : `Agent "${name}" is not connected, and no codex-bridge session is currently connected.`,
          { status: 409, code: 'agent_not_connected' },
        );
      }
      return found.name;
    }
    if (!live.length) {
      const reconnecting = this.list({ includeReconnecting: true });
      if (reconnecting.length) {
        throw new HubError(
          `Codex agent(s) ${reconnecting.map((a) => a.name).join(', ')} temporarily disconnected and awaiting auto-reconnect. Retry in a few seconds.`,
          { status: 409, code: 'agent_reconnecting' },
        );
      }
      throw new HubError(
        'No codex-bridge agent is connected. Ask the user to run /connect in codex-bridge, then retry.',
        { status: 409, code: 'no_agent' },
      );
    }
    if (live.length === 1) return live[0].name;
    throw new HubError(
      `${live.length} agents are connected (${live.map((a) => `${a.name} in ${a.cwd || '?'}`).join('; ')}). Pass agent to choose one.`,
      { status: 409, code: 'agent_required' },
    );
  }

  issue({ agent, kind, args = {}, taskId = null, waitMs = 0 }) {
    const callId = `c_${id()}`;
    const call = { callId, agent, kind, args, taskId, queuedAt: this.now(), dispatched: false, resolve: () => {} };
    const done = new Promise((resolve) => {
      call.resolve = resolve;
    });

    const target = this.agents.get(agent);
    if (!target || !target.online) {
      throw new HubError(`Agent "${agent}" is not connected.`, { status: 409, code: 'agent_not_connected' });
    }
    target.queue.push(call);
    this.calls.set(callId, call);

    for (const holder of [...target.holders]) {
      if (holder.deliverable(call)) {
        holder.finish();
        break;
      }
    }

    if (!waitMs) return { callId, done };
    return {
      callId,
      done: Promise.race([
        done,
        new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), waitMs).unref?.()),
      ]),
    };
  }

  // -- tasks ----------------------------------------------------------------

  createTask({ agent, kind, summary }) {
    const taskId = `${agent}-${(++this.seq).toString(36)}`;
    const task = {
      id: taskId,
      agent,
      kind,
      summary,
      status: 'running',
      startedAt: this.now(),
      finishedAt: null,
      lastProgressAt: null,
      disconnectedSince: null,
      progress: [],
      result: null,
      error: null,
      waiters: [],
    };
    this.tasks.set(taskId, task);
    return { ...task, waiters: undefined };
  }

  task(taskId) {
    this.sweep();
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new HubError(`Unknown task "${taskId}". Tasks live for ${Math.round(this.taskTtlMs / 60000)} minutes.`, {
        status: 404,
        code: 'unknown_task',
      });
    }
    return {
      id: task.id,
      agent: task.agent,
      kind: task.kind,
      summary: task.summary,
      status: task.status,
      startedAt: task.startedAt,
      finishedAt: task.finishedAt,
      lastProgressAt: task.lastProgressAt,
      disconnectedSince: task.disconnectedSince,
      progress: [...task.progress],
      result: task.result,
      error: task.error,
    };
  }

  /** Wait up to `waitMs` for a running task to settle, returning its snapshot. */
  async waitForTask(taskId, waitMs = 0) {
    const current = this.task(taskId);
    if (current.status !== 'running' || waitMs <= 0) return current;

    const raw = this.tasks.get(taskId);
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const idx = raw.waiters.indexOf(finish);
        if (idx >= 0) raw.waiters.splice(idx, 1);
        resolve();
      };
      const timer = setTimeout(finish, waitMs);
      timer.unref?.();
      raw.waiters.push(finish);
    });
    return this.task(taskId);
  }

  settle(taskId, payload) {
    const task = this.tasks.get(taskId);
    if (!task || task.status !== 'running') return;
    task.finishedAt = this.now();
    task.disconnectedSince = null;
    if (payload?.aborted) {
      task.status = 'aborted';
      task.error = payload.error ?? 'aborted';
    } else if (payload?.ok === false) {
      task.status = 'failed';
      task.error = payload.error ?? 'agent reported failure';
    } else {
      task.status = 'done';
      task.result = payload?.result ?? null;
    }
    for (const wake of [...task.waiters]) wake();
    task.waiters.length = 0;
  }

  // -- internals ------------------------------------------------------------

  isLive(agent) {
    return this.now() - agent.lastSeen <= this.ttlMs;
  }

  live(name, sessionId = null) {
    const agent = this.agents.get(name);
    if (!agent) {
      throw new HubError(`Agent "${name}" is not connected.`, { status: 409, code: 'agent_not_connected' });
    }
    if (sessionId && agent.sessionId && agent.sessionId !== sessionId) {
      throw new HubError(`Agent "${name}" was taken over by another session.`, { status: 409, code: 'session_replaced' });
    }
    if (!agent.online || !this.isLive(agent)) {
      this.markOfflineOrDrop(agent);
      throw new HubError(`Agent "${name}" lease expired; re-register with /agent/hello.`, { status: 409, code: 'agent_expired' });
    }
    return agent;
  }

  take(agent, accept) {
    const picked = [];
    agent.queue = agent.queue.filter((call) => {
      if (!accept(call)) return true;
      call.dispatched = true;
      picked.push({ callId: call.callId, kind: call.kind, args: call.args, taskId: call.taskId });
      return false;
    });
    return picked;
  }

  release(agent) {
    for (const holder of [...agent.holders]) holder.finish();
  }

  hasInFlightWork(name) {
    for (const call of this.calls.values()) {
      if (call.agent === name && call.dispatched) return true;
    }
    for (const task of this.tasks.values()) {
      if (task.agent === name && task.status === 'running') return true;
    }
    return false;
  }

  markOfflineOrDrop(agent) {
    if (!agent.online) return;
    this.release(agent);

    // Fail queued calls that were never picked up so callers fail fast.
    for (const call of agent.queue.splice(0)) {
      this.calls.delete(call.callId);
      const err = 'agent lease expired before call was picked up';
      if (call.taskId) this.settle(call.taskId, { ok: false, error: err });
      call.resolve({ ok: false, error: err });
    }

    if (this.reconnectGraceMs > 0 && this.hasInFlightWork(agent.name)) {
      const t = this.now();
      agent.online = false;
      agent.offlineAt = t;
      for (const task of this.tasks.values()) {
        if (task.agent === agent.name && task.status === 'running' && !task.disconnectedSince) {
          task.disconnectedSince = t;
        }
      }
      this.log(`agent "${agent.name}" lease expired with in-flight work; entering ${Math.round(this.reconnectGraceMs / 1000)}s reconnect grace window`);
      return;
    }

    this.drop(agent.name, 'lease expired (no poll within the timeout)');
  }

  drop(name, reason) {
    const agent = this.agents.get(name);
    if (!agent) return;
    this.release(agent);
    this.agents.delete(name);

    for (const [callId, call] of this.calls) {
      if (call.agent !== name) continue;
      this.calls.delete(callId);
      if (call.taskId) this.settle(call.taskId, { ok: false, error: reason });
      call.resolve({ ok: false, error: reason });
    }
    for (const task of this.tasks.values()) {
      if (task.agent === name && task.status === 'running') {
        this.settle(task.id, { ok: false, error: reason });
      }
    }
    this.log(`agent "${name}" dropped: ${reason}`);
  }

  sweep() {
    const t = this.now();
    for (const agent of [...this.agents.values()]) {
      if (agent.online) {
        if (!this.isLive(agent)) {
          this.markOfflineOrDrop(agent);
        }
      } else if (t - (agent.offlineAt ?? agent.lastSeen) > this.reconnectGraceMs) {
        this.drop(agent.name, 'agent did not reconnect within the grace window');
      }
    }
    for (const [taskId, task] of this.tasks) {
      const ended = task.finishedAt ?? task.startedAt;
      if (task.status !== 'running' && t - ended > this.taskTtlMs) {
        this.tasks.delete(taskId);
      }
    }
  }
}
