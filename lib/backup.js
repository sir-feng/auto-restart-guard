/**
 * lib/backup.js —— 时间链快照备份 + 健康基线 + 回溯恢复算法（M5，DESIGN §5.1 / §7 / IMPLEMENTATION §3.3）。
 *
 * 能力清单：
 *   a) createSnapshot(profileDir, backupDir, { trioName? })：时间链快照——拷贝 trio 到
 *      backups/snapshot-<UTC-ts>/ 并写 manifest.json（逐文件 sha256 指纹 + 来源时间）；
 *      profileDir 中 trio 缺失时抛明确错误，绝不静默备份残缺现场。
 *   b) updateHealthyBaseline(profileDir, baselineDir)：把当前 trio 拷到 baseline-healthy/
 *      （永久保留、不参与滚动清理）并同步写基线 manifest。
 *   c) listSnapshots(backupDir)：按时间倒序（最新在前）列出快照；无 manifest 或损坏的
 *      目录跳过并记 warn，不中断整体列举。
 *   d) restoreSnapshot(snapshotPath, profileDir)：把快照 trio 拷回 profileDir（覆盖）；
 *      覆盖前先把被覆盖物备份到 tmp-restore-<ts>，防恢复中断留下半状态。
 *   e) restoreBaseline(baselineDir, profileDir)：与 restoreSnapshot 同语义（基线兜底）。
 *   f) chooseRecoverySequence(backupDir, baselineDir, { maxAttempts })：时间链回溯算法——
 *      快照按时间倒序为候选，链用尽后追加 baseline 一次兜底（不无限重试）；
 *      maxAttempts ≤ 0 → 空序列。只输出"按什么顺序试"，恢复+拉起+轮询属 M6。
 *   g) diffSnapshot(prevSnapshot, nextSnapshot)：相邻两快照 manifest 同名文件 sha256 对比，
 *      列出变化文件，供 M6 在恢复失败时记录"该份相对上一份改了哪些"。
 *
 * 约束：纯 ESM、零第三方依赖（仅 node:fs / node:path / node:crypto）；
 *       不接触真实 profile（路径全部由调用方传入），UTF-8 无 BOM。
 */

