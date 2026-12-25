/**
 * scripts/fault-injection-test.mjs —— 备份/回滚能力故障注入测试（用户 2026-12-17 追加计划第 1 项）
 *
 * 在隔离临时目录构造完整备份链，人为制造坏配置/坏快照，验证：
 *   1) createSnapshot 建两份时间链快照（v1 好配置 → v2）与健康基线；
 *   2) 故障注入：把 profile 的 trio 改成坏内容（模拟 BOM 坏 YAML/坏 JSON）；
 *   3) chooseRecoverySequence 按时间倒序输出候选 + baseline 兜底；
 *   4) restoreSnapshot 把最新快照恢复回去 → 内容/sha256 匹配 manifest；
 *   5) 覆盖前现场备份 tmp-restore-<ts> 存在（半状态可再恢复）；
 *   6) 链用尽后 restoreBaseline 兜底成功；
 *   7) 损坏快照（无 manifest）被 listSnapshots 跳过、不进回溯链；
 *   8) maxAttempts<=0 返回空序列；diffSnapshot 识别变化文件。
 *
 * 全程不接触真实 profile（路径由本脚本传入的临时目录决定），零第三方依赖。
 * 用法：node scripts/fault-injection-test.mjs；退出码 0 = 全通过，1 = 有 FAIL。
 */
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  chooseRecoverySequence, createSnapshot, diffSnapshot, listSnapshots,
  restoreBaseline, restoreSnapshot, updateHealthyBaseline,
} from '../lib/backup.js';

