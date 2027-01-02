import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  listSessions,
  resolveSession,
  trashSession,
  isValidSessionId,
  readSessionTitle,
  readSessionHeader,
  normalizeSessionId,
} from '../lib/host/session-store.js';

// Z 系列：会话清单与“移到回收站”。
// 判定都在文件系统层面，所以用真目录真文件，不用 mock。

const UUID_A = '94f60096-4603-4885-a34f-a99f2693c5a9';
const UUID_B = '9924cb1b-b1ec-41a5-b93c-cc447e92652d';

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-sessions-'));
  const sessionsDir = path.join(root, 'sessions');
  const trashDir = path.join(root, 'lifecycle-cache', 'trash');
  fs.mkdirSync(path.join(sessionsDir, 'ws-a', `session-${UUID_A}`), { recursive: true });
  fs.mkdirSync(path.join(sessionsDir, 'ws-b', `session-${UUID_B}`), { recursive: true });
  fs.writeFileSync(path.join(sessionsDir, 'ws-a', `session-${UUID_A}`, 'session.v4.jsonl.zstd'), Buffer.alloc(2048));
  fs.writeFileSync(path.join(sessionsDir, 'ws-b', `session-${UUID_B}`, 'session.v4.jsonl.zstd'), Buffer.alloc(64));
  // 旧时间：让“最近有写入”的守卫不会误伤
  const past = new Date(Date.now() - 60 * 60 * 1000);
  for (const dir of [path.join(sessionsDir, 'ws-a', `session-${UUID_A}`), path.join(sessionsDir, 'ws-b', `session-${UUID_B}`)]) {
    fs.utimesSync(path.join(dir, 'session.v4.jsonl.zstd'), past, past);
  }
  return { root, sessionsDir, trashDir };
}

test('Z1 列出会话：按最后活动倒序，带工作区与字节数', () => {
  const { sessionsDir } = makeRoot();
  const sessions = listSessions(sessionsDir);
  assert.equal(sessions.length, 2);
  const a = sessions.find((s) => s.id === UUID_A);
  assert.equal(a.workspaceKey, 'ws-a');
  assert.equal(a.key, `ws-a/session-${UUID_A}`);
  assert.equal(a.bytes, 2048);
  const newer = new Date(Date.now() - 5 * 60 * 1000);
  fs.utimesSync(path.join(sessionsDir, 'ws-b', `session-${UUID_B}`, 'session.v4.jsonl.zstd'), newer, newer);
  assert.equal(listSessions(sessionsDir)[0].id, UUID_B, '最新活动的排最前');
});

test('Z2 目录名不合法的会话不进入清单', () => {
  const { sessionsDir } = makeRoot();
  fs.mkdirSync(path.join(sessionsDir, 'ws-a', 'session-not-a-uuid'), { recursive: true });
  fs.mkdirSync(path.join(sessionsDir, 'ws-a', 'random-folder'), { recursive: true });
  const ids = listSessions(sessionsDir).map((s) => s.id);
  assert.deepEqual(ids.sort(), [UUID_A, UUID_B].sort());
});

test('Z3 删除 = 移动到回收站，原目录消失、回收站里能找回来', async () => {
  const { sessionsDir, trashDir } = makeRoot();
  const result = await trashSession({ sessionsDir, trashDir, id: UUID_A });

  assert.equal(result.moved, true);
  assert.equal(result.code, 'trashed');
  assert.equal(result.session.key, `ws-a/session-${UUID_A}`);
  assert.equal(fs.existsSync(path.join(sessionsDir, 'ws-a', `session-${UUID_A}`)), false, '原目录必须消失');
  assert.equal(fs.existsSync(result.trashPath), true, '回收站里必须有它');
  assert.equal(fs.readFileSync(path.join(result.trashPath, 'session.v4.jsonl.zstd')).length, 2048, '内容原样保留');
});

