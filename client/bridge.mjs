import { chmod, mkdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import path from 'node:path';
import { AppServerClient } from './app-server.mjs';
import { expandHome } from './codex-profile.mjs';
import { RelayClient } from './relay.mjs';
import { resolveInside, runEdit, runExec, runRead, runWrite } from './workspace.mjs';

/**
 * Orchestrates:
 *   - local Codex CLI (`codex app-server --listen stdio://`)
 *   - outbound HTTPS relay link (`RelayClient`, keepalive + auto-reconnect)
 *   - root-fenced workspace escape hatches (`exec`/`read`/`write`/`edit`)
 *   - confirmation gate for both Codex tool approvals and escape-hatch calls
 *   - shared thread state between remote MCP calls and local terminal input
 */

export const DEFAULT_CONFIG_PATH = path.join(homedir(), '.codex-bridge', 'config.json');
const TURN_TIMEOUT_MS = 30 * 60 * 1000;
const COMPACT_TIMEOUT_MS = 10 * 60 * 1000;
const PROGRESS_THROTTLE_MS = 2000;

const msg = (err) => (err instanceof Error ? err.message : String(err));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function defaultAgentName() {
  return hostname()
    .split('.')[0]
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/^-+/, '')
    .slice(0, 32) || 'codex';
}

export async function loadBridgeConfig(configPath = DEFAULT_CONFIG_PATH, env = process.env) {
  const fromEnv = {
    url: env.CODEX_BRIDGE_URL ?? '',
    token: env.CODEX_BRIDGE_TOKEN ?? '',
    agent: env.CODEX_BRIDGE_AGENT ?? '',
    profile: env.CODEX_BRIDGE_PROFILE ?? '',
    codexHome: env.CODEX_BRIDGE_CODEX_HOME ?? '',
    model: env.CODEX_BRIDGE_MODEL ?? '',
    effort: env.CODEX_BRIDGE_EFFORT ?? '',
    sandbox: env.CODEX_BRIDGE_SANDBOX ?? '',
  };
  let fromFile = {};
  try {
    fromFile = JSON.parse(await readFile(configPath, 'utf8'));
  } catch {
    // Missing config file is handled below.
  }

  const url = (fromEnv.url || fromFile.url || '').replace(/\/$/, '');
  const token = fromEnv.token || fromFile.token || '';
  if (!url || !token) {
    throw new Error(
      `No relay configured. Run "codex-bridge init --url https://... --token ..." (or "/config set <url> <token>"), ` +
        `write ${configPath}, or set CODEX_BRIDGE_URL and CODEX_BRIDGE_TOKEN.`,
    );
  }
  return {
    url,
    token,
    agent: fromEnv.agent || fromFile.agent || '',
    profile: fromEnv.profile || fromFile.profile || '',
    codexHome: fromEnv.codexHome || fromFile.codexHome || '',
    codexConfig: Array.isArray(fromFile.codexConfig) ? fromFile.codexConfig : [],
    model: fromEnv.model || fromFile.model || '',
    effort: fromEnv.effort || fromFile.effort || '',
    sandbox: fromEnv.sandbox || fromFile.sandbox || '',
  };
}

export async function saveBridgeConfig(config, configPath = DEFAULT_CONFIG_PATH) {
  await mkdir(path.dirname(configPath), { recursive: true, mode: 0o700 });
  const payload = JSON.stringify(config, null, 2) + '\n';
  await writeFile(configPath, payload, { mode: 0o600 });
  await chmod(configPath, 0o600);
  return configPath;
}

function sandboxModeToPolicy(sandbox, root) {
  switch (sandbox) {
    case 'read-only':
      return { type: 'readOnly', networkAccess: false };
    case 'danger-full-access':
      return { type: 'dangerFullAccess' };
    case 'workspace-write':
    default:
      return {
        type: 'workspaceWrite',
        writableRoots: [root],
        networkAccess: true,
        excludeTmpdirEnvVar: false,
        excludeSlashTmp: false,
      };
  }
}

