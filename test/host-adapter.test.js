import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve, join, dirname, basename } from 'node:path';
import * as nodeFs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { createHostAdapter, findLifecycleDisposer, checkedSessionDirectory, removeProjectionCacheCopies, SUPPORTED_DSH_VERSIONS } from '../src/host-adapter.js';

const EFFECT = Symbol.for('cordis.effect');
function fixture({ live = true, badDisposer = false, lockBusy = false } = {}) {
  const id = 'session-test';
  const root = resolve('virtual-dsh-data', 'sessions');
  const dir = join(root, '--project--', id);
  const cacheRoot = resolve('virtual-dsh-data', 'storages');
  const header = { id, cwd: resolve('virtual-workspace'), version: 4, createdAt: 1, isSeeded: false };
  const events = [];
  let onDisk = true;
  let lease = false;
  const session = { id, header };
  let currentSession = live ? session : undefined;
  let currentAgent;
  const agentFiber = {};
  const scope = { ctx: { fiber: agentFiber }, dispose() { assert.fail('Inner scope disposer must never be used directly'); } };
  const writers = new Map();
  const disposer = async () => {
    events.push('lifecycle');
    events.push('cancel', 'idle', 'scope-cleanup', 'writer-close');
    writers.delete(id);
    currentAgent = undefined;
    currentSession = undefined;
    events.push('detach');
  };
  disposer[EFFECT] = { label: `agentLoop.${badDisposer ? 'wrong' : 'scope'}(${id})`, children: [{ label: 'ctx.plugin()' }] };
  const ownerDisposer = async () => { events.push('owner-release'); };
  ownerDisposer[EFFECT] = { label: `agentLoop.lifecycle(${id})`, children: [] };
  const agent = { id, session, scope, ctx: scope.ctx,
    loopCtx: { fiber: { _disposables: [disposer] }, registry: { values: () => [{ fibers: [{ _disposables: [ownerDisposer] }] }] } }, send() {} };
  currentAgent = live ? agent : undefined;
  if (live) writers.set(id, { live: true });
  const fs = {
    async lstat(path) {
      if (path === cacheRoot || (path === dir && !onDisk)) throw Object.assign(new Error('absent'), { code: 'ENOENT' });
      return { isDirectory: () => true, isSymbolicLink: () => false };
    },
    async realpath(path) { return path; },
    async readdir() { return []; },
    async rm(path) { assert.equal(path, dir); assert.equal(lease, true); events.push('rm'); onDisk = false; }
  };
  const persistence = {
    root, tracker: { writers }, coldLogMemo: new Map([[id, 'old log']]),
    async stat(requested) { return requested === id && onDisk ? { header } : undefined; },
    async list() { return [...(onDisk ? [{ header }] : []), { header: { ...header, id: 'session-fork', parentSession: id } }]; },
    locate() { return { kind: 'jsonl', path: join(dir, 'session.v4.jsonl.zst') }; },
    async open(requested, access) {
      assert.equal(requested, id); assert.equal(access, 'write');
      if (lockBusy) throw Object.assign(new Error('owned by another process'), { name: 'SessionAlreadyOwnedError' });
      assert.equal(writers.has(id), false);
      events.push('lock'); lease = true;
      return { header: { ...header }, async close() { if (lease) events.push('lock-close'); lease = false; } };
    },
    async create() {},
    memoizeStoredLog(key, value) { this.coldLogMemo.set(key, value); }
  };
  const cacheRecords = new Map([[id, 'checkpoint']]);
  const cacheTable = { async delete(key) { events.push('cache-delete'); cacheRecords.delete(key); } };
  const workspace = {
    headers: new Map([[id, header]]), sessionPaths: new Map([[id, header.cwd]]),
    missingSessionPaths: new Set(), invalidSessionPaths: new Map(),
    async archiveSession() { events.push('archive'); },
    async unarchiveSession() { events.push('unarchive'); },
    async unpinSession() { events.push('unpin'); },
    list() { return [{ async detachSession(key) { assert.equal(key, id); events.push('workspace-detach'); } }]; }
  };
  const scheduleTasks = [{ id: 'active', sessionId: id, status: 'active' }, { id: 'inactive', sessionId: id, status: 'inactive' }, { id: 'foreign', sessionId: 'session-foreign' }];
  const schedule = {
    async serialize(job) { return job(); },
    async catalog() { return scheduleTasks.slice(); },
    async delete({ id: taskId }) { events.push(`schedule-${taskId}`); scheduleTasks.splice(scheduleTasks.findIndex(task => task.id === taskId), 1); },
    async create() {}, async update() {}
  };
  const observations = { cache: new Map([[id, 'observation']]), store(key, value) { this.cache.set(key, value); } };
  const query = {
    config: { path: ':memory:' }, _ready: Promise.resolve(), _observations: observations,
    async observeSession() { return { [Symbol.dispose]() {} }; },
    async _serialized(_signal, job) { return job(); },
    async _ensureReady() {},
    async _reconcile() { assert.equal(onDisk, false); events.push('query-reconcile'); }
  };
  const ctx = {
    agents: { get: key => key === id ? currentAgent : undefined, list: () => currentAgent ? [currentAgent] : [], enter() {} },
    sessions: { get: key => key === id ? currentSession : undefined, enter() {} },
    sessionPersistence: persistence, workspaceRegistry: workspace,
    sessionProjectionCache: { async put(key, _identity, value) { cacheRecords.set(key, value); } },
    sessionQuery: query, storageDomain: { get: () => ({ table: () => cacheTable, enqueue: job => job(),
      unit: { dir: join(cacheRoot, 'session_projcache'), descriptor: { name: 'session_projcache', layout: 'per-record', tables: ['sessions'], version: 7, compatibleVersions: [3, 4, 5, 6] } } }) },
    schedule, subagents: { async drainDescendants(parents) { assert.deepEqual(parents, [agent]); events.push('children-drain'); } },
    sessionController: { agents: { async resolve() { return { agent }; } } },
    get(key) { return this[key]; },
    on() { return () => {}; },
    async parallel(name, input) { assert.equal(name, 'workspace/session-stop'); assert.deepEqual(input, { sessionId: id }); events.push('stop'); },
    emit(name, key) { assert.equal(name, 'api-session/removed'); assert.equal(key, id); events.push('removed'); }
  };
  return { id, root, dir, header, ctx, agent, disposer, fs, events, cacheRecords, scheduleTasks,
    options: { fs, verifyVersion: async () => {} }, onDisk: () => onDisk };
}

