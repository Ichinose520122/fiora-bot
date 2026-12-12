import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

test('recovery after restart respects local deletion, clearing and history limits', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fiora-replay-'));
  process.env.QQ_AGENT_DATA_DIR = directory;
  const { ChatStore } = await import('../src/store.js');
  const room = 'group:' + 'a'.repeat(24);
  const file = path.join(directory, 'messages', room.replace(':', '_') + '.json');
  t.after(() => {
    fs.unlinkSync(file);
    fs.rmdirSync(path.dirname(file));
    fs.rmdirSync(directory);
  });
  const store = new ChatStore(2);
  const ids = ['b', 'c', 'd'].map(letter => letter.repeat(24));
  const entries = ids.map(mid => store.appendIncoming(room, { mid, text: 'deleted-payload' }));
  assert.equal(new ChatStore().hasRecentIncoming(room, ids[0]), true);
  assert.equal(store.removeByLocalIds(room, [entries[1].id]), 1);
  assert.equal(store.clearChat(room), 1);
  const restarted = new ChatStore();
  assert.equal(restarted.getChatMeta(room).total, 0);
  for (const id of ids) assert.equal(restarted.hasRecentIncoming(room, id), true);
  assert.equal(restarted.hasRecentIncoming(room, 'e'.repeat(24)), false);
  assert.ok(!fs.readFileSync(file, 'utf8').includes('deleted-payload'));
  const later = Date.now() + 11 * 60 * 1000;
  t.mock.method(Date, 'now', () => later);
  assert.equal(restarted.hasRecentIncoming(room, ids[1]), false);
  restarted.appendSelf(room, { text: 'later' });
  assert.ok(!fs.readFileSync(file, 'utf8').includes(ids[1]));
});
