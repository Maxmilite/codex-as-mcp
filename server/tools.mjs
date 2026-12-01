import { z } from 'zod';

/**
 * MCP tool surface for driving a remote Codex CLI (`codex app-server`).
 *
 * `codex_ask` + `codex_steer` + `codex_task` are the primary workflow:
 * delegate a whole engineering task to Codex, steer it mid-turn if it drifts,
 * and collect long-running tasks asynchronously. The file/shell tools exist as
 * fenced escape hatches when exact bytes or one deterministic command are needed.
 */

const text = (s) => ({ content: [{ type: 'text', text: s }] });
const errorText = (s) => ({ isError: true, content: [{ type: 'text', text: s }] });

const agentArg = z
  .string()
  .optional()
  .describe('Which connected codex-bridge agent to target, e.g. "linux-dev". Required when more than one is connected; call codex_status to list them.');

const waitArg = z
  .number()
  .int()
  .min(5)
  .max(240)
  .optional()
  .describe('Seconds to wait for a result before returning a task id. Defaults to 45. Raise it for known-slow tasks instead of tight polling.');

const tokens = (n) => {
  if (n < 1000) return String(n);
  if (n < 1_000_000) {
    const k = n / 1000;
    return `${Number.isInteger(k) ? k : k.toFixed(1)}k`;
  }
  const m = n / 1_000_000;
  return `${Number.isInteger(m) ? m : m.toFixed(2)}M`;
};

const bytes = (n) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);

function render(kind, result) {
  if (result == null) return '(no output)';
  if (kind === 'ask' && typeof result === 'object') {
    const parts = [];
    if (result.text) parts.push(result.text);
    const meta = [];
    if (result.threadId) meta.push(`thread=${result.threadId}`);
    if (result.turnId) meta.push(`turn=${result.turnId}`);
    if (result.commandsRun) meta.push(`commands=${result.commandsRun}`);
    if (result.filesChanged?.length) meta.push(`changed=${result.filesChanged.join(', ')}`);
    if (meta.length) parts.push(`[${meta.join(' | ')}]`);
    return parts.join('\n\n') || '(Codex produced no text)';
  }
  if (kind === 'compact' && typeof result === 'object') {
    const before = result.tokensBefore;
    const after = result.tokensAfter;
    const saved =
      typeof before === 'number' && typeof after === 'number' && before > 0
        ? ` (${Math.max(0, Math.round((1 - after / before) * 100))}% smaller)`
        : '';
    const line =
      before != null || after != null
        ? `context compacted: ${before ?? '?'} → ${after ?? '?'} tokens${saved}`
        : 'context compacted';
    return result.note ? `${line}\n${result.note}` : line;
  }
  if (kind === 'exec' && typeof result === 'object') {
    const parts = [];
    if (result.stdout?.trim()) parts.push(result.stdout.replace(/\s+$/, ''));
    if (result.stderr?.trim()) parts.push(`[stderr]\n${result.stderr.replace(/\s+$/, '')}`);
    parts.push(`[exit ${result.code}${result.signal ? `, ${result.signal}` : ''}${result.timedOut ? ', timed out' : ''}]`);
    return parts.join('\n\n');
  }
  if (typeof result === 'string') return result;
  if (result.text) return result.text;
  return JSON.stringify(result, null, 2);
}