function summarizeTurnItems(turn) {
  const items = turn?.items ?? [];
  const userItem = items.find((i) => i.type === 'userMessage');
  const agentItem = [...items].reverse().find((i) => i.type === 'agentMessage');
  const userText = (userItem?.content ?? [])
    .filter((c) => c.type === 'text')
    .map((c) => c.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  const agentText = String(agentItem?.text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return {
    id: turn.id,
    status: turn.status,
    user: userText.slice(0, 100),
    assistant: agentText.slice(0, 100),
  };
}

export class CodexBridge {
  constructor({
    root = process.cwd(),
    mode = 'confirm',
    sandbox = null,
    profile = null,
    codexConfig = [],
    codexHome = null,
    model = null,
    effort = null,
    configPath = DEFAULT_CONFIG_PATH,
    codexBin = process.env.CODEX_BIN || 'codex',
    codexArgs = null,
    relayOptions = {},
    ui = {},
  } = {}) {
    this.root = root;
    this.mode = mode; // 'confirm' | 'auto'
    this.sandbox = sandbox; // null (inherit from Codex/profile) | 'read-only' | 'workspace-write' | 'danger-full-access'
    this.profile = profile || null;
    this.codexConfig = Array.isArray(codexConfig) ? [...codexConfig] : [];
    this.codexHome = codexHome || null;
    this.model = model;
    this.effort = effort;
    this.configPath = configPath;
    this.ui = ui;

    this.threadId = null;
    this.threadCwd = null;
    this.resolvedModel = model;
    this.resolvedModelProvider = null;
    this.resolvedEffort = effort;
    this.resolvedSandbox = sandbox;
    this.tokenUsage = null; // { total, last, modelContextWindow }

    this.activeTurn = null; // { source, turnId, callId, taskId, resolve, reject, streamedText, finalMessages, commandsRun, filesChanged, lastProgressAt }
    this.activeCompact = null;
    this.remoteQueue = [];
    this.draining = false;

    this.appServer = new AppServerClient({
      codexBin,
      codexArgs,
      profile: this.profile,
      codexConfig: this.codexConfig,
      codexHome: this.codexHome,
      cwd: root,
      onServerRequest: (method, params) => this.#handleServerRequest(method, params),
    });

    this.relay = new RelayClient({
      ...relayOptions,
      isBusy: () => this.isBusy,
      getMeta: () => ({
        cwd: this.root,
        model: this.resolvedModel || this.model || '',
        effort: this.resolvedEffort || this.effort || '',
        sandbox: this.sandbox || this.resolvedSandbox || 'profile-default',
        mode: this.mode,
      }),
      onCall: (call) => this.#onRemoteCall(call),
    });

    this.#bindAppServerEvents();
    this.#bindRelayEvents();
  }

  get isBusy() {
    return Boolean(this.activeTurn || this.activeCompact || this.draining);
  }

  get approvalPolicy() {
    return this.mode === 'auto' ? 'never' : 'untrusted';
  }

  #emitUi(fnName, ...args) {
    try {
      this.ui?.[fnName]?.(...args);
    } catch {
      // UI callbacks must never break bridge operation.
    }
  }

  #bindRelayEvents() {
    this.relay.on('state', (ev) => {
      this.#emitUi('onRelayState', ev);
    });
    this.relay.on('log', (message, level) => {
      this.#emitUi('onLog', message, level);
    });
  }

  #bindAppServerEvents() {
    this.appServer.on('info', (message) => {
      this.#emitUi('onLog', message, 'info');
    });

    this.appServer.on('ready', (init, effectiveConfig, profileResolution) => {
      if (effectiveConfig) {
        if (effectiveConfig.model && !this.resolvedModel) this.resolvedModel = effectiveConfig.model;
        if (effectiveConfig.model_provider) this.resolvedModelProvider = effectiveConfig.model_provider;
        if (effectiveConfig.model_reasoning_effort && !this.resolvedEffort) {
          this.resolvedEffort = effectiveConfig.model_reasoning_effort;
        }
        if (effectiveConfig.sandbox_mode) this.resolvedSandbox = effectiveConfig.sandbox_mode;
      }
      const details = [init?.userAgent || 'unknown'];
      if (profileResolution?.name) {
        details.push(`profile=${profileResolution.name} (${profileResolution.mode})`);
      }
      if (this.resolvedModelProvider) details.push(`provider=${this.resolvedModelProvider}`);
      if (this.resolvedModel) details.push(`model=${this.resolvedModel}`);
      this.#emitUi('onLog', `codex app-server ready (${details.join(', ')})`, 'info');
    });

    this.appServer.on('stderr', (line) => {
      this.#emitUi('onCodexStderr', line);
    });

    this.appServer.on('exit', ({ expected, reason }) => {
      if (!expected) {
        this.#emitUi('onLog', `codex app-server exited unexpectedly: ${reason}`, 'error');
      }
      if (this.activeTurn) {
        const turn = this.activeTurn;
        this.activeTurn = null;
        turn.reject(new Error(reason));
      }
      if (this.activeCompact) {
        const compact = this.activeCompact;
        this.activeCompact = null;
        compact.reject(new Error(reason));
      }
    });

    this.appServer.on('notify:thread/tokenUsage/updated', (params) => {
      if (params.threadId && this.threadId && params.threadId !== this.threadId) return;
      this.tokenUsage = params.tokenUsage ?? null;
      this.#emitUi('onTokenUsage', this.tokenUsage);
    });

    this.appServer.on('notify:turn/started', (params) => {
      if (this.activeTurn && (!this.activeTurn.turnId || this.activeTurn.turnId === params.turn?.id)) {
        if (!this.activeTurn.turnId && params.turn?.id) {
          this.activeTurn.turnId = params.turn.id;
        }
      }
      this.#emitUi('onTurnStarted', params);
    });

    this.appServer.on('notify:item/agentMessage/delta', (params) => {
      if (this.activeTurn && params.delta) {
        this.activeTurn.streamedText += params.delta;
      }
      this.#emitUi('onAgentDelta', params);
    });

    this.appServer.on('notify:item/started', (params) => {
      const item = params.item;
      if (!item) return;
      this.#emitUi('onItemStarted', params);
      if (this.activeTurn && item.type === 'commandExecution' && item.command) {
        this.#reportTurnProgress(`running: ${item.command.slice(0, 120)}`);
      } else if (this.activeTurn && item.type === 'fileChange') {
        const paths = (item.changes ?? []).map((c) => c.path).filter(Boolean);
        if (paths.length) this.#reportTurnProgress(`editing: ${paths.join(', ').slice(0, 120)}`);
      }
    });

    this.appServer.on('notify:item/commandExecution/outputDelta', (params) => {
      this.#emitUi('onCommandOutput', params);
    });

    this.appServer.on('notify:turn/diff/updated', (params) => {
      this.#emitUi('onTurnDiff', params);
    });

    this.appServer.on('notify:item/completed', (params) => {
      const item = params.item;
      if (!item) return;
      this.#emitUi('onItemCompleted', params);

      if (item.type === 'contextCompaction' && this.activeCompact) {
        this.activeCompact.onCompacted('contextCompaction item completed');
      }

      if (!this.activeTurn) return;
      if (item.type === 'agentMessage' && item.text?.trim()) {
        this.activeTurn.finalMessages.push(item.text);
      } else if (item.type === 'commandExecution') {
        this.activeTurn.commandsRun += 1;
        this.#reportTurnProgress(
          `cmd exit=${item.exitCode ?? '?'}: ${String(item.command ?? '').slice(0, 100)}`,
          true,
        );
      } else if (item.type === 'fileChange') {
        for (const ch of item.changes ?? []) {
          if (ch.path && !this.activeTurn.filesChanged.includes(ch.path)) {
            this.activeTurn.filesChanged.push(ch.path);
          }
        }
        if (item.changes?.length) {
          this.#reportTurnProgress(`changed: ${item.changes.map((c) => c.path).join(', ').slice(0, 120)}`, true);
        }
      }
    });

    this.appServer.on('notify:thread/compacted', (params) => {
      if (this.activeCompact && (!params.threadId || params.threadId === this.threadId)) {
        this.activeCompact.onCompacted('thread/compacted notification');
      }
    });

    this.appServer.on('notify:error', (params) => {
      this.#emitUi('onLog', `Codex error${params.willRetry ? ' (retrying)' : ''}: ${params.error?.message || JSON.stringify(params)}`, params.willRetry ? 'warn' : 'error');
    });

    this.appServer.on('notify:turn/completed', (params) => {
      this.#emitUi('onTurnCompleted', params);
      const active = this.activeTurn;
      if (!active) return;
      const doneTurn = params.turn;
      if (params.threadId && this.threadId && params.threadId !== this.threadId) return;
      if (active.turnId && doneTurn?.id && active.turnId !== doneTurn.id) return;

      this.activeTurn = null;
      active.resolve(doneTurn);
    });
  }

  #reportTurnProgress(note, force = false) {
    const active = this.activeTurn;
    if (!active?.taskId) return;
    const t = Date.now();
    if (!force && t - active.lastProgressAt < PROGRESS_THROTTLE_MS) return;
    active.lastProgressAt = t;
    void this.relay.sendProgress({ taskId: active.taskId, note });
  }

  async #handleServerRequest(method, params) {
    if (method === 'item/commandExecution/requestApproval') {
      if (this.mode === 'auto') return { decision: 'accept' };
      const detail = [
        params.command ? `command: ${params.command}` : null,
        params.cwd ? `cwd:     ${params.cwd}` : null,
        params.reason ? `reason:  ${params.reason}` : null,
      ]
        .filter(Boolean)
        .join('\n');
      const decision = await this.#askApproval({
        kind: 'command',
        title: `Codex command approval (${this.activeTurn?.source ?? 'local'})`,
        detail,
        allowSession: true,
      });
      return { decision };
    }

    if (method === 'item/fileChange/requestApproval') {
      if (this.mode === 'auto') return { decision: 'accept' };
      const detail = [
        params.reason ? `reason: ${params.reason}` : 'Codex wants to apply file changes.',
        params.grantRoot ? `grantRoot: ${params.grantRoot}` : null,
      ]
        .filter(Boolean)
        .join('\n');
      const decision = await this.#askApproval({
        kind: 'fileChange',
        title: `Codex file change approval (${this.activeTurn?.source ?? 'local'})`,
        detail,
        allowSession: true,
      });
      return { decision };
    }

    if (method === 'item/permissions/requestApproval') {
      const requested = params.permissions ?? {};
      const granted = {};
      if (requested.network) granted.network = requested.network;
      if (requested.fileSystem) granted.fileSystem = requested.fileSystem;

      if (this.mode === 'auto') {
        return { permissions: granted, scope: 'turn' };
      }
      const decision = await this.#askApproval({
        kind: 'permissions',
        title: 'Codex additional permissions request',
        detail: `${params.reason ?? ''}\n${JSON.stringify(requested, null, 2)}`.trim(),
        allowSession: true,
      });
      if (decision === 'accept' || decision === 'acceptForSession') {
        return { permissions: granted, scope: decision === 'acceptForSession' ? 'session' : 'turn' };
      }
      return { permissions: {}, scope: 'turn' };
    }

    if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
      if (this.mode === 'auto') return { decision: 'approved' };
      const detail =
        method === 'execCommandApproval'
          ? `command: ${(params.command ?? []).join(' ')}\ncwd: ${params.cwd ?? ''}`
          : `files: ${Object.keys(params.fileChanges ?? {}).join(', ')}`;
      const d = await this.#askApproval({
        kind: method,
        title: `Codex ${method}`,
        detail,
        allowSession: true,
      });
      if (d === 'accept') return { decision: 'approved' };
      if (d === 'acceptForSession') return { decision: 'approved_for_session' };
      if (d === 'cancel') return { decision: 'abort' };
      return { decision: { denied: { rejection: 'User denied in codex-bridge' } } };
    }

    if (method === 'item/tool/requestUserInput') {
      if (this.ui?.askUserInput) {
        const answers = await this.ui.askUserInput(params.questions ?? []);
        return { answers };
      }
      return { answers: {} };
    }

    if (method === 'mcpServer/elicitation/request') {
      return { action: 'decline', content: null, _meta: null };
    }

    throw new Error(`Unsupported server request method: ${method}`);
  }

  async #askApproval({ kind, title, detail, allowSession = true }) {
    if (this.mode === 'auto') return 'accept';
    if (!this.ui?.confirmApproval) {
      this.#emitUi('onLog', `Denied ${kind} (no interactive UI available in confirm mode)`, 'warn');
      return 'decline';
    }
    return await this.ui.confirmApproval({ kind, title, detail, allowSession });
  }

  async #confirmWorkspaceGate(what, detail) {
    if (this.mode === 'auto') return true;
    const d = await this.#askApproval({
      kind: 'workspace',
      title: `Remote MCP → ${this.relay.name || 'codex-bridge'}: ${what}`,
      detail,
      allowSession: false,
    });
    return d === 'accept' || d === 'acceptForSession';
  }

  // -- lifecycle & commands -------------------------------------------------

  async setRoot(dir) {
    const resolved = await realpath(path.resolve(expandHome(dir)));
    if (!(await stat(resolved)).isDirectory()) {
      throw new Error(`${dir} is not a directory`);
    }
    this.root = resolved;
    this.appServer.cwd = resolved;
    return resolved;
  }

  setMode(mode) {
    if (mode !== 'auto' && mode !== 'confirm') {
      throw new Error(`mode must be "auto" or "confirm" (got ${mode})`);
    }
    this.mode = mode;
    void this.relay.sendProgress({ mode: this.mode });
  }

  setSandbox(sandbox) {
    if (sandbox === null || sandbox === 'default') {
      this.sandbox = null;
      return;
    }
    if (!['read-only', 'workspace-write', 'danger-full-access'].includes(sandbox)) {
      throw new Error(`sandbox must be read-only | workspace-write | danger-full-access | default (got ${sandbox})`);
    }
    this.sandbox = sandbox;
  }

  async setProfile(profile) {
    const next = !profile || profile === 'default' ? null : String(profile);
    if (next === this.profile && this.appServer.isRunning) return;
    if (this.activeTurn) {
      throw new Error('Codex is busy; finish or interrupt the active turn before switching profile.');
    }
    this.profile = next;
    this.appServer.profile = next;
    this.resolvedModel = this.model;
    this.resolvedModelProvider = null;
    this.resolvedEffort = this.effort;
    this.resolvedSandbox = this.sandbox;
    if (this.appServer.isRunning) {
      await this.appServer.close();
      this.threadId = null;
      this.tokenUsage = null;
      await this.appServer.ensureStarted();
    }
  }

  async ensureThread({ cwd = null, model = null, forceNew = false } = {}) {
    const wasRunning = this.appServer.isRunning;
    await this.appServer.ensureStarted();
    const targetCwd = cwd ? await resolveInside(this.root, cwd) : this.root;

    if (this.threadId && !forceNew) {
      if (wasRunning) return this.threadId;
      try {
        const resumed = await this.appServer.resumeThread({
          threadId: this.threadId,
          cwd: targetCwd,
          model: model ?? this.model,
          approvalPolicy: this.approvalPolicy,
          sandbox: this.sandbox,
        });
        this.#applyThreadMeta(resumed);
        this.#emitUi('onLog', `Resumed Codex thread ${this.threadId} after app-server restart`, 'info');
        return this.threadId;
      } catch (err) {
        this.#emitUi('onLog', `Could not resume previous thread (${msg(err)}); starting a fresh one`, 'warn');
        this.threadId = null;
      }
    }

    const started = await this.appServer.startThread({
      cwd: targetCwd,
      model: model ?? this.model,
      approvalPolicy: this.approvalPolicy,
      sandbox: this.sandbox,
    });
    this.#applyThreadMeta(started);
    this.tokenUsage = null;
    this.#emitUi('onLog', `Started Codex thread ${this.threadId} (model=${this.resolvedModel || '?'}, cwd=${this.threadCwd})`, 'info');
    return this.threadId;
  }

  #applyThreadMeta(res) {
    if (res?.thread?.id) this.threadId = res.thread.id;
    if (res?.cwd) this.threadCwd = res.cwd;
    if (res?.model) this.resolvedModel = res.model;
    if (res?.modelProvider) this.resolvedModelProvider = res.modelProvider;
    if (res?.reasoningEffort !== undefined && res.reasoningEffort !== null) {
      this.resolvedEffort = res.reasoningEffort;
    }
  }

  async connect({ name, cwd, mode, sandbox, profile, codexConfig, codexHome, model, effort, force = false, url, token } = {}) {
    const cfg = url && token ? { url, token, agent: name } : await loadBridgeConfig(this.configPath);

    if (cwd) await this.setRoot(cwd);
    else await this.setRoot(this.root);

    if (mode) this.setMode(mode);
    if (sandbox) this.setSandbox(sandbox);
    else if (cfg.sandbox && !this.sandbox) this.setSandbox(cfg.sandbox);

    const nextProfile = profile ?? this.profile ?? (cfg.profile || null);
    const nextCodexHome = codexHome ?? this.codexHome ?? (cfg.codexHome || null);
    const nextCodexConfig = codexConfig?.length
      ? codexConfig
      : this.codexConfig.length
        ? this.codexConfig
        : cfg.codexConfig || [];

    const appConfigChanged =
      nextProfile !== this.appServer.profile ||
      nextCodexHome !== this.appServer.codexHome ||
      JSON.stringify(nextCodexConfig) !== JSON.stringify(this.appServer.codexConfig);

    this.profile = nextProfile;
    this.codexHome = nextCodexHome;
    this.codexConfig = [...nextCodexConfig];
    this.appServer.profile = nextProfile;
    this.appServer.codexHome = nextCodexHome;
    this.appServer.codexConfig = [...nextCodexConfig];

    if (appConfigChanged && this.appServer.isRunning) {
      await this.appServer.close();
      this.threadId = null;
      this.tokenUsage = null;
    }

    if (model) this.model = model;
    else if (cfg.model && !this.model) this.model = cfg.model;

    if (effort) this.effort = effort;
    else if (cfg.effort && !this.effort) this.effort = cfg.effort;

    // Warm up codex app-server eagerly so auth/profile/binary issues surface right at /connect.
    await this.appServer.ensureStarted();

    const agentName = (name || cfg.agent || defaultAgentName()).toLowerCase();
    const hello = await this.relay.connect({
      url: cfg.url,
      token: cfg.token,
      name: agentName,
      force,
    });
    return { hello, root: this.root, mode: this.mode, sandbox: this.sandbox || this.resolvedSandbox, profile: this.profile, url: cfg.url };
  }

  async disconnect() {
    this.remoteQueue.length = 0;
    this.ui?.cancelApproval?.();
    if (this.activeTurn?.source === 'remote') {
      await this.interruptActiveTurn().catch(() => {});
    }
    await this.relay.disconnect('disconnected by user');
  }

  async shutdown() {
    await this.disconnect().catch(() => {});
    await this.appServer.close().catch(() => {});
  }

  // -- Codex turn execution (shared by local TUI & remote MCP) --------------

  async #executeTurn({ source, prompt, cwd = null, model = null, effort = null, newThread = false, callId = null, taskId = null }) {
    if (this.activeTurn) {
      throw new Error(
        `Codex is currently busy with a ${this.activeTurn.source} turn (${this.activeTurn.turnId || 'starting'}). ` +
          `Use codex_steer to redirect it or codex_task(abort=true) to interrupt it.`,
      );
    }

    const wasRunning = this.appServer.isRunning;
    await this.appServer.ensureStarted();

    // If app-server was respawned after a crash and we had a threadId, reattach it first.
    if (!wasRunning && this.threadId && !newThread) {
      try {
        const resumed = await this.appServer.resumeThread({
          threadId: this.threadId,
          cwd: this.root,
          model: model ?? this.model,
          approvalPolicy: this.approvalPolicy,
          sandbox: this.sandbox,
        });
        this.#applyThreadMeta(resumed);
        this.#emitUi('onLog', `Resumed Codex thread ${this.threadId} after app-server restart`, 'info');
      } catch (err) {
        this.#emitUi('onLog', `Could not resume previous thread (${msg(err)}); starting a fresh one`, 'warn');
        this.threadId = null;
      }
    }

    const turnCwd = cwd ? await resolveInside(this.root, cwd) : this.root;
    const threadId = await this.ensureThread({ cwd: cwd || null, model: model ?? this.model, forceNew: newThread });

    let resolveTurn;
    let rejectTurn;
    const turnDone = new Promise((resolve, reject) => {
      resolveTurn = resolve;
      rejectTurn = reject;
    });

    const active = {
      source,
      threadId,
      turnId: null,
      callId,
      taskId,
      streamedText: '',
      finalMessages: [],
      commandsRun: 0,
      filesChanged: [],
      lastProgressAt: 0,
      resolve: resolveTurn,
      reject: rejectTurn,
    };
    this.activeTurn = active;

    try {
      const startRes = await this.appServer.startTurn({
        threadId,
        text: prompt,
        cwd: turnCwd,
        model: model ?? this.model ?? null,
        effort: effort ?? this.effort ?? null,
        approvalPolicy: this.approvalPolicy,
        sandboxPolicy: this.sandbox ? sandboxModeToPolicy(this.sandbox, this.root) : null,
      });
      if (startRes?.turn?.id) active.turnId = startRes.turn.id;
      if (model) this.resolvedModel = model;
      if (effort) this.resolvedEffort = effort;

      const completed = await Promise.race([
        turnDone,
        sleep(TURN_TIMEOUT_MS).then(() => {
          throw new Error('Codex turn did not complete within 30 minutes.');
        }),
      ]);

      if (completed?.status === 'interrupted') {
        const err = new Error('Codex turn was interrupted.');
        err.aborted = true;
        throw err;
      }
      if (completed?.status === 'failed') {
        throw new Error(completed.error?.message || 'Codex turn failed.');
      }

      const finalText = active.finalMessages.at(-1) || active.streamedText.trim() || '(Codex produced no text)';
      return {
        text: finalText,
        threadId,
        turnId: active.turnId ?? completed?.id ?? null,
        commandsRun: active.commandsRun,
        filesChanged: active.filesChanged,
      };
    } catch (err) {
      if (this.activeTurn === active) this.activeTurn = null;
      throw err;
    } finally {
      if (this.activeTurn === active) this.activeTurn = null;
    }
  }

  async runLocalPrompt(prompt) {
    return this.#executeTurn({ source: 'local', prompt });
  }

  async steerActiveTurn(prompt) {
    const active = this.activeTurn;
    if (!active || !active.turnId) {
      throw new Error('No active Codex turn to steer right now.');
    }
    const res = await this.appServer.steerTurn({
      threadId: active.threadId,
      expectedTurnId: active.turnId,
      text: prompt,
    });
    this.#emitUi('onLog', `Steered active turn ${res?.turnId || active.turnId}: ${prompt.slice(0, 120)}`, 'info');
    return { text: `Steered active turn ${res?.turnId || active.turnId}.`, turnId: res?.turnId || active.turnId };
  }

  async interruptActiveTurn() {
    this.ui?.cancelApproval?.();
    const active = this.activeTurn;
    if (!active || !active.turnId) {
      return { ok: true, note: 'No active turn.' };
    }
    await this.appServer.interruptTurn({
      threadId: active.threadId,
      turnId: active.turnId,
    });
    return { ok: true, turnId: active.turnId };
  }

  async compactThread() {
    if (this.activeTurn) throw new Error('Codex is busy; compact only when idle.');
    if (!this.threadId) throw new Error('No active Codex thread to compact yet.');
    await this.appServer.ensureStarted();

    const tokensBefore = this.tokenUsage?.last?.totalTokens ?? null;
    let resolveCompact;
    let rejectCompact;
    const done = new Promise((resolve, reject) => {
      resolveCompact = resolve;
      rejectCompact = reject;
    });

    const timer = setTimeout(() => {
      if (this.activeCompact) {
        this.activeCompact = null;
        rejectCompact(new Error('Compaction did not complete within 10 minutes.'));
      }
    }, COMPACT_TIMEOUT_MS);
    timer.unref?.();

    this.activeCompact = {
      onCompacted: (note) => {
        clearTimeout(timer);
        this.activeCompact = null;
        resolveCompact(note);
      },
      reject: (err) => {
        clearTimeout(timer);
        this.activeCompact = null;
        rejectCompact(err);
      },
    };

    try {
      await this.appServer.startCompact({ threadId: this.threadId });
      const note = await done;
      await sleep(150);
      const tokensAfter = this.tokenUsage?.last?.totalTokens ?? null;
      return { tokensBefore, tokensAfter, note };
    } catch (err) {
      clearTimeout(timer);
      this.activeCompact = null;
      throw err;
    }
  }

  async manageThread({ action = 'list', threadId = null, beforeTurnId = null, lastTurnId = null, cwd = null, model = null, limit = 20 } = {}) {
    await this.appServer.ensureStarted();

    if (action === 'list') {
      const lines = [];
      if (this.threadId) {
        lines.push(`Active thread: ${this.threadId}`);
        try {
          const turnsRes = await this.appServer.listTurns({
            threadId: this.threadId,
            limit,
            sortDirection: 'desc',
            itemsView: 'summary',
          });
          const turns = turnsRes?.data ?? [];
          if (turns.length) {
            lines.push('Recent turns (newest first — use turn id for revert/fork):');
            for (const t of turns) {
              const s = summarizeTurnItems(t);
              lines.push(`  ${s.id}  [${s.status}]  U: ${s.user || '(empty)'}${s.assistant ? ` → A: ${s.assistant}` : ''}`);
            }
          } else {
            lines.push('  (no turns yet)');
          }
        } catch (err) {
          lines.push(`  (could not list turns: ${msg(err)})`);
        }
      } else {
        lines.push('Active thread: (none yet — will start on first prompt)');
      }

      try {
        const listRes = await this.appServer.listThreads({ cwd: this.root, limit: Math.min(limit, 15) });
        const threads = listRes?.data ?? [];
        if (threads.length) {
          lines.push('', 'Saved threads in this root:');
          for (const th of threads) {
            const mark = th.id === this.threadId ? ' ← active' : '';
            const title = (th.name || th.preview || '(untitled)').replace(/\s+/g, ' ').slice(0, 80);
            lines.push(`  ${th.id}  [${th.model || '?'}]  ${title}${mark}`);
          }
        }
      } catch (err) {
        lines.push(`(could not list saved threads: ${msg(err)})`);
      }

      return { text: lines.join('\n'), threadId: this.threadId };
    }

    if (this.activeTurn) {
      throw new Error(`Codex is busy; finish or interrupt the active turn before thread "${action}".`);
    }

    if (action === 'new') {
      const id = await this.ensureThread({ cwd, model, forceNew: true });
      return { text: `Started new Codex thread ${id} (cwd=${this.threadCwd}, model=${this.resolvedModel || '?'}).`, threadId: id };
    }

    if (action === 'resume') {
      if (!threadId) throw new Error('threadId is required for action="resume".');
      const res = await this.appServer.resumeThread({
        threadId,
        cwd: cwd ? await resolveInside(this.root, cwd) : this.root,
        model: model ?? this.model,
        approvalPolicy: this.approvalPolicy,
        sandbox: this.sandbox,
      });
      this.#applyThreadMeta(res);
      this.tokenUsage = null;
      return { text: `Resumed Codex thread ${this.threadId} (cwd=${this.threadCwd}, model=${this.resolvedModel || '?'}).`, threadId: this.threadId };
    }

    if (action === 'fork') {
      const targetId = threadId || this.threadId;
      if (!targetId) throw new Error('No active thread to fork; pass threadId.');
      const res = await this.appServer.forkThread({
        threadId: targetId,
        lastTurnId: lastTurnId ?? null,
        cwd: cwd ? await resolveInside(this.root, cwd) : this.root,
        model: model ?? this.model,
        approvalPolicy: this.approvalPolicy,
        sandbox: this.sandbox,
      });
      this.#applyThreadMeta(res);
      this.tokenUsage = null;
      return {
        text: `Forked thread ${targetId}${lastTurnId ? ` through turn ${lastTurnId}` : ''} → active thread is now ${this.threadId}.`,
        threadId: this.threadId,
      };
    }

    if (action === 'revert') {
      const targetId = threadId || this.threadId;
      if (!targetId) throw new Error('No active thread to revert.');
      if (!beforeTurnId) throw new Error('beforeTurnId is required for action="revert". Call codex_thread(action="list") to inspect turn ids.');
      await this.appServer.revertThread({ threadId: targetId, beforeTurnId });
      this.tokenUsage = null;
      return {
        text:
          `Reverted conversation history of thread ${targetId} before turn ${beforeTurnId} ` +
          '(dropped that turn and all later turns; note that files on disk are not reverted).',
        threadId: targetId,
      };
    }

    throw new Error(`Unknown thread action: ${action}`);
  }

  getStatusSnapshot() {
    const lastTokens = this.tokenUsage?.last?.totalTokens ?? null;
    const window = this.tokenUsage?.modelContextWindow ?? null;
    const percent = lastTokens != null && window ? (lastTokens / window) * 100 : null;
    return {
      pwd: process.cwd(),
      root: this.root,
      threadId: this.threadId,
      profile: this.profile,
      profileMode: this.appServer.profileResolution?.mode ?? null,
      modelProvider: this.resolvedModelProvider,
      model: this.resolvedModel || this.model || null,
      effort: this.resolvedEffort || this.effort || null,
      sandbox: this.sandbox || this.resolvedSandbox || 'profile-default',
      mode: this.mode,
      codexVersion: this.appServer.userAgent,
      busy: this.isBusy,
      activeTurnId: this.activeTurn?.turnId ?? null,
      activeTurnSource: this.activeTurn?.source ?? null,
      context: { tokens: lastTokens, window, percent },
      remote: {
        running: Boolean(this.activeTurn?.source === 'remote'),
        queued: this.remoteQueue.length,
      },
      keepalive: this.relay.telemetry,
    };
  }

  // -- remote MCP call routing ----------------------------------------------

  #onRemoteCall(call) {
    if (call.kind === 'status') {
      void this.#answerImmediate(call, () => this.getStatusSnapshot());
      return;
    }
    if (call.kind === 'abort') {
      void this.#answerImmediate(call, async () => {
        this.#emitUi('onLog', `← MCP abort (task ${call.args?.taskId || '?'})`, 'warn');
        return await this.interruptActiveTurn();
      });
      return;
    }
    if (call.kind === 'steer') {
      void this.#answerImmediate(call, async () => {
        const prompt = String(call.args?.prompt ?? '').trim();
        if (!prompt) throw new Error('steer prompt must not be empty.');
        this.#emitUi('onLog', `← MCP steer: ${prompt.slice(0, 140)}`, 'info');
        return await this.steerActiveTurn(prompt);
      });
      return;
    }

    this.remoteQueue.push(call);
    void this.#drainRemoteQueue();
  }

  async #answerImmediate(call, fn) {
    try {
      const result = await fn();
      await this.relay.sendReply(call.callId, call.taskId, { ok: true, result });
    } catch (err) {
      await this.relay.sendReply(call.callId, call.taskId, { ok: false, error: msg(err) });
    }
  }

  async #drainRemoteQueue() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.remoteQueue.length) {
        const call = this.remoteQueue.shift();
        await this.#handleRemoteWork(call);
      }
    } finally {
      this.draining = false;
      this.relay.wake();
    }
  }

  async #handleRemoteWork(call) {
    try {
      let result;
      switch (call.kind) {
        case 'ask': {
          const rawPrompt = String(call.args?.prompt ?? '').trim();
          if (!rawPrompt) throw new Error('prompt must not be empty.');
          this.#emitUi('onRemoteCall', call.kind, rawPrompt.slice(0, 160));
          const wrappedPrompt =
            `${rawPrompt}\n\n` +
            '[from remote MCP controller via codex-bridge. That conversation cannot see this terminal, ' +
            'so be direct and self-contained with concrete file paths, commands run, and verification results.]';
          result = await this.#executeTurn({
            source: 'remote',
            prompt: wrappedPrompt,
            cwd: call.args?.cwd ?? null,
            model: call.args?.model ?? null,
            effort: call.args?.effort ?? null,
            newThread: Boolean(call.args?.newThread),
            callId: call.callId,
            taskId: call.taskId,
          });
          break;
        }
        case 'compact': {
          this.#emitUi('onRemoteCall', call.kind, 'compacting active thread');
          result = await this.compactThread();
          break;
        }
        case 'thread': {
          this.#emitUi('onRemoteCall', call.kind, `${call.args?.action || 'list'} ${call.args?.threadId || call.args?.beforeTurnId || ''}`.trim());
          result = await this.manageThread(call.args ?? {});
          break;
        }
        case 'read': {
          this.#emitUi('onRemoteCall', call.kind, String(call.args?.path ?? ''));
          result = await runRead(this.root, call.args);
          break;
        }
        case 'exec': {
          const detail = `${call.args?.command ?? ''}${call.args?.cwd ? `\n(cwd: ${call.args.cwd})` : ''}`;
          this.#emitUi('onRemoteCall', call.kind, String(call.args?.command ?? '').slice(0, 120));
          if (!(await this.#confirmWorkspaceGate('exec', detail))) {
            throw new Error('The user denied this command in codex-bridge.');
          }
          result = await runExec(this.root, call.args);
          break;
        }
        case 'write': {
          const bytes = Buffer.byteLength(String(call.args?.content ?? ''));
          const detail = `${call.args?.path ?? ''} (${bytes} bytes)\n\n${String(call.args?.content ?? '').slice(0, 800)}`;
          this.#emitUi('onRemoteCall', call.kind, String(call.args?.path ?? ''));
          if (!(await this.#confirmWorkspaceGate('write', detail))) {
            throw new Error('The user denied this file write in codex-bridge.');
          }
          result = await runWrite(this.root, call.args);
          break;
        }
        case 'edit': {
          const detail = `${call.args?.path ?? ''}\n--- old ---\n${String(call.args?.oldText ?? '').slice(0, 400)}\n+++ new +++\n${String(call.args?.newText ?? '').slice(0, 400)}`;
          this.#emitUi('onRemoteCall', call.kind, String(call.args?.path ?? ''));
          if (!(await this.#confirmWorkspaceGate('edit', detail))) {
            throw new Error('The user denied this file edit in codex-bridge.');
          }
          result = await runEdit(this.root, call.args);
          break;
        }
        default:
          throw new Error(`Unknown call kind: ${call.kind}`);
      }

      await this.relay.sendReply(call.callId, call.taskId, { ok: true, result });
    } catch (err) {
      const aborted = Boolean(err?.aborted);
      await this.relay.sendReply(call.callId, call.taskId, {
        ok: false,
        aborted,
        error: msg(err),
      });
    }
  }
}
