// 聚焦测试：scripts/dsh-mcp.mjs
// 运行：pixi run test（= node --test scripts/test-*.mjs）
//
// 覆盖 DSH profile 用户层 patch 的合并逻辑：
//   1. 空文件 / 只有注释 / dsh 生成的 `[]` → 追加 MCP 条目；
//   2. 已有其它 patch 条目 → 保留并追加；
//   3. 已注册 → 幂等；
//   4. 生成条目包含 dsh-mcp-client 所需的 stdio 字段，并显式关闭启动失败致命化。

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildMcpPatch,
  defaultPatchPath,
  hasMcpEntry,
  mergeMcpPatch,
  registerMcp,
} from './dsh-mcp.mjs';

test('buildMcpPatch 生成 dsh-mcp-client 的 stdio 配置', () => {
  const block = buildMcpPatch({ command: '/opt/bin/biomcp', cwd: '/home/ubuntu' });
  assert.match(block, /- insert:/);
  assert.match(block, /id: mcp-biomcp/);
  assert.match(block, /name: '@deepseek-ai\/dsh-mcp-client'/);
  assert.match(block, /serverName: "biomcp"/);
  assert.match(block, /transport: stdio/);
  assert.match(block, /command: "\/opt\/bin\/biomcp"/);
  assert.match(block, /args: \[serve\]/);
  assert.match(block, /cwd: "\/home\/ubuntu"/);
  assert.match(block, /failOnStartupError: false/);
});

test('mergeMcpPatch 处理空文件、注释和 dsh 的 [] 占位', () => {
  const block = buildMcpPatch({ command: '/opt/bin/biomcp', cwd: '/home/ubuntu' });

  const empty = mergeMcpPatch('', block);
  assert.equal(empty.changed, true);
  assert.equal(empty.text, block);

  const placeholder = mergeMcpPatch('# user patch layer\n[]\n', block);
  assert.equal(placeholder.changed, true);
  assert.equal(placeholder.text, `# user patch layer\n${block}`);

  const commentsOnly = mergeMcpPatch('# comment only\n', block);
  assert.equal(commentsOnly.changed, true);
  assert.equal(commentsOnly.text, `# comment only\n${block}`);
});

test('mergeMcpPatch 保留已有 patch 条目并追加 MCP', () => {
  const existing = '- id: llm-pi-ai\n  config:\n    providers: {}\n';
  const block = buildMcpPatch({ command: '/opt/bin/biomcp', cwd: '/home/ubuntu' });
  const merged = mergeMcpPatch(existing, block);
  assert.equal(merged.changed, true);
  assert.equal(merged.text, `${existing}${block}`);
  assert.ok(merged.text.startsWith('- id: llm-pi-ai\n'));
});

test('mergeMcpPatch 对已注册的 patch 幂等', () => {
  const block = buildMcpPatch({ command: '/opt/bin/biomcp', cwd: '/home/ubuntu' });
  const first = mergeMcpPatch('[]\n', block);
  const second = mergeMcpPatch(first.text, block);
  assert.equal(second.changed, false);
  assert.equal(second.text, first.text);
  assert.equal(first.text.match(/id: mcp-biomcp/g).length, 1);
  assert.ok(hasMcpEntry(first.text));
});

test('registerMcp 写文件并可重复执行', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mcp-'));
  const patchPath = path.join(dir, 'profiles', 'multica', 'cordis.patch.yml');
  try {
    fs.mkdirSync(path.dirname(patchPath), { recursive: true });
    fs.writeFileSync(patchPath, '[]\n');

    const first = registerMcp({
      patchPath,
      command: '/opt/bin/biomcp',
      cwd: '/home/ubuntu',
    });
    assert.equal(first.changed, true);
    const written = fs.readFileSync(patchPath, 'utf8');
    assert.ok(written.includes('id: mcp-biomcp'));
    assert.ok(!/^\s*\[\s*\]\s*$/m.test(written));

    const second = registerMcp({
      patchPath,
      command: '/opt/bin/biomcp',
      cwd: '/home/ubuntu',
    });
    assert.equal(second.changed, false);
    assert.equal(fs.readFileSync(patchPath, 'utf8'), written);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('defaultPatchPath 遵循 DSH_HOME / DSH_PROFILE', () => {
  assert.equal(
    defaultPatchPath({ DSH_HOME: '/srv/dsh', DSH_PROFILE: 'work' }),
    path.join('/srv/dsh', 'profiles', 'work', 'cordis.patch.yml'),
  );
  assert.ok(defaultPatchPath({}).endsWith(path.join('.dsh', 'profiles', 'multica', 'cordis.patch.yml')));
});
