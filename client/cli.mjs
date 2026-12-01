#!/usr/bin/env node
import { CodexBridge, DEFAULT_CONFIG_PATH, saveBridgeConfig } from './bridge.mjs';
import { expandHome } from './codex-profile.mjs';
import { TerminalUI } from './tui.mjs';

function printHelp() {
  console.log(`codex-bridge — expose a local OpenAI Codex CLI (codex app-server) to an MCP relay

Usage:
  codex-bridge [options]
  codex-bridge init --url <https://...> --token <AGENT_TOKEN> [--agent <name>] [-p <profile>]

Options:
  -p, --profile <name>    Codex config profile (same as \`codex -p <name>\`, e.g. -p work)
  -c, --codex-config <kv> Extra Codex config override (repeatable, passed as \`codex -c key=value\`)
  --codex-home <dir>      Override CODEX_HOME directory for the spawned Codex process
  --connect [name]        Connect to the relay immediately on startup
  --auto                  Approve tool calls automatically (recommended for unattended tmux)
  --confirm               Require terminal y/n confirmation for mutating actions (default)
  --cwd <dir>             Confine workspace root to <dir> (default: current directory)
  --sandbox <mode>        read-only | workspace-write | danger-full-access (default: inherit from Codex/profile)
  --model <model>         Model override for Codex turns
  --effort <level>        Reasoning effort override (e.g. low, medium, high, xhigh)
  --force                 Take over an existing agent name on startup
  --headless              Run without interactive TTY prompt (pure daemon logging)
  --config <path>         Path to bridge config JSON (default: ${DEFAULT_CONFIG_PATH})
  --codex-bin <path>      Path to codex binary (default: $CODEX_BIN or "codex")
  -h, --help              Show this help message

Examples:
  codex-bridge init --url https://codex.example.com --token <AGENT_TOKEN> --agent linux-dev -p work
  codex-bridge -p work                                 # interactive terminal; run /connect inside
  tmux new -s codex 'codex-bridge -p work --connect linux-dev --auto --cwd ~/work'
`);
}

function parseCli(argv) {
  const args = argv.slice(2);
  if (args[0] === 'init') {
    const out = { subcommand: 'init', configPath: DEFAULT_CONFIG_PATH, codexConfig: [] };
    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      if (a === '--url' && args[i + 1]) out.url = args[++i].replace(/\/$/, '');
      else if (a === '--token' && args[i + 1]) out.token = args[++i];
      else if (a === '--agent' && args[i + 1]) out.agent = args[++i];
      else if ((a === '-p' || a === '--profile') && args[i + 1]) out.profile = args[++i];
      else if ((a === '-c' || a === '--codex-config') && args[i + 1]) out.codexConfig.push(args[++i]);
      else if (a === '--codex-home' && args[i + 1]) out.codexHome = expandHome(args[++i]);
      else if (a === '--model' && args[i + 1]) out.model = args[++i];
      else if (a === '--effort' && args[i + 1]) out.effort = args[++i];
      else if (a === '--sandbox' && args[i + 1]) out.sandbox = args[++i];
      else if (a === '--config' && args[i + 1]) out.configPath = expandHome(args[++i]);
      else if (a === '-h' || a === '--help') out.help = true;
    }
    return out;
  }

  const out = {
    subcommand: 'run',
    headless: false,
    autoConnect: false,
    connectOpts: { codexConfig: [] },
    configPath: DEFAULT_CONFIG_PATH,
    codexBin: process.env.CODEX_BIN || 'codex',
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-h' || a === '--help') out.help = true;
    else if (a === '--headless') out.headless = true;
    else if (a === '--connect') {
      out.autoConnect = true;
      if (args[i + 1] && !args[i + 1].startsWith('-')) {
        out.connectOpts.name = args[++i];
      }
    } else if (a === '--auto') out.connectOpts.mode = 'auto';
    else if (a === '--confirm') out.connectOpts.mode = 'confirm';
    else if (a === '--force') out.connectOpts.force = true;
    else if ((a === '-p' || a === '--profile') && args[i + 1]) out.connectOpts.profile = args[++i];
    else if ((a === '-c' || a === '--codex-config') && args[i + 1]) out.connectOpts.codexConfig.push(args[++i]);
    else if (a === '--codex-home' && args[i + 1]) out.connectOpts.codexHome = expandHome(args[++i]);
    else if ((a === '--cwd' || a === '-cwd') && args[i + 1]) out.connectOpts.cwd = expandHome(args[++i]);
    else if (a === '--sandbox' && args[i + 1]) out.connectOpts.sandbox = args[++i];
    else if (a === '--model' && args[i + 1]) out.connectOpts.model = args[++i];
    else if (a === '--effort' && args[i + 1]) out.connectOpts.effort = args[++i];
    else if (a === '--config' && args[i + 1]) out.configPath = expandHome(args[++i]);
    else if (a === '--codex-bin' && args[i + 1]) out.codexBin = args[++i];
  }
  return out;
}

