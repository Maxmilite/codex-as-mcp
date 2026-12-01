import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { expandHome, loadCodexProfileOverrides } from '../client/codex-profile.mjs';
import { AppServerClient } from '../client/app-server.mjs';
import { parseConnectArgs } from '../client/tui.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const FAKE_CODEX = path.join(ROOT, 'test', 'fake-codex-app-server.mjs');

test('loadCodexProfileOverrides reads [profiles.<name>] and nested tables + profile-v2 overlay', async (t) => {
  const codexHome = await mkdtemp(path.join(tmpdir(), 'codex-home-'));
  t.after(() => rm(codexHome, { recursive: true, force: true }));

  await writeFile(
    path.join(codexHome, 'config.toml'),
    `
model = "default-model"

[profiles.work]
model = "gpt-6.2-work" # inline comment
model_provider = "work_proxy"
model_reasoning_effort = "xhigh"
sandbox_mode = "danger-full-access"

[profiles.work.sandbox_workspace_write]
network_access = true

[profiles.other]
model = "should-not-leak"
`,
  );

  const fromMain = await loadCodexProfileOverrides('work', { codexHome });
  assert.equal(fromMain.found, true);
  assert.equal(fromMain.summary.model, 'gpt-6.2-work');
  assert.equal(fromMain.summary.modelProvider, 'work_proxy');
  assert.equal(fromMain.summary.effort, 'xhigh');
  assert.equal(fromMain.summary.sandbox, 'danger-full-access');
  assert.ok(fromMain.cliOverrides.includes('model="gpt-6.2-work"'));
  assert.ok(fromMain.cliOverrides.includes('model_provider="work_proxy"'));
  assert.ok(fromMain.cliOverrides.includes('sandbox_workspace_write.network_access=true'));
  assert.ok(!fromMain.cliOverrides.some((x) => x.includes('should-not-leak')));

  // Profile-v2 overlay overrides main config.toml
  await writeFile(path.join(codexHome, 'work.config.toml'), 'model = "gpt-6.2-v2-overlay"\n');
  const withOverlay = await loadCodexProfileOverrides('work', { codexHome });
  assert.equal(withOverlay.summary.model, 'gpt-6.2-v2-overlay');
  assert.equal(withOverlay.summary.modelProvider, 'work_proxy');
});

test('AppServerClient supports native -p profile, rejected -p fallback, and silently-ignored -p fallback', async (t) => {
  const codexHome = await mkdtemp(path.join(tmpdir(), 'codex-home-'));
  t.after(() => rm(codexHome, { recursive: true, force: true }));

  await writeFile(
    path.join(codexHome, 'config.toml'),
    `
[profiles.work]
model = "gpt-work-custom"
model_provider = "work_internal"
model_reasoning_effort = "xhigh"
sandbox_mode = "danger-full-access"
`,
  );

  // 1. Native -p succeeds directly
  const nativeClient = new AppServerClient({
    codexBin: process.execPath,
    codexArgs: [FAKE_CODEX],
    profile: 'work',
    codexHome,
  });
  t.after(() => nativeClient.close());
  await nativeClient.ensureStarted();
  assert.equal(nativeClient.profileResolution?.mode, 'native');
  assert.equal(nativeClient.effectiveConfig?.model, 'model-from-work');
  assert.equal(nativeClient.effectiveConfig?.model_provider, 'provider-from-work');

  // 2. app-server rejects -p -> automatic fallback to -c overrides from config.toml
  const rejectClient = new AppServerClient({
    codexBin: process.execPath,
    codexArgs: [FAKE_CODEX, '--reject-profile'],
    profile: 'work',
    codexHome,
  });
  t.after(() => rejectClient.close());
  await rejectClient.ensureStarted();
  assert.equal(rejectClient.profileResolution?.mode, 'cli-overrides');
  assert.equal(rejectClient.effectiveConfig?.model, 'gpt-work-custom');
  assert.equal(rejectClient.effectiveConfig?.model_provider, 'work_internal');
  assert.equal(rejectClient.effectiveConfig?.sandbox_mode, 'danger-full-access');

  // 3. app-server accepts -p but silently ignores it -> config/read detects and restarts with -c overrides
  const ignoreClient = new AppServerClient({
    codexBin: process.execPath,
    codexArgs: [FAKE_CODEX, '--ignore-profile'],
    profile: 'work',
    codexHome,
  });
  t.after(() => ignoreClient.close());
  await ignoreClient.ensureStarted();
  assert.equal(ignoreClient.profileResolution?.mode, 'cli-overrides');
  assert.equal(ignoreClient.effectiveConfig?.model, 'gpt-work-custom');
  assert.equal(ignoreClient.effectiveConfig?.model_provider, 'work_internal');
});

test('loadCodexProfileOverrides serializes tables with dotted/slashed keys as inline tables', async (t) => {
  const codexHome = await mkdtemp(path.join(tmpdir(), 'codex-home-'));
  t.after(() => rm(codexHome, { recursive: true, force: true }));

  await writeFile(
    path.join(codexHome, 'work.config.toml'),
    `
model = "gpt-6.2"
developer_instructions = """
Be concise.
No defensive fluff.
"""

[tui]
notifications = true

[tui.model_availability_nux]
"gpt-6.2" = 1
"gpt-5.4-codex" = 2

[projects."/home/user/neural-splatting"]
trust_level = "trusted"
`,
  );

  const loaded = await loadCodexProfileOverrides('work', { codexHome });
  assert.equal(loaded.found, true);
  assert.ok(loaded.cliOverrides.includes('model="gpt-6.2"'));
  assert.ok(loaded.cliOverrides.includes('tui.notifications=true'));
  assert.ok(
    loaded.cliOverrides.includes('tui.model_availability_nux={ "gpt-6.2" = 1, "gpt-5.4-codex" = 2 }'),
    `unexpected overrides: ${JSON.stringify(loaded.cliOverrides)}`,
  );
  assert.ok(
    loaded.cliOverrides.includes('projects={ "/home/user/neural-splatting" = { trust_level = "trusted" } }'),
    `unexpected overrides: ${JSON.stringify(loaded.cliOverrides)}`,
  );
  assert.ok(
    loaded.cliOverrides.includes('developer_instructions="Be concise.\\nNo defensive fluff.\\n"'),
    `unexpected overrides: ${JSON.stringify(loaded.cliOverrides)}`,
  );
  // Ensure NO override LHS ever contains quotes or slashes
  for (const kv of loaded.cliOverrides) {
    const lhs = kv.slice(0, kv.indexOf('='));
    assert.match(lhs, /^[A-Za-z0-9_.-]+$/, `LHS must contain bare segments only, got: ${lhs}`);
  }
});

test('expandHome and parseConnectArgs handle ~/ paths and -cwd alias', () => {
  assert.equal(expandHome('~/neural-splatting'), path.join(homedir(), 'neural-splatting'));
  assert.equal(expandHome('~'), homedir());
  assert.deepEqual(parseConnectArgs('dev --auto -cwd ~/neural-splatting'), {
    name: 'dev',
    mode: 'auto',
    cwd: '~/neural-splatting',
  });
  assert.throws(() => parseConnectArgs('dev --bogus-flag'), /Unknown \/connect flag/);
});
