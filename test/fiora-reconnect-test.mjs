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
