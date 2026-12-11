import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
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
