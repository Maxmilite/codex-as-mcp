/**
 * Relay configuration, loaded once at startup from environment variables.
 *
 * Authentication design:
 *   - Agent side (/agent/*): static AGENT_TOKEN (headless Linux codex-bridge).
 *   - MCP side (/mcp): supports Feishu OAuth 2.1, an optional static
 *     MCP_BEARER_TOKEN (for Antigravity / CLI clients), or both simultaneously.
 */

const int = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

export function loadConfig(env = process.env) {
  const publicUrl = (env.PUBLIC_URL ?? '').replace(/\/$/, '');
  const oauth = Boolean(env.FEISHU_APP_ID && env.FEISHU_APP_SECRET && publicUrl);
  const mcpBearerToken = (env.MCP_BEARER_TOKEN ?? '').trim();
  const allowNoAuth = env.MCP_ALLOW_NO_AUTH === '1';
  const agentToken = (env.AGENT_TOKEN ?? '').trim();

  const config = {
    host: env.HOST ?? '127.0.0.1',
    port: int(env.PORT, 18820),
    stateDir: env.STATE_DIR ?? new URL('../state', import.meta.url).pathname,
    publicUrl,
    oauth,
    mcpBearerToken,
    allowNoAuth,
    feishu: {
      appId: env.FEISHU_APP_ID ?? '',
      appSecret: env.FEISHU_APP_SECRET ?? '',
      allowedOpenIds: (env.ALLOWED_OPEN_ID ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    },
    agentToken,
    // Keep pollHoldMs safely under nginx proxy_read_timeout (e.g. 25s vs 120s).
    pollHoldMs: int(env.POLL_HOLD_SEC, 25) * 1000,
    // An agent silent longer than this is marked offline.
    agentTtlMs: int(env.AGENT_TTL_SEC, 45) * 1000,
    // In-flight tasks stay alive for this grace window while the agent reconnects.
    reconnectGraceMs: int(env.RECONNECT_GRACE_SEC, 180) * 1000,
    // How long an MCP tool call blocks before returning a taskId.
    defaultWaitMs: int(env.DEFAULT_WAIT_SEC, 45) * 1000,
    maxWaitMs: int(env.MAX_WAIT_SEC, 240) * 1000,
    taskTtlMs: int(env.TASK_TTL_SEC, 3600) * 1000,
    readOnly: env.READ_ONLY === '1',
  };

  if (!config.oauth && !config.mcpBearerToken && !config.allowNoAuth) {
    throw new Error(
      'MCP auth is not configured. Set PUBLIC_URL + FEISHU_APP_ID + FEISHU_APP_SECRET (OAuth 2.1), ' +
        'and/or MCP_BEARER_TOKEN (static bearer). For local experiments only, set MCP_ALLOW_NO_AUTH=1.',
    );
  }
  if (config.oauth && !config.publicUrl.startsWith('https://') && env.ALLOW_INSECURE_PUBLIC_URL !== '1') {
    throw new Error('PUBLIC_URL must be an https:// URL — OAuth clients will not follow a plaintext redirect.');
  }
  if (!config.agentToken && !config.allowNoAuth) {
    throw new Error('AGENT_TOKEN is required: it proves a codex-bridge session may attach to this relay.');
  }
  if (config.mcpBearerToken && config.agentToken && config.mcpBearerToken === config.agentToken) {
    throw new Error('MCP_BEARER_TOKEN and AGENT_TOKEN must be different secrets so an agent token cannot invoke MCP tools.');
  }

  return config;
}
