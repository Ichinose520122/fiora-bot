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
