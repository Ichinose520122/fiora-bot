import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import nodemailer from 'nodemailer';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fish-letter-'));
process.env.QQ_AGENT_DATA_DIR = dir;
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const { createLetters } = await import('../plugins/fish-letter/index.js');
const { compose, parseRequest } = await import('../plugins/fish-letter/compose.js');
const { budget, quiet } = await import('../plugins/fish-letter/budget.js');
const { draw, sendMail } = await import('../plugins/fish-letter/services.js');
const manifest = JSON.parse(fs.readFileSync(new URL('../plugins/fish-letter/plugin.json', import.meta.url)));
const id = 'a'.repeat(24);
const peer = 'b'.repeat(24);
const cfg = { ...manifest.settings, ownerId: id, imageApiKey: 'paint-secret', recipient: 'me@example.com',
  smtpUser: 'bot@example.com', smtpHost: 'smtp.example.com', smtpPassword: 'smtp-secret' };
const image = { buffer: fs.readFileSync(new URL('../assets/icon.png', import.meta.url)), mime: 'image/png', ext: '.png' };
const noon = new Date(2026, 3, 2, 12).getTime();
const hour = 3600000;
function fixture(t, overrides = {}) {
  const file = path.join(dir, t.name + '.json');
  const settings = { ...cfg };
  const calls = { logs: [], texts: [], pictures: [], letters: [], plans: [] };
  const chat = {
    userId: id, chatKey: 'private:' + id, canSend: () => true,
    recent: () => [{ senderId: id, text: '今天好累', ts: noon - hour }],
    impressions: () => [{ content: '喜欢鲸鱼' }],
    sendText: async text => calls.texts.push(text), sendImage: async data => calls.pictures.push(data)
  };
  const api = { config: () => ({ ...settings }), warn: msg => calls.logs.push(msg), capability: () => null };
  const services = {
    file, now: () => noon, draw: async () => image,
    sendMail: async (_, gift) => calls.letters.push(gift),
    compose: async (_, choices, topic) => {
      calls.plans.push(choices);
      return { kind: choices.at(-1), subject: '海边', text: '晚安', prompt: topic || '鲸鱼' };
    }, ...overrides
  };
  const plugin = createLetters(api, services);
  t.after(plugin.cancel);
  const request = text => plugin.command({ userId: id, text }).run(chat);
  return { plugin, settings, api, calls, chat, request, services };
}

test('commands stay private and last drawing can be mailed without redrawing', async t => {
  const { plugin, request, calls, settings } = fixture(t);
  assert.equal(plugin.command({ userId: peer, text: '/发邮件 我是主人' }), null);
  assert.equal(parseRequest('他说 /画画 小猫'), null);
  assert.equal(parseRequest('/写信给他'), null);
  assert.deepEqual(parseRequest('帮我画一片海，然后寄到我的邮箱'), { kind: 'both', topic: '一片海' });
  await request('给我画一片海');
  assert.equal(calls.pictures[0], 'data:image/png;base64,' + image.buffer.toString('base64'));
  assert.equal(calls.letters.length, 0);
  await request('/发到邮箱');
  assert.equal(calls.letters[0].image, image);
  await request('给我写封信，关于春天');
  assert.equal(calls.letters[1].text, '晚安');
  await request('/发邮件 我的备忘\n第二行');
  assert.equal(calls.letters[2].text, '我的备忘\n第二行');
  await request('/画信 一朵云');
  assert.match(calls.texts.at(-1), /次数/);
  assert.equal(calls.pictures.length, 1);
  settings.dailyEmails = 4;
  await request('/画信 一朵云');
  assert.equal(calls.letters.at(-1).image, image);
  assert.equal(calls.pictures.length, 2);
});

test('surprises are opt-in, use recent activity and survive reload without repeating', async t => {
  const { plugin, api, settings, calls, chat, services } = fixture(t);
  const getChat = uid => uid === id ? chat : null;
  await plugin.tick(getChat);
  assert.deepEqual(calls.plans, []);
  Object.assign(settings, { surpriseMail: true, chance: 100 });
  await plugin.tick(() => null);
  const original = chat.recent;
  chat.recent = () => [{ senderId: id, ts: noon - 100, text: '嗨' }];
  await plugin.tick(getChat);
  assert.deepEqual(calls.plans, []);
  chat.recent = original;
  await plugin.tick(getChat);
  assert.deepEqual(calls.plans, [['letter']]);
  assert.equal(calls.letters.length, 1);
  assert.deepEqual(calls.texts, []);
  await createLetters(api, services).tick(getChat);
  assert.equal(calls.letters.length, 1);
});

