/**
 * lib/notify.js —— 通知模块（M7，DESIGN §9 / IMPLEMENTATION §3.5）。
 *
 * 职责：
 *   1) registerScheduleNotify：重启前为每个排队会话登记 schedule 投递（prompt="已重启"）；
 *   2) attemptSoftResumeNotify：宿主恢复后探测 sessionAutoResume（软集成）——
 *      订阅 watch 流等排队会话 status==='resumed' 后发"已重启"（M10 复盘改为等待式）；
 *   3) fallbackScheduleNotify：soft 不可用时的兜底——直接向排队会话写消息"已重启"；
 *   4) sendOnce：统一入口（DESIGN §9 顺序：soft 优先，否则兜底；notifyDone 去重）。
 *
 * 关键契约（均已从宿主安装源码核实，路径见各注释）：
 *   - schedule：create({ title, prompt, timing, target? })；timing={kind:'after', after_seconds}
 *     必须为正整数（0 会被拒）→ 取 1；target={kind:'session', sessionId}；
 *     归档/删除的会话登记会失败（schedule/target-archived），逐会话容错。
 *   - sessionAutoResume：watch 为 @Remote({mode:'stream'}) 异步流，yield 整帧
 *     { previousRun, selectionLimit, items, earlierRuns }；items[].status ∈
 *     'awaiting-decision'|'queued'|'resuming'|'resumed'|'failed'。
 *     cordis Context.get(name) 返回服务实例（无 inject 依赖），缺失为 undefined。
 *   - 直接写会话消息：ctx.sessions.get(id) → SessionInterface（dsh-session-store）；
 *     session.append([[ 'user/message', data, { surfaceOp:'append' } ]])；
 *     user/message data = UserMessage { id, content, source:{kind:'user'} }；
 *     append 后 ctx.sessions.flush(session)。
 *
 * 约束：纯 ESM、零第三方依赖（仅 node:crypto）；UTF-8 无 BOM；中文注释。
 */

import { randomUUID } from 'node:crypto';
import { buildNotice, NOTICE_TEXT } from './notify-text.js';

export { NOTICE_TEXT };

/** schedule 任务标题（契约要求非空、≤120 字符）。 */
const SCHEDULE_TITLE = '自动重启守护：已重启';

/**
 * schedule 即时投递延迟秒数。
 * 【已核实】after_seconds 必须为正整数（dsh-schedule/src/domain.ts:851），0 会被拒 → 取 1。
 */
const SCHEDULE_AFTER_SECONDS = 1;

/** sessionAutoResume watch 流的状态取值。 */
const SOFT_STATUS_RESUMED = 'resumed';

/**
 * 从 queueSnapshot 取排队会话 id（容错：非数组/缺字段时返回空）。
 * state.requests 形如 DESIGN §5.2。
 * @returns {string[]} 去重后的 sessionId 列表
 */
function queueIdsFromSnapshot(queueSnapshot) {
  if (!Array.isArray(queueSnapshot)) return [];
  const ids = [];
  for (const item of queueSnapshot) {
    if (item && typeof item.sessionId === 'string' && item.sessionId !== '') ids.push(item.sessionId);
  }
  return ids;
}

/**
 * 从 state（StateStore，M2 定稿接口）读排队会话 id。
 * @returns {{ ids: string[], corrupt: boolean, message?: string }}
 */
async function queueIdsFromState(state) {
  let snap;
  try {
    snap = await state.readState();
  } catch (err) {
    return { ids: [], corrupt: false, message: `读取状态失败：${String(err?.message ?? err)}` };
  }
  if (snap && snap.corrupt) return { ids: [], corrupt: true, message: snap.message };
  return { ids: queueIdsFromSnapshot(snap?.requests ?? []), corrupt: false };
}

/**
 * 探测 Host 是否提供 sessionAutoResume（DESIGN §9 软集成：A 采纳）。
 * cordis Context.get(name) 返回服务实例或 undefined；get 抛错同样视为不可用。
 * 软集成的铁律是"缺失即回退"，绝不能因探测本身抛错拖垮调用方。
 * @returns {object|null} 服务实例；不可用返回 null
 */
