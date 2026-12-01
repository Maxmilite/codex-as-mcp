import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';

/**
 * Outbound-only HTTPS relay link with keepalive, infinite auto-reconnect,
 * automatic re-registration on lease expiry / relay restart, and an idempotent
 * reply retry queue so finished local work is never lost during brief outages.
 */

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });

class ApiError extends Error {
  constructor(message, { status = 0, code = 'network_error' } = {}) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export class RelayClient extends EventEmitter {
  constructor({
    pollTimeoutMs = 40_000,
    apiTimeoutMs = 15_000,
    minBackoffMs = 1000,
    maxBackoffMs = 15_000,
    isBusy = () => false,
    getMeta = () => ({}),
    onCall = () => {},
  } = {}) {
    super();
    this.pollTimeoutMs = pollTimeoutMs;
    this.apiTimeoutMs = apiTimeoutMs;
    this.minBackoffMs = minBackoffMs;
    this.maxBackoffMs = maxBackoffMs;
    this.isBusy = isBusy;
    this.getMeta = getMeta;
    this.onCall = onCall;

    this.active = false;
    this.status = 'disconnected'; // 'disconnected' | 'connecting' | 'connected' | 'reconnecting'
    this.url = '';
    this.token = '';
    this.name = '';
    this.sessionId = '';
    this.connectedAt = null;
    this.disconnectedAt = null;
    this.reconnects = 0;
    this.consecutiveFailures = 0;
    this.lastError = null;

    this.controller = null;
    this.pollWake = null;
    this.pendingReplies = new Map(); // callId -> { callId, taskId, payload, attempts }
    this.flushing = false;
  }

  get telemetry() {
    return {
      status: this.status,
      name: this.name || null,
      url: this.url || null,
      sessionId: this.sessionId || null,
      reconnects: this.reconnects,
      consecutiveFailures: this.consecutiveFailures,
      pendingReplies: this.pendingReplies.size,
      lastError: this.lastError,
      connectedAt: this.connectedAt,
    };
  }

  #headers() {
    return {
      authorization: `Bearer ${this.token}`,
      'content-type': 'application/json',
    };
  }