test('live deletion uses exact outer lifecycle and holds deletion lease through cleanup', async () => {
  const f = fixture();
  const adapter = await createHostAdapter(f.ctx, f.options);
  const result = await adapter.deleteSession(f.id);
  assert.deepEqual(f.events, ['archive', 'children-drain', 'lifecycle', 'cancel', 'idle', 'scope-cleanup', 'writer-close', 'detach', 'owner-release',
    'lock', 'rm', 'schedule-active', 'schedule-inactive', 'workspace-detach', 'unpin', 'unarchive', 'cache-delete', 'query-reconcile', 'lock-close', 'removed']);
  assert.equal(result.preservedDescendants, 1);
  assert.equal(result.sharedAttachmentsRetained, true);
  assert.equal(f.ctx.workspaceRegistry.headers.has(f.id), false);
  assert.equal(f.cacheRecords.has(f.id), false);
  assert.equal(f.ctx.sessionQuery._observations.cache.has(f.id), false);
  assert.deepEqual(f.scheduleTasks.map(task => task.id), ['foreign']);
  assert.equal(await f.ctx.sessionPersistence.stat(f.id), undefined);
  assert.throws(() => f.ctx.sessionPersistence.open(f.id, 'write'), { code: 'session-deleting' });
  assert.throws(() => f.ctx.sessions.enter({ id: f.id }), { code: 'session-deleting' });
  await f.ctx.sessionProjectionCache.put(f.id, {}, 'late checkpoint');
  assert.equal(f.cacheRecords.has(f.id), false);
  await adapter.dispose();
});

test('wrong or duplicate lifecycle disposer fails closed before side effects', async () => {
  const f = fixture({ badDisposer: true });
  const adapter = await createHostAdapter(f.ctx, f.options);
  await assert.rejects(adapter.deleteSession(f.id), { code: 'unsupported-host' });
  assert.deepEqual(f.events, []);
  assert.equal(f.onDisk(), true);
  f.disposer[EFFECT].label = `agentLoop.scope(${f.id})`;
  f.agent.loopCtx.fiber._disposables.push(f.disposer);
  assert.throws(() => findLifecycleDisposer(f.agent, f.ctx.agents, f.ctx.sessions), { code: 'unsupported-host' });
  await adapter.dispose();
});

test('cold deletion acquires cross-process ownership and never fabricates lifecycle', async () => {
  const f = fixture({ live: false });
  const adapter = await createHostAdapter(f.ctx, f.options);
  await adapter.deleteSession(f.id);
  assert.equal(f.events.includes('archive'), false);
  assert.equal(f.events.includes('lifecycle'), false);
  assert.equal(f.events[0], 'lock');
  await adapter.dispose();
});

test('foreign writer lock refusal never removes artifacts or metadata', async () => {
  const f = fixture({ live: false, lockBusy: true });
  const adapter = await createHostAdapter(f.ctx, f.options);
  await assert.rejects(adapter.deleteSession(f.id), { name: 'SessionAlreadyOwnedError' });
  assert.deepEqual(f.events, []);
  assert.equal(f.onDisk(), true);
  assert.equal(adapter.isDeleted(f.id), false);
  await adapter.dispose();
});

test('path traversal and symlink directories are refused', async () => {
  const f = fixture({ live: false });
  f.ctx.sessionPersistence.locate = () => ({ kind: 'jsonl', path: join(f.root, '..', f.id, 'session.jsonl') });
  await assert.rejects(checkedSessionDirectory(f.ctx.sessionPersistence, f.header, f.fs), { code: 'unsupported-host' });
  f.ctx.sessionPersistence.locate = () => ({ kind: 'jsonl', path: join(f.dir, 'session.jsonl') });
  f.fs.lstat = async () => ({ isDirectory: () => true, isSymbolicLink: () => true });
  await assert.rejects(checkedSessionDirectory(f.ctx.sessionPersistence, f.header, f.fs), { code: 'unsupported-host' });
});

test('duplicate delete calls serialize, and a completed delete is idempotent', async () => {
  const f = fixture({ live: false });
  const adapter = await createHostAdapter(f.ctx, f.options);
  const first = adapter.deleteSession(f.id);
  assert.equal(adapter.deleteSession(f.id), first);
  const result = await first;
  assert.equal(await adapter.deleteSession(f.id), result);
  assert.equal(f.events.filter(item => item === 'rm').length, 1);
  await adapter.dispose();
});

test('cleanup failure keeps admission blocked and supports retry after log removal', async () => {
  const f = fixture({ live: false });
  let failOnce = true;
  const originalDelete = f.ctx.schedule.delete;
  f.ctx.schedule.delete = async function(request) {
    if (failOnce) { failOnce = false; throw new Error('simulated schedule storage failure'); }
    return originalDelete.call(this, request);
  };
  const adapter = await createHostAdapter(f.ctx, f.options);
  await assert.rejects(adapter.deleteSession(f.id), { code: 'cleanup-incomplete' });
  assert.equal(f.onDisk(), false);
  assert.equal(adapter.isDeleted(f.id), true);
  assert.equal((await adapter.deleteSession(f.id)).deleted, true);
  assert.equal(f.events.filter(item => item === 'rm').length, 1);
  await adapter.dispose();
});

test('unknown package version/context is refused before patching services', async () => {
  const f = fixture();
  const originalOpen = f.ctx.sessionPersistence.open;
  await assert.rejects(createHostAdapter(f.ctx), { code: 'unsupported-host' });
  assert.equal(f.ctx.sessionPersistence.open, originalOpen);
});

test('plugin disposal restores wrapped methods', async () => {
  const f = fixture();
  const original = f.ctx.sessionPersistence.open;
  const adapter = await createHostAdapter(f.ctx, f.options);
  assert.notEqual(f.ctx.sessionPersistence.open, original);
  await adapter.dispose();
  assert.equal(f.ctx.sessionPersistence.open, original);
  await assert.rejects(adapter.deleteSession(f.id), { code: 'adapter-stopping' });
});

