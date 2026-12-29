import crypto from 'node:crypto';
import fs from 'node:fs';
import { incomingEvent } from './messages.js';

const EventPollInterval = 30000;
const EventPollPageLimit = 20;
const EventDeduplicationWindow = 10 * 60 * 1000;

// 实时推送与重连补收共用一份去重状态和处理中的 Promise。游标文件格式保持兼容。
export class FioraEvents {
  #client;
  #eventPollTimer;
  #eventPollAbort;
  #eventCursor;
  #eventScope;
  #recentEvents = new Map();
  #pendingEvents = new Map();
  #checkpointWrite = Promise.resolve();

  constructor(client) { this.#client = client; }

  flush() { return this.#checkpointWrite; }

  stop() {
    clearTimeout(this.#eventPollTimer);
    this.#eventPollTimer = undefined;
    this.#eventPollAbort?.abort();
    this.#eventPollAbort = undefined;
  }

  #loadEventCursor() {
    const scope = crypto.createHash('sha256').update(JSON.stringify([this.#client.siteUrl, this.#client.apiKey, this.#client.selfId])).digest('hex');
    if (scope === this.#eventScope) return;
    this.#eventScope = scope;
    this.#eventCursor = undefined;
    this.#recentEvents.clear();
    if (!this.#client.eventCheckpointFile) return;
    try {
      const record = JSON.parse(fs.readFileSync(this.#client.eventCheckpointFile, 'utf8'));
      if (record.scope === scope && typeof record.cursor === 'string' && record.cursor.length <= 1024) {
        this.#eventCursor = record.cursor;
      }
    } catch (error) {
      if (error.code !== 'ENOENT') this.#client.log(`[Fiora] 无法读取上次的消息游标: ${error.message}`);
    }
  }

  #saveEventCursor() {
    if (!this.#client.eventCheckpointFile) return;
    const file = this.#client.eventCheckpointFile;
    const record = JSON.stringify({ scope: this.#eventScope, cursor: this.#eventCursor || null });
    this.#checkpointWrite = this.#checkpointWrite.then(async () => {
      const temporary = `${file}.${process.pid}.tmp`;
      await fs.promises.writeFile(temporary, record, { mode: 0o600 });
      await fs.promises.rename(temporary, file);
    }).catch(error => this.#client.log(`[Fiora] 无法保存消息游标: ${error.message}`));
  }

  start(socket) {
    if (this.#eventPollAbort || this.#client.socket !== socket) return;
    this.#loadEventCursor();
    const controller = new AbortController();
    this.#eventPollAbort = controller;
    const { signal } = controller;
    const poll = async () => {
      let delay = EventPollInterval;
      let pollAgain = true;
      const previousCursor = this.#eventCursor;
      try {
        for (let page = 0; page < EventPollPageLimit; page++) {
          const url = new URL('/api/bot/v1/events', this.#client.siteUrl);
          url.searchParams.set('limit', '100');
          const cursor = this.#eventCursor;
          if (cursor) url.searchParams.set('cursor', cursor);
          const response = await fetch(url, {
            headers: { Authorization: `Bearer ${this.#client.apiKey}` },
            signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
            redirect: 'error',
          });
          if (signal.aborted) return;
          if (response.status === 404) {
            pollAgain = false;
            this.#client.log('[Fiora] 当前服务端不支持断线补收，将继续接收实时消息');
            break;
          }
          // 部分 Fiora 版本将过期游标归为 403。其他 403 可能是撤权，不能丢掉检查点。
          const expired = cursor && response.status === 403
            && (await response.json().catch(() => null))?.error === '游标已失效，请重新同步';
          if (signal.aborted) return;
          if (cursor && (expired || [400, 409].includes(response.status))) {
            this.#client.log('[Fiora] 消息恢复游标已失效，断线缺口可能无法补齐，将从当前时间继续');
            this.#eventCursor = undefined;
            continue;
          }
          if (response.status === 429) {
            const seconds = Number(response.headers.get('retry-after'));
            delay = Number.isFinite(seconds) && seconds > 0 ? Math.max(delay, seconds * 1000) : 60000;
            break;
          }
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          const result = await response.json();
          if (signal.aborted) return;
          if (!Array.isArray(result?.events) || typeof result.cursor !== 'string' || !result.cursor
            || typeof result.hasMore !== 'boolean' || (result.hasMore && result.cursor === cursor)) {
            throw new Error('消息恢复响应无效');
          }
          this.#pruneRecentEvents();
          for (const event of result.events) {
            if (signal.aborted) return;
            if (event?.type === 'message.created') await this.accept(event.message, true);
          }
          if (signal.aborted) return;
          this.#eventCursor = result.cursor;
          if (!result.hasMore) break;
        }
      } catch (error) {
        if (!signal.aborted) this.#client.log(`[Fiora] 补收消息失败: ${error.message}`);
      } finally {
        if (this.#eventPollAbort === controller && this.#eventCursor !== previousCursor) this.#saveEventCursor();
        if (!signal.aborted && pollAgain) {
          this.#eventPollTimer = setTimeout(poll, delay);
          this.#eventPollTimer.unref?.();
        }
      }
    };
    void poll();
  }

  #pruneRecentEvents(now = Date.now()) {
    for (const [id, seenAt] of this.#recentEvents) {
      if (now - seenAt <= EventDeduplicationWindow) break;
      this.#recentEvents.delete(id);
    }
  }

  async accept(msg, recovered = false) {
    if (!msg || !msg.id || !msg.conversationId || msg.deleted) return;
    // Filter out our own messages
    if (msg.user?.id && String(msg.user.id) === String(this.#client.selfId)) return;
    const receivedAt = Date.now();
    this.#pruneRecentEvents(receivedAt);
    const messageId = `${this.#eventScope}:${msg.id}`;
    if (this.#recentEvents.has(messageId)) return;
    if (this.#pendingEvents.has(messageId)) return this.#pendingEvents.get(messageId);

    const event = incomingEvent(this.#client, msg, recovered, this.#client.mentionAliases());

    const processing = Promise.resolve().then(() => this.#client.onEvent(event)).then(() => {
      this.#recentEvents.set(messageId, Date.now());
    }).finally(() => this.#pendingEvents.delete(messageId));
    this.#pendingEvents.set(messageId, processing);
    return processing;
  }
}
