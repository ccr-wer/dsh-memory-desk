import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { TypedMemoryStore } from '../lib/core/memory-store.js';
import { HostRuntime } from '../lib/host/runtime.js';
import {
  DEFAULT_MAINTENANCE,
  installMemoryMaintenance,
  normalizeMaintenanceConfig,
  parseConsolidatedOutput,
  runMaintenanceNow,
} from '../lib/host/maintenance.js';

// D61：自动大扫除合并 + 一键清理历史版本。

const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lc-maint-'));

function makeRuntime(config = {}) {
  return new HostRuntime({ rootDir: tmpRoot(), workspaceId: 'ws-a', config });
}

function makeLlm(reply, { throwOnStream = false, finish = { kind: 'stop' } } = {}) {
  const calls = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      if (throwOnStream) throw new Error('llm down');
      const text = typeof reply === 'function' ? reply(options) : reply;
      return (async function* () {
        yield { type: 'text-delta', index: 0, text };
        yield { type: 'finish', reason: finish };
      })();
    },
  };
}

function makeCtx({ llm = null } = {}) {
  const listeners = [];
  return {
    listeners,
    on(name, listener, options) {
      listeners.push({ name, listener, options });
      return () => {
        const i = listeners.findIndex((entry) => entry.listener === listener);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
    get(name) {
      if (name === 'llm') return llm;
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'p', model: 'm' }) };
      return undefined;
    },
  };
}

test('MT1 normalizeMaintenanceConfig 默认开启，false/对象/0 定时可配', () => {
  assert.deepEqual(normalizeMaintenanceConfig(undefined), { ...DEFAULT_MAINTENANCE });
  assert.equal(normalizeMaintenanceConfig(false).enabled, false);
  const c = normalizeMaintenanceConfig({
    enabled: true,
    maxEntries: 5,
    maxBytes: 900,
    entryMaxChars: 120,
    checkIntervalMs: 0,
    debounceMs: 0,
    checkOnStart: false,
    provider: 'p',
    model: 'm',
  });
  assert.equal(c.maxEntries, 5);
  assert.equal(c.maxBytes, 900);
  assert.equal(c.entryMaxChars, 120);
  assert.equal(c.checkIntervalMs, 0);
  assert.equal(c.debounceMs, 0);
  assert.equal(c.checkOnStart, false);
  assert.equal(c.provider, 'p');
  assert.equal(normalizeMaintenanceConfig({ maxEntries: 'bad' }).maxEntries, DEFAULT_MAINTENANCE.maxEntries);
});

test('MT2 parseConsolidatedOutput 解析 JSON/代码围栏，按条目上限与字数截断', () => {
  const cfg = { maxEntries: 2, entryMaxChars: 5 };
  assert.deepEqual(parseConsolidatedOutput('["abcdef","xy"]', cfg), ['abcd…', 'xy']);
  assert.deepEqual(parseConsolidatedOutput('```json\n["第一条","第二条","第三条"]\n```', cfg), ['第一条', '第二条']);
  assert.equal(parseConsolidatedOutput('not json', cfg), null);
  assert.equal(parseConsolidatedOutput('[]', cfg), null);
  assert.equal(parseConsolidatedOutput('["  ",""]', cfg), null);
});

test('MT3 pruneHistory 物理清理被取代/被忘掉条目，保留活跃条目并清掉悬空引用', () => {
  const rootDir = tmpRoot();
  const store = new TypedMemoryStore({ rootDir });
  store.addUserEntry({ scope: 'workspace', workspaceId: 'ws-a', text: '旧版本规则' });
  const old = store.list({ scope: 'workspace', workspaceId: 'ws-a' })[0];
  store.editEntry(old.id, { text: '新版本规则', author: 'user' });
  store.addUserEntry({ scope: 'workspace', workspaceId: 'ws-a', text: '要被忘掉的规则' });
  const forgotten = store.list({ scope: 'workspace', workspaceId: 'ws-a' }).find((e) => e.text === '要被忘掉的规则');
  store.forgetEntry(forgotten.id, { author: 'model' });
  store.addUserEntry({ scope: 'workspace', workspaceId: 'ws-a', text: '保留规则' });

  const before = store.historyStats();
  assert.equal(before.active, 2);
  assert.equal(before.history, 2);
  assert.equal(before.superseded, 1);
  assert.equal(before.forgotten, 1);
  assert.equal(before.total, 4);

  const r = store.pruneHistory();
  assert.equal(r.ok, true);
  assert.equal(r.removed, 2);
  assert.ok(r.freedBytes > 0);
  assert.equal(r.kept, 2);
  const after = store.historyStats();
  assert.equal(after.history, 0);
  assert.equal(after.active, 2);
  assert.equal(after.fileBytes, r.bytesAfter);
  const active = store.list({ scope: 'workspace', workspaceId: 'ws-a' });
  assert.equal(active.find((e) => e.text === '新版本规则').supersedes, null, '被清掉的旧版本引用要置空');
  assert.equal(store.pruneHistory().removed, 0, '重复清理是幂等的');
});

