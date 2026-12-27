/**
 * 上下文压缩摘要 → 长期记忆（D59）。
 *
 * DSH 的 compaction-basic 在压缩成功时会按顺序追加会话事件：
 *   `compaction/start` → `compaction/summary` → 替换后的 `user/message` → `compaction/end`
 * 其中 `compaction/summary` 的 data 带 `summary`（ContentBlock[]）、`provider`、`model`；
 * `compaction/end` 的 data 带 `error` 表示失败。我们只认“没有 error”的结束事件，
 * 然后把这次压缩摘要交给一个独立的小摘要调用，压成一条不超过 maxChars 的工作区记忆。
 *
 * 失败可降级：宿主没挂 `llm`、摘要调用报错/超时，都退回“直接截断 DSH 压缩摘要”，
 * 不会因为摘要失败影响主任务。所有写入仍走 `HostRuntime.recordCompactionSummary`
 * 的内存安全口径（工作区层、同工作区旧摘要 supersedes 留档）。
 */

/** 默认配置：压缩后自动写一条摘要，硬上限 500 个字符（按 Unicode 代码点计）。 */
export const DEFAULT_COMPACTION_SUMMARY = Object.freeze({
  enabled: true,
  maxChars: 500,
});

/** 喂给摘要模型的输入上限，避免二次压缩把整个超长压缩摘要再送一遍。 */
const MAX_INPUT_CHARS = 12000;

/** 摘要模型调用默认超时。 */
export const COMPACTION_SUMMARY_TIMEOUT_MS = 30000;

const MAX_MAX_CHARS = 10000;

/**
 * 把 `config.compactionSummary` 归一成 `{ enabled, maxChars }`。
 * 支持 false / true / 对象；非法值退回默认。
 * @param {unknown} raw
 */
export function normalizeCompactionSummaryConfig(raw) {
  if (raw === false) return { enabled: false, maxChars: DEFAULT_COMPACTION_SUMMARY.maxChars };
  if (raw === undefined || raw === null || raw === true) return { ...DEFAULT_COMPACTION_SUMMARY };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { ...DEFAULT_COMPACTION_SUMMARY };
  const enabled = raw.enabled !== false;
  const rawMax = Number(raw.maxChars);
  const maxChars =
    Number.isFinite(rawMax) && rawMax > 0
      ? Math.min(Math.floor(rawMax), MAX_MAX_CHARS)
      : DEFAULT_COMPACTION_SUMMARY.maxChars;
  return { enabled, maxChars };
}

/**
 * 从压缩摘要的 ContentBlock[] 里抽取纯文本。
 * @param {unknown} blocks
 * @returns {string}
 */
export function extractSummaryText(blocks) {
  if (!Array.isArray(blocks)) return '';
  return blocks
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

/**
 * 按 Unicode 代码点截断（不拆 emoji / 代理对），超长时末尾补省略号。
 * 硬保证：返回值的代码点数不超过 maxChars。
 * @param {unknown} text
 * @param {number} [maxChars]
 * @returns {string}
 */
export function clipText(text, maxChars = DEFAULT_COMPACTION_SUMMARY.maxChars) {
  const s = String(text ?? '').trim();
  const raw = Number(maxChars);
  const n = Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_COMPACTION_SUMMARY.maxChars;
  const chars = Array.from(s);
  if (chars.length <= n) return s;
  if (n <= 1) return chars.slice(0, n).join('');
  return `${chars.slice(0, n - 1).join('')}…`;
}

/**
 * 给摘要模型的提示词：只产出长期可复用结论，并强制字数上限。
 * @param {string} sourceText
 * @param {number} maxChars
 */
export function buildSummaryPrompt(sourceText, maxChars = DEFAULT_COMPACTION_SUMMARY.maxChars) {
  const system = [
    '你是长期记忆摘要器。下面是一个会话在上下文压缩时生成的摘要。',
    '把它提炼成一条可跨会话复用的长期记忆：只保留任务目标、长期约束/偏好、已确认的关键决策与事实、已完成的结果、未完成的下一步，以及继续工作必需的路径/命令/名称。',
    '去掉流水账、临时状态、工具输出和已过时信息；不要编造；如果同一事实有更新，以最新为准。',
    '用用户的语言，直接输出正文，不要标题、不要代码围栏、不要调用工具。',
    `严格不超过 ${maxChars} 个字符（中文按字计）。`,
  ].join('\n');
  return { system, user: String(sourceText ?? '').trim() };
}

/**
 * 消费 `llm.stream()` 的 chunk，收集文本并检查终止原因。
 * @param {AsyncIterable<any>} stream
 */
export async function collectStreamText(stream) {
  let text = '';
  const fallbackBlocks = [];
  let finish = null;
  for await (const chunk of stream) {
    if (!chunk || typeof chunk !== 'object') continue;
    if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
    else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') {
      fallbackBlocks.push(chunk.block.text);
    } else if (chunk.type === 'finish') finish = chunk.reason ?? null;
  }
  if (!text && fallbackBlocks.length > 0) text = fallbackBlocks.join('');
  return { text, finish };
}

