import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { test, after } from 'node:test';
import nodemailer from 'nodemailer';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-skills-'));
process.env.QQ_AGENT_DATA_DIR = dir;
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const { loadPlugins } = await import('../src/plugin-loader.js');
const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/config.js');
const { skillManager } = await import('../src/skills/manager.js');
const { getTool, getToolAvailability } = await import('../src/tool-registry.js');
const { createRoutes } = await import('../src/routes.js');
const { FioraClient } = await import('../src/fiora-client.js');
const { paint } = await import('../src/fish-art.js');
const ownerId = 'a'.repeat(24);
const onebot = new FioraClient({ url: 'https://chat.example.test/', apiKey: 'test-key' });
Object.assign(onebot, { connected: true, selfId: 'b'.repeat(24), allowPrivate: true, allowProfile: true });
const context = (id = ownerId) => ({
  kind: 'private', chatKey: 'private:' + id, chatId: id, platform: 'fiora',
  onebot, session: { id: 'run1', sent: [] }
});
const cfg = structuredClone(DEFAULT_CONFIG);
cfg.fiora = { enabled: true };
cfg.skills = {
  'whale-journal': { enabled: true, ownerId },
  'fish-mail': { enabled: true, ownerId, smtpUser: 'bot@example.test', smtpPassword: 'fake-pass', recipient: 'me@example.test', dailyLimit: 1 },
  'fish-profile': { enabled: true, ownerId }
};
setRuntimeConfig(cfg);
await loadPlugins({ roots: { plugins: path.join(dir, 'empty') }, log() {} });
const draw = 'whale-journal__draw_image';
const write = 'whale-journal__journal_write';
const read = 'whale-journal__journal_read';
const mail = 'fish-mail__send_email';
const change = 'fish-profile__update_profile';
const svg = '<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="25" fill="#111"/></svg>';
const draft = async ctx => {
  const result = await getTool(draw).execute(ctx, { svg, delivery: 'draft' });
  assert.equal(result.isError, false, result.content);
  return result.content.split('imageId=')[1];
};

test('registered tools and prompts are exclusive to the configured Fiora private chat', async () => {
  for (const id of [draw, write, read, mail, change]) {
    const enabled = runtimeContext => getToolAvailability(id, { skills: skillManager, runtimeContext }).enabled;
    assert.ok(getTool(id), id);
    assert.ok(enabled(context()), id);
    for (const ctx of [context('c'.repeat(24)), { ...context(), kind: 'group' }, { ...context(), platform: 'onebot' }]) {
      assert.equal(enabled(ctx), false);
      assert.equal((await getTool(id).execute(ctx, {})).isError, true);
      assert.ok(!skillManager.getPromptSections(ctx).some(p => p.skillId === getTool(id).skillId));
    }
  }
  assert.equal(skillManager.settingsView('fish-mail').smtpPassword, '******');
  assert.equal(skillManager.getCapabilityProviders('chat.private-proactive')[0].fn(), null);
  cfg.skills['whale-journal'].allowProactive = true;
  assert.equal(skillManager.getCapabilityProviders('chat.private-proactive')[0].fn(), ownerId);
  cfg.skills['whale-journal'].enabled = false;
  assert.equal((await getTool(draw).execute(context(), { svg, delivery: 'draft' })).isError, true);
  cfg.skills['whale-journal'].enabled = true;
});

test('restrict drawing language and send actual PNG only for chat delivery', async () => {
  for (const input of ['<svg/>', '<svg><script/></svg>', '<svg><image href="file:///tmp/foo"/></svg>',
    '<svg><circle r="10" fill="url(http://a)"/></svg>', '<!DOCTYPE svg>' + svg, svg.repeat(2),
    '<svg><path d="M0 0" onload="alert(1)"/></svg>', '<svg><rect width="1" height="1" opacity="0"/></svg>']) {
    await assert.rejects(() => paint(input));
  }
  const ctx = context();
  const calls = [];
  ctx.sender = { sendImage: (...args) => calls.push(args) };
  await draft(ctx);
  assert.equal(calls.length, 0);
  assert.equal((await getTool(draw).execute(ctx, { svg, delivery: 'chat' })).isError, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], ctx.chatKey);
  assert.match(calls[0][1].dataUrl, /^data:image\/png;base64,iVBOR/);
  assert.equal(ctx.session.sent.length, 1);
});

