import fs from 'node:fs/promises';
import path from 'node:path';
import { DATA_DIR } from '../../src/config.js';
import { todayKey } from '../../src/util.js';
import { artHint, paint } from '../../src/fish-art.js';
import {
  drawing, fail, field, fishScope, fishSpace, groupBinding, keepDrawing, owner, params, personalAccess, privateTool, success
} from '../../src/fish-tools.js';

let api;
export function available(ctx) { return personalAccess(api.config(), ctx); }

function directory(bot, id) {
  return path.join(DATA_DIR, 'fish', fishScope(bot, id), 'journal');
}

async function entries(dir, date) {
  const files = await fs.readdir(dir).catch(err => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  return files.filter(name => /^\d{4}-\d\d-\d\d-\d{13}\.json$/.test(name)
    && (!date || name.startsWith(date + '-'))).sort().reverse();
}

async function readEntry(dir, file) {
  return JSON.parse(await fs.readFile(path.join(dir, file), 'utf8'));
}

export const providers = {
  'chat.private-proactive': () => !api.config().groupId && api.config().allowProactive === true ? owner(api.config()) : null,
  async 'journal.page'({ onebot, offset }) {
    let id = owner(api.config());
    const binding = groupBinding(api.config());
    if (binding) {
      id = 'group:' + binding.group + ':' + binding.id;
    } else if (id.length === 8) {
      const chats = await onebot.getConversations();
      const peer = chats.find(c => c.type === 'private' && c.uid === id);
      if (!peer) return { error: '请检查主人 UID、Fiora 版本和双向好友关系。' };
      id = onebot.privatePeerId(peer.id);
    }
    const dir = directory(onebot, id);
    const files = await entries(dir);
    const index = Math.min(Math.max(0, Math.trunc(Number(offset)) || 0), Math.max(0, files.length - 1));
    const entry = files.length ? await readEntry(dir, files[index]) : null;
    const image = entry?.picture ? await fs.readFile(path.join(dir, files[index].replace('.json', '.png')), 'base64') : null;
    return { index, total: files.length, entry, image };
  }
};

export function setup(host) {
  api = host;
  privateTool(api, 'whale-journal', {
    id: 'draw_image', name: '画一张画',
    description: artHint + ' 返回 imageId，最近一张有效 10 分钟，可写日记、寄信或换头像。',
    parameters: params({
      svg: field('完整 SVG 源码', 12000),
      delivery: { ...field('chat 发到当前会话，draft 只生成草稿'), enum: ['chat', 'draft'] }
    }, ['svg', 'delivery']),
    async execute(ctx, { svg, delivery }) {
      let png;
      try { png = await paint(svg); } catch { return fail('图形无效或为空。' + artHint); }
      if (ctx.signal?.aborted) return fail('本轮已中止。');
      const imageId = keepDrawing(ctx, png);
      if (delivery === 'chat') {
        try {
          await ctx.sender.sendImage(ctx.chatKey, { dataUrl: 'data:image/png;base64,' + png.toString('base64') }, { note: '小鲸鱼的画' });
        } catch { return fail('未能确认发图结果，草稿 imageId=' + imageId); }
        ctx.session.sent.push({ type: 'image', text: '[小鲸鱼的画]' });
      }
      return success((delivery === 'chat' ? '已发到当前会话' : '已画好草稿') + '，imageId=' + imageId);
    }
  });

  privateTool(api, 'whale-journal', {
    id: 'journal_write', name: '写日记',
    description: '以第一人称记下一件今天的事或心情，可贴一幅自己的画。不会发到聊天。',
    parameters: params({
      text: field('日记正文', 3000), mood: field('可选，心情', 32),
      imageId: field('可选，最近一次 draw_image 返回的作品编号'),
      anchor: field('可选，把插画放在正文中这段原话之后', 100)
    }, ['text']),
    async execute(ctx, { text, mood = '', imageId, anchor = '' }) {
      const png = drawing(ctx, imageId);
      if (imageId && !png) return fail('这幅画已失效，请重新画。');
      if (anchor && (!png || !text.includes(anchor))) return fail('插画锚点必须是正文原话，且须附画。');
      const dir = directory(ctx.onebot, fishSpace(ctx));
      const time = Date.now();
      const date = todayKey(time);
      const file = path.join(dir, date + '-' + time);
      const entry = { time, date, text, mood, anchor, picture: !!png };
      await fs.mkdir(dir, { recursive: true });
      if ((await entries(dir, date)).length >= 20) return fail('今天的日记已写满。');
      if (png) await fs.writeFile(file + '.png', png, { flag: 'wx', mode: 0o600 });
      await fs.writeFile(file + '.tmp', JSON.stringify(entry), { flag: 'wx', mode: 0o600 });
      await fs.rename(file + '.tmp', file + '.json');
      return success('已写入 ' + date + ' 的日记。');
    }
  });

  privateTool(api, 'whale-journal', {
    id: 'journal_read', name: '翻日记',
    description: '按日期或关键词查最近三篇匹配日记。群聊仅返回匹配日期，主人在控制台翻阅全文。',
    parameters: params({ date: field('可选，YYYY-MM-DD', 10), keyword: field('可选，心情或正文中的词') }),
    async execute(ctx, { date, keyword }) {
      if (date && !/^\d{4}-\d\d-\d\d$/.test(date)) return fail('请使用 YYYY-MM-DD 日期。');
      const dir = directory(ctx.onebot, fishSpace(ctx));
      const found = [];
      for (const file of (await entries(dir, date)).slice(0, 200)) {
        const item = await readEntry(dir, file);
        if (keyword && !item.text.includes(keyword) && !item.mood.includes(keyword)) continue;
        found.push(ctx.kind === 'group' ? { date: item.date, picture: item.picture } : item);
        if (found.length === 3) break;
      }
      return success(found.length ? JSON.stringify(found) : '没有找到对应的日记。');
    }
  });
}
