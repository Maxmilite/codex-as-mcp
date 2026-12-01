#!/usr/bin/env node
import readline from 'node:readline';

/**
 * Faithful fake OpenAI Codex 0.172.0 `codex app-server --listen stdio://`.
 *
 * Implements the exact wire protocol from Codex 0.172.0 generated TypeScript schema:
 *   - No `"jsonrpc"` header on wire
 *   - initialize + initialized handshake
 *   - thread/start, thread/resume, thread/fork, thread/list, thread/turns/list,
 *     thread/compact/start, thread/revert
 *   - turn/start (validating input[].text_elements), turn/steer (validating expectedTurnId),
 *     turn/interrupt
 *   - Server requests: item/commandExecution/requestApproval
 *
 * Special prompt directives for deterministic E2E testing:
 *   - [APPROVE_CMD:<command>]   triggers item/commandExecution/requestApproval
 *   - [SLOW:<ms>]               holds the turn open for <ms> (supports steer & interrupt)
 */

const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);

// Parse CLI flags so tests can exercise native `-p`, rejected `-p`, ignored `-p`, and `-c key=value`.
const argv = process.argv.slice(2);
let cliProfile = null;
const cliOverrides = {};
let rejectProfile = false;
let ignoreProfile = false;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--reject-profile') rejectProfile = true;
  else if (a === '--ignore-profile') ignoreProfile = true;
  else if ((a === '-p' || a === '--profile') && argv[i + 1]) cliProfile = argv[++i];
  else if ((a === '-c' || a === '--config') && argv[i + 1]) {
    const kv = argv[++i];
    const eq = kv.indexOf('=');
    if (eq > 0) {
      const k = kv.slice(0, eq).trim();
      const raw = kv.slice(eq + 1).trim();
      let v = raw;
      try {
        v = JSON.parse(raw);
      } catch {
        if (raw.startsWith("'") && raw.endsWith("'")) v = raw.slice(1, -1);
      }
      cliOverrides[k] = v;
    }
  }
}

if (cliProfile && rejectProfile) {
  process.stderr.write(`error: unexpected argument '-p' found\n`);
  process.exit(2);
}

const activeNativeProfile = cliProfile && !ignoreProfile ? cliProfile : null;
const effectiveModel = cliOverrides.model || (activeNativeProfile ? `model-from-${activeNativeProfile}` : 'gpt-6.2');
const effectiveProvider = cliOverrides.model_provider || (activeNativeProfile ? `provider-from-${activeNativeProfile}` : 'openai');
const effectiveEffort = cliOverrides.model_reasoning_effort || 'high';
const effectiveSandbox = cliOverrides.sandbox_mode || 'workspace-write';

let initialized = false;
let seq = 0;
let serverReqId = 9000;
const pendingServerReqs = new Map();
const threads = new Map(); // threadId -> { id, cwd, model, effort, turns: [] }
const activeTurns = new Map(); // turnId -> { threadId, turnId, steered: [], timer, finish, interrupted }

const nextId = (prefix) => `${prefix}_${++seq}`;

function askClient(method, params) {
  return new Promise((resolve, reject) => {
    const id = serverReqId++;
    pendingServerReqs.set(id, { resolve, reject });
    send({ id, method, params });
  });
}

function makeThreadObj(th) {
  return {
    id: th.id,
    sessionId: th.id,
    forkedFromId: th.forkedFromId ?? null,
    parentThreadId: null,
    preview: th.turns[0]?.userText ?? '',
    ephemeral: false,
    section: null,
    sectionEnteredAt: null,
    projectId: null,
    historyMode: 'paginated',
    modelProvider: 'openai',
    model: th.model,
    reasoningEffort: th.effort,
    createdAt: th.createdAt,
    updatedAt: Math.floor(Date.now() / 1000),
    recencyAt: Math.floor(Date.now() / 1000),
    status: { type: 'idle' },
    path: null,
    cwd: th.cwd,
    cliVersion: '0.172.0-fake',
    originator: 'codex-bridge',
    source: 'appServer',
    threadSource: null,
    agentNickname: null,
    agentRole: null,
    gitInfo: null,
    name: th.name ?? null,
    turns: [],
  };
}

