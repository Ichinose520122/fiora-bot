import fs from 'node:fs';
import path from 'node:path';

// 构建时保存镜像版本，运行时挂载目录始终优先。
const versions = new Map();
for (const kind of ['plugins', 'skills']) {
  for (const folder of fs.readdirSync(kind, { withFileTypes: true })) {
    if (!folder.isDirectory()) continue;
    for (const name of ['skill.json', 'plugin.json']) {
      const file = path.join(kind, folder.name, name);
      if (!fs.existsSync(file)) continue;
      const { id, version } = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (id && version) versions.set(id, version);
      break;
    }
  }
}
process.stdout.write(JSON.stringify(Object.fromEntries(versions)));