function getSoftService(ctx) {
  try {
    const svc = ctx?.get?.('sessionAutoResume');
    if (!svc || typeof svc !== 'object') return null;
    return svc;
  } catch {
    return null;
  }
}

/**
 * 通用安全取服务：cordis 的 ctx 属性访问受 inject 限制——未 inject 时访问 ctx.<name>
 * 会抛 `cannot get property "<name>" without inject`（M10 第五/七轮实测）。
 * 先试属性（已 inject 的场景），失败再 ctx.get(name)（无 inject 读法），全程不抛。
 */
function getService(ctx, name) {
  try {
    const direct = ctx?.[name];
    if (direct) return direct;
  } catch {
    /* 未 inject：走 ctx.get */
  }
  try {
    return ctx?.get?.(name);
  } catch {
    return undefined;
  }
}

/**
 * 安全取 sessions 服务：cordis 的 ctx 属性访问受 inject 限制——未 inject 时访问
 * ctx.sessions 会抛 `cannot get property "sessions" without inject`（M10 第五轮实测）。
 * ctx.get(name) 是"无 inject 读法"；先试属性（已 inject 的场景），失败再 ctx.get。
 */
function getSessionsService(ctx) {
  return getService(ctx, 'sessions');
}

/**
 * 向一个会话直接写入"已重启"（兜底通道与 soft 通道共用的直接投递原语）。
 *
 * 写入形态：ctx.sessions.get(id) → SessionInterface；
 *   session.append([[ 'user/message', { id, content, source }, { surfaceOp:'append' } ]]);
 *   user/message data = UserMessage { id, content, source:{kind:'user'} }。
 * 抛错（会话未加载/已归档）由调用方逐会话容错。
 * @returns {Promise<void>}
 */
async function deliverDirect(ctx, sessionId, text = NOTICE_TEXT) {
  let session = getSessionsService(ctx)?.get?.(sessionId);
  let agent = null;
  if (session) {
    try { agent = getService(ctx, 'agents')?.get?.(sessionId) ?? null; } catch { agent = null; }
  }
  if (!session) {
    // 重启后会话通常未被加载（sessions.get 找不到）：用 Host 的 sessionController.resolveAgent
    // 把会话加载成 live Agent（官方 session-auto-resume 同一路径）；拿到 agent.session 后即可投递。
    try {
      const sc = getService(ctx, 'sessionController');
      if (sc && typeof sc.resolveAgent === 'function') {
        const resolved = await sc.resolveAgent(sessionId);
        if (resolved && resolved.error) throw resolved.error;
        agent = resolved?.agent ?? null;
        session = resolved?.agent?.session ?? getSessionsService(ctx)?.get?.(sessionId);
      }
    } catch (err) {
      throw new Error(`加载会话 ${sessionId} 失败：${String(err?.message ?? err)}`);
    }
  }
  if (!session || typeof session.append !== 'function') {
    throw new Error(`会话 ${sessionId} 不可用（未加载或已归档）`);
  }
  const message = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  };
  // 关键（M10 第六轮实测）：只 session.append 只是写进事件记录、不唤醒 agent loop
  //（用户看到"已重启"但会话没有任何反应）。要用 agent.followup(message)——
  // "Queue an ordinary follow-up turn and wake the driver"（dsh-agent runtime-types）。
  // 只有拿不到 agent 时退回 append（消息至少可见）。
  if (agent && typeof agent.followup === 'function') {
    agent.followup(message);
    try {
      await getSessionsService(ctx)?.flush?.(session);
    } catch {
      /* flush 失败仅告警级别，消息已入 inbox */
    }
    return;
  }
  session.append([['user/message', message, { surfaceOp: 'append' }]]);
  // 与官方 notify/续跑一致：append 后请求 flush（dsh-schedule、dsh-session-auto-resume）。
  try {
    await getSessionsService(ctx)?.flush?.(session);
  } catch {
    /* flush 失败仅告警级别，消息已 append，不视为投递失败 */
  }
}

