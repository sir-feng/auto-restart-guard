/**
 * scripts/notify-text-test.mjs —— 通知文本与轮次完成字段的单元测试。
 *
 * 覆盖：minimal / brief / full 三种详细度；首次成功、回退快照、回退健康基线、
 * 旧状态缺字段；completeRound 合并 result、写 completedAt 且幂等。
 * 不触碰真实 profile / 宿主进程。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateStore, emptyState } from '../lib/state.js';
import { buildNotice, NOTICE_TEXT } from '../lib/notify-text.js';

const STATE_FILE = 'C:\\Users\\tester\\.dsh\\profiles\\desktop\\auto-restart-guard\\state.json';
const BASE = 'C:\\Users\\tester\\.dsh\\profiles\\desktop\\auto-restart-guard';
const LOG = `${BASE}\\logs\\supervise-round-1.log`;
const BACKUPS = `${BASE}\\backups`;

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`PASS | ${name}`);
  } catch (err) {
    results.push({ name, ok: false });
    console.log(`FAIL | ${name} | ${String(err?.message ?? err)}`);
  }
}

const normalRound = {
  id: 'round-1',
  status: 'succeeded',
  startedAt: '2026-12-27T05:29:18.000Z',
  completedAt: '2026-12-27T05:29:46.400Z',
  failures: [],
  result: {
    healthy: true,
    recovered: false,
    attempts: 0,
    backup: `${BACKUPS}\\snapshot-20261227052918`,
    url: 'http://127.0.0.1:9999',
  },
};

test('minimal：只输出「已重启」', () => {
  assert.equal(buildNotice(normalRound, { detail: 'minimal', stateFilePath: STATE_FILE }), NOTICE_TEXT);
});

test('full 首次成功：状态/轮次/耗时/快照/回退/日志/地址', () => {
  const text = buildNotice(normalRound, { detail: 'full', stateFilePath: STATE_FILE });
  assert.match(text, /^已重启\n/);
  assert.match(text, /状态：成功（首次尝试，未回退）/);
  assert.match(text, /轮次：round-1/);
  assert.match(text, /耗时：28\.4 秒/);
  assert.match(text, /重启前快照：snapshot-20261227052918/);
  assert.match(text, /回退版本：无/);
  assert.match(text, /恢复记录：无/);
  assert.ok(text.includes(`日志：${LOG}`));
  assert.ok(text.includes(`备份目录：${BACKUPS}`));
  assert.match(text, /新地址：http:\/\/127\.0\.0\.1:9999/);
});

test('full 回退快照：列出触发、失败尝试（含差异文件）与成功尝试', () => {
  const round = {
    id: 'round-2',
    status: 'succeeded',
    startedAt: '2026-12-27T05:00:00.000Z',
    completedAt: '2026-12-27T05:03:12.000Z',
    failures: [
      { attempt: 0, snapshotTried: `${BACKUPS}\\snapshot-20261227052918`, reason: '进入恢复：健康轮询超时（healthTimeoutSeconds=60）', diffFiles: [] },
      { attempt: 1, snapshotTried: `${BACKUPS}\\snapshot-20261226183532`, reason: '恢复后健康轮询仍失败（healthTimeoutSeconds=60）', diffFiles: ['cordis.yml'] },
    ],
    result: {
      healthy: true,
      recovered: true,
      attempts: 2,
      recoveredFrom: { kind: 'snapshot', label: 'snapshot-20261226183456', path: `${BACKUPS}\\snapshot-20261226183456` },
      backup: `${BACKUPS}\\snapshot-20261227052918`,
    },
  };
  const text = buildNotice(round, { detail: 'full', stateFilePath: STATE_FILE });
  assert.match(text, /状态：成功（经 2 次恢复尝试，已回退）/);
  assert.match(text, /耗时：3 分 12 秒/);
  assert.match(text, /回退版本：snapshot-20261226183456/);
  assert.match(text, /- 触发：健康轮询超时（healthTimeoutSeconds=60）/);
  assert.match(text, /- #1 snapshot-20261226183532 → 恢复后健康轮询仍失败（healthTimeoutSeconds=60）；差异文件：cordis\.yml/);
  assert.match(text, /- #2 snapshot-20261226183456 → 成功/);
});

test('full 回退健康基线', () => {
  const round = {
    ...normalRound,
    id: 'round-3',
    result: { ...normalRound.result, recovered: true, attempts: 3, recoveredFrom: { kind: 'baseline', label: 'baseline-healthy' } },
  };
  const text = buildNotice(round, { detail: 'full', stateFilePath: STATE_FILE });
  assert.match(text, /回退版本：健康基线（baseline-healthy）/);
  assert.match(text, /- #3 健康基线（baseline-healthy） → 成功/);
});

test('旧状态缺 recoveredFrom/completedAt：不报错、省略耗时、标注旧记录', () => {
  const round = {
    id: 'round-old',
    status: 'succeeded',
    startedAt: '2026-12-26T00:00:00.000Z',
    failures: [],
    result: { healthy: true, recovered: true, attempts: 1 },
  };
  const text = buildNotice(round, { detail: 'full', stateFilePath: STATE_FILE });
  assert.ok(!text.includes('耗时：'));
  assert.match(text, /回退版本：未知（旧记录）/);
  assert.match(text, /重启前快照：未知/);
});

test('brief：只有状态/耗时/回退版本，不含路径与恢复记录', () => {
  const text = buildNotice(normalRound, { detail: 'brief', stateFilePath: STATE_FILE });
  assert.match(text, /^已重启\n状态：成功（首次尝试，未回退）\n耗时：28\.4 秒\n回退版本：无$/);
  assert.ok(!text.includes('日志：'));
});

test('未知 detail 回退为 full', () => {
  const text = buildNotice(normalRound, { detail: 'nope', stateFilePath: STATE_FILE });
  assert.match(text, /日志：/);
});

async function stateTests() {
  const dir = mkdtempSync(join(tmpdir(), 'notify-state-'));
  try {
    const store = new StateStore({ filePath: join(dir, 'state.json') });
    await store.writeState(emptyState());
    await store.beginRound({ id: 'round-state' });
    const first = await store.completeRound({ url: 'http://first', healthy: true });
    const round1 = first.round;
    test('completeRound：置 succeeded 并写 completedAt', () => {
      assert.equal(round1.status, 'succeeded');
      assert.ok(Number.isFinite(Date.parse(round1.completedAt)));
    });
    const second = await store.completeRound({ recovered: true, attempts: 2, recoveredFrom: { kind: 'snapshot', label: 'snapshot-x' } });
    test('completeRound 已成功时合并 result（保留 url）', () => {
      assert.equal(second.already, true);
      assert.equal(second.round.result.url, 'http://first');
      assert.equal(second.round.result.recovered, true);
      assert.equal(second.round.result.attempts, 2);
      assert.equal(second.round.result.recoveredFrom.label, 'snapshot-x');
      assert.equal(second.round.completedAt, round1.completedAt);
    });
    const st = await store.readState();
    test('completeRound 合并结果已落盘', () => {
      assert.equal(st.currentRound.result.recoveredFrom.label, 'snapshot-x');
      assert.equal(st.currentRound.result.url, 'http://first');
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

await stateTests();
const failed = results.filter((r) => !r.ok);
console.log('----');
console.log(`[notify-text-test] 汇总：${results.length - failed.length}/${results.length} 通过`);
process.exit(failed.length === 0 ? 0 : 1);
