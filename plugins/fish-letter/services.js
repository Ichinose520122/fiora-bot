import nodemailer from 'nodemailer';
import { detectImageType } from '../../src/image-type.js';
import { safeFetchBinary } from '../../src/safe-fetch.js';

const MAX_IMAGE = 15 * 1024 * 1024;
const MAX_RESPONSE = MAX_IMAGE * 4 / 3 + 256 * 1024;

function imageEndpoint(cfg) {
  const url = new URL(cfg.imageBaseUrl);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('invalid image endpoint');
  }
  url.pathname = url.pathname.replace(/\/+$/, '') + '/images/generations';
  return url;
}

export function artReady(cfg) {
  try {
    imageEndpoint(cfg);
    return !!(cfg.imageApiKey.trim() && cfg.imageModel.trim());
  } catch { return false; }
}

export async function draw(cfg, prompt, fetchImpl, signal) {
  const response = await fetchImpl(imageEndpoint(cfg), {
    method: 'POST', redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(180_000)]),
    headers: { Authorization: 'Bearer ' + cfg.imageApiKey.trim(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: cfg.imageModel.trim(), prompt, n: 1 })
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('image service failed');
  }
  const parts = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAX_RESPONSE) throw new Error('image response too large');
    parts.push(chunk);
  }
  const item = JSON.parse(Buffer.concat(parts).toString('utf8')).data?.[0];
  let buffer;
  if (typeof item?.b64_json === 'string') {
    buffer = Buffer.from(item.b64_json, 'base64');
  } else if (typeof item?.url === 'string' && item.url.startsWith('https://')) {
    // 不携带绘图密钥。下载器会截断，额外读一字节以识别超限。
    ({ buffer } = await safeFetchBinary(item.url, MAX_IMAGE + 1, { browseLocked: true }));
  }
  const type = detectImageType(buffer);
  if (!type || buffer.length > MAX_IMAGE) throw new Error('invalid image');
  return { buffer, ...type };
}

// 只接受单个邮箱，信封地址与邮件头都由配置指定。
const mailbox = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i;
export function mailReady(cfg) {
  return mailbox.test(cfg.recipient) && mailbox.test(cfg.smtpUser)
    && /^[a-z0-9.-]+$/i.test(cfg.smtpHost || '') && !!cfg.smtpPassword
    && Number.isInteger(cfg.smtpPort) && cfg.smtpPort > 0 && cfg.smtpPort <= 65535;
}

export async function sendMail(cfg, { subject, text, image }, createTransport = nodemailer.createTransport) {
  if (!mailReady(cfg)) throw new Error('invalid mail settings');
  const transport = createTransport({
    host: cfg.smtpHost, port: cfg.smtpPort, secure: cfg.smtpPort === 465, requireTLS: true,
    auth: { user: cfg.smtpUser, pass: cfg.smtpPassword },
    connectionTimeout: 15_000, greetingTimeout: 15_000, socketTimeout: 45_000,
    disableFileAccess: true, disableUrlAccess: true
  });
  await transport.sendMail({
    from: cfg.smtpUser, to: cfg.recipient,
    envelope: { from: cfg.smtpUser, to: [cfg.recipient] },
    subject: subject.replace(/[\r\n]+/g, ' ').slice(0, 100), text,
    attachments: image ? [{ filename: '大肥鱼的画' + image.ext, content: image.buffer, contentType: image.mime }] : []
  });
}
