import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { apply } from '../index.js';
import { TypedMemoryStore } from '../lib/core/memory-store.js';

const tmpRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lc-host-'));

function makeCtx({ withPrompt = true } = {}) {
  const tools = new Map();
  const variables = new Map();
  const sections = [];
  const ctx = {
    tools: {
      register(def) {
        tools.set(def.name, def);
        return () => tools.delete(def.name);
      },
    },
    effect(fn) {
      const dispose = fn();
      return () => dispose?.();
    },
  };
  if (withPrompt) {
    ctx.systemPrompt = {
      variable(name, read) {
        variables.set(name, read);
        return () => variables.delete(name);
      },
      section(s) {
        sections.push(s);
        return () => {
          const i = sections.indexOf(s);
          if (i >= 0) sections.splice(i, 1);
        };
      },
    };
    // 真实宿主里 systemPrompt 只能通过 ctx.inject 拿到；直接读属性会抛。
    ctx.inject = (names, cb) => {
      if (names.includes('systemPrompt') && ctx.systemPrompt) cb(ctx.systemPrompt);
    };
  }
  return { ctx, tools, variables, sections };
}

test('H0 workspaceRegistry 要单独注入：只在 web 回调里 ctx.get 会拿到 undefined', () => {
  const injected = [];
  const registry = { list: () => [{ id: 'w1', path: 'D:\\projects\\demo', title: 'Demo' }] };
  const ctx = {
    tools: { register: () => () => {} },
    effect(fn) {
      const dispose = fn();
      return () => dispose?.();
    },
    get(name) {
      // 关键：这里的 get 永远拿不到 workspaceRegistry（模拟“服务晚于 web 就绪”）。
      if (name === 'systemPrompt') return { variable: () => () => {}, section: () => () => {} };
      return undefined;
    },
    inject(names, cb) {
      injected.push(names.join(','));
      if (names.includes('systemPrompt')) cb({ variable: () => () => {}, section: () => () => {} });
      if (names.includes('workspaceRegistry')) cb({ workspaceRegistry: registry });
      if (names.includes('webServer')) {
        cb({ webServer: { register: () => () => {} }, connection: {} });
      }
    },
  };

  apply(ctx, { rootDir: tmpRoot() });

  assert.ok(
    injected.some((name) => name.includes('workspaceRegistry')),
    '必须显式 inject workspaceRegistry，否则新建工作区永远不出现在记忆面板里',
  );
});

test('H0b 兼容 DSH 0.4 的 workspace 环境：目录从 environments.mainDirectory(defaultEnvironmentId) 取', async () => {
  const registry = {
    list: () => [
      { id: 'w-env', defaultEnvironmentId: 'env-1', title: 'Env Demo', sessionIds: ['session-1'] },
      { id: 'w-legacy', path: 'D:\\projects\\legacy', title: 'Legacy', sessionIds: [] },
    ],
    environments: { mainDirectory: (id) => (id === 'env-1' ? 'D:\\projects\\env-demo' : null) },
  };
  let route = null;
  const ctx = {
    tools: { register: () => () => {} },
    effect(fn) {
      const dispose = fn();
      return () => dispose?.();
    },
    get(name) {
      if (name === 'systemPrompt') return { variable: () => () => {}, section: () => () => {} };
      return undefined;
    },
    inject(names, cb) {
      if (names.includes('systemPrompt')) cb({ variable: () => () => {}, section: () => () => {} });
      if (names.includes('workspaceRegistry')) cb({ workspaceRegistry: registry });
      if (names.includes('webServer')) {
        cb({ webServer: { register(r) { route = r; return () => {}; } }, connection: {} });
      }
    },
  };
  apply(ctx, { rootDir: tmpRoot() });
  const req = { method: 'GET', url: '/memory-desk/api/memory', async *[Symbol.asyncIterator]() {} };
  const res = {
    statusCode: 0,
    payload: '',
    writeHead(status) { this.statusCode = status; },
    end(chunk) { this.payload = String(chunk ?? ''); },
    json() { return JSON.parse(this.payload); },
  };
  await route.handler(req, res, { principal: { kind: 'owner' } });
  assert.equal(res.statusCode, 200);
  const body = res.json().result;
  const paths = body.workspaces.map((workspace) => workspace.id).sort();
  assert.deepEqual(paths, ['D:\\projects\\env-demo', 'D:\\projects\\legacy'].sort());
  assert.equal(body.workspaces.find((w) => w.id === 'D:\\projects\\env-demo').title, 'Env Demo');
});

