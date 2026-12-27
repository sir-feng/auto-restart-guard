/**
 * lib/state.js —— 状态文件读写模块（M2，DESIGN §5 / IMPLEMENTATION §3.1）。
 *
 * 能力清单：
 *   a) readState() / writeState(next)：state.json 读写；
 *   b) 原子写：同目录临时文件 + rename 替换（防半写、防并发读到中间态）；
 *   c) enqueue(sessionId, reason)：按 sessionId 去重（重复入队视为已存在）；
 *      dequeue(sessionId)：取消排队，幂等；
 *   d) 轮次管理：beginRound / completeRound / failRound / markNotifyDone /
 *      isRoundSucceeded，字段按 DESIGN §5.2；
 *   e) 损坏策略：readState 遇 JSON 损坏返回 { corrupt: true, message }，
 *      不静默重建；clearCorrupt() / resetForTests() 供测试与人工恢复用。
 *
 * 约束：纯 ESM、零第三方依赖（仅 node:fs / node:path）；
 *       状态文件路径由调用方传入（{ baseDir } 或 { filePath }），
 *       不依赖 DSH_INSTALL_DIR / env，可独立测试。
 */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** 默认状态文件名（DESIGN §5.1） */
const DEFAULT_STATE_FILENAME = 'state.json';

/**
 * 结构校验：损坏 = JSON 解析失败或结构不符（IMPLEMENTATION §3.1：不静默重建）。
 * 返回 null 表示合法，否则返回中文错误说明。
 */
function validateShape(parsed) {
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return '顶层必须是 JSON 对象';
  }
  if (typeof parsed.version !== 'number') {
    return '缺少数字字段 version';
  }
  if (!Array.isArray(parsed.requests)) {
    return '缺少数组字段 requests';
  }
  if (parsed.currentRound !== null && (typeof parsed.currentRound !== 'object' || Array.isArray(parsed.currentRound))) {
    return 'currentRound 必须为 null 或对象';
  }
  if (parsed.healthyBaseline !== null && (typeof parsed.healthyBaseline !== 'object' || Array.isArray(parsed.healthyBaseline))) {
    return 'healthyBaseline 必须为 null 或对象';
  }
  return null;
}

/** 空状态：首次运行 / clearCorrupt 后的写入起点 */
export function emptyState() {
  return {
    version: 1,
    requests: [],
    currentRound: null,
    healthyBaseline: null,
  };
}

export class StateStore {
  /**
   * @param {{ baseDir?: string, filePath?: string }} options
   *   两者给其一：baseDir → <baseDir>/state.json；filePath → 直接指定。
   */
  constructor(options = {}) {
    if (!options || (options.baseDir == null && options.filePath == null)) {
      throw new TypeError('StateStore 需要 { baseDir } 或 { filePath } 之一');
    }
    this._filePath = options.filePath ?? join(options.baseDir, DEFAULT_STATE_FILENAME);
  }

  /** 状态文件路径（供其他模块直接读取，如监督进程交接参数） */
  get filePath() {
    return this._filePath;
  }

