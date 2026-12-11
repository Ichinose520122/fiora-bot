import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadPlugins, unloadSkill } from '../src/plugin-loader.js';
import { getTool } from '../src/tool-registry.js';

test('hot reload refreshes local imports and preserves existing tools when setup fails', async (t) => {
  const id = 'reload-fixture';
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fiora-plugin-reload-'));
  t.after(() => {
    unloadSkill(id);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const plugins = path.join(root, 'plugins');
  const extension = path.join(plugins, id);
  fs.mkdirSync(extension, { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ type: 'module' }));
  fs.writeFileSync(path.join(extension, 'plugin.json'), JSON.stringify({ id, name: id, version: '1.0.0', apiVersion: 1 }));

  const write = (name, source) => fs.writeFileSync(path.join(extension, name), source);
  const load = () => loadPlugins({ roots: { plugins, skills: path.join(root, 'skills') }, log() {} });
  const tool = name => getTool(`${id}__${name}`);
  const entry = `
    import { value } from './helper.js';
    export async function setup(api) {
      api.registerTool({ id: 'value', name: 'Read', execute: () => value });
      api.registerTool({ id: 'keep', name: 'Keep', execute: () => 'old tool' });
    }
  `;
  write('leaf.js', "export const value = 'first';");
  write('helper.js', "export { value } from './leaf.js';");
  write('index.js', entry);
  assert.equal((await load()).loaded.length, 1);
  assert.equal(tool('value').execute(), 'first');

  write('leaf.js', "export const value = 'second';");
  assert.equal((await load()).loaded.length, 1);
  assert.equal(tool('value').execute(), 'second');
  const previous = tool('value');

  write('index.js', `
    export async function setup(api) {
      api.registerTool({ id: 'value', name: 'Bad replacement', execute: () => 'broken' });
      api.registerTool({ id: 'partial', name: 'Partial', execute: () => 'broken' });
      throw new Error('setup failed after registering tools');
    }
  `);
  assert.equal((await load()).failed.length, 1);
  assert.equal(tool('value'), previous);
  assert.equal(tool('keep').execute(), 'old tool');
  assert.equal(tool('partial'), null);

  write('index.js', entry.replace(/\s+api.registerTool\(\{ id: 'keep'.+\n/, '\n'));
  assert.equal((await load()).loaded.length, 1);
  assert.equal(tool('value').execute(), 'second');
  assert.equal(tool('keep'), null);
});
