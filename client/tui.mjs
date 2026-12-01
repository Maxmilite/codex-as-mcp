import readline from 'node:readline';
import { DEFAULT_CONFIG_PATH, loadBridgeConfig, saveBridgeConfig } from './bridge.mjs';

/**
 * Interactive terminal UI for codex-bridge.
 *
 * Intentionally uses inline ANSI streaming over standard scrollback instead of
 * an alternate screen buffer, so tmux scrollback, copy-mode, mouse selection,
 * and detach/reattach work natively without screen corruption.
 */

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
};

const COMMANDS = [
  '/connect',
  '/disconnect',
  '/profile',
  '/mode',
  '/sandbox',
  '/model',
  '/effort',
  '/status',
  '/threads',
  '/new',
  '/resume',
  '/fork',
  '/revert',
  '/compact',
  '/steer',
  '/abort',
  '/config',
  '/help',
  '/quit',
];

function parseWords(str) {
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

export function parseConnectArgs(argStr) {
  const words = parseWords(argStr);
  const opts = { codexConfig: [] };
  const positional = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w === '--auto') opts.mode = 'auto';
    else if (w === '--confirm') opts.mode = 'confirm';
    else if (w === '--force') opts.force = true;
    else if ((w === '-p' || w === '--profile') && words[i + 1]) opts.profile = words[++i];
    else if ((w === '-c' || w === '--codex-config') && words[i + 1]) opts.codexConfig.push(words[++i]);
    else if (w === '--codex-home' && words[i + 1]) opts.codexHome = words[++i];
    else if ((w === '--cwd' || w === '-cwd') && words[i + 1]) opts.cwd = words[++i];
    else if (w === '--sandbox' && words[i + 1]) opts.sandbox = words[++i];
    else if (w === '--model' && words[i + 1]) opts.model = words[++i];
    else if (w === '--effort' && words[i + 1]) opts.effort = words[++i];
    else if (w.startsWith('-')) throw new Error(`Unknown /connect flag "${w}". Run /help to see valid flags.`);
    else positional.push(w);
  }
  if (!opts.codexConfig.length) delete opts.codexConfig;
  if (positional[0]) opts.name = positional[0];
  return opts;
}

export class TerminalUI {
  constructor(bridge, { input = process.stdin, output = process.stdout } = {}) {
    this.bridge = bridge;
    this.input = input;
    this.output = output;
    this.rl = null;
    this.ready = false;
    this.streamingLine = false;
    this.pendingApproval = null; // { resolve, allowSession }
    this.lastSigintAt = 0;
    this.closed = false;

    bridge.ui = {
      onRelayState: (ev) => this.#onRelayState(ev),
      onLog: (message, level) => this.log(message, level),
      onCodexStderr: (line) => {
        if (process.env.CODEX_BRIDGE_DEBUG === '1') this.log(`[codex stderr] ${line}`, 'dim');
      },
      onRemoteCall: (kind, summary) => {
        this.println(`${C.magenta}${C.bold}← MCP ${kind}${C.reset} ${C.dim}${summary}${C.reset}`);
      },
      onTurnStarted: () => {
        this.#refreshPrompt();
      },
      onAgentDelta: ({ delta }) => {
        if (!delta) return;
        this.#writeStream(delta);
      },
      onItemStarted: ({ item }) => {
        if (item.type === 'commandExecution' && item.command) {
          this.println(`${C.cyan}$ ${item.command}${C.reset}`);
        } else if (item.type === 'fileChange') {
          const files = (item.changes ?? []).map((c) => c.path).join(', ');
          if (files) this.println(`${C.cyan}✎ ${files}${C.reset}`);
        }
      },
      onItemCompleted: ({ item }) => {
        if (item.type === 'commandExecution') {
          const color = item.exitCode === 0 ? C.green : C.red;
          this.println(`${color}  ↳ exit ${item.exitCode ?? '?'} (${item.durationMs ?? 0}ms)${C.reset}`);
        } else if (item.type === 'agentMessage') {
          this.#endStream();
        }
      },
      onTurnCompleted: ({ turn }) => {
        this.#endStream();
        if (turn?.status === 'interrupted') {
          this.log('Turn interrupted.', 'warn');
        } else if (turn?.status === 'failed') {
          this.log(`Turn failed: ${turn.error?.message || 'unknown error'}`, 'error');
        }
        this.#refreshPrompt();
      },
      onTokenUsage: () => {
        this.#refreshPrompt();
      },
      confirmApproval: (req) => this.#promptApproval(req),
      cancelApproval: () => this.#cancelApproval(),
    };
  }

