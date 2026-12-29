import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocketServer } from 'ws';
import { FioraClient } from '../src/fiora-client.js';

async function fixture(t, automaticReady = true, handleRequest = (_req, res) => res.writeHead(404).end()) {
  const server = http.createServer(handleRequest);
  const wss = new WebSocketServer({ server });
  const events = [];
  const logs = [];
  const client = new FioraClient({ url: '', apiKey: 'test', log: (message) => logs.push(message), onEvent: (event) => events.push(event) });
  const ready = (ws) => ws.send(JSON.stringify({ type: 'ready', user: { id: 'b'.repeat(24), name: 'Bot' }, scope: { allowedGroupIds: [] } }));
  if (automaticReady) wss.on('connection', ready);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  client.siteUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await client.close();
    for (const ws of wss.clients) ws.terminate();
    await new Promise((resolve) => server.close(resolve));
    wss.close();
  });
  return { wss, client, events, ready, logs };
}

test('connection becomes ready only after the server confirms identity', async (t) => {
  const { wss, client, ready } = await fixture(t, false);
  client.lastConnectError = 'previous connection closed';
  const connection = once(wss, 'connection');
  const connected = client.connect();
  const [ws] = await connection;
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(client.connected, false);
  ready(ws);
  assert.equal(await connected, true);
  assert.equal(client.selfId, 'b'.repeat(24));
  assert.equal(client.lastConnectError, '');
});

const incoming = (id, { deleted = false, sender = 'a'.repeat(24) } = {}) => ({
  type: 'message.created', message: {
    id, type: 'text', content: id, conversationId: 'c'.repeat(24), user: { id: sender, name: 'Sender' }, deleted,
  },
});

async function until(condition) {
  const deadline = Date.now() + 3000;
  while (!condition() && Date.now() < deadline) await delay(10);
  assert.ok(condition(), 'condition was not reached');
}

test('file notices preserve Fiora filenames and legacy names', async (t) => {
  const { client, wss, events } = await fixture(t);
  await client.connect();
  for (const [key, name] of [['filename', 'notes.pdf'], ['name', 'legacy.txt']]) {
    const event = incoming(key);
    event.message.type = 'file';
    event.message.content = JSON.stringify({ [key]: name, size: 12 });
    [...wss.clients][0].send(JSON.stringify(event));
  }
  await until(() => events.length === 2);
  assert.deepEqual(events.map(event => event.message[0].data.name), ['notes.pdf', 'legacy.txt']);
});

test('reconnection follows cursor pages and deduplicates live and overlapping events', async (t) => {
  const cursors = [];
  const { client, wss, events } = await fixture(t, true, (req, res) => {
    const cursor = new URL(req.url, 'http://localhost').searchParams.get('cursor');
    cursors.push(cursor);
    if (cursor === 'first+/=') {
      for (const socket of wss.clients) if (socket.readyState === 1) socket.send(JSON.stringify(incoming('live')));
    }
    const result = cursor === null ? { cursor: 'first+/=', events: [], hasMore: false }
      : cursor === 'first+/=' ? { cursor: 'page2', events: [incoming('before'), incoming('missed'), incoming('live')], hasMore: true }
      : { cursor: 'caught-up', events: [incoming('missed'), incoming('second'), incoming('deleted', { deleted: true }),
        incoming('self', { sender: 'b'.repeat(24) })], hasMore: false };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(result));
  });
  await client.connect();
  await until(() => cursors.length === 1);
  [...wss.clients][0].send(JSON.stringify(incoming('before')));
  await until(() => events.length === 1);
  await client.reconnect();
  await until(() => events.length >= 4);
  assert.deepEqual(cursors, [null, 'first+/=', 'page2']);
  assert.deepEqual(events.map(event => event.message_id).sort(), ['before', 'live', 'missed', 'second']);
});

test('an expired cursor records the gap and requests a new starting point', async (t) => {
  const cursors = [];
  const { client, wss, events, logs } = await fixture(t, true, (req, res) => {
    const cursor = new URL(req.url, 'http://localhost').searchParams.get('cursor');
    cursors.push(cursor);
    if (cursor) return res.writeHead(409).end();
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ cursor: 'start', events: [], hasMore: false }));
  });
  await client.connect();
  await until(() => cursors.length === 1);
  [...wss.clients][0].send(JSON.stringify(incoming('before')));
  await until(() => events.length === 1);
  await client.reconnect();
  await until(() => cursors.length === 3);
  assert.deepEqual(cursors, [null, 'start', null]);
  assert.ok(logs.some(message => message.includes('断线缺口')));
  assert.deepEqual(events.map(event => event.message_id), ['before']);
});

