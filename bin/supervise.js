/**
 * bin/supervise.js —— 独立监督进程（M6，DESIGN §4/§6/§7/§10，IMPLEMENTATION §3.4）。
 *
 * 职责（整个系统的心脏）：杀宿主 → 等 killWaitSeconds → 拉起 → 轮询健康标记
 * → 失败时时间链回溯恢复（§7）→ 重试至 maxAttempts → 成功后标记轮次 succeeded。
 *
 * 关键约束（任务书 + DESIGN §4/§6/§13）：
 *   - 本进程独立于宿主生命周期（detached spawn，宿主被杀后仍存活，负责拉起新宿主）；
 *   - 就绪判断不猜端口：新宿主内插件恢复后把 healthy 标记写入状态文件
 *     （M4 completeRound 已支持 result 字段），本进程轮询该标记；
 *   - 绝不盲目杀进程：结束宿主前必须核对目标（进程名/路径/命令行与我方记录一致）；
 *   - 只新建本文件：不改已定稿的 lib/*.js / index.js / package.json；
 *   - 零第三方依赖、纯 ESM、UTF-8 无 BOM、Windows 优先（taskkill / spawn）。
 *
 * ⚠️ 未实测项（IMPLEMENTATION §5.3 打开项 3，留给 M8 干跑 / M10 真实重启验证）：
 *   - 宿主形态为 Windows Desktop 版，DSH_NODE_EXECUTABLE 指向 DeepSeek Harness.exe，
 *     "以 node 运行脚本"需 Electron-as-node 形态（ELECTRON_RUN_AS_NODE=1）。
 *     buildSupervisorArgs() 已按该形态设计启动参数，但**该形态在真实环境未实测**；
 *   - 真实杀/拉宿主（taskkill / spawn 真实 exe）未在本里程碑执行，只以 mock 进程替身自测。
 *
 * 两种运行形态：
 *   1) 生产：宿主侧 spawn detached 启动（命令行见 buildSupervisorArgs）；
 *   2) 自测/干跑：`node bin/supervise.js --selftest`（内置 mock 进程驱动器，见文件末尾）。
 *
 * 退出码契约：0=成功或幂等跳过；1=失败/中止；2=用法或前置错误。
 */

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdtempSync, rmSync as rmSyncRecursive } from 'node:fs';
import { access, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { StateStore } from '../lib/state.js';
import { runChecks } from '../lib/checks.js';
import {
  chooseRecoverySequence,
  createSnapshot,
  diffSnapshot,
  listSnapshots,
  pruneSnapshots,
  restoreBaseline,
  restoreSnapshot,
} from '../lib/backup.js';

/** 日志前缀（任务书：每步打时间戳日志，前缀 [supervise]）。 */
const LOG_PREFIX = '[supervise]';

/** 默认参数（DESIGN §11 配置项，supervise 侧缺省值）。 */
const DEFAULTS = {
  killWaitSeconds: 20, // 杀宿主后等待秒数
  healthPollMs: 2000, // 健康轮询间隔
  healthTimeoutSeconds: 60, // 健康超时
  maxAttempts: 3, // 单轮内恢复重试上限
  backupRetention: 10, // 时间链滚动保留份数
};

/** 轮次"已终结"状态：已是这两种则本轮无需再执行（幂等，DESIGN §13）。 */
const ENDED_ROUND_STATUSES = ['succeeded', 'failed'];

/** 自测模式标记：--selftest 时走内置 mock 驱动器，不碰任何真实进程。 */
const SELFTEST_FLAG = '--selftest';

// ---------------------------------------------------------------------------
// CLI 参数解析
// ---------------------------------------------------------------------------

/**
 * 解析 CLI 参数（生产形态）。
 * @param {string[]} argv process.argv.slice(2)
 * @returns {object}
 */
export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--state') out.stateFilePath = argv[++i];
    else if (a === '--profile-dir') out.profileDir = argv[++i];
    else if (a === '--backups-dir') out.backupsDir = argv[++i];
    else if (a === '--baseline-dir') out.baselineDir = argv[++i];
    else if (a === '--host-pid') out.hostPid = Number(argv[++i]);
    else if (a === '--host-launch-command') {
      // 形如 --host-launch-command "C:\path with space\app.exe" --arg（引号内整体为命令串）
      out.hostLaunchCommand = splitCommandString(argv[++i] ?? '');
    } else if (a === '--kill-wait-seconds') out.killWaitSeconds = Number(argv[++i]);
    else if (a === '--health-poll-ms') out.healthPollMs = Number(argv[++i]);
    else if (a === '--health-timeout-seconds') out.healthTimeoutSeconds = Number(argv[++i]);
    else if (a === '--max-attempts') out.maxAttempts = Number(argv[++i]);
    else if (a === '--backup-retention') out.backupRetention = Number(argv[++i]);
  }
  return out;
}

/** 拆分命令串（Windows 引号语义：整体引号包裹的路径含空格）。 */
function splitCommandString(raw) {
  const re = /"([^"]*)"|(\S+)/g;
  const parts = [];
  let m;
  while ((m = re.exec(raw)) !== null) parts.push(m[1] ?? m[2]);
  return parts;
}

/**
 * 解析监督进程自身启动参数（生产接线用，IMPLEMENTATION §5.3 打开项 3）。
 *
 * 宿主形态：Windows Desktop 版，DSH_NODE_EXECUTABLE 指向 DeepSeek Harness.exe。
 * "以 node 运行脚本"需 Electron-as-node 形态（ELECTRON_RUN_AS_NODE=1）：
 *   DeepSeek Harness.exe bin/supervise.js --state <state.json> ...
 * 环境变量 ELECTRON_RUN_AS_NODE=1 让 Electron 主进程以纯 Node 运行脚本而不启动 GUI。
 *
 * ⚠️【未实测项】该形态在真实环境未实测，留给 M8 干跑 / M10 真实重启验证。
 * 本函数只产出"启动参数建议"，真实拉起由 M4/M8 接线时复核目标可执行文件路径后执行。
 *
 * @param {object} task 任务参数（stateFilePath / profileDir / backupsDir / baselineDir / hostPid / hostLaunchCommand / 时序参数）
 * @returns {{ command: string[], env: Record<string,string> }}
 */
/**
 * 默认宿主可执行文件路径（插件进程与监督进程共用，唯一来源）。
 * 优先级：DSH_NODE_EXECUTABLE（shell 注入）→ process.execPath（Electron 进程内可靠）→ 已知兜底路径。
 * M10 实测：插件（宿主进程内）拿不到 DSH_NODE_EXECUTABLE，导致 hostLaunchCommand 为空、
 * 重启在"未提供 hostLaunchCommand"处中止；必须用 process.execPath 兜底。
 */
export function defaultHostExecutable() {
  const fromEnv = process.env.DSH_NODE_EXECUTABLE;
  if (typeof fromEnv === 'string' && fromEnv !== '') return fromEnv;
  const execPath = process.execPath;
  if (typeof execPath === 'string' && /\.exe$/i.test(execPath)) return execPath;
  return 'C:\\Users\\12155\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe';
}

/**
 * 把一个命令行参数按 Windows 引号语义包起来（只在含空白时）——
 * 与 parseArgs 的 splitCommandString 对称（"..." 整体视为一个参数）。
 */
function quoteCommandPart(s) {
  const str = String(s);
  return /\s/.test(str) ? `"${str.replace(/"/g, '\\"')}"` : str;
}

export function buildSupervisorArgs(task) {
  const exe = defaultHostExecutable();
  const argv = [
    exe,
    fileURLToPath(new URL('../bin/supervise.js', import.meta.url)),
    '--state', task.stateFilePath,
    '--profile-dir', task.profileDir,
    '--backups-dir', task.backupsDir,
    '--baseline-dir', task.baselineDir,
  ];
  if (task.hostPid != null) argv.push('--host-pid', String(task.hostPid));
  if (Array.isArray(task.hostLaunchCommand) && task.hostLaunchCommand.length > 0) {
    // 关键：含空白的参数（如 "C:\...\DeepSeek Harness\DeepSeek Harness.exe"）必须加引号，
    // 否则 parseArgs 的 splitCommandString 会按空格拆成多段、spawn 时找不到 exe
    // （M10 逻辑复查发现：真实 exe 路径恰好带空格）。
    argv.push('--host-launch-command', task.hostLaunchCommand.map(quoteCommandPart).join(' '));
  }
  if (task.killWaitSeconds != null) argv.push('--kill-wait-seconds', String(task.killWaitSeconds));
  if (task.healthPollMs != null) argv.push('--health-poll-ms', String(task.healthPollMs));
  if (task.healthTimeoutSeconds != null) argv.push('--health-timeout-seconds', String(task.healthTimeoutSeconds));
  if (task.maxAttempts != null) argv.push('--max-attempts', String(task.maxAttempts));
  if (task.backupRetention != null) argv.push('--backup-retention', String(task.backupRetention));
  // Electron-as-node 形态：Electron 二进制以纯 Node 运行脚本（不启动 GUI）。
  // ⚠️【未实测项】该形态在真实环境未实测，留给 M8 干跑 / M10 真实重启验证。
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  return { command: argv, env };
}

