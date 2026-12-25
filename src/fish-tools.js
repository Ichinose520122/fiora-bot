// 三个技能共享身份检查。账号和群组来自服务端和控制台，不从工具参数读。
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, allowed, getConfig } from './config.js';
import { isGloballyBlocked } from './community.js';

export function owner(cfg) {
  return String(cfg.ownerId ?? '').trim().toLowerCase();
}

const objectId = /^[a-f0-9]{24}$/;
const grants = new WeakSet();

export function groupBinding(cfg) {
  const group = String(cfg.groupId ?? '').trim();
  const id = owner(cfg);
  const identity = getConfig().skills?.['owner-identity'];
  return objectId.test(group) && objectId.test(id) && identity?.enabled === true
    && String(identity.ids).trim().toLowerCase() === id ? { group, id } : null;
}

function validGroup(bot, group, id) {
  return bot?.platform === 'fiora' && bot.connected && typeof bot.getGroupMemberList === 'function' && objectId.test(bot.selfId)
    && bot.selfId !== id && bot.allowedGroupIds?.includes(group)
    && allowed('group', group, getConfig()) && !isGloballyBlocked(id);
}

// 一次唤醒只认这一批真实发送者。混合批次、普通主动聊天和历史消息没有权限。
export async function groupGrant(bot, group, entries, autonomous = false) {
  const cfg = getConfig();
  const ids = ['whale-journal', 'fish-mail', 'fish-profile'];
  for (const name of ids) {
    const skill = cfg.skills?.[name];
    if (!skill?.enabled) continue;
    const binding = groupBinding(skill);
    if (!binding || binding.group !== group) continue;
    const { id } = binding;
    if (!validGroup(bot, group, id)) return null;
    if (autonomous) {
      if (entries.length || !cfg.proactive?.enabled) return null;
      if (skill.allowAutonomous !== true) continue;
    } else if (!entries.some(m => m.atMe === true)
      || !entries.every(m => m.senderId === id && !m.self && !m.recalled && !m.isPoke && m.mid)) return null;
    const self = bot.selfId;
    const members = await bot.getGroupMemberList(group).catch(() => []);
    if (bot.selfId !== self || !members.some(m => m.user_id === id)) return null;
    const grant = Object.freeze({ group, id, self, autonomous });
    grants.add(grant);
    return grant;
  }
  return null;
}

export function personalAccess(cfg, ctx) {
  const id = owner(cfg);
  if (String(cfg.groupId ?? '').trim()) {
    const binding = groupBinding(cfg);
    if (!binding) return { ok: false, reason: '群模式需要指定群 ID，主人须与已启用的主人识别插件中唯一的 24 位账号 ID 一致。' };
    if (!ctx?.kind) return { ok: true };
    const grant = ctx.fishGrant;
    if (ctx.kind !== 'group' || !grants.has(grant) || grant.id !== id || grant.group !== binding.group
      || ctx.chatId !== grant.group || ctx.chatKey !== 'group:' + grant.group
      || (ctx.platform || ctx.onebot?.platform) !== 'fiora'
      || (grant.autonomous && (cfg.allowAutonomous !== true || !getConfig().proactive?.enabled))) {
      return { ok: false, reason: '仅限指定群内主人本人单独 @ 机器人。' };
    }
    return { ok: true };
  }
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
        || !ctx.onebot?.connected || ctx.onebot.platform !== 'fiora'
        || ctx.signal?.aborted || !ctx.onebot.selfId || ctx.chatId === ctx.onebot.selfId) {
        return fail('当前会话无权使用此工具。');
      }
      if (ctx.kind === 'group') {
        const grant = ctx.fishGrant;
        const members = await ctx.onebot.getGroupMemberList(grant.group).catch(() => []);
        if (!members.some(m => m.user_id === grant.id) || ctx.signal?.aborted
          || ctx.onebot.selfId !== grant.self || !validGroup(ctx.onebot, grant.group, grant.id)
          || !personalAccess(api.config(), ctx).ok || !api.isSkillActive(skillId, ctx)) return fail('群聊授权已失效。');
      } else if (!allowed('private', ctx.chatId, getConfig()) || isGloballyBlocked(ctx.chatId)
        || !ctx.onebot.allowPrivate) return fail('当前私聊不可用。');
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

// 群日记和绘画按群与主人隔离，私聊保留旧目录。
export function fishSpace(ctx) {
  return ctx.kind === 'group' ? 'group:' + ctx.chatId + ':' + ctx.fishGrant.id : ctx.chatId;
}

export function fishScope(bot, id) {
  return createHash('sha256').update(JSON.stringify([bot.siteUrl, bot.selfId, id])).digest('hex');
}

const drafts = new Map();
export function keepDrawing(ctx, png) {
  const key = fishScope(ctx.onebot, fishSpace(ctx));
  const imageId = randomUUID();
  clearTimeout(drafts.get(key)?.timer);
  const timer = setTimeout(() => drafts.delete(key), 10 * 60_000);
  timer.unref();
  drafts.set(key, { imageId, png, timer });
  return imageId;
}

export function drawing(ctx, imageId) {
  const draft = drafts.get(fishScope(ctx.onebot, fishSpace(ctx)));
  return draft && draft.imageId === imageId ? draft.png : null;
}

// 发送前写入，避免因网络超时、同一会话重试或进程重启重复发信/改资料。
export function reserve(ctx, action, limit) {
  const dir = path.join(DATA_DIR, 'fish', fishScope(ctx.onebot, ctx.fishGrant?.id || ctx.chatId));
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
