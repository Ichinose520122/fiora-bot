import { artHint, paint } from '../../src/fish-art.js';
import { drawing, fail, field, params, personalAccess, privateTool, reserve, success } from '../../src/fish-tools.js';

let api;
export function available(ctx) {
  const cfg = api.config();
  const access = personalAccess(cfg, ctx);
  if (!access.ok) return access;
  if (!cfg.allowName && !cfg.allowAvatar) return { ok: false, reason: '请至少允许改名或换头像其中一项' };
  if (ctx?.kind && !(ctx.onebot?.allowProfile ?? ctx.allowProfile)) {
    return { ok: false, reason: 'Fiora 尚未授权修改资料' };
  }
  return { ok: true };
}

export function promptSections(ctx) {
  const cfg = api.config();
  return [{ id: 'profile-options', content: '当前 Fiora 用户名为「' + ctx.selfNickname
    + '」。可修改的项目为' + [cfg.allowName && '用户名', cfg.allowAvatar && '头像'].filter(Boolean).join('、') + '。' }];
}

export function setup(host) {
  api = host;
  privateTool(api, 'fish-profile', {
    id: 'update_profile', name: '改自己的 Fiora 资料',
    description: '更新自己公开的用户名或头像，可一起改。头像用 imageId 或 avatarSvg 任选一种。用户名也是登录名。',
    parameters: params({
      name: field('可选，最多 8 个汉字或 16 个英文字母、数字', 16),
      imageId: field('可选，draw_image 返回的作品编号'),
      avatarSvg: field('可选，自己画一张方形头像。' + artHint, 12000)
    }),
    async execute(ctx, { name, imageId, avatarSvg }, cfg) {
      if ((!name && !imageId && !avatarSvg) || (imageId && avatarSvg)) return fail('请指定名字或单张头像。');
      if (name && (!cfg.allowName || !/^([0-9a-zA-Z]{1,2}|[\u4e00-\u9eff\u3040-\u30ff]){1,8}$/.test(name))) {
        return fail('未开启改名或用户名格式错误。');
      }
      if ((imageId || avatarSvg) && !cfg.allowAvatar) return fail('未开启换头像。');
      let png = drawing(ctx, imageId);
      if (imageId && !png) return fail('这幅画已失效，请重新画。');
      if (avatarSvg) {
        try { png = await paint(avatarSvg); } catch { return fail(artHint); }
      }
      if (ctx.signal?.aborted) return fail('本轮已中止。');
      const reason = reserve(ctx, 'profile', cfg.dailyLimit);
      if (reason) return fail(reason);
      try {
        const user = await ctx.onebot.updateProfile({ name, avatarPng: png?.toString('base64') });
        ctx.session.sent.push({ type: 'profile', text: '[已更新个人资料]' });
        return success('已更新自己的 Fiora 资料，当前用户名为「' + user.name + '」。');
      } catch (error) {
        return fail(error.status === 409 ? '用户名已被占用。' : '未能确认资料修改结果，请检查 Fiora 授权和账号资料。');
      }
    }
  });
}
