/**
 * 自动大扫除合并（D61）。
 *
 * 当某个工作区的活跃记忆超过条数/字节阈值时，把整组条目交给宿主
 * `llm.stream()` 整理合并成更少的条目；旧条目一律 `supersededBy` 留档，
 * 之后可以用「清理历史版本」从磁盘物理删掉。
 *
 * 只在工作区层自动跑：共享层改动必须用户确认，不在这里静默改共享记忆。
 * 触发：插件启动 / 每个 turn 结束 / compaction 结束后的防抖检查，以及定时轮询；
 * 没有任何 LLM 路由时跳过并记 diagnostics，不影响主流程。
 */
import { clipText, collectStreamText } from './compaction-summary.js';

export const DEFAULT_MAINTENANCE = Object.freeze({
  enabled: true,
  maxEntries: 25,
  maxBytes: 30000,
  compactionMinEntries: 8,
  entryMaxChars: 300,
  checkIntervalMs: 6 * 60 * 60 * 1000,
  debounceMs: 5000,
  checkOnStart: true,
  provider: '',
  model: '',
});

const MAX_INPUT_CHARS = 24000;
const MERGE_TIMEOUT_MS = 60000;
const MAX_OUTPUT_CHARS = 3600;

/**
 * @param {unknown} raw
 * @returns {typeof DEFAULT_MAINTENANCE}
 */
export function normalizeMaintenanceConfig(raw) {
  if (raw === false) return { ...DEFAULT_MAINTENANCE, enabled: false };
  if (raw === undefined || raw === null || raw === true) return { ...DEFAULT_MAINTENANCE };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_MAINTENANCE };
  const pick = (key, min, max) => {
    const n = Number(raw[key]);
    if (!Number.isFinite(n) || n < min) return DEFAULT_MAINTENANCE[key];
    return Math.min(Math.floor(n), max);
  };
  return {
    enabled: raw.enabled !== false,
    maxEntries: pick('maxEntries', 1, 500),
    maxBytes: pick('maxBytes', 100, 200000),
    compactionMinEntries: pick('compactionMinEntries', 1, 500),
    entryMaxChars: pick('entryMaxChars', 20, 2000),
    checkIntervalMs: pick('checkIntervalMs', 0, 7 * 24 * 60 * 60 * 1000),
    debounceMs: pick('debounceMs', 0, 10 * 60 * 1000),
    checkOnStart: raw.checkOnStart !== false,
    provider: typeof raw.provider === 'string' ? raw.provider.trim() : '',
    model: typeof raw.model === 'string' ? raw.model.trim() : '',
  };
}

function stripCodeFences(text) {
  const s = String(text ?? '').trim();
  const match = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return match ? match[1].trim() : s;
}

/**
 * 解析模型返回的 JSON 字符串数组；不合格式返回 null。
 * @param {unknown} text
 * @param {{maxEntries:number, entryMaxChars:number}} config
 */
export function parseConsolidatedOutput(text, config) {
  const raw = stripCodeFences(text);
  let arr = null;
  try {
    arr = JSON.parse(raw);
  } catch {
    const start = raw.indexOf('[');
    const end = raw.lastIndexOf(']');
    if (start >= 0 && end > start) {
      try {
        arr = JSON.parse(raw.slice(start, end + 1));
      } catch {
        return null;
      }
    }
  }
  if (!Array.isArray(arr)) return null;
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const textValue = typeof item === 'string' ? item : item && typeof item.text === 'string' ? item.text : '';
    let value = String(textValue ?? '').trim();
    if (!value) continue;
    value = clipText(value, config.entryMaxChars);
    const key = value.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
    if (out.length >= config.maxEntries) break;
  }
  return out.length > 0 ? out : null;
}

/**
 * 给整理模型的提示词。
 * @param {object[]} entries
 * @param {{maxEntries:number, entryMaxChars:number}} config
 */
