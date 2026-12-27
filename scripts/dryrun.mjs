/**
 * scripts/dryrun.mjs —— M8 干跑集成验证（DESIGN §6 时序串联 + §14 干跑验收）。
 *
 * 用 mock 全程跑通一条"重启守护"业务链路，验证 M2/M3/M5/M6/M7 模块协作：
 *   入队 → beginRound → 安全检查 → 快照 → 监督进程（杀/拉/健康轮询）→ 恢复后通知 → 去重
 *   附加用例：恢复序列含 baseline 兜底；M6 已知边界（命令级错误循环重拉无效）如实记录。
 *
 * 约束：零第三方依赖、纯 ESM、UTF-8 无 BOM、中文注释；
 *       不碰真实宿主进程、不改真实 profile、不安装任何包。
 * 夹具：系统 Temp 下 mkdtemp，跑完递归删除；清理失败打 warn 并报告残留路径。
 *
 * 退出码：0=全部步骤通过；1=任一步骤失败或清理残留。
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateStore, emptyState } from '../lib/state.js';
import { runChecks } from '../lib/checks.js';
import { createSnapshot, chooseRecoverySequence } from '../lib/backup.js';
import { runSupervision, createMockProcDriver } from '../bin/supervise.js';
import { sendOnce, NOTICE_TEXT } from '../lib/notify.js';

/** 干跑专用 mock 宿主 pid / 启动命令（绝不对应真实进程）。 */
const HOST_PID = 4242;
const LAUNCH = ['mock-host.exe', '--profile', 'mock-profile-dir'];
/** 模拟"新宿主内插件写 healthy 标记"时写入的 URL。 */
const NEW_HOST_URL = 'http://127.0.0.1:9999/dryrun';

/** 步骤结果收集与输出。 */
const results = [];
function step(name, ok, detail) {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${name}${detail ? ` | ${detail}` : ''}`);
}

/**
 * 建临时夹具：profile 三件套（合法无 BOM）+ 健康基线 + state 目录 + 预置快照。
 * @returns {Promise<{ baseDir, profileDir, backupsDir, baselineDir, stateFilePath, store, snapshotPath }>}
 */
async function buildFixtures() {
  const baseDir = mkdtempSync(join(tmpdir(), 'dryrun-m8-'));
  const profileDir = join(baseDir, 'profile');
  const backupsDir = join(baseDir, 'backups');
  const baselineDir = join(backupsDir, 'baseline-healthy');
  const guardDir = join(baseDir, 'guard');
  const stateFilePath = join(guardDir, 'state.json');

  mkdirSync(profileDir, { recursive: true });
  mkdirSync(baselineDir, { recursive: true });
  // 三份受检文本：YAML 用注释行（合法空文档），package.json 必须合法 JSON；全部 UTF-8 无 BOM。
  writeFileSync(join(profileDir, 'cordis.yml'), '# cordis.yml（干跑夹具）\n', 'utf8');
  writeFileSync(join(profileDir, 'cordis.patch.yml'), '# cordis.patch.yml（干跑夹具）\n', 'utf8');
  writeFileSync(join(profileDir, 'package.json'), '{}\n', 'utf8');
  // 健康基线：trio + manifest（listSnapshots/chooseRecoverySequence 可读）。
  for (const name of ['cordis.yml', 'cordis.patch.yml', 'package.json']) {
    writeFileSync(join(baselineDir, name), `# baseline ${name}\n`, 'utf8');
  }
  writeFileSync(join(baselineDir, 'manifest.json'),
    JSON.stringify({ createdAt: new Date().toISOString(), files: ['cordis.yml', 'cordis.patch.yml', 'package.json'] }),
    'utf8');

  // state 目录由 StateStore 首次写入时创建（初始化空状态，确立 state.json 起点）。
  const store = new StateStore({ baseDir: guardDir });
  await store.writeState(emptyState());

  // 预置一份快照（DESIGN §6.3：重启前必拍；后续恢复序列与 checks 的快照项都依赖它）。
  const snapshot = await createSnapshot(profileDir, backupsDir);

  return { baseDir, profileDir, backupsDir, baselineDir, stateFilePath, store, snapshotPath: snapshot.path };
}

/** 清理临时夹具；失败打 warn 并报告残留路径。 */
function cleanup(baseDir) {
  try {
    rmSync(baseDir, { recursive: true, force: true });
  } catch (err) {
    console.warn(`[dryrun] WARN 夹具清理失败：${String(err?.message ?? err)}；残留路径：${baseDir}`);
    return false;
  }
  if (existsSync(baseDir)) {
    console.warn(`[dryrun] WARN 夹具清理后仍存在残留目录：${baseDir}`);
    return false;
  }
  return true;
}

