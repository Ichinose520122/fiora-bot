export function fullUrl(siteUrl, pathStr) {
  if (!pathStr) return '';
  const str = String(pathStr).trim();
  if (str.startsWith('http://') || str.startsWith('https://')) return str;
  if (str.startsWith('//')) {
    const proto = siteUrl.startsWith('https:') ? 'https:' : 'http:';
    return `${proto}${str}`;
  }
  const base = siteUrl.replace(/\/+$/, '');
  const cleanPath = str.startsWith('/') ? str : `/${str}`;
  return `${base}${cleanPath}`;
}

export function matchMention(text, names = []) {
  const aliases = [...new Set([...names, '大肥鱼', '小鲸鱼', '肥鱼']
    .map(name => String(name || '').trim()).filter(Boolean))];
  const escaped = aliases.sort((a, b) => b.length - a.length).map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const pattern = new RegExp('(?:^|[\\s\\p{P}])(@(?:' + escaped.join('|') + '))(?![\\p{L}\\p{M}\\p{N}_])', 'iu');
  return String(text).match(pattern)?.[1] || '';
}

// 网页和 Android 的图片地址均可能附带宽高。只保留完整、合理的像素尺寸。
function dimensions(msg, url) {
  try {
    const params = new URL(url).searchParams;
    const width = Number(msg.width ?? params.get('width'));
    const height = Number(msg.height ?? params.get('height'));
    if ([width, height].every(n => Number.isInteger(n) && n > 0 && n <= 65535)) return { width, height };
  } catch { /* 图片地址仍交给原有媒体处理逻辑 */ }
  return {};
}

export function incomingEvent(client, msg, recovered, aliases = []) {
  const convId = String(msg.conversationId);
  const isGroup = convId.length !== 48 || client.allowedGroupIds.includes(convId);
  const senderId = String(msg.user?.id || '');
  const senderName = String(msg.user?.name || senderId || '未知群友');
  const content = String(msg.content || '').trim();
  const msgType = String(msg.type || 'text');

  const event = {
    post_type: 'message',
    message_type: isGroup ? 'group' : 'private',
    group_id: isGroup ? convId : undefined,
    user_id: senderId,
    message_id: msg.id,
    ...(recovered ? { fiora_recovered: true } : {}),
    sender: {
      user_id: senderId,
      nickname: senderName,
      card: senderName,
    },
    time: Math.floor(new Date(msg.createdAt || Date.now()).getTime() / 1000),
    raw_message: '',
    message: [],
  };

  if (msgType === 'image' || msgType === 'sticker') {
    const imageUrl = fullUrl(client.siteUrl, content);
    event.raw_message = `[CQ:image,file=${imageUrl},url=${imageUrl}]`;
    event.message = [
      {
        type: 'image',
        data: {
          file: imageUrl,
          url: imageUrl,
          summary: msg.sticker === true || msg.type === 'sticker' ? '[动画表情]' : '图片',
          ...dimensions(msg, imageUrl),
        },
      },
    ];
  } else if (msgType === 'file') {
    let fileName = '文件';
    let fileSize = 0;
    try {
      const fileObj = JSON.parse(content);
      fileName = fileObj.filename || fileObj.name || fileName;
      fileSize = fileObj.size || fileSize;
    } catch {}
    event.raw_message = `[文件: ${fileName}]`;
    event.message = [
      {
        type: 'file',
        data: { name: fileName, size: fileSize },
      },
    ];
  } else {
    // Normal text or code
    event.raw_message = content;
    event.message = [
      {
        type: 'text',
        data: { text: content },
      },
    ];

    const mention = msgType === 'text' && matchMention(content, [client.selfNickname, ...aliases]);
    if (mention) {
      // 兼容读取 at 段的扩展。原文已经包含昵称，不再渲染第二次。
      event.message.unshift({ type: 'at', data: { qq: client.selfId, text: mention, inlineFiora: true } });
    }
  }
  return event;
}