  #promptString() {
    if (this.pendingApproval) {
      const choices = this.pendingApproval.allowSession ? '[y]es / [s]ession / [n]o / [c]ancel' : '[y]es / [n]o';
      return `${C.yellow}${C.bold}Approve? ${choices} > ${C.reset}`;
    }
    const st = this.bridge.relay.status;
    let badge;
    if (st === 'connected') {
      const modeTag = this.bridge.mode === 'auto' ? `${C.yellow}⚡auto${C.reset}` : `${C.cyan}confirm${C.reset}`;
      badge = `${C.green}● ${this.bridge.relay.name}${C.reset} ${modeTag}`;
    } else if (st === 'reconnecting') {
      badge = `${C.yellow}⟳ ${this.bridge.relay.name} #${this.bridge.relay.consecutiveFailures}${C.reset}`;
    } else if (st === 'connecting') {
      badge = `${C.yellow}… connecting${C.reset}`;
    } else {
      badge = `${C.dim}offline${C.reset}`;
    }
    const busyTag = this.bridge.isBusy ? ` ${C.magenta}running…${C.reset}` : '';
    return `${C.bold}codex-bridge${C.reset} [${badge}${busyTag}] > `;
  }

  #refreshPrompt() {
    if (!this.rl || !this.ready || this.closed) return;
    this.rl.setPrompt(this.#promptString());
    if (!this.streamingLine) {
      this.rl.prompt(true);
    }
  }

  #clearLine() {
    if (!this.output.isTTY) return;
    this.output.write('\r\x1b[2K');
  }

  #writeStream(chunk) {
    if (!this.streamingLine) {
      this.#clearLine();
      this.streamingLine = true;
    }
    this.output.write(chunk);
  }

  #endStream() {
    if (!this.streamingLine) return;
    this.streamingLine = false;
    this.output.write('\n');
    if (this.rl && this.ready && !this.closed) {
      this.rl.setPrompt(this.#promptString());
      this.rl.prompt(true);
    }
  }

  println(line) {
    if (this.streamingLine) {
      this.output.write('\n');
      this.streamingLine = false;
    }
    this.#clearLine();
    this.output.write(`${line}\n`);
    if (this.rl && this.ready && !this.closed) {
      this.rl.setPrompt(this.#promptString());
      this.rl.prompt(true);
    }
  }

  log(message, level = 'info') {
    const prefix =
      level === 'error'
        ? `${C.red}[err]${C.reset}`
        : level === 'warn'
          ? `${C.yellow}[warn]${C.reset}`
          : level === 'dim'
            ? `${C.dim}[dbg]${C.reset}`
            : `${C.blue}[info]${C.reset}`;
    this.println(`${prefix} ${message}`);
  }

  #onRelayState(ev) {
    if (ev.status === 'connected') {
      if (ev.reconnected) {
        this.println(
          `${C.green}${C.bold}● Reconnected${C.reset} as "${this.bridge.relay.name}"` +
            `${ev.offlineSec ? ` after ${ev.offlineSec}s` : ''} (reconnect #${this.bridge.relay.reconnects})`,
        );
      } else {
        this.println(
          `${C.green}${C.bold}● Connected${C.reset} as "${this.bridge.relay.name}" → ${this.bridge.relay.url}\n` +
            `  root=${this.bridge.root} | mode=${this.bridge.mode} | sandbox=${this.bridge.sandbox}`,
        );
      }
    } else if (ev.status === 'reconnecting') {
      const wait = ev.waitMs ? ` — retrying in ${Math.max(1, Math.round(ev.waitMs / 1000))}s` : '';
      this.println(
        `${C.yellow}⟳ Keepalive reconnecting (#${ev.attempt})${C.reset}: ${ev.reason || 'network error'}${wait}`,
      );
    } else if (ev.status === 'disconnected' && ev.reason) {
      this.println(`${C.yellow}○ Disconnected:${C.reset} ${ev.reason}`);
    }
    this.#refreshPrompt();
  }

  #promptApproval({ title, detail, allowSession }) {
    if (this.pendingApproval) this.#cancelApproval();
    this.println('');
    this.println(`${C.yellow}${C.bold}┌─ ${title} ─${C.reset}`);
    for (const line of String(detail || '(no details)').slice(0, 1500).split('\n')) {
      this.println(`${C.yellow}│${C.reset} ${line}`);
    }
    this.println(`${C.yellow}└────────────────────────────────────────${C.reset}`);

    return new Promise((resolve) => {
      this.pendingApproval = { resolve, allowSession };
      this.#refreshPrompt();
    });
  }

  #cancelApproval() {
    if (!this.pendingApproval) return;
    const { resolve } = this.pendingApproval;
    this.pendingApproval = null;
    resolve('cancel');
    this.#refreshPrompt();
  }

  #handleApprovalInput(raw) {
    const { resolve, allowSession } = this.pendingApproval;
    const ans = raw.trim().toLowerCase();
    if (ans === 'y' || ans === 'yes') {
      this.pendingApproval = null;
      this.log('Approved once.', 'info');
      resolve('accept');
    } else if (allowSession && (ans === 's' || ans === 'session')) {
      this.pendingApproval = null;
      this.log('Approved for session.', 'info');
      resolve('acceptForSession');
    } else if (ans === 'c' || ans === 'cancel') {
      this.pendingApproval = null;
      this.log('Cancelled turn.', 'warn');
      resolve('cancel');
    } else if (ans === 'n' || ans === 'no' || ans === '') {
      this.pendingApproval = null;
      this.log('Denied.', 'warn');
      resolve('decline');
    } else {
      this.println(`${C.yellow}Please enter y, ${allowSession ? 's, ' : ''}n, or c.${C.reset}`);
    }
    this.#refreshPrompt();
  }

  async start({ autoConnectOpts = null } = {}) {
    this.rl = readline.createInterface({
      input: this.input,
      output: this.output,
      terminal: Boolean(this.output.isTTY),
      completer: (line) => {
        if (!line.startsWith('/')) return [[], line];
        const hits = COMMANDS.filter((c) => c.startsWith(line));
        return [hits.length ? hits : COMMANDS, line];
      },
    });

    this.println(
      `${C.bold}codex-bridge${C.reset} ${C.dim}(Codex app-server ↔ MCP relay with keepalive)${C.reset}\n` +
        `${C.dim}Type /connect [name] [--auto] [--cwd DIR] to attach, /help for commands, or chat directly when idle.${C.reset}`,
    );

    this.rl.on('line', (line) => {
      void this.#onLine(line);
    });

    this.rl.on('SIGINT', () => {
      if (this.pendingApproval) {
        this.#cancelApproval();
        return;
      }
      if (this.bridge.activeTurn) {
        this.log('Interrupting active Codex turn…', 'warn');
        void this.bridge.interruptActiveTurn().catch((err) => this.log(err.message, 'error'));
        return;
      }
      const now = Date.now();
      if (now - this.lastSigintAt < 2000) {
        void this.quit();
      } else {
        this.lastSigintAt = now;
        this.println(`${C.dim}Press Ctrl-C again (or /quit) to exit. In tmux, detach with Ctrl-b d.${C.reset}`);
      }
    });

    this.rl.on('close', () => {
      if (!this.closed) void this.quit();
    });

    this.ready = true;
    this.#refreshPrompt();

    if (autoConnectOpts) {
      try {
        await this.bridge.connect(autoConnectOpts);
      } catch (err) {
        this.log(`Auto-connect failed: ${err.message}`, 'error');
      }
    }
  }

  async quit() {
    if (this.closed) return;
    this.closed = true;
    this.println(`${C.dim}Shutting down codex-bridge…${C.reset}`);
    this.rl?.close();
    await this.bridge.shutdown();
    process.exit(0);
  }

  async #onLine(raw) {
    if (this.pendingApproval) {
      this.#handleApprovalInput(raw);
      return;
    }

    const line = raw.trim();
    if (!line) {
      this.#refreshPrompt();
      return;
    }

    if (!line.startsWith('/')) {
      if (this.bridge.isBusy) {
        this.log('Codex is currently running a turn. Use /steer <message> to redirect it or /abort to interrupt.', 'warn');
        return;
      }
      try {
        await this.bridge.runLocalPrompt(line);
      } catch (err) {
        this.log(err.message, 'error');
      }
      this.#refreshPrompt();
      return;
    }

    const space = line.indexOf(' ');
    const cmd = (space === -1 ? line : line.slice(0, space)).toLowerCase();
    const rest = space === -1 ? '' : line.slice(space + 1).trim();

    try {
      await this.#runCommand(cmd, rest);
    } catch (err) {
      this.log(err.message, 'error');
    }
    this.#refreshPrompt();
  }

  async #runCommand(cmd, rest) {
    switch (cmd) {
      case '/connect': {
        const opts = parseConnectArgs(rest);
        await this.bridge.connect(opts);
        break;
      }
      case '/disconnect': {
        if (!this.bridge.relay.active) {
          this.log('Not connected.', 'info');
          return;
        }
        await this.bridge.disconnect();
        break;
      }
      case '/profile': {
        if (!rest) {
          const cur = this.bridge.profile || '(default)';
          const mode = this.bridge.appServer.profileResolution?.mode;
          this.log(`Current Codex profile: ${cur}${mode ? ` (${mode})` : ''} (use /profile <name> or /profile default)`, 'info');
          return;
        }
        await this.bridge.setProfile(rest);
        this.log(`Codex profile set to ${this.bridge.profile || '(default)'}.`, 'info');
        break;
      }
      case '/mode': {
        if (!rest) {
          this.log(`Current mode: ${this.bridge.mode} (use /mode auto or /mode confirm)`, 'info');
          return;
        }
        this.bridge.setMode(rest);
        this.log(`Mode set to ${this.bridge.mode}.`, 'info');
        break;
      }
      case '/sandbox': {
        if (!rest) {
          this.log(
            `Current sandbox: ${this.bridge.sandbox || `${this.bridge.resolvedSandbox || 'profile-default'} (inherited)`} (read-only | workspace-write | danger-full-access | default)`,
            'info',
          );
          return;
        }
        this.bridge.setSandbox(rest);
        this.log(`Sandbox set to ${this.bridge.sandbox || 'default (inherit from profile)'}.`, 'info');
        break;
      }
      case '/model': {
        if (!rest) {
          this.log(`Current model: ${this.bridge.resolvedModel || this.bridge.model || '(Codex default)'}`, 'info');
          return;
        }
        this.bridge.model = rest === 'default' ? null : rest;
        this.log(`Model override set to ${this.bridge.model || '(Codex default)'} for next turn.`, 'info');
        break;
      }
      case '/effort': {
        if (!rest) {
          this.log(`Current effort: ${this.bridge.resolvedEffort || this.bridge.effort || '(Codex default)'}`, 'info');
          return;
        }
        this.bridge.effort = rest === 'default' ? null : rest;
        this.log(`Reasoning effort override set to ${this.bridge.effort || '(Codex default)'}.`, 'info');
        break;
      }
      case '/status': {
        const s = this.bridge.getStatusSnapshot();
        const ctx =
          s.context?.tokens != null
            ? `${s.context.tokens.toLocaleString()} / ${s.context.window?.toLocaleString() ?? '?'} (${Math.round(s.context.percent ?? 0)}%)`
            : 'unknown';
        this.println(
          [
            `${C.bold}Status:${C.reset}`,
            `  relay      ${s.keepalive.status}${s.keepalive.name ? ` (${s.keepalive.name} → ${s.keepalive.url})` : ''}`,
            `  keepalive  reconnects=${s.keepalive.reconnects}, failures=${s.keepalive.consecutiveFailures}, pendingReplies=${s.keepalive.pendingReplies}`,
            `  root       ${s.root}`,
            ...(s.profile ? [`  profile    ${s.profile}${s.profileMode ? ` (${s.profileMode})` : ''}`] : []),
            `  thread     ${s.threadId || '(none yet)'}`,
            `  model      ${s.model || '(default)'}${s.modelProvider ? ` [${s.modelProvider}]` : ''}${s.effort ? ` (effort=${s.effort})` : ''}`,
            `  policy     mode=${s.mode}, sandbox=${s.sandbox}`,
            `  context    ${ctx}`,
            `  busy       ${s.busy ? `yes (${s.activeTurnSource || 'working'})` : 'no'}`,
          ].join('\n'),
        );
        break;
      }
      case '/threads': {
        const res = await this.bridge.manageThread({ action: 'list' });
        this.println(res.text);
        break;
      }
      case '/new': {
        const res = await this.bridge.manageThread({ action: 'new', model: rest || null });
        this.log(res.text, 'info');
        break;
      }
      case '/resume': {
        if (!rest) throw new Error('Usage: /resume <threadId>');
        const res = await this.bridge.manageThread({ action: 'resume', threadId: rest });
        this.log(res.text, 'info');
        break;
      }
      case '/fork': {
        const res = await this.bridge.manageThread({ action: 'fork', lastTurnId: rest || null });
        this.log(res.text, 'info');
        break;
      }
      case '/revert': {
        if (!rest) throw new Error('Usage: /revert <beforeTurnId>  (run /threads first to inspect turn ids)');
        const res = await this.bridge.manageThread({ action: 'revert', beforeTurnId: rest });
        this.log(res.text, 'info');
        break;
      }
      case '/compact': {
        this.log('Compacting active thread context…', 'info');
        const res = await this.bridge.compactThread();
        this.log(`Compacted: ${res.tokensBefore ?? '?'} → ${res.tokensAfter ?? '?'} tokens (${res.note})`, 'info');
        break;
      }
      case '/steer': {
        if (!rest) throw new Error('Usage: /steer <instruction>');
        const res = await this.bridge.steerActiveTurn(rest);
        this.log(res.text, 'info');
        break;
      }
      case '/abort': {
        await this.bridge.interruptActiveTurn();
        this.log('Interrupt requested.', 'warn');
        break;
      }
      case '/config': {
        const words = parseWords(rest);
        if (words[0] === 'set' && words[1] && words[2]) {
          const saved = { url: words[1].replace(/\/$/, ''), token: words[2], ...(words[3] ? { agent: words[3] } : {}) };
          const p = await saveBridgeConfig(saved, this.bridge.configPath);
          this.log(`Saved relay config to ${p} (mode 600).`, 'info');
          return;
        }
        try {
          const cfg = await loadBridgeConfig(this.bridge.configPath);
          this.println(
            `Config (${this.bridge.configPath}):\n  url:     ${cfg.url}\n  token:   ${cfg.token.slice(0, 6)}…(${cfg.token.length} chars)\n  agent:   ${cfg.agent || '(hostname)'}\n  profile: ${cfg.profile || '(default)'}`,
          );
        } catch (err) {
          this.log(err.message, 'warn');
          this.println(`To save: /config set https://codex.example.com <AGENT_TOKEN> [agentName]`);
        }
        break;
      }
      case '/help': {
        this.println(
          [
            `${C.bold}Commands:${C.reset}`,
            '  /connect [name] [-p PROFILE] [--auto|--confirm] [--cwd DIR] [--sandbox MODE] [--model M] [--effort E] [--force]',
            '  /disconnect                      Detach from relay (keeps Codex thread alive locally)',
            '  /profile [name|default]          Switch Codex config profile (like `codex -p <name>`)',
            '  /mode [auto|confirm]             Toggle approval confirmation gate live',
            '  /sandbox [mode|default]          read-only | workspace-write | danger-full-access | default',
            '  /model [name|default]            Set model override for subsequent turns',
            '  /effort [level|default]          Set reasoning effort (low|medium|high|xhigh)',
            '  /status                          Show relay keepalive, thread, model, and context usage',
            '  /threads                         List current thread turns and saved threads',
            '  /new [model]                     Start a fresh Codex thread',
            '  /resume <threadId>               Resume an existing Codex thread',
            '  /fork [lastTurnId]               Fork the current thread',
            '  /revert <beforeTurnId>           Rewind thread history before a turn',
            '  /compact                         Compact current thread context',
            '  /steer <msg>                     Inject mid-turn steering into active turn',
            '  /abort                           Interrupt active turn',
            `  /config [set <url> <token> [name]]  Inspect or save ${DEFAULT_CONFIG_PATH}`,
            '  /quit                            Disconnect and exit',
            '',
            `${C.dim}Any text without "/" is sent directly to the active Codex thread.${C.reset}`,
          ].join('\n'),
        );
        break;
      }
      case '/quit':
      case '/exit':
        await this.quit();
        break;
      default:
        this.log(`Unknown command "${cmd}". Type /help for available commands.`, 'warn');
    }
  }
}