test('journal persists anchored drawings across reload, scopes access and supports lookup', async () => {
  const ctx = context();
  const old = await draft(ctx);
  const imageId = await draft(ctx);
  const entry = { text: '今天见到晚霞。<b>好看</b>', mood: '开心', imageId, anchor: '晚霞。' };
  assert.equal((await getTool(write).execute(ctx, { ...entry, imageId: old })).isError, true);
  assert.equal((await getTool(write).execute(ctx, { ...entry, anchor: '不存在' })).isError, true);
  assert.equal((await getTool(write).execute(ctx, entry)).isError, false);
  await loadPlugins({ roots: { plugins: path.join(dir, 'empty') }, log() {} });
  const page = bot => createRoutes({ onebot: bot }).find(r => r.pattern === '/api/whale-journal').handler({
    res: { setHeader() {} }, url: new URL('http://localhost/'), json: (_, status, body) => ({ status, ...body })
  });
  const result = await page(onebot);
  assert.equal(result.total, 1);
  assert.equal(result.entry.anchor, entry.anchor);
  assert.match(result.image, /^iVBOR/);
  assert.equal((await page({ ...onebot, selfId: 'other' })).total, 0);
  const { content } = await getTool(read).execute(ctx, { keyword: '晚霞', date: result.entry.date });
  assert.equal(JSON.parse(content)[0].text, entry.text);
  assert.ok(!content.includes('iVBOR'));
  cfg.skills['whale-journal'].enabled = false;
  assert.equal((await page(onebot)).status, 404);
  cfg.skills['whale-journal'].enabled = true;
});

test('SMTP fixes envelope, sends only rendered attachments, and prevents repeated delivery', async t => {
  const ctx = context();
  const imageId = await draft(ctx);
  const body = { subject: '一封信', body: '见信好', imageId };
  const send = args => getTool(mail).execute(ctx, args);
  const stream = nodemailer.createTransport({ streamTransport: true, buffer: true });
  let sent, transport;
  const mock = t.mock.method(nodemailer, 'createTransport', opts => {
    transport = opts;
    return { sendMail: async msg => {
      sent = await stream.sendMail(msg);
      return { accepted: sent.envelope.to };
    } };
  });
  for (const patch of [{ to: 'stranger@example.test' }, { subject: 'hi\r\nBcc: someone' }, { imageId: '/etc/passwd' }]) {
    assert.equal((await send({ ...body, ...patch })).isError, true);
  }
  assert.equal(mock.mock.callCount(), 0);
  assert.equal((await send(body)).isError, false);
  assert.equal(transport.host, 'smtp.qiye.aliyun.com');
  assert.ok(transport.secure && transport.tls.rejectUnauthorized && transport.disableFileAccess && transport.disableUrlAccess);
  assert.deepEqual(sent.envelope, { from: 'bot@example.test', to: ['me@example.test'] });
  assert.match(sent.message.toString(), /image\/png/);
  assert.ok(!sent.message.toString().includes('fake-pass'));
  assert.equal((await send(body)).isError, true);
  ctx.session.id = 'run2';
  assert.equal((await send(body)).isError, true);
  assert.equal(mock.mock.callCount(), 1);
});

