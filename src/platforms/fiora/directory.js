// 目录缓存与当前站点、机器人身份及会话授权绑定。
export class FioraDirectory {
  directoryEpoch = 0;
  conversationCache = null;
  conversationCacheAt = 0;
  conversationRequest = null;

  invalidateDirectory() {
    this.directoryEpoch++;
    this.conversationCache = null;
    this.conversationRequest = null;
  }

  async getConversations() {
    if (this.conversationCache && Date.now() - this.conversationCacheAt < 30000) {
      return this.conversationCache;
    }
    if (this.conversationRequest) return this.conversationRequest;
    const epoch = this.directoryEpoch;
    const request = (async () => {
      const res = await fetch(`${this.siteUrl}/api/bot/v1/conversations`, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`获取 Fiora 会话失败: HTTP ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data.conversations)) throw new Error('Fiora 会话列表格式错误');
      if (epoch !== this.directoryEpoch) throw new Error('Fiora 会话授权已更新');
      this.conversationCache = data.conversations;
      this.conversationCacheAt = Date.now();
      return data.conversations;
    })();
    this.conversationRequest = request;
    try { return await request; }
    finally { if (this.conversationRequest === request) this.conversationRequest = null; }
  }

  privatePeerId(conversationId) {
    const id = String(conversationId);
    if (this.selfId && id.length === this.selfId.length * 2) {
      if (id.startsWith(this.selfId)) return id.slice(this.selfId.length);
      if (id.endsWith(this.selfId)) return id.slice(0, -this.selfId.length);
    }
    return id;
  }

  // 只信任服务端双向好友列表中的 UID，不能从用户名或消息正文推断。
  privateUid(peerId) {
    if (!this.conversationCache || Date.now() - this.conversationCacheAt >= 30000) return '';
    return this.conversationCache.find(c => c.type === 'private' && this.privatePeerId(c.id) === peerId)?.uid || '';
  }

  async getChatName(kind, id) {
    const conversations = await this.getConversations();
    const item = conversations.find((c) => c.type === kind &&
      (String(c.id) === String(id) || (kind === 'private' && this.privatePeerId(c.id) === String(id))));
    return item ? String(item.name || '') : '';
  }

  async getGroupMemberInfo(groupId, userId) {
    const members = await this.getGroupMemberList(groupId);
    return members.find((m) => m.user_id === userId) || { user_id: userId, nickname: '群友', card: '群友' };
  }

  async getGroupMemberList(groupId) {
    const members = [];
    const visited = new Set();
    let after = '';
    do {
      const query = new URLSearchParams({ conversationId: String(groupId), limit: '100' });
      if (after) query.set('after', after);
      const url = `${this.siteUrl}/api/bot/v1/members?${query}`;
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
        signal: AbortSignal.timeout(8000),
      });
      if (!res.ok) throw new Error(`获取 Fiora 成员失败: HTTP ${res.status}`);
      const data = await res.json();
      if (!Array.isArray(data.members)) throw new Error('Fiora 成员列表格式错误');
      members.push(...data.members.map((m) => ({
        user_id: String(m.id),
        nickname: m.name,
        card: m.name,
        avatar: m.avatar || '',
      })));
      after = data.next ? String(data.next) : '';
      if (after && visited.has(after)) throw new Error('Fiora 成员分页游标重复');
      if (after) visited.add(after);
    } while (after);
    return members;
  }
}
