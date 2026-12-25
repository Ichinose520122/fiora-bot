import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-usage-'));
process.env.QQ_AGENT_DATA_DIR = data;
const { __testUsageDaily } = await import('../src/app.js');
const { createRoutes } = await import('../src/routes.js');
const { SessionRegistry } = await import('../src/sessions.js');
const { setRuntimeConfig, DEFAULT_CONFIG } = await import('../src/config.js');
setRuntimeConfig(structuredClone(DEFAULT_CONFIG));
let sessions = new SessionRegistry();
test.after(() => {
  sessions.flushIndexCache();
  fs.rmSync(data, { recursive: true, force: true });
});

async function request(pathname, options = {}) {
  const url = new URL(pathname, 'http://localhost');
  const routes = createRoutes({ ...__testUsageDaily(), sessions,
    onebot: { connected: true }, orchestrator: { statusSummary: () => ({}) },
    readBody: async () => JSON.parse(options.body || '{}') });
  const route = routes.find(r => r.method === (options.method || 'GET') && r.pattern === url.pathname);
  return route.handler({ url, json: (_, status, body) => ({ status, ok: status === 200, json: async () => body, body }) });
}
const get = async url => (await request(url)).body;
const change = (action, previous) => request('/api/usage/reset', {
  method: 'POST', body: JSON.stringify({ action, previous })
});
const stats = (range = 'all') => get('/api/usage/stats?range=' + range);
const detail = () => get('/api/usage/breakdown?range=all&dim=chat&key=private:42&by=day');
const header = async () => (await get('/api/status')).usage;
function run(tokens, finish = true) {
  const s = sessions.create({ chatKey: 'private:42', trigger: 'message' });
  s.model = 'deepseek-flash';
  s.usage = { calls: 1, promptTokens: tokens, cachedTokens: tokens / 2, completionTokens: 1, totalTokens: tokens + 1 };
  s.messages = [{ raw: { created: Math.floor(s.startedAt / 1000), usage: {
    prompt_tokens: tokens, completion_tokens: 1, prompt_tokens_details: { cached_tokens: tokens / 2 }
  } } }, { toolCall: { name: 'web_search' } }];
  s.webSearchCount = 1;
  if (finish) sessions.finish(s.id, 'done');
  return s.id;
}

test('reset isolates new runs, survives restart and midnight, and keeps full snapshots restorable', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2025, 5, 2, 12).getTime() });
  const old = run(100);
  const pending = run(50, false);
  const saved = path.join(data, 'sessions', old + '.json');
  const original = fs.readFileSync(saved);
  assert.equal((await detail()).totals.promptTokens, 100);
  assert.equal((await change('invalid', 0)).status, 400);
  t.mock.timers.tick(250);
  const { resetAt } = (await change('reset', 0)).body;
  assert.equal(resetAt, Date.now());
  assert.equal((await change('restore', 0)).status, 409);
  assert.equal((await header()).totalTokens, 0);
  sessions.finish(pending, 'done');
  for (const range of ['all', 'today', '7', '30']) {
    const view = await stats(range);
    assert.equal(view.resetAt, resetAt);
    for (const key of ['totalTokens', 'runs', 'cacheHitRate', 'cost']) assert.equal(view.totals[key], 0);
    assert.equal(view.searchCount, 0);
    assert.deepEqual(view.toolCounts, {});
    assert.deepEqual(view.chats, []);
    assert.deepEqual(view.models, []);
    assert.deepEqual(view.days, []);
  }
  assert.equal((await detail()).totals.totalTokens, 0);
  t.mock.timers.tick(200);
  run(20);
  sessions.flushIndexCache();
  sessions = new SessionRegistry();
  assert.equal((await header()).totalTokens, 21);
  assert.equal((await header()).webSearchCount, 1);
  const view = await stats();
  assert.equal(view.totals.promptTokens, 20);
  assert.equal(view.chats[0].promptTokens, 20);
  assert.equal(view.models[0].cacheHitRate, 0.5);
  assert.equal(view.toolCounts.web_search, 1);
  assert.equal(view.hours[12].searchCount, 1);
  t.mock.timers.tick(86400000);
  run(30);
  assert.equal((await header()).totalTokens, 31);
  for (let i = 0; i < 2; i++) {
    const both = await stats();
    assert.equal(both.totals.promptTokens, 50);
    assert.equal(both.chats[0].promptTokens, 50);
    assert.deepEqual(both.days.map(d => d.promptTokens), [20, 30]);
    assert.equal((await detail()).totals.promptTokens, 50);
  }
  const next = (await change('reset', resetAt)).body.resetAt;
  assert.equal((await stats()).totals.runs, 0);
  assert.equal((await change('restore', next)).status, 200);
  assert.equal((await stats()).totals.promptTokens, 200);
  assert.equal((await detail()).totals.promptTokens, 200);
  assert.equal((await get('/api/usage/breakdown?range=all&dim=chat&key=private:42&by=model')).totals.promptTokens, 200);
  assert.deepEqual(fs.readFileSync(saved), original);
});

test('real usage panel supports cancel, reset and restoring history', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(2025, 5, 3, 14).getTime() });
  run(40);
  const dom = new JSDOM(fs.readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8'),
    { url: 'http://localhost', runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window;
  try {
    w.fetch = request;
    w.matchMedia = () => ({ matches: false, addEventListener() {} });
    w.ResizeObserver = class { observe() {} disconnect() {} };
    const context = dom.getInternalVMContext();
    for (const name of ['00-core', '01-boot', '04-archive-usage', '06-settings-render', '08-modals']) {
      vm.runInContext(fs.readFileSync(new URL('../ui/app/' + name + '.js', import.meta.url), 'utf8'), context);
    }
    vm.runInContext("state.tab = 'usage'; usageRange = 'all'", context);
    await w.loadUsageView({ force: true });
    const el = selector => w.document.querySelector(selector);
    const click = async (id, confirm) => {
      el(id).click();
      const dialogs = w.document.querySelectorAll(confirm ? '#ui-confirm-ok' : '#ui-confirm-cancel');
      dialogs[dialogs.length - 1].click();
      for (let i = 0; i < 100 && vm.runInContext('usageChanging', context); i++) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      assert.equal(vm.runInContext('usageChanging', context), false);
    };
    await click('#usage-reset-btn', false);
    assert.equal((await stats()).resetAt, 0);
    await click('#usage-reset-btn', true);
    assert.equal(el('.usage-since').hidden, false);
    assert.equal(el('#usage-page [data-field="runs"]').textContent, '0');
    await click('#usage-restore-btn', true);
    assert.equal(el('.usage-since').hidden, true);
    assert.notEqual(el('#usage-page [data-field="runs"]').textContent, '0');
    assert.equal((await stats()).resetAt, 0);
  } finally { w.close(); }
});