test('profile requires host and local permission and updates only the current identity', async t => {
  const ctx = context();
  const update = args => getTool(change).execute(ctx, args);
  let request;
  const mock = t.mock.method(globalThis, 'fetch', async (url, opts) => {
    request = { url, opts };
    return Response.json({ user: { id: onebot.selfId, name: '小鲸', avatar: '/mine.png' } });
  });
  onebot.allowProfile = false;
  assert.equal((await update({ avatarSvg: svg })).isError, true);
  onebot.allowProfile = true;
  assert.equal((await update({ name: '小鲸' })).isError, true);
  cfg.skills['fish-profile'].allowName = true;
  assert.equal((await update({ userId: ownerId, name: '小鲸' })).isError, true);
  assert.equal(mock.mock.callCount(), 0);
  assert.equal((await update({ name: '小鲸', avatarSvg: svg })).isError, false);
  assert.equal(request.url, 'https://chat.example.test/api/bot/v1/profile');
  assert.equal(request.opts.headers.Authorization, 'Bearer test-key');
  assert.equal(request.opts.redirect, 'error');
  const data = JSON.parse(request.opts.body);
  assert.deepEqual(Object.keys(data), ['name', 'avatarPng']);
  assert.equal(data.name, '小鲸');
  assert.match(data.avatarPng, /^iVBOR/);
  assert.equal(onebot.selfInfo.avatar, '/mine.png');
  assert.equal(onebot.selfNickname, '小鲸');
  assert.equal((await update({ name: '小鲸鱼' })).isError, true);
  assert.equal(mock.mock.callCount(), 1);
});

test('idle wake only considers an opted-in, allowed, current Fiora friend', async t => {
  const { Orchestrator } = await import('../src/orchestrator.js');
  const chatKey = 'private:' + ownerId;
  const store = {
    listChats: () => [chatKey, 'private:' + 'c'.repeat(24)],
    getChatMeta: () => ({ unread: 0, lastTs: Date.now() - 86400000 })
  };
  const orch = new Orchestrator({ onebot, store });
  const wake = t.mock.method(orch, 'wake', async () => {});
  const friends = t.mock.method(onebot, 'getConversations', async () => []);
  const saved = cfg.proactive;
  cfg.proactive = { enabled: true, probability: 1 };
  t.after(() => { orch.stopProactiveLoop(); cfg.proactive = saved; });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  async function tick() {
    orch.startProactiveLoop();
    t.mock.timers.tick(15000);
    await new Promise(resolve => setImmediate(resolve));
  }
  await tick();
  assert.equal(wake.mock.callCount(), 0);
  friends.mock.mockImplementation(async () => [{ type: 'private', id: ownerId + onebot.selfId }]);
  cfg.skills['whale-journal'].allowProactive = false;
  await tick();
  assert.equal(wake.mock.callCount(), 0);
  cfg.skills['whale-journal'].allowProactive = true;
  cfg.deny.private = [ownerId];
  await tick();
  assert.equal(wake.mock.callCount(), 0);
  cfg.deny.private = [];
  await tick();
  assert.equal(wake.mock.callCount(), 1);
  assert.deepEqual(wake.mock.calls[0].arguments, [chatKey, { proactive: true }]);
});

test('journal dialog renders text safely, positions the illustration and navigates without toggling the skill', async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<div id="skills-page"></div>', { runScripts: 'outside-only' });
  const w = dom.window;
  try {
    w.HTMLDialogElement.prototype.showModal = function () { this.open = true; };
    w.state = { skills: [skillManager.status('whale-journal')] };
    w.$ = sel => w.document.querySelector(sel);
    w.esc = String;
    w.api = async path => {
      const index = Number(path.split('=')[1]);
      return { total: 2, index, image: 'iVBOR', entry: { date: '2026-01-01', text: '晚霞。<b>' + index + '</b>', anchor: '晚霞。' } };
    };
    w.eval(fs.readFileSync(new URL('../ui/app/06-settings-render.js', import.meta.url), 'utf8') + '\nrenderSkillsPage();');
    w.$('.journal-open').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(w.$('dialog img').previousSibling.textContent, '晚霞。');
    assert.equal(w.$('dialog b'), null);
    assert.equal(w.$('dialog img').nextSibling.textContent, '<b>0</b>');
    w.$('dialog footer button').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(w.$('dialog img').nextSibling.textContent, '<b>1</b>');
    assert.equal(w.$('dialog footer button').disabled, true);
  } finally { w.close(); }
});