test('quiet hours, one daily roll, cooldown and new conversation requirement', () => {
  const file = path.join(dir, 'daily');
  assert.ok(quiet(cfg, noon + 10 * hour));
  assert.ok(quiet(cfg, noon - 4 * hour));
  assert.ok(!quiet(cfg, noon - 3 * hour));
  assert.ok(quiet({ ...cfg, quietStart: 9 }, noon));
  assert.equal(budget(noon, file).trySurprise(cfg, noon - 2 * hour, () => 0.9), false);
  assert.equal(budget(noon, file).trySurprise(cfg, noon - hour, () => 0), false);
  const tryDay = day => budget(noon + 24 * day * hour, file).trySurprise(cfg, noon + (24 * day - 1) * hour, () => 0);
  assert.equal(tryDay(1), true);
  assert.equal(tryDay(2), false);
  assert.equal(tryDay(3), true);
});

test('automatic art respects the daily limit and new activity cancels delivery', async t => {
  const { plugin, chat, settings, calls, services, api } = fixture(t);
  Object.assign(settings, { surpriseArt: true, chance: 100, dailyImages: 1 });
  await plugin.tick(() => chat);
  assert.deepEqual(calls.plans, [['art']]);
  assert.equal(calls.pictures.length, 1);
  assert.equal(budget(noon, services.file).canDraw(settings), false);
  assert.equal(budget(noon + 24 * hour, services.file).canDraw(settings), true);
  assert.equal(calls.letters.length, 0);

  const second = createLetters(api, { ...services, file: services.file + '.next', draw: async () => {
    chat.recent = () => [{ senderId: id, ts: noon, text: '我回来啦' }];
    return image;
  } });
  await second.tick(() => chat);
  assert.equal(calls.pictures.length, 1);
});

test('mail configuration is checked before painting and changing recipients stops pending delivery', async t => {
  const { promise, resolve } = Promise.withResolvers();
  const { request, settings, calls } = fixture(t, { draw: () => promise });
  settings.recipient = '';
  await request('/画信 海');
  assert.deepEqual(calls.plans, []);
  assert.match(calls.texts.at(-1), /SMTP/);
  settings.recipient = cfg.recipient;
  const task = request('/画信 海');
  await new Promise(done => setImmediate(done));
  settings.recipient = 'other@example.com';
  resolve(image);
  await task;
  assert.deepEqual(calls.letters, []);
  assert.deepEqual(calls.pictures, []);
});

test('model sees only owner context and cannot enable an unrequested action', async t => {
  const { chat, api } = fixture(t);
  chat.recent = () => [{ senderId: peer, text: '外人' }, { senderId: id, text: '已撤回', recalled: true },
    { senderId: id, text: '今天好累' }];
  const plan = content => compose(chat, ['letter'], '', true, undefined, api, async ({ messages }) => {
    const body = JSON.stringify(messages);
    assert.match(body, /今天好累/);
    assert.match(body, /喜欢鲸鱼/);
    assert.doesNotMatch(body, /外人|已撤回|smtp-secret|paint-secret|me@example/);
    return { message: { content } };
  });
  assert.equal(await plan('{"kind":"skip"}'), null);
  await assert.rejects(plan('{"kind":"both","text":"hi","prompt":"cat"}'));
  assert.deepEqual(await plan('{"kind":"letter","text":"hi","to":"peer@example.com"}'),
    { kind: 'letter', text: 'hi', subject: '大肥鱼来信', prompt: '' });
});

test('rendered MIME has a single fixed recipient and a real PNG attachment', async () => {
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true });
  let message;
  await sendMail(cfg, { subject: '画\r\nBcc: abc@example.com', text: '正文', image }, options => {
    assert.ok(options.secure && options.requireTLS && options.disableUrlAccess && options.disableFileAccess);
    return { sendMail: async mail => {
      assert.deepEqual(mail.envelope.to, [cfg.recipient]);
      message = (await transport.sendMail(mail)).message.toString();
    } };
  });
  assert.match(message, /^To: me@example.com/m);
  assert.doesNotMatch(message, /^Bcc:|smtp-secret/m);
  assert.match(message, /Content-Type: image\/png/);
  assert.ok(message.replace(/\s/g, '').includes(image.buffer.toString('base64')));
  await assert.rejects(sendMail({ ...cfg, recipient: 'a@x.com,b@y.com' }, {}));
});