  /**
   * 读状态文件。
   * @returns {Promise<object>} 正常时为状态对象；文件不存在时返回空状态（首次运行）；
   *   损坏时为 { corrupt: true, message } —— 调用方必须显式检查 corrupt，
   *   模块绝不静默用空状态覆盖损坏现场。
   */
  async readState() {
    let raw;
    try {
      raw = await readFile(this._filePath, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return emptyState();
      throw err; // 权限等 IO 错误按异常上抛，不当作损坏
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      return { corrupt: true, message: `state.json JSON 解析失败：${err.message}` };
    }
    const shapeError = validateShape(parsed);
    if (shapeError) return { corrupt: true, message: `state.json 结构损坏：${shapeError}` };
    return parsed;
  }

  /**
   * 原子写状态文件：先写同目录临时文件，再 rename 替换目标。
   * 决策（DESIGN §13 风险表）：
   *   - 同一卷内 rename 是原子操作，读者要么看到旧文件要么看到新文件，不会读到半写内容；
   *   - 临时文件名带 pid + 时间戳，避免多写者互踩；
   *   - Node 的 'utf8' 编码默认不写 BOM（团队规程：配置禁 BOM）；
   *   - 写失败时清理临时文件，不留垃圾。
   */
  async writeState(next) {
    if (next === null || typeof next !== 'object' || Array.isArray(next)) {
      throw new TypeError('writeState 需要状态对象');
    }
    // 浅拷贝并补齐必填字段，防止调用方传入残缺对象写出"读不回来"的文件
    const state = {
      ...next,
      version: typeof next.version === 'number' ? next.version : 1,
      requests: Array.isArray(next.requests) ? next.requests : [],
    };
    await mkdir(dirname(this._filePath), { recursive: true });
    const tmp = `${this._filePath}.tmp-${process.pid}-${Date.now()}`;
    try {
      await writeFile(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
      await rename(tmp, this._filePath);
    } catch (err) {
      try {
        await rm(tmp, { force: true });
      } catch {
        /* 临时文件可能未生成，忽略清理失败 */
      }
      throw err;
    }
  }

  /**
   * 入队（DESIGN §2 步骤 2）：按 sessionId 去重。
   * 重复入队视为已存在，直接返回该请求（不改原因、不改时间）。
   */
  async enqueue(sessionId, reason) {
    const state = await this.readState();
    if (state.corrupt) return { ok: false, corrupt: true, message: state.message };
    const existing = state.requests.find((r) => r && r.sessionId === sessionId);
    if (existing) {
      return { ok: true, added: false, deduped: true, request: existing };
    }
    const request = { sessionId, reason: reason ?? '', requestedAt: new Date().toISOString() };
    state.requests.push(request);
    await this.writeState(state);
    return { ok: true, added: true, request };
  }

  /** 取消排队（DESIGN §3 队列取消决策）：幂等，不存在也返回 ok。 */
  async dequeue(sessionId) {
    const state = await this.readState();
    if (state.corrupt) return { ok: false, corrupt: true, message: state.message };
    const before = state.requests.length;
    state.requests = state.requests.filter((r) => r && r.sessionId !== sessionId);
    const removed = state.requests.length !== before;
    if (removed) await this.writeState(state);
    return { ok: true, removed };
  }

  /**
   * 开始新一轮（DESIGN §6.1）：置 currentRound。
   * 已有未终结轮次（pending/running/recovering）时拒绝，防覆盖进行中的轮次。
   * @param {{ id?: string, backupPath?: string }} [options]
   */
  async beginRound(options = {}) {
    const state = await this.readState();
    if (state.corrupt) return { ok: false, corrupt: true, message: state.message };
    const current = state.currentRound;
    if (current && !['succeeded', 'failed'].includes(current.status)) {
      return { ok: false, reason: 'round-in-progress', round: current };
    }
    const round = {
      id: options.id ?? `round-${Date.now()}`,
      status: 'pending',
      startedAt: new Date().toISOString(),
      attempts: 0,
      backupPath: options.backupPath ?? null,
      failures: [],
      notifyDone: false,
      // 本轮已成功送达通知的会话（重试只补未送达会话，避免重复打扰）。
      notifiedSessions: [],
    };
    state.currentRound = round;
    await this.writeState(state);
    return { ok: true, round };
  }

  /**
   * 轮次成功（DESIGN §6.8）：置 succeeded；result 记为该轮结果
   * （如新宿主 healthy 标记时间 / 新 URL，由 M6 监督进程写入）。
   * 已 succeeded 时幂等返回，不重置 notifyDone。
   */
  async completeRound(result) {
    const state = await this.readState();
    if (state.corrupt) return { ok: false, corrupt: true, message: state.message };
    const round = state.currentRound;
    if (!round) return { ok: false, reason: 'no-round' };
    if (round.status === 'succeeded') {
      // 监督进程在健康标记出现后才调用 finishSuccess（带 recovered/attempts/recoveredFrom）。
      // 此时新宿主内的插件可能已通过 armed 分支先置 succeeded；这里合并结果字段（保留已有
      // url/backup 等），让「回退版本」等诊断信息不因 already:true 被丢弃。
      if (result !== undefined) {
        const prev = round.result && typeof round.result === 'object' ? round.result : {};
        round.result = { ...prev, ...result };
        await this.writeState(state);
      }
      return { ok: true, already: true, round };
    }
    round.status = 'succeeded';
    if (result !== undefined) {
      const prev = round.result && typeof round.result === 'object' ? round.result : {};
      round.result = { ...prev, ...result };
    }
    round.completedAt = new Date().toISOString();
    await this.writeState(state);
    return { ok: true, round };
  }

  /**
   * 轮次失败（DESIGN §6.9）：追加诊断摘要并置 failed。
   * diagnosis 字段对齐 DESIGN §5.2 failures 项：{ attempt?, snapshotTried?, reason?, diffFiles? }。
   * 已 succeeded 的轮次拒绝置失败。
   */
  async failRound(diagnosis = {}, options = {}) {
    const state = await this.readState();
    if (state.corrupt) return { ok: false, corrupt: true, message: state.message };
    const round = state.currentRound;
    if (!round) return { ok: false, reason: 'no-round' };
    if (round.status === 'succeeded') return { ok: false, reason: 'round-succeeded' };
    round.failures.push({
      attempt: diagnosis.attempt ?? round.failures.length + 1,
      snapshotTried: diagnosis.snapshotTried ?? null,
      reason: diagnosis.reason ?? 'unknown',
      diffFiles: Array.isArray(diagnosis.diffFiles) ? diagnosis.diffFiles : [],
    });
    // 恢复过程中的诊断记录（options.terminal === false）不置终结态：否则轮次在恢复
    // 进行到一半就变成 failed，而队列尚未清空，watchdog 读到"终结 + 队列非空"会再次
    // 触发新一轮重启，级联爆发（2026-12-26 反复重启实测复现）。仅恢复耗尽等终局才置 failed。
    if (options.terminal !== false) round.status = 'failed';
    await this.writeState(state);
    return { ok: true, round };
  }

  /** 通知完成去重（DESIGN §9）：置 notifyDone，幂等。 */
  async markNotifyDone() {
    const state = await this.readState();
    if (state.corrupt) return { ok: false, corrupt: true, message: state.message };
    const round = state.currentRound;
    if (!round) return { ok: false, reason: 'no-round' };
    if (!round.notifyDone) {
      round.notifyDone = true;
      await this.writeState(state);
    }
    return { ok: true, notifyDone: round.notifyDone };
  }

  /** 记录本轮某个会话的通知已送达（按 sessionId 去重，重试时跳过）。 */
  async markSessionNotified(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return { ok: false, reason: 'bad-session' };
    const state = await this.readState();
    if (state.corrupt) return { ok: false, corrupt: true, message: state.message };
    const round = state.currentRound;
    if (!round) return { ok: false, reason: 'no-round' };
    if (!Array.isArray(round.notifiedSessions)) round.notifiedSessions = [];
    if (!round.notifiedSessions.includes(sessionId)) {
      round.notifiedSessions.push(sessionId);
      await this.writeState(state);
    }
    return { ok: true, notified: round.notifiedSessions };
  }

  /** 轮次是否已成功（供 M7 兜底补发判定） */
  async isRoundSucceeded() {
    const state = await this.readState();
    if (state.corrupt) return false;
    return !!state.currentRound && state.currentRound.status === 'succeeded';
  }

  /** 是否需要兜底补发：succeeded 且 notifyDone=false（DESIGN §9 兜底通道条件） */
  async needsNotify() {
    const state = await this.readState();
    if (state.corrupt) return false;
    const round = state.currentRound;
    return !!round && round.status === 'succeeded' && round.notifyDone === false;
  }

  /** 删除损坏的状态文件（人工确认现场已留档后重建起点；测试用） */
  async clearCorrupt() {
    try {
      await rm(this._filePath, { force: true });
      return { ok: true };
    } catch (err) {
      return { ok: false, message: err.message };
    }
  }

  /** 测试用：删除状态文件，回到首次运行状态 */
  async resetForTests() {
    return this.clearCorrupt();
  }
}