let pass = 0;
let fail = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`PASS ${name}`); }
  else { fail++; console.log(`FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}
const sha = (s) => createHash('sha256').update(s).digest('hex');

const TRIO = ['cordis.yml', 'cordis.patch.yml', 'package.json'];
const GOOD_V1 = {
  'cordis.yml': 'name: desktop\nversion: 1\n',
  'cordis.patch.yml': '- id: auto-restart-guard\n  name: "@local/auto-restart-guard"\n',
  'package.json': '{"name":"test-profile","version":"1.0.0"}\n',
};
const GOOD_V2 = {
  ...GOOD_V1,
  'cordis.yml': 'name: desktop\nversion: 2\n',
};
// 坏配置：cordis.yml 带 UTF-8 BOM + 坏 YAML 缩进；package.json 非法 JSON
const BROKEN = {
  'cordis.yml': '\uFEFFname: desktop\n  bad-indent: [\n',
  'cordis.patch.yml': GOOD_V1['cordis.patch.yml'],
  'package.json': '{ this is not json }',
};

async function writeTrio(dir, vals) {
  for (const name of TRIO) await writeFile(join(dir, name), vals[name], 'utf8');
}
async function readTrio(dir) {
  const out = {};
  for (const name of TRIO) out[name] = await readFile(join(dir, name), 'utf8');
  return out;
}

const root = await mkdtemp(join(tmpdir(), 'backup-fault-'));
const profile = join(root, 'profile');
const backups = join(root, 'backups');
const baseline = join(root, 'baseline');
try {
  await mkdir(profile, { recursive: true });

  // ---- 1) 建时间链快照 + 健康基线 ----
  await writeTrio(profile, GOOD_V1);
  const snap1 = await createSnapshot(profile, backups);
  await writeTrio(profile, GOOD_V2);
  const snap2 = await createSnapshot(profile, backups);
  const base = await updateHealthyBaseline(profile, baseline);
  check('建两份快照 + 基线', !!snap1.path && !!snap2.path && !!base.path);
  const basePath = base.path;

  // 快照 manifest 的 sha256 与内容一致
  const snap2Pkg = await readFile(join(snap2.path, 'package.json'), 'utf8');
  const snap2PkgHash = snap2.manifest.files.find((f) => f.name === 'package.json').sha256;
  check('快照 manifest sha256 正确', sha(snap2Pkg) === snap2PkgHash);

  // ---- 2) 故障注入：坏配置覆盖 profile ----
  await writeTrio(profile, BROKEN);
  const afterFault = await readTrio(profile);
  check('故障注入生效（坏 YAML/坏 JSON 已落盘）', afterFault['package.json'] === BROKEN['package.json']);

  // ---- 3) 回溯序列：时间倒序 + baseline 兜底 ----
  const seq = await chooseRecoverySequence(backups, baseline, { maxAttempts: 3 });
  check('回溯序列候选数=3', seq.length === 3, JSON.stringify(seq.map((s) => s.kind)));
  check('序列首项为最新快照 snap2', seq[0].path === snap2.path);
  check('序列末项为 baseline 兜底', seq[2]?.kind === 'baseline' && seq[2]?.path === basePath,
    `seq=${JSON.stringify(seq.map((s) => s.kind))} base=${basePath}`);
  check('maxAttempts<=0 返回空序列', (await chooseRecoverySequence(backups, baseline, { maxAttempts: 0 })).length === 0);

  // ---- 4) 恢复最新快照 → 内容/sha256 匹配 ----
  const rec = await restoreSnapshot(snap2.path, profile, { backupDir: backups });
  check('restoreSnapshot 成功', rec.ok === true, JSON.stringify(rec.errors));
  check('恢复文件数=3', rec.restoredFiles.length === 3);
  const restoredV2 = await readTrio(profile);
  check('恢复内容为 v2 好配置', restoredV2['cordis.yml'] === GOOD_V2['cordis.yml'] && restoredV2['package.json'] === GOOD_V1['package.json']);
  check('恢复后坏配置已消失', restoredV2['package.json'] !== BROKEN['package.json']);

  // ---- 5) 覆盖前现场备份 tmp-restore-<ts> 存在 ----
  const tmpDirs = (await readdir(backups, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && e.name.startsWith('tmp-restore-'));
  check('覆盖前现场备份存在', tmpDirs.length >= 1, `tmp dirs=${tmpDirs.length}`);
  if (tmpDirs.length >= 1) {
    const saved = await readFile(join(backups, tmpDirs[0].name, 'package.json'), 'utf8');
    check('现场备份保存了坏配置现场', saved === BROKEN['package.json']);
  }

  // ---- 6) 链用尽后基线兜底 ----
  await writeTrio(profile, BROKEN);
  const recBase = await restoreBaseline(baseline, profile, { backupDir: backups });
  check('restoreBaseline 兜底成功', recBase.ok === true, JSON.stringify(recBase.errors));
  const afterBase = await readTrio(profile);
  check('基线内容为 v2 好配置', afterBase['cordis.yml'] === GOOD_V2['cordis.yml']);

  // ---- 7) 损坏快照跳过、不进回溯链 ----
  await mkdir(join(backups, 'snapshot-broken-no-manifest'));
  await writeFile(join(backups, 'snapshot-broken-no-manifest', 'cordis.yml'), 'GARBAGE', 'utf8');
  const snaps = await listSnapshots(backups);
  check('损坏快照被 listSnapshots 跳过', snaps.every((s) => !s.path.includes('snapshot-broken')));
  const seq2 = await chooseRecoverySequence(backups, baseline, {});
  check('损坏快照不进回溯序列', seq2.every((s) => !s.path.includes('snapshot-broken')));

  // ---- 8) diffSnapshot 识别变化文件 ----
  const diff = await diffSnapshot(snap1.path, snap2.path);
  check('diffSnapshot 识别 cordis.yml 变化', diff.changed.includes('cordis.yml'), JSON.stringify(diff.changed));
  check('diffSnapshot 未误报未变文件', !diff.changed.includes('package.json'));

  console.log(`\n故障注入测试汇总：${pass}/${pass + fail} 通过`);
} finally {
  await rm(root, { recursive: true, force: true });
}
process.exitCode = fail === 0 ? 0 : 1;