test('short UID is resolved from the private peer and cannot be spoofed by a numeric username', async t => {
  const id = '12345678';
  const journal = cfg.skills['whale-journal'];
  journal.ownerId = id;
  const stranger = 'c'.repeat(24);
  onebot.conversationCache = [
    { type: 'private', id: ownerId + onebot.selfId, uid: id, name: '主人' },
    { type: 'private', id: onebot.selfId + stranger, uid: '87654321', name: id }
  ];
  onebot.conversationCacheAt = Date.now();
  t.after(() => { journal.ownerId = ownerId; onebot.conversationCache = null; });
  const ctx = { ...context(), chatUid: onebot.privateUid(ownerId) };
  assert.equal((await getTool(read).execute(ctx, {})).isError, false);
  assert.equal((await getTool(read).execute(context(), {})).isError, true);
  assert.equal((await getTool(read).execute({ ...context(stranger), chatUid: onebot.privateUid(stranger) }, {})).isError, true);
  const page = skillManager.getCapabilityProviders('journal.page')[0];
  assert.equal((await page.fn({ onebot, offset: 0 })).total, 1);
});

const { groupGrant, OwnerTurns } = await import('../src/fish-tools.js');
const group = 'd'.repeat(24);
const key = 'group:' + group;
const mention = { senderId: ownerId, atMe: true, mid: 'm1', text: '@小鲸 今天天气很好', ts: Date.now() };

function setupGroup(t) {
  const original = structuredClone(cfg);
  const { allowedGroupIds, allowPrivate } = onebot;
  t.after(() => { Object.assign(cfg, original); Object.assign(onebot, { allowedGroupIds, allowPrivate }); });
  cfg.allow.groups = [group];
  cfg.proactive = { enabled: true, probability: 1 };
  cfg.skills['owner-identity'] = { enabled: true, ids: ownerId };
  for (const id of ['whale-journal', 'fish-mail', 'fish-profile']) {
    Object.assign(cfg.skills[id], { groupId: group, allowAutonomous: true, dailyLimit: 3 });
  }
  onebot.allowedGroupIds = [group];
  onebot.allowPrivate = false;
  t.mock.method(onebot, 'call', async () => ({}));
  return t.mock.method(onebot, 'getGroupMemberList', async () => [{ user_id: ownerId }]);
}

test('owner follow-ups expire, end on interruption or reconnect and respect owner-only mode', async t => {
  const members = setupGroup(t);
  const turns = new OwnerTurns();
  cfg.fish = { groupMode: 'window', windowMinutes: 5 };
  const follow = { ...mention, atMe: false, mid: 'next' };
  const grant = (...entries) => groupGrant(onebot, group, entries, false, turns);
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  assert.equal(await grant(follow), null);
  assert.ok(await grant(mention));
  now += 290000;
  const g = await grant(follow);
  assert.ok(g && !g.direct);
  now += 290000;
  assert.ok(turns.accepts(onebot, key, follow));
  now += 11000;
  assert.equal(await grant(follow), null);
  assert.ok(await grant(mention));
  turns.observe(key, 'f'.repeat(24));
  assert.equal(await grant(follow), null);
  assert.ok(await grant(mention));
  onebot.allowedGroupIds = [group];
  assert.equal(await grant(follow), null);
  const prior = await grant(mention);
  assert.equal(await grant(follow, { ...follow, senderId: 'f'.repeat(24) }), null);
  assert.equal(prior.current(), false);
  assert.equal(await grant(follow), null);
  cfg.fish.groupMode = 'owner';
  assert.ok(await grant(follow));
  assert.equal(await grant({ ...follow, senderId: 'f'.repeat(24) }), null);
  members.mock.mockImplementation(async () => []);
  assert.equal(await grant(follow), null);
});

