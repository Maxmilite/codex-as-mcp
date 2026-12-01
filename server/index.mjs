#!/usr/bin/env node
import express from 'express';
import { timingSafeEqual } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { authorizationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import { tokenHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/token.js';
import { clientRegistrationHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/register.js';
import { metadataHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/metadata.js';
import { loadConfig } from './config.mjs';
import { Hub, HubError } from './hub.mjs';
import { registerTools } from './tools.mjs';
import { FeishuOAuthProvider } from './oauth.mjs';

/**
 * codex-as-mcp relay server.
 *
 * Bridges outbound-only Linux codex-bridge agents (/agent/*, static AGENT_TOKEN)
 * with MCP clients (/mcp, Feishu OAuth 2.1 and/or static MCP_BEARER_TOKEN).
 */

const log = (msg) => console.error(`[codex-bridge-relay] ${new Date().toISOString()} ${msg}`);

let config;
try {
  config = loadConfig();
} catch (err) {
  log(`FATAL: ${err.message}`);
  process.exit(1);
}

const hub = new Hub({
  log,
  ttlMs: config.agentTtlMs,
  holdMs: config.pollHoldMs,
  reconnectGraceMs: config.reconnectGraceMs,
  taskTtlMs: config.taskTtlMs,
});

const { publicUrl, oauth, mcpBearerToken } = config;
const PRM_PATH = '/.well-known/oauth-protected-resource/mcp';
const RESOURCE_URL = publicUrl ? `${publicUrl}/mcp` : `http://${config.host}:${config.port}/mcp`;
const PRM_URL = publicUrl ? `${new URL(publicUrl).origin}${PRM_PATH}` : `http://${config.host}:${config.port}${PRM_PATH}`;

const constantTimeMatch = (given, expected) => {
  if (!given || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
};

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

let provider = null;

if (oauth) {
  provider = new FeishuOAuthProvider({
    publicUrl,
    appId: config.feishu.appId,
    appSecret: config.feishu.appSecret,
    allowedOpenIds: config.feishu.allowedOpenIds,
    stateDir: config.stateDir,
    log,
  });

  const metadata = {
    issuer: publicUrl,
    authorization_endpoint: `${publicUrl}/authorize`,
    token_endpoint: `${publicUrl}/token`,
    registration_endpoint: `${publicUrl}/register`,
    response_types_supported: ['code'],
    code_challenge_methods_supported: ['S256'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['client_secret_post', 'none'],
    scopes_supported: [],
  };

  app.use('/authorize', authorizationHandler({ provider }));
  app.use('/token', tokenHandler({ provider }));
  app.use('/register', clientRegistrationHandler({ clientsStore: provider.clientsStore }));
  app.get('/callback', (req, res) => provider.handleCallback(req, res));

  const asMetadata = metadataHandler(metadata);
  for (const p of ['/.well-known/oauth-authorization-server', '/.well-known/openid-configuration']) {
    app.use(p, asMetadata);
  }

  const prm = (_req, res) =>
    res.json({
      resource: RESOURCE_URL,
      authorization_servers: [publicUrl],
      bearer_methods_supported: ['header'],
      scopes_supported: [],
      resource_name: 'Codex bridge',
    });
  app.get(PRM_PATH, prm);
  app.get('/.well-known/oauth-protected-resource', prm);
}

// -- agent auth & endpoints -------------------------------------------------

const requireAgent = (req, res, next) => {
  if (!config.agentToken && config.allowNoAuth) return next();
  const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '');
  if (!constantTimeMatch(match?.[1]?.trim() ?? '', config.agentToken)) {
    return res.status(401).json({ error: 'unauthorized', code: 'bad_agent_token' });
  }
  next();
};

app.use('/agent', express.json({ limit: '4mb' }), requireAgent);

const fail = (res, err) => {
  if (err instanceof HubError) return res.status(err.status).json({ error: err.message, code: err.code });
  log(`agent request failed: ${err.stack || err.message}`);
  return res.status(500).json({ error: err.message });
};

app.post('/agent/hello', (req, res) => {
  try {
    const { name, sessionId, cwd, model, effort, sandbox, mode, pid, force } = req.body ?? {};
    res.json(hub.hello({ name, sessionId, cwd, model, effort, sandbox, mode, pid, force: Boolean(force) }));
  } catch (err) {
    fail(res, err);
  }
});

app.get('/agent/poll', async (req, res) => {
  const name = String(req.query.name ?? '');
  const busy = req.query.busy === '1';
  const sessionId = req.query.sessionId ? String(req.query.sessionId) : null;

  const controller = new AbortController();
  req.on('close', () => controller.abort());

  try {
    const { calls } = await hub.poll(name, { busy, sessionId, signal: controller.signal });
    if (res.headersSent || res.writableEnded) return;
    res.json({ calls });
  } catch (err) {
    if (res.headersSent || res.writableEnded) return;
    fail(res, err);
  }
});

app.post('/agent/progress', (req, res) => {
  try {
    const { name, ...rest } = req.body ?? {};
    res.json(hub.progress(String(name ?? ''), rest));
  } catch (err) {
    fail(res, err);
  }
});

app.post('/agent/reply', (req, res) => {
  try {
    const { name, callId, ...payload } = req.body ?? {};
    res.json(hub.reply(String(name ?? ''), String(callId ?? ''), payload));
  } catch (err) {
    fail(res, err);
  }
});

app.post('/agent/bye', (req, res) => {
  try {
    const { name, sessionId } = req.body ?? {};
    res.json(hub.bye(String(name ?? ''), { sessionId: sessionId ? String(sessionId) : null }));
  } catch (err) {
    fail(res, err);
  }
});

// -- MCP auth & endpoint ----------------------------------------------------

const unauthorized = (res) => {
  if (oauth) {
    res.set('WWW-Authenticate', `Bearer resource_metadata="${PRM_URL}"`);
  } else {
    res.set('WWW-Authenticate', 'Bearer');
  }
  return res.status(401).json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Unauthorized' } });
};

const requireMcpAuth = async (req, res, next) => {
  if (!provider && !mcpBearerToken && config.allowNoAuth) return next();
  const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '');
  if (!match) return unauthorized(res);
  const presented = match[1].trim();

  if (mcpBearerToken && constantTimeMatch(presented, mcpBearerToken)) {
    req.auth = { token: presented, clientId: 'static-bearer', scopes: [] };
    return next();
  }
  if (provider) {
    try {
      req.auth = await provider.verifyAccessToken(presented);
      return next();
    } catch {
      return unauthorized(res);
    }
  }
  return unauthorized(res);
};

const buildServer = () => {
  const server = new McpServer(
    { name: 'codex-as-mcp', version: '0.1.0' },
    {
      instructions:
        'Drives a remote OpenAI Codex CLI (codex app-server) running on the user\'s machine via codex-bridge. ' +
        'Prefer codex_ask for coding, debugging, and running tests; use codex_steer to redirect an active turn mid-flight; ' +
        'use codex_task to check progress or collect slow runs; use codex_status/codex_compact/codex_thread to monitor and manage context. ' +
        'Use codex_exec/codex_read/codex_write/codex_edit only when you need exact verbatim text or one deterministic command. ' +
        'If a call fails with "No codex-bridge agent is connected", ask the user to run /connect in codex-bridge.',
    },
  );
  registerTools(server, { hub, config, log });
  return server;
};

app.get('/healthz', (_req, res) => {
  const online = hub.list({ includeReconnecting: false });
  const all = hub.list({ includeReconnecting: true });
  const authModes = [];
  if (oauth) authModes.push('feishu-oauth');
  if (mcpBearerToken) authModes.push('bearer');
  res.json({
    ok: true,
    agents: online.length,
    reconnecting: all.length - online.length,
    names: online.map((a) => a.name),
    auth: authModes.length ? authModes.join('+') : 'none',
    hold: config.pollHoldMs / 1000,
    grace: config.reconnectGraceMs / 1000,
  });
});

app.use('/mcp', express.json({ limit: '4mb' }), requireMcpAuth);

const handleMcp = async (req, res) => {
  const server = buildServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => {
    transport.close().catch(() => {});
    server.close().catch(() => {});
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    log(`mcp request failed: ${err.stack || err.message}`);
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: 'Internal error' } });
    }
  }
};

app.post('/mcp', handleMcp);
app.get('/mcp', handleMcp);
app.delete('/mcp', handleMcp);

app.use((_req, res) => res.status(404).json({ error: 'not_found' }));

const httpServer = app.listen(config.port, config.host, () => {
  const mcpAuthDesc =
    [oauth ? `Feishu OAuth (${publicUrl})` : '', mcpBearerToken ? 'static Bearer' : ''].filter(Boolean).join(' + ') ||
    'DISABLED (MCP_ALLOW_NO_AUTH=1)';
  log(`listening on http://${config.host}:${config.port}/mcp`);
  log(`mcp auth: ${mcpAuthDesc}`);
  log(
    `agent auth: ${config.agentToken ? 'bearer token' : 'DISABLED'} | poll hold ${config.pollHoldMs / 1000}s | lease ${config.agentTtlMs / 1000}s | grace ${config.reconnectGraceMs / 1000}s`,
  );
});

const shutdown = (signal) => {
  log(`${signal} received, shutting down`);
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