/**
 * 状态目录解析（DESIGN §5.1：监督进程经继承环境变量 DSH_PROFILE_DIR 解析路径）。
 * @param {{ stateFilePath?: string, profileDir?: string }} args
 * @returns {string} state.json 绝对路径
 */
export function resolveStatePath(args) {
  if (typeof args.stateFilePath === 'string' && args.stateFilePath !== '') return args.stateFilePath;
  const profileDir = args.profileDir
    ?? process.env.DSH_PROFILE_DIR
    ?? join(homedir(), '.dsh', 'profiles', 'desktop');
  return join(profileDir, 'auto-restart-guard', 'state.json');
}

/**
 * 派生目录（backupsDir / baselineDir / logsDir）。
 * 生产默认：profileDir/auto-restart-guard/{backups,logs}；基线在 backups/baseline-healthy。
 * 日志目录按 DESIGN §5.1 落在 guard 目录下（logs/），与任务书"backupsDir/logs"表述
 * 以 DESIGN 为准（DESIGN §5.1 目录树为权威）。
 * @param {string} stateFilePath
 * @param {string} [backupsDirArg]
 * @returns {{ backupsDir: string, baselineDir: string, logsDir: string }}
 */
export function deriveDirs(stateFilePath, backupsDirArg) {
  const baseDir = stateFilePath.replace(/[\\/]state\.json$/i, '');
  const backupsDir = backupsDirArg ?? join(baseDir, 'backups');
  return {
    backupsDir,
    baselineDir: join(backupsDir, 'baseline-healthy'),
    logsDir: join(baseDir, 'logs'),
  };
}

// ---------------------------------------------------------------------------
// 日志
// ---------------------------------------------------------------------------

/** 时间戳（ISO）。 */
function ts() {
  return new Date().toISOString();
}

/** 统一日志：stdout + 可选日志文件（任务书第 11 点）。 */
function makeLogger(logsDir, roundId) {
  const filePath = logsDir ? join(logsDir, `supervise-${roundId ?? 'unknown'}.log`) : null;
  if (filePath) {
    try {
      mkdirSync(logsDir, { recursive: true });
    } catch {
      /* 日志目录建不了就只打 stdout，不因此中断主流程 */
    }
  }
  return (message) => {
    const line = `${LOG_PREFIX} ${ts()} ${message}`;
    console.log(line);
    if (filePath) {
      try {
        writeFileSync(filePath, line + '\n', { flag: 'a', encoding: 'utf8' });
      } catch {
        /* 日志写失败不影响主流程 */
      }
    }
  };
}

// ---------------------------------------------------------------------------
// 进程驱动器（真实实现 + 可注入 mock）
// ---------------------------------------------------------------------------

/** 进程是否存活（Windows tasklist 探测；Linux 回落 procfs）。 */
async function procAlive(pid) {
  if (process.platform === 'win32') {
    try {
      const r = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'],
        { encoding: 'utf8', windowsHide: true });
      return String(r.stdout ?? '').includes(`"${pid}"`);
    } catch {
      return false;
    }
  }
  try {
    await access(`/proc/${pid}`);
    return true;
  } catch {
    return false;
  }
}

/** Windows：读进程可执行文件路径（PowerShell Get-Process.Path）。 */
function getExePathWin(pid) {
  const r = spawnSync('powershell.exe',
    ['-NoProfile', '-Command', `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).Path`],
    { encoding: 'utf8', windowsHide: true });
  return String(r.stdout ?? '').trim() || null;
}

/** Windows：读进程命令行（PowerShell Get-CimInstance Win32_Process.CommandLine）。 */
function getCmdlineWin(pid) {
  const r = spawnSync('powershell.exe',
    ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
    { encoding: 'utf8', windowsHide: true });
  return String(r.stdout ?? '').trim();
}

/**
 * Windows：枚举 rootPid 的整棵进程树（含 root），**但排除监督进程自己这棵子树**。
 * M10 实测：taskkill /T 会沿进程树递归杀，连监督进程自己（在宿主树里）一起杀掉，
 * 日志停在"已写入 armed 标记"后再无"已结束宿主进程"，无人等 20s/拉起 → 闪退。
 * 所以改为不带 /T、按此清单逐个 taskkill /PID xx /F（监督自己明显不能杀）。
 * @param {number} rootPid 宿主根 pid
 * @returns {number[]} 待杀 pid 列表（含 root）
 */
function listTreeVictimsWin(rootPid) {
  try {
    const r = spawnSync('powershell.exe',
      ['-NoProfile', '-Command',
        'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId),$($_.ParentProcessId)" }'],
      { encoding: 'utf8', windowsHide: true });
    const pairs = String(r.stdout ?? '').trim().split(/\r?\n/)
      .map((s) => s.trim().split(','))
      .filter((p) => p.length === 2)
      .map(([a, b]) => [Number(a), Number(b)])
      .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b));
    const children = new Map();
    for (const [p, pp] of pairs) {
      if (!children.has(pp)) children.set(pp, []);
      children.get(pp).push(p);
    }
    // 监督进程自己的子树（含自己）：永不进入 victims
    const selfSet = new Set([process.pid]);
    let frontier = [process.pid];
    while (frontier.length > 0) {
      const next = [];
      for (const p of frontier) {
        for (const c of children.get(p) ?? []) {
          if (!selfSet.has(c)) { selfSet.add(c); next.push(c); }
        }
      }
      frontier = next;
    }
    const seen = new Set();
    const out = [];
    const queue = [rootPid];
    while (queue.length > 0) {
      const p = queue.shift();
      if (seen.has(p)) continue;
      seen.add(p);
      if (!selfSet.has(p)) out.push(p);
      for (const c of children.get(p) ?? []) if (!seen.has(c)) queue.push(c);
    }
    if (!out.includes(rootPid)) out.push(rootPid);
    return out;
  } catch {
    return [rootPid];
  }
}

/** Linux：读 /proc/<pid>/exe（符号链接目标）。 */
async function getExePathLinux(pid) {
  try {
    return await readFile(`/proc/${pid}/exe`, 'utf8');
  } catch {
    return null;
  }
}

/** Linux：读 /proc/<pid>/cmdline（NUL 分隔）。 */
async function getCmdlineLinux(pid) {
  try {
    const raw = await readFile(`/proc/${pid}/cmdline`);
    return raw.toString().split('\0').filter(Boolean).join(' ') || '';
  } catch {
    return '';
  }
}

