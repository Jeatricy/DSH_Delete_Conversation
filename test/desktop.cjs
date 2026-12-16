// Run with DSH Desktop in Node mode. No web server, live profile or model is used.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { createRequire } = require('node:module');
const { tmpdir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');

test('DSH Desktop: authorize and delete only the selected cold or live session', async t => {
  assert.ok(process.versions.electron && process.env.DSH_INSTALL_DIR, 'Use the DSH Desktop runtime');
  const temp = resolve(tmpdir());
  const root = await fs.mkdtemp(join(temp, 'dsh-delete-desktop-'));
  let ctx;
  t.after(async () => {
    await ctx?.fiber.dispose();
    assert.equal(dirname(root), temp);
    assert.match(basename(root), /^dsh-delete-desktop-[A-Za-z0-9]+$/);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  process.env.DSH_HOME = root;
  const project = join(root, 'project');
  await fs.mkdir(project);
  const projectFile = join(project, 'keep.txt');
  await fs.writeFile(projectFile, 'preserve me');
  const anchor = join(process.env.DSH_INSTALL_DIR, 'package.json');
  const dsh = createRequire(anchor);
  const { name, version } = dsh('./package.json');
  assert.equal(name, '@deepseek-ai/dsh');
  assert.match(version, /^0\.3\.0-rc\.[123]$/);
  const { evaluatePluginCompatibility } = dsh('@deepseek-ai/dsh-app-boot');
  assert.equal(evaluatePluginCompatibility(require('../package.json'), {}, version), undefined);
  const { Context } = dsh('@deepseek-ai/cordis');
  const { SESSION_FORMAT_VERSION } = dsh('@deepseek-ai/dsh-session');
  ctx = new Context();
  // Hand-mounted services use a single Loader tree rooted at the installed CLI.
  const entries = [];
  const parent = { tree: { ctx: { baseUrl: pathToFileURL(anchor).href } } };
  ctx.provide('loader', { entries: () => entries });
  const mount = async (suffix, config) => {
    const name = `@deepseek-ai/dsh-${suffix}`;
    const mod = dsh(name);
    const fiber = ctx.plugin(mod.default ?? mod, config);
    await fiber;
    entries.push({ options: { name }, fiber, parent });
  };
  await mount('session-store');
  const sessions = join(root, 'sessions');
  await mount('session-persistence-jsonl', { root: sessions, compression: 'none' });
  await mount('session-data-persisted');
  for (const service of ['session-projection', 'llm', 'system-prompt', 'tools', 'tool-registry-native',
    'agent', 'agent-loop', 'storage']) await mount(service);
  await mount('storage-json', { root: join(root, 'storage') });
  await mount('storage-domain', { backend: 'json' });
  await mount('session-projection-cache', { writeEveryEvents: 200, writeIntervalMs: 5000 });
  await mount('session-query-sqlite', { path: join(root, 'search.sqlite'), openAt: 'startup' });
  for (const service of ['workspace', 'schedule', 'client-connection']) await mount(service);
  assert.equal(resolve(ctx.sessionPersistence.root), sessions);
  const workspace = await ctx.workspaceRegistry.create(project, 'Disposable test project');
  const locations = new Map();
  for (const id of ['cold', 'foreign', 'child']) {
    const header = { id, version: SESSION_FORMAT_VERSION, createdAt: Date.now(), cwd: project, isSeeded: false,
      ...(id === 'child' ? { origin: 'subagent', parentSession: 'cold' } : {}) };
    const handle = await ctx.sessionPersistence.create(header);
    await handle.flush();
    await handle.close();
    locations.set(id, ctx.sessionPersistence.locate(header).path);
    await workspace.attachSession(id);
  }
  // A live conversation belongs to a plugin fiber, not the root context.
  let agent;
  await ctx.plugin({ name: 'test-owner', inject: ['agentLoop'], async apply(owner) {
    agent = await owner.agentLoop.create('live', {}, { cwd: project });
  } });
  await workspace.attachSession('live');
  await ctx.sessionPersistence.flush();
  locations.set('live', ctx.sessionPersistence.locate(agent.session.header).path);
  for (const path of locations.values()) await fs.access(path);
  const stops = [];
  const archives = [];
  ctx.on('workspace/session-stop', ({ sessionId }) => { stops.push(sessionId); });
  ctx.on('workspace/session-archived', ({ sessionId }) => { archives.push(sessionId); });
  await ctx.plugin(require('../index.js'));
  const route = ctx.connection.createSharedFetchHandler('/api');
  const method = 'dsh-delete-conversation/delete';
  const request = (sessionId, confirm = true, kind = 'owner') => route.fetch(
    new Request(`http://localhost/api/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId: 'probe', method, payload: { sessionId, confirm } }) }),
    { principal: { kind } });
  const call = async (...args) => (await (await request(...args)).json()).result;
  assert.equal((await request('cold', true, 'guest')).status, 403);
  assert.equal((await call('cold', false)).error.code, 'delete/bad-request');
  assert.equal((await call('child')).error.code, 'child-session');
  for (const id of ['cold', 'live']) {
    await fs.access(locations.get(id));
    const result = await call(id);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.value.sessionId, id);
    assert.equal(result.value.deleted, true);
    assert.equal(ctx.agents.get(id), undefined);
    assert.equal(ctx.sessions.get(id), undefined);
    assert.equal(ctx.sessionPersistence.tracker.writers.has(id), false);
    assert.equal(workspace.sessionIds.includes(id), false);
    await assert.rejects(fs.access(locations.get(id)), { code: 'ENOENT' });
  }
  assert.deepEqual(stops, ['live']);
  assert.deepEqual(archives, []);
  assert.equal(await fs.readFile(projectFile, 'utf8'), 'preserve me');
  for (const id of ['foreign', 'child']) {
    await fs.access(locations.get(id));
    assert.ok(workspace.sessionIds.includes(id));
  }
});