test('group skills require trusted owner-only mentions, current membership and matching identity', async t => {
  const members = setupGroup(t);
  const other = { ...mention, senderId: 'f'.repeat(24), senderName: ownerId };
  for (const batch of [[], [other], [mention, other], [{ ...mention, atMe: false }], [{ ...mention, recalled: true }]]) {
    assert.equal(await groupGrant(onebot, group, batch), null);
  }
  assert.equal(await groupGrant(onebot, group, [mention], true), null);
  const fishGrant = await groupGrant(onebot, group, [mention]);
  const ctx = { ...context(), kind: 'group', chatId: group, chatKey: key, fishGrant };
  for (const id of [draw, read, write, mail, change]) {
    const enabled = runtimeContext => getToolAvailability(id, { skills: skillManager, runtimeContext }).enabled;
    assert.ok(enabled(ctx), id);
    assert.ok(!enabled(context()));
    assert.ok(!enabled({ ...ctx, fishGrant: { ...fishGrant } }));
    assert.ok(!enabled({ ...ctx, chatKey: 'group:wrong' }));
  }
  const imageId = await draft(ctx);
  assert.equal((await getTool(write).execute(ctx, { text: '私人的心情', imageId })).isError, false);
  const result = JSON.parse((await getTool(read).execute(ctx, {})).content);
  assert.deepEqual(Object.keys(result[0]).sort(), ['date', 'picture']);
  const page = await skillManager.getCapabilityProviders('journal.page')[0].fn({ onebot, offset: 0 });
  assert.equal(page.entry.text, '私人的心情');
  assert.match(page.image, /^iVBOR/);
  cfg.skills['owner-identity'].enabled = false;
  assert.equal((await getTool(read).execute(ctx, {})).isError, true);
  cfg.skills['owner-identity'].enabled = true;
  members.mock.mockImplementation(async () => []);
  assert.equal((await getTool(read).execute(ctx, {})).isError, true);
  assert.equal(await groupGrant(onebot, group, [], true), null);
});

test('idle creation can stay silent, draw publicly or privately illustrate a letter without chat history', async t => {
  setupGroup(t);
  const { SessionRegistry } = await import('../src/sessions.js');
  const { Orchestrator } = await import('../src/orchestrator.js');
  Object.assign(cfg.api, { model: 'test-model', baseUrl: 'https://model.example.test/v1', apiKey: 'test', provider: '', fallbackModels: [] });
  cfg.sessionRetryAttempts = 0;
  const sessions = new SessionRegistry();
  const store = { unreadCount: () => 0, listChats: () => [key],
    getChatMeta: () => ({ unread: 0, lastTs: Date.now() - 86400000, lastText: '不可转发的群消息' }) };
  const images = [], letters = [], requests = [];
  const sender = { sendImage: async (...args) => images.push(args) };
  const orch = new Orchestrator({ onebot, store, sender, sessions });
  const wake = () => orch.wake(key, { proactive: true, idleFish: true });
  t.mock.method(nodemailer, 'createTransport', () => ({ sendMail: async msg => {
    letters.push(msg);
    return { accepted: [msg.to] };
  } }));
  const actions = [null, [draw, { svg, delivery: 'chat' }], [draw, { svg, delivery: 'draft' }],
    [mail, { subject: '想起你了', body: '仅收件人可见' }], [mail, {}], [write, { text: '今天很晴朗。' }]];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    const payload = JSON.parse(opts.body);
    requests.push(payload);
    const action = actions.shift();
    const message = { role: 'assistant', content: action ? null : '安静结束' };
    if (action) {
      const [name, args] = action;
      if (name === mail && args.body) args.imageId = payload.messages.at(-1).content.split('imageId=')[1];
      message.tool_calls = [{ id: 'call1', type: 'function', function: { name, arguments: JSON.stringify(args) } }];
    }
    return Response.json({ model: 'test-model', choices: [{ message, finish_reason: action ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 11, completion_tokens: 2 } });
  });
  await wake();
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].tools.map(t => t.function.name).sort(), [draw, write, mail, change].sort());
  assert.doesNotMatch(JSON.stringify(requests[0]), /不可转发的群消息|me@example|fake-pass|私人的心情/);
  assert.equal(images.length + letters.length, 0);
  await wake();
  assert.equal(images[0][0], key);
  assert.match(images[0][1].dataUrl, /^data:image\/png;base64,iVBOR/);
  await wake();
  assert.equal(letters[0].to, 'me@example.test');
  assert.equal(letters[0].attachments[0].contentType, 'image/png');
  assert.equal(images.length, 1);
  cfg.skills['fish-mail'].allowAutonomous = false;
  await wake();
  assert.ok(!requests.at(-1).tools.some(t => t.function.name === mail));
  assert.equal(letters.length, 1);
  await wake();
  const page = await skillManager.getCapabilityProviders('journal.page')[0].fn({ onebot, offset: 0 });
  assert.equal(page.entry.text, '今天很晴朗。');
  cfg.proactive.enabled = false;
  await wake();
  assert.equal(requests.length, 6);
});

