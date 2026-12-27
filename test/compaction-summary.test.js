import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  clipText,
  extractSummaryText,
  installCompactionSummary,
  normalizeCompactionSummaryConfig,
  summarizeCompactionWithLlm,
} from '../lib/host/compaction-summary.js';
import { HostRuntime } from '../lib/host/runtime.js';
import { TypedMemoryStore } from '../lib/core/memory-store.js';
import { formatSearchResult } from '../lib/host/tools.js';

// D59：上下文压缩时自动摘要写入工作区记忆，限制字数。

const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lc-compaction-'));

function makeRuntime(config = {}, workspaceId = 'C:\\ws') {
  return new HostRuntime({ rootDir: tmpRoot(), workspaceId, config });
}

function makeLlm(reply, { finish = { kind: 'stop' }, throwOnStream = false } = {}) {
  const calls = [];
  return {
    calls,
    stream(options) {
      calls.push(options);
      if (throwOnStream) throw new Error('llm down');
      return (async function* () {
        yield { type: 'block-start', index: 0, blockType: 'text' };
        const pieces = Array.from(String(reply)).reduce((out, ch, i) => {
          if (i % 20 === 0) out.push('');
          out[out.length - 1] += ch;
          return out;
        }, []);
        for (const piece of pieces) {
          if (piece) yield { type: 'text-delta', index: 0, text: piece };
        }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: String(reply) } };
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
        const i = listeners.findIndex((item) => item.listener === listener);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
    get(name) {
      return name === 'llm' ? llm : undefined;
    },
    fire(session, event) {
      for (const item of listeners.filter((entry) => entry.name === 'session/event')) {
        item.listener(session, event);
      }
    },
  };
}

const summaryEvent = (data = {}) => ({
  type: 'compaction/summary',
  data: {
    compactionId: 'c1',
    summary: [{ type: 'text', text: '我们修好了记忆注入，并决定压缩时自动写摘要。' }],
    provider: 'p',
    model: 'm',
    ...data,
  },
});
const endEvent = (data = {}) => ({
  type: 'compaction/end',
  data: { compactionId: 'c1', turn: 1, ...data },
});
const session = { id: 's1', header: { cwd: 'C:\\ws' } };

test('CS1 normalizeCompactionSummaryConfig 默认开启 500 字，false 或对象可配', () => {
  assert.deepEqual(normalizeCompactionSummaryConfig(undefined), { enabled: true, maxChars: 500 });
  assert.deepEqual(normalizeCompactionSummaryConfig(true), { enabled: true, maxChars: 500 });
  assert.deepEqual(normalizeCompactionSummaryConfig(false), { enabled: false, maxChars: 500 });
  assert.deepEqual(normalizeCompactionSummaryConfig({ enabled: false }), { enabled: false, maxChars: 500 });
  assert.deepEqual(normalizeCompactionSummaryConfig({ maxChars: 123 }), { enabled: true, maxChars: 123 });
  assert.deepEqual(normalizeCompactionSummaryConfig({ maxChars: 0 }), { enabled: true, maxChars: 500 });
  assert.deepEqual(normalizeCompactionSummaryConfig({ maxChars: 'bad' }), { enabled: true, maxChars: 500 });
});

test('CS2 extractSummaryText 只取 text 块并按行拼接', () => {
  assert.equal(
    extractSummaryText([
      { type: 'text', text: '第一行' },
      { type: 'image', attachment: {} },
      { type: 'text', text: '  第二行  ' },
    ]),
    '第一行\n  第二行',
  );
  assert.equal(extractSummaryText(null), '');
  assert.equal(extractSummaryText([{ type: 'image' }]), '');
});

test('CS3 clipText 按代码点截断，emoji 不被拆开且长度不超限', () => {
  assert.equal(clipText('  短文本  ', 10), '短文本');
  assert.equal(clipText('abcdefghij', 10), 'abcdefghij');
  const clipped = clipText('abcdefghij', 5);
  assert.equal(clipped, 'abcd…');
  assert.equal(Array.from(clipped).length, 5);
  const emoji = clipText('😀😀😀😀', 3);
  assert.equal(Array.from(emoji).length, 3);
  assert.equal(Array.from(emoji).every((ch) => ch.length >= 1), true);
  assert.equal(clipText('abc', 1), 'a');
});

test('CS4 summarizeCompactionWithLlm 用宿主 llm.stream 调模型并收集 text-delta', async () => {
  const llm = makeLlm('压缩后的长期结论');
  const result = await summarizeCompactionWithLlm(llm, {
    provider: 'p',
    model: 'm',
    sourceText: '很长的压缩摘要',
    maxChars: 50,
    sessionId: 's1',
  });
  assert.deepEqual(result, { ok: true, text: '压缩后的长期结论' });
  assert.equal(llm.calls.length, 1);
  const call = llm.calls[0];
  assert.equal(call.provider, 'p');
  assert.equal(call.model, 'm');
  assert.equal(call.messages[0].role, 'user');
  assert.match(call.messages[0].content[0].text, /很长的压缩摘要/);
  assert.match(call.system, /50 个字符/);
  assert.equal(call.sessionId, 's1');
});

test('CS5 summarizeCompactionWithLlm 对缺服务/缺路由/失败终止/超长输出都给出明确结果', async () => {
  assert.equal((await summarizeCompactionWithLlm(null, { provider: 'p', model: 'm', sourceText: 'x', maxChars: 20 })).code, 'llm_unavailable');
  assert.equal((await summarizeCompactionWithLlm(makeLlm('x'), { provider: '', model: '', sourceText: 'x', maxChars: 20 })).code, 'llm_route_missing');
  const errored = await summarizeCompactionWithLlm(makeLlm('x', { finish: { kind: 'max-tokens' } }), {
    provider: 'p',
    model: 'm',
    sourceText: 'x',
    maxChars: 20,
  });
  assert.equal(errored.ok, false);
  assert.equal(errored.code, 'max_tokens');
  const exc = await summarizeCompactionWithLlm(makeLlm('x', { throwOnStream: true }), {
    provider: 'p',
    model: 'm',
    sourceText: 'x',
    maxChars: 20,
  });
  assert.equal(exc.ok, false);
  assert.equal(exc.code, 'llm_error');
  const clipped = await summarizeCompactionWithLlm(makeLlm('0123456789'), {
    provider: 'p',
    model: 'm',
    sourceText: 'x',
    maxChars: 5,
  });
  assert.equal(clipped.ok, true);
  assert.equal(clipped.text, '0123…');
  assert.equal(Array.from(clipped.text).length, 5);
});

test('CS6 runtime.recordCompactionSummary 截断字数、写入工作区并标记 author/kind', async () => {
  const runtime = makeRuntime({ compactionSummary: { maxChars: 12 } });
  const r = await runtime.recordCompactionSummary({
    workspaceId: 'C:\\ws',
    sessionId: 's1',
    text: '这是一条很长很长的压缩摘要，需要被截断到十二个字以内。',
  });
  assert.equal(r.ok, true);
  assert.equal(r.code, 'inserted');
  const entries = runtime.memory.list({ scope: 'workspace', workspaceId: 'C:\\ws' });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].author, 'compaction');
  assert.equal(entries[0].kind, 'compaction-summary');
  assert.equal(entries[0].sessionId, 's1');
  assert.ok(Array.from(entries[0].text).length <= 12);
  const panel = runtime.memoryPanel({ workspaces: [] });
  assert.equal(panel.workspaces[0].entries[0].author, 'compaction');
  assert.equal(panel.workspaces[0].entries[0].kind, 'compaction-summary');
  assert.deepEqual(panel.compactionSummary, { enabled: true, maxChars: 12 });
});