test('MT4 replaceWithConsolidated 用整理后的条目替换活跃条目，旧条目 supersede 留档', () => {
  const runtime = makeRuntime();
  runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: 'ws-a', text: '规则一' });
  runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: 'ws-a', text: '规则二' });
  runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: 'ws-a', text: '规则三' });
  const before = runtime.memory.list({ scope: 'workspace', workspaceId: 'ws-a' });
  const r = runtime.memory.replaceWithConsolidated({
    workspaceId: 'ws-a',
    texts: ['合并规则 A', '规则三'],
    author: 'maintenance',
  });
  assert.equal(r.ok, true);
  assert.equal(r.code, 'consolidated');
  assert.equal(r.created, 1);
  assert.equal(r.kept, 1);
  assert.equal(r.superseded, 2);
  const active = runtime.memory.list({ scope: 'workspace', workspaceId: 'ws-a' });
  assert.equal(active.length, 2);
  const merged = active.find((e) => e.text === '合并规则 A');
  assert.equal(merged.author, 'maintenance');
  assert.equal(merged.kind, 'consolidated-memory');
  assert.ok(active.some((e) => e.text === '规则三'));
  const all = runtime.memory.list({ scope: 'workspace', workspaceId: 'ws-a', includeSuperseded: true });
  for (const old of before) {
    if (old.text === '规则三') continue;
    assert.equal(all.find((e) => e.id === old.id).supersededBy, merged.id);
  }
  assert.equal(runtime.memory.historyStats().superseded, 2);
});

test('MT5 runMaintenanceNow 超阈值时用 LLM 合并工作区条目，不动共享层和未超限工作区', async () => {
  const runtime = makeRuntime({
    maintenance: { maxEntries: 2, maxBytes: 999999, debounceMs: 0, checkIntervalMs: 0, checkOnStart: false },
  });
  for (const text of ['规则一', '规则二', '规则三', '规则四']) {
    runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: 'ws-a', text });
  }
  runtime.memory.addUserEntry({ scope: 'shared', text: '共享规则不能被自动改' });
  runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: 'ws-other', text: '另一个工区一条' });
  const llm = makeLlm('["合并后的规则一","合并后的规则二"]');
  const ctx = makeCtx({ llm });
  const result = await runMaintenanceNow({ ctx, runtime });
  assert.equal(result.ok, true);
  assert.equal(result.candidates, 1);
  assert.equal(result.merged.length, 1);
  assert.equal(result.merged[0].ok, true);
  assert.equal(llm.calls.length, 1);
  assert.match(llm.calls[0].messages[0].content[0].text, /规则一/);
  assert.equal(llm.calls[0].provider, 'p');
  assert.equal(runtime.memory.list({ scope: 'workspace', workspaceId: 'ws-a' }).length, 2);
  assert.equal(runtime.memory.list({ scope: 'shared' }).length, 1);
  assert.equal(runtime.memory.list({ scope: 'workspace', workspaceId: 'ws-other' }).length, 1);
  assert.equal(runtime.memory.historyStats().superseded, 4);
});

test('MT6 runMaintenanceNow 未超阈值不调用 LLM；LLM 失败时记忆不变', async () => {
  const under = makeRuntime({
    maintenance: { maxEntries: 10, maxBytes: 999999, checkIntervalMs: 0, debounceMs: 0, checkOnStart: false },
  });
  under.memory.addUserEntry({ scope: 'workspace', workspaceId: 'ws-a', text: '一' });
  const llm = makeLlm('["合并"]');
  const r1 = await runMaintenanceNow({ ctx: makeCtx({ llm }), runtime: under });
  assert.equal(r1.ok, true);
  assert.equal(r1.candidates, 0);
  assert.equal(llm.calls.length, 0);

  const over = makeRuntime({
    maintenance: { maxEntries: 2, maxBytes: 999999, checkIntervalMs: 0, debounceMs: 0, checkOnStart: false },
  });
  for (const text of ['甲', '乙', '丙']) over.memory.addUserEntry({ scope: 'workspace', workspaceId: 'ws-a', text });
  const failing = makeLlm('x', { throwOnStream: true });
  const r2 = await runMaintenanceNow({ ctx: makeCtx({ llm: failing }), runtime: over });
  assert.equal(r2.ok, true);
  assert.equal(r2.merged[0].ok, false);
  assert.equal(over.memory.list({ scope: 'workspace', workspaceId: 'ws-a' }).length, 3, '失败不能删改记忆');
  assert.ok(over.diagnostics.some((line) => /maintenance ws-a: llm_error/.test(line)));
});

test('MT7 禁用时不监听/不改记忆', async () => {
  const runtime = makeRuntime({ maintenance: false });
  const ctx = makeCtx({ llm: makeLlm('["x"]') });
  const dispose = installMemoryMaintenance(ctx, runtime);
  assert.equal(ctx.listeners.length, 0);
  const r = await runMaintenanceNow({ ctx, runtime });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'disabled');
  await dispose.waitIdle();
});

test('MT8 installMemoryMaintenance 监听 session/event，turn/end 后防抖触发合并', async () => {
  const runtime = makeRuntime({
    maintenance: { maxEntries: 2, maxBytes: 999999, debounceMs: 0, checkIntervalMs: 0, checkOnStart: false },
  });
  for (const text of ['一', '二', '三']) runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: 'ws-a', text });
  const ctx = makeCtx({ llm: makeLlm('["整理后一","整理后二"]') });
  const dispose = installMemoryMaintenance(ctx, runtime);
  assert.equal(ctx.listeners.length, 1);
  assert.equal(ctx.listeners[0].name, 'session/event');
  assert.deepEqual(ctx.listeners[0].options, { global: true });
  ctx.listeners[0].listener({ id: 's1', requestHeader: () => ({ config: { provider: 'p', model: 'm' } }) }, { type: 'turn/end' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  await dispose.waitIdle();
  assert.equal(runtime.memory.list({ scope: 'workspace', workspaceId: 'ws-a' }).length, 2);
  assert.ok(runtime.lastMaintenance?.merged?.some((item) => item.ok));
  dispose();
  assert.equal(ctx.listeners.length, 0);
});