async function main() {
  const cli = parseCli(process.argv);
  if (cli.help) {
    printHelp();
    process.exit(0);
  }

  if (cli.subcommand === 'init') {
    if (!cli.url || !cli.token) {
      console.error('Usage: codex-bridge init --url <https://...> --token <AGENT_TOKEN> [--agent <name>] [-p <profile>]');
      process.exit(1);
    }
    const payload = {
      url: cli.url,
      token: cli.token,
      ...(cli.agent ? { agent: cli.agent } : {}),
      ...(cli.profile ? { profile: cli.profile } : {}),
      ...(cli.codexHome ? { codexHome: cli.codexHome } : {}),
      ...(cli.codexConfig?.length ? { codexConfig: cli.codexConfig } : {}),
      ...(cli.model ? { model: cli.model } : {}),
      ...(cli.effort ? { effort: cli.effort } : {}),
      ...(cli.sandbox ? { sandbox: cli.sandbox } : {}),
    };
    const saved = await saveBridgeConfig(payload, cli.configPath);
    console.log(`Saved codex-bridge config to ${saved} (mode 600).`);
    process.exit(0);
  }

  const bridge = new CodexBridge({
    root: cli.connectOpts.cwd || process.cwd(),
    mode: cli.connectOpts.mode || 'confirm',
    sandbox: cli.connectOpts.sandbox || null,
    profile: cli.connectOpts.profile || null,
    codexConfig: cli.connectOpts.codexConfig || [],
    codexHome: cli.connectOpts.codexHome || null,
    model: cli.connectOpts.model || null,
    effort: cli.connectOpts.effort || null,
    configPath: cli.configPath,
    codexBin: cli.codexBin,
  });

  if (cli.headless) {
    const log = (msg) => console.error(`[codex-bridge] ${new Date().toISOString()} ${msg}`);
    bridge.ui = {
      onRelayState: (ev) => log(`relay state=${ev.status}${ev.reason ? ` (${ev.reason})` : ''}${ev.reconnected ? ` reconnect #${bridge.relay.reconnects}` : ''}`),
      onLog: (m, lvl) => log(`[${lvl || 'info'}] ${m}`),
      onRemoteCall: (kind, summary) => log(`MCP ${kind}: ${summary}`),
    };
    const shutdown = async (sig) => {
      log(`${sig} received, shutting down`);
      await bridge.shutdown();
      process.exit(0);
    };
    process.on('SIGTERM', () => void shutdown('SIGTERM'));
    process.on('SIGINT', () => void shutdown('SIGINT'));

    await bridge.connect(cli.connectOpts);
    return;
  }

  const tui = new TerminalUI(bridge);
  process.on('SIGTERM', () => void tui.quit());
  await tui.start({ autoConnectOpts: cli.autoConnect ? cli.connectOpts : null });
}

main().catch((err) => {
  console.error(`[codex-bridge] FATAL: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
