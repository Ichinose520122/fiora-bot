import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;

export async function prepareImage(fileRef, siteUrl) {
  if (!fileRef) throw new Error('未提供图片文件');

  let raw = fileRef;
  if (typeof raw === 'object' && raw.file) raw = raw.file;
  if (typeof raw === 'object' && raw.url) raw = raw.url;

  // If already on Fiora or OSS
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (/^\/?ImageMessage\//.test(trimmed)) {
      return { url: '/' + trimmed.replace(/^\//, '') };
    }
  }

  let buffer;
  let fileName = 'image.png';

  if (Buffer.isBuffer(raw)) {
    buffer = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('data:image/')) {
      const commaIdx = trimmed.indexOf(',');
      const meta = trimmed.slice(0, commaIdx);
      const match = meta.match(/data:image\/([a-zA-Z0-9]+);base64/);
      const ext = match ? match[1].toLowerCase() : 'png';
      fileName = `image.${ext === 'jpeg' ? 'jpg' : ext}`;
      buffer = Buffer.from(trimmed.slice(commaIdx + 1), 'base64');
    } else if (trimmed.startsWith('base64://')) {
      buffer = Buffer.from(trimmed.slice(9), 'base64');
    } else if (trimmed.startsWith('file://')) {
      try {
        const localPath = fileURLToPath(trimmed);
        fileName = path.basename(localPath) || 'image.png';
        buffer = await fs.promises.readFile(localPath);
      } catch {
        const localPath = trimmed.replace(/^file:\/\/\/?/, '');
        fileName = path.basename(localPath) || 'image.png';
        buffer = await fs.promises.readFile(decodeURIComponent(localPath));
      }
    } else if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith('/') || fs.existsSync(trimmed)) {
      fileName = path.basename(trimmed) || 'image.png';
      buffer = await fs.promises.readFile(trimmed);
    } else if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
      try {
        const u = new URL(trimmed);
        if (u.origin === new URL(siteUrl).origin && u.pathname.startsWith('/ImageMessage/')) {
          return { url: u.pathname };
        }
      } catch {}
      fileName = path.basename(new URL(trimmed).pathname) || 'image.png';
      const res = await fetch(trimmed, { signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`下载外部图片失败: HTTP ${res.status}`);
      const chunks = [];
      let size = 0;
      for await (const chunk of res.body) {
        size += chunk.length;
        if (size > MAX_IMAGE_BYTES) throw new Error('图片不能超过 15 MiB');
        chunks.push(chunk);
      }
      buffer = Buffer.concat(chunks);
    } else {
      try {
        buffer = Buffer.from(trimmed, 'base64');
      } catch {
        throw new Error(`无法识别图片路径: ${trimmed}`);
      }
    }
  } else {
    throw new Error('不支持的图片类型');
  }

  if (!buffer || buffer.length === 0) {
    throw new Error('图片数据为空');
  }

  if (buffer.length > MAX_IMAGE_BYTES) throw new Error('图片不能超过 15 MiB');
  let ext = (path.extname(fileName) || '').replace(/^\./, '').toLowerCase();
  if (!['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext)) {
    if (buffer.length >= 3 && buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255) ext = 'jpg';
    else if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) ext = 'png';
    else if (['GIF87a', 'GIF89a'].includes(buffer.toString('ascii', 0, 6))) ext = 'gif';
    else if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') ext = 'webp';
    else ext = 'png';
    fileName = `image.${ext}`;
  }
  return { buffer, fileName };
}
