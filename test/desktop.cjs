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
  let ctx, liveHandle;
  t.after(async () => {
    await liveHandle?.dispose();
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
  assert.ok(['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3', '0.4.0-rc.2'].includes(version), `Untested DSH ${version}`);
  const native = version.startsWith('0.4.');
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
  const searchIndexPath = join(root, 'search-index.sqlite');
  if (native) await mount('session-search-sqlite', { indexPath: searchIndexPath, warmup: false });
  for (const service of ['workspace', 'schedule', 'client-connection']) await mount(service);
  assert.equal(resolve(ctx.sessionPersistence.root), sessions);
  const workspace = await ctx.workspaceRegistry.create(project, 'Disposable test project');
  const locations = new Map();
  const fixtureIds = ['cold', 'foreign', 'child', ...(native ? ['rewind-child'] : [])];
  for (const id of fixtureIds) {
    const header = { id, version: SESSION_FORMAT_VERSION, createdAt: Date.now(), cwd: project, isSeeded: false,
      ...(id === 'child' ? { origin: 'subagent', parentSession: 'cold' } : {}),
      ...(id === 'rewind-child' ? { origin: 'rewind', parentSession: 'cold' } : {}) };
    const handle = await ctx.sessionPersistence.create(header);
    await handle.flush();
    await handle.close();
    locations.set(id, ctx.sessionPersistence.locate(header).path);
    await workspace.attachSession(id);
  }
  // Extra files inside a conversation directory are part of its record too.
  await fs.writeFile(join(dirname(locations.get('cold')), 'record-backup.bin'), 'conversation record payload');

  let agent;
  if (native) {
    // A turn that stays running until cancelled proves deletion stops live work.
    const { LlmAdapter } = dsh('@deepseek-ai/dsh-llm');
    class HangingAdapter extends LlmAdapter {
      providerRetryPolicy() {
        return { mode: 'normal', retryableCodes: [], maxRetries: 0, initialDelayMs: 1000, maxDelayMs: 1000, jitterRatio: 0 };
      }
      async *stream(request) {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        yield { type: 'text-delta', index: 0, text: 'in-progress reply' };
        await new Promise(resolve => {
          if (request.signal?.aborted) return resolve();
          const timer = setTimeout(done, 30_000);
          function done() { clearTimeout(timer); resolve(); }
          request.signal?.addEventListener('abort', done, { once: true });
        });
        yield { type: 'finish', reason: { kind: request.signal?.aborted ? 'aborted' : 'stop' } };
      }
    }
    ctx.llm.registerAdapter(['offline-live'], new HangingAdapter());
    liveHandle = await ctx.agents.create({ sessionId: 'live', agentOptions: { provider: 'offline-live', model: 'offline' }, meta: { cwd: project } });
    agent = liveHandle.agent;
    agent.followup({ id: 'msg-live', role: 'user', content: [{ type: 'text', text: 'start running turn' }], source: { kind: 'user' } });
    for (let i = 0; i < 50 && agent.status !== 'running'; i++) await new Promise(r => setTimeout(r, 20));
    assert.equal(agent.status, 'running');
  } else {
    await ctx.plugin({ name: 'test-owner', inject: ['agentLoop'], async apply(owner) {
      agent = await owner.agentLoop.create('live', {}, { cwd: project });
    } });
  }
  await workspace.attachSession('live');
  await ctx.sessionPersistence.flush();
  locations.set('live', ctx.sessionPersistence.locate(agent.session.header).path);
  await fs.writeFile(join(dirname(locations.get('live')), 'record-extra.bin'), 'running conversation record payload');
  for (const path of locations.values()) await fs.access(path);

  const projUnit = ctx.storageDomain.get('session_projcache')?.unit;
  const cacheTableDir = projUnit ? join(projUnit.dir, 'sessions') : undefined;
  if (cacheTableDir) {
    await fs.mkdir(cacheTableDir, { recursive: true });
    await fs.writeFile(join(cacheTableDir, 'cold.json.bak.202612301200'), 'backup for cold');
    await fs.writeFile(join(cacheTableDir, 'foreign.json.bak.202612301200'), 'backup for foreign');
  }
  if (native) {
    await ctx.schedule.create({ title: 'On cold', prompt: 'p', timing: { kind: 'after', after_seconds: 3600 }, target: { kind: 'session', sessionId: 'cold' } });
    await ctx.schedule.create({ title: 'On foreign', prompt: 'p', timing: { kind: 'after', after_seconds: 3600 }, target: { kind: 'session', sessionId: 'foreign' } });
  }

  const stops = [];
  const archives = [];
  ctx.on('workspace/session-stop', payload => {
    if (Array.isArray(payload?.sessionIds)) stops.push(...payload.sessionIds);
    else if (payload?.sessionId) stops.push(payload.sessionId);
  });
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
  if (native) {
    const beforeSearch = await ctx.sessionQuery.searchEvents({ sessionId: 'live', query: 'start running turn' });
    assert.ok(beforeSearch.items.length > 0, JSON.stringify(beforeSearch).slice(0, 500));
    const beforeIndex = await ctx.sessionSearch.search({ query: 'start running turn' });
    assert.ok(beforeIndex.items.some(item => item.sessionId === 'live'), JSON.stringify(beforeIndex).slice(0, 500));
  }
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
    await assert.rejects(fs.access(dirname(locations.get(id))), { code: 'ENOENT' });
  }
  assert.equal(archives.length, 0);
  assert.equal(await fs.readFile(projectFile, 'utf8'), 'preserve me');
  if (native) {
    // DSH 0.4 native deletion set includes subagent children of the deleted root.
    await assert.rejects(fs.access(locations.get('child')), { code: 'ENOENT' });
    await assert.rejects(fs.access(dirname(locations.get('child'))), { code: 'ENOENT' });
    assert.equal(workspace.sessionIds.includes('child'), false);
    for (const id of ['foreign', 'rewind-child']) {
      await fs.access(locations.get(id));
      assert.ok(workspace.sessionIds.includes(id));
    }
    assert.ok(stops.includes('cold') && stops.includes('live'));
    if (cacheTableDir) {
      await assert.rejects(fs.access(join(cacheTableDir, 'cold.json.bak.202612301200')), { code: 'ENOENT' });
      await fs.access(join(cacheTableDir, 'foreign.json.bak.202612301200'));
    }
    const remainingTasks = await ctx.schedule.catalog();
    assert.equal(remainingTasks.length, 1);
    assert.equal(remainingTasks[0].target.sessionId, 'foreign');
    let afterSearchItems = [];
    try {
      afterSearchItems = (await ctx.sessionQuery.searchEvents({ sessionId: 'live', query: 'start running turn' })).items;
    } catch (error) {
      assert.equal(error.code, 'SESSION_QUERY_SESSION_NOT_FOUND', String(error));
    }
    assert.equal(afterSearchItems.length, 0, JSON.stringify(afterSearchItems).slice(0, 500));
    const afterIndex = await ctx.sessionSearch.search({ query: 'start running turn' });
    assert.equal(afterIndex.items.some(item => ['cold', 'live', 'child'].includes(item.sessionId)), false, JSON.stringify(afterIndex).slice(0, 500));
    const { DatabaseSync } = await import('node:sqlite');
    const indexDb = new DatabaseSync(searchIndexPath, { readOnly: true });
    try {
      for (const id of ['cold', 'live', 'child']) {
        assert.equal(indexDb.prepare('SELECT COUNT(*) AS c FROM sessions WHERE session_id = ?').get(id).c, 0);
      }
    } finally { indexDb.close(); }
    for (const id of ['foreign', 'rewind-child']) {
      await fs.access(dirname(locations.get(id)));
    }
  } else {
    assert.deepEqual(stops, ['live']);
    for (const id of ['foreign', 'child']) {
      await fs.access(locations.get(id));
      assert.ok(workspace.sessionIds.includes(id));
    }
  }
});
