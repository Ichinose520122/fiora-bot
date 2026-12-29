import { fullUrl } from './platforms/fiora/messages.js';
import { DeliveryWindow, requestError } from './platforms/fiora/delivery.js';
import { prepareImage } from './platforms/fiora/media.js';
import { FioraDirectory } from './platforms/fiora/directory.js';
import WebSocket from 'ws';
import crypto from 'node:crypto';
import { FioraEvents } from './platforms/fiora/events.js';
import { splitForFiora } from './md-to-plain.js';

export function getFioraRuntimeHeaders(platform = process.platform, env = process.env) {
  return {
    'X-Fiora-Bot-Platform': platform,
    'X-Fiora-Bot-Runtime': env.FIORA_BOT_RUNTIME === 'docker' ? 'docker' : 'native',
  };
}

function getFriendId(userId1, userId2) {
  if (userId1 < userId2) return userId1 + userId2;
  return userId2 + userId1;
}

export class FioraClient extends FioraDirectory {
  constructor({ url, apiKey, onEvent, eventCheckpointFile, mentionAliases = () => [], log = console.log }) {
    super();
    this.platform = 'fiora';
    this.maxTextLength = 2048; // Fiora 按 String.length 校验文本长度（UTF-16 码元）。
    this.siteUrl = String(url || '').replace(/\/+$/, '');
    this.apiKey = String(apiKey || '').trim();
    this.onEvent = onEvent || (() => {});
    this.eventCheckpointFile = eventCheckpointFile;
    this.log = log;
    this.mentionAliases = mentionAliases;
    this.capabilities = {};
    this.delivery = new DeliveryWindow();

    this.socket = null;
    this.connected = false;
    this.everConnected = false;
    this.lastConnectError = '';
    this.selfId = '';
    this.selfNickname = '大肥鱼';
    this.selfInfo = null;
    this.allowedGroupIds = [];
    this.allowPrivate = false;
    this.allowProfile = false;
    this.statusListeners = new Set();
    this.#closedByUs = false;
    this.#reconnectTimer = null;
    this.#pingTimer = null;
    this.#failedAttempts = 0;
    this.#pendingRequests = new Map(); // requestId -> { resolve, reject, timeout }
  }

  #closedByUs;
  #reconnectTimer;
  #pingTimer;
  #failedAttempts;
  #pendingRequests;
  #events = new FioraEvents(this);

  onStatus(fn) {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  #setStatus(connected, error = '') {
    this.connected = connected;
    if (connected) { this.everConnected = true; this.lastConnectError = ''; }
    if (error) this.lastConnectError = error;
    for (const fn of this.statusListeners) {
      try { fn({ connected, everConnected: this.everConnected, error: this.lastConnectError }); } catch {}
    }
  }

  async connect() {
    this.#closedByUs = false;
    if (!this.siteUrl || !this.apiKey) {
      this.log('[Fiora] 未配置 Fiora 站点地址或 API Key（可在控制台 http://127.0.0.1:3220 填写）');
      this.#setStatus(false, '未配置站点地址或 API Key');
      return false;
    }
    return new Promise((resolve) => {
      let resolved = false;
      const onStatus = ({ connected }) => {
        if (connected && !resolved) {
          resolved = true;
          this.statusListeners.delete(onStatus);
          resolve(true);
        }
      };
      this.statusListeners.add(onStatus);
      const timer = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          this.statusListeners.delete(onStatus);
          resolve(false);
        }
      }, 10000);
      timer.unref?.();