/**
 * 1) 重启前登记 schedule 投递（DESIGN §6.4 / §9 主通道）。
 * 为每个排队会话 create 一条即时投递任务；单会话失败（归档/删除/校验）不中断整体。
 * @param {object} ctx 宿主上下文（schedule 服务）
 * @param {object} [state] StateStore（签名对齐调用方；本函数不读写状态）
 * @param {Array<{sessionId:string}>|null} queueSnapshot 排队会话快照
 * @returns {Promise<{registered:string[], failed:Array<{sessionId:string,error:string}>, results:Array}>}
 */
export async function registerScheduleNotify(ctx, state, queueSnapshot, options = {}) {
  const ids = queueIdsFromSnapshot(queueSnapshot);
  const text = await noticeFromState(state, options);
  const results = [];
  const failed = [];
  for (const sessionId of ids) {
    try {
      const task = await ctx?.schedule?.create?.({
        title: SCHEDULE_TITLE,
        prompt: text,
        timing: { kind: 'after', after_seconds: SCHEDULE_AFTER_SECONDS },
        target: { kind: 'session', sessionId },
      });
      results.push({ sessionId, ok: true, taskId: task?.id ?? null });
    } catch (err) {
      const error = String(err?.message ?? err);
      results.push({ sessionId, ok: false, error });
      failed.push({ sessionId, error });
    }
  }
  return { registered: results.filter((r) => r.ok).map((r) => r.sessionId), failed, results };
}

/**
 * 按当前轮次生成通知文本；状态不可读或损坏时退回最小文本。
 * @param {object} state StateStore
 * @param {{detail?:string, notice?:string}} [options]
 * @returns {Promise<string>}
 */
async function noticeFromState(state, options = {}) {
  if (typeof options.notice === 'string') return options.notice;
  try {
    const snap = await state.readState();
    if (!snap || snap.corrupt || !snap.currentRound) return NOTICE_TEXT;
    return buildNotice(snap.currentRound, { detail: options.detail, stateFilePath: state.filePath });
  } catch {
    return NOTICE_TEXT;
  }
}

/** 本轮已经成功送达通知的会话集合（重试时跳过，避免重复发送）。 */
async function deliveredSessionsFromState(state) {
  try {
    const snap = await state.readState();
    if (!snap || snap.corrupt || !snap.currentRound) return new Set();
    const arr = snap.currentRound.notifiedSessions;
    return new Set(Array.isArray(arr) ? arr.filter((s) => typeof s === 'string') : []);
  } catch {
    return new Set();
  }
}

/**
 * 2) 宿主恢复后的软集成通知（DESIGN §9，A 采纳；M10 复盘：改为「等 resumed」）。
 *
 * 实测：重启后 sessionAutoResume 的候选会话初始状态是 `awaiting-decision`（等用户在
 * 恢复卡片上点「继续」）——一帧快照里没有 `resumed`，导致一封通知也发不出去。
 * 改为：订阅 `sessionAutoResume.watch` 流，等排队会话变成 `resumed`（用户点继续或策略
 * 自动恢复；届时 sessionController.resolveAgent 已把会话加载成 live）→ `ctx.sessions.get(id)`
 * 这时才有 Session → deliverDirect 追加「已重启」。
 *   - status==='failed' → 跳过；从 view 消失（被 dismiss）→ 跳过；
 *   - 超时（softWaitMs 默认 300s）仍非 resumed → 记 skipped 结束；
 *   - 无 svc/watch → `softUnavailable:true` 交回调用方走兜底（不硬依赖）。
 * 结束后置 notifyDone（DESIGN §9 去重）。
 * @param {object} ctx 宿主上下文
 * @param {object} state StateStore（排队集合与去重均从状态读取）
 * @param {Array<{sessionId:string}>|null} [queueSnapshot] 可选的排队快照（优先于 state）
 * @param {{softWaitMs?: number}} [options] softWaitMs：等待 resumed 的超时（默认 300000ms）
 * @returns {Promise<{softUnavailable:boolean, notified:string[], skipped:string[], failures:Array}>}
 */
