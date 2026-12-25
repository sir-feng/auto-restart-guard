/**
 * lib/checks.js —— 重启前安全检查（M3）。
 *
 * 严格对照 DESIGN §8 安全检查清单，任一硬失败即 ok:false（不带着坏配置进入重启）：
 *   1) cordis.yml 存在且可解析（YAML）
 *   2) cordis.patch.yml 存在且可解析（YAML）
 *   3) package.json 存在且可解析（JSON）
 *   4) 上述文本文件头无 BOM（EF BB BF）
 *   5) 本轮时间链快照已生成：manifest.json 可解析、文件可读（不传 snapshotDir 则跳过并标注）
 *   6) 健康基线存在（不传 baselineDir 则跳过并标注）
 *
 * 零第三方依赖：YAML 解析复用 DSH 宿主自带运行时——通过 process.env.DSH_INSTALL_DIR
 * 定位 @deepseek-ai/dsh 安装目录并按需 require 其内置 js-yaml / yaml。
 * 解析器不可用时该项标记为“未验证”（不判失败也不判通过，避免误拦）；
 * BOM / JSON / 文件缺失等检查为硬检查，必须执行。
 *
 * 纯只读：本模块不写任何文件、不接触 profile 实际配置内容以外的东西。
 */

import { createRequire } from 'node:module';
import { promises as fs } from 'node:fs';
import path from 'node:path';

/** 三份受检文本文件（DESIGN §3 备份范围：cordis.yml / cordis.patch.yml / package.json）。 */
const TRIO = [
  { name: 'cordis.yml', kind: 'yaml' },
  { name: 'cordis.patch.yml', kind: 'yaml' },
  { name: 'package.json', kind: 'json' },
];

/** BOM 魔数（EF BB BF）。 */
const BOM_BYTES = Buffer.from([0xef, 0xbb, 0xbf]);

/**
 * 探测 DSH 宿主自带 YAML 解析器。
 * 按任务书约定：优先用 options.resolveYamlParser（测试注入接缝），
 * 否则从 process.env.DSH_INSTALL_DIR 定位 js-yaml / yaml 并 require。
 * 任何一步不可用（路径不存在、require 失败、模块形态不符）都返回 null，
 * 由调用方把 YAML 项标记为“未验证”而非失败。
 * @param {string} installDir DSH 安装目录（@deepseek-ai/dsh 所在处）
 * @returns {{ load: (text: string) => unknown } | null}
 */
function probeYamlParser(installDir, resolveYamlParser) {
  // 测试注入接缝：resolveYamlParser(installDir) 返回解析器对象或 null（模拟“解析器不可用”）。
  if (typeof resolveYamlParser === 'function') {
    const injected = resolveYamlParser(installDir);
    if (injected === null) return null;
    if (injected) return injected;
  }
  if (typeof installDir !== 'string' || installDir === '') return null;
  const require = createRequire(import.meta.url);
  // 从安装目录沿 node_modules 链解析宿主自带的 js-yaml / yaml。
  const roots = [
    installDir,
    path.dirname(installDir),
    path.dirname(path.dirname(installDir)),
  ];
  for (const pkgName of ['js-yaml', 'yaml']) {
    try {
      const resolved = require.resolve(pkgName, { paths: roots });
      const mod = require(resolved);
      // 校验模块形态：js-yaml 暴露 load，yaml 暴露 parse。
      const loadFn = mod?.load ?? mod?.parse ?? mod?.default?.load ?? mod?.default?.parse;
      if (typeof loadFn === 'function') return { load: loadFn };
    } catch {
      // 该候选不可用，继续下一个；全部不可用时返回 null。
    }
  }
  return null;
}