/** 归一化命令行用于核对：去引号、压空白、小写（Windows 路径大小写不敏感）。 */
function normalizeCmdline(s) {
  return String(s ?? '')
    .replace(/"/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/**
 * 核对进程命令行与我方记录的启动命令是否一致（容 Windows 引号/空格/大小写差异）：
 * 完全一致，或"进程命令行以记录的可执行文件路径开头"（记录含参数时要求完全一致）。
 * @param {string} actual 进程实际命令行
 * @param {string[]} expected 我方记录的 hostLaunchCommand
 * @returns {boolean}
 */
function cmdlineMatches(actual, expected) {
  const a = normalizeCmdline(actual);
  const e = normalizeCmdline(expected.join(' '));
  if (a === '') return false;
  if (a === e) return true;
  const exe = normalizeCmdline(expected[0] ?? '');
  return exe !== '' && a.startsWith(exe);
}

/**
 * 真实进程驱动器（生产形态）。
 * kill：Windows taskkill /PID <pid> /T /F（/T 连带子进程树，/F 强杀）；
 *       非 Windows 用 process.kill(pid, 'SIGKILL')。
 * launch：spawn detached、继承环境（任务书第 6 点：detached、继承环境）。
 */
function createRealProcDriver() {
  return {
    async kill(pid) {
      if (process.platform === 'win32') {
        // M10 实测教训：不能用 taskkill /T —— 它沿进程树递归杀，会把同在这棵树里的
        // 监督进程自己一起杀掉（日志停在 armed 之后、无「已结束宿主进程」，无人等 20s/拉起）。
        // 改为：枚举宿主根的整棵进程树（排除监督进程自己这棵子树），逐个 /PID x /F（无 /T）。
        const victims = listTreeVictimsWin(pid);
        let rootErr = null;
        for (const v of victims) {
          const r = spawnSync('taskkill', ['/PID', String(v), '/F'],
            { encoding: 'utf8', windowsHide: true });
          if (v === pid && r.status !== 0) {
            const err = new Error(`taskkill 失败（exit ${r.status}）：${String(r.stderr ?? r.stdout ?? '')}`);
            err.code = 'KILL_FAILED';
            rootErr = err;
          }
        }
        if (rootErr) throw rootErr;
        return;
      }
      try {
        process.kill(pid, 'SIGKILL');
      } catch (err) {
        if (err.code !== 'ESRCH') throw err; // 进程已退视为正常
      }
    },
    async launch(command) {
      const [exe, ...args] = command;
      // detached + 继承环境：宿主被杀后本进程仍存活，拉起的新宿主独立运行。
      // 关键：监督进程自身以 ELECTRON_RUN_AS_NODE=1 被拉起（buildSupervisorArgs env），
      // 但**宿主必须以正常 GUI 形态启动**——显式构造 env 剔除 ELECTRON_RUN_AS_NODE，
      // 否则新宿主会以 node 模式跑（不启动界面，健康轮询必失败）。M10 真实重启实测暴露。
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      // 用户反馈（M10 第 12 轮）：重启后客户端抢占前台焦点。Electron 桌面端无 --hidden
      // 启动参数（lib/main.js 仅认 --updated），windowsHide 只管 console 窗口。
      // Windows 下抑制抢焦点的可行办法：经 PowerShell Start-Process -WindowStyle Minimized
      // 启动（以 SW_MINIMIZE 显示状态创建主窗口 → 任务栏闪烁但抢不到前台焦点）。
      // 用户仍可从任务栏点开；需要前台时自行还原。
      if (process.platform === 'win32') {
        const quoted = [exe, ...args].map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(' ');
        const psCmd = `Start-Process -FilePath ${JSON.stringify(exe)} ${args.length ? `-ArgumentList @(${args.map((a) => `'${a.replace(/'/g, "''")}'`).join(',')})` : ''} -WindowStyle Minimized -PassThru | Select-Object -ExpandProperty Id`;
        const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', psCmd],
          { encoding: 'utf8', windowsHide: true, env });
        if (r.status !== 0) {
          const err = new Error(`Start-Process 启动失败（exit ${r.status}）：${String(r.stderr ?? r.stdout ?? '')}`);
          err.code = 'LAUNCH_FAILED';
          throw err;
        }
        // -PassThru 返回启动的宿主主进程 pid：恢复（recover）拉起前需先杀当前不健康宿主，
        // 否则 Electron 单实例锁让新进程只聚焦旧窗口、磁盘还原配置不生效（2026-12-26 回退实测）。
        const pid = Number(String(r.stdout ?? '').trim().split(/\s+/).pop());
        return { pid: Number.isFinite(pid) && pid > 0 ? pid : null };
      }
      const child = spawn(exe, args, { detached: true, stdio: 'ignore', windowsHide: true, env });
      child.unref();
      return { pid: child.pid };
    },
    async isRunning(pid) {
      return procAlive(pid);
    },
    async getExePath(pid) {
      return process.platform === 'win32' ? getExePathWin(pid) : getExePathLinux(pid);
    },
    async getCmdline(pid) {
      return process.platform === 'win32' ? getCmdlineWin(pid) : getCmdlineLinux(pid);
    },
  };
}

/**
 * 目标进程核对（任务书第 4 点关键：不得盲目杀进程）。
 * 核对维度（全部通过才允许结束）：
 *   1) 进程存活；
 *   2) 进程命令行与我方记录的 hostLaunchCommand 一致（cmdlineMatches 容差核对）；
 *   3) hostExeWhitelist 存在时，进程可执行文件路径必须在白名单内。
 * 任一核对不过 → 返回 { ok:false, reason }，由调用方中止（不执行 kill）。
 *
 * @param {object} proc 进程驱动器（isRunning/getExePath/getCmdline）
 * @param {number} pid 目标进程 pid
 * @param {string[]} [hostLaunchCommand] 我方记录的启动命令（核对用）
 * @param {string[]} [hostExeWhitelist] 允许的可执行文件路径白名单（可选）
 * @returns {Promise<{ ok: boolean, reason?: string }>}
 */
export async function verifyHostTarget(proc, pid, hostLaunchCommand, hostExeWhitelist) {
  if (!(await proc.isRunning(pid))) {
    return { ok: false, reason: `目标进程 ${pid} 未在运行（核对第一步：进程存活）` };
  }
  if (Array.isArray(hostLaunchCommand) && hostLaunchCommand.length > 0) {
    const cmdline = await proc.getCmdline(pid);
    if (!cmdlineMatches(cmdline, hostLaunchCommand)) {
      return {
        ok: false,
        reason: `命令行不一致，拒绝结束进程：${pid}\n  期望: ${hostLaunchCommand.join(' ')}\n  实际: ${cmdline || '(读不到)'}`,
      };
    }
  }
  if (Array.isArray(hostExeWhitelist) && hostExeWhitelist.length > 0) {
    const exePath = await proc.getExePath(pid);
    if (exePath && !hostExeWhitelist.some((w) => String(exePath).toLowerCase() === String(w).toLowerCase())) {
      return {
        ok: false,
        reason: `可执行文件不在白名单，拒绝结束进程：${pid}\n  实际: ${exePath}\n  允许: ${hostExeWhitelist.join(' | ')}`,
      };
    }
  }
  return { ok: true };
}

/** Promise 化 setTimeout。 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 轮询等待条件成立（超时返回最后一次结果）。 */
async function pollUntil(fn, { intervalMs, timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await fn();
    if (last) return last;
    await sleep(intervalMs);
  }
  return last;
}

// ---------------------------------------------------------------------------
// 幂等 / 防双写（DESIGN §13，任务书第 10 点）
// ---------------------------------------------------------------------------

/** 锁文件路径：backupsDir/state.lock（记录 roundId + ownerPid）。 */
function lockPath(backupsDir) {
  return join(backupsDir ?? '', 'state.lock');
}

/** 写锁（覆盖本轮执行期；写入失败不阻断主流程）。 */
async function writeLock(backupsDir, roundId) {
  try {
    if (backupsDir) mkdirSync(backupsDir, { recursive: true });
    writeFileSync(lockPath(backupsDir),
      JSON.stringify({ roundId, pid: process.pid, at: new Date().toISOString() }), 'utf8');
  } catch {
    /* 锁写失败不阻断（锁为辅助防双写，state 轮次状态为主判据） */
  }
}

/** 删锁（执行结束清理；只删自己的锁，防误删他人锁）。 */
async function removeLock(backupsDir, roundId) {
  try {
    const p = lockPath(backupsDir);
    if (!existsSync(p)) return;
    const info = JSON.parse(readFileSync(p, 'utf8'));
    if (info.roundId === roundId) rmSync(p);
  } catch {
    /* 锁文件读不出/删不掉：留给下次启动按存活性判定 */
  }
}

/**
 * 锁检查（DESIGN §13：任务锁 = state 内 round id + 单一 pid 记录）。
 * 锁存在且持有进程存活 → 判定"另一个监督进程在跑同轮"，退出避免双写；
 * 锁存在但持有进程已死（孤儿锁）→ 视为可接管，删除后继续。
 * @returns {Promise<{ locked: boolean, ownerPid?: number }>}
 */
async function checkLock(backupsDir, roundId) {
  const p = lockPath(backupsDir);
  if (!existsSync(p)) return { locked: false };
  let info = null;
  try {
    info = JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return { locked: false }; // 锁文件损坏：视为无锁（不因锁损坏卡死流程）
  }
  if (info.roundId !== roundId) return { locked: false }; // 别的轮次的锁：不管
  const ownerAlive = await procAlive(info.pid);
  if (ownerAlive) return { locked: true, ownerPid: info.pid };
  try {
    rmSync(p); // 孤儿锁：持有进程已死，可接管
  } catch {
    /* 删不掉：下次再判 */
  }
  return { locked: false };
}

// ---------------------------------------------------------------------------
// 监督主流程
// ---------------------------------------------------------------------------

/**
 * 运行一轮监督（可注入驱动器，供 mock 自测）。
 *
 * 流程（DESIGN §6 / 任务书 1-10）：
 *   1) 幂等检查：轮次已 succeeded/failed → 直接退出（任务书 f）；
 *      锁检查：同轮已有活跃监督进程 → 退出（DESIGN §13 防双写）；
 *   2) 前置安全检查（§8）：runChecks；硬失败 → failRound + 退出码 1（任务书 a）；
 *   3) 备份快照：createSnapshot；记入轮次 result.backup（任务书 b）；
 *   4) 结束宿主：核对目标进程后 kill（任务书第 4 点）；
 *   5) 等待：killWaitSeconds 后确认宿主已退出；
 *   6) 拉起：hostLaunchCommand spawn detached（任务书第 6 点）；
 *   7) 健康轮询：状态文件 currentRound.status==='succeeded' 且 result 含健康信息，
 *      或注入 isHealthy(state, round) 钩子（任务书第 7 点）；
 *   8) 失败恢复：chooseRecoverySequence → 依序 restoreSnapshot/restoreBaseline →
 *      重新拉起 → 再轮询；每次失败 diffSnapshot 记录差异 + failRound（任务书 d/e）；
 *   9) 成功：completeRound({ url?, recovered?, attempts })（任务书第 9 点）。
 *
 * @param {object} options
 * @param {string} options.stateFilePath 状态文件路径
 * @param {string} [options.profileDir] profile 目录（三份配置所在）
 * @param {string} [options.backupsDir] 快照根目录
 * @param {string} [options.baselineDir] 健康基线目录
 * @param {string} [options.logsDir] 日志目录（可选）
 * @param {number} [options.hostPid] 目标宿主 pid
 * @param {string[]} [options.hostLaunchCommand] 宿主启动命令
 * @param {number} [options.killWaitSeconds] 杀后等待秒数（默认 20）
 * @param {number} [options.healthPollMs] 健康轮询间隔（默认 2000）
 * @param {number} [options.healthTimeoutSeconds] 健康超时（默认 60）
 * @param {number} [options.maxAttempts] 恢复重试上限（默认 3）
 * @param {object} [options.proc] 进程驱动器（mock 注入；缺省真实驱动器）
 * @param {(state: object, round: object) => boolean} [options.isHealthy] 健康判定钩子（测试注入）
 * @param {(state: object) => string|null} [options.urlOf] 从状态文件提取新宿主 URL（可选）
 * @param {string[]} [options.hostExeWhitelist] 允许结束的可执行文件白名单（可选）
 * @param {boolean} [options.writeLogFile] 是否写日志文件 + 锁（默认 true；自测用 false）
 * @returns {Promise<{ exitCode: number, outcome: string, round?: object, failures?: object[], message?: string }>}
 */
export async function runSupervision(options = {}) {
  const {
    stateFilePath,
    profileDir = '',
    backupsDir,
    baselineDir,
    logsDir,
    hostPid,
    hostLaunchCommand,
    killWaitSeconds = DEFAULTS.killWaitSeconds,
    healthPollMs = DEFAULTS.healthPollMs,
    healthTimeoutSeconds = DEFAULTS.healthTimeoutSeconds,
    maxAttempts = DEFAULTS.maxAttempts,
    backupRetention = DEFAULTS.backupRetention,
    proc = createRealProcDriver(),
    isHealthy,
    urlOf,
    hostExeWhitelist,
    writeLogFile = true,
  } = options;

  // ---- 1) 载入状态、幂等与锁检查 ----
  const store = new StateStore({ filePath: stateFilePath });
  const state = await store.readState();
  if (state.corrupt) {
    return { exitCode: 2, outcome: 'corrupt-state', message: state.message };
  }
  const round = state.currentRound;
  if (!round || typeof round !== 'object') {
    return { exitCode: 2, outcome: 'no-round' };
  }
  if (ENDED_ROUND_STATUSES.includes(round.status)) {
    // 幂等：本轮已终结（succeeded/failed），无需重复执行自己（任务书 f / DESIGN §13）。
    return { exitCode: 0, outcome: 'already-terminal', round };
  }
  if (round.status !== 'pending') {
    // running/recovering：可能另一监督进程已在跑同轮（DESIGN §10 孤儿场景）。
    const lockInfo = await checkLock(backupsDir, round.id);
    if (lockInfo.locked) {
      return {
        exitCode: 0,
        outcome: 'locked-by-other-supervisor',
        message: `检测到另一个监督进程在跑同轮（${round.id}，pid ${lockInfo.ownerPid}），退出避免双写`,
        round,
      };
    }
    return { exitCode: 2, outcome: 'round-not-pending', round };
  }

  // 写锁（覆盖本轮执行期；进程异常退出残留的锁由下次启动按存活性判定，见 checkLock）。
  const log = makeLogger(logsDir, round.id);
  if (writeLogFile) await writeLock(backupsDir, round.id);

  try {
    const result = await superviseOnce({
      store, state, round, log,
      profileDir, backupsDir, baselineDir, logsDir,
      hostPid, hostLaunchCommand,
      killWaitSeconds, healthPollMs, healthTimeoutSeconds, maxAttempts, backupRetention,
      proc, isHealthy, urlOf, hostExeWhitelist,
    });
    // 安全阀（M10 复盘）：终局失败（exitCode !== 0）→ 归档并清空 requests。
    // 否则宿主已死、用户手动拉起后，watchdog 见残留队列又触发新一轮 kill → "开一次杀一次"。
    if (result && result.exitCode !== 0) {
      try {
        const st = await store.readState();
        if (!st.corrupt && Array.isArray(st.requests) && st.requests.length > 0) {
          st.archivedRequests = st.requests;
          st.archivedRoundId = st.currentRound?.id ?? null;
          st.requests = [];
          await store.writeState(st);
          log(`终局失败 → 已归档并清空队列（${st.archivedRequests.length} 项），防止手动拉起后再次触发`);
        }
      } catch (err) {
        log(`终局失败清理队列异常：${String(err?.message ?? err)}`);
      }
    }
    return result;
  } finally {
    if (writeLogFile) await removeLock(backupsDir, round.id);
  }
}

/**
 * 单轮监督主体（runSupervision 的可测试核心）。
 * 失败路径统一走 recover：回溯恢复 → 重拉 → 再轮询。
 */
async function superviseOnce(ctx) {
  const {
    store, state, round, log,
    profileDir, backupsDir, baselineDir,
    hostPid, hostLaunchCommand,
    killWaitSeconds, healthPollMs, healthTimeoutSeconds, maxAttempts, backupRetention,
    proc, isHealthy, urlOf, hostExeWhitelist,
  } = ctx;

  // ---- 2) 前置安全检查（DESIGN §8）----
  // snapshotDir 传"最近一份既有快照"（本轮快照在检查之后才创建，§6 顺序如此）：
  // 检查目的是确认既有时间链完好可读，首轮无快照时 checks.js 自动跳过并标注。
  const existingChain = await listSnapshots(backupsDir);
  const latestSnapshotDir = existingChain.length > 0 ? existingChain[0].path : undefined;
  log(`开始监督轮次 ${round.id}：安全检查 → 快照 → 结束宿主 → 拉起 → 健康轮询`);
  const checks = await runChecks(profileDir, { snapshotDir: latestSnapshotDir, baselineDir });
  log(`安全检查完成：ok=${checks.ok}，通过 ${checks.passed.length} 项，失败 ${checks.failures.length} 项`);
  if (!checks.ok) {
    // 硬失败：不执行重启，报诊断并 failRound（任务书 a）。
    for (const f of checks.failures) log(`安全检查硬失败：${f.item}（${f.reason}）：${f.detail ?? ''}`);
    const res = await store.failRound({
      attempt: 0,
      snapshotTried: null,
      reason: `安全检查失败：${checks.failures.map((f) => `${f.item}:${f.reason}`).join('; ')}`,
      diffFiles: [],
    });
    log(`轮次 ${round.id} 已标记 failed（安全检查失败，未执行重启）`);
    return { exitCode: 1, outcome: 'checks-failed', round: res.round ?? round, failures: checks.failures };
  }

  // ---- 3) 备份快照（重启前必做，DESIGN §6.3）----
  // 决策：state.js 定稿无 backupPath 专属 setter（beginRound 的 backupPath 亦无写入通道），
  //       禁止改已定稿文件 → snapshot.path 记入轮次 result.backup（completeRound 支持 result），
  //       并同步维护 supervise 局部变量 backupPath 供恢复阶段复用。
  let backupPath = null;
  try {
    const snapshot = await createSnapshot(profileDir, backupsDir);
    backupPath = snapshot.path;
    state.currentRound = { ...state.currentRound, result: { ...(state.currentRound.result ?? {}), backup: snapshot.path } };
    await store.writeState(state);
    log(`快照已创建：${snapshot.path}`);
    // ---- 滚动保留（DESIGN §7）：超出 backupRetention 份数的旧快照清理（基线不动）----
    if (Number.isFinite(Number(backupRetention)) && Number(backupRetention) > 0) {
      try {
        const pruned = await pruneSnapshots(backupsDir, Number(backupRetention));
        if (pruned.removed.length > 0) log(`旧快照清理：删除 ${pruned.removed.length} 份，保留 ${Number(backupRetention)} 份（基线保留）`);
        if (pruned.errors.length > 0) log(`旧快照清理失败 ${pruned.errors.length} 项：${pruned.errors.join('; ')}`);
      } catch (err) {
        log(`旧快照清理异常（不阻断重启）：${String(err?.message ?? err)}`);
      }
    }
  } catch (err) {
    log(`快照创建失败：${String(err?.message ?? err)}`);
    const res = await store.failRound({
      attempt: 0,
      snapshotTried: null,
      reason: `快照创建失败：${String(err?.message ?? err)}`,
      diffFiles: [],
    });
    return { exitCode: 1, outcome: 'snapshot-failed', round: res.round ?? round };
  }

  // ---- 4) 结束宿主（核对目标后才执行，绝不盲目杀进程）----
  if (hostPid == null) {
    log('未提供 hostPid，无法定位目标进程，本轮中止（不盲目杀进程）');
    const res = await store.failRound({
      attempt: 0,
      snapshotTried: backupPath,
      reason: '未提供 hostPid，无法定位目标宿主进程',
      diffFiles: [],
    });
    return { exitCode: 1, outcome: 'no-host-pid', round: res.round ?? round };
  }
  const verify = await verifyHostTarget(proc, hostPid, hostLaunchCommand, hostExeWhitelist);
  if (!verify.ok) {
    log(`目标核对未通过，中止本轮：${verify.reason}`);
    const res = await store.failRound({
      attempt: 0,
      snapshotTried: backupPath,
      reason: `目标进程核对失败：${verify.reason}`,
      diffFiles: [],
    });
    return { exitCode: 1, outcome: 'verify-failed', round: res.round ?? round };
  }
  log(`目标核对通过（pid ${hostPid}），结束宿主进程`);
  try {
    await proc.kill(hostPid);
    log(`已结束宿主进程 ${hostPid}`);
  } catch (err) {
    log(`结束宿主进程失败：${String(err?.message ?? err)}`);
    const res = await store.failRound({
      attempt: 0,
      snapshotTried: backupPath,
      reason: `结束宿主进程失败：${String(err?.message ?? err)}`,
      diffFiles: [],
    });
    return { exitCode: 1, outcome: 'kill-failed', round: res.round ?? round };
  }

  // ---- 5) 等待：killWaitSeconds 后确认宿主已退出（轮询进程是否存在）----
  const waitMs = Math.max(0, Number(killWaitSeconds) || 0) * 1000;
  const exited = await pollUntil(
    async () => (await proc.isRunning(hostPid) ? null : true),
    { intervalMs: Math.min(1000, Math.max(100, healthPollMs)), timeoutMs: waitMs + 10000 },
  );
  if (!exited) {
    log(`等待超时：宿主进程 ${hostPid} 仍未退出（killWaitSeconds=${killWaitSeconds}）`);
    const res = await store.failRound({
      attempt: 0,
      snapshotTried: backupPath,
      reason: `等待宿主退出超时（killWaitSeconds=${killWaitSeconds}）`,
      diffFiles: [],
    });
    return { exitCode: 1, outcome: 'wait-timeout', round: res.round ?? round };
  }
  log(`宿主进程已确认退出（等待 ${killWaitSeconds}s 后拉起）`);
  // armed 标记（M10 第 14 轮教训：必须等宿主确认退出后再写）——
  // 之前写在 kill 前，旧宿主的 watchdog 在"写 armed → 真被杀"的数秒窗口里读到
  // pending+armed，误以为自己是重启后的新宿主 → 提前 completeRound + followup
  // → 随即宿主被杀 → 该 turn 被 interrupted（"任务已停止"）。
  // 改为确认退出后写：此时旧宿主已死，只有新宿主能看到 armed → 走恢复分支。
  try {
    const armedState = await store.readState();
    if (armedState && !armedState.corrupt && armedState.currentRound) {
      armedState.currentRound.armed = true;
      await store.writeState(armedState);
      log('已写入 armed 标记（宿主已退出，供新宿主识别）');
    }
  } catch (err) {
    log(`写入 armed 标记失败（不阻断）：${String(err?.message ?? err)}`);
  }
  // 需求第 5 步："先结束 dsh 进程，等待 20 秒之后启动 dsh"。
  // 原来的 waitMs 只当作"等宿主退出"的轮询超时，一确认退出就立即拉起（缺 20s 等待）；
  // 这里补上真正的 killWaitSeconds 秒等待（M10 逻辑复查发现）。
  if (waitMs > 0) await sleep(waitMs);
  log(`等待 ${killWaitSeconds}s 完成，开始拉起宿主`);

  // ---- 6) 拉起宿主（detached、继承环境；本里程碑用 mock 启动命令替身验证）----
  if (!Array.isArray(hostLaunchCommand) || hostLaunchCommand.length === 0) {
    log('未提供 hostLaunchCommand，无法拉起宿主，本轮中止');
    const res = await store.failRound({
      attempt: 0,
      snapshotTried: backupPath,
      reason: '未提供 hostLaunchCommand，无法拉起宿主',
      diffFiles: [],
    });
    return { exitCode: 1, outcome: 'no-launch-command', round: res.round ?? round };
  }
  let launchedPid = null;
  // 记录本次拉起的计划结果：新宿主内插件在 armed 分支标记 succeeded 后立即通知，
  // 此时监督进程还没来得及调用 finishSuccess；先把 recovered/attempts 写入，通知才能读到准确值。
  try {
    const planState = await store.readState();
    if (planState && !planState.corrupt && planState.currentRound) {
      planState.currentRound.result = {
        ...(planState.currentRound.result ?? {}),
        recovered: false,
        attempts: 0,
        recoveredFrom: null,
      };
      await store.writeState(planState);
    }
  } catch (err) {
    log(`写入首次拉起结果失败（不阻断）：${String(err?.message ?? err)}`);
  }
  try {
    const r = await proc.launch(hostLaunchCommand);
    launchedPid = r?.pid ?? null;
    log(`已拉起宿主：${hostLaunchCommand.join(' ')}${launchedPid ? `（pid ${launchedPid}）` : ''}`);
  } catch (err) {
    log(`拉起宿主失败：${String(err?.message ?? err)}`);
    // 拉起失败也走恢复（首次拉起失败 → 回溯恢复，任务书 d）。
    return recover({
      ctx, store, state, round, log, backupPath,
      reason: `首次拉起失败：${String(err?.message ?? err)}`,
      launchedPid: null,
    });
  }

  // ---- 7) 健康轮询（判定成功 = 状态文件 succeeded + result 含健康信息，或 isHealthy 钩子）----
  const healthOk = await pollHealthy({
    store, round, log,
    healthPollMs, healthTimeoutSeconds, proc, launchedPid, hostPid, isHealthy, urlOf,
  });
  if (healthOk) {
    return finishSuccess({ ctx, store, state, round, log, attempts: 0, recovered: false });
  }

  // ---- 8) 失败恢复（DESIGN §7 时间链回溯 + §10 矩阵）----
  return recover({
    ctx, store, state, round, log, backupPath,
    reason: `健康轮询超时（healthTimeoutSeconds=${healthTimeoutSeconds}）`,
    launchedPid,
  });
}

/**
 * 健康轮询（任务书第 7 点）。
 * 成功 = 状态文件 currentRound.status==='succeeded' 且 result 含新宿主健康信息
 * （由新宿主内插件写入，M4 completeRound 已支持 result 字段）；
 * 或注入的 isHealthy(state, round) 钩子返回 true（供测试/mock）。
 * 超时或宿主进程意外退出 → 返回 false，进入恢复。
 */
async function pollHealthy(o) {
  const { store, round, log, healthPollMs, healthTimeoutSeconds, proc, launchedPid, hostPid, isHealthy, urlOf } = o;
  const timeoutMs = Math.max(0, Number(healthTimeoutSeconds) || 0) * 1000;
  const result = await pollUntil(async () => {
    // 宿主进程意外退出 → 立即失败（不空等超时）。
    // launchedPid == null（Start-Process 拉起拿不到 pid，M10 第 12 轮改最小化启动后）：
    // 不再退回跟踪已死的旧 hostPid（恒 false → 误判 dead）；只看状态文件 healthy 标记。
    if (launchedPid != null && !(await proc.isRunning(launchedPid))) {
      return { dead: true };
    }
    const st = await store.readState();
    if (st.corrupt) return null; // 状态文件瞬时读不出：继续轮询
    const r = st.currentRound;
    // 注入的 isHealthy 钩子（测试/mock 的独立成功信号，先于状态文件路径判定）。
    if (typeof isHealthy === 'function' && isHealthy(st, r)) {
      return { ok: true, state: st, round: r };
    }
    if (r && r.status === 'succeeded' && r.result && typeof r.result === 'object') {
      // 新宿主插件已写 healthy 标记（result 含健康信息）→ 成功。
      const info = JSON.stringify(r.result);
      if (info.includes('healthy') || info.includes('url')) {
        return { ok: true, state: st, round: r };
      }
    }
    return null;
  }, { intervalMs: Math.max(100, Number(healthPollMs) || 0), timeoutMs });
  if (result?.dead) {
    log(`宿主进程意外退出（pid ${launchedPid ?? hostPid}），健康轮询终止`);
    return false;
  }
  if (result?.ok) {
    log(`健康标记出现：轮次 ${result.round.id} succeeded，result=${JSON.stringify(result.round.result)}`);
    return true;
  }
  log(`健康轮询超时（${healthTimeoutSeconds}s 内未出现 succeeded 标记）`);
  return false;
}

/**
 * 失败恢复（DESIGN §7 时间链回溯 + §10 失败矩阵，任务书第 8 点 / d / e）。
 * 依 chooseRecoverySequence 候选序列：restoreSnapshot/restoreBaseline 拷回 →
 * 重新拉起 → 再轮询健康；每次失败 diffSnapshot 记录差异（与相邻快照）+ failRound 诊断；
 * 直到成功或用尽（maxAttempts，默认 3）。全部失败 → failed + 完整诊断 + 退出码 1。
 *
 * @param {object} o { ctx, store, state, round, log, backupPath, reason, launchedPid }
 */
async function recover(o) {
  const { ctx, store, state, round, log, backupPath, reason, launchedPid } = o;
  const {
    profileDir, backupsDir, baselineDir, hostPid, hostLaunchCommand,
    killWaitSeconds, healthPollMs, healthTimeoutSeconds, maxAttempts,
    proc, isHealthy, urlOf, hostExeWhitelist,
  } = ctx;

  // 当前运行中的宿主 pid：首次进入恢复时是 superviseOnce 刚拉起的不健康宿主（launchedPid）；
  // 后续每次恢复尝试拉起后更新为新 pid，供下一次尝试拉起前先杀掉。
  // 不杀直接 launch 会触发 Electron 单实例锁：新进程只聚焦旧窗口，磁盘上还原的配置不生效，
  // 健康标记始终不出现，回退必失败（2026-12-26 回退测试实测复现）。
  let currentPid = launchedPid ?? null;

  log(`进入恢复流程：${reason}`);
  // 触发事件先记入 failures（DESIGN §5.2：failures = 每次恢复尝试的诊断摘要；
  // 首次拉起失败/健康超时都是恢复的触发事件，留档供事后分析）。
  await store.failRound({
    attempt: 0,
    snapshotTried: backupPath,
    reason: `进入恢复：${reason}`,
    diffFiles: [],
  }, { terminal: false });
  const sequence = await chooseRecoverySequence(backupsDir, baselineDir, { maxAttempts });
  log(`回溯恢复序列（${sequence.length} 个候选）：${sequence.map((c) => `${c.kind}:${c.label}`).join(' → ') || '(空)'}`);

  // 快照链（时间倒序：最新在前），供差异诊断"与相邻快照对比"（DESIGN §7.5）。
  const chain = await listSnapshots(backupsDir);
  let prevForDiff = null;

  for (let i = 0; i < sequence.length; i++) {
    const attempt = i + 1;
    const candidate = sequence[i];
    log(`恢复尝试 ${attempt}/${sequence.length}：恢复 ${candidate.kind}（${candidate.label}）`);

    // ---- 回拷（restoreSnapshot / restoreBaseline）----
    let restored;
    if (candidate.kind === 'snapshot') {
      restored = await restoreSnapshot(candidate.path, profileDir, { backupDir: backupsDir });
      // 差异诊断：该快照相对其相邻（更旧一份）快照的变更文件清单。
      const idx = chain.findIndex((c) => c.path === candidate.path);
      if (idx !== -1 && idx < chain.length - 1) {
        try {
          const d = await diffSnapshot(chain[idx], chain[idx + 1]);
          log(`差异诊断（相对相邻快照）：${d.changed.join(', ') || '(无变化)'}`);
          prevForDiff = { path: candidate.path, changed: d.changed };
        } catch (err) {
          log(`差异诊断失败：${String(err?.message ?? err)}`);
        }
      }
    } else {
      restored = await restoreBaseline(candidate.path, profileDir, { backupDir: backupsDir });
    }
    if (!restored.ok) {
      log(`恢复回拷失败：${(restored.errors ?? []).join('; ')}`);
      const res = await store.failRound({
        attempt,
        snapshotTried: candidate.path,
        reason: `${candidate.kind} 回拷失败：${(restored.errors ?? []).join('; ')}`,
        diffFiles: prevForDiff?.changed ?? [],
      }, { terminal: false });
      // 回拷失败为终局：置 failed 终结态，避免轮次卡在 pending。
      await store.failRound({
        attempt,
        snapshotTried: candidate.path,
        reason: `${candidate.kind} 回拷失败，恢复终止`,
        diffFiles: [],
      }, { terminal: true });
      return { exitCode: 1, outcome: 'recover-copy-failed', round: res.round ?? round };
    }
    log(`回拷完成：${restored.restoredFiles.join(', ')}`);

    // ---- 重新拉起：先杀掉当前运行的不健康宿主，再拉起（否则 Electron 单实例锁聚焦旧窗口，还原配置不生效）----
    if (currentPid != null) {
      try {
        await proc.kill(currentPid);
        log(`恢复前已结束不健康宿主 pid ${currentPid}`);
      } catch (err) {
        log(`恢复前结束不健康宿主 pid ${currentPid} 失败：${String(err?.message ?? err)}，继续尝试拉起`);
      }
      const exited = await pollUntil(
        async () => (await proc.isRunning(currentPid) ? null : true),
        { intervalMs: Math.min(1000, Math.max(100, healthPollMs)), timeoutMs: (Number(killWaitSeconds) || 0) * 1000 + 10000 },
      );
      if (!exited) log(`恢复前等待 pid ${currentPid} 退出超时，仍尝试拉起`);
    }

    // ---- 重新拉起 ----
    let newPid = null;
    // 同首次拉起：先把本次恢复尝试的候选写进 result，供新宿主 armed 分支通知时读取「回退版本」。
    try {
      const planState = await store.readState();
      if (planState && !planState.corrupt && planState.currentRound) {
        planState.currentRound.result = {
          ...(planState.currentRound.result ?? {}),
          recovered: true,
          attempts: attempt,
          recoveredFrom: {
            kind: candidate.kind,
            label: candidate.kind === 'baseline'
              ? 'baseline-healthy'
              : (basename(candidate.path) || candidate.label || '未知'),
            path: candidate.path,
          },
        };
        await store.writeState(planState);
      }
    } catch (err) {
      log(`写入恢复尝试结果失败（不阻断）：${String(err?.message ?? err)}`);
    }
    try {
      const r = await proc.launch(hostLaunchCommand);
      newPid = r?.pid ?? null;
      currentPid = newPid; // 记下新宿主，供下一次恢复尝试拉起前先杀掉
      log(`已重新拉起宿主：${hostLaunchCommand.join(' ')}${newPid ? `（pid ${newPid}）` : ''}`);
    } catch (err) {
      log(`重新拉起失败：${String(err?.message ?? err)}`);
      const res = await store.failRound({
        attempt,
        snapshotTried: candidate.path,
        reason: `恢复后重新拉起失败：${String(err?.message ?? err)}`,
        diffFiles: prevForDiff?.changed ?? [],
      }, { terminal: false });
      // 链未用尽时换下一份候选继续；用尽则整体失败。
      if (i < sequence.length - 1) continue;
      // 末次拉起失败为终局：置 failed 终结态。
      await store.failRound({
        attempt,
        snapshotTried: candidate.path,
        reason: `恢复后重新拉起失败，恢复终止`,
        diffFiles: [],
      }, { terminal: true });
      return { exitCode: 1, outcome: 'recover-launch-failed', round: res.round ?? round };
    }

    // ---- 再轮询健康 ----
    const healthOk = await pollHealthy({
      store, round, log,
      healthPollMs, healthTimeoutSeconds, proc, launchedPid: newPid, hostPid, isHealthy, urlOf,
    });
    if (healthOk) {
      return finishSuccess({
        ctx, store, state, round, log, attempts: attempt, recovered: true,
        recoveredFrom: {
          kind: candidate.kind,
          label: candidate.kind === 'baseline'
            ? 'baseline-healthy'
            : (basename(candidate.path) || candidate.label || '未知'),
          path: candidate.path,
        },
      });
    }
    // 本次恢复失败：记录差异 + failRound 诊断，换更旧一份（DESIGN §7 第 3 步）。
    const res = await store.failRound({
      attempt,
      snapshotTried: candidate.path,
      reason: `恢复后健康轮询仍失败（healthTimeoutSeconds=${healthTimeoutSeconds}）`,
      diffFiles: prevForDiff?.changed ?? [],
    }, { terminal: false });
    log(`恢复尝试 ${attempt} 失败，已记录诊断（failures ${res.round?.failures?.length ?? 0} 项），换更旧候选`);
  }

  // ---- 全部恢复尝试失败（任务书 e）----
  log(`恢复序列用尽（maxAttempts=${maxAttempts}），轮次 ${round.id} 标记 failed，保留现场供人工分析`);
  // 恢复耗尽才置终结态（terminal:true）：此前各次诊断均为 terminal:false，轮次保持 pending，
  // 避免 watchdog 在恢复进行中读到"终结 + 队列未清"而再次触发新一轮重启。
  await store.failRound({
    attempt: sequence.length,
    snapshotTried: null,
    reason: `恢复序列用尽（maxAttempts=${maxAttempts}）`,
    diffFiles: [],
  }, { terminal: true });
  const finalRound = (await store.readState()).currentRound ?? round;
  return { exitCode: 1, outcome: 'recovery-exhausted', round: finalRound };
}

/**
 * 成功收尾（任务书第 9 点）：completeRound({ url?, recovered?, attempts })。
 * M7 通知由宿主侧完成（本进程只标记状态）。
 */
async function finishSuccess(o) {
  const { ctx, store, state, round, log, attempts, recovered, recoveredFrom } = o;
  const { urlOf } = ctx;
  const result = {};
  if (typeof urlOf === 'function') {
    try {
      const st = await store.readState();
      const u = urlOf(st);
      if (u) result.url = u;
    } catch {
      /* URL 提取失败不阻断成功标记 */
    }
  }
  result.recovered = recovered;
  result.attempts = attempts;
  if (recoveredFrom !== undefined) result.recoveredFrom = recoveredFrom;
  const res = await store.completeRound(result);
  if (res.ok) {
    log(`轮次 ${round.id} 标记 succeeded（attempts=${attempts}，recovered=${recovered}）`);
    return { exitCode: 0, outcome: 'succeeded', round: res.round };
  }
  // completeRound 幂等返回 already:true 等情况：如实回报。
  log(`completeRound 返回：${JSON.stringify(res)}`);
  return { exitCode: 0, outcome: 'succeeded', round: res.round ?? round };
}

// ---------------------------------------------------------------------------
// 生产入口（CLI）
// ---------------------------------------------------------------------------

/**
 * CLI 入口：解析参数 → runSupervision → 按退出码契约退出。
 * @param {string[]} [argv] process.argv.slice(2)
 * @returns {Promise<number>} 进程退出码
 */
export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (argv.includes(SELFTEST_FLAG)) {
    // 自测形态：任务书交付要求（mock 进程替身，不碰真实宿主）。
    return runSelfTest(args);
  }
  const stateFilePath = resolveStatePath(args);
  const { backupsDir, baselineDir, logsDir } = deriveDirs(stateFilePath, args.backupsDir);
  const result = await runSupervision({
    stateFilePath,
    profileDir: args.profileDir ?? '',
    backupsDir,
    baselineDir,
    logsDir,
    hostPid: args.hostPid,
    hostLaunchCommand: args.hostLaunchCommand,
    killWaitSeconds: args.killWaitSeconds ?? DEFAULTS.killWaitSeconds,
    healthPollMs: args.healthPollMs ?? DEFAULTS.healthPollMs,
    healthTimeoutSeconds: args.healthTimeoutSeconds ?? DEFAULTS.healthTimeoutSeconds,
    maxAttempts: args.maxAttempts ?? DEFAULTS.maxAttempts,
    hostExeWhitelist: args.hostExeWhitelist,
  });
  return result.exitCode;
}