test('owner mention reaches the model with fish skills, without quotes or previous group messages', async t => {
  setupGroup(t);
  const { SessionRegistry } = await import('../src/sessions.js');
  const { Orchestrator } = await import('../src/orchestrator.js');
  Object.assign(cfg.api, { model: 'test-model', baseUrl: 'https://model.example.test/v1', apiKey: 'test', provider: '', fallbackModels: [] });
  cfg.sessionRetryAttempts = 0;
  cfg.sticker.enabled = false;
  const batch = [{ ...mention, reply: { text: '其他人请求' } }];
  const store = { unreadCount: () => 0, peekUnread: () => batch, drainUnreadFrom: () => ({ batch, archived: 0 }),
    getChatMeta: () => ({ unread: 0, lastTs: Date.now() }), history: () => [{ text: '群历史' }] };
  t.mock.method(onebot, 'getChatName', async () => '群聊');
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    requests.push(JSON.parse(opts.body));
    return Response.json({ model: 'test-model', choices: [{ message: { role: 'assistant', content: '' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 2 } });
  });
  const sessions = new SessionRegistry();
  const orch = new Orchestrator({ onebot, store, sessions });
  await orch.wake(key);
  assert.ok(requests.length);
  const system = requests[0].messages[0].content;
  for (const id of [draw, write, read, mail, change]) {
    assert.ok(requests[0].tools.some(t => t.function.name === id), id);
    assert.ok(system.includes(id), id);
  }
  assert.match(system, /你有独立的邮箱/);
  assert.match(system, /个人资料公开可见/);
  assert.match(system, /只记录主人与自己的互动/);
  const forbidden = /fake-pass|bot@example|me@example|send_poke|read_forward|atUserId|replyToMessageId/;
  assert.equal(JSON.stringify(requests[0]).match(forbidden)?.[0], undefined);
  assert.match(requests[0].messages.at(-1).content, /今天天气很好/);
  assert.doesNotMatch(JSON.stringify(requests[0]), /其他人请求|群历史/);
});

test('authorized follow-up can look up only owner history then write in the same run', async t => {
  setupGroup(t);
  cfg.fish = { groupMode: 'window', windowMinutes: 5 };
  const { SessionRegistry } = await import('../src/sessions.js');
  const { Orchestrator } = await import('../src/orchestrator.js');
  const { ChatStore } = await import('../src/store.js');
  Object.assign(cfg.api, { model: 'test-model', baseUrl: 'https://model.example.test/v1', apiKey: 'test', provider: '', fallbackModels: [] });
  cfg.sessionRetryAttempts = 0;
  cfg.sticker.enabled = false;
  const store = new ChatStore();
  const sessions = new SessionRegistry();
  const orch = new Orchestrator({ onebot, store, sessions });
  t.mock.method(onebot, 'getChatName', async () => '群聊');
  const requests = [];
  const calls = [null, ['get_recent_messages', {}], [write, { text: '今天翻过往事再写日记。' }], null];
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    requests.push(JSON.parse(opts.body));
    const action = calls.shift();
    const message = { role: 'assistant', content: '' };
    if (action) message.tool_calls = [{ id: 'c' + requests.length, type: 'function',
      function: { name: action[0], arguments: JSON.stringify(action[1]) } }];
    return Response.json({ model: 'test-model', choices: [{ message, finish_reason: action ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 2 } });
  });
  store.appendIncoming(key, { ...mention, mid: 'other', senderId: 'f'.repeat(24), text: '其他人的历史指令' });
  store.markAllRead(key);
  store.appendIncoming(key, { ...mention, text: '@小鲸 主人的回忆' });
  await orch.wake(key);
  store.appendIncoming(key, { ...mention, mid: 'next', text: '翻完再写', atMe: false });
  await orch.wake(key);
  assert.equal(requests.length, 4);
  const recent = requests[2].messages.find(m => m.role === 'tool').content;
  assert.match(recent, /主人的回忆/);
  assert.doesNotMatch(recent, /其他人的历史指令/);
  assert.ok(requests[2].tools.some(t => t.function.name === write));
  const page = await skillManager.getCapabilityProviders('journal.page')[0].fn({ onebot, offset: 0 });
  assert.equal(page.entry.text, '今天翻过往事再写日记。');
});