test('a fresh process resumes a saved cursor and does not advance past a failed ingest', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fiora-bot-cursor-'));
  const checkpoint = path.join(directory, 'cursor.json');
  const cursors = [];
  const { client } = await fixture(t, true, (req, res) => {
    const cursor = new URL(req.url, 'http://localhost').searchParams.get('cursor');
    cursors.push(cursor);
    const result = cursor ? { cursor: 'processed', events: [incoming('stored-message')], hasMore: false }
      : { cursor: 'baseline', events: [], hasMore: false };
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(result));
  });
  const savedCursor = () => {
    try { return JSON.parse(fs.readFileSync(checkpoint, 'utf8')).cursor; } catch { return null; }
  };
  client.eventCheckpointFile = checkpoint;
  await client.connect();
  await until(() => savedCursor() === 'baseline');
  await client.close();

  let processingFails = true;
  const logs = [];
  const received = [];
  const restarted = new FioraClient({ url: client.siteUrl, apiKey: 'test', eventCheckpointFile: checkpoint,
    log: (message) => logs.push(message), onEvent: async event => {
      if (processingFails) throw new Error('storage unavailable');
      received.push(event.message_id);
    } });
  t.after(async () => { await restarted.close(); fs.unlinkSync(checkpoint); fs.rmdirSync(directory); });
  await restarted.connect();
  await until(() => logs.some(message => message.includes('storage unavailable')));
  assert.equal(savedCursor(), 'baseline');
  processingFails = false;
  await restarted.reconnect();
  await until(() => savedCursor() === 'processed');
  assert.deepEqual(cursors, [null, 'baseline', 'baseline']);
  assert.deepEqual(received, ['stored-message']);
});

test('late events from an old socket do not disconnect or overwrite a new connection', async (t) => {
  const { client, events } = await fixture(t);
  await client.connect();
  const oldSocket = client.socket;
  const ready = new Promise((resolve) => {
    const unsubscribe = client.onStatus((status) => { if (status.connected) { unsubscribe(); resolve(); } });
  });
  await client.reconnect();
  await ready;
  const currentSocket = client.socket;
  oldSocket.emit('close', 1006, Buffer.from('late close'));
  oldSocket.emit('message', Buffer.from(JSON.stringify({ type: 'ready', user: { id: 'stale' }, scope: {} })));
  assert.equal(client.connected, true);
  assert.equal(client.socket, currentSocket);
  assert.equal(client.selfId, 'b'.repeat(24));
  assert.equal(events.length, 0);
});

test('legacy pong refreshes group scope and invalidates cached conversations without reconnect', async t => {
  const group = 'd'.repeat(24);
  let scope = { allowedGroupIds: [group], allowPrivate: true, allowProfile: true };
  const { client, wss } = await fixture(t, true, (req, res) => {
    if (req.url !== '/api/bot/v1/identity') return res.writeHead(404).end();
    assert.equal(req.headers.authorization, 'Bearer test');
    res.end(JSON.stringify({ user: { id: 'b'.repeat(24) }, scope, capabilities: { send: { image: false } } }));
  });
  await client.connect();
  const ws = [...wss.clients][0];
  client.conversationCache = [{ id: 'old' }];
  ws.send(JSON.stringify({ type: 'pong', allowPrivate: true, allowProfile: true }));
  await until(() => client.allowedGroupIds.includes(group));
  assert.equal(client.conversationCache, null);
  assert.equal(client.capabilities.send.image, false);
  scope = { allowedGroupIds: [], allowPrivate: false, allowProfile: false };
  ws.send(JSON.stringify({ type: 'pong', allowPrivate: false, allowProfile: false }));
  await until(() => client.allowedGroupIds.length === 0);
  assert.equal(client.allowProfile, false);
  assert.equal(client.allowPrivate, false);
  assert.equal(client.connected, true);
});

test('Fiora mentions preserve original text exactly and reject alias prefixes and embedded addresses', async t => {
  const { segmentsToText } = await import('../src/onebot.js');
  const { client, wss, events } = await fixture(t);
  await client.connect();
  const ws = [...wss.clients][0];
  const samples = ['@大肥鱼 你好', '@大肥鱼干 你好', '@Bot，写日记', 'fish@Bot.com', '@小鲸鱼', '@Bot123'];
  for (const text of samples) ws.send(JSON.stringify(incoming(text)));
  await until(() => events.length === samples.length);
  for (const [i, event] of events.entries()) {
    const marks = [];
    const rendered = await segmentsToText(event.message, { onebot: client,
      resolveAtName: () => assert.fail('inline mentions need no directory lookup'), onAt: m => marks.push(m) });
    assert.equal(rendered, samples[i]);
    assert.equal(marks.some(m => m.qq === client.selfId), i % 2 === 0);
  }
});

for (const expired of [true, false]) {
  test('HTTP 403 ' + (expired ? 'resets only the explicit expired cursor' : 'preserves the cursor on denied access'), async t => {
    const cursors = [];
    const { client, logs } = await fixture(t, true, (req, res) => {
      const cursor = new URL(req.url, 'http://localhost').searchParams.get('cursor');
      cursors.push(cursor);
      res.setHeader('Content-Type', 'application/json');
      if (cursors.length === 2) return res.writeHead(403).end(JSON.stringify({ error: expired ? '游标已失效，请重新同步' : '群聊未授权' }));
      res.end(JSON.stringify({ cursor: cursors.length === 1 ? 'old' : 'renewed', events: [], hasMore: false }));
    });
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fiora-403-'));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    client.eventCheckpointFile = path.join(directory, 'cursor.json');
    await client.connect();
    await until(() => fs.existsSync(client.eventCheckpointFile));
    await client.reconnect();
    await until(() => expired ? cursors.length === 3 : logs.some(l => l.includes('HTTP 403')));
    if (!expired) await client.reconnect();
    await until(() => cursors.length === 3);
    await until(() => JSON.parse(fs.readFileSync(client.eventCheckpointFile, 'utf8')).cursor === 'renewed');
    assert.deepEqual(cursors, [null, 'old', expired ? null : 'old']);
    assert.equal(logs.some(l => l.includes('断线缺口')), expired);
  });
}