/** 仅当直接执行本文件时启动 CLI（被 import 时不触发）。 */
const invokedDirectly = (() => {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return pathToFileURL(argv1).href === import.meta.url;
  } catch {
    return false;
  }
})();
if (invokedDirectly) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(`${LOG_PREFIX} 未捕获异常：${String(err?.stack ?? err)}`);
      process.exit(1);
    },
  );
}

// ---------------------------------------------------------------------------
// 自测（mock 进程驱动器，任务书交付必做）
// ---------------------------------------------------------------------------

/**
 * 创建 mock 进程驱动器（可编程替身，不碰任何真实进程）。
 * opts：{ failLaunches: number（前 N 次 launch 抛错，模拟拉起失败）,
 *         killFails: boolean（kill 抛错） }。
 * @param {object} [opts]
 * @returns {object} proc 驱动器 + 场景控制句柄（registerHost/killManually）
 */
export function createMockProcDriver(opts = {}) {
  const { failLaunches = 0, killFails = false } = opts;
  const state = {
    launched: [], // 每次成功 launch 的记录
    kills: [],
    alive: new Map(), // pid → { cmdline, exePath }
    seq: 0,
  };

  const driver = {
    /** 登记一个"活着的"目标进程（hostPid 在监督开始前已存在）。 */
    registerHost(pid, cmdline, exePath) {
      state.alive.set(pid, { cmdline, exePath });
    },
    async kill(pid) {
      state.kills.push(pid);
      if (killFails) throw new Error('mock: kill 失败（模拟）');
      state.alive.delete(pid);
    },
    async launch(command) {
      state.seq += 1;
      if (state.seq <= failLaunches) {
        throw new Error(`mock: 第 ${state.seq} 次拉起失败（模拟）`);
      }
      const pid = 200000 + state.seq;
      state.launched.push({ pid, command, at: new Date().toISOString() });
      state.alive.set(pid, { cmdline: command.join(' '), exePath: command[0] });
      return { pid };
    },
    async isRunning(pid) {
      return state.alive.has(pid);
    },
    async getExePath(pid) {
      return state.alive.get(pid)?.exePath ?? null;
    },
    async getCmdline(pid) {
      return state.alive.get(pid)?.cmdline ?? '';
    },
    /** 场景控制：手动把某 pid 标记为死亡（模拟"宿主进程意外退出"）。 */
    killManually(pid) {
      state.alive.delete(pid);
    },
  };
  // 暴露计数句柄（自测断言用；数组引用共享，push 实时可见）。
  driver.kills = state.kills;
  driver.launched = state.launched;
  return driver;
}