export async function attemptSoftResumeNotify(ctx, state, queueSnapshot, options = {}) {
  const svc = getSoftService(ctx);
  if (!svc || typeof svc.watch !== 'function') {
    return { softUnavailable: true, notified: [], skipped: [], failures: [] };
  }

  const queue = Array.isArray(queueSnapshot)
    ? { ids: queueIdsFromSnapshot(queueSnapshot), corrupt: false }
    : await queueIdsFromState(state);
  if (queue.corrupt) {
    return { softUnavailable: true, notified: [], skipped: [], failures: [{ error: `状态损坏：${queue.message}` }] };
  }

  const waitMs = Number.isFinite(options.softWaitMs) && options.softWaitMs > 0
    ? options.softWaitMs
    : 300000;
  const delivered = await deliveredSessionsFromState(state);
  const notified = [];
  const skipped = queue.ids.filter((id) => delivered.has(id));
  const failures = [];
  const text = await noticeFromState(state, options);
  const pending = new Set(queue.ids.filter((id) => !delivered.has(id)));
  const seen = new Set();
  if (pending.size === 0) {
    try { await state.markNotifyDone(); } catch { /* 写入失败不翻转结果 */ }
    return { softUnavailable: false, notified, skipped, failures };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => { try { controller.abort(); } catch { /* noop */ } }, waitMs);
  try {
    const iterator = svc.watch(controller.signal)[Symbol.asyncIterator]();
    while (pending.size > 0) {
      const next = await iterator.next();
      if (next.done) break;
      const view = next.value;
      if (!view || !Array.isArray(view.items)) continue;
      const byId = new Map(view.items.map((it) => [it && it.sessionId, it]));
      for (const sid of [...pending]) {
        const item = byId.get(sid);
        if (!item) {
          if (seen.has(sid)) { skipped.push(sid); pending.delete(sid); } // 曾出现、现消失 → dismissed
          continue; // 还没出现在候选里：继续等
        }
        seen.add(sid);
        if (item.status === SOFT_STATUS_RESUMED) {
          try {
            await deliverDirect(ctx, sid, text);
            notified.push(sid);
            try { await state.markSessionNotified(sid); } catch { /* 状态写入失败不翻转投递结果 */ }
          } catch (err) {
            failures.push({ sessionId: sid, error: String(err?.message ?? err) });
          }
          pending.delete(sid);
        } else if (item.status === 'failed') {
          skipped.push(sid);
          pending.delete(sid);
        }
        // awaiting-decision / queued / resuming → 继续等下一帧
      }
    }
  } catch {
    /* 流异常：已处理的照常返回，剩余按 skipped 收尾 */
  } finally {
    clearTimeout(timer);
    try { controller.abort(); } catch { /* noop */ }
  }
  for (const sid of pending) skipped.push(sid);

  try {
    await state.markNotifyDone();
  } catch {
    /* 状态写入失败不翻转结果 */
  }
  return { softUnavailable: false, notified, skipped, failures };
}

/**
 * 3) schedule 通道兜底（DESIGN §9 兜底通道）：直接向每个排队会话写"已重启"。
 * 去重：入口检查 needsNotify()（succeeded && !notifyDone），已发过则短路。
 * @param {object} ctx 宿主上下文（sessions 服务）
 * @param {object} state StateStore
 * @param {Array<{sessionId:string}>|null} queueSnapshot 排队会话快照
 * @param {{force?:boolean}} [options] force=true 跳过 needsNotify 前置去重（重试用，M10 第 13 轮）
 * @returns {Promise<{method:'schedule'|'none', notified:string[], skipped:string[], failures:Array}>}
 */