async function cacheFixture(t) {
  const temporaryRoot = resolve(tmpdir());
  const root = await nodeFs.mkdtemp(join(temporaryRoot, 'dsh-delete-cache-test-'));
  const dir = join(root, 'session_projcache');
  const table = join(dir, 'sessions');
  const legacy = join(root, 'session_projcache.json');
  await nodeFs.mkdir(table, { recursive: true });
  t.after(async () => {
    assert.equal(dirname(root), temporaryRoot);
    assert.match(basename(root), /^dsh-delete-cache-test-[A-Za-z0-9]+$/);
    await nodeFs.rm(root, { recursive: true, force: true });
  });
  let chain = Promise.resolve();
  const domain = { unit: { dir, descriptor: { name: 'session_projcache', layout: 'per-record',
    tables: ['sessions'], version: 7, compatibleVersions: [3, 4, 5, 6] } },
    enqueue(job) { const task = chain.then(job); chain = task.catch(() => {}); return task; } };
  return { root, dir, table, legacy, domain };
}

test('only exact timestamped backups for the selected id are removed', async t => {
  const f = await cacheFixture(t);
  const removed = ['session-a.json.bak.202610271200', 'session-a.json.bak.202610271201'];
  const retained = ['session-a-other.json.bak.202610271200', 'session-b.json.bak.202610271200',
    'session-a.json.bak.unknown', 'session-a.json.bak.202610271200.extra', 'session-a.json'];
  for (const name of [...removed, ...retained]) await nodeFs.writeFile(join(f.table, name), name);
  const result = await removeProjectionCacheCopies(f.domain, 'session-a');
  assert.equal(result.backupFilesRemoved, 2);
  assert.deepEqual((await nodeFs.readdir(f.table)).sort(), retained.sort());
  assert.deepEqual(result.warnings, []);
});

test('legacy cache cleanup preserves all unrelated records and metadata', async t => {
  const f = await cacheFixture(t);
  const expected = { unit: { name: 'session_projcache', version: 3, extra: 'kept' },
    global: { historical: true }, tables: { sessions: { 'session-b': { rows: 'B' } },
      other: { preserved: [1, 2, 3] } }, extra: { keep: true } };
  const original = structuredClone(expected);
  original.tables.sessions['session-a'] = { rows: 'private A' };
  await nodeFs.writeFile(f.legacy, JSON.stringify(original));
  const result = await removeProjectionCacheCopies(f.domain, 'session-a');
  assert.equal(result.legacyRecordRemoved, true);
  assert.deepEqual(JSON.parse(await nodeFs.readFile(f.legacy, 'utf8')), expected);
  assert.deepEqual((await nodeFs.readdir(f.root)).sort(), ['session_projcache', 'session_projcache.json']);
});

test('shared domain queue preserves concurrent deletion of different legacy records', async t => {
  const f = await cacheFixture(t);
  await nodeFs.writeFile(f.legacy, JSON.stringify({ unit: { name: 'session_projcache', version: 6 },
    global: null, tables: { sessions: { 'session-a': 1, 'session-b': 2, 'session-c': 3 } } }));
  await Promise.all(['session-a', 'session-b'].map(id => f.domain.enqueue(() => removeProjectionCacheCopies(f.domain, id))));
  assert.deepEqual(JSON.parse(await nodeFs.readFile(f.legacy, 'utf8')).tables.sessions, { 'session-c': 3 });
});

test('unknown or malformed shared legacy cache is retained with explicit warning', async t => {
  const f = await cacheFixture(t);
  for (const content of ['{broken', JSON.stringify({ unit: { name: 'other', version: 7 }, tables: {} }),
    JSON.stringify({ unit: { name: 'session_projcache', version: 99 }, tables: { sessions: { 'session-a': 1 } } })]) {
    await nodeFs.writeFile(f.legacy, content);
    const result = await removeProjectionCacheCopies(f.domain, 'session-a');
    assert.equal(await nodeFs.readFile(f.legacy, 'utf8'), content);
    assert.equal(result.legacyRecordRemoved, false);
    assert.equal(result.warnings[0].code, 'legacy-cache-skipped');
  }
});

test('cache artifact links and directory redirection are refused before removal', async t => {
  const f = await cacheFixture(t);
  const backup = join(f.table, 'session-a.json.bak.202610271200');
  await nodeFs.writeFile(backup, 'retained');
  const fake = { ...nodeFs, async lstat(path) {
    const stats = await nodeFs.lstat(path);
    if (path === backup) return { isFile: () => true, isSymbolicLink: () => true };
    return stats;
  } };
  await assert.rejects(removeProjectionCacheCopies(f.domain, 'session-a', fake), { code: 'unsupported-host' });
  assert.equal(await nodeFs.readFile(backup, 'utf8'), 'retained');
  f.domain.unit.dir = join(f.root, 'other-cache');
  await assert.rejects(removeProjectionCacheCopies(f.domain, 'session-a'), { code: 'unsupported-host' });
});

test('legacy write failure preserves original data and removes temporary file', async t => {
  const f = await cacheFixture(t);
  const original = JSON.stringify({ unit: { name: 'session_projcache', version: 7 }, global: null,
    tables: { sessions: { 'session-a': 'A', 'session-b': 'B' } } });
  await nodeFs.writeFile(f.legacy, original);
  const fake = { ...nodeFs, async rename() { throw new Error('simulated rename failure'); } };
  await assert.rejects(removeProjectionCacheCopies(f.domain, 'session-a', fake), /simulated rename failure/);
  assert.equal(await nodeFs.readFile(f.legacy, 'utf8'), original);
  assert.deepEqual((await nodeFs.readdir(f.root)).sort(), ['session_projcache', 'session_projcache.json']);
});

test('non-Windows hosts are rejected before modifying service methods', async () => {
  const f = fixture();
  const original = f.ctx.sessionPersistence.open;
  await assert.rejects(createHostAdapter(f.ctx, { ...f.options, platform: 'linux' }), { code: 'unsupported-host' });
  assert.equal(f.ctx.sessionPersistence.open, original);
});

// Exercise the production version verifier: real temporary manifests and Node
// package resolution, with no verifyVersion override or installed DSH access.
const hostPackages = ['dsh-agent-loop', 'dsh-session-persistence-jsonl', 'dsh-workspace',
  'dsh-session-projection-cache', 'dsh-session-query-sqlite', 'dsh-storage-domain', 'dsh-storage-json'];