/**
 * 自测入口（--selftest）：内置 6 个用例（任务书交付必做 a-f），
 * 全部用 mock 进程替身，不接触真实宿主。
 * 夹具目录：未显式传 --state 时用系统临时目录（绝不复用真实 profile 目录）。
 * @param {object} args parseArgs 结果（可覆盖 stateFilePath/profileDir/backupsDir/baselineDir）
 * @returns {Promise<number>} 0=全部通过；1=有用例失败
 */
export async function runSelfTest(args = {}) {
  // 夹具目录：优先显式参数；否则用系统临时目录（隔离，绝不误写真实 profile）。
  const baseDir = args.stateFilePath
    ? args.stateFilePath.replace(/[\\/]state\.json$/i, '')
    : mkdtempSync(join(tmpdir(), 'supervise-selftest-'));
  const profileDir = args.profileDir ?? baseDir;
  const backupsDir = args.backupsDir ?? join(baseDir, 'backups');
  const baselineDir = args.baselineDir ?? join(backupsDir, 'baseline-healthy');
  const logsDir = join(baseDir, 'logs');
  const stateFilePath = args.stateFilePath ?? join(baseDir, 'state.json');
  const isTemp = !args.stateFilePath;

  const results = [];
  const record = (name, ok, detail) => {
    results.push({ name, ok, detail });
    console.log(`${LOG_PREFIX} 自测用例 ${ok ? 'PASS' : 'FAIL'}：${name}${detail ? ` —— ${detail}` : ''}`);
  };

  // ---- 公共夹具：profile 三件套 + 健康基线 ----
  // package.json 必须是合法 JSON（安全检查硬项）；两份 YAML 用注释行（合法空文档）。
  mkdirSync(profileDir, { recursive: true });
  mkdirSync(baselineDir, { recursive: true });
  writeFileSync(join(profileDir, 'cordis.yml'), '# cordis.yml\n', 'utf8');
  writeFileSync(join(profileDir, 'cordis.patch.yml'), '# cordis.patch.yml\n', 'utf8');
  writeFileSync(join(profileDir, 'package.json'), '{}\n', 'utf8');
  for (const name of ['cordis.yml', 'cordis.patch.yml', 'package.json']) {
    writeFileSync(join(baselineDir, name), `# baseline ${name}\n`, 'utf8');
  }
  writeFileSync(join(baselineDir, 'manifest.json'),
    JSON.stringify({ createdAt: new Date().toISOString(), files: ['cordis.yml', 'cordis.patch.yml', 'package.json'] }),
    'utf8');

  /** 写一轮 pending 状态。 */
  async function writeRound(id) {
    const store = new StateStore({ filePath: stateFilePath });
    await store.writeState({
      version: 1,
      requests: [],
      currentRound: {
        id, status: 'pending', startedAt: new Date().toISOString(),
        attempts: 0, backupPath: null, failures: [], notifyDone: false,
      },
      healthyBaseline: null,
    });
  }

  const HOST_PID = 4242;
  const LAUNCH = ['mock-host.exe', '--profile', profileDir];

  // ---- a) 安全检查失败 → 不执行重启、failRound、退出码非 0 ----
  {
    await writeRound('round-a');
    // 硬失败用 BOM（不依赖 YAML 解析器可用性：BOM 检测是硬检查，解析器不可用时 YAML 项会降级为"未验证"）。
    writeFileSync(join(profileDir, 'cordis.yml'),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# cordis.yml\n')]));
    const mock = createMockProcDriver();
    mock.registerHost(HOST_PID, LAUNCH.join(' '), LAUNCH[0]);
    const r = await runSupervision({
      stateFilePath, profileDir, backupsDir, baselineDir, logsDir,
      hostPid: HOST_PID, hostLaunchCommand: LAUNCH,
      killWaitSeconds: 0, healthPollMs: 20, healthTimeoutSeconds: 1, maxAttempts: 1,
      proc: mock, isHealthy: () => false, writeLogFile: false,
    });
    const st = await new StateStore({ filePath: stateFilePath }).readState();
    record('a) 安全检查失败→不重启/failRound/退出码非0',
      r.exitCode !== 0 && st.currentRound?.status === 'failed' && r.outcome === 'checks-failed',
      `exitCode=${r.exitCode}, outcome=${r.outcome}, status=${st.currentRound?.status}`);
    writeFileSync(join(profileDir, 'cordis.yml'), '# cordis.yml\n', 'utf8');
  }

  // ---- b) 快照创建成功 → 记入轮次 ----
  {
    await writeRound('round-b');
    const mock = createMockProcDriver();
    mock.registerHost(HOST_PID, LAUNCH.join(' '), LAUNCH[0]);
    // 本用例验证"安全检查+快照"两步：不传 hostPid，kill 阶段前中止，
    // 快照结果应已记入轮次 result.backup。
    const r = await runSupervision({
      stateFilePath, profileDir, backupsDir, baselineDir, logsDir,
      hostLaunchCommand: LAUNCH,
      killWaitSeconds: 0, healthPollMs: 20, healthTimeoutSeconds: 1, maxAttempts: 1,
      proc: mock, isHealthy: () => false, writeLogFile: false,
    });
    const st = await new StateStore({ filePath: stateFilePath }).readState();
    const backup = st.currentRound?.result?.backup;
    record('b) 快照创建成功→记入轮次',
      !!backup && /snapshot-/.test(backup) && r.outcome === 'no-host-pid',
      `backup=${backup}, outcome=${r.outcome}`);
  }

  // ---- c) 杀→等→拉起→健康轮询成功路径 → 轮次 succeeded ----
  {
    await writeRound('round-c');
    const mock = createMockProcDriver();
    mock.registerHost(HOST_PID, LAUNCH.join(' '), LAUNCH[0]);
    // 模拟"新宿主内插件写 healthy 标记"：首次拉起成功后 isHealthy 返回 true。
    const isHealthy = () => mock.launched.length >= 1;
    const r = await runSupervision({
      stateFilePath, profileDir, backupsDir, baselineDir, logsDir,
      hostPid: HOST_PID, hostLaunchCommand: LAUNCH,
      killWaitSeconds: 0, healthPollMs: 20, healthTimeoutSeconds: 2, maxAttempts: 1,
      proc: mock, isHealthy, writeLogFile: false,
    });
    const st = await new StateStore({ filePath: stateFilePath }).readState();
    record('c) 杀→等→拉起→健康成功→succeeded',
      r.exitCode === 0 && st.currentRound?.status === 'succeeded'
        && mock.kills.length === 1 && mock.launched.length === 1,
      `exitCode=${r.exitCode}, outcome=${r.outcome}, status=${st.currentRound?.status}, kills=${mock.kills.length}, launches=${mock.launched.length}`);
  }

  // ---- d) 首次拉起失败 → 回溯第一份快照恢复 → 再拉起成功 ----
  {
    await writeRound('round-d');
    const mock = createMockProcDriver({ failLaunches: 1 }); // 首次拉起失败，恢复后成功
    mock.registerHost(HOST_PID, LAUNCH.join(' '), LAUNCH[0]);
    const isHealthy = () => mock.launched.length >= 1;
    const r = await runSupervision({
      stateFilePath, profileDir, backupsDir, baselineDir, logsDir,
      hostPid: HOST_PID, hostLaunchCommand: LAUNCH,
      killWaitSeconds: 0, healthPollMs: 20, healthTimeoutSeconds: 1, maxAttempts: 3,
      proc: mock, isHealthy, writeLogFile: false,
    });
    const st = await new StateStore({ filePath: stateFilePath }).readState();
    const failures = st.currentRound?.failures ?? [];
    record('d) 首次拉起失败→回溯快照恢复→再拉起成功',
      r.exitCode === 0 && st.currentRound?.status === 'succeeded' && failures.length >= 1
        && mock.launched.length >= 1 && failures[0]?.snapshotTried != null,
      `exitCode=${r.exitCode}, outcome=${r.outcome}, status=${st.currentRound?.status}, failures=${failures.length}, launches=${mock.launched.length}, snapshotTried=${failures[0]?.snapshotTried}`);
  }

  // ---- e) 全部恢复尝试失败 → failed + 诊断 ----
  {
    await writeRound('round-e');
    const mock = createMockProcDriver({ failLaunches: 99 }); // 所有拉起都失败
    mock.registerHost(HOST_PID, LAUNCH.join(' '), LAUNCH[0]);
    const r = await runSupervision({
      stateFilePath, profileDir, backupsDir, baselineDir, logsDir,
      hostPid: HOST_PID, hostLaunchCommand: LAUNCH,
      killWaitSeconds: 0, healthPollMs: 20, healthTimeoutSeconds: 1, maxAttempts: 2,
      proc: mock, isHealthy: () => false, writeLogFile: false,
    });
    const st = await new StateStore({ filePath: stateFilePath }).readState();
    const failures = st.currentRound?.failures ?? [];
    record('e) 全部恢复失败→failed+诊断',
      r.exitCode !== 0 && st.currentRound?.status === 'failed' && failures.length >= 1
        && failures[0]?.snapshotTried != null,
      `exitCode=${r.exitCode}, outcome=${r.outcome}, status=${st.currentRound?.status}, failures=${failures.length}, snapshotTried=${failures[0]?.snapshotTried}`);
  }

  // ---- f) 已有 succeeded 轮次 → 幂等退出 ----
  {
    await writeRound('round-f');
    // 直接把轮次写成 succeeded（模拟上一轮已完成）。
    const store = new StateStore({ filePath: stateFilePath });
    const st = await store.readState();
    st.currentRound.status = 'succeeded';
    st.currentRound.result = { healthy: true };
    await store.writeState(st);
    const mock = createMockProcDriver();
    const r = await runSupervision({
      stateFilePath, profileDir, backupsDir, baselineDir, logsDir,
      hostPid: HOST_PID, hostLaunchCommand: LAUNCH,
      killWaitSeconds: 0, healthPollMs: 20, healthTimeoutSeconds: 1, maxAttempts: 1,
      proc: mock, isHealthy: () => false, writeLogFile: false,
    });
    record('f) 已有 succeeded 轮次→幂等退出',
      r.exitCode === 0 && r.outcome === 'already-terminal'
        && mock.kills.length === 0 && mock.launched.length === 0,
      `exitCode=${r.exitCode}, outcome=${r.outcome}, kills=${mock.kills.length}, launches=${mock.launched.length}`);
  }

  const failed = results.filter((x) => !x.ok);
  console.log(`${LOG_PREFIX} 自测汇总：${results.length - failed.length}/${results.length} 通过`);

  // 清理临时夹具（仅本用例创建的临时目录；显式 --state 时不动现场）。
  if (isTemp) {
    try {
      rmSyncRecursive(baseDir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响自测结论 */
    }
  }
  return failed.length === 0 ? 0 : 1;
}
