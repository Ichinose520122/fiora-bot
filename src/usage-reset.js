import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

// The marker only affects the console. Keep the original counters and archives intact.
const file = path.join(DATA_DIR, 'usage-reset.json');

export function usageResetAt() {
  try {
    const { resetAt } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Number.isSafeInteger(resetAt) || resetAt < 0) throw new Error('Invalid usage reset time');
    return resetAt;
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
}

export function setUsageResetAt(resetAt) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify({ resetAt }), 'utf8');
  fs.renameSync(tmp, file);
}