async function versionFixture(t, version = '0.2.1-rc.5') {
  const f = fixture();
  const temporaryRoot = resolve(tmpdir());
  const root = await nodeFs.mkdtemp(join(temporaryRoot, 'dsh-delete-version-test-'));
  t.after(async () => {
    assert.equal(dirname(root), temporaryRoot);
    assert.match(basename(root), /^dsh-delete-version-test-[A-Za-z0-9]+$/);
    await nodeFs.rm(root, { recursive: true, force: true });
  });
  async function packages(branch, packageVersion) {
    const base = pathToFileURL(join(root, branch, 'cordis.yml')).href;
    const manifests = new Map();
    const modules = new Map();
    const entries = [];
    for (const name of hostPackages) {
      const specifier = `@deepseek-ai/${name}`;
      const dir = join(root, branch, 'node_modules', '@deepseek-ai', name);
      const manifestPath = join(dir, 'package.json');
      const modulePath = join(dir, 'lib', 'index.js');
      await nodeFs.mkdir(dirname(modulePath), { recursive: true });
      await nodeFs.writeFile(manifestPath, JSON.stringify({ name: specifier, version: packageVersion,
        type: 'module', exports: { '.': './lib/index.js', './package.json': './package.json' } }));
      await nodeFs.writeFile(modulePath, 'throw new Error("Fixture Host modules must never execute");\n');
      manifests.set(name, manifestPath);
      modules.set(specifier, pathToFileURL(modulePath).href);
      entries.push({ options: { name: specifier }, fiber: {}, parent: { tree: { ctx: { baseUrl: base } } } });
    }
    return { base, manifests, modules, entries };
  }
  const active = await packages('active', version);
  f.ctx.loader = { entries: () => active.entries };
  return { ...f, ...active, packages, options: { fs: f.fs, platform: 'win32' } };
}

async function assertVersionRefusal(f, message) {
  const originalOpen = f.ctx.sessionPersistence.open;
  const originalPut = f.ctx.sessionProjectionCache.put;
  const originalObserve = f.ctx.sessionQuery.observeSession;
  await assert.rejects(createHostAdapter(f.ctx, f.options), error => {
    assert.equal(error.code, 'unsupported-host');
    if (message) assert.match(error.message, message);
    return true;
  });
  assert.equal(f.ctx.sessionPersistence.open, originalOpen);
  assert.equal(f.ctx.sessionProjectionCache.put, originalPut);
  assert.equal(f.ctx.sessionQuery.observeSession, originalObserve);
  assert.deepEqual(f.events, []);
  assert.equal(f.onDisk(), true);
  assert.equal(f.cacheRecords.has(f.id), true);
}

for (const version of ['0.2.1-rc.3', '0.2.1-rc.5']) {
  test(`real manifests admit ${version} and retain lifecycle/lease deletion ordering`, async t => {
    const f = await versionFixture(t, version);
    const originalOpen = f.ctx.sessionPersistence.open;
    const adapter = await createHostAdapter(f.ctx, f.options);
    try {
      const result = await adapter.deleteSession(f.id);
      assert.equal(result.deleted, true);
      assert.equal(result.preservedDescendants, 1);
      assert.equal(result.sharedAttachmentsRetained, true);
      assert.deepEqual(f.events, ['archive', 'children-drain', 'lifecycle', 'cancel', 'idle', 'scope-cleanup', 'writer-close', 'detach', 'owner-release',
        'lock', 'rm', 'schedule-active', 'schedule-inactive', 'workspace-detach', 'unpin', 'unarchive', 'cache-delete', 'query-reconcile', 'lock-close', 'removed']);
      assert.deepEqual(f.scheduleTasks.map(task => task.id), ['foreign']);
    } finally { await adapter.dispose(); }
    assert.equal(f.ctx.sessionPersistence.open, originalOpen);
  });
}