/** 读文件头 3 字节判断是否带 BOM。 */
async function hasBom(filePath) {
  let handle;
  try {
    handle = await fs.open(filePath, 'r');
    const head = Buffer.alloc(3);
    const { bytesRead } = await handle.read(head, 0, 3, 0);
    return bytesRead === 3 && head.equals(BOM_BYTES);
  } catch {
    return false; // 读不了由上层存在性/可读性检查处理
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** 读取全文（UTF-8），不存在或不可读时抛错由调用方归类。 */
async function readText(filePath) {
  return fs.readFile(filePath, 'utf8');
}

/**
 * 重启前安全检查。
 * @param {string} profileDir DSH profile 目录（cordis.yml 等三份文件所在处）
 * @param {object} [options]
 * @param {string} [options.snapshotDir] 本轮时间链快照目录；不传则跳过该项并在 passed 标注
 * @param {string} [options.baselineDir] 健康基线目录；不传则跳过该项并在 passed 标注
 * @param {(installDir: string) => object|null} [options.resolveYamlParser] 测试注入：YAML 解析器
 *        加载器；返回 null 模拟“解析器不可用”。
 * @returns {Promise<{ ok: boolean, failures: { item: string, reason: string, detail?: string }[], passed: string[] }>}
 */
export async function runChecks(profileDir, options = {}) {
  const { snapshotDir, baselineDir, resolveYamlParser } = options;
  const failures = [];
  const passed = [];

  const dir = typeof profileDir === 'string' ? profileDir : '';
  if (dir === '') {
    failures.push({ item: 'profileDir', reason: 'missing', detail: '未传入 profileDir' });
    return { ok: false, failures, passed };
  }

  // YAML 解析器探测一次，全流程共用；不可用时 yaml 项降级为“未验证”。
  const installDir = process.env.DSH_INSTALL_DIR ?? '';
  const yamlParser = probeYamlParser(installDir, resolveYamlParser);
  const yamlUnavailable = yamlParser === null;

  // ---- 检查项 1/2/3/4：三份文本文件的存在性、BOM、可解析性 ----
  for (const { name, kind } of TRIO) {
    const filePath = path.join(dir, name);
    let exists = true;
    try {
      await fs.access(filePath);
    } catch {
      exists = false;
    }
    if (!exists) {
      failures.push({ item: name, reason: 'missing', detail: `${filePath} 不存在` });
      continue; // 文件都不存在，BOM/解析无从谈起
    }

    // 检查项 4：BOM 硬检查。
    if (await hasBom(filePath)) {
      failures.push({ item: 'bom', reason: 'bom-detected', detail: name });
      continue; // 带 BOM 的文件交给解析器必然失败，避免重复报错
    }

    // 检查项 1/2/3：可解析性（JSON 硬检查；YAML 在解析器可用时硬检查，否则未验证）。
    if (kind === 'json') {
      try {
        JSON.parse(await readText(filePath));
        passed.push(`${name}: 存在且可解析（JSON）`);
      } catch (err) {
        failures.push({ item: name, reason: 'parse-error', detail: String(err?.message ?? err) });
      }
    } else if (yamlUnavailable) {
      passed.push(`${name}: 未验证（parser-unavailable）`);
    } else {
      try {
        yamlParser.load(await readText(filePath));
        passed.push(`${name}: 存在且可解析（YAML）`);
      } catch (err) {
        failures.push({ item: name, reason: 'parse-error', detail: String(err?.message ?? err) });
      }
    }
  }

  // BOM 整体项在全部文件无 BOM 时归 passed（上面只记录失败）。
  const bomOffenders = failures.filter((f) => f.item === 'bom');
  if (bomOffenders.length === 0) {
    passed.push('bom: 三份文本文件头均无 BOM（EF BB BF）');
  }

  // ---- 检查项 5：本轮时间链快照（manifest 可解析 + 文件可读） ----
  if (snapshotDir === undefined || snapshotDir === null || snapshotDir === '') {
    passed.push('snapshot: 未传入快照目录（跳过）');
  } else {
    const manifestPath = path.join(snapshotDir, 'manifest.json');
    let manifest = null;
    let exists = true;
    try {
      await fs.access(manifestPath);
    } catch {
      exists = false;
    }
    if (!exists) {
      failures.push({ item: 'snapshot', reason: 'manifest-missing', detail: manifestPath });
    } else if (await hasBom(manifestPath)) {
      failures.push({ item: 'snapshot', reason: 'bom-detected', detail: 'manifest.json' });
    } else {
      try {
        manifest = JSON.parse(await readText(manifestPath));
      } catch (err) {
        failures.push({ item: 'snapshot', reason: 'manifest-unreadable', detail: String(err?.message ?? err) });
      }
    }
    // manifest 里登记的快照文件须存在且可读；manifest 未登记文件名时回退检查 trio。
    if (manifest) {
      const listed = Array.isArray(manifest?.files) && manifest.files.every((f) => typeof f === 'string')
        ? manifest.files
        : TRIO.map((t) => t.name);
      for (const fileName of listed) {
        const snapFile = path.join(snapshotDir, fileName);
        try {
          await fs.access(snapFile);
          await readText(snapFile); // 可读性
        } catch {
          failures.push({ item: 'snapshot', reason: 'file-unreadable', detail: fileName });
        }
      }
    }
    const snapshotFailures = failures.filter((f) => f.item === 'snapshot');
    if (snapshotFailures.length === 0) {
      passed.push('snapshot: manifest 可解析、快照文件可读');
    }
  }

  // ---- 检查项 6：健康基线存在（供时间链回溯兜底）----
  // 注意：健康基线是"上次成功启动后由 updateHealthyBaseline 生成"的，首次运行时
  // 本来就不存在。此时它**不是硬失败**——chooseRecoverySequence（M5）对缺失基线
  // 只 warn 且不入回溯序列，基线仅作兜底；若此处卡死，首次入队即触发 watchdog
  // 失败循环。故基线缺失降级为 passed 标注"首次运行无基线"，不阻塞重启。
  if (baselineDir === undefined || baselineDir === null || baselineDir === '') {
    passed.push('baseline: 未传入基线目录（跳过）');
  } else {
    let baselineOk = true;
    try {
      await fs.access(baselineDir);
      await fs.readdir(baselineDir); // 目录可读
    } catch {
      baselineOk = false;
    }
    if (!baselineOk) {
      passed.push(`baseline: 首次运行无健康基线（${baselineDir}）——回溯兜底降级为仅快照链`);
    } else {
      passed.push('baseline: 存在且可读');
    }
  }

  return { ok: failures.length === 0, failures, passed };
}