/**
 * 用宿主 `llm.stream()` 再提炼一遍压缩摘要。
 * 不 import 任何 `@deepseek-ai/*`；只按公开的 StreamChunk 形状消费。
 * @param {any} llm 宿主 llm 服务
 * @param {{provider:string, model:string, sourceText:string, maxChars:number, signal?:AbortSignal,
 *          timeoutMs?:number, sessionId?:string}} options
 * @returns {Promise<{ok:true,text:string}|{ok:false,code:string,error?:string}>}
 */
export async function summarizeCompactionWithLlm(llm, options = {}) {
  const { provider, model, sourceText, maxChars, signal, sessionId } = options;
  const timeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : COMPACTION_SUMMARY_TIMEOUT_MS;
  if (!llm || typeof llm.stream !== 'function') return { ok: false, code: 'llm_unavailable' };
  if (!provider || !model) return { ok: false, code: 'llm_route_missing' };
  const source = clipText(sourceText, MAX_INPUT_CHARS);
  if (!source) return { ok: false, code: 'empty_input' };
  if (signal?.aborted) return { ok: false, code: 'aborted' };

  const { system, user } = buildSummaryPrompt(source, maxChars);
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal?.reason);
  if (signal) signal.addEventListener('abort', onAbort, { once: true });

  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = Object.assign(new Error('compaction summary timeout'), { code: 'timeout' });
      controller.abort(error);
      reject(error);
    }, timeoutMs);
    if (typeof timer?.unref === 'function') timer.unref();
  });

  const streamPromise = (async () => {
    const limit = Math.max(1, Number(maxChars) || DEFAULT_COMPACTION_SUMMARY.maxChars);
    const stream = llm.stream({
      provider,
      model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: user }] }],
      maxTokens: Math.max(256, Math.min(4096, Math.ceil(limit * 3))),
      ...(sessionId ? { sessionId } : {}),
      signal: controller.signal,
    });
    const { text, finish } = await collectStreamText(stream);
    if (finish && finish.kind && finish.kind !== 'stop') {
      return {
        ok: false,
        code:
          finish.kind === 'max-tokens'
            ? 'max_tokens'
            : finish.kind === 'aborted'
              ? 'aborted'
              : 'llm_error',
        error: finish.failure?.message ?? finish.kind,
      };
    }
    const clipped = clipText(text, limit);
    if (!clipped) return { ok: false, code: 'empty_output' };
    return { ok: true, text: clipped };
  })();
  // 超时先返回时，防止后台流稍后 reject 变成 unhandledRejection。
  void streamPromise.catch(() => {});
  try {
    return await Promise.race([streamPromise, timeoutPromise]);
  } catch (err) {
    return {
      ok: false,
      code: err?.code === 'timeout' ? 'timeout' : 'llm_error',
      error: String(err?.message ?? err),
    };
  } finally {
    if (timer) clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * 处理一次已经成功的压缩：LLM 再摘要（失败降级为截断）→ 写工作区记忆。
 * @param {{runtime:any, llm?:any, record:object, config?:object, timeoutMs?:number, signal?:AbortSignal}} options
 */
export async function processCompactionSummary(options = {}) {
  const { runtime, llm, record, timeoutMs, signal } = options;
  const config = options.config ?? runtime?.compactionSummary ?? DEFAULT_COMPACTION_SUMMARY;
  if (!config?.enabled) return { ok: false, code: 'disabled' };
  const workspaceId = record?.workspaceId ?? runtime?.workspaceId ?? null;
  if (!workspaceId) return { ok: false, code: 'workspace_required' };
  const sourceText = String(record?.summaryText ?? '').trim();
  if (!sourceText) return { ok: false, code: 'empty_summary' };

  let text = '';
  let source = 'fallback';
  if (llm && record?.provider && record?.model) {
    const llmResult = await summarizeCompactionWithLlm(llm, {
      provider: record.provider,
      model: record.model,
      sourceText,
      maxChars: config.maxChars,
      signal,
      timeoutMs,
      sessionId: record.sessionId ?? undefined,
    });
    if (llmResult.ok && llmResult.text) {
      text = llmResult.text;
      source = 'llm';
    } else {
      try {
        runtime?.diagnostics?.push?.(
          `compaction summary llm: ${llmResult.code ?? 'failed'}${llmResult.error ? ` (${llmResult.error})` : ''}`,
        );
      } catch {
        /* 记录诊断失败不影响兜底 */
      }
    }
  }
  if (!text) text = clipText(sourceText, config.maxChars);
  if (!text) return { ok: false, code: 'empty_summary' };

  const stored =
    typeof runtime?.recordCompactionSummary === 'function'
      ? await runtime.recordCompactionSummary({
          workspaceId,
          sessionId: record?.sessionId ?? null,
          text,
        })
      : runtime?.memory?.addCompactionSummary?.({
          workspaceId,
          sessionId: record?.sessionId ?? null,
          text,
          author: 'compaction',
        });
  if (!stored) return { ok: false, code: 'store_unavailable' };
  if (!stored.ok) return { ...stored, source };
  return { ...stored, source, text, workspaceId };
}

/**
 * 监听会话的压缩事件，成功压缩后自动生成一条工作区记忆摘要。
 *
 * @param {object} ctx Host 插件上下文（需要 `on`；可选 `get` 取 llm）
 * @param {any} runtime HostRuntime
 * @param {{config?:object, timeoutMs?:number}} [options]
 * @returns {(() => void) & { waitIdle: () => Promise<void> }} 卸载函数（带 waitIdle 供测试/收尾）
 */
export function installCompactionSummary(ctx, runtime, options = {}) {
  const config = normalizeCompactionSummaryConfig(
    options.config ?? runtime?.compactionSummary ?? runtime?.config?.compactionSummary,
  );
  const timeoutMs =
    Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : COMPACTION_SUMMARY_TIMEOUT_MS;
  if (!config.enabled || !ctx || typeof ctx.on !== 'function' || !runtime) {
    return Object.assign(() => {}, { waitIdle: async () => {} });
  }

  const pending = new Map();
  const tasks = new Set();
  const tails = new Map();
  let disposed = false;

  const keyOf = (session, event) =>
    `${session?.id ?? ''}\u0000${event?.data?.compactionId ?? ''}`;

  const getLlm = () => {
    try {
      return typeof ctx.get === 'function' ? ctx.get('llm') ?? null : null;
    } catch {
      return null;
    }
  };

  const schedule = (record) => {
    if (disposed) return;
    const sessionKey = String(record.sessionId ?? '');
    const previous = tails.get(sessionKey) ?? Promise.resolve();
    let task;
    task = previous
      .then(async () => {
        if (disposed) return null;
        const result = await processCompactionSummary({
          runtime,
          llm: getLlm(),
          record,
          config,
          timeoutMs,
        });
        if (result?.ok && !disposed) {
          runtime.lastCompactionSummary = { at: Date.now(), ...result };
        }
        return result;
      })
      .catch((err) => {
        try {
          runtime.diagnostics?.push?.(`compaction summary: ${err?.message ?? err}`);
        } catch {
          /* ignore */
        }
      })
      .finally(() => {
        tasks.delete(task);
        if (tails.get(sessionKey) === task) tails.delete(sessionKey);
      });
    tails.set(sessionKey, task);
    tasks.add(task);
  };

  const listener = (session, event) => {
    if (!event || typeof event.type !== 'string') return;
    const compactionId = event.data?.compactionId;
    if (!compactionId) return;
    const key = keyOf(session, event);

    if (event.type === 'compaction/summary') {
      const summaryText = extractSummaryText(event.data?.summary);
      if (!summaryText) return;
      if (typeof event.data?.provider === 'string' && typeof event.data?.model === 'string') {
        runtime.lastSummaryRoute = { provider: event.data.provider, model: event.data.model };
      }
      pending.set(key, {
        compactionId,
        sessionId: session?.id ?? null,
        workspaceId: session?.header?.cwd ?? runtime.workspaceId ?? null,
        summaryText,
        provider: typeof event.data?.provider === 'string' ? event.data.provider : null,
        model: typeof event.data?.model === 'string' ? event.data.model : null,
      });
      return;
    }

    if (event.type === 'compaction/end') {
      const record = pending.get(key);
      pending.delete(key);
      if (!record) return;
      if (event.data?.error) {
        try {
          runtime.diagnostics?.push?.(`compaction summary skipped: ${event.data.error}`);
        } catch {
          /* ignore */
        }
        return;
      }
      schedule(record);
    }
  };

  const off = ctx.on('session/event', listener, { global: true });

  return Object.assign(
    () => {
      disposed = true;
      try {
        off?.();
      } catch {
        /* 卸载异常不外抛 */
      }
      pending.clear();
    },
    {
      waitIdle: async () => {
        while (tasks.size > 0) {
          await Promise.allSettled([...tasks]);
        }
      },
    },
  );
}
