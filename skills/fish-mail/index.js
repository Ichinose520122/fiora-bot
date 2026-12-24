import nodemailer from 'nodemailer';
import { drawing, fail, field, params, personalAccess, privateTool, reserve, success } from '../../src/fish-tools.js';

let api;
function mailbox(value) {
  return typeof value === 'string' && value.length <= 254
    && /^[a-z0-9_+-]+(?:\.[a-z0-9_+-]+)*@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(value);
}

export function available(ctx) {
  const cfg = api.config();
  const access = personalAccess(cfg, ctx);
  if (!access.ok) return access;
  if (!mailbox(cfg.smtpUser) || !mailbox(cfg.recipient) || !cfg.smtpPassword?.trim()
    || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(cfg.smtpHost) || ![465, 587].includes(Number(cfg.smtpPort))) {
    return { ok: false, reason: '请检查发件邮箱、客户端密码、收件邮箱和 SMTP 主机及端口' };
  }
  return { ok: true };
}

export function setup(host) {
  api = host;
  privateTool(api, 'fish-mail', {
    id: 'send_email', name: '寄信给主人',
    description: '从你自己的邮箱给固定的主人地址寄一封纯文字信。可附最近画的 PNG。每轮最多寄一次。',
    parameters: params({
      subject: field('一行信件标题', 120),
      body: field('纯文字正文', 6000),
      imageId: field('可选，draw_image 返回的作品编号')
    }, ['subject', 'body']),
    async execute(ctx, { subject, body, imageId }, cfg) {
      if (/[\r\n\0]/.test(subject)) return fail('标题只能有一行。');
      const png = drawing(ctx, imageId);
      if (imageId && !png) return fail('这幅画已失效，请重新画。');
      const reason = reserve(ctx, 'mail', cfg.dailyLimit);
      if (reason) return fail(reason);
      const port = Number(cfg.smtpPort);
      try {
        const smtp = nodemailer.createTransport({
          host: cfg.smtpHost, port, secure: port === 465, requireTLS: true,
          auth: { user: cfg.smtpUser, pass: cfg.smtpPassword },
          tls: { minVersion: 'TLSv1.2', rejectUnauthorized: true },
          connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000,
          disableFileAccess: true, disableUrlAccess: true
        });
        const result = await smtp.sendMail({
          from: { name: ctx.onebot.selfNickname || '大肥鱼', address: cfg.smtpUser },
          to: cfg.recipient, envelope: { from: cfg.smtpUser, to: [cfg.recipient] },
          subject, text: body,
          attachments: png ? [{ filename: 'whale.png', content: png, contentType: 'image/png' }] : []
        });
        if (!result.accepted?.length) return fail('邮件服务器没有确认接收，请勿重复投递。');
        ctx.session.sent.push({ type: 'email', text: '[已寄信]' });
        return success('邮件服务器已接收信件。');
      } catch {
        return fail('无法确认投递结果。请主人核对 SMTP 配置和收件箱，本轮不要重试。');
      }
    }
  });
}