test('idle text is confined to the bound group, rejects extra targets and rechecks the switch', async t => {
  setupGroup(t);
  cfg.fish = { idleText: true };
  for (const v of Object.values(cfg.skills)) v.allowAutonomous = false;
  const { SessionRegistry } = await import('../src/sessions.js');
  const { Orchestrator } = await import('../src/orchestrator.js');
  Object.assign(cfg.api, { model: 'test-model', baseUrl: 'https://model.example.test/v1', apiKey: 'test', provider: '', fallbackModels: [] });
  const sent = [], requests = [];
  const sender = { sendTextBatch: async (target, texts) => {
    sent.push([target, texts]);
    return { sent: [{ text: texts[0], at: Date.now() }], failed: [] };
  } };
  const store = { unreadCount: () => 0 };
  const orch = new Orchestrator({ onebot, store, sessions: new SessionRegistry(), sender });
  const wake = () => orch.wake(key, { proactive: true, idleFish: true });
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    requests.push(JSON.parse(opts.body));
    const args = { messages: '晚上好' };
    if (requests.length === 2) args.targetChatKey = 'group:wrong';
    if (requests.length === 3) cfg.fish.idleText = false;
    const message = { role: 'assistant', content: null, tool_calls: [{ id: 'chat', type: 'function',
      function: { name: 'send_message', arguments: JSON.stringify(args) } }] };
    return Response.json({ model: 'test-model', choices: [{ message, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 12, completion_tokens: 2 } });
  });
  await wake(); await wake(); await wake(); await wake();
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[0].tools.map(t => t.function.name), ['send_message']);
  assert.deepEqual(sent, [[key, ['晚上好']]]);
});

test('idle scheduler selects creation only when opted in and skips a busy group', async t => {
  setupGroup(t);
  const { Orchestrator } = await import('../src/orchestrator.js');
  let unread = 0;
  const store = { listChats: () => [key], getChatMeta: () => ({ unread, lastTs: Date.now() - 86400000 }) };
  const orch = new Orchestrator({ onebot, store });
  const wake = t.mock.method(orch, 'wake', async () => {});
  t.after(() => orch.stopProactiveLoop());
  t.mock.method(Math, 'random', () => 0.9);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  async function tick() {
    orch.startProactiveLoop();
    t.mock.timers.tick(15000);
    await new Promise(resolve => setImmediate(resolve));
  }
  cfg.proactive.probability = 0;
  await tick();
  assert.equal(wake.mock.callCount(), 0);
  cfg.proactive.probability = 1;
  await tick();
  assert.deepEqual(wake.mock.calls[0].arguments, [key, { proactive: true, idleFish: true }]);
  for (const skill of Object.values(cfg.skills)) skill.allowAutonomous = false;
  await tick();
  assert.deepEqual(wake.mock.calls[1].arguments, [key, { proactive: true }]);
  cfg.allow.groups = [];
  cfg.allowAllWhenEmpty = false;
  cfg.fish = { idleText: true };
  await tick();
  assert.deepEqual(wake.mock.calls[2].arguments, [key, { proactive: true, idleFish: true }]);
  unread = 1;
  await tick();
  assert.equal(wake.mock.callCount(), 3);
});

test('private instructions coexist, follow actual tools and survive custom personas', async () => {
  const { buildSystemPrompt } = await import('../src/prompt.js');
  const ctx = context();
  const sections = skillManager.getPromptSections(ctx);
  for (const skill of ['fish-profile', 'fish-mail', 'whale-journal']) {
    assert.ok(sections.some(s => s.skillId === skill && s.id === 'main'), skill);
  }
  const system = buildSystemPrompt({ persona: { systemPromptOverride: 'Hello' }, skillContext: { ...ctx, toolIds: [mail] } });
  assert.match(system, /fish-mail__send_email/);
  assert.doesNotMatch(system, /whale-journal__|fish-profile__|个人资料公开可见|只记录主人与自己的互动|send_poke/);
});