export function registerTools(server, { hub, config, log = () => {} }) {
  const quickCall = async (name, kind, args = {}, waitMs = 5_000) => {
    try {
      const { done } = hub.issue({ agent: name, kind, args, taskId: null, waitMs: 0 });
      const outcome = await Promise.race([
        done,
        new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), waitMs).unref?.()),
      ]);
      if (outcome.timeout || outcome.ok === false) return null;
      return outcome.result;
    } catch {
      return null;
    }
  };

  const dispatch = async ({ agent, kind, args, summary, waitSec }) => {
    const name = hub.pick(agent);
    if (config.readOnly && !['status', 'ask', 'steer'].includes(kind)) {
      return errorText('This relay is running read-only; only codex_status, codex_ask and codex_steer are available.');
    }

    const waitMs = Math.min((waitSec ?? config.defaultWaitMs / 1000) * 1000, config.maxWaitMs);
    const task = hub.createTask({ agent: name, kind, summary });
    const { done } = hub.issue({ agent: name, kind, args, taskId: task.id, waitMs: 0 });
    const outcome = await Promise.race([
      done,
      new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), waitMs).unref?.()),
    ]);

    if (outcome.timeout) {
      log(`task ${task.id} still running after ${Math.round(waitMs / 1000)}s`);
      const snap = hub.task(task.id);
      const recent = snap.progress.slice(-5).map((p) => `  - ${p.text}`).join('\n');
      return text(
        `${name} is still working on this after ${Math.round(waitMs / 1000)}s.\n\n` +
          `task id: ${task.id}\n` +
          (recent ? `\nRecent progress:\n${recent}\n` : '') +
          `\nCall codex_task with {"taskId": "${task.id}", "waitSec": 30} to wait/collect, or codex_steer to redirect it mid-turn. Do not repeat codex_ask.`,
      );
    }
    if (outcome.ok === false) return errorText(`${name}: ${outcome.error}`);
    return text(render(kind, outcome.result));
  };

  server.registerTool(
    'codex_ask',
    {
      title: 'Delegate a task to the remote Codex agent',
      description:
        'Hand a task to the remote OpenAI Codex CLI agent (running via codex app-server on the target machine). ' +
        'PREFERRED over codex_exec / codex_read / codex_write / codex_edit: Codex owns the local shell, repo, and toolchain, ' +
        'can run commands, inspect errors, and iterate until the job is done. ' +
        'If the task takes longer than waitSec, returns a taskId to collect via codex_task (and you can redirect it mid-turn with codex_steer).',
      inputSchema: {
        prompt: z
          .string()
          .describe(
            'Concrete task instructions for Codex. State the goal, relevant file paths, constraints, and acceptance criteria clearly — Codex does not see this chat history.',
          ),
        cwd: z
          .string()
          .optional()
          .describe('Optional subdirectory relative to the bridge root to run this turn in.'),
        model: z
          .string()
          .optional()
          .describe('Optional model override for this turn and subsequent turns on the thread.'),
        effort: z
          .string()
          .optional()
          .describe('Optional reasoning effort override (e.g. "low", "medium", "high", "xhigh").'),
        newThread: z
          .boolean()
          .optional()
          .describe('If true, start a fresh Codex thread before running this prompt.'),
        agent: agentArg,
        waitSec: waitArg,
      },
    },
    ({ prompt, cwd, model, effort, newThread, agent, waitSec }) =>
      dispatch({
        agent,
        kind: 'ask',
        args: { prompt, cwd, model, effort, newThread: Boolean(newThread) },
        summary: prompt.slice(0, 80),
        waitSec,
      }),
  );

  server.registerTool(
    'codex_steer',
    {
      title: 'Steer an actively running Codex turn mid-flight',
      description:
        'Inject a live course-correction into Codex while it is actively executing a turn (codex app-server turn/steer), ' +
        'without aborting or discarding its work. Use this if codex_task progress shows Codex going down the wrong path or hedging unnecessarily.',
      inputSchema: {
        prompt: z.string().describe('Direct steering instruction to inject into the active turn.'),
        agent: agentArg,
      },
    },
    async ({ prompt, agent }) => {
      const name = hub.pick(agent);
      const { done } = hub.issue({ agent: name, kind: 'steer', args: { prompt }, taskId: null, waitMs: 15_000 });
      const outcome = await done;
      if (outcome.timeout) return errorText(`${name}: steer timed out after 15s (agent may be temporarily unreachable).`);
      if (outcome.ok === false) return errorText(`${name}: ${outcome.error}`);
      return text(render('steer', outcome.result));
    },
  );

  server.registerTool(
    'codex_task',
    {
      title: 'Check progress, wait for, or abort a running task',
      description:
        'Collect the result (or live progress) of a codex_ask or codex_exec that returned a taskId. ' +
        'Optionally pass waitSec to long-poll briefly for completion instead of rapid retries. Set abort=true to interrupt the active Codex turn.',
      inputSchema: {
        taskId: z.string().describe('The task id returned by codex_ask or codex_exec.'),
        abort: z.boolean().optional().describe('Interrupt and stop this running task.'),
        waitSec: z
          .number()
          .int()
          .min(0)
          .max(120)
          .optional()
          .describe('Optional seconds to wait for completion before returning current progress. Defaults to 0.'),
      },
    },
    async ({ taskId, abort, waitSec }) => {
      const task = hub.task(taskId);
      if (abort) {
        if (task.status !== 'running') return text(`Task ${taskId} already finished as ${task.status}; nothing to abort.`);
        hub.issue({ agent: task.agent, kind: 'abort', args: { taskId } });
        return text(`Asked ${task.agent} to interrupt task ${taskId}. Call codex_task again to confirm final state.`);
      }

      const current = waitSec ? await hub.waitForTask(taskId, waitSec * 1000) : hub.task(taskId);
      if (current.status === 'running') {
        const secs = Math.round((Date.now() - current.startedAt) / 1000);
        const lines = [`${current.agent} is still working on ${current.kind} (${current.summary}) — ${secs}s elapsed.`];
        if (current.disconnectedSince) {
          const offSec = Math.round((Date.now() - current.disconnectedSince) / 1000);
          lines.push(`Warning: agent network link dropped ${offSec}s ago; waiting for automatic keepalive reconnect (local Codex continues running).`);
        }
        if (current.progress.length) {
          lines.push('', 'Recent progress:');
          for (const p of current.progress.slice(-8)) {
            const ago = Math.round((Date.now() - p.at) / 1000);
            lines.push(`  [${ago}s ago] ${p.text}`);
          }
        }
        return text(lines.join('\n'));
      }
      if (current.status === 'failed') return errorText(`${current.agent}: ${current.error}`);
      if (current.status === 'aborted') return text(`Task ${taskId} was aborted: ${current.error ?? 'interrupted'}`);
      return text(render(current.kind, current.result));
    },
  );

  server.registerTool(
    'codex_status',
    {
      title: 'Inspect connected Codex agents, context usage, and keepalive state',
      description:
        'Live state of connected codex-bridge agent(s): working directory, active threadId, model/effort, sandbox/mode, ' +
        'context window fill, busy state, and reconnect stats. Always answers inline without waiting behind a long turn.',
      inputSchema: {
        agent: agentArg,
      },
    },
    async ({ agent }) => {
      const agents = hub.list({ includeReconnecting: true });
      if (!agents.length) {
        return text('No codex-bridge agent is connected right now. Ask the user to run /connect in codex-bridge.');
      }

      if (!agent && agents.length > 1) {
        return text(
          agents
            .map((a) => {
              const state = a.online ? 'online' : `reconnecting (${Math.round((Date.now() - a.offlineAt) / 1000)}s)`;
              return (
                `${a.name}  [${state}]  ${a.cwd || '?'}  [${a.model || '?'}]` +
                `${a.tasks ? `  ${a.tasks} task(s)` : ''}${a.queued ? `  ${a.queued} queued` : ''}`
              );
            })
            .join('\n') + '\n\nPass agent to inspect one in detail.',
        );
      }

      const targetInfo = agent ? agents.find((a) => a.name === agent) : agents[0];
      if (!targetInfo) {
        return errorText(`Agent "${agent}" is not connected. Available: ${agents.map((a) => a.name).join(', ')}.`);
      }

      const live = targetInfo.online ? await quickCall(targetInfo.name, 'status') : null;
      const rows = [`agent ${targetInfo.name} (${targetInfo.online ? 'online' : 'reconnecting'})`];

      if (live) {
        rows.push(`  root       ${live.root}`);
        if (live.pwd && live.pwd !== live.root) rows.push(`  pwd        ${live.pwd}`);
        if (live.profile) rows.push(`  profile    ${live.profile}${live.profileMode ? ` (${live.profileMode})` : ''}`);
        rows.push(`  thread     ${live.threadId ?? '(none — starts on first ask)'}`);
        rows.push(
          `  model      ${live.model ?? targetInfo.model ?? '?'}` +
            `${live.modelProvider ? ` [${live.modelProvider}]` : ''}` +
            `${live.effort ? ` (effort: ${live.effort})` : ''}`,
        );
        rows.push(`  policy     mode=${live.mode}, sandbox=${live.sandbox ?? '?'}`);

        const c = live.context;
        if (!c || (c.tokens == null && c.window == null)) {
          rows.push('  context    unknown (no turns completed yet)');
        } else if (c.tokens == null) {
          rows.push(`  context    ${c.window.toLocaleString()} tokens window (usage not yet reported)`);
        } else {
          const used = tokens(c.tokens);
          const win = c.window ? tokens(c.window) : '?';
          const pct = c.percent != null ? `${Math.round(c.percent)}%` : '?';
          const warn = c.percent != null && c.percent >= 75 ? '   ← getting full; consider codex_compact' : '';
          rows.push(`  context    ${used} / ${win} tokens (${pct})${warn}`);
        }
        rows.push(
          `  busy       ${live.busy ? `yes — ${live.activeTurnSource ?? 'running'} (turn ${live.activeTurnId ?? '?'})` : 'no'}` +
            `${live.remote?.queued ? `, ${live.remote.queued} queued` : ''}`,
        );
        if (live.codexVersion) rows.push(`  codex      ${live.codexVersion}`);
        if (live.keepalive) {
          rows.push(
            `  keepalive  reconnects=${live.keepalive.reconnects}, pendingReplies=${live.keepalive.pendingReplies}, failures=${live.keepalive.consecutiveFailures}`,
          );
        }
      } else {
        rows.push(`  cwd        ${targetInfo.cwd || '?'}`);
        rows.push(`  model      ${targetInfo.model || '?'}`);
        rows.push(`  busy       ${targetInfo.tasks ? `${targetInfo.tasks} task(s) running` : 'idle'}${targetInfo.queued ? `, ${targetInfo.queued} queued` : ''}`);
        rows.push(
          targetInfo.online
            ? '  note       agent did not answer status within 5s (relay-side state only)'
            : `  note       offline for ${Math.round((Date.now() - targetInfo.offlineAt) / 1000)}s; waiting for automatic reconnect`,
        );
      }

      rows.push(`  up         ${Math.round((Date.now() - targetInfo.connectedAt) / 1000)}s (relay reconnects: ${targetInfo.reconnectCount})`);
      return text(rows.join('\n'));
    },
  );

  server.registerTool(
    'codex_compact',
    {
      title: 'Compact the active Codex thread context',
      description:
        'Ask Codex app-server to compact the active thread history (thread/compact/start) when codex_status shows context getting full.',
      inputSchema: {
        agent: agentArg,
        waitSec: waitArg,
      },
    },
    ({ agent, waitSec }) =>
      dispatch({
        agent,
        kind: 'compact',
        args: {},
        summary: 'compact Codex thread context',
        waitSec: waitSec ?? 120,
      }),
  );

  server.registerTool(
    'codex_thread',
    {
      title: 'List, switch, fork, or revert Codex threads',
      description:
        'Manage Codex conversation threads and turn history on the remote machine:\n' +
        '- action="list" (default): show active thread, recent turns (with turnIds for revert/fork), and recent saved threads.\n' +
        '- action="new": start a clean new thread (optionally with model/cwd).\n' +
        '- action="resume": attach to an existing threadId.\n' +
        '- action="fork": fork the active (or specified) thread, optionally up through lastTurnId.\n' +
        '- action="revert": rewind conversation history before beforeTurnId (thread/revert; rewinds chat history only, not files on disk).',
      inputSchema: {
        action: z.enum(['list', 'new', 'resume', 'fork', 'revert']).optional().describe('Thread operation. Defaults to "list".'),
        threadId: z.string().optional().describe('Target threadId for resume or fork.'),
        beforeTurnId: z.string().optional().describe('For action="revert": drop this turn and all later turns from history.'),
        lastTurnId: z.string().optional().describe('For action="fork": inclusive last turnId to include in the fork.'),
        cwd: z.string().optional().describe('For action="new": relative subdirectory under bridge root.'),
        model: z.string().optional().describe('For action="new"/"resume"/"fork": optional model override.'),
        limit: z.number().int().min(1).max(100).optional().describe('For action="list": max turns/threads to list (default 20).'),
        agent: agentArg,
        waitSec: waitArg,
      },
    },
    ({ action = 'list', threadId, beforeTurnId, lastTurnId, cwd, model, limit, agent, waitSec }) =>
      dispatch({
        agent,
        kind: 'thread',
        args: { action, threadId, beforeTurnId, lastTurnId, cwd, model, limit },
        summary: `thread ${action}${threadId ? ` ${threadId}` : beforeTurnId ? ` before ${beforeTurnId}` : ''}`,
        waitSec,
      }),
  );

  server.registerTool(
    'codex_exec',
    {
      title: 'Run one deterministic shell command',
      description:
        'Run a single shell command (bash -lc) in the agent root and return stdout, stderr, and exit code.\n\n' +
        'NOT RECOMMENDED for general tasks — prefer codex_ask so Codex can inspect errors and iterate. ' +
        'Use this only when you need one exact deterministic command output (git status, git SHA, version, single grep).',
      inputSchema: {
        command: z.string().describe('Shell command run via bash -lc inside the agent root.'),
        cwd: z.string().optional().describe('Subdirectory relative to agent root.'),
        agent: agentArg,
        waitSec: waitArg,
      },
    },
    ({ command, cwd, agent, waitSec }) =>
      dispatch({ agent, kind: 'exec', args: { command, cwd }, summary: command.slice(0, 80), waitSec }),
  );

  server.registerTool(
    'codex_read',
    {
      title: 'Read a file verbatim with line numbers',
      description:
        'Read a text file with line numbers (paged via offset/limit). Never requires user approval.\n\n' +
        'Prefer codex_ask for investigation; use codex_read when you need exact line numbers or verbatim code.',
      inputSchema: {
        path: z.string().describe('Path relative to the agent root.'),
        offset: z.number().int().min(1).optional().describe('1-based starting line number (default 1).'),
        limit: z.number().int().min(1).max(2000).optional().describe('Max lines to return (default 400).'),
        agent: agentArg,
        waitSec: waitArg,
      },
    },
    ({ path, offset, limit, agent, waitSec }) =>
      dispatch({ agent, kind: 'read', args: { path, offset, limit }, summary: `read ${path}`, waitSec }),
  );

  server.registerTool(
    'codex_write',
    {
      title: 'Write or replace a whole file',
      description:
        'Replace a file completely (creating parent directories if needed). Subject to the bridge confirmation gate unless --auto.\n\n' +
        'PREFER codex_ask when the edit should be verified/compiled/tested afterward.',
      inputSchema: {
        path: z.string().describe('Path relative to the agent root.'),
        content: z.string().describe('Complete file contents.'),
        agent: agentArg,
        waitSec: waitArg,
      },
    },
    ({ path, content, agent, waitSec }) =>
      dispatch({
        agent,
        kind: 'write',
        args: { path, content },
        summary: `write ${path} (${bytes(Buffer.byteLength(content))})`,
        waitSec,
      }),
  );

  server.registerTool(
    'codex_edit',
    {
      title: 'Replace an exact snippet in a file',
      description:
        'Replace an exact string in a file. oldText must match uniquely unless replaceAll=true. Subject to confirmation gate unless --auto.\n\n' +
        'PREFER codex_ask for multi-file or verified edits; use this for small exact surgical fixes.',
      inputSchema: {
        path: z.string().describe('Path relative to the agent root.'),
        oldText: z.string().describe('Exact text to replace, including indentation.'),
        newText: z.string().describe('Replacement text.'),
        replaceAll: z.boolean().optional().describe('Replace all occurrences instead of requiring a unique match.'),
        agent: agentArg,
        waitSec: waitArg,
      },
    },
    ({ path, oldText, newText, replaceAll, agent, waitSec }) =>
      dispatch({
        agent,
        kind: 'edit',
        args: { path, oldText, newText, replaceAll },
        summary: `edit ${path}`,
        waitSec,
      }),
  );
}