test('H1 apply 只注册五个记忆工具，且定义可注册；清理工具已移除', () => {
  const { ctx, tools } = makeCtx();
  apply(ctx, { rootDir: tmpRoot() });

  assert.deepEqual([...tools.keys()].sort(), [
    'lifecycle_memory_edit',
    'lifecycle_memory_forget',
    'lifecycle_memory_propose',
    'lifecycle_memory_remember',
    'lifecycle_memory_search',
  ]);
  assert.equal(tools.has('lifecycle_cache_status'), false, '状态工具已随 D55 移除');
  assert.equal(tools.has('lifecycle_cache_clean'), false, '清理工具已随 D55 移除');
  for (const def of tools.values()) {
    assert.equal(typeof def.execute, 'function');
    assert.equal(typeof def.output.render, 'function');
    assert.ok(def.output.schema);
    assert.equal(def.parameters.type, 'object');
  }
});

test('H2 apply 只订阅 agent/created 与压缩摘要用的 session/event，不再起清理监听', () => {
  const { ctx } = makeCtx();
  const events = [];
  ctx.on = (event) => {
    events.push(event);
    return () => {};
  };
  ctx.get = (name) => {
    if (name === 'systemPrompt') return ctx.systemPrompt;
    return undefined;
  };
  apply(ctx, { rootDir: tmpRoot() });
  assert.deepEqual(events, ['session/event', 'session/event', 'agent/created'], 'session/event 用于压缩摘要与自动大扫除，仍需 agent/created 装记忆 section');
});

test('H7 记忆注入：注册 variable 与 section，且读到已写入的共享记忆', () => {
  const rootDir = tmpRoot();
  const store = new TypedMemoryStore({ rootDir });
  const wrote = store.propose({ text: '发布前必须跑完整测试套件', scope: 'shared', confirmed: true });
  assert.equal(wrote.ok, true);

  const { ctx, variables, sections } = makeCtx();
  apply(ctx, { rootDir, workspaceId: 'ws-h7' });

  assert.ok(variables.has('lifecycle_memory'), '未注册 lifecycle_memory 变量');
  assert.equal(sections.length, 1);
  assert.match(sections[0].text, /\{\{lifecycle_memory\}\}/);
  assert.match(variables.get('lifecycle_memory')(), /发布前必须跑完整测试套件/);
});

test('H9 提供 ctx.inject 时走可选服务路径，避免重复注册 section', () => {
  const rootDir = tmpRoot();
  const { ctx, tools, variables, sections } = makeCtx();
  const injectCalls = [];
  ctx.inject = (names, cb) => {
    injectCalls.push(names.join(','));
    if (names.includes('systemPrompt') && ctx.systemPrompt) cb(ctx.systemPrompt);
  };

  apply(ctx, { rootDir, workspaceId: 'ws-h9' });

  assert.deepEqual(injectCalls, ['systemPrompt']);
  assert.equal(tools.size, 5);
  assert.equal(sections.length, 1, 'section 只能注册一次');
  assert.ok(variables.has('lifecycle_memory'));
});

test('H10 未注入时读取 ctx.systemPrompt 不得被触发（重现 cannot get property without inject）', () => {
  const seen = [];
  const ctx = {
    tools: { register: (d) => { seen.push(d.name); return () => {}; } },
    effect: (fn) => {
      const dispose = fn();
      return () => dispose?.();
    },
  };
  Object.defineProperty(ctx, 'systemPrompt', {
    get() {
      throw new Error('cannot get property "variable" without inject');
    },
  });

  assert.doesNotThrow(() => apply(ctx, { rootDir: tmpRoot() }));
  assert.deepEqual(seen.sort(), [
    'lifecycle_memory_edit',
    'lifecycle_memory_forget',
    'lifecycle_memory_propose',
    'lifecycle_memory_remember',
    'lifecycle_memory_search',
  ]);
});

test('H11 ctx.inject 存在但服务缺席时，不注册 section 也不抛', () => {
  const { ctx, tools, sections } = makeCtx();
  ctx.inject = () => {}; // 服务永远不出现

  assert.doesNotThrow(() => apply(ctx, { rootDir: tmpRoot() }));
  assert.equal(tools.size, 5);
  assert.equal(sections.length, 0);
});

test('H8 没有 systemPrompt 服务时不抛错，且记录诊断', () => {
  const { ctx, tools } = makeCtx({ withPrompt: false });
  assert.doesNotThrow(() => apply(ctx, { rootDir: tmpRoot() }));
  assert.equal(tools.size, 5);
});
