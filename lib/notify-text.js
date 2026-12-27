/**
 * lib/notify-text.js —— 重启成功通知的文本生成（纯函数，便于单测）。
 *
 * 输入是状态文件里的 currentRound；输出发送给原会话的文本。
 * detail: 'minimal'（仅「已重启」）| 'brief'（状态/耗时/回退版本）| 'full'（含轮次、快照、恢复记录、日志路径）。
 * 旧状态缺 recoveredFrom / completedAt 时自动省略或标注，不抛错。
 */
import { basename, dirname, join } from 'node:path';

/** 最小通知文本，保持历史行为。 */
export const NOTICE_TEXT = '已重启';

/** 通知详细度取值。 */
export const NOTICE_DETAILS = ['minimal', 'brief', 'full'];

/** full 模式下最多列出的恢复记录条数（其余指向日志）。 */
const MAX_FAILURE_LINES = 10;

/** 毫秒时长 → 中文可读文本。 */
function formatDuration(ms) {
  const seconds = ms / 1000;
  if (seconds < 60) return `${(Math.round(seconds * 10) / 10).toFixed(1)} 秒`;
  const total = Math.round(seconds);
  const minutes = Math.floor(total / 60);
  const secs = total % 60;
  if (minutes < 60) return `${minutes} 分 ${secs} 秒`;
  return `${Math.floor(minutes / 60)} 小时 ${minutes % 60} 分`;
}

/** 从路径取快照目录名（取不到返回 null）。 */
function snapshotName(p) {
  if (typeof p !== 'string' || p === '') return null;
  const name = basename(p);
  return name === '' ? null : name;
}

/** 回退版本的人读名称。 */
function fallbackLabel(recoveredFrom) {
  if (!recoveredFrom || typeof recoveredFrom !== 'object') return null;
  if (recoveredFrom.kind === 'baseline') {
    return `健康基线（${recoveredFrom.label || 'baseline-healthy'}）`;
  }
  if (recoveredFrom.kind === 'snapshot') {
    return recoveredFrom.label || snapshotName(recoveredFrom.path) || null;
  }
  return null;
}

/**
 * 生成重启成功通知文本。
 * @param {object} round 状态文件 currentRound
 * @param {{detail?: string, stateFilePath?: string}} [options]
 * @returns {string}
 */
export function buildNotice(round, options = {}) {
  const detail = NOTICE_DETAILS.includes(options.detail) ? options.detail : 'full';
  if (detail === 'minimal' || !round || typeof round !== 'object') return NOTICE_TEXT;

  const result = round.result && typeof round.result === 'object' ? round.result : {};
  const recovered = result.recovered === true;
  const attempts = Number.isFinite(result.attempts)
    ? result.attempts
    : (Number.isFinite(round.attempts) ? round.attempts : null);
  const status = recovered
    ? `成功（经 ${attempts ?? '?'} 次恢复尝试，已回退）`
    : '成功（首次尝试，未回退）';

  const lines = [NOTICE_TEXT, `状态：${status}`];
  if (detail === 'full') lines.push(`轮次：${round.id ?? '未知'}`);

  if (typeof round.startedAt === 'string' && typeof round.completedAt === 'string') {
    const durationMs = Date.parse(round.completedAt) - Date.parse(round.startedAt);
    if (Number.isFinite(durationMs) && durationMs >= 0) lines.push(`耗时：${formatDuration(durationMs)}`);
  }

  if (detail === 'full') {
    const backup = snapshotName(result.backup) ?? snapshotName(round.backupPath) ?? '未知';
    lines.push(`重启前快照：${backup}`);
  }

  const fallback = recovered ? (fallbackLabel(result.recoveredFrom) ?? '未知（旧记录）') : '无';
  lines.push(`回退版本：${fallback}`);

  if (detail === 'full') {
    const failures = Array.isArray(round.failures) ? round.failures : [];
    if (failures.length === 0 && !recovered) {
      lines.push('恢复记录：无');
    } else {
      lines.push('恢复记录：');
      for (const f of failures.slice(0, MAX_FAILURE_LINES)) {
        const attempt = Number.isFinite(f?.attempt) ? f.attempt : '?';
        const reason = typeof f?.reason === 'string' && f.reason !== '' ? f.reason : '未知原因';
        if (attempt === 0) {
          lines.push(`- 触发：${reason.replace(/^进入恢复：/, '')}`);
        } else {
          const tried = snapshotName(f?.snapshotTried) ?? '（无）';
          const changed = Array.isArray(f?.diffFiles) && f.diffFiles.length > 0
            ? `；差异文件：${f.diffFiles.join(', ')}`
            : '';
          lines.push(`- #${attempt} ${tried} → ${reason}${changed}`);
        }
      }
      if (failures.length > MAX_FAILURE_LINES) {
        lines.push(`- …其余 ${failures.length - MAX_FAILURE_LINES} 条见日志`);
      }
      if (recovered) lines.push(`- #${attempts ?? '?'} ${fallback} → 成功`);
    }

    if (typeof options.stateFilePath === 'string' && options.stateFilePath !== '') {
      const guardDir = dirname(options.stateFilePath);
      lines.push(`日志：${join(guardDir, 'logs', `supervise-${round.id ?? 'unknown'}.log`)}`);
      lines.push(`备份目录：${join(guardDir, 'backups')}`);
    }
    if (typeof result.url === 'string' && result.url !== '') lines.push(`新地址：${result.url}`);
  }

  return lines.join('\n');
}