      this.#openSocket();
    });
  }

  async close() {
    this.#closedByUs = true;
    this.delivery.cancel();
    for (const request of this.#pendingRequests.values()) {
      clearTimeout(request.timeout);
      request.reject(new Error('Fiora 客户端已关闭'));
    }
    this.#pendingRequests.clear();
    this.#events.stop();
    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    if (this.#pingTimer) clearInterval(this.#pingTimer);
    this.#reconnectTimer = null;
    this.#pingTimer = null;
    const socket = this.socket;
    this.socket = null;
    if (socket) { try { socket.close(); } catch {} }
    this.#setStatus(false);
    await this.#events.flush();
  }

  async reconnect() {
    await this.close();
    this.#closedByUs = false;
    this.#failedAttempts = 0;
    this.#openSocket();
  }

  #openSocket() {
    if (this.#closedByUs) return;
    if (this.socket && [WebSocket.OPEN, WebSocket.CONNECTING].includes(this.socket.readyState)) return;
    if (!this.siteUrl || !this.apiKey) {
      this.log('[Fiora] 未配置 Fiora 站点地址或 API Key');
      this.#setStatus(false, '未配置站点地址或 API Key');
      return;
    }

    let wsUrl;
    try {
      const u = new URL(this.siteUrl);
      const proto = u.protocol === 'https:' ? 'wss:' : 'ws:';
      wsUrl = `${proto}//${u.host}/api/bot/v1/ws`;
    } catch (err) {
      this.log(`[Fiora] 站点地址格式错误: ${this.siteUrl}`);
      this.#setStatus(false, '站点地址格式错误');
      return;
    }

    this.log(`[Fiora] 正在连接 Fiora WebSocket 网关... (${this.siteUrl})`);

    try {
      this.socket = new WebSocket(wsUrl, {
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          ...getFioraRuntimeHeaders(),
        },
      });
    } catch (err) {
      this.#handleDisconnect(err.message);
      return;
    }

    const socket = this.socket;
    socket.on('open', () => {
      if (this.socket !== socket || this.#closedByUs) return;
      this.#failedAttempts = 0;
      this.log('[Fiora] WebSocket 已建立，等待服务器确认身份和在线状态');

      // Start ping heartbeat
      if (this.#pingTimer) clearInterval(this.#pingTimer);
      this.#pingTimer = setInterval(() => {
        if (this.socket === socket && socket.readyState === WebSocket.OPEN) {
          socket.send(JSON.stringify({ type: 'ping' }));
        }
      }, 30000);
      this.#pingTimer.unref?.();
    });

    socket.on('message', (raw) => {
      if (this.socket !== socket || this.#closedByUs) return;
      let data;
      try {
        data = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (!data) return;

      if (data.type === 'ready') {
        this.capabilities = data.capabilities || {};
        this.selfId = data.user?.id || '';
        this.selfNickname = data.user?.name || '大肥鱼';
        this.selfInfo = { user_id: this.selfId, nickname: this.selfNickname, avatar: data.user?.avatar || '' };
        this.allowProfile = !!data.scope?.allowProfile;
        this.allowedGroupIds = data.scope?.allowedGroupIds || [];
        this.allowPrivate = !!data.scope?.allowPrivate;
        this.invalidateDirectory();
        this.#setStatus(true);
        this.#events.start(socket);
        this.log(`[Fiora] 身份初始化完成: ${this.selfNickname} (${this.selfId})，授权群数: ${this.allowedGroupIds.length}`);
        return;
      }

      if (data.type === 'pong') {
        this.#identityGeneration++;
        this.#applyScope(data);
        if (data.capabilities) this.capabilities = data.capabilities;
        // 旧网关的心跳只包含两个布尔值，需通过 v1 身份接口刷新群范围。
        if (!Array.isArray(data.allowedGroupIds)) void this.#refreshIdentity(socket);
        return;
      }

      if (data.type === 'sent' || data.type === 'uploaded') {
        const pending = this.#pendingRequests.get(data.requestId);
        if (pending) {
          clearTimeout(pending.timeout);
          this.#pendingRequests.delete(data.requestId);
          pending.resolve(data);
        }
        return;
      }

      if (data.type === 'error') {
        if (data.requestId) {
          const pending = this.#pendingRequests.get(data.requestId);
          if (pending) {
            clearTimeout(pending.timeout);
            this.#pendingRequests.delete(data.requestId);
            pending.reject(requestError(data.error || '操作失败', data.status, data.retryAfter));
          }
        }
        return;
      }

      if (data.type === 'message.created') {
        this.#events.accept(data.message).catch(error => {
          this.log(`[Fiora] 处理实时消息失败: ${error.message}`);
        });
      }
    });

    socket.on('close', (code, reason) => {
      if (this.socket !== socket || this.#closedByUs) return;
      this.#handleDisconnect(`连接关闭 (${code}: ${reason || '未知'})`);
    });

    socket.on('error', (err) => {
      if (this.socket !== socket || this.#closedByUs) return;
      this.#handleDisconnect(err.message || '网络错误');
    });
  }

  #identityGeneration = 0;

  #applyScope(scope) {
    if (!scope) return;
    const ids = scope.allowedGroupIds;
    const privateChanged = typeof scope.allowPrivate === 'boolean' && this.allowPrivate !== scope.allowPrivate;
    const groupsChanged = Array.isArray(ids) && ids.every(id => typeof id === 'string')
      && (ids.length !== this.allowedGroupIds.length || ids.some(id => !this.allowedGroupIds.includes(id)));
    if (groupsChanged) this.allowedGroupIds = [...ids];
    if (privateChanged) this.allowPrivate = scope.allowPrivate;
    if (typeof scope.allowProfile === 'boolean') this.allowProfile = scope.allowProfile;
    if (privateChanged || groupsChanged) this.invalidateDirectory();
  }

  async #refreshIdentity(socket) {
    const generation = this.#identityGeneration;
    try {
      const res = await fetch(this.siteUrl + '/api/bot/v1/identity', {
        headers: { Authorization: 'Bearer ' + this.apiKey },
        signal: AbortSignal.timeout(8000), redirect: 'error'
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const identity = await res.json();
      if (this.socket !== socket || this.#identityGeneration !== generation || !this.connected) return;
      if (!this.selfId || identity.user?.id !== this.selfId) throw new Error('机器人身份不一致');
      this.#applyScope(identity.scope);
      if (identity.capabilities) this.capabilities = identity.capabilities;
    } catch (error) {
      if (this.socket === socket) this.log('[Fiora] 刷新会话授权失败: ' + error.message);
    }
  }

  #handleDisconnect(reason) {
    this.#events.stop();
    if (this.#pingTimer) clearInterval(this.#pingTimer);
    this.#pingTimer = null;
    const socket = this.socket;
    this.socket = null;
    if (socket) { try { socket.terminate(); } catch {} }
    this.#setStatus(false, reason);
    if (this.#closedByUs) return;

    this.#failedAttempts++;
    const delayMs = Math.min(30000, 2000 * Math.pow(1.5, Math.min(this.#failedAttempts, 6)));
    this.log(`[Fiora] 连接断开 (${reason})，将于 ${Math.round(delayMs / 1000)} 秒后自动重试...`);

    if (this.#reconnectTimer) clearTimeout(this.#reconnectTimer);
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      this.#openSocket();
    }, delayMs);
  }

  /**
   * 上传本地/网络/Base64 图片到 Fiora 服务器，返回 /ImageMessage/... 路径
   */
  async uploadImage(fileRef) {
    const { buffer, fileName, url } = await prepareImage(fileRef, this.siteUrl);
    if (url) return url;

    // Try WebSocket upload first
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      const requestId = crypto.randomUUID();
      try {
        const result = await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => {
            this.#pendingRequests.delete(requestId);
            reject(new Error('上传图片超时'));
          }, 30000);
          this.#pendingRequests.set(requestId, {
            resolve: (data) => resolve(data.url),
            reject,
            timeout,
          });
          this.socket.send(JSON.stringify({
            action: 'upload_image',
            file: buffer.toString('base64'),
            fileName,
            requestId,
          }));
        });
        return result;
      } catch (wsErr) {
        if (this.#closedByUs || wsErr.status) throw wsErr;
        this.log(`[Fiora] WS 上传未完成 (${wsErr.message})，回退 HTTP 上传`);
      }
    }

    // Fallback: HTTP POST
    const uploadUrl = `${this.siteUrl}/api/bot/v1/images`;
    const res = await fetch(uploadUrl, {
      signal: AbortSignal.timeout(120000), redirect: 'error',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({ file: buffer.toString('base64'), fileName }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw requestError(body.error || '上传图片失败', res.status, res.headers.get('retry-after'));
    }
    const data = await res.json();
    return data.url;
  }

  /**
   * 发送消息段（OneBot 适配层）
   */
  async sendSegments(kind, id, segments) {
    if (!Array.isArray(segments) || !segments.length) throw new Error('Fiora 消息段为空');
    // 先检查整条消息，避免前面的文字已发送才发现后面有不支持的动作。
    for (const seg of segments) {
      if (typeof seg === 'string' || seg?.type === 'text') continue;
      if (seg?.type !== 'image' && seg?.type !== 'sticker') {
        throw new Error(`Fiora 不支持消息段：${seg?.type ?? '未知'}`);
      }
      if (!seg.data?.file && !seg.data?.url) throw new Error('Fiora 图片缺少文件或地址');
    }
    let lastResult;
    let currentText = '';
    for (const seg of segments) {
      if (typeof seg === 'string' || seg.type === 'text') {
        currentText += typeof seg === 'string' ? seg : (seg.data?.text ?? '');
        continue;
      }
      if (currentText.trim()) await this.sendText(kind, id, currentText.trim());
      currentText = '';
      lastResult = await this.sendImage(kind, id, seg.data.file || seg.data.url);
    }
    if (currentText.trim()) lastResult = await this.sendText(kind, id, currentText.trim());
    if (!lastResult) throw new Error('Fiora 消息内容为空');
    return lastResult;
  }

  assertSendOptions({ replyToMessageId, atUserId } = {}) {
    if (replyToMessageId != null || atUserId != null) {
      throw new Error('Fiora 暂不支持引用或定向 @，请改发普通消息');
    }
  }

  async sendText(kind, id, text, options = {}) {
    this.assertSendOptions(options);
    const content = String(text ?? '');
    if (kind === 'private') {
      return this.sendPrivateMsg(id, content, options.requestId);
    }
    return this.sendGroupMsg(id, content, options.requestId);
  }

  /**
   * 发送表情（OneBot 适配层）
   */
  async sendSticker(kind, id, imageUrl, { replyToMessageId = null, atUserId = null } = {}) {
    return this.sendImage(kind, id, imageUrl, { replyToMessageId, atUserId });
  }

  /**
   * 发送图片（OneBot 适配层，自动上传到 Fiora 并作为图片气泡呈现）
   */
  async sendImage(kind, id, fileRef, options = {}) {
    this.assertSendOptions(options);
    if (this.capabilities?.send?.image === false) throw new Error('当前站点不支持发送图片');
    try {
      const rawRef = typeof fileRef === 'object' && fileRef?.file ? fileRef.file : fileRef;
      const conversationId = kind === 'private'
        ? (id.length === 48 ? id : getFriendId(this.selfId, id))
        : id;
      const fioraUrl = await this.uploadImage(rawRef);
      return this.sendRaw(conversationId, fioraUrl, 'image');
    } catch (err) {
      this.log(`[Fiora] 发送图片失败: ${err.message}`);
      throw err;
    }
  }

  /**
   * 戳一戳（OneBot 适配层）
   */
  async sendPoke() {
    throw new Error('Fiora 不支持拍一拍');
  }

  /**
   * 获取群信息（OneBot 适配层）
   */
  async getGroupInfo(groupId) {
    return { group_id: String(groupId), group_name: await this.getChatName('group', groupId) };
  }

  async updateProfile({ name, avatarPng }) {
    if (!this.connected || !this.selfId || !this.allowProfile) throw new Error('没有资料修改权限');
    const selfId = this.selfId;
    const res = await fetch(`${this.siteUrl}/api/bot/v1/profile`, {
      method: 'POST', redirect: 'error',
      headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(20000),
      body: JSON.stringify({ name, avatarPng })
    });
    if (!res.ok) throw Object.assign(new Error('Fiora 更新资料失败'), { status: res.status });
    const { user } = await res.json();
    if (user?.id !== selfId || this.selfId !== selfId || !user.name) throw new Error('Fiora 身份不一致');
    this.selfNickname = user.name;
    this.selfInfo = { user_id: selfId, nickname: user.name, avatar: user.avatar || '' };
    this.invalidateDirectory();
    return user;
  }

  /**
   * 发送群消息
   */
  async sendGroupMsg(groupId, message, requestId) {
    if (Array.isArray(message)) {
      return this.sendSegments('group', groupId, message);
    }
    if (message && typeof message === 'object') {
      return this.sendSegments('group', groupId, [message]);
    }
    const text = typeof message === 'string' ? message : this.#extractText(message);
    if (!text.trim()) throw new Error('Fiora 消息内容为空');

    const cqMatch = text.match(/^\[CQ:image,file=([^,\]]+).*?\]$/i);
    if (cqMatch) {
      return this.sendImage('group', groupId, cqMatch[1]);
    }

    return this.sendRaw(groupId, text, 'text', requestId);
  }

  /**
   * 发送私聊消息
   */
  async sendPrivateMsg(userId, message, requestId) {
    if (Array.isArray(message)) {
      return this.sendSegments('private', userId, message);
    }
    if (message && typeof message === 'object') {
      return this.sendSegments('private', userId, [message]);
    }
    const text = typeof message === 'string' ? message : this.#extractText(message);
    if (!text.trim()) throw new Error('Fiora 消息内容为空');

    const cqMatch = text.match(/^\[CQ:image,file=([^,\]]+).*?\]$/i);
    if (cqMatch) {
      return this.sendImage('private', userId, cqMatch[1]);
    }

    const conversationId = userId.length === 48 ? userId : getFriendId(this.selfId, userId);
    return this.sendRaw(conversationId, text, 'text', requestId);
  }

  /** 供发送队列与直接调用共用的 Fiora 文本分段规则。 */
  splitText(content, max = this.maxTextLength) {
    return splitForFiora(content, Math.min(max, this.maxTextLength));
  }

  /** 基础消息发送：通过 WebSocket 实时上报（网络异常时带 HTTP 回退）。 */
  async sendRaw(conversationId, content, type = 'text', requestId) {
    const parts = type === 'text' ? this.splitText(content) : [content];
    if (parts.length <= 1) return this.#sendRawMessage(conversationId, parts[0] ?? '', type, requestId);

    const sent = [];
    for (const part of parts) {
      try {
        const receipt = await this.#sendRawMessage(conversationId, part, type);
        sent.push({ content: part, message_id: receipt.message_id });
      } catch (error) {
        // 已成功的分段保留回执；停止后续发送，不自动重发整段造成重复。
        error.sent = sent;
        throw error;
      }
    }
    return { message_id: sent.at(-1).message_id, sent };
  }

  async #sendRawMessage(conversationId, content, type, requestId = crypto.randomUUID()) {
    if (this.#closedByUs) throw new Error('Fiora 客户端已关闭');
    const self = this.selfId;
    const attempt = (signal, http = false) => {
      if (self && self !== this.selfId) throw new Error('Fiora 身份已切换');
      if (this.capabilities?.send?.[type] === false) throw new Error('当前站点不支持发送该消息类型');
      if (http || !this.connected || this.socket?.readyState !== WebSocket.OPEN) {
        return this.#sendViaHttp(conversationId, content, requestId, type, signal);
      }
      return this.#sendViaSocket(conversationId, content, requestId, type);
    };
    try { return await this.delivery.send(attempt); }
    catch (error) {
      if (!error.fallback || this.#closedByUs) throw error;
      // WS 回执丢失时仍属同一任务，HTTP 回退也占用主站发送额度。
      return this.delivery.send(signal => attempt(signal, true));
    }
  }

  #sendViaSocket(conversationId, content, requestId, type) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.#pendingRequests.delete(requestId);
        reject(Object.assign(new Error('Fiora 发送回执超时'), { fallback: true }));
      }, 15000);

      this.#pendingRequests.set(requestId, {
        resolve: (data) => data.id
          ? resolve({ message_id: data.id })
          : reject(new Error('Fiora 发送回执缺少消息 ID')),
        reject,
        timeout,
      });

      this.socket.send(JSON.stringify({
        action: 'send',
        conversationId,
        content,
        type,
        requestId,
      }));
    });
  }

  async #sendViaHttp(conversationId, content, requestId, type, signal) {
    const url = `${this.siteUrl}/api/bot/v1/messages`;
    const res = await fetch(url, {
      method: 'POST', redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({ conversationId, content, type, requestId }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw requestError(body.error || 'HTTP ' + res.status, res.status, res.headers.get('retry-after'));
    }
    const data = await res.json();
    if (!data?.id) throw new Error('Fiora 发送回执缺少消息 ID');
    return { message_id: data.id };
  }

  #extractText(message) {
    if (typeof message === 'string') return message.trim();
    if (Array.isArray(message)) {
      return message
        .map((seg) => {
          if (typeof seg === 'string') return seg;
          if (seg.type === 'text') return seg.data?.text ?? '';
          if (seg.type === 'image') return seg.data?.file ?? '[图片]';
          if (seg.type === 'at') return seg.data?.qq ? `@${seg.data.qq} ` : '';
          return '';
        })
        .join('')
        .trim();
    }
    if (message && typeof message === 'object') {
      if (message.type === 'text') return String(message.data?.text || '').trim();
      if (message.type === 'image') return String(message.data?.file || '[图片]').trim();
    }
    return String(message || '').trim();
  }

  // 兼容 QQ-agent 常用 OneBot API 调用
  async call(action, params = {}) {
    if (action === 'get_login_info') {
      return this.selfInfo || { user_id: this.selfId, nickname: this.selfNickname };
    }
    if (action === 'send_group_msg') {
      return this.sendGroupMsg(params.group_id, params.message);
    }
    if (action === 'send_private_msg') {
      return this.sendPrivateMsg(params.user_id, params.message);
    }
    if (action === 'get_group_member_info') {
      return this.getGroupMemberInfo(params.group_id, params.user_id);
    }
    if (action === 'get_group_member_list') {
      return this.getGroupMemberList(params.group_id);
    }
    if (action === 'get_group_info') {
      return this.getGroupInfo(params.group_id);
    }
    if (action === 'get_group_list') {
      return (await this.getConversations()).filter((c) => c.type === 'group')
        .map((c) => ({ group_id: String(c.id), group_name: String(c.name || c.id) }));
    }
    if (action === 'get_friend_list') {
      return (await this.getConversations()).filter((c) => c.type === 'private')
        .map((c) => ({ user_id: this.privatePeerId(c.id), nickname: String(c.name || c.id) }));
    }
    if (action === 'get_msg') {
      return this.getMsg(params.message_id);
    }
    if (action === 'get_image') {
      const url = fullUrl(this.siteUrl, params.file);
      return { file: url, url };
    }
    throw new Error(`Fiora 不支持 OneBot 动作：${action}`);
  }

  async getMsg(messageId) {
    try {
      const url = `${this.siteUrl}/api/bot/v1/messages/${messageId}`;
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
      });
      if (!res.ok) return null;
      const data = await res.json();
      const m = data.message;
      return {
        message_id: m.id,
        sender: { user_id: m.user?.id, nickname: m.user?.name, card: m.user?.name },
        message: m.content,
      };
    } catch {
      return null;
    }
  }
}