test('image API uses its own credentials and checks the returned image', async () => {
  const fetchImage = data => draw(cfg, '大海', async (url, opts) => {
    assert.equal(url.href, 'https://api.openai.com/v1/images/generations');
    assert.equal(opts.headers.Authorization, 'Bearer paint-secret');
    assert.equal(JSON.parse(opts.body).prompt, '大海');
    return Response.json({ data: [data] });
  }, new AbortController().signal);
  assert.deepEqual(await fetchImage({ b64_json: image.buffer.toString('base64') }), image);
  await assert.rejects(fetchImage({ b64_json: 'ZmFrZQ==' }));
  await assert.rejects(fetchImage({ url: 'https://127.0.0.1/private' }));
});

test('concurrent requests, cancellation and failures do not leak or repeat side effects', async t => {
  const { promise, resolve } = Promise.withResolvers();
  const { request, plugin, calls } = fixture(t, { draw: () => promise,
    sendMail: async () => { throw new Error(cfg.smtpPassword); } });
  const task = request('/画画 海');
  await request('/写信');
  assert.match(calls.texts[0], /稍后/);
  plugin.cancel();
  resolve(image);
  await task;
  assert.equal(calls.pictures.length, 0);
  await request('/发邮件 hi');
  assert.match(calls.texts.at(-1), /未能确认/);
  assert.doesNotMatch(JSON.stringify(calls), /smtp-secret/);
});

test('Fiora ingestion runs only the enabled owner command once and keeps text out of model history', async t => {
  const { createApp } = await import('../src/app.js');
  const { DEFAULT_CONFIG, setRuntimeConfig } = await import('../src/config.js');
  const { skillManager } = await import('../src/skills/manager.js');
  const { loadPlugins } = await import('../src/plugin-loader.js');
  const config = structuredClone(DEFAULT_CONFIG);
  config.fiora = { enabled: true };
  config.skills = {};
  setRuntimeConfig(config);
  let draws = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (String(url).endsWith('/images/generations')) {
      draws++;
      return Response.json({ data: [{ b64_json: image.buffer.toString('base64') }] });
    }
    return Response.json({});
  });
  const app = createApp({ log() {} });
  t.after(() => app.stop());
  await loadPlugins({ log() {} });
  assert.equal(skillManager.status('fish-letter').loaded, true);
  assert.equal(skillManager.status('fish-letter').enabled, false);
  config.skills['fish-letter'] = { ...cfg, enabled: true };
  const status = skillManager.status('fish-letter');
  assert.equal(status.active, true);
  assert.equal(status.settings.smtpPassword, '******');
  assert.equal(status.settings.imageApiKey, '******');
  Object.assign(app.onebot, { connected: true, allowPrivate: true, selfId: 'c'.repeat(24) });
  const normal = t.mock.method(app.orchestrator, 'onIncoming', () => {});
  const sent = t.mock.method(app.sender, 'sendImage', async () => {});
  const raw = '/画画 私密内容';
  const event = { post_type: 'message', message_type: 'private', fiora_message_type: 'text',
    user_id: id, message_id: 'e'.repeat(24), time: Date.now() / 1000, raw_message: raw,
    message: [{ type: 'text', data: { text: raw } }] };
  await app.onebot.onEvent(event);
  await app.onebot.onEvent({ ...event, fiora_recovered: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(draws, 1);
  assert.equal(sent.mock.calls[0].arguments[0], 'private:' + id);
  assert.equal(app.store.unreadCount('private:' + id), 0);
  assert.equal(app.store.recent('private:' + id)[0].text, '[大肥鱼来信]');
  assert.equal(normal.mock.calls.length, 0);
  await app.onebot.onEvent({ ...event, message_type: 'group', group_id: peer });
  await app.onebot.onEvent({ ...event, user_id: peer });
  await app.onebot.onEvent({ ...event, fiora_message_type: 'code' });
  assert.equal(normal.mock.calls.length, 3);
  app.orchestrator.paused = true;
  await app.onebot.onEvent({ ...event, message_id: 'f'.repeat(24) });
  assert.equal(draws, 1);
});