test('manifest and runtime adapter admit the same exact DSH versions', async () => {
  const manifest = JSON.parse(await nodeFs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(manifest.engines.dsh.split(' || '), SUPPORTED_DSH_VERSIONS);
});

const stopWithoutArchiveVersions = ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.3'];
for (const version of ['0.2.2-rc.1', '0.2.2-rc.3', '0.2.2-rc.5', ...stopWithoutArchiveVersions]) {
test(`DSH ${version} removes only schedules targeting the deleted session within the schedule queue`, async t => {
  const f = await versionFixture(t, version);
  const tasks = new Map([
    ['active', { id: 'active', target: { kind: 'session', sessionId: f.id }, status: 'active' }],
    ['ended', { id: 'ended', target: { kind: 'new_once', sessionId: f.id }, status: 'ended' }],
    ['foreign', { id: 'foreign', target: { kind: 'session', sessionId: 'session-foreign' }, involvedSessionIds: [f.id] }],
    ['recurring', { id: 'recurring', target: { kind: 'new' }, involvedSessionIds: [f.id] }],
  ]);
  let queued = false;
  const validateTarget = async () => {};
  f.ctx.schedule = {
    async serialize(job) {
      assert.equal(queued, false);
      queued = true;
      try { return await job(); } finally { queued = false; }
    },
    async catalog() { assert.equal(queued, true); return [...tasks.values()]; },
    async removeRows(ids, _message, rearm) {
      assert.equal(queued, true);
      assert.equal(rearm, true);
      for (const id of ids) tasks.delete(id);
    },
    validateTarget,
  };
  const adapter = await createHostAdapter(f.ctx, f.options);
  try {
    const result = await adapter.deleteSession(f.id);
    assert.equal(result.deleted, true);
    assert.equal(f.events[0], stopWithoutArchiveVersions.includes(version) ? 'stop' : 'archive');
    assert.deepEqual([...tasks.keys()], ['foreign', 'recurring']);
    assert.throws(() => f.ctx.schedule.validateTarget({ kind: 'session', sessionId: f.id }), { code: 'session-deleting' });
    await f.ctx.schedule.validateTarget(tasks.get('foreign').target);
  } finally { await adapter.dispose(); }
  assert.equal(f.ctx.schedule.validateTarget, validateTarget);
});
}

for (const version of stopWithoutArchiveVersions) {
  test(`DSH ${version} stops activity without archiving, blocks new work and refuses a failed stop`, async t => {
    const f = await versionFixture(t, version);
    delete f.ctx.schedule;
    const originalSend = f.agent.send;
    const stop = f.ctx.parallel;
    f.ctx.parallel = async (...args) => {
      await stop(...args);
      assert.throws(() => f.agent.send(), { code: 'session-deleting' });
      assert.throws(() => f.ctx.sessionController.agents.resolve(f.id), { code: 'session-deleting' });
      throw new Error('stop failed');
    };
    const adapter = await createHostAdapter(f.ctx, f.options);
    try {
      await assert.rejects(adapter.deleteSession(f.id), /stop failed/);
      assert.equal(adapter.isDeleted(f.id), false);
      assert.equal(f.agent.send, originalSend);
      assert.equal(f.onDisk(), true);
      assert.deepEqual(f.events, ['stop']);
      f.ctx.parallel = stop;
      await adapter.deleteSession(f.id);
      assert.deepEqual(f.events.slice(1, 4), ['stop', 'children-drain', 'lifecycle']);
      assert.equal(f.events.includes('archive'), false);
    } finally { await adapter.dispose(); }
  });

  test(`DSH ${version} refuses missing stop support before patching services`, async t => {
    const f = await versionFixture(t, version);
    delete f.ctx.parallel;
    await assertVersionRefusal(f, /parallel/);
  });
}

test('an attached session without a live owner or a child session cannot be deleted', async () => {
  for (const reason of ['unsupported-host', 'child-session']) {
    const f = fixture();
    if (reason === 'unsupported-host') f.ctx.agents.get = () => undefined;
    else f.header.origin = 'subagent';
    const adapter = await createHostAdapter(f.ctx, f.options);
    try {
      await assert.rejects(adapter.deleteSession(f.id), { code: reason });
      assert.deepEqual(f.events, []);
      assert.equal(f.onDisk(), true);
    } finally { await adapter.dispose(); }
  }
});

test('a changed session under the deletion lease is not removed', async () => {
  const f = fixture({ live: false });
  const open = f.ctx.sessionPersistence.open;
  f.ctx.sessionPersistence.open = async (...args) => {
    const handle = await open(...args);
    handle.header.createdAt++;
    return handle;
  };
  const adapter = await createHostAdapter(f.ctx, f.options);
  try {
    await assert.rejects(adapter.deleteSession(f.id), { code: 'session-changed' });
    assert.deepEqual(f.events, ['lock', 'lock-close']);
    assert.equal(f.onDisk(), true);
    assert.equal(adapter.isDeleted(f.id), false);
  } finally { await adapter.dispose(); }
});

test('DSH 0.2.2-rc.3 uses the host schedule queue instead of retired per-session methods', async t => {
  const f = await versionFixture(t, '0.2.2-rc.3');
  const tasks = new Map([['target', { id: 'target', target: { kind: 'session', sessionId: f.id } }]]);
  const calls = [];
  f.ctx.schedule = {
    async serialize(job) { calls.push('serialize'); return job(); },
    async catalog() { calls.push('catalog'); return [...tasks.values()]; },
    async removeRows(ids, _message, rearm) { calls.push('removeRows'); assert.equal(rearm, true); for (const id of ids) tasks.delete(id); },
    validateTarget() { calls.push('validateTarget'); },
    // Pre-0.2.2 surface: present only to prove the newer route wins.
    delete() { assert.fail('retired schedule delete must not be called'); },
    create() { assert.fail('retired schedule create must not be called'); },
    update() { assert.fail('retired schedule update must not be called'); },
  };
  const adapter = await createHostAdapter(f.ctx, f.options);
  try {
    assert.equal((await adapter.deleteSession(f.id)).deleted, true);
    assert.equal(tasks.size, 0);
    assert.deepEqual(calls, ['serialize', 'catalog', 'removeRows']);
  } finally { await adapter.dispose(); }
});

test('DSH 0.2.2-rc.3 deletes without a schedule service and leaves other conversations intact', async t => {
  const f = await versionFixture(t, '0.2.2-rc.3');
  delete f.ctx.schedule;
  const adapter = await createHostAdapter(f.ctx, f.options);
  try {
    const result = await adapter.deleteSession(f.id);
    assert.equal(result.deleted, true);
    assert.equal(result.preservedDescendants, 1);
    assert.equal(f.onDisk(), false);
    assert.equal(f.cacheRecords.has(f.id), false);
  } finally { await adapter.dispose(); }
});

test('real manifests reject unverified candidates, stable, future and missing versions', async t => {
  for (const version of ['0.2.1-rc.4', '0.2.1', '0.2.2-rc.2', '0.2.2-rc.4', '0.2.2', '0.2.2-rc.6', '0.3.0-alpha.1', '0.3.0-rc.4', '0.3.0', '0.4.0-alpha.1', '0.4.0-rc.1', '0.4.0-rc.3', '0.4.0', undefined]) {
    await t.test(String(version), async t => {
      const f = await versionFixture(t);
      await nodeFs.writeFile(f.manifests.get('dsh-storage-json'), JSON.stringify({ name: '@deepseek-ai/dsh-storage-json', version }));
      await assertVersionRefusal(f, /supports DSH/);
    });
  }
});

test('missing or unusable active Loader contexts fail before service mutation', async t => {
  const cases = {
    'missing loader': f => { delete f.ctx.loader; },
    'non-iterable entries': f => { f.ctx.loader.entries = () => undefined; },
    'missing package entry': f => { f.entries.pop(); },
    'inactive package entry': f => { delete f.entries.at(-1).fiber; },
    'disabled package entry': f => { f.entries.at(-1).disabled = true; },
    'missing parent context': f => { delete f.entries.at(-1).parent; },
    'missing base URL': f => { delete f.entries.at(-1).parent.tree.ctx.baseUrl; },
    'invalid base URL': f => { f.entries.at(-1).parent.tree.ctx.baseUrl = 'relative.yml'; },
  };
  for (const [label, change] of Object.entries(cases)) await t.test(label, async t => {
    const f = await versionFixture(t);
    change(f);
    await assertVersionRefusal(f);
  });
});

test('unreadable, malformed and foreign manifests are refused', async t => {
  for (const content of ['', '{broken', 'null', JSON.stringify({ name: 'foreign-package', version: '0.2.1-rc.5' })]) {
    await t.test(content || 'missing manifest export target', async t => {
      const f = await versionFixture(t);
      // For the missing case, keep the package present but make its manifest
      // export point at a nonexistent file; no destructive setup is needed.
      await nodeFs.writeFile(f.manifests.get('dsh-storage-json'), content || JSON.stringify({
        name: '@deepseek-ai/dsh-storage-json', version: '0.2.1-rc.5', exports: { './package.json': './missing.json' },
      }));
      await assertVersionRefusal(f);
    });
  }
});

test('mixed supported versions across active packages are refused in either order', async t => {
  for (const version of ['0.2.1-rc.3', '0.2.1-rc.5']) await t.test(version, async t => {
    const f = await versionFixture(t, version);
    const other = version === '0.2.1-rc.3' ? '0.2.1-rc.5' : '0.2.1-rc.3';
    await nodeFs.writeFile(f.manifests.get('dsh-storage-json'), JSON.stringify({ name: '@deepseek-ai/dsh-storage-json', version: other }));
    await assertVersionRefusal(f, /Mixed active DSH package versions/);
  });
});

test('a later duplicate active package cannot hide a mixed Loader tree', async t => {
  const f = await versionFixture(t);
  const other = await f.packages('other-tree', '0.2.1-rc.3');
  f.entries.push(other.entries[0]);
  await assertVersionRefusal(f, /Mixed active DSH package versions/);
});

test('same-version active copies are allowed and inactive copies do not select a version', async t => {
  const f = await versionFixture(t);
  const same = await f.packages('same-version', '0.2.1-rc.5');
  const unknown = await f.packages('inactive-version', '0.2.1-rc.4');
  const disabled = { ...unknown.entries[1], disabled: true };
  const inactive = { ...unknown.entries[0], fiber: undefined };
  f.entries.unshift(disabled, inactive);
  f.entries.push(same.entries[0]);
  const adapter = await createHostAdapter(f.ctx, f.options);
  await adapter.dispose();
  assert.deepEqual(f.events, []);
});

for (const version of ['v1', 'v2']) {
  test(`Loader ${version} resolution checks the imported package instead of a require-resolved copy`, async t => {
    for (const accepted of [true, false]) await t.test(accepted ? 'supported imported copy' : 'unsupported imported copy', async t => {
      const f = await versionFixture(t, accepted ? '0.2.1-rc.4' : '0.2.1-rc.5');
      const imported = await f.packages('esm-imported', accepted ? '0.2.1-rc.5' : '0.2.1-rc.4');
      const calls = [];
      const internal = { version, resolveSync(...args) {
        assert.equal(this, internal);
        const [specifier, base, attributes] = version === 'v1' ? args : [args[1].specifier, args[0], args[1].attributes];
        assert.equal(base, f.base);
        assert.deepEqual(attributes, {});
        assert.equal(args.length, version === 'v1' ? 3 : 2);
        calls.push(specifier);
        return { url: imported.modules.get(specifier) };
      } };
      f.ctx.loader.internal = internal;
      if (accepted) {
        const adapter = await createHostAdapter(f.ctx, f.options);
        await adapter.dispose();
        assert.deepEqual(calls, hostPackages.map(name => `@deepseek-ai/${name}`));
      } else {
        await assertVersionRefusal(f, /reports 0\.2\.1-rc\.4/);
        assert.equal(calls.length, 1);
      }
    });
  });
}

test('unknown or failing internal resolvers never fall back to supported require manifests', async t => {
  let unknownCalls = 0;
  const cases = {
    'unknown signature': { version: 'v3', resolveSync() { unknownCalls++; return undefined; } },
    'missing resolver': { version: 'v2' },
    'resolution failure': { version: 'v2', resolveSync() { throw new Error('Cannot resolve imported module'); } },
    'non-file module': { version: 'v2', resolveSync() { return { url: 'data:text/javascript,export{}' }; } },
    'missing resolution': { version: 'v1', resolveSync() { return undefined; } },
  };
  for (const [label, internal] of Object.entries(cases)) await t.test(label, async t => {
    const f = await versionFixture(t);
    f.ctx.loader.internal = internal;
    await assertVersionRefusal(f, /Cannot resolve/);
  });
  assert.equal(unknownCalls, 0, 'Unknown resolver signatures must be rejected without invocation');
});

test('supported real versions still refuse unknown service and lifecycle structures', async t => {
  for (const version of ['0.2.1-rc.3', '0.2.1-rc.5']) await t.test(version, async t => {
    const f = await versionFixture(t, version);
    const observations = f.ctx.sessionQuery._observations;
    f.ctx.sessionQuery._observations = { ...observations, cache: {} };
    await assertVersionRefusal(f, /bookkeeping/);
    f.ctx.sessionQuery._observations = observations;
    f.disposer[EFFECT].label = 'unverified-lifecycle';
    const adapter = await createHostAdapter(f.ctx, f.options);
    try {
      await assert.rejects(adapter.deleteSession(f.id), { code: 'unsupported-host' });
      assert.deepEqual(f.events, []);
      assert.equal(f.onDisk(), true);
    } finally { await adapter.dispose(); }
  });
});

async function nativeFixture(t) {
  const v = await versionFixture(t, '0.4.0-rc.2');
  const cache = await cacheFixture(t);
  const events = [];
  const headers = new Map();
  const stored = new Map();
  const writers = new Map();
  const liveAgents = new Map();
  const liveSessions = new Map();
  const listeners = new Map();
  const deletedCacheKeys = [];
  const put = (id, extra = {}) => {
    const header = { id, cwd: resolve('virtual-workspace'), version: 4, createdAt: 1, isSeeded: false, ...extra };
    headers.set(id, header);
    stored.set(id, true);
    return header;
  };
  put(v.id);
  put('sub-child', { origin: 'subagent', parentSession: v.id });
  put('rewind-child', { origin: 'rewind', parentSession: v.id });
  put('foreign');
  const ownerDisposables = [];
  const agentsMock = {
    ctx: { fiber: { _disposables: ownerDisposables } },
    get: sid => liveAgents.get(sid),
    list: () => [...liveAgents.values()],
    enter(value) { liveAgents.set(value.id, value); },
  };
  const sessionsMock = {
    get: sid => liveSessions.get(sid),
    list: () => [...liveSessions.values()],
    enter(value) { liveSessions.set(value.id, value); },
  };
  const makeLive = id => {
    const session = { id, header: headers.get(id) };
    const dispose = async () => {
      events.push(`dispose:${id}`);
      liveAgents.delete(id);
      liveSessions.delete(id);
      writers.delete(id);
    };
    dispose[EFFECT] = { label: `agentLoop.scope(${id})`, children: [{ label: 'ctx.plugin()' }] };
    const ownerDispose = async () => { events.push(`owner:${id}`); };
    ownerDispose[EFFECT] = { label: `agentLoop.lifecycle(${id})` };
    const agent = { id, session, loopCtx: { fiber: { _disposables: [dispose] } } };
    liveAgents.set(id, agent);
    liveSessions.set(id, session);
    writers.set(id, {});
    ownerDisposables.push(ownerDispose);
    return agent;
  };
  const persistence = {
    root: resolve('virtual-sessions'), tracker: { writers }, coldLogMemo: new Map(),
    capabilities: () => ({ delete: true }),
    async stat(id) { return headers.has(id) && stored.get(id) ? { header: headers.get(id) } : undefined; },
    async list() { return [...headers.values()].filter(h => stored.get(h.id)).map(header => ({ header })); },
    async open(id) {
      if (writers.has(id)) throw Object.assign(new Error('owned'), { name: 'SessionAlreadyOwnedError' });
      writers.set(id, {});
      return { header: headers.get(id), async close() { writers.delete(id); } };
    },
    async create(header) { headers.set(header.id, header); stored.set(header.id, true); },
    memoizeStoredLog(key, value) { this.coldLogMemo.set(key, value); },
    async reserveDeletion(id) {
      if (writers.has(id)) throw Object.assign(new Error(`session "${id}" is already owned`), { name: 'SessionAlreadyOwnedError' });
      return { async delete() { stored.set(id, false); }, async release() {} };
    },
  };
  const ctx = v.ctx;
  const projectionDomain = {
    unit: cache.domain.unit,
    enqueue: cache.domain.enqueue,
    table: () => ({ async delete(key) { deletedCacheKeys.push(key); } }),
  };
  Object.assign(ctx, {
    agents: agentsMock, sessions: sessionsMock, sessionPersistence: persistence,
    workspaceRegistry: {
      list: () => [],
      async deleteSession(rootId) {
        if (!headers.has(rootId) || !stored.get(rootId)) throw Object.assign(new Error('unknown'), { name: 'WorkspaceUnknownSessionError' });
        const set = [rootId];
        for (let i = 0; i < set.length; i++) {
          for (const h of headers.values()) {
            if (stored.get(h.id) && h.parentSession === set[i] && (h.origin === 'subagent' || h.origin === 'side') && !set.includes(h.id)) set.push(h.id);
          }
        }
        await ctx.parallel('workspace/session-stop', { sessionIds: set });
        const reservations = [];
        for (const sid of set) reservations.push(await persistence.reserveDeletion(sid));
        for (const r of reservations) await r.delete();
        for (const r of reservations) await r.release();
        return set;
      },
    },
    sessionProjectionCache: { async put() {} },
    sessionQuery: {
      _observations: { cache: new Map([[v.id, 'cached']]), store() {} },
      async observeSession(id) { return { id, [Symbol.dispose]() {} }; },
      async _serialized(_signal, job) { return job(); },
      async _ensureReady() { events.push('query-ready'); },
      async _reconcile() { events.push('query-reconcile'); },
    },
    storageDomain: { get: name => (name === 'session_projcache' ? projectionDomain : undefined) },
    get(key) { return this[key]; },
    on(name, fn) {
      if (!listeners.has(name)) listeners.set(name, new Set());
      listeners.get(name).add(fn);
      return () => listeners.get(name)?.delete(fn);
    },
    async parallel(name, payload) { await Promise.all([...(listeners.get(name) ?? [])].map(fn => fn(payload))); },
    emit(name, id) { events.push(`emit:${name}:${id}`); },
    logger: { warn() {} },
  });
  const tasks = [
    { record: { id: 't-root' }, target: { kind: 'session', sessionId: v.id } },
    { record: { id: 't-child' }, target: { kind: 'new_once', sessionId: 'sub-child' } },
    { record: { id: 't-foreign' }, target: { kind: 'session', sessionId: 'foreign' } },
    { record: { id: 't-new' }, target: { kind: 'new' } },
  ];
  ctx.schedule = {
    async serialize(job) { return job(); },
    async catalog() { return tasks.slice(); },
    async removeRows(ids) {
      for (const id of ids) {
        const at = tasks.findIndex(item => item.record.id === id);
        if (at >= 0) tasks.splice(at, 1);
      }
    },
    validateTarget() { return true; },
  };
  return { ...v, ctx, persistence, agentsMock, makeLive, liveAgents, liveSessions, writers, headers, stored,
    listeners, events, tasks, deletedCacheKeys, cache };
}

test('DSH 0.4.0 native delete releases live holders via session-stop and cleans peripherals only', async t => {
  const f = await nativeFixture(t);
  const id = f.headers.keys().next().value;
  f.makeLive(id);
  f.makeLive('sub-child');
  const removedBackups = [`${id}.json.bak.202612301200`, 'sub-child.json.bak.202612301200'];
  await nodeFs.writeFile(join(f.cache.table, 'foreign.json.bak.202612301200'), 'keep');
  for (const name of removedBackups) await nodeFs.writeFile(join(f.cache.table, name), name);
  await nodeFs.writeFile(f.cache.legacy, JSON.stringify({
    unit: { name: 'session_projcache', version: 7 },
    tables: { sessions: { [id]: { rows: 1 }, 'sub-child': { rows: 2 }, foreign: { rows: 3 } } },
  }));
  const originalOpen = f.persistence.open;
  const originalValidate = f.ctx.schedule.validateTarget;
  const adapter = await createHostAdapter(f.ctx, { platform: 'win32' });
  try {
    const result = await adapter.deleteSession(id);
    assert.equal(result.deleted, true);
    assert.equal(result.sessionId, id);
    assert.equal(result.preservedDescendants, 1);
    assert.equal(result.sharedAttachmentsRetained, true);
    assert.equal(result.cacheBackupsRemoved, 2);
    assert.equal(result.legacyCacheRecordRemoved, true);
    assert.equal(result.warnings, undefined);

    assert.equal(f.stored.get(id), false);
    assert.equal(f.stored.get('sub-child'), false);
    assert.equal(f.stored.get('rewind-child'), true);
    assert.equal(f.stored.get('foreign'), true);
    assert.equal(f.liveAgents.size, 0);
    assert.equal(f.writers.size, 0);
    assert.ok(f.events.includes(`dispose:${id}`) && f.events.includes('dispose:sub-child'));
    assert.ok(f.deletedCacheKeys.includes(id) && f.deletedCacheKeys.includes('sub-child'));
    assert.equal(f.ctx.sessionQuery._observations.cache.has(id), false);
    assert.deepEqual(f.tasks.map(task => task.record.id), ['t-foreign', 't-new']);
    assert.deepEqual(await nodeFs.readdir(f.cache.table), ['foreign.json.bak.202612301200']);
    const legacy = JSON.parse(await nodeFs.readFile(f.cache.legacy, 'utf8'));
    assert.deepEqual(Object.keys(legacy.tables.sessions), ['foreign']);

    assert.throws(() => f.persistence.open(id, 'write'), { code: 'session-deleting' });
    assert.throws(() => f.ctx.schedule.validateTarget({ kind: 'session', sessionId: id }), { code: 'session-deleting' });
    assert.throws(() => f.agentsMock.enter({ id }), { code: 'session-deleting' });
    const preStep = [...f.listeners.get('agent/pre-step')][0];
    assert.deepEqual(await preStep({ agent: { id } }, () => Promise.resolve({ kind: 'accept' })), { kind: 'reject' });
    assert.deepEqual(await preStep({ agent: { id: 'foreign' } }, () => Promise.resolve({ kind: 'accept' })), { kind: 'accept' });

    assert.deepEqual(await adapter.deleteSession(id), result);
    assert.equal(f.events.filter(item => item === 'query-reconcile').length, 1);
    await adapter.dispose();
    assert.equal(f.persistence.open, originalOpen);
    assert.equal(f.ctx.schedule.validateTarget, originalValidate);
    assert.equal(f.listeners.get('workspace/session-stop').size, 0);
    assert.equal(f.listeners.get('agent/pre-step').size, 0);
  } finally { await adapter.dispose(); }
});

test('DSH 0.4.0 cold native deletion emits removal for non-live deleted ids and keeps foreign targets', async t => {
  const f = await nativeFixture(t);
  const id = f.headers.keys().next().value;
  const adapter = await createHostAdapter(f.ctx, { platform: 'win32' });
  try {
    const result = await adapter.deleteSession(id);
    assert.equal(result.deleted, true);
    assert.equal(result.preservedDescendants, 1);
    assert.equal(f.stored.get('sub-child'), false);
    assert.equal(f.stored.get('rewind-child'), true);
    assert.ok(f.events.includes(`emit:api-session/removed:${id}`));
    assert.ok(f.events.includes('emit:api-session/removed:sub-child'));
    assert.equal(f.events.some(item => item.startsWith('dispose:')), false);
    assert.deepEqual(f.tasks.map(task => task.record.id), ['t-foreign', 't-new']);
  } finally { await adapter.dispose(); }
});

test('DSH 0.4.0 does not open or rebuild a disabled in-memory query index during deletion', async t => {
  const f = await nativeFixture(t);
  // The shipped 0.4 composition mounts sessionQuery as a never-opened
  // in-memory index. Reconciling it here would read every remaining session
  // log into a throwaway FTS database on every deletion.
  f.ctx.sessionQuery.config = { path: ':memory:', openAt: 'never' };
  delete f.ctx.sessionQuery._ready;
  const adapter = await createHostAdapter(f.ctx, { platform: 'win32' });
  try {
    const result = await adapter.deleteSession(f.headers.keys().next().value);
    assert.equal(result.deleted, true);
    assert.equal(f.events.some(item => item === 'query-ready' || item === 'query-reconcile'), false);
    const preStep = [...f.listeners.get('agent/pre-step')][0];
    assert.deepEqual(await preStep({ agent: { id: 'foreign' } }, () => Promise.resolve({ kind: 'accept' })), { kind: 'accept' });
  } finally { await adapter.dispose(); }
});

test('DSH 0.4.0 purges deleted sessions from the active sessionSearch index', async t => {
  const f = await nativeFixture(t);
  const forgotten = [];
  const opened = [];
  const source = {
    dropped: new Set([f.id]),
    async exclusive(job) { return job(); },
    forget(id) { forgotten.push(id); },
  };
  f.ctx.sessionSearch = {
    binding: { source },
    capabilities: () => ({ enabled: true }),
    track(operation) { return operation; },
    async acquire() { opened.push('index'); },
  };
  const adapter = await createHostAdapter(f.ctx, { platform: 'win32' });
  try {
    const result = await adapter.deleteSession(f.id);
    assert.equal(result.deleted, true);
    assert.equal(result.warnings, undefined);
    assert.equal(opened.length, 1);
    assert.deepEqual(forgotten, [f.id, 'sub-child']);
    assert.equal(source.dropped.has(f.id), false);
  } finally { await adapter.dispose(); }
});

test('DSH 0.4.0 maps lock failures to session-busy without deleting and allows retry after unblock', async t => {
  const f = await nativeFixture(t);
  const id = f.headers.keys().next().value;
  f.makeLive(id);
  const reserve = f.persistence.reserveDeletion;
  let locked = true;
  f.persistence.reserveDeletion = async (...args) => {
    if (locked) throw Object.assign(new Error('locked elsewhere'), { name: 'SessionAlreadyOwnedError' });
    return reserve.apply(f.persistence, args);
  };
  const adapter = await createHostAdapter(f.ctx, { platform: 'win32' });
  try {
    await assert.rejects(adapter.deleteSession(id), { code: 'session-busy' });
    assert.equal(f.stored.get(id), true);
    assert.equal(adapter.isDeleted(id), false);
    locked = false;
    const retry = await adapter.deleteSession(id);
    assert.equal(retry.deleted, true);
    assert.equal(f.stored.get(id), false);
  } finally { await adapter.dispose(); }
});

test('DSH 0.4.0 refuses direct child deletion and unverified native structures before patching services', async t => {
  const f = await nativeFixture(t);
  const adapter = await createHostAdapter(f.ctx, { platform: "win32" });
  await assert.rejects(adapter.deleteSession('sub-child'), { code: 'child-session' });
  assert.equal(f.stored.get('sub-child'), true);
  await adapter.dispose();

  for (const mutate of [
    f => { f.persistence.capabilities = () => ({ delete: false }); },
    f => { delete f.ctx.workspaceRegistry.deleteSession; },
    f => { delete f.ctx.schedule.validateTarget; },
    f => { delete f.persistence.reserveDeletion; },
  ]) {
    const g = await nativeFixture(t);
    const originalOpen = g.persistence.open;
    mutate(g);
    await assert.rejects(createHostAdapter(g.ctx, { platform: "win32" }), { code: 'unsupported-host' });
    assert.equal(g.persistence.open, originalOpen);
  }

  const mixed = await nativeFixture(t);
  await nodeFs.writeFile(mixed.manifests.get('dsh-storage-json'), JSON.stringify({ name: '@deepseek-ai/dsh-storage-json', version: '0.3.0-rc.3' }));
  await assert.rejects(createHostAdapter(mixed.ctx, { platform: "win32" }), /Mixed active DSH package versions/);
});