test('Z4 当前会话拒绝删除', async () => {
  const { sessionsDir, trashDir } = makeRoot();
  const result = await trashSession({ sessionsDir, trashDir, id: UUID_A, currentSessionId: UUID_A });
  assert.equal(result.moved, false);
  assert.equal(result.code, 'is_current');
  assert.equal(fs.existsSync(path.join(sessionsDir, 'ws-a', `session-${UUID_A}`)), true);
});

test('Z5 最近有写入的会话被当成“仍在用”，拒绝删除', async () => {
  const { sessionsDir, trashDir } = makeRoot();
  // 两个目录都是 1 小时前写的：窗口外，可以删
  const stale = await trashSession({ sessionsDir, trashDir, id: UUID_A, minIdleMs: 60 * 60 * 1000 });
  assert.equal(stale.moved, true);

  // UUID_B 刚刚被写过：窗口内，拒绝
  fs.writeFileSync(path.join(sessionsDir, 'ws-b', `session-${UUID_B}`, 'session.v4.jsonl.zstd'), Buffer.alloc(128));
  const fresh = await trashSession({ sessionsDir, trashDir, id: UUID_B, minIdleMs: 60 * 60 * 1000 });
  assert.equal(fresh.moved, false);
  assert.equal(fresh.code, 'busy');
  assert.equal(fs.existsSync(path.join(sessionsDir, 'ws-b', `session-${UUID_B}`)), true);
});

test('Z6 形状像但不存在 / 路径穿越都被挡', async () => {
  const { sessionsDir, trashDir } = makeRoot();
  assert.equal((await trashSession({ sessionsDir, trashDir, id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' })).code, 'not_found');
  for (const bad of ['../ws-a', '..', 'a/b', '', null, 123]) {
    const result = await trashSession({ sessionsDir, trashDir, id: bad });
    assert.equal(result.moved, false);
    assert.equal(result.code, 'invalid_id', `id=${String(bad)} 必须被判非法`);
  }
  assert.equal(isValidSessionId(UUID_A), true);
  assert.equal(isValidSessionId('..'), false);
});

test('Z7 resolveSession 只认 sessions 根下的 session-<uuid> 目录', () => {
  const { sessionsDir } = makeRoot();
  assert.equal(resolveSession(sessionsDir, UUID_A).workspaceKey, 'ws-a');
  assert.equal(resolveSession(sessionsDir, 'aaaaaaaa-1111-2222-3333-444444444444'), null);
  const UUID_C = 'aaaaaaaa-1111-2222-3333-444444444444';
  fs.writeFileSync(path.join(sessionsDir, 'ws-a', `session-${UUID_C}`), 'not a directory');
  assert.equal(resolveSession(sessionsDir, UUID_C), null, '同名文件不算会话目录');
});

test('Z8 sessions 根不存在时清单为空而不是抛错', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-sessions-empty-'));
  assert.deepEqual(listSessions(path.join(root, 'missing')), []);
  assert.equal(resolveSession(path.join(root, 'missing'), UUID_A), null);
});

// ---- 子代理会话：默认不收录，删主会话连带回收站 ----

function makeSubagentRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lc-sessions-sub-'));
  const sessionsDir = path.join(root, 'sessions');
  const trashDir = path.join(root, 'lifecycle-cache', 'trash');
  const ids = {
    main: '11111111-1111-4111-8111-111111111111',
    child: '22222222-2222-4222-8222-222222222222',
    grand: '33333333-3333-4333-8333-333333333333',
    side: '44444444-4444-4444-8444-444444444444',
    fork: '55555555-5555-4555-8555-555555555555',
    other: '66666666-6666-4666-8666-666666666666',
  };
  const past = new Date(Date.now() - 60 * 60 * 1000);
  const add = ({ id, ws = 'ws-a', dirName = `session-${id}`, header = {}, fresh = false }) => {
    const dir = path.join(sessionsDir, ws, dirName);
    fs.mkdirSync(dir, { recursive: true });
    const line =
      JSON.stringify({
        type: 'session',
        version: 4,
        id: `session-${id}`,
        createdAt: Date.now() - 3600000,
        cwd: 'C:\\ws\\a',
        isSeeded: false,
        delegationDepth: 0,
        ...header,
      }) + '\n';
    const file = path.join(dir, 'session.v4.jsonl.zstd');
    fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from(line, 'utf8')));
    const time = fresh ? new Date() : past;
    fs.utimesSync(file, time, time);
    return dir;
  };
  add({ id: ids.main });
  add({ id: ids.child, dirName: ids.child, header: { origin: 'subagent', parentSession: `session-${ids.main}`, delegationDepth: 1 } });
  add({ id: ids.grand, dirName: ids.grand, header: { origin: 'subagent', parentSession: ids.child, delegationDepth: 2 } });
  add({ id: ids.side, header: { origin: 'side', parentSession: `session-${ids.main}`, delegationDepth: 1 } });
  add({ id: ids.fork, header: { parentSession: `session-${ids.main}` } });
  add({ id: ids.other, ws: 'ws-b' });
  return { root, sessionsDir, trashDir, ids, add };
}