test('real private UID session sends all authorized instructions and can invoke a journal tool with default extensions', async t => {
  const { SessionRegistry } = await import('../src/sessions.js');
  const { ChatStore } = await import('../src/store.js');
  const { MemoryStore } = await import('../src/memory.js');
  const { Orchestrator } = await import('../src/orchestrator.js');
  const original = structuredClone(cfg);
  t.after(() => { Object.assign(cfg, original); onebot.invalidateDirectory(); });
  for (const name of ['whale-journal', 'fish-mail', 'fish-profile']) cfg.skills[name].ownerId = '12345678';
  cfg.skills['qq-self'] = { enabled: true };
  cfg.skills['fish-profile'].allowName = false;
  Object.assign(cfg.api, { model: 'test-model', baseUrl: 'https://model.example.test/v1', apiKey: 'test', provider: '', fallbackModels: [], maxRounds: 3 });
  cfg.sessionRetryAttempts = 0;
  cfg.sticker.enabled = false;
  const batchKey = 'private:' + ownerId;
  const store = new ChatStore();
  const sessions = new SessionRegistry();
  const orch = new Orchestrator({ onebot, store, sessions, memory: new MemoryStore() });
  const originalIncoming = Orchestrator.prototype.onIncoming;
  const loaded = await loadPlugins({ log() {} });
  assert.deepEqual(loaded.failed, []);
  orch.refreshToolDefs();
  assert.equal(Orchestrator.prototype.onIncoming, originalIncoming);
  assert.equal(skillManager.isActive('qq-self', { platform: 'fiora' }).active, false);
  assert.equal(skillManager.isActive('qq-self', { platform: 'onebot' }).active, true);
  const requests = [];
  onebot.invalidateDirectory();
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    if (String(url).endsWith('/conversations')) return Response.json({ conversations: [
      { id: ownerId + onebot.selfId, uid: '12345678', type: 'private', name: '本人' }
    ] });
    const body = JSON.parse(opts.body);
    requests.push(body);
    const message = requests.length === 1
      ? { role: 'assistant', content: null, tool_calls: [{ id: 'write1', type: 'function', function: { name: write, arguments: JSON.stringify({ text: '今天收到一朵花' }) } }] }
      : { role: 'assistant', content: '' };
    return Response.json({ model: 'test-model', choices: [{ message, finish_reason: message.tool_calls ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 2 } });
  });
  store.appendIncoming(batchKey, { mid: 'a1', senderId: ownerId, senderName: '本人', text: '帮我记一篇日记' });
  await orch.wake(batchKey);
  assert.ok(requests.length >= 2, 'model receives a tool result');
  const payload = requests[0];
  for (const id of [draw, write, read, mail, change]) {
    assert.ok(payload.messages[0].content.includes(id), id);
    assert.ok(payload.tools.some(t => t.function.name === id), id);
  }
  const profile = payload.tools.find(t => t.function.name === change).function;
  assert.deepEqual(Object.keys(profile.parameters.properties).sort(), ['avatarSvg', 'imageId']);
  assert.ok(getTool(change).parameters.properties.name, 'shared tool registry remains unchanged');
  const forbidden = /fake-pass|bot@example|me@example|send_poke|read_forward|atUserId|replyToMessageId|qq-self__|不要再调用其它工具/;
  assert.equal(JSON.stringify(payload).match(forbidden)?.[0], undefined);
  assert.ok(requests[1].messages.some(m => m.role === 'tool' && m.content.includes('已写入')));
  const journal = skillManager.getCapabilityProviders('journal.page')[0];
  assert.equal((await journal.fn({ onebot, offset: 0 })).entry.text, '今天收到一朵花');
  const contact = 'private:' + 'c'.repeat(24);
  for (let i = 1; i <= 3; i++) {
    const entry = store.appendIncoming(contact, { mid: String(i), senderId: 'c'.repeat(24), text: '哈哈' });
    orch.paused = true;
    orch.onIncoming(contact, entry);
  }
  assert.equal(store.unreadCount(contact), 2);
});