export function buildConsolidationPrompt(entries, config) {
  const system = [
    '你是长期记忆整理器。下面是一个工作区的全部活跃记忆条目（每条以 - 开头，可能包含用户写的规则或模型写的结论）。',
    '请做一次“大扫除合并”：合并重复、同主题或明显过时的条目，保留所有仍然有效的规则、偏好、事实、路径、命令和待办；不要编造；如果两条规则互相冲突，保留冲突说明，不要擅自删掉其中一方。',
    '输出一个 JSON 字符串数组：每个元素是一条整理后的记忆，尽量简洁、自包含；',
    `最多 ${config.maxEntries} 条，每条不超过 ${config.entryMaxChars} 个字符；只输出 JSON 数组，不要解释、不要代码围栏、不要调用工具。`,
  ].join('\n');
  const user = clipText(
    entries.map((entry) => `- ${String(entry.text ?? '').trim()}`).join('\n'),
    MAX_INPUT_CHARS,
  );
  return { system, user };
}

function withTimeout(promise, ms, controller) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = Object.assign(new Error('memory maintenance timeout'), { code: 'timeout' });
      controller?.abort?.(error);
      reject(error);
    }, ms);
    if (typeof timer?.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * 用宿主 llm 整理一个工作区的记忆条目。
 * @param {{llm:any, route:{provider:string, model:string}, entries:object[], config:any, timeoutMs?:number}} options
 * @returns {Promise<{ok:true, entries:string[]}|{ok:false, code:string, error?:string}>}
 */
export async function consolidateEntriesWithLlm({ llm, route, entries, config, timeoutMs = MERGE_TIMEOUT_MS } = {}) {
  if (!llm || typeof llm.stream !== 'function') return { ok: false, code: 'llm_unavailable' };
  if (!route?.provider || !route?.model) return { ok: false, code: 'llm_route_missing' };
  if (!Array.isArray(entries) || entries.length === 0) return { ok: false, code: 'empty_input' };

  // 合并的目标是“更少、更短”，不能把 maxEntries × entryMaxChars 当成输出目标：
  // 那样 25×300 字 ≈ 7500 字，很容易把推理模型打到 max-tokens 被截断（实测 deepseek-v4.1-flash）。
  const initial = {
    maxEntries: Math.max(1, Math.min(config.maxEntries, Math.max(3, Math.ceil(entries.length / 3)))),
  };
  initial.entryMaxChars = Math.max(
    60,
    Math.min(config.entryMaxChars, Math.floor(MAX_OUTPUT_CHARS / initial.maxEntries)),
  );
  // 整理任务是纯格式化合并，不需要长推理；推理模型的默认 effort 可能把
  // 整个 maxTokens 预算耗在 reasoning-delta 上，导致正文为空并 max-tokens。
  // 有模型元数据时选它支持的最低 thinking 档。
  let reasoningEffort;
  let modelInfo = null;
  try {
    if (typeof llm.resolveModelInfo === 'function') {
      const info = await llm.resolveModelInfo(route.provider, route.model);
      modelInfo = info ?? null;
      const efforts = info?.reasoning?.efforts;
      if (Array.isArray(efforts) && efforts.length > 0 && typeof efforts[0]?.id === 'string') {
        reasoningEffort = efforts[0].id;
      }
    }
  } catch {
    /* 拿不到模型元数据就按宿主默认档走 */
  }
  // 固定推理档的模型（workbuddy 的 glm-5.3-flash 等）元数据里没有可选项，
  // 无法通过 reasoningEffort 降档；必须给推理留足 token，否则 8192 会被
  // reasoning-delta 全部吃光、正文为空并反复 max-tokens。
  const modelCap =
    Number.isFinite(modelInfo?.defaultMaxTokens) && modelInfo.defaultMaxTokens > 0
      ? Math.floor(modelInfo.defaultMaxTokens)
      : null;
  const limitFor = (effective, retry = false) => {
    const desired = Math.max(1024, Math.ceil(effective.maxEntries * effective.entryMaxChars * 2.5) + 512);
    if (modelCap) {
      const headroom = retry ? 32768 : 24576;
      return Math.max(1024, Math.min(modelCap, Math.max(desired, headroom)));
    }
    if (retry) return Math.max(desired, 16384);
    return Math.min(8192, desired);
  };

  const attemptOnce = async (effective, retry = false) => {
    const { system, user } = buildConsolidationPrompt(entries, effective);
    const controller = new AbortController();
    const limit = limitFor(effective, retry);
    const streamPromise = (async () => {
      const stream = llm.stream({
        provider: route.provider,
        model: route.model,
        system,
        messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
        maxTokens: limit,
        ...(reasoningEffort ? { reasoningEffort } : {}),
        signal: controller.signal,
      });
      const { text, finish } = await collectStreamText(stream);
      if (finish && finish.kind && finish.kind !== 'stop') {
        return {
          ok: false,
          code: finish.kind === 'max-tokens' ? 'max_tokens' : finish.kind === 'aborted' ? 'aborted' : 'llm_error',
          error: finish.failure?.message ?? finish.kind,
        };
      }
      const parsed = parseConsolidatedOutput(text, effective);
      if (!parsed) return { ok: false, code: 'bad_output' };
      return { ok: true, entries: parsed };
    })();
    void streamPromise.catch(() => {});
    try {
      return await withTimeout(streamPromise, timeoutMs, controller);
    } catch (err) {
      return {
        ok: false,
        code: err?.code === 'timeout' ? 'timeout' : 'llm_error',
        error: String(err?.message ?? err),
      };
    }
  };

  const first = await attemptOnce(initial, false);
  if (first.ok || first.code !== 'max_tokens') return first;
  // 被 max-tokens 截断时再试一次，收紧输出目标（只重试一次，避免继续烧钱）。
  const tighter = {
    maxEntries: Math.max(1, Math.ceil(initial.maxEntries / 2)),
    entryMaxChars: Math.max(60, Math.floor(initial.entryMaxChars * 0.6)),
  };
  return attemptOnce(tighter, true);
}

function routeFromContext(ctx, runtime, config) {
  if (config.provider && config.model) return { provider: config.provider, model: config.model };
  try {
    const selection = ctx?.get?.('agentDefaultModel')?.currentSelection?.();
    if (typeof selection?.provider === 'string' && typeof selection?.model === 'string') {
      return { provider: selection.provider, model: selection.model };
    }
  } catch {
    /* ignore */
  }
  const last = runtime?.lastSummaryRoute;
  if (typeof last?.provider === 'string' && typeof last?.model === 'string') {
    return { provider: last.provider, model: last.model };
  }
  return null;
}

/**
 * 立即检查所有工作区并在超阈值时合并。
 * @param {{ctx?:any, runtime:any, llm?:any, config?:object, route?:object, timeoutMs?:number}} options
 */
export async function runMaintenanceNow({
  ctx,
  runtime,
  llm,
  config,
  route,
  timeoutMs = MERGE_TIMEOUT_MS,
  compactionWorkspaceId = null,
} = {}) {
  const cfg = normalizeMaintenanceConfig(config ?? runtime?.maintenance);
  if (!cfg.enabled) return { ok: false, code: 'disabled', checked: 0, candidates: 0, merged: [] };
  if (!runtime?.memory || typeof runtime.memory.list !== 'function') {
    return { ok: false, code: 'store_unavailable', checked: 0, candidates: 0, merged: [] };
  }
  const entries = runtime.memory.list({ scope: 'workspace' }) ?? [];
  const buckets = new Map();
  for (const entry of entries) {
    const ws = entry.workspaceId;
    if (!ws) continue;
    let bucket = buckets.get(ws);
    if (!bucket) {
      bucket = { workspaceId: ws, entries: [], count: 0, bytes: 0 };
      buckets.set(ws, bucket);
    }
    bucket.entries.push(entry);
    bucket.count += 1;
    bucket.bytes += Buffer.byteLength(String(entry.text ?? ''), 'utf8') + 16;
  }
  const normalizeWorkspace = (value) => String(value ?? '').replace(/[\\/]+$/, '').toLowerCase();
  const compactionTargets =
    compactionWorkspaceId == null || compactionWorkspaceId === ''
      ? null
      : new Set(
          (Array.isArray(compactionWorkspaceId) ? compactionWorkspaceId : [compactionWorkspaceId])
            .map(normalizeWorkspace)
            .filter(Boolean),
        );
  const candidates = [...buckets.values()].filter((bucket) => {
    if (compactionTargets && compactionTargets.size > 0) {
      return compactionTargets.has(normalizeWorkspace(bucket.workspaceId)) && bucket.count > cfg.compactionMinEntries;
    }
    return bucket.count > cfg.maxEntries || bucket.bytes > cfg.maxBytes;
  });
  if (candidates.length === 0) {
    return { ok: true, checked: buckets.size, candidates: 0, merged: [] };
  }
  const service = llm ?? (typeof ctx?.get === 'function' ? ctx.get('llm') : null);
  const activeRoute = route ?? routeFromContext(ctx, runtime, cfg);
  if (!service || typeof service.stream !== 'function' || !activeRoute) {
    try {
      runtime.diagnostics?.push?.(
        `maintenance: skipped ${candidates.length} over-threshold workspace(s): llm unavailable or no route`,
      );
    } catch {
      /* ignore */
    }
    return { ok: false, code: 'llm_unavailable', checked: buckets.size, candidates: candidates.length, merged: [] };
  }

  const merged = [];
  for (const bucket of candidates) {
    const result = await consolidateEntriesWithLlm({
      llm: service,
      route: activeRoute,
      entries: bucket.entries,
      config: cfg,
      timeoutMs,
    });
    if (!result.ok) {
      try {
        runtime.diagnostics?.push?.(
          `maintenance ${bucket.workspaceId}: ${result.code}${result.error ? ` (${result.error})` : ''}`,
        );
      } catch {
        /* ignore */
      }
      merged.push({ workspaceId: bucket.workspaceId, ok: false, code: result.code, error: result.error });
      continue;
    }
    const replaced = runtime.memory.replaceWithConsolidated({
      workspaceId: bucket.workspaceId,
      texts: result.entries,
      author: 'maintenance',
    });
    if (!replaced.ok) {
      try {
        runtime.diagnostics?.push?.(`maintenance ${bucket.workspaceId}: replace failed ${replaced.code}`);
      } catch {
        /* ignore */
      }
      merged.push({ workspaceId: bucket.workspaceId, ok: false, code: replaced.code });
      continue;
    }
    merged.push({ workspaceId: bucket.workspaceId, ...replaced });
  }
  return { ok: true, checked: buckets.size, candidates: candidates.length, merged };
}

/**
 * 安装自动大扫除：启动 / turn 结束 / compaction 结束后的防抖检查 + 定时轮询。
 * @param {object} ctx
 * @param {any} runtime
 * @param {{config?:object, timeoutMs?:number}} [options]
 * @returns {(() => void) & { waitIdle: () => Promise<void>, runNow: (route?:object, reason?:string, compactionWorkspaceId?:string|string[]|null) => Promise<any> }}
 */
export function installMemoryMaintenance(ctx, runtime, options = {}) {
  const cfg = normalizeMaintenanceConfig(options.config ?? runtime?.maintenance ?? runtime?.config?.maintenance);
  const timeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : MERGE_TIMEOUT_MS;
  if (!cfg.enabled || !ctx || typeof ctx.on !== 'function' || !runtime) {
    return Object.assign(() => {}, { waitIdle: async () => {}, runNow: async () => ({ ok: false, code: 'disabled' }) });
  }

  let disposed = false;
  let running = null;
  let debounceTimer = null;
  let intervalTimer = null;
  let startupTimer = null;
  let pending = null;
  const tasks = new Set();

  const runNow = (route = null, reason = 'manual', compactionWorkspaceId = null) => {
    if (disposed) return Promise.resolve(null);
    // 普通检查在已有任务时直接复用；压缩触发的整理必须执行，排在当前任务之后。
    if (running && !compactionWorkspaceId) return running;
    const previous = running;
    let task;
    task = (async () => {
      if (previous) {
        try {
          await previous;
        } catch {
          /* 前一个任务失败不影响这次 */
        }
      }
      if (disposed) return null;
      try {
        const result = await runMaintenanceNow({
          ctx,
          runtime,
          config: cfg,
          route,
          timeoutMs,
          compactionWorkspaceId,
        });
        if (result?.merged?.some((item) => item.ok) && !disposed) {
          runtime.lastMaintenance = { at: Date.now(), reason, ...result };
        }
        return result;
      } catch (err) {
        try {
          runtime.diagnostics?.push?.(`maintenance: ${err?.message ?? err}`);
        } catch {
          /* ignore */
        }
        return null;
      } finally {
        if (running === task) running = null;
      }
    })();
    running = task;
    tasks.add(task);
    task.finally(() => tasks.delete(task));
    return task;
  };

  const schedule = (reason, route = null, compactionWorkspaceId = null) => {
    if (disposed) return;
    if (pending) {
      if (compactionWorkspaceId) {
        pending.compactionWorkspaces.add(compactionWorkspaceId);
        pending.reason = reason;
        if (route) pending.route = route;
      }
      return;
    }
    pending = {
      reason,
      route,
      compactionWorkspaces: new Set(compactionWorkspaceId ? [compactionWorkspaceId] : []),
    };
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      const job = pending;
      pending = null;
      if (job) {
        const targets = job.compactionWorkspaces.size > 0 ? [...job.compactionWorkspaces] : null;
        void runNow(job.route, job.reason, targets);
      }
    }, cfg.debounceMs);
    if (typeof debounceTimer?.unref === 'function') debounceTimer.unref();
  };

  const listener = (session, event) => {
    if (!event || typeof event.type !== 'string') return;
    if (event.type !== 'turn/end' && event.type !== 'compaction/end') return;
    if (event.type === 'compaction/end' && event.data?.error) return;
    const compactionWorkspaceId =
      event.type === 'compaction/end' ? (session?.header?.cwd ?? null) : null;
    // 不跟着聊天会话当前模型走：会话模型可能是固定高推理档（glm-5.3-flash 等），
    // 整理任务会被推理吃光预算/拖慢；统一用 config.maintenance.provider/model
    // 或宿主默认模型（routeFromContext 里再兜底 lastSummaryRoute）。
    schedule(event.type, null, compactionWorkspaceId);
  };

  const off = ctx.on('session/event', listener, { global: true });
  if (cfg.checkIntervalMs > 0) {
    intervalTimer = setInterval(() => schedule('interval'), cfg.checkIntervalMs);
    if (typeof intervalTimer?.unref === 'function') intervalTimer.unref();
  }
  if (cfg.checkOnStart) {
    startupTimer = setTimeout(() => {
      startupTimer = null;
      schedule('startup');
    }, Math.max(0, cfg.debounceMs));
    if (typeof startupTimer?.unref === 'function') startupTimer.unref();
  }

  return Object.assign(
    () => {
      disposed = true;
      try {
        off?.();
      } catch {
        /* ignore */
      }
      if (debounceTimer) clearTimeout(debounceTimer);
      if (intervalTimer) clearInterval(intervalTimer);
      if (startupTimer) clearTimeout(startupTimer);
      debounceTimer = null;
      intervalTimer = null;
      startupTimer = null;
      pending = null;
    },
    {
      waitIdle: async () => {
        while (tasks.size > 0) await Promise.allSettled([...tasks]);
      },
      runNow,
    },
  );
}
