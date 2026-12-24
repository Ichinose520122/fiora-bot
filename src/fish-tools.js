// 三个可独立安装的私聊技能共享身份检查。只信任网关会话，不从工具参数读账号。
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, allowed, getConfig } from './config.js';
import { isGloballyBlocked } from './community.js';

export function owner(cfg) {
  return String(cfg.ownerId ?? '').trim().toLowerCase();
}

export function personalAccess(cfg, ctx) {
  const id = owner(cfg);
  const short = /^[1-9]\d{7}$/.test(id);
  if (!short && !/^[a-f0-9]{24}$/.test(id)) return { ok: false, reason: '请先填写主人的 8 位 Fiora UID' };
  if (ctx?.kind && (ctx.kind !== 'private' || !/^[a-f0-9]{24}$/.test(ctx.chatId)
    || (short ? ctx.chatUid : ctx.chatId) !== id || ctx.chatKey !== 'private:' + ctx.chatId
    || (ctx.platform || ctx.onebot?.platform) !== 'fiora')) {
    return { ok: false, reason: '仅限指定主人的 Fiora 私聊' };
  }
  return { ok: true };
}

export function privateTool(api, skillId, definition) {
  api.registerTool({
    ...definition,
    category: 'messaging',
    async execute(ctx, args) {
      const cfg = api.config();
      if (!ctx.kind || !personalAccess(cfg, ctx).ok || !api.isSkillActive(skillId, ctx)
        || !allowed('private', ctx.chatId, getConfig()) || isGloballyBlocked(ctx.chatId)
        || !ctx.onebot?.connected || !ctx.onebot.allowPrivate || ctx.onebot.platform !== 'fiora'
        || ctx.signal?.aborted || !ctx.onebot.selfId || ctx.chatId === ctx.onebot.selfId) {
        return fail('当前会话无权使用此工具。');
      }
      const { properties, required = [] } = definition.parameters;
      if (!args || typeof args !== 'object' || Array.isArray(args)
        || Object.keys(args).some(key => !Object.hasOwn(properties, key))
        || required.some(key => !Object.hasOwn(args, key))) return fail('工具参数不正确。');
      for (const [key, value] of Object.entries(args)) {
        const spec = properties[key];
        if (typeof value !== 'string' || !value.trim() || value.length > spec.maxLength
          || (spec.enum && !spec.enum.includes(value))) return fail('请检查参数 ' + key + ' 的类型、长度或可选值。');
      }
      return definition.execute(ctx, args, cfg);
    }
  });
}

export const fail = content => ({ content, isError: true });
export const success = content => ({ content, isError: false });
export const field = (description, maxLength = 64) => ({ type: 'string', description, maxLength });
export const params = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

// 同一站点、机器人和私聊才能共用作品。存放在宿主模块，技能热重载不会创建多个缓存。
export function fishScope(bot, id) {
  return createHash('sha256').update(JSON.stringify([bot.siteUrl, bot.selfId, id])).digest('hex');
}

const drafts = new Map();
export function keepDrawing(ctx, png) {
  const key = fishScope(ctx.onebot, ctx.chatId);
  const imageId = randomUUID();
  clearTimeout(drafts.get(key)?.timer);
  const timer = setTimeout(() => drafts.delete(key), 10 * 60_000);
  timer.unref();
  drafts.set(key, { imageId, png, timer });
  return imageId;
}

export function drawing(ctx, imageId) {
  const draft = drafts.get(fishScope(ctx.onebot, ctx.chatId));
  return draft && draft.imageId === imageId ? draft.png : null;
}

// 发送前写入，避免因网络超时、同一会话重试或进程重启重复发信/改资料。
export function reserve(ctx, action, limit) {
  const dir = path.join(DATA_DIR, 'fish', fishScope(ctx.onebot, ctx.chatId));
  const file = path.join(dir, action + '.json');
  const day = new Date().toDateString();
  let state = { day, sessions: [] };
  if (fs.existsSync(file)) {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (saved.day === day) state = saved;
  }
  if (state.sessions.includes(ctx.session.id)) return '本轮已尝试过，不能重复执行。';
  if (!Number.isSafeInteger(limit) || state.sessions.length >= limit) return '今天的次数已用完。';
  state.sessions.push(ctx.session.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file + '.tmp', JSON.stringify(state), { mode: 0o600 });
  fs.renameSync(file + '.tmp', file);
  return '';
}