test('Z10 会话清单默认排除子代理，保留主会话/side/fork；includeSubagents 可全量列出', () => {
  const { sessionsDir, ids } = makeSubagentRoot();
  const listed = listSessions(sessionsDir).map((s) => s.id).sort();
  assert.deepEqual(listed, [ids.main, ids.side, ids.fork, ids.other].sort());
  const all = listSessions(sessionsDir, { includeSubagents: true });
  assert.equal(all.length, 6);
  const child = all.find((s) => s.id === ids.child);
  assert.equal(child.isSubagent, true);
  assert.equal(child.parentSession, `session-${ids.main}`);
  assert.equal(child.delegationDepth, 1);
  const mainDir = path.join(sessionsDir, 'ws-a', `session-${ids.main}`);
  assert.equal(readSessionHeader(mainDir).id, `session-${ids.main}`);
  assert.equal(normalizeSessionId(`session-${ids.main}`), ids.main);
});

test('Z11 删除主会话：主会话连同所有后代子代理一起进回收站，side/fork 与其它主会话不动', async () => {
  const { sessionsDir, trashDir, ids } = makeSubagentRoot();
  const result = await trashSession({ sessionsDir, trashDir, id: ids.main });
  assert.equal(result.moved, true);
  assert.equal(result.code, 'trashed');
  assert.equal(result.movedIds.length, 3);
  assert.equal(result.session.id, ids.main);
  assert.equal(result.trashed.find((item) => item.id === ids.child).isSubagent, true);
  assert.equal(result.trashed.find((item) => item.id === ids.grand).isSubagent, true);
  for (const gone of [ids.main, ids.child, ids.grand]) {
    const dir = gone === ids.main
      ? path.join(sessionsDir, 'ws-a', `session-${gone}`)
      : path.join(sessionsDir, 'ws-a', gone);
    assert.equal(fs.existsSync(dir), false, `${gone} 应已移走`);
  }
  assert.equal(fs.existsSync(path.join(sessionsDir, 'ws-a', `session-${ids.side}`)), true);
  assert.equal(fs.existsSync(path.join(sessionsDir, 'ws-a', `session-${ids.fork}`)), true);
  assert.equal(fs.existsSync(path.join(sessionsDir, 'ws-b', `session-${ids.other}`)), true);
  for (const item of result.trashed) assert.equal(fs.existsSync(item.trashPath), true);
});

test('Z12 当前会话在子代理里：拒绝删除整棵主会话树，目录一个都不动', async () => {
  const { sessionsDir, trashDir, ids } = makeSubagentRoot();
  const result = await trashSession({ sessionsDir, trashDir, id: ids.main, currentSessionId: ids.grand });
  assert.equal(result.moved, false);
  assert.equal(result.code, 'is_current');
  assert.equal(fs.existsSync(path.join(sessionsDir, 'ws-a', `session-${ids.main}`)), true);
  assert.equal(fs.existsSync(path.join(sessionsDir, 'ws-a', ids.child)), true);
  assert.equal(fs.existsSync(path.join(sessionsDir, 'ws-a', ids.grand)), true);
});