test('CS7 addCompactionSummary 每个工作区只保留最新一条摘要，旧的 supersedes 留档', () => {
  const rootDir = tmpRoot();
  const store = new TypedMemoryStore({ rootDir });
  store.addUserEntry({ scope: 'workspace', workspaceId: 'ws-a', text: '普通规则：先跑测试' });
  const first = store.addCompactionSummary({ workspaceId: 'ws-a', sessionId: 's1', text: '第一次摘要' });
  assert.equal(first.ok, true);
  assert.equal(first.code, 'inserted');
  const second = store.addCompactionSummary({ workspaceId: 'ws-a', sessionId: 's2', text: '第二次摘要' });
  assert.equal(second.ok, true);
  assert.equal(second.code, 'edited');
  assert.equal(second.supersedes, first.id);
  const active = store.list({ scope: 'workspace', workspaceId: 'ws-a' });
  assert.equal(active.length, 2, '普通条目 + 最新摘要');
  assert.equal(active.filter((e) => e.kind === 'compaction-summary').length, 1);
  assert.equal(active.find((e) => e.kind === 'compaction-summary').text, '第二次摘要');
  const all = store.list({ scope: 'workspace', workspaceId: 'ws-a', includeSuperseded: true });
  const old = all.find((e) => e.id === first.id);
  assert.equal(old.supersededBy, second.id, '旧摘要必须留档可审计');
  // 同一文本再写一次：不新增版本，只刷新时间。
  const same = store.addCompactionSummary({ workspaceId: 'ws-a', sessionId: 's3', text: '第二次摘要' });
  assert.equal(same.code, 'deduped_exact');
  assert.equal(same.id, second.id);
  // 别的工区互不影响。
  store.addCompactionSummary({ workspaceId: 'ws-b', sessionId: 's1', text: '另一个工区的摘要' });
  assert.equal(store.list({ scope: 'workspace', workspaceId: 'ws-b' }).length, 1);
  // 模型改写摘要后仍保持摘要身份，下一次压缩才能继续取代它。
  const edited = store.editEntry(second.id, { text: '模型改写后的摘要', author: 'model' });
  assert.equal(edited.ok, true);
  assert.equal(edited.entry.kind, 'compaction-summary');
  const third = store.addCompactionSummary({ workspaceId: 'ws-a', sessionId: 's4', text: '第三次摘要' });
  assert.equal(third.supersedes, edited.id);
});

