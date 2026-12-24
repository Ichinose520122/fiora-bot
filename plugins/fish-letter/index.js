import { isDeepStrictEqual } from 'node:util';
import { artReady, mailReady, draw, sendMail } from './services.js';
import { parseRequest, conversation, compose } from './compose.js';
import { budget, quiet } from './budget.js';

function owner(cfg) {
  return String(cfg.ownerId || '').trim().toLowerCase();
}

export function createLetters(api, services = {}) {
  const paint = services.draw || draw;
  const mail = services.sendMail || sendMail;
  const write = services.compose || compose;
  const now = services.now || Date.now;
  let pending;
  let last;
  let expiry;

  function clearImage() {
    clearTimeout(expiry);
    last = null;
  }

  function cancel() {
    pending?.abort();
    clearImage();
  }

  async function run(chat, request) {
    const cfg = api.config();
    const automatic = !request;
    if (chat.userId !== owner(cfg) || !chat.canSend()) return;
    if (pending) {
      if (!automatic) await chat.sendText('上一份礼物还在准备中，请稍后再试。');
      return;
    }
    const controller = new AbortController();
    pending = controller;
    const { signal } = controller;
    let latest;
    // 生成可能耗时数分钟，发送前再次确认授权、配置和免打扰时段。
    const active = () => !signal.aborted && chat.canSend() && isDeepStrictEqual(cfg, api.config())
      && (!automatic || (!quiet(cfg, now()) && chat.recent(1).at(-1)?.ts === latest));
    async function reply(text) {
      if (!automatic && active()) await chat.sendText(text);
    }
    let failure = '暂时无法读取礼物记录，请检查数据目录。';
    try {
      const quota = budget(now(), services.file);
      let choices;
      const { kind, topic } = request || {};
      if (automatic) {
        choices = [];
        if (cfg.surpriseArt === true && artReady(cfg) && quota.canDraw(cfg)) choices.push('art');
        if (cfg.surpriseMail === true && mailReady(cfg) && quota.canMail(cfg)) choices.push('letter');
        if (choices.length === 2) choices.push('both');
        if (!choices.length) return;
        latest = chat.recent(1).at(-1)?.ts;
        const user = conversation(chat).findLast(m => !m.self);
        if (!user || now() - latest < 30 * 60_000 || !quota.trySurprise(cfg, user.ts)) return;
      } else {
        if (kind === 'text' && !topic) return reply('请在 /发邮件 后面写上正文。想让我来写，可以发 /写信。');
        if (kind === 'last' && topic) return reply('直接发送 /发到邮箱 即可，只寄到设置里的邮箱。');
        if (kind === 'last' && last?.userId !== chat.userId) return reply('最近没有可寄的画。画好后 10 分钟内可以寄出。');
        if (kind !== 'art') {
          if (!mailReady(cfg)) return reply('请先在「大肥鱼来信」中设置收件邮箱和 SMTP 发件信息。');
          if (!quota.canMail(cfg)) return reply('今天的发信次数已用完。');
        }
        if (kind === 'art' || kind === 'both') {
          if (!artReady(cfg)) return reply('请先在「大肥鱼来信」中设置绘图接口、模型和密钥。');
          if (!quota.canDraw(cfg)) return reply('今天的画画次数已用完。');
        }
        choices = [kind];
      }

      failure = '构思失败，请检查聊天模型设置，稍后再试。';
      let gift;
      if (kind === 'last') gift = { kind, subject: '大肥鱼的画', text: '这张画送给你。', image: last.image };
      else if (kind === 'text') gift = { kind, subject: '大肥鱼捎来的消息', text: topic };
      else if (kind === 'art' && topic) gift = { kind, prompt: topic };
      else gift = await write(chat, choices, topic, automatic, signal, api);
      if (!gift || !active()) return;

      let imageFailed = false;
      if (gift.kind === 'art' || gift.kind === 'both') {
        failure = '没能画好这张图，请检查绘图接口、额度或换个描述。';
        clearImage();
        budget(now(), services.file).countImage();
        gift.image = await paint(cfg, gift.prompt, api.fetch, signal);
        if (!active()) return;
        last = { userId: chat.userId, image: gift.image };
        expiry = setTimeout(clearImage, 600_000);
        expiry.unref();
        if (!automatic || gift.kind === 'art') {
          const { mime, buffer } = gift.image;
          try { await chat.sendImage('data:' + mime + ';base64,' + buffer.toString('base64')); }
          catch {
            imageFailed = true;
            api.warn('私聊图片上传失败');
            if (gift.kind === 'art') return reply('画好了，但私聊上传失败。可在 10 分钟内发 /发到邮箱。');
          }
        }
      }
      if (gift.kind === 'art' || !active()) return;

      failure = '未能确认寄出，请检查 SMTP 设置与收件箱。' + (gift.image ? '10 分钟内可用 /发到邮箱 重试。' : '');
      budget(now(), services.file).countEmail();
      await mail(cfg, gift);
      return reply(imageFailed ? '私聊上传失败，但画和信已交给邮件服务器。' : '已寄出，请查收邮箱。');
    } catch {
      // 服务端报错可能包含密钥、邮箱、签名链接或正文，只记录固定文案。
      api.warn(failure);
      return reply(failure);
    } finally {
      pending = null;
    }
  }

  return {
    cancel,
    command({ userId, text }) {
      if (userId !== owner(api.config())) return null;
      const request = parseRequest(text);
      if (!request) return null;
      return { label: '[大肥鱼来信]', run: chat => run(chat, request) };
    },
    tick(privateChat) {
      const cfg = api.config();
      if (pending || !(cfg.surpriseArt || cfg.surpriseMail) || quiet(cfg, now())) return;
      const chat = privateChat(owner(cfg));
      if (chat) return run(chat, null);
    }
  };
}

let letters;
let plugin;
export function setup(api) {
  plugin = api;
  letters = createLetters(api);
}
export function available() {
  if (!/^[a-f0-9]{24}$/.test(owner(plugin.config()))) return { ok: false, reason: '请填写一个 24 位主人 Fiora 用户 ID' };
  return { ok: true };
}
export function deactivate() { letters.cancel(); }
export const providers = { 'chat.private-command': input => letters.command(input) };
export const hooks = {
  'private-minute': ({ privateChat }) => {
    // 长任务独立运行，不占用宿主 5 秒的 hook 超时窗口。
    letters.tick(privateChat)?.catch(() => plugin.warn('主动惊喜未能完成'));
  }
};