test('Z13 任一子代理最近有写入：整棵主会话树判 busy，不留下半删状态', async () => {
  const { sessionsDir, trashDir, ids, add } = makeSubagentRoot();
  // 重写 grand 为刚刚写入，触发 minIdle 守卫
  const grandDir = path.join(sessionsDir, 'ws-a', ids.grand);
  fs.writeFileSync(
    path.join(grandDir, 'session.v4.jsonl.zstd'),
    zlib.zstdCompressSync(
      Buffer.from(
        JSON.stringify({
          type: 'session',
          version: 4,
          id: `session-${ids.grand}`,
          cwd: 'C:\\ws\\a',
          isSeeded: false,
          origin: 'subagent',
          parentSession: ids.child,
          delegationDepth: 2,
        }) + '\n',
      ),
    ),
  );
  const result = await trashSession({ sessionsDir, trashDir, id: ids.main, minIdleMs: 60 * 60 * 1000 });
  assert.equal(result.moved, false);
  assert.equal(result.code, 'busy');
  assert.equal(fs.existsSync(path.join(sessionsDir, 'ws-a', `session-${ids.main}`)), true);
  assert.equal(fs.existsSync(path.join(sessionsDir, 'ws-a', ids.child)), true);
  assert.equal(fs.existsSync(grandDir), true);
  void add;
});

test('Z14 readSessionHeader 在多帧日志（含截断尾帧）下只解首帧', () => {
  const { root } = makeSubagentRoot();
  const dir = path.join(root, 'multi');
  fs.mkdirSync(dir, { recursive: true });
  const header = JSON.stringify({ type: 'session', version: 4, id: `session-${UUID_A}`, cwd: 'C:\\ws', isSeeded: false, delegationDepth: 0 }) + '\n';
  const extra = zlib.zstdCompressSync(Buffer.from(JSON.stringify({ type: 'turn/start', turn: 1 }) + '\n'));
  const truncated = zlib.zstdCompressSync(Buffer.from(JSON.stringify({ type: 'turn/end', turn: 1 }) + '\n')).subarray(0, 5);
  fs.writeFileSync(
    path.join(dir, 'session.v4.jsonl.zstd'),
    Buffer.concat([zlib.zstdCompressSync(Buffer.from(header)), extra, truncated]),
  );
  const parsed = readSessionHeader(dir);
  assert.equal(parsed?.id, `session-${UUID_A}`);
  assert.equal(parsed?.delegationDepth, 0);
});

// ---- 标题：阅读会话日志里的 session/title 事件 ----

function writeTitleLog(dir, entries, { zstd = false } = {}) {
  // makeRoot 的夹具里已经有 session.v4.jsonl.zstd（全零，没有标题事件），先清掉，
  // 否则 findSessionLog 会优先挑到它。
  for (const name of fs.readdirSync(dir)) {
    if (/^session\..*\.jsonl(\.zstd)?$/.test(name)) fs.rmSync(path.join(dir, name), { force: true });
  }
  const body = entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n';
  const file = path.join(dir, zstd ? 'session.v4.jsonl.zstd' : 'session.v4.jsonl');
  fs.writeFileSync(file, zstd ? zlib.zstdCompressSync(Buffer.from(body, 'utf8')) : body);
  return file;
}

test('Z9 从 JSONL 日志里读出标题（取 seq 最大的一个）', () => {
  const { sessionsDir } = makeRoot();
  const dir = path.join(sessionsDir, 'ws-a', `session-${UUID_A}`);
  writeTitleLog(dir, [
    { type: 'session', seq: 1 },
    { type: 'session/title', seq: 15, data: { title: '旧标题', source: { kind: 'fallback' } } },
    { type: 'session/title', seq: 17, data: { title: '新标题', source: { kind: 'provider' } } },
  ]);

  const listed = listSessions(sessionsDir).find((s) => s.id === UUID_A);
  assert.equal(listed.title, '新标题');
  assert.equal(readSessionTitle(dir), '新标题');
  assert.equal(resolveSession(sessionsDir, UUID_A).title, '新标题');
});