function makeTurnObj(t) {
  return {
    id: t.id,
    rootTurnId: t.id,
    items: [
      { type: 'userMessage', id: `${t.id}_u`, clientId: null, content: [{ type: 'text', text: t.userText, text_elements: [] }] },
      ...(t.agentText
        ? [
            {
              type: 'agentMessage',
              id: `${t.id}_a`,
              text: t.agentText,
              phase: 'final_answer',
              moderation: null,
              memoryCitation: null,
              delivery: null,
              questions: null,
            },
          ]
        : []),
    ],
    itemsView: 'summary',
    status: t.status,
    error: t.error ?? null,
    startedAt: t.startedAt,
    completedAt: t.completedAt ?? null,
    durationMs: t.durationMs ?? null,
  };
}

function emitTokenUsage(threadId, turnId, tokens) {
  send({
    method: 'thread/tokenUsage/updated',
    params: {
      threadId,
      turnId,
      tokenUsage: {
        total: { totalTokens: tokens, inputTokens: tokens, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 200, reasoningOutputTokens: 50 },
        last: { totalTokens: tokens, inputTokens: tokens, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 200, reasoningOutputTokens: 50 },
        modelContextWindow: 200_000,
      },
    },
  });
}

async function runTurn(th, turnRec, params) {
  const promptText = params.input
    .filter((x) => x.type === 'text')
    .map((x) => x.text)
    .join('\n');

  const slowMatch = /\[SLOW:(\d+)\]/.exec(promptText);
  const approveMatch = /\[APPROVE_CMD:([^\]]+)\]/.exec(promptText);

  const active = {
    threadId: th.id,
    turnId: turnRec.id,
    steered: [],
    interrupted: false,
    timer: null,
    wake: null,
  };
  activeTurns.set(turnRec.id, active);

  send({ method: 'turn/started', params: { threadId: th.id, turn: makeTurnObj(turnRec) } });

  const notes = [];

  if (approveMatch) {
    const command = approveMatch[1].trim();
    const cmdItemId = nextId('cmd');
    send({
      method: 'item/started',
      params: {
        threadId: th.id,
        turnId: turnRec.id,
        startedAtMs: Date.now(),
        item: {
          type: 'commandExecution',
          id: cmdItemId,
          pluginId: null,
          scriptPath: null,
          command,
          cwd: th.cwd,
          processId: null,
          source: 'agent',
          status: 'inProgress',
          commandActions: [],
          aggregatedOutput: null,
          exitCode: null,
          durationMs: null,
        },
      },
    });

    const approval = await askClient('item/commandExecution/requestApproval', {
      kind: 'command',
      threadId: th.id,
      turnId: turnRec.id,
      itemId: cmdItemId,
      startedAtMs: Date.now(),
      approvalId: null,
      environmentId: null,
      reason: 'Need permission to execute shell command',
      command,
      cwd: th.cwd,
    });

    if (approval?.decision === 'accept' || approval?.decision === 'acceptForSession') {
      notes.push(`ran(${command})=${approval.decision}`);
      send({
        method: 'item/completed',
        params: {
          threadId: th.id,
          turnId: turnRec.id,
          completedAtMs: Date.now(),
          item: {
            type: 'commandExecution',
            id: cmdItemId,
            pluginId: null,
            scriptPath: null,
            command,
            cwd: th.cwd,
            processId: null,
            source: 'agent',
            status: 'completed',
            commandActions: [],
            aggregatedOutput: 'ok',
            exitCode: 0,
            durationMs: 12,
          },
        },
      });
    } else if (approval?.decision === 'cancel') {
      active.interrupted = true;
    } else {
      notes.push(`denied(${command})`);
      send({
        method: 'item/completed',
        params: {
          threadId: th.id,
          turnId: turnRec.id,
          completedAtMs: Date.now(),
          item: {
            type: 'commandExecution',
            id: cmdItemId,
            pluginId: null,
            scriptPath: null,
            command,
            cwd: th.cwd,
            processId: null,
            source: 'agent',
            status: 'declined',
            commandActions: [],
            aggregatedOutput: null,
            exitCode: null,
            durationMs: 1,
          },
        },
      });
    }
  }

  if (slowMatch && !active.interrupted) {
    const delayMs = Number(slowMatch[1]);
    const cmdItemId = nextId('cmd');
    send({
      method: 'item/started',
      params: {
        threadId: th.id,
        turnId: turnRec.id,
        startedAtMs: Date.now(),
        item: {
          type: 'commandExecution',
          id: cmdItemId,
          pluginId: null,
          scriptPath: null,
          command: 'npm test',
          cwd: th.cwd,
          processId: null,
          source: 'agent',
          status: 'inProgress',
          commandActions: [],
          aggregatedOutput: null,
          exitCode: null,
          durationMs: null,
        },
      },
    });

    await new Promise((resolve) => {
      active.wake = resolve;
      active.timer = setTimeout(resolve, delayMs);
    });
  }

  activeTurns.delete(turnRec.id);

  if (active.interrupted) {
    turnRec.status = 'interrupted';
    turnRec.completedAt = Math.floor(Date.now() / 1000);
    send({ method: 'turn/completed', params: { threadId: th.id, turn: makeTurnObj(turnRec) } });
    return;
  }

  const parts = [`fake-codex(${th.model}): ok`];
  if (notes.length) parts.push(notes.join('; '));
  if (active.steered.length) parts.push(`steered=[${active.steered.join(' | ')}]`);
  const answer = parts.join(' :: ');

  const msgId = nextId('msg');
  send({
    method: 'item/agentMessage/delta',
    params: { threadId: th.id, turnId: turnRec.id, itemId: msgId, delta: answer },
  });
  send({
    method: 'item/completed',
    params: {
      threadId: th.id,
      turnId: turnRec.id,
      completedAtMs: Date.now(),
      item: {
        type: 'agentMessage',
        id: msgId,
        text: answer,
        phase: 'final_answer',
        moderation: null,
        memoryCitation: null,
        delivery: null,
        questions: null,
      },
    },
  });

  th.tokens = (th.tokens || 0) + 50_000;
  emitTokenUsage(th.id, turnRec.id, th.tokens);

  turnRec.agentText = answer;
  turnRec.status = 'completed';
  turnRec.completedAt = Math.floor(Date.now() / 1000);
  turnRec.durationMs = 20;
  send({ method: 'turn/completed', params: { threadId: th.id, turn: makeTurnObj(turnRec) } });
}