import { createHash } from 'node:crypto';
import { access, copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/** 默认 trio（DESIGN §3 备份范围；凭据类文件不备份）。 */
const DEFAULT_TRIO = ['cordis.yml', 'cordis.patch.yml', 'package.json'];

/** 快照目录前缀（DESIGN §5.1：snapshot-<UTC-ts>）。 */
const SNAPSHOT_PREFIX = 'snapshot-';

/** UTC 时间戳 → yyyyMMddHHmmss（目录名用；ISO 含冒号，Windows 文件名非法，故目录名取此形态）。 */
function utcStamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}` +
    `${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}`
  );
}

/** 计算文件 sha256 指纹。 */
async function sha256OfFile(filePath) {
  const buf = await readFile(filePath);
  return createHash('sha256').update(buf).digest('hex');
}

/** 解析 trio 名单：支持 string[] 或单个文件名；缺省用默认 trio。 */
function resolveTrio(trioName) {
  if (trioName == null) return DEFAULT_TRIO.slice();
  if (typeof trioName === 'string') return [trioName];
  if (Array.isArray(trioName)) return trioName.map((n) => String(n));
  throw new TypeError('trioName 须为文件名数组或单个文件名');
}

/**
 * 校验 trio 在 profileDir 中齐全；缺失时抛明确错误（不静默备份残缺现场）。
 * DESIGN §8 安全检查的镜像约束：备份前 trio 必须完整。
 */
async function assertTrioPresent(profileDir, trio) {
  const missing = [];
  for (const name of trio) {
    try {
      await access(join(profileDir, name));
    } catch {
      missing.push(name);
    }
  }
  if (missing.length > 0) {
    throw new Error(`备份失败：profileDir 中 trio 文件缺失：${missing.join(', ')}（${profileDir}）`);
  }
}

/** 写 manifest.json（UTF-8 无 BOM，与团队"配置禁 BOM"规程一致）。 */
async function writeManifest(dir, manifest) {
  await writeFile(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
}

/** 读取并解析 manifest；缺失/损坏返回 null（调用方决定跳过还是报错）。 */
async function readManifest(dir) {
  try {
    const raw = await readFile(join(dir, 'manifest.json'), 'utf8');
    return JSON.parse(raw.replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

/**
 * 创建时间链快照（DESIGN §6.3 / §7 快照链）。
 * @param {string} profileDir 三份配置所在目录
 * @param {string} backupDir 快照根目录（backups/）
 * @param {{ trioName?: string[] | string }} [options] 文件名可注入，缺省 trio
 * @returns {Promise<{ path: string, manifest: object }>} 快照目录与 manifest
 */
export async function createSnapshot(profileDir, backupDir, options = {}) {
  const trio = resolveTrio(options.trioName);
  await assertTrioPresent(profileDir, trio);
  await mkdir(backupDir, { recursive: true });

  // 同秒碰撞（如监督进程连拍两份）时追加序号，保证两份快照互不覆盖。
  let dir = join(backupDir, `${SNAPSHOT_PREFIX}${utcStamp()}`);
  for (let n = 2; ; n++) {
    try {
      await access(dir);
      dir = join(backupDir, `${SNAPSHOT_PREFIX}${utcStamp()}-${n}`);
    } catch {
      break; // 目录不存在，可用
    }
  }
  await mkdir(dir, { recursive: true });

  const files = [];
  for (const name of trio) {
    await copyFile(join(profileDir, name), join(dir, name));
    files.push({ name, sha256: await sha256OfFile(join(dir, name)) });
  }
  const manifest = {
    createdAt: new Date().toISOString(),
    files,
    sourceDir: profileDir,
  };
  await writeManifest(dir, manifest);
  return { path: dir, manifest };
}

/**
 * 更新健康基线（DESIGN §7：宿主成功启动后调用；永久保留，不被滚动清理）。
 * @returns {Promise<{ path: string, manifest: object }>} 基线目录与 manifest
 */
export async function updateHealthyBaseline(profileDir, baselineDir, options = {}) {
  const trio = resolveTrio(options.trioName);
  await assertTrioPresent(profileDir, trio);
  await mkdir(baselineDir, { recursive: true });

  const files = [];
  for (const name of trio) {
    await copyFile(join(profileDir, name), join(baselineDir, name));
    files.push({ name, sha256: await sha256OfFile(join(baselineDir, name)) });
  }
  const manifest = {
    createdAt: new Date().toISOString(),
    files,
    sourceDir: profileDir,
  };
  await writeManifest(baselineDir, manifest);
  return { path: baselineDir, manifest };
}

/**
 * 列出时间链快照（DESIGN §7 恢复算法第 1 步：按时间倒序，最新在前）。
 * 无 manifest 或损坏的目录跳过并记 warn，不中断列举（损坏快照不该让整条链失明）。
 * @returns {Promise<Array<{ path: string, createdAt: string, files: Array }>>}
 */
export async function listSnapshots(backupDir) {
  let entries;
  try {
    entries = await readdir(backupDir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return []; // 尚无任何快照
    throw err;
  }
  const metas = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || !ent.name.startsWith(SNAPSHOT_PREFIX)) continue;
    const snapDir = join(backupDir, ent.name);
    const manifest = await readManifest(snapDir);
    if (!manifest || !Array.isArray(manifest.files)) {
      console.warn(`[backup] 跳过损坏快照目录（manifest 缺失或不可解析）：${snapDir}`);
      continue;
    }
    metas.push({ path: snapDir, createdAt: manifest.createdAt, files: manifest.files });
  }
  // 时间倒序：最新在前（ISO 字符串按字典序即时间序）。
  metas.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  return metas;
}

/**
 * 恢复时取文件名单：优先 manifest 登记；manifest 不可用时回退默认 trio 中实际存在的文件。
 */
async function restoreFileNames(sourceDir) {
  const manifest = await readManifest(sourceDir);
  if (manifest && Array.isArray(manifest.files) && manifest.files.length > 0) {
    return manifest.files.map((f) => (typeof f === 'string' ? f : f?.name)).filter(Boolean);
  }
  try {
    const present = await readdir(sourceDir);
    return DEFAULT_TRIO.filter((n) => present.includes(n));
  } catch {
    return [];
  }
}

/**
 * 恢复公共实现（restoreSnapshot / restoreBaseline 共用）：
 * 把 sourceDir 内 trio 拷回 profileDir（覆盖）；覆盖前先把被覆盖物备份到
 * tmpParentDir/tmp-restore-<ts>，防恢复中断留下半状态（现场可再恢复）。
 * 单文件失败记入 errors 并继续其余文件，返回汇总结果。
 */
async function restoreFrom(sourceDir, profileDir, tmpParentDir) {
  const names = await restoreFileNames(sourceDir);
  const errors = [];
  const restoredFiles = [];
  if (names.length === 0) {
    return { ok: false, restoredFiles, errors: [`${sourceDir} 中没有可恢复的文件`] };
  }

  await mkdir(tmpParentDir, { recursive: true });
  let tmpDir = join(tmpParentDir, `tmp-restore-${utcStamp()}`);
  try {
    await access(tmpDir);
    tmpDir = join(tmpParentDir, `tmp-restore-${utcStamp()}-${process.pid}`); // 同秒再拍时避让
  } catch {
    /* 目录不存在，用原名 */
  }
  await mkdir(tmpDir, { recursive: true });

  for (const name of names) {
    const src = join(sourceDir, name);
    const dst = join(profileDir, name);
    try {
      let existed = false;
      try {
        await access(dst);
        existed = true;
      } catch {
        /* profileDir 中无此文件，无需备份现场 */
      }
      if (existed) await copyFile(dst, join(tmpDir, name)); // ① 先备份被覆盖物
      await copyFile(src, dst); // ② 再拷回快照内容
      restoredFiles.push(name);
    } catch (err) {
      errors.push(`${name}: ${err.message}`);
    }
  }
  return { ok: errors.length === 0, restoredFiles, errors };
}

/**
 * 把快照 trio 拷回 profileDir（DESIGN §7 恢复算法第 2 步的"恢复"动作）。
 * @param {string} snapshotPath 快照目录（createSnapshot 返回的 path / listSnapshots 的 path）
 * @param {string} profileDir 目标 profile 目录
 * @param {{ backupDir?: string }} [options] 现场备份目录，缺省取快照父目录（backups/）
 * @returns {Promise<{ ok: boolean, restoredFiles: string[], errors: string[] }>}
 */
export async function restoreSnapshot(snapshotPath, profileDir, options = {}) {
  const tmpParent = options.backupDir ?? dirname(snapshotPath);
  return restoreFrom(snapshotPath, profileDir, tmpParent);
}

/**
 * 把健康基线 trio 拷回 profileDir（DESIGN §7 恢复算法第 4 步：链用尽兜底，仅一次）。
 * 与 restoreSnapshot 同语义；现场备份目录缺省取基线父目录（backups/）。
 */
export async function restoreBaseline(baselineDir, profileDir, options = {}) {
  const tmpParent = options.backupDir ?? dirname(baselineDir);
  return restoreFrom(baselineDir, profileDir, tmpParent);
}

/**
 * 时间链回溯算法（DESIGN §7 核心，只输出"按什么顺序试"，不执行恢复）：
 *   1) 快照链按时间倒序（最新在前）依次为候选；
 *   2) 链用尽后追加 baseline-healthy 一次作为最后兜底（不无限重试）；
 *   3) maxAttempts ≤ 0 → 空序列（防御：调用方误传不触发任何恢复）。
 * @returns {Promise<Array<{ kind: 'snapshot'|'baseline', label: string, path: string, createdAt?: string }>>}
 */
export async function chooseRecoverySequence(backupDir, baselineDir, options = {}) {
  const { maxAttempts } = options;
  if (typeof maxAttempts === 'number' && maxAttempts <= 0) return [];

  const sequence = [];
  for (const snap of await listSnapshots(backupDir)) {
    sequence.push({ kind: 'snapshot', label: `snapshot:${snap.createdAt}`, path: snap.path, createdAt: snap.createdAt });
  }
  // baseline 作为最后兜底：不受 maxAttempts 截断。否则当最新 N 份快照全部含故障配置时，
  // 干净快照被截断、baseline 也被切掉，回退链里没有任何干净候选，必然全部失败（2026-12-26 回退实测复现）。
  let baselineEntry = null;
  if (baselineDir) {
    let exists = false;
    try {
      await access(baselineDir);
      exists = true;
    } catch {
      exists = false;
    }
    if (exists) {
      baselineEntry = { kind: 'baseline', label: 'baseline', path: baselineDir };
    } else {
      console.warn(`[backup] 健康基线目录不存在，回溯序列不含 baseline：${baselineDir}`);
    }
  }
  const capped = typeof maxAttempts === 'number' && maxAttempts > 0 ? sequence.slice(0, maxAttempts) : sequence;
  if (baselineEntry) capped.push(baselineEntry);
  return capped;
}

/**
 * 差异诊断（DESIGN §7.5）：比较相邻两快照 manifest 同名文件 sha256，列出变化文件。
 * 输入兼容 listSnapshots 返回的 meta 对象或快照目录路径。
 * @returns {Promise<{ changed: string[] }>} 变化文件名（内容变化/新增/删除均计入），排序输出
 */
export async function diffSnapshot(prevSnapshot, nextSnapshot) {
  const load = async (input) => {
    if (typeof input === 'string') return readManifest(input);
    if (input && typeof input === 'object') {
      if (input.manifest && Array.isArray(input.manifest.files)) return input.manifest;
      if (Array.isArray(input.files)) return input;
    }
    return null;
  };
  const prev = await load(prevSnapshot);
  const next = await load(nextSnapshot);
  if (!prev || !Array.isArray(prev.files) || !next || !Array.isArray(next.files)) {
    throw new Error('差异诊断失败：相邻快照 manifest 缺失或损坏（应先用 listSnapshots 过滤损坏项）');
  }
  const prevMap = new Map(prev.files.map((f) => [f.name, f.sha256]));
  const nextMap = new Map(next.files.map((f) => [f.name, f.sha256]));
  const changed = [];
  for (const [name, sha] of nextMap) {
    if (prevMap.get(name) !== sha) changed.push(name); // 内容变化或新增
  }
  for (const name of prevMap.keys()) {
    if (!nextMap.has(name)) changed.push(name); // 相对上一份被删除
  }
  changed.sort();
  return { changed };
}

/**
 * 滚动保留（DESIGN §7：时间链滚动保留最近 N 份，健康基线永久保留）。
 * 按 listSnapshots 的时间倒序删除超出保留份数的旧快照目录；不删除任何 baseline-healthy
 * 目录（基线目录名不带 snapshot- 前缀，天然被排除）；删除失败的记录进 errors 不中断。
 * @param {string} backupDir 快照根目录
 * @param {number} retention 保留份数（≤0 视为不清理，直接返回）
 * @returns {Promise<{ removed: string[], errors: string[] }>}
 */
export async function pruneSnapshots(backupDir, retention) {
  const keep = Math.max(0, Number(retention) || 0);
  if (keep === 0) return { removed: [], errors: [] };
  const snaps = await listSnapshots(backupDir); // 时间倒序，最新在前
  const toRemove = snaps.slice(keep);
  const removed = [];
  const errors = [];
  for (const snap of toRemove) {
    try {
      await rm(snap.path, { recursive: true, force: true });
      removed.push(snap.path);
    } catch (err) {
      errors.push(`${snap.path}: ${String(err?.message ?? err)}`);
    }
  }
  return { removed, errors };
}