async function main() {
  const fx = await buildFixtures();
  const { baseDir, profileDir, backupsDir, baselineDir, stateFilePath, store } = fx;

  // ---- 步骤 1：夹具就绪（profile 三件套 + 基线 + state 目录 + 预置快照）----
  step('1) 夹具就绪：profile 三件套/健康基线/state 目录/预置快照',
    existsSync(join(profileDir, 'cordis.yml'))
      && existsSync(join(profileDir, 'cordis.patch.yml'))
      && existsSync(join(profileDir, 'package.json'))
      && existsSync(join(baselineDir, 'manifest.json'))
      && existsSync(store.filePath)
      && /snapshot-/.test(fx.snapshotPath),
    `profile=${profileDir}, baseline=${baselineDir}, state=${store.filePath}, snapshot=${fx.snapshotPath}`);

  // ---- 步骤 2：会话请求入队（1–2 条，去重幂等）----
  const enq1 = await store.enqueue('session-dryrun-1', 'dryrun');
  const enq2 = await store.enqueue('session-dryrun-2', 'dryrun');
  const enqDup = await store.enqueue('session-dryrun-1', '重复原因应被忽略');
  step('2) 会话请求入队（2 条，重复入队去重）',
    enq1.ok && enq1.added === true && enq2.ok && enq2.added === true
      && enqDup.ok && enqDup.deduped === true,
    `added=[${enq1.request.sessionId}, ${enq2.request.sessionId}], 重复入队 deduped=${enqDup.deduped}`);

  // ---- 步骤 3：watchdog 触发 → beginRound ----
  const began = await store.beginRound({ id: 'round-dryrun-1' });
  step('3) watchdog 触发：beginRound 开新轮',
    began.ok === true && began.round?.status === 'pending',
    `round=${began.round?.id}, status=${began.round?.status}`);

  // ---- 步骤 4：重启前安全检查（注入可用 YAML 解析器；快照/基线目录就位）----
  // checks.js 探测逻辑：resolveYamlParser 注入优先于 DSH_INSTALL_DIR 探测。
  // 这里注入一个最小可用解析器（夹具 YAML 仅注释行，load 返回对象即视为可解析）。
  const checks = await runChecks(profileDir, {
    snapshotDir: fx.snapshotPath,
    baselineDir,
    resolveYamlParser: () => ({ load: () => ({ ok: true }) }),
  });
  step('4) 安全检查 runChecks：ok=true（无硬失败）',
    checks.ok === true,
    `passed=${checks.passed.length} 项, failures=${checks.failures.length} 项; 通过项：${checks.passed.join('；')}`);

  // ---- 步骤 5：监督进程执行（mock 驱动器；isHealthy 模拟新宿主插件写 healthy 标记）----
  const mock = createMockProcDriver();
  mock.registerHost(HOST_PID, LAUNCH.join(' '), LAUNCH[0]);
  let markerKicked = false;
  const isHealthy = (st, r) => {
    if (!markerKicked && mock.launched.length >= 1) {
      markerKicked = true;
      // 模拟"新宿主内插件写 healthy 标记"：completeRound({ url }) 异步落盘，
      // 下一轮询即可从状态文件读到 succeeded + result.url（DESIGN §6.7(b)）。
      store.completeRound({ url: NEW_HOST_URL, healthy: true }).catch(() => {});
      return false; // 本次轮询先不判成功，等标记落盘
    }
    return true;
  };
  // finishSuccess 会重建 result，用 urlOf 从状态文件回填 url，保证标记不丢。
  const urlOf = (st) => st?.currentRound?.result?.url ?? null;

  const sup = await runSupervision({
    stateFilePath,
    profileDir,
    backupsDir,
    baselineDir,
    hostPid: HOST_PID,
    hostLaunchCommand: LAUNCH,
    killWaitSeconds: 0, // 干跑提速：不等真实 20s
    healthPollMs: 50,
    healthTimeoutSeconds: 3,
    maxAttempts: 2,
    proc: mock,
    isHealthy,
    urlOf,
    writeLogFile: false,
  });
  const afterSup = await store.readState();
  step('5) 监督进程：杀→等→拉起→健康轮询→succeeded',
    sup.exitCode === 0 && sup.outcome === 'succeeded'
      && afterSup.currentRound?.status === 'succeeded'
      && afterSup.currentRound?.result?.url === NEW_HOST_URL
      && mock.kills.length === 1 && mock.launched.length >= 1,
    `exitCode=${sup.exitCode}, outcome=${sup.outcome}, status=${afterSup.currentRound?.status}, `
    + `result=${JSON.stringify(afterSup.currentRound?.result)}, kills=${mock.kills.length}, launches=${mock.launched.length}`);

  // ---- 步骤 6：恢复后通知（soft 探测缺失 → 兜底 schedule 通道；notifyDone 去重）----
  const queueSnapshot = afterSup.requests;
  const delivered = []; // { sessionId, text }
  const ctxMock = {
    sessions: {
      get: (id) => ({ append: (tuples) => delivered.push({ sessionId: id, tuples }) }),
      flush: async () => {},
    },
    get: () => undefined, // sessionAutoResume 缺失 → 回退兜底通道（软集成铁律）
  };
  const notify1 = await sendOnce(ctxMock, store, queueSnapshot, { preferSoft: true });
  const notifiedTexts = delivered.map((d) => d.tuples?.[0]?.[1]?.content?.[0]?.text);
  const afterNotify = await store.readState();
  const notifiedAll = queueSnapshot.length > 0
    && notify1.notified.length === queueSnapshot.length
    && notify1.notified.every((id) => queueSnapshot.some((r) => r.sessionId === id))
    && delivered.length === queueSnapshot.length
    && notifiedTexts.every((t) => typeof t === 'string' && t.startsWith(`${NOTICE_TEXT}\n状态：成功（首次尝试，未回退）`));
  step('6) 恢复后通知：method=schedule，覆盖全部排队会话，full 文本含状态/日志',
    notify1.method === 'schedule' && notifiedAll,
    `method=${notify1.method}, notified=[${notify1.notified.join(', ')}], `
    + `首条文本=${JSON.stringify(notifiedTexts[0]?.split('\n').slice(0, 6))}, notifyDone=${afterNotify.currentRound?.notifyDone}`);

  const minimalDelivered = [];
  const minimalStore = new StateStore({ baseDir: join(baseDir, 'minimal') });
  await minimalStore.writeState(emptyState());
  await minimalStore.beginRound({ id: 'round-minimal' });
  await minimalStore.completeRound({ healthy: true, recovered: false, attempts: 0 });
  await minimalStore.enqueue('session-minimal', 'dryrun');
  const minimalSnap = await minimalStore.readState();
  const minimalCtx = {
    sessions: { get: (id) => ({ append: (tuples) => minimalDelivered.push({ sessionId: id, tuples }) }), flush: async () => {} },
    get: () => undefined,
  };
  const minimalNotify = await sendOnce(minimalCtx, minimalStore, minimalSnap.requests, { preferSoft: false, detail: 'minimal' });
  const minimalTexts = minimalDelivered.map((d) => d.tuples?.[0]?.[1]?.content?.[0]?.text);
  step('6c) notifyDetail=minimal：文本仍严格等于「已重启」',
    minimalNotify.method === 'schedule' && minimalTexts.length === 1 && minimalTexts[0] === NOTICE_TEXT,
    `文本=${JSON.stringify(minimalTexts)}`);

  const notify2 = await sendOnce(ctxMock, store, queueSnapshot, { preferSoft: true });
  step('6b) 通知去重：再次 sendOnce 返回 none',
    notify2.method === 'none' && notify2.notified.length === 0,
    `method=${notify2.method}, notified=[${notify2.notified.join(', ')}]`);

  // ---- 步骤 7（附加）：恢复序列可被消费，含 baseline 兜底项 ----
  const sequence = await chooseRecoverySequence(backupsDir, baselineDir);
  const hasBaseline = sequence.some((c) => c.kind === 'baseline');
  step('7) 恢复序列 chooseRecoverySequence：含 baseline 兜底项',
    hasBaseline,
    `候选=${sequence.map((c) => c.kind).join(' → ')}`);

  // ---- 步骤 7b：恢复路径的数据留痕（新宿主 armed 分支先于 finishSuccess 写 healthy 时也不丢）----
  await store.enqueue('session-dryrun-3', 'recovery-notice-test');
  const mockRec = createMockProcDriver();
  mockRec.registerHost(HOST_PID, LAUNCH.join(' '), LAUNCH[0]);
  let recMarker = false;
  const recHealthy = (st) => {
    if (mockRec.launched.length >= 2 && !recMarker) {
      recMarker = true;
      // 模拟新宿主插件 armed 分支：只补 healthy，不覆盖监督进程拉起前写入的 recovered/attempts/recoveredFrom。
      store.completeRound({ healthy: true }).catch(() => {});
      return false;
    }
    return recMarker && st?.currentRound?.status === 'succeeded';
  };
  const began3 = await store.beginRound({ id: 'round-dryrun-3' });
  const supRec = await runSupervision({
    stateFilePath,
    profileDir,
    backupsDir,
    baselineDir,
    hostPid: HOST_PID,
    hostLaunchCommand: LAUNCH,
    killWaitSeconds: 0,
    healthPollMs: 50,
    healthTimeoutSeconds: 1,
    maxAttempts: 2,
    proc: mockRec,
    isHealthy: recHealthy,
    writeLogFile: false,
  });
  const afterRec = await store.readState();
  const recResult = afterRec.currentRound?.result ?? {};
  const recOk = began3.ok && supRec.exitCode === 0 && supRec.outcome === 'succeeded'
    && afterRec.currentRound?.status === 'succeeded'
    && recResult.recovered === true && recResult.attempts === 1
    && recResult.recoveredFrom?.kind === 'snapshot'
    && /^snapshot-/.test(recResult.recoveredFrom?.label ?? '')
    && Number.isFinite(Date.parse(afterRec.currentRound?.completedAt));
  step('7b) 恢复成功：recoveredFrom/attempts/completedAt 落盘且不被 armed 分支覆盖',
    recOk,
    `outcome=${supRec.outcome}, recovered=${recResult.recovered}, attempts=${recResult.attempts}, `
    + `recoveredFrom=${JSON.stringify(recResult.recoveredFrom)}, completedAt=${afterRec.currentRound?.completedAt}`);

  // ---- 步骤 9（M6 遗留边界验证）：同一 hostLaunchCommand 循环重拉对命令级错误无效 ----
  // DESIGN §10 已知边界（非本里程碑修复项）：恢复=回拷配置+重拉同一命令，
  // 命令级错误（如 exe 不存在）时每次重拉必然同样失败，maxAttempts 用尽后如实 failed。
  const mockFail = createMockProcDriver({ failLaunches: 99 }); // 全部拉起失败
  mockFail.registerHost(HOST_PID, LAUNCH.join(' '), LAUNCH[0]);
  const began2 = await store.beginRound({ id: 'round-dryrun-2' });
  const supFail = await runSupervision({
    stateFilePath,
    profileDir,
    backupsDir,
    baselineDir,
    hostPid: HOST_PID,
    hostLaunchCommand: LAUNCH,
    killWaitSeconds: 0,
    healthPollMs: 50,
    healthTimeoutSeconds: 2,
    maxAttempts: 2,
    proc: mockFail,
    isHealthy: () => false,
    writeLogFile: false,
  });
  const afterFail = await store.readState();
  const boundaryOk = supFail.exitCode !== 0
    && ['recovery-exhausted', 'recover-launch-failed'].includes(supFail.outcome)
    && afterFail.currentRound?.status === 'failed'
    && (afterFail.currentRound?.failures?.length ?? 0) >= 1;
  step('9) M6 已知边界：命令级错误下重拉无效 → 轮次 failed（如实记录，非修复项）',
    boundaryOk,
    `exitCode=${supFail.exitCode}, outcome=${supFail.outcome}, status=${afterFail.currentRound?.status}, `
    + `failures=${(afterFail.currentRound?.failures ?? []).length} 项；结论：同一 hostLaunchCommand 循环重拉对命令级错误无效（DESIGN §10 已知边界）`);

  // ---- 步骤 8：清理临时夹具（无残留）----
  // 终态摘要须在清理前读取（清理后 state.json 已随夹具删除）。
  const finalState = await store.readState().catch(() => null);
  const cleaned = cleanup(baseDir);
  step('8) 清理临时夹具：无残留', cleaned, `baseDir=${baseDir}${cleaned ? '（已删除）' : '（残留！）'}`);

  // ---- 汇总 ----
  const failed = results.filter((r) => !r.ok);
  console.log('----');
  console.log(`[dryrun] 汇总：${results.length - failed.length}/${results.length} 步骤通过`);
  if (finalState && !finalState.corrupt) {
    console.log(`[dryrun] 终态摘要：requests=${finalState.requests.length} 条，`
      + `currentRound.status=${finalState.currentRound?.status}，notifyDone=${finalState.currentRound?.notifyDone}`);
  }
  console.log('[dryrun] 未验证项：真实宿主杀/拉（Electron-as-node 形态）、真实 schedule 会话投递、'
    + 'sessionAutoResume watch 流真实行为——均不在干跑范围，留 M10 真实重启验证。');
  return failed.length === 0 ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(`[dryrun] 未捕获异常：${String(err?.stack ?? err)}`);
    process.exit(1);
  },
);
