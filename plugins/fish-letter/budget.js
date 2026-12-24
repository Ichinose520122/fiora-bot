import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../../src/config.js';

const HOUR = 3600000;

export function quiet(cfg, now) {
  const hour = new Date(now).getHours();
  const { quietStart: start, quietEnd: end } = cfg;
  if (![start, end].every(v => Number.isInteger(v) && v >= 0 && v < 24)) return true;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

// 全插件一个账本，只有日期、次数和时间戳。先记账再调用，避免重启或服务超时导致重复消费。
export function budget(now, file = path.join(DATA_DIR, 'fish-letter.json')) {
  let state = {};
  try { state = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const day = new Date(now).toDateString();
  if (state.day !== day) state = { day, images: 0, emails: 0, last: state.last || 0 };
  function save() {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file + '.tmp', JSON.stringify(state), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
  }
  return {
    trySurprise(cfg, lastMessage, random = Math.random) {
      if (state.checked || quiet(cfg, now) || !lastMessage || lastMessage <= state.last
        || now - lastMessage < HOUR / 2 || now - lastMessage > 24 * HOUR
        || !(cfg.chance > 0) || !(now - state.last >= Math.max(1, cfg.intervalHours) * HOUR)) return false;
      state.checked = true;
      const chosen = random() * 100 < cfg.chance;
      if (chosen) state.last = now;
      save();
      return chosen;
    },
    canDraw: cfg => state.images < Math.floor(cfg.dailyImages),
    canMail: cfg => state.emails < Math.floor(cfg.dailyEmails),
    countImage() { state.images++; save(); },
    countEmail() { state.emails++; save(); }
  };
}
