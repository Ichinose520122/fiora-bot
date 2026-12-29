import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeOwnerIds, resolveOwnerMode } from '../plugins/owner-identity/index.js';
import { FioraClient } from '../src/fiora-client.js';
import { buildToolDefs } from '../src/tools.js';
import { SendQueue } from '../src/sender.js';

test('owner mode compares protocol account IDs and preserves legacy QQ owners', () => {
  const owner = '507f1f77bcf86cd799439011';
  const conf = { ids: [owner.toUpperCase(), owner, '12345678', 'nickname'] };
  assert.deepEqual(normalizeOwnerIds(conf.ids), [owner, '12345678']);
  const mode = (senderId, kind, extra = {}) => resolveOwnerMode({
    conf, kind, triggerEntries: [{ senderId, ...extra }],
  });
  assert.equal(mode(owner, 'private'), true);
  assert.equal(mode('12345678', 'private'), true);
  assert.equal(mode(owner, 'group'), false);
  assert.equal(mode(owner, 'group', { atMe: true }), true);
  assert.equal(mode('someone', 'private', { senderName: owner, text: owner }), false);
});

test('unsupported Fiora actions fail before transmitting any part', async () => {
  const client = new FioraClient({});
  let sent = 0;
  client.sendRaw = client.uploadImage = async () => { sent++; };
  await assert.rejects(client.call('group_poke'), /不支持/);
  await assert.rejects(client.sendPoke('group', 'room', 'peer'), /不支持/);
  await assert.rejects(client.sendImage('group', 'room', 'image', { atUserId: 'peer' }), /不支持/);
  await assert.rejects(client.sendGroupMsg('room', [
    { type: 'text', data: { text: 'before' } }, { type: 'reply', data: { id: 'message' } },
  ]), /不支持/);
  await assert.rejects(SendQueue.prototype.sendTextBatch.call({ onebot: client },
    'group:room', ['first', 'second'], { replyToMessageId: 'message' }), /不支持/);
  assert.equal(sent, 0);
});

test('Fiora tool schema omits unavailable actions while OneBot retains them', () => {
  const fiora = buildToolDefs('fiora');
  assert.equal(fiora.some(t => t.id === 'send_poke'), false);
  for (const id of ['send_message', 'send_image', 'send_sticker']) {
    const props = fiora.find(t => t.id === id).parameters.properties;
    assert.equal('replyToMessageId' in props || 'atUserId' in props, false);
  }
  const qq = buildToolDefs('onebot');
  assert.ok(qq.some(t => t.id === 'send_poke'));
  assert.ok(qq.find(t => t.id === 'send_message').parameters.properties.atUserId);
});

test('platform tools, default prompt, hidden QQ skills and runtime capabilities agree', async () => {
  const { buildSystemPrompt } = await import('../src/prompt.js');
  const { getToolAvailability } = await import('../src/tool-registry.js');
  const skillContext = { platform: 'fiora', kind: 'group', platformCapabilities: { send: { image: false } } };
  const defs = buildToolDefs('fiora', skillContext.platformCapabilities);
  for (const id of ['read_forward', 'send_poke', 'send_image', 'send_sticker']) {
    assert.ok(!defs.some(d => d.id === id));
    assert.equal(getToolAvailability(id, { runtimeContext: skillContext }).enabled, false);
  }
  assert.doesNotMatch(buildSystemPrompt({ skillContext }), /read_forward|send_poke|replyToMessageId|atUserId/);
  assert.match(buildSystemPrompt({ skillContext: { platform: 'onebot' } }), /read_forward/);
});

test('Fiora group wake does not issue numeric QQ mute lookups', async t => {
  const { Orchestrator } = await import('../src/orchestrator.js');
  const { getConfig, setRuntimeConfig } = await import('../src/config.js');
  const before = getConfig();
  t.after(() => setRuntimeConfig(before));
  setRuntimeConfig({ ...before, api: { model: 'stub' }, maxConcurrentRuns: 1 });
  const client = new FioraClient({});
  client.selfId = 'a'.repeat(24);
  const calls = t.mock.method(client, 'call', async () => ({}));
  const orch = new Orchestrator({ onebot: client });
  orch.runningChats.add('occupied');
  await orch.wake('group:' + 'c'.repeat(24), { proactive: true, idleFish: true });
  assert.equal(calls.mock.callCount(), 0);
});

test('Fiora image upload rejects oversize buffers before transfer', async () => {
  const client = new FioraClient({});
  await assert.rejects(client.uploadImage(Buffer.alloc(15 * 1024 * 1024 + 1)), /15 MiB/);
});

test('Fiora image dimensions reach sticker detection without treating ordinary photos as stickers', async () => {
  const { incomingEvent } = await import('../src/platforms/fiora/messages.js');
  const { extractMediaFromSegments } = await import('../src/onebot.js');
  const { internals } = await import('../plugins/sticker-memory/index.js');
  const client = new FioraClient({ url: 'https://chat.example.test' });
  for (const [query, expected] of [['?width=240&height=240', true], ['?width=2048&height=1024', false], ['', false]]) {
    const event = incomingEvent(client, { conversationId: 'room', type: 'image', content: '/ImageMessage/1.png' + query });
    assert.equal(internals.isLikelySticker(extractMediaFromSegments(event.message)[0]), expected);
  }
});