// zstd 解帧需要 Node >= 22.15（zlib.zstdCompressSync）；没有就跳过，不让版本差异变成红灯。
const HAS_ZSTD = typeof zlib.zstdCompressSync === 'function';

test('Z10 从 zstd 拼接日志里也能读标题（按帧解）', {
  skip: HAS_ZSTD ? false : `Node ${process.version} 没有 zlib.zstdCompressSync（需 >= 22.15）`,
}, () => {
  const { sessionsDir } = makeRoot();
  const dir = path.join(sessionsDir, 'ws-b', `session-${UUID_B}`);
  writeTitleLog(dir, [{ type: 'session', seq: 1 }, { type: 'session/title', seq: 9, data: { title: '压缩标题' } }], { zstd: true });

  assert.equal(readSessionTitle(dir), '压缩标题');
  assert.equal(listSessions(sessionsDir).find((s) => s.id === UUID_B).title, '压缩标题');
});

test('Z11 没有标题事件 / 坏日志时返回空串，不抛', () => {
  const { sessionsDir } = makeRoot();
  const dir = path.join(sessionsDir, 'ws-a', `session-${UUID_A}`);
  writeTitleLog(dir, [{ type: 'session', seq: 1 }, { type: 'session/title', seq: 2, data: { title: '' } }]);
  assert.equal(readSessionTitle(dir), '');

  const broken = path.join(sessionsDir, 'ws-b', `session-${UUID_B}`);
  fs.writeFileSync(path.join(broken, 'session.v4.jsonl'), 'not json at all\n');
  assert.equal(readSessionTitle(broken), '');
  assert.equal(readSessionTitle(path.join(sessionsDir, 'ws-a', 'nope')), '');
});

test('Z12 App 历史导入的会话（目录名不带 session- 前缀）也算正常会话', () => {
  const { sessionsDir } = makeRoot();
  // 导入器写的是裸 uuid 目录；以前只认 `session-` 前缀，整批会被当成“磁盘上没有”。
  const imported = '00bf8edc-cf82-4685-af5b-80f1fcc2cf1a';
  const dir = path.join(sessionsDir, 'ws-a', imported);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.alloc(1024));
  const past = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(path.join(dir, 'session.v4.jsonl.zstd'), past, past);

  const ids = listSessions(sessionsDir).map((s) => s.id);
  assert.ok(ids.includes(imported), '导入的会话必须出现在清单里');

  const resolved = resolveSession(sessionsDir, imported);
  assert.ok(resolved, '必须能按 id 找到导入的会话目录');
  assert.equal(resolved.workspaceKey, 'ws-a');
  assert.equal(resolved.dir, path.resolve(dir));
});

test('Z13 导入的会话也能删进回收站（用真实目录名，不假设前缀）', async () => {
  const { sessionsDir, trashDir } = makeRoot();
  const imported = '00bf8edc-cf82-4685-af5b-80f1fcc2cf1a';
  const dir = path.join(sessionsDir, 'ws-a', imported);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), Buffer.alloc(512));
  const past = new Date(Date.now() - 60 * 60 * 1000);
  fs.utimesSync(path.join(dir, 'session.v4.jsonl.zstd'), past, past);

  const result = await trashSession({ sessionsDir, trashDir, id: imported, minIdleMs: 0 });
  assert.equal(result.moved, true);
  assert.equal(result.code, 'trashed');
  assert.equal(fs.existsSync(dir), false, '原目录应已移走');
  const trashed = fs.readdirSync(trashDir);
  assert.equal(trashed.length, 1);
  assert.ok(trashed[0].includes(imported), '回收站目录名要带上会话 id');
});