test('CS8 注入优先放压缩摘要并带 [压缩摘要] 标签，检索结果标注作者', () => {
  const runtime = makeRuntime();
  runtime.memory.addUserEntry({ scope: 'workspace', workspaceId: 'C:\\ws', text: '普通规则一：提交信息用中文' });
  runtime.memory.addCompactionSummary({
    workspaceId: 'C:\\ws',
    sessionId: 's1',
    text: '修复了记忆压缩写入，决定每次压缩自动摘要。',
  });
  runtime.rememberHint('C:\\ws', '提交信息用什么语言');
  const text = runtime.workspaceMemoryText('C:\\ws');
  assert.ok(text.indexOf('[压缩摘要]') >= 0);
  assert.ok(text.indexOf('修复了记忆压缩写入') < text.indexOf('普通规则一'), '摘要排在普通条目之前');
  const hit = runtime.memory.search({ query: '记忆压缩摘要', workspaceId: 'C:\\ws' });
  assert.ok(hit.items.some((item) => item.kind === 'compaction-summary'));
  const formatted = formatSearchResult('记忆压缩摘要', hit);
  assert.match(formatted, /压缩摘要/);
});

test('CS9 压缩成功（summary + end 无 error）自动生成摘要，失败不写', async () => {
  const runtime = makeRuntime({ compactionSummary: { maxChars: 40 } });
  let reply = '第一版摘要：记忆改为压缩时自动摘要。';
  const llm = {
    calls: [],
    stream(options) {
      this.calls.push(options);
      const text = reply;
      return (async function* () {
        yield { type: 'text-delta', index: 0, text };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const ctx = makeCtx({ llm });
  const dispose = installCompactionSummary(ctx, runtime);
  assert.equal(ctx.listeners.length, 1);
  assert.equal(ctx.listeners[0].name, 'session/event');
  assert.deepEqual(ctx.listeners[0].options, { global: true });

  // 失败压缩：有 summary 但 end 带 error，不能写入。
  ctx.fire(session, summaryEvent({ compactionId: 'bad1' }));
  ctx.fire(session, endEvent({ compactionId: 'bad1', error: 'summary failed' }));
  await dispose.waitIdle();
  assert.equal(runtime.memory.list({ scope: 'workspace', workspaceId: 'C:\\ws' }).length, 0);

  // 只有 summary 没有 end：不能写入。
  ctx.fire(session, summaryEvent({ compactionId: 'pending1' }));
  await dispose.waitIdle();
  assert.equal(runtime.memory.list({ scope: 'workspace', workspaceId: 'C:\\ws' }).length, 0);

  // 成功压缩：summary + end 无 error。
  ctx.fire(session, summaryEvent({ compactionId: 'good1' }));
  ctx.fire(session, endEvent({ compactionId: 'good1' }));
  await dispose.waitIdle();
  const entries = runtime.memory.list({ scope: 'workspace', workspaceId: 'C:\\ws' });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].author, 'compaction');
  assert.equal(entries[0].text, '第一版摘要：记忆改为压缩时自动摘要。');
  assert.equal(llm.calls.length, 1, '成功压缩只调一次摘要模型');
  assert.equal(runtime.lastCompactionSummary?.source, 'llm');
  // 再压缩一次会 supersede 上一条。
  const firstId = entries[0].id;
  reply = '第二版摘要：第二轮压缩继续摘要。';
  ctx.fire(session, summaryEvent({ compactionId: 'good2', summary: [{ type: 'text', text: '第二轮摘要' }] }));
  ctx.fire(session, endEvent({ compactionId: 'good2' }));
  await dispose.waitIdle();
  const active = runtime.memory.list({ scope: 'workspace', workspaceId: 'C:\\ws' });
  assert.equal(active.length, 1);
  assert.equal(active[0].text, '第二版摘要：第二轮压缩继续摘要。');
  assert.equal(active[0].supersedes, firstId);
  const all = runtime.memory.list({ scope: 'workspace', workspaceId: 'C:\\ws', includeSuperseded: true });
  assert.equal(all.find((e) => e.id === firstId).supersededBy, active[0].id);
  dispose();
  assert.equal(ctx.listeners.length, 0);
});

test('CS10 摘要模型失败时退回截断后的 DSH 压缩摘要，不阻塞', async () => {
  const runtime = makeRuntime({ compactionSummary: { maxChars: 20 } });
  const ctx = makeCtx({ llm: makeLlm('x', { throwOnStream: true }) });
  const dispose = installCompactionSummary(ctx, runtime);
  ctx.fire(session, summaryEvent({ compactionId: 'c-down' }));
  ctx.fire(session, endEvent({ compactionId: 'c-down' }));
  await dispose.waitIdle();
  const entries = runtime.memory.list({ scope: 'workspace', workspaceId: 'C:\\ws' });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].author, 'compaction');
  assert.ok(Array.from(entries[0].text).length <= 20);
  assert.ok(runtime.diagnostics.some((line) => /compaction summary llm: llm_error/.test(line)));
  assert.equal(runtime.lastCompactionSummary?.source, 'fallback');
  dispose();
});

test('CS11 compactionSummary.enabled=false 时不注册监听，不自动写入', async () => {
  const runtime = makeRuntime({ compactionSummary: false });
  const ctx = makeCtx({ llm: makeLlm('x') });
  const dispose = installCompactionSummary(ctx, runtime);
  assert.equal(ctx.listeners.length, 0);
  await dispose.waitIdle();
  assert.equal(runtime.memory.list().length, 0);
});