export async function fallbackScheduleNotify(ctx, state, queueSnapshot, options = {}) {
  const queue = Array.isArray(queueSnapshot)
    ? { ids: queueIdsFromSnapshot(queueSnapshot), corrupt: false }
    : await queueIdsFromState(state);
  if (queue.corrupt) {
    return { method: 'none', notified: [], skipped: [], failures: [{ error: `状态损坏：${queue.message}` }] };
  }
  const ids = queue.ids;
  if (ids.length === 0) return { method: 'none', notified: [], skipped: [], failures: [] };
  if (!options.force && !(await state.needsNotify())) {
    return { method: 'none', notified: [], skipped: ids, failures: [] };
  }

  const notified = [];
  const failures = [];
  const text = await noticeFromState(state, options);
  const delivered = await deliveredSessionsFromState(state);
  const pendingIds = ids.filter((id) => !delivered.has(id));
  const skipped = ids.filter((id) => delivered.has(id));
  if (pendingIds.length === 0) {
    try { await state.markNotifyDone(); } catch { /* 写入失败不翻转结果 */ }
    return { method: 'none', notified, skipped, failures };
  }
  for (const sessionId of pendingIds) {
    try {
      await deliverDirect(ctx, sessionId, text);
      notified.push(sessionId);
      try { await state.markSessionNotified(sessionId); } catch { /* 状态写入失败不翻转投递结果 */ }
    } catch (err) {
      failures.push({ sessionId, error: String(err?.message ?? err) });
    }
  }
  // 只有全部成功才置 notifyDone（M10 第 13 轮实测）：无条件置位会让下一次
  // force 重试撞上 fallbackScheduleNotify 自己的 needsNotify 闸门 → 返回 none 空转。
  if (failures.length === 0) {
    try {
      await state.markNotifyDone();
    } catch {
      /* 同上：写入失败不翻转结果 */
    }
  }
  return { method: 'schedule', notified, skipped, failures };
}

/**
 * 4) 统一入口（DESIGN §9 顺序）：
 *   a) notifyDone 去重前置——已发过直接 none；
 *   b) soft 可用（探测 sessionAutoResume 且 preferSoft）→ attemptSoftResumeNotify（等 resumed）；
 *   c) soft 不可用/失败 → fallbackScheduleNotify 直接补发。
 * 任何一条成功/失败都尊重 notifyDone 防重发（两条通道内部各自置位）。
 * @param {object} ctx 宿主上下文
 * @param {object} state StateStore
 * @param {Array<{sessionId:string}>|null} queueSnapshot 排队会话快照（null 时从 state 读取）
 * @param {{preferSoft?:boolean, softWaitMs?:number, force?:boolean}} [options]
 *   preferSoft=false 跳过 soft 直走兜底；force=true 跳过 needsNotify 前置去重（重试用）
 * @returns {Promise<{method:'soft'|'schedule'|'none', notified:string[], skipped:string[], failures:Array}>}
 */
export async function sendOnce(ctx, state, queueSnapshot, options = {}) {
  const queue = Array.isArray(queueSnapshot)
    ? { ids: queueIdsFromSnapshot(queueSnapshot), corrupt: false }
    : await queueIdsFromState(state);
  if (queue.corrupt) {
    return { method: 'none', notified: [], skipped: [], failures: [{ error: `状态损坏：${queue.message}` }] };
  }
  const ids = queue.ids;
  if (ids.length === 0) return { method: 'none', notified: [], skipped: [], failures: [] };
  if (!options.force && !(await state.needsNotify())) {
    return { method: 'none', notified: [], skipped: ids, failures: [] };
  }
  // 文本只在本轮第一次发送时生成，后续重试复用同一份（同一轮次状态不变 → 内容确定）。
  const notice = await noticeFromState(state, options);
  const sendOptions = { ...options, notice };

  if (options.preferSoft !== false) {
    const svc = getSoftService(ctx);
    if (svc) {
      const res = await attemptSoftResumeNotify(ctx, state, queueSnapshot, sendOptions);
      if (!res.softUnavailable) {
        return { method: 'soft', notified: res.notified, skipped: res.skipped, failures: res.failures };
      }
      // soft 不可用/读取失败：继续走兜底（软集成铁律：缺失即回退，不硬依赖）。
    }
  }

  const res = await fallbackScheduleNotify(ctx, state, queueSnapshot, sendOptions);
  return { method: res.method, notified: res.notified, skipped: res.skipped, failures: res.failures };
}
