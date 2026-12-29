// Fiora v1 提供会话、文本和图片。OneBot 兼容入口不能代替平台未实现的操作。
const unsupported = new Set(['send_poke', 'read_forward']);
const imageTools = new Set(['send_sticker', 'send_image']);
const textTools = new Set(['send_message', 'send_to']);

export function supportsTool(tool, capabilities) {
  if (unsupported.has(tool.id) || tool.skillId === 'qq-self') return false;
  if (imageTools.has(tool.id)) return capabilities?.send?.image !== false;
  if (textTools.has(tool.id)) return capabilities?.send?.text !== false;
  return true;
}

const descriptions = {
  send_message: '发送普通文字到当前会话。messages 传字符串发一条，传字符串数组分多条发送。',
  get_recent_messages: '往前翻当前会话的历史记录。保留返回的字符串 messageId，可用于查详情或看图。',
  get_active_members: '查看当前会话最近活跃的成员 ID、名字、最近发言时间和发言数。',
  get_message_detail: '按 Fiora 消息 ID 查看完整文本、发送者和时间。使用记录中 # 后的字符串。',
  get_message_images: '查看消息中的图片或表情。使用记录中 # 后的字符串。',
  memory_remove: '按用户 ID 或名称删除过时的成员印象，两者都不传则删除全部印象。'
};

export function fioraTools(tools, capabilities) {
  return tools.filter(tool => supportsTool(tool, capabilities)).map(tool => {
    if (tool.skillId) return tool;
    const properties = { ...tool.parameters.properties };
    if (imageTools.has(tool.id) || tool.id === 'send_message') {
      delete properties.replyToMessageId;
      delete properties.atUserId;
    }
    if (properties.messageId) properties.messageId = { type: 'string', description: '消息 # 后的完整字符串 ID' };
    if (properties.userId) properties.userId = { type: 'string', description: '成员的完整用户 ID' };
    if (tool.id === 'memory_remove') properties.target = { type: 'string', description: '成员名称' };
    if (tool.id === 'send_to') properties.targetChatKey = { type: 'string', description: '使用 get_chats 返回的完整 chatKey' };
    return { ...tool, description: descriptions[tool.id] || tool.description, parameters: { ...tool.parameters, properties } };
  });
}

// 只适配随仓库发过的角色卡条款。自定义人设与磁盘上的历史配置保持原样。
export function platformPersona(persona, platform) {
  if (platform !== 'fiora' || !persona?.roleText) return persona;
  const roleText = String(persona.roleText)
    .replace('DeepSeek 小鲸鱼 —— QQ 群友版', 'DeepSeek 小鲸鱼 —— Fiora 群友版')
    .replace('以 AI 身份混在 QQ 群里', '以 AI 身份混在 Fiora 群里')
    .replace(/^16\. replyToMessageId 是你正常可用的引用能力.*$/gm, '16. 若需要说明正在回复谁，直接在普通消息里称呼对方。')
    .replace(/^19\. 拍一拍：send_poke 可以拍群友.*$/gm, '19. 用普通文字或表情和群友互动。')
    .replace('需要点名/引用时传 atUserId / replyToMessageId。', '');
  return { ...persona, roleText };
}