function handleRequest(msg) {
  const { id, method, params = {} } = msg;

  if (msg.jsonrpc !== undefined) {
    send({ id, error: { code: -32600, message: 'Codex app-server omits jsonrpc header on wire' } });
    return;
  }

  if (method === 'initialize') {
    if (!params?.clientInfo?.name || typeof params?.capabilities?.experimentalApi !== 'boolean') {
      send({ id, error: { code: -32602, message: 'Invalid initialize params' } });
      return;
    }
    initialized = true;
    send({
      id,
      result: {
        userAgent: 'codex_app_server/0.172.0-fake (Linux; x86_64)',
        codexHome: '/tmp/.codex',
        platformFamily: 'unix',
        platformOs: 'linux',
      },
    });
    return;
  }

  if (!initialized) {
    send({ id, error: { code: -32002, message: 'Not initialized' } });
    return;
  }

  if (method === 'config/read') {
    const layers = [];
    if (activeNativeProfile) {
      layers.push({
        name: { type: 'user', file: '/tmp/.codex/config.toml', profile: activeNativeProfile },
        version: '1',
        config: {},
        disabledReason: null,
      });
    }
    send({
      id,
      result: {
        config: {
          model: effectiveModel,
          model_provider: effectiveProvider,
          model_reasoning_effort: effectiveEffort,
          sandbox_mode: effectiveSandbox,
          ...(activeNativeProfile ? { profile: activeNativeProfile } : {}),
        },
        origins: {},
        layers,
      },
    });
    return;
  }

  if (method === 'thread/start') {
    const th = {
      id: nextId('thr'),
      cwd: params.cwd || process.cwd(),
      model: params.model || effectiveModel,
      effort: effectiveEffort,
      createdAt: Math.floor(Date.now() / 1000),
      turns: [],
      tokens: 0,
    };
    threads.set(th.id, th);
    send({
      id,
      result: {
        thread: makeThreadObj(th),
        model: th.model,
        modelProvider: effectiveProvider,
        serviceTier: null,
        disabledPluginIds: [],
        cwd: th.cwd,
        instructionSources: [],
        approvalPolicy: params.approvalPolicy || 'untrusted',
        approvalsReviewer: 'user',
        sandbox: { type: 'workspaceWrite', writableRoots: [th.cwd], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
        reasoningEffort: th.effort,
      },
    });
    return;
  }

  if (method === 'thread/resume') {
    const th = threads.get(params.threadId);
    if (!th) {
      send({ id, error: { code: -32602, message: `Unknown thread ${params.threadId}` } });
      return;
    }
    if (params.model) th.model = params.model;
    send({
      id,
      result: {
        thread: makeThreadObj(th),
        model: th.model,
        modelProvider: 'openai',
        serviceTier: null,
        disabledPluginIds: [],
        cwd: th.cwd,
        instructionSources: [],
        approvalPolicy: params.approvalPolicy || 'untrusted',
        approvalsReviewer: 'user',
        sandbox: { type: 'workspaceWrite', writableRoots: [th.cwd], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
        reasoningEffort: th.effort,
        collaborationMode: null,
        turnsBackwardsCursor: null,
        itemsBackwardsCursor: null,
      },
    });
    return;
  }

  if (method === 'thread/fork') {
    const src = threads.get(params.threadId);
    if (!src) {
      send({ id, error: { code: -32602, message: `Unknown thread ${params.threadId}` } });
      return;
    }
    let copiedTurns = [...src.turns];
    if (params.lastTurnId) {
      const idx = copiedTurns.findIndex((t) => t.id === params.lastTurnId);
      if (idx >= 0) copiedTurns = copiedTurns.slice(0, idx + 1);
    }
    const forked = {
      ...src,
      id: nextId('thr'),
      forkedFromId: src.id,
      model: params.model || src.model,
      turns: copiedTurns,
      createdAt: Math.floor(Date.now() / 1000),
    };
    threads.set(forked.id, forked);
    send({
      id,
      result: {
        thread: makeThreadObj(forked),
        model: forked.model,
        modelProvider: 'openai',
        serviceTier: null,
        disabledPluginIds: [],
        cwd: forked.cwd,
        instructionSources: [],
        approvalPolicy: params.approvalPolicy || 'untrusted',
        approvalsReviewer: 'user',
        sandbox: { type: 'workspaceWrite', writableRoots: [forked.cwd], networkAccess: true, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
        reasoningEffort: forked.effort,
      },
    });
    return;
  }

  if (method === 'thread/list') {
    const data = [...threads.values()].reverse().map(makeThreadObj);
    send({ id, result: { data, nextCursor: null, backwardsCursor: null } });
    return;
  }

  if (method === 'thread/turns/list') {
    const th = threads.get(params.threadId);
    if (!th) {
      send({ id, error: { code: -32602, message: `Unknown thread ${params.threadId}` } });
      return;
    }
    const ordered = params.sortDirection === 'asc' ? [...th.turns] : [...th.turns].reverse();
    send({ id, result: { data: ordered.map(makeTurnObj), nextCursor: null, backwardsCursor: null } });
    return;
  }

  if (method === 'thread/revert') {
    const th = threads.get(params.threadId);
    if (!th) {
      send({ id, error: { code: -32602, message: `Unknown thread ${params.threadId}` } });
      return;
    }
    const idx = th.turns.findIndex((t) => t.id === params.beforeTurnId);
    if (idx < 0) {
      send({ id, error: { code: -32602, message: `Unknown turn ${params.beforeTurnId}` } });
      return;
    }
    th.turns = th.turns.slice(0, idx);
    send({ id, result: { thread: makeThreadObj(th), turnsBackwardsCursor: null, itemsBackwardsCursor: null } });
    send({ method: 'thread/reverted', params: { threadId: th.id } });
    return;
  }

  if (method === 'thread/compact/start') {
    const th = threads.get(params.threadId);
    if (!th) {
      send({ id, error: { code: -32602, message: `Unknown thread ${params.threadId}` } });
      return;
    }
    send({ id, result: {} });
    setTimeout(() => {
      th.tokens = Math.max(5_000, Math.round((th.tokens || 50_000) * 0.2));
      emitTokenUsage(th.id, 'compact', th.tokens);
      send({
        method: 'item/completed',
        params: {
          threadId: th.id,
          turnId: 'compact',
          completedAtMs: Date.now(),
          item: { type: 'contextCompaction', id: nextId('cmp') },
        },
      });
    }, 15);
    return;
  }

  if (method === 'turn/start') {
    const th = threads.get(params.threadId);
    if (!th) {
      send({ id, error: { code: -32602, message: `Unknown thread ${params.threadId}` } });
      return;
    }
    // Validate required text_elements per Codex 0.172.0 UserInput schema!
    for (const part of params.input ?? []) {
      if (part.type === 'text' && !Array.isArray(part.text_elements)) {
        send({ id, error: { code: -32602, message: 'UserInput text requires text_elements array' } });
        return;
      }
    }
    if (params.model) th.model = params.model;
    if (params.effort) th.effort = params.effort;

    const turnRec = {
      id: nextId('turn'),
      userText: (params.input ?? [])
        .filter((x) => x.type === 'text')
        .map((x) => x.text)
        .join('\n'),
      agentText: '',
      status: 'inProgress',
      startedAt: Math.floor(Date.now() / 1000),
    };
    th.turns.push(turnRec);
    send({ id, result: { turn: makeTurnObj(turnRec) } });
    void runTurn(th, turnRec, params);
    return;
  }

  if (method === 'turn/steer') {
    const active = activeTurns.get(params.expectedTurnId);
    if (!active || active.threadId !== params.threadId) {
      send({ id, error: { code: -32602, message: `expectedTurnId ${params.expectedTurnId} is not active` } });
      return;
    }
    const text = (params.input ?? [])
      .filter((x) => x.type === 'text')
      .map((x) => x.text)
      .join(' ');
    active.steered.push(text);
    send({ id, result: { turnId: active.turnId } });
    return;
  }

  if (method === 'turn/interrupt') {
    const active = activeTurns.get(params.turnId);
    if (active) {
      active.interrupted = true;
      clearTimeout(active.timer);
      active.wake?.();
    }
    send({ id, result: {} });
    return;
  }

  send({ id, error: { code: -32601, message: `Unknown method: ${method}` } });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);

  // Response to server-initiated request
  if (msg.id !== undefined && msg.method === undefined) {
    const p = pendingServerReqs.get(msg.id);
    if (!p) return;
    pendingServerReqs.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message));
    else p.resolve(msg.result);
    return;
  }

  // Client notification
  if (msg.id === undefined && msg.method) {
    return;
  }

  // Client request
  handleRequest(msg);
});