  async #post(route, body, { timeoutMs = this.apiTimeoutMs } = {}) {
    const signal = AbortSignal.timeout(timeoutMs);
    let res;
    try {
      res = await fetch(`${this.url}${route}`, {
        method: 'POST',
        headers: this.#headers(),
        body: JSON.stringify(body),
        signal,
      });
    } catch (err) {
      throw new ApiError(err instanceof Error ? err.message : String(err), { status: 0, code: 'network_error' });
    }
    const json = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new ApiError(json.error || `${res.status} ${res.statusText}`, {
        status: res.status,
        code: json.code || `http_${res.status}`,
      });
    }
    return json;
  }

  #setStatus(next, info = {}) {
    if (this.status === next && !info.forceEmit) return;
    const prev = this.status;
    this.status = next;
    this.emit('state', { status: next, prev, ...info });
  }

  /** Establish initial registration and start the persistent keepalive poll loop. */
  async connect({ url, token, name, force = false }) {
    if (this.active) {
      throw new Error(`Already connected as "${this.name}". Run /disconnect first.`);
    }
    this.url = url.replace(/\/$/, '');
    this.token = token;
    this.name = name.toLowerCase();
    this.sessionId = `s_${randomBytes(8).toString('hex')}`;
    this.reconnects = 0;
    this.consecutiveFailures = 0;
    this.lastError = null;
    this.disconnectedAt = null;
    this.#setStatus('connecting');

    try {
      const hello = await this.#post('/agent/hello', {
        name: this.name,
        sessionId: this.sessionId,
        pid: process.pid,
        force: Boolean(force),
        ...this.getMeta(),
      });
      this.active = true;
      this.connectedAt = Date.now();
      this.controller = new AbortController();
      this.#setStatus('connected', { hello });
      void this.#pollLoop();
      return hello;
    } catch (err) {
      this.#setStatus('disconnected');
      throw err;
    }
  }

  /** Interrupt the currently held GET so the relay re-evaluates busy=0 immediately. */
  wake() {
    this.pollWake?.abort();
  }

  /** Queue a call result and deliver it reliably across disconnects. */
  async sendReply(callId, taskId, payload) {
    const entry = {
      callId,
      taskId: taskId ?? null,
      payload: { ...payload, taskId: taskId ?? null, sessionId: this.sessionId },
      attempts: 0,
    };
    this.pendingReplies.set(callId, entry);
    await this.flushReplies();
  }

  async flushReplies() {
    if (this.flushing || !this.pendingReplies.size || !this.url) return;
    this.flushing = true;
    try {
      for (const [callId, entry] of [...this.pendingReplies]) {
        entry.attempts += 1;
        try {
          await this.#post('/agent/reply', {
            name: this.name,
            callId: entry.callId,
            ...entry.payload,
          });
          this.pendingReplies.delete(callId);
        } catch (err) {
          // Permanent auth error: stop retrying this entry.
          if (err instanceof ApiError && err.status === 401) {
            this.pendingReplies.delete(callId);
            this.emit('log', `Dropped reply ${callId}: ${err.message}`, 'error');
            continue;
          }
          // Network or transient error: keep queued for retry after reconnect.
          this.emit('log', `Deferred reply ${callId} (will retry on reconnect): ${err.message}`, 'warn');
          break;
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  /** Best-effort live progress + keepalive refresh during long Codex turns. */
  async sendProgress({ taskId = null, note = '', ...meta } = {}) {
    if (!this.active || this.status !== 'connected') return;
    try {
      await this.#post(
        '/agent/progress',
        {
          name: this.name,
          sessionId: this.sessionId,
          taskId,
          note,
          ...meta,
        },
        { timeoutMs: 8_000 },
      );
    } catch {
      // Poll loop owns reconnect recovery; progress is strictly best-effort.
    }
  }

  async disconnect(reason = null) {
    if (!this.active) return;
    this.active = false;
    this.controller?.abort();
    this.pollWake?.abort();

    // Best-effort flush of finished replies before saying goodbye.
    if (this.pendingReplies.size) {
      await this.flushReplies().catch(() => {});
    }
    this.pendingReplies.clear();

    try {
      await this.#post('/agent/bye', { name: this.name, sessionId: this.sessionId }, { timeoutMs: 4_000 });
    } catch {
      // Lease expiry covers an unreachable relay.
    }

    this.#setStatus('disconnected', { reason });
  }

  async #rehello() {
    const hello = await this.#post('/agent/hello', {
      name: this.name,
      sessionId: this.sessionId,
      pid: process.pid,
      force: true,
      ...this.getMeta(),
    });
    const offlineSec = this.disconnectedAt ? Math.max(1, Math.round((Date.now() - this.disconnectedAt) / 1000)) : 0;
    this.reconnects += 1;
    this.consecutiveFailures = 0;
    this.lastError = null;
    this.disconnectedAt = null;
    this.#setStatus('connected', { reconnected: true, offlineSec, hello, forceEmit: true });
    await this.flushReplies();
    return hello;
  }

  #backoffMs() {
    const exp = Math.min(this.minBackoffMs * 2 ** Math.max(0, this.consecutiveFailures - 1), this.maxBackoffMs);
    const jitter = Math.round(exp * (0.85 + Math.random() * 0.3));
    return Math.min(jitter, this.maxBackoffMs);
  }

  async #pollLoop() {
    const stopSignal = this.controller.signal;
    while (this.active && !stopSignal.aborted) {
      if (this.pendingReplies.size && this.status === 'connected') {
        void this.flushReplies();
      }

      this.pollWake = new AbortController();
      const timeoutSignal = AbortSignal.timeout(this.pollTimeoutMs);
      const signal = AbortSignal.any([stopSignal, this.pollWake.signal, timeoutSignal]);

      try {
        const qs = new URLSearchParams({
          name: this.name,
          busy: this.isBusy() ? '1' : '0',
          sessionId: this.sessionId,
        });
        const res = await fetch(`${this.url}/agent/poll?${qs}`, {
          headers: { authorization: `Bearer ${this.token}` },
          signal,
        });

        if (res.status === 401) {
          const body = await res.json().catch(() => ({}));
          this.active = false;
          this.#setStatus('disconnected', { reason: body.error || 'AGENT_TOKEN rejected (401)' });
          return;
        }

        if (res.status === 409 || res.status === 404) {
          const body = await res.json().catch(() => ({}));
          if (body.code === 'session_replaced') {
            this.active = false;
            this.#setStatus('disconnected', { reason: body.error || 'Taken over by another --force session' });
            return;
          }
          // Lease expired or relay restarted: seamlessly re-register!
          if (!this.disconnectedAt) this.disconnectedAt = Date.now();
          this.consecutiveFailures += 1;
          this.lastError = body.error || `HTTP ${res.status}`;
          this.#setStatus('reconnecting', {
            attempt: this.consecutiveFailures,
            reason: `${body.code || res.status} — re-registering`,
            forceEmit: true,
          });
          await this.#rehello();
          continue;
        }

        if (!res.ok) {
          throw new ApiError(`HTTP ${res.status} ${res.statusText}`, { status: res.status });
        }

        const body = await res.json().catch(() => ({ calls: [] }));
        const wasReconnecting = this.status === 'reconnecting';
        if (wasReconnecting) {
          const offlineSec = this.disconnectedAt ? Math.max(1, Math.round((Date.now() - this.disconnectedAt) / 1000)) : 0;
          this.reconnects += 1;
          this.disconnectedAt = null;
          this.consecutiveFailures = 0;
          this.lastError = null;
          this.#setStatus('connected', { reconnected: true, offlineSec, forceEmit: true });
          void this.flushReplies();
        } else {
          this.consecutiveFailures = 0;
          this.lastError = null;
        }

        for (const call of body.calls ?? []) {
          this.onCall(call);
        }
      } catch (err) {
        if (!this.active || stopSignal.aborted) return;

        // Our own wake() aborted the held poll so we can immediately re-poll with busy=0.
        if (this.pollWake.signal.aborted && !timeoutSignal.aborted) {
          continue;
        }

        if (!this.disconnectedAt) this.disconnectedAt = Date.now();
        this.consecutiveFailures += 1;
        this.lastError = timeoutSignal.aborted
          ? `poll timed out after ${Math.round(this.pollTimeoutMs / 1000)}s (stale socket)`
          : err instanceof Error
            ? err.message
            : String(err);

        const waitMs = this.#backoffMs();
        this.#setStatus('reconnecting', {
          attempt: this.consecutiveFailures,
          waitMs,
          reason: this.lastError,
          forceEmit: true,
        });
        await sleep(waitMs, stopSignal);
      } finally {
        this.pollWake = null;
      }
    }
  }
}
