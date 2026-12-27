/**
 * 自动重启守护（@local/auto-restart-guard）—— Host 插件入口（M4：全局工具注册 + watchdog 触发判定）。
 *
 * 本里程碑职责（IMPLEMENTATION §3.6、DESIGN §2 步骤 1/2/3、§6.1）：
 *   1) 注册全局工具 auto_restart_enqueue（enqueue / cancel），所有会话可见；
 *   2) watchdog 轮询：队列非空 且 无正在跑 turn 的会话 且 当前无进行中的轮次 → 触发 onTrigger。
 *
 * 关键事实（均已从宿主源码核实，非臆造）：
 *   - ctx.tools.register(definition) 注册全局工具；
 *     handler 签名为 execute(args, exec)（@deepseek-ai/dsh-tools/src/contracts.ts ToolDefinition）。
 *   - 调用方会话身份：exec.agent.id（ToolExecutionInput.agent 由 agent loop 设置；
 *     @deepseek-ai/dsh-agent/src/types.ts Agent.id 即 SessionId）。
 *     回退：ctx.agents.currentInitiator()?.id（dsh-agent/src/index.ts）。
 *   - 忙判定：ctx.agents.list() 拿 live agents，turnBoundaryOf(agent.session)
 *     返回 TurnBoundaryProjection（dsh-agent/src/types.ts），其中 openTurnStartSeq
 *     非 null = 有进行中 turn；保守回退 agent.status === 'running'
 *     （dsh-agent/src/runtime-types.ts AgentStatus = 'idle' | 'running'）。
 *   - 定时器：ctx.interval(callback, ms)（cordis-plugin-timer），内部即 ctx.effect 注册，
 *     返回的 disposer 清除 interval；本插件再包一层 ctx.effect 保证卸载清理。
 *
 * 约束：零第三方依赖、纯 ESM、UTF-8 无 BOM；只改本文件。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import z from '@deepseek-ai/schemastery';
import { buildSupervisorArgs, defaultHostExecutable, deriveDirs } from './bin/supervise.js';
import { registerScheduleNotify, sendOnce } from './lib/notify.js';
import { ensureRescueDeployed, TASK_NAME } from './lib/rescue-deploy.js';
import { StateStore } from './lib/state.js';

/** 必填服务：全局工具注册依赖 tools 服务，watchdog 轮询依赖 timer 服务（DESIGN §4/§6）。 */
export const inject = ['tools', 'timer'];

/**
 * 检查是否有活跃的 supervise 进程在跑（跨进程防并发触发）。
 * supervise 启动时写 <backupsDir>/state.lock（{ roundId, pid }）；锁存在且 pid 存活 → 视为活跃。
 * watchdog 触发新一轮前检查：有活跃锁则跳过，避免多个宿主进程的 watchdog 各自触发、
 * 与进行中的 supervise 并发，导致反复重启级联（2026-12-26 实测复现）。
 * @param {string} backupsDir
 * @returns {boolean}
 */
function supervisorActive(backupsDir) {
  if (!backupsDir) return false;
  const lockPath = join(backupsDir, 'state.lock');
  if (!existsSync(lockPath)) return false;
  try {
    const info = JSON.parse(readFileSync(lockPath, 'utf8'));
    const pid = Number(info?.pid);
    if (!Number.isFinite(pid) || pid <= 0) return false;
    if (process.platform === 'win32') {
      const r = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'],
        { encoding: 'utf8', windowsHide: true });
      return String(r.stdout ?? '').includes(`"${pid}"`);
    }
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code === 'EPERM'; // 存在但无权限杀 = 存活
    }
  } catch {
    return false; // 锁损坏/不可读：不视为活跃，交由 state 轮次状态主判据
  }
}

/** 默认轮询周期（DESIGN §11 healthPollMs，毫秒）。 */
const DEFAULT_HEALTH_POLL_MS = 2000;
/** 默认 watchdog 轮询周期（毫秒）。 */
const DEFAULT_WATCHDOG_POLL_MS = 2000;

/**
 * DSH 设置页配置 schema（M-B 设置暴露）。
 * 全部字段标 `.volatile()`：宿主 settings 表单据此自动生成、改后无需重载插件即可生效；
 * `.volatile()` 字段在 apply 收到的 config 里是 Volatile 引用（带 `.get()`），读取时需解包。
 */
export const Config = z.object({
  healthPollMs: z.number().min(100).max(60000).step(100).default(DEFAULT_HEALTH_POLL_MS)
    .description('监督进程健康检查间隔（毫秒）').volatile(),
  watchdogPollMs: z.number().min(100).max(60000).step(100).default(DEFAULT_WATCHDOG_POLL_MS)
    .description('守护轮询间隔（毫秒；检查排队重启请求）').volatile(),
  killWaitSeconds: z.number().min(0).max(600).step(1).default(20)
    .description('结束宿主后等待（秒）').volatile(),
  maxAttempts: z.number().min(1).max(20).step(1).default(3)
    .description('恢复尝试上限').volatile(),
  healthTimeoutSeconds: z.number().min(5).max(600).step(1).default(60)
    .description('健康检查超时（秒）').volatile(),
  backupRetention: z.number().min(1).max(200).step(1).default(10)
    .description('快照保留份数').volatile(),
  rescueDeployDir: z.string().default(join(homedir(), 'Desktop', 'DSH救援'))
    .description('救援脚本部署目录').volatile(),
  backupIntervalHours: z.number().min(1).max(24).step(1).default(1)
    .description('定时备份间隔（小时；自动重新注册 DSHRescueAuto）').volatile(),
  notifyDetail: z.union([z.const('full'), z.const('brief'), z.const('minimal')]).default('full')
    .description('重启通知详细程度（full=详细，brief=简要，minimal=仅「已重启」）').volatile(),
});

/**
 * 解包 Volatile 引用（DSH 0.1.7+ 的 volatile 字段在 validate 后变成带 `.get()` 的引用）。
 * 非引用原样返回；解包失败返回 null，由调用方回退默认值。
 */
function unwrapVolatile(value) {
  if (value != null && typeof value === 'object' && typeof value.get === 'function') {
    try { return value.get(); } catch { return null; }
  }
  return value;
}

/** 读取一个 volatile 配置项，无效值回退默认。 */
function cfgNum(config, key, fallback) {
  const v = unwrapVolatile(config?.[key]);
  return Number.isFinite(v) ? v : fallback;
}

/** 读取一个字符串配置项，无效值回退默认。 */
function cfgStr(config, key, fallback) {
  const v = unwrapVolatile(config?.[key]);
  return typeof v === 'string' && v !== '' ? v : fallback;
}

/** 备份间隔归一化到 1–24 的整数小时。 */
function normalizeBackupIntervalHours(config) {
  const n = Math.round(cfgNum(config, 'backupIntervalHours', 1));
  return Math.min(24, Math.max(1, n));
}

/** 统计时间链快照目录数（不含 baseline-healthy 与 tmp-restore）。 */
function countGuardSnapshots(backupsDir) {
  try {
    return readdirSync(backupsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith('snapshot-')).length;
  } catch {
    return 0;
  }
}

let nextBackupRunCache = { at: 0, value: null };

/** 读取 DSHRescueAuto 的下次运行时间（只读；缓存 10 秒避免频繁起 PowerShell）。 */
function getNextScheduledBackupRun() {
  const now = Date.now();
  if (now - nextBackupRunCache.at < 10000) return nextBackupRunCache.value;
  let value = null;
  if (process.platform === 'win32') {
    try {
      const ps = `$i=Get-ScheduledTaskInfo -TaskName '${TASK_NAME}' -ErrorAction SilentlyContinue; if($i -and $i.NextRunTime){$i.NextRunTime.ToUniversalTime().ToString('o')}`;
      const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true });
      if (r.status === 0) {
        const s = String(r.stdout ?? '').trim();
        if (s) value = s;
      }
    } catch {
      value = null;
    }
  }
  nextBackupRunCache = { at: now, value };
  return value;
}

/** 设置页只读运行状态快照（不含 sessionId / 路径等敏感细节）。 */
async function buildGuardStatusSnapshot(state, config) {
  const generatedAt = new Date().toISOString();
  const { backupsDir } = deriveDirs(state.filePath);
  const backup = {
    intervalHours: normalizeBackupIntervalHours(config),
    nextRunAt: getNextScheduledBackupRun(),
  };
  let snap;
  try {
    snap = await state.readState();
  } catch {
    snap = null;
  }
  if (!snap || snap.corrupt) {
    return {
      generatedAt, corrupt: true, queueCount: 0, round: null,
      snapshotCount: countGuardSnapshots(backupsDir),
      supervisorRunning: supervisorActive(backupsDir),
      backup,
    };
  }
  const r = snap.currentRound && typeof snap.currentRound === 'object' ? snap.currentRound : null;
  const result = r && r.result && typeof r.result === 'object' ? r.result : {};
  const from = result.recoveredFrom && typeof result.recoveredFrom === 'object'
    ? {
      kind: result.recoveredFrom.kind === 'baseline' ? 'baseline' : 'snapshot',
      label: typeof result.recoveredFrom.label === 'string' ? result.recoveredFrom.label : '',
    }
    : null;
  return {
    generatedAt,
    corrupt: false,
    queueCount: Array.isArray(snap.requests) ? snap.requests.length : 0,
    round: r ? {
      id: typeof r.id === 'string' ? r.id : '',
      status: typeof r.status === 'string' ? r.status : 'unknown',
      startedAt: typeof r.startedAt === 'string' ? r.startedAt : null,
      completedAt: typeof r.completedAt === 'string' ? r.completedAt : null,
      recovered: result.recovered === true,
      attempts: Number.isFinite(result.attempts) ? result.attempts : null,
      recoveredFrom: from,
    } : null,
    snapshotCount: countGuardSnapshots(backupsDir),
    supervisorRunning: supervisorActive(backupsDir),
    backup,
  };
}

/** 轮次"已终结"状态：只有这些状态允许 watchdog 开启新一轮（DESIGN §6.1）。 */
const ENDED_ROUND_STATUSES = ['succeeded', 'failed'];

/** 工具输出里 outcome 的全部合法取值（render 按此映射中文文本）。 */
const OUTCOMES = [
  'enqueued',
  'deduped',
  'cancelled',
  'not-queued',
  'round-in-progress',
  'corrupt',
  'no-session',
  'error',
];

/**
 * onTrigger 注入点（DESIGN §6.1 触发入口）。
 * 默认实现：beginRound 开一轮 → 用 M6 buildSupervisorArgs/deriveDirs 构造监督进程
 * 命令并 detached spawn（真实重启流程）。可注入替换：
 *   - setOnTrigger(fn)：测试/宿主侧替代实现；
 *   - config.onTrigger 若为函数也会生效（cordis.yml 数据配置无法携带函数，仅扩展通道）；
 *   - spawnOverride（模块级，测试注入 spawn 替身）。
 * 真实接线说明（IMPLEMENTATION §5.3 打开项 3 / DESIGN §6.5）：
 *   - 监督进程用 ELECTRON_RUN_AS_NODE=1 + DeepSeek Harness.exe supervise.js 形态；
 *     该形态在真实环境未实测，dryrun（M8）与真实重启（M10）验证。
 *   - 本默认实现只管"拉起监督进程"，不杀宿主（杀→等→拉起→轮询都在监督进程内）。
 */
let onTrigger = defaultOnTrigger;

/** 替换触发入口（M6 / 测试用）；非函数忽略。 */
export function setOnTrigger(fn) {
  if (typeof fn === 'function') onTrigger = fn;
}

/** 测试注入：替换 spawn 实现（返回 { pid, unref() } 即可）。 */
export function setSpawnOverride(fn) {
  if (typeof fn === 'function') spawnOverride = fn;
}
let spawnOverride = null;

/**
 * 解析宿主启动命令（用户拍板：插件自记录 hostPid + 启动命令）。
 * 优先级：config.hostLaunchCommand > [defaultHostExecutable()]。
 * 关键教训（M10 实测）：插件进程拿不到 DSH_NODE_EXECUTABLE，早期实现因此得到空数组，
 * 重启在"未提供 hostLaunchCommand"处中止；现统一用 defaultHostExecutable()（env→execPath→兜底）。
 * @param {object} [config] 插件配置
 * @returns {string[]} 启动命令（非空）
 */
export function resolveHostLaunchCommand(config = {}) {
  if (Array.isArray(config?.hostLaunchCommand) && config.hostLaunchCommand.length > 0) {
    return config.hostLaunchCommand;
  }
  return [defaultHostExecutable()];
}

/**
 * 默认触发实现：开一轮 → detached spawn 监督进程（M6 接线；DESIGN §6.5）。
 *
 * 宿主参数（用户拍板：插件自记录当前宿主 pid+命令行）：
 *   - hostPid：默认取 process.ppid —— 插件运行在宿主根进程（Electron 主进程，裸
 *     DeepSeek Harness.exe）的子进程（desktop-host/其后代）里，ppid 即宿主根 pid。
 *     config.hostPid 可覆盖。
 *   - hostLaunchCommand：见 resolveHostLaunchCommand（config 覆盖 / 默认 exe）。
 * 监督进程会核对目标命令行/白名单后才杀（M6 verifyHostTarget），双重防护。
 */
async function defaultOnTrigger(ctx, state, config = {}) {
  const res = await state.beginRound();
  if (res.corrupt) {
    console.warn('[auto-restart-guard] 状态文件损坏，放弃本轮触发，请人工检查');
    return;
  }
  if (!res.ok) {
    // 理论上 watchdog 已检查过轮次，这里双保险（并发窗口）。
    console.warn(`[auto-restart-guard] 已有轮次进行中（${res.reason}），跳过触发`);
    return;
  }
  const roundId = res.round?.id;
  console.log(`[auto-restart-guard] watchdog 触发新轮次：${roundId}`);
  try {
    const stateFilePath = state.filePath;
    const { backupsDir, baselineDir, logsDir } = deriveDirs(stateFilePath);
    // profileDir：从状态文件路径反推（state.json 位于 <profileDir>/auto-restart-guard/ 下），
    // 避免依赖 DSH_PROFILE_DIR 恰好注入；这样监督进程的安全检查能定位到真实 trio。
    const stateProfileDir = stateFilePath.replace(/[\\/]auto-restart-guard[\\/]state\.json$/i, '');
    // hostPid / hostLaunchCommand：见上方拍板说明（config 可覆盖，默认自记录）。
    const hostPid = Number.isFinite(config?.hostPid)
      ? config.hostPid
      : process.ppid;
    const hostLaunchCommand = resolveHostLaunchCommand(config);
    // 时序参数经 Config schema 标了 .volatile()，validate 后是 Volatile 引用，解包后传监督进程。
    const task = {
      stateFilePath,
      profileDir: stateProfileDir || process.env.DSH_PROFILE_DIR || '',
      backupsDir,
      baselineDir,
      hostPid,
      hostLaunchCommand,
      killWaitSeconds: cfgNum(config, 'killWaitSeconds', 20),
      healthPollMs: cfgNum(config, 'healthPollMs', DEFAULT_HEALTH_POLL_MS),
      healthTimeoutSeconds: cfgNum(config, 'healthTimeoutSeconds', 60),
      maxAttempts: cfgNum(config, 'maxAttempts', 3),
      backupRetention: cfgNum(config, 'backupRetention', 10),
    };
    const { command, env } = buildSupervisorArgs(task);
    const launcher = spawnOverride ?? ((cmd, e) => spawn(cmd[0], cmd.slice(1), { detached: true, stdio: 'ignore', env: e, windowsHide: true }));
    const child = launcher(command, env);
    child?.unref?.();
    console.log(`[auto-restart-guard] 监督进程已拉起（pid ${child?.pid ?? '(unknown)'}），round ${roundId}（hostPid=${hostPid}）`);
  } catch (err) {
    console.warn(`[auto-restart-guard] 拉起监督进程失败：${String(err?.message ?? err)}（round ${roundId} 保留 pending，可人工介入）`);
    try {
      await state.failRound({ attempt: 0, snapshotTried: null, reason: `拉起监督进程失败：${String(err?.message ?? err)}`, diffFiles: [] });
    } catch {
      /* 尽力而为：failRound 失败不覆盖原错误日志 */
    }
  }
}

/**
 * 状态文件路径解析（任务书第 4 点，DESIGN §5.1/§11）：
 *   优先级：config.filePath > config.baseDir（拼 state.json）>
 *   process.env.DSH_PROFILE_DIR（宿主 dsh-shell-env 注入，已核实）>
 *   回退 <homedir>/.dsh/profiles/desktop/auto-restart-guard/state.json。
 * 注意：回退里的 profile 名 "desktop" 是本机实测值，跨部署未验证——
 * 真实宿主必然带 DSH_PROFILE_DIR，回退仅兜底。
 * @param {object} [config] 插件配置（最小推断，不强制 schema）
 * @returns {string} state.json 绝对路径
 */
function resolveStatePath(config) {
  if (typeof config?.filePath === 'string' && config.filePath !== '') {
    return config.filePath;
  }
  if (typeof config?.baseDir === 'string' && config.baseDir !== '') {
    return join(config.baseDir, 'state.json');
  }
  const profileDir = process.env.DSH_PROFILE_DIR
    || join(homedir(), '.dsh', 'profiles', 'desktop');
  return join(profileDir, 'auto-restart-guard', 'state.json');
}

/**
 * 取"调用本工具的会话 id"（关键决策，注释要求说明依据）：
 *   主路径 exec.agent.id —— ToolExecutionInput.agent 由 agent loop 设置
 *   （@deepseek-ai/dsh-tools/src/contracts.ts），Agent.id 即 SessionId
 *   （@deepseek-ai/dsh-agent/src/types.ts）；todo_write 等官方工具即用
 *   exec.agent 定位会话（dsh-tool-todo/lib/index.js execute 内）。
 *   回退 ctx.agents.currentInitiator()?.id（dsh-agent/src/index.ts，
 *   AsyncLocalStorage 同进程因果归因；agentless 调用时为 undefined）。
 *   两者都拿不到（无 owning agent 且无 initiator）→ 返回 undefined，
 *   工具如实报"no-session"，不臆造身份。
 * TODO(未验证项)：exec.agent 在"会话初始化钩子"等 agentless 调用场景为
 * undefined，此时回退 currentInitiator() 在真实宿主的可用性未实测确认；
 * 若两者皆空，宁可拒绝入队也不猜会话。
 * @param {object} ctx 插件上下文
 * @param {object} [exec] 工具执行上下文（ToolRunContext）
 * @returns {string|undefined} 调用方 sessionId
 */
/**
 * 安全取 agents 服务：cordis 的 ctx 属性访问受 inject 限制——未 inject 时 ctx.agents 会抛
 * `cannot get property "agents" without inject`（M10 第五轮实测：忙判定因此被绕过）。
 * ctx.get(name) 是无 inject 读法；先试属性（已 inject 的场景），失败再 ctx.get。
 */
function getAgentsService(ctx) {
  try {
    const a = ctx?.agents;
    if (a) return a;
  } catch {
    /* 未 inject：走 ctx.get */
  }
  try {
    return ctx?.get?.('agents');
  } catch {
    return undefined;
  }
}

/**
 * 通用安全取服务（未 inject 时属性访问会抛，先试属性再 ctx.get；全程不抛）。
 * 供 sessionAutoResume 等可选服务探测使用（软集成：缺失返回 undefined）。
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

function callerSessionId(ctx, exec) {
  const fromAgent = exec?.agent?.id;
  if (typeof fromAgent === 'string' && fromAgent !== '') return fromAgent;
  try {
    const fromInitiator = getAgentsService(ctx)?.currentInitiator?.()?.id;
    if (typeof fromInitiator === 'string' && fromInitiator !== '') return fromInitiator;
  } catch {
    // agents 服务缺失或已 dispose：忽略，走 no-session。
  }
  return undefined;
}

/**
 * 判定一个 live agent 是否"正在跑 turn"（DESIGN §3 已拍板：只排除正在跑 turn 的会话，
 * 后台 idle 会话不阻塞重启）。保守实现：任一信号为真即忙。
 *   - 主信号：ctx.agents.turnBoundaryOf(agent.session).openTurnStartSeq 非 null
 *     （dsh-agent/src/types.ts TurnBoundaryProjection："open turn 的 turn/start 序号，
 *     turn 之间为 null"）。
 *   - 回退信号：agent.status === 'running'（AgentStatus，agent/status 迁移时镜像）。
 *   - 读不到 boundary（服务缺失/抛错）时只看 status；两者都不可用视为不忙并告警。
 * @returns {boolean}
 */
function isAgentBusy(ctx, agent) {
  let boundary = null;
  try {
    boundary = getAgentsService(ctx)?.turnBoundaryOf?.(agent?.session) ?? null;
  } catch {
    boundary = null; // boundary 不可用，退回 status 判定
  }
  if (boundary && boundary.openTurnStartSeq != null) return true;
  return agent?.status === 'running';
}

/** watchdog 单次 tick 文案前缀，便于宿主日志检索。 */
const LOG = '[auto-restart-guard]';

/**
 * 插件入口（M4）。
 * @param {object} ctx 宿主上下文（tools / effect / interval / agents 服务）
 * @param {object} [config] 插件配置（healthPollMs / statePath / baseDir / filePath，最小推断）
 */
export function apply(ctx, config = {}) {
  // ---- 状态存储（M2 定稿接口；路径解析见 resolveStatePath）----
  const state = new StateStore({ filePath: resolveStatePath(config) });

  // ---- 救援脚本桌面部署自检（M-A 合并：启动时确保桌面脚本/入口/计划任务就位）----
  // 静默执行；DSH 不开的时段由计划任务自带自愈兜底。
  const defaultRescueDir = join(homedir(), 'Desktop', 'DSH救援');
  let lastRescueDeployDir = cfgStr(config, 'rescueDeployDir', defaultRescueDir);
  let lastBackupIntervalHours = normalizeBackupIntervalHours(config);
  void ensureRescueDeployed({
    rescueDeployDir: lastRescueDeployDir,
    backupIntervalHours: lastBackupIntervalHours,
  }).catch((err) => {
    console.warn(`${LOG} 救援部署自检异常（不阻断守护）：${String(err?.message ?? err)}`);
  });
  // volatile 字段不会重跑 apply；在 watchdog tick 里发现这两个值变化时重新部署/重注册任务。
  const syncBackupSettings = () => {
    const nextDir = cfgStr(config, 'rescueDeployDir', defaultRescueDir);
    const nextInterval = normalizeBackupIntervalHours(config);
    if (nextDir === lastRescueDeployDir && nextInterval === lastBackupIntervalHours) return;
    lastRescueDeployDir = nextDir;
    lastBackupIntervalHours = nextInterval;
    void ensureRescueDeployed({ rescueDeployDir: nextDir, backupIntervalHours: nextInterval })
      .then((results) => console.log(`${LOG} 救援/定时备份参数已重新部署：interval=${nextInterval}h，${results.map((x) => `${x.step}=${x.fixed ? 'fixed' : 'ok'}`).join(', ')}`))
      .catch((err) => console.warn(`${LOG} 救援/定时备份参数重新部署异常：${String(err?.message ?? err)}`));
  };

  // 声明本插件自带设置页，禁止按 schema 自动生成（官方 dsh-settings 策略）。
  ctx.inject(['settings'], (settingsCtx) => {
    try {
      settingsCtx.settings?.configure?.({ auto: false });
    } catch (err) {
      console.warn(`${LOG} 设置页策略声明失败（不阻断）：${String(err?.message ?? err)}`);
    }
  });

  // ---- 只读运行状态接口（设置页状态卡片；同源、需登录，不返回会话 id / 路径）----
  ctx.inject(['webServer'], (webCtx) => {
    try {
      webCtx.effect(() => webCtx.webServer.register({
        kind: 'exact',
        path: '/auto-restart-guard/status',
        resource: async () => {
          try {
            const payload = await buildGuardStatusSnapshot(state, config);
            return new Response(JSON.stringify(payload), {
              status: 200,
              headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
            });
          } catch {
            return new Response(JSON.stringify({ error: 'status-unavailable' }), {
              status: 500,
              headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
            });
          }
        },
      }), 'auto-restart-guard: status route');
    } catch (err) {
      console.warn(`${LOG} 只读状态接口注册失败（不阻断守护）：${String(err?.message ?? err)}`);
    }
  });

  // ---- 防重入：tick 异步（要读状态文件），interval 不等 Promise ----
  let tickInFlight = false;

  /**
   * watchdog 一轮判定（DESIGN §6.1）：
   *   触发条件 = 队列非空 且 无正在跑 turn 的会话 且 当前无进行中的轮次
   *   （currentRound 为 null 或 status 已终结）。
   * 满足时调用 onTrigger（默认 beginRound + 日志；M6 接真实监督进程）。
   */
  async function tick() {
    syncBackupSettings();
    if (tickInFlight) return; // 上一轮还没跑完，跳过本次
    tickInFlight = true;
    try {
      const snap = await state.readState();
      if (snap.corrupt) {
        console.warn(`${LOG} 状态文件损坏，watchdog 本轮跳过，请人工检查`);
        return;
      }

      // ---- 恢复检查：宿主刚重启回来（armed 轮次 pending），需补 healthy + 通知 ----
      // 监督进程 kill 前写入 armed=true；新宿主重新加载本插件后，若发现轮次
      // status=pending 且 armed=true，说明"旧宿主已被杀、我们是在新宿主里"——
      // 标记 succeeded（healthy）+ 通知排队会话。否则监督进程等健康标记会超时
      // 死锁、随后按恢复重试（M10 真实重启分析：armed 是最好的"谁杀了我们"信号）。
      const round = snap.currentRound;
      if (round && round.status === 'pending' && round.armed === true) {
        console.log(`${LOG} 检测到 armed 轮次（${round.id}），宿主已重启，标记 succeeded 并通知`);
        // 只补 healthy 标记：recovered/attempts/recoveredFrom 由监督进程在拉起前写入，
        // completeRound 会合并 result，不能被这里覆盖成「首次尝试，未回退」。
        const markRes = await state.completeRound({ healthy: true });
        if (markRes.corrupt || !markRes.ok) {
          console.warn(`${LOG} 宿主恢复后标记 succeeded 失败：${JSON.stringify(markRes)}`);
        } else {
          // **先清空队列再通知**（M10 第 9 轮实测）：通知（含 resolveAgent 耗时）执行期间
          // 队列非空 + 轮次已终结 → 竞争窗口又触发新一轮 kill。先把 requests 归档并清空，
          // 再做通知；通知失败可重试（retryNotify），不会因队列残留再杀宿主。
          let notifyOutcome = null;
          try {
            const curQ = await state.readState();
            if (curQ && !curQ.corrupt && Array.isArray(curQ.requests) && curQ.requests.length > 0) {
              // 只保留本轮待补发的快照（覆盖旧归档，避免死区补发误触上一轮的会话）。
              curQ.archivedRequests = curQ.requests;
              curQ.archivedRoundId = curQ.currentRound?.id ?? round.id;
              curQ.requests = [];
              await state.writeState(curQ);
              console.log(`${LOG} 已归档并清空排队队列（先清后通知，防竞争触发）`);
            }
          } catch (err) {
            console.warn(`${LOG} 清空队列失败：${String(err?.message ?? err)}`);
          }
          // 用户「不要卡片，直接发已重启」：dismiss sessionAutoResume 候选必须在 followup
          // **之前**做——decide 会对该 agent 的 inbox 做 splice，若在通知 turn 已启动后调用，
          // 会把正在运行的 followup turn 中断（M10 第 12 轮实测：消息送达 11ms 后
          // turn/end interrupted + agent/inbox/spliced）。且只对该会话确实处于
          // awaiting-decision 时才 dismiss（从 watch 首帧确认），不盲发。
          try {
            const ar = getService(ctx, 'sessionAutoResume');
            if (ar && typeof ar.decide === 'function' && typeof ar.watch === 'function') {
              const controller = new AbortController();
              const iter = ar.watch(controller.signal)[Symbol.asyncIterator]();
              const first = await iter.next();
              controller.abort();
              const view = first.value;
              const dismissIds = (snap.requests || [])
                .map((r) => r.sessionId)
                .filter((sid) => (view?.items || []).some((it) => it.sessionId === sid && it.status === 'awaiting-decision'));
              if (dismissIds.length > 0) {
                ar.decide({ resume: [], dismiss: dismissIds });
                console.log(`${LOG} 已关闭 sessionAutoResume 恢复卡片候选（dismiss ${dismissIds.length} 项，均在 awaiting-decision）`);
              }
            }
          } catch (err) {
            console.warn(`${LOG} 关闭恢复卡片候选失败：${String(err?.message ?? err)}`);
          }
          // 通知排队会话（快照用归档前的 requests）：带重试（新宿主刚启动时 resolveAgent
          // 可能拿到"会话不可用（未加载或已归档）"——M10 第 9 轮实测；服务就绪需数秒）。
          // 重试用 force:true 跳过 needsNotify 前置去重（sendOnce 已扩展 options.force）。
          const NOTIFY_RETRY = { max: 3, delayMs: 5000 };
          for (let attempt = 1; attempt <= NOTIFY_RETRY.max; attempt++) {
            try {
              const force = attempt > 1; // 首次正常走（含去重），重试强制
              const notify = await sendOnce(ctx, state, snap.requests, {
                preferSoft: false, force, detail: cfgStr(config, 'notifyDetail', 'full'),
              });
              notifyOutcome = notify;
              console.log(`${LOG} 已重启通知（尝试 ${attempt}/${NOTIFY_RETRY.max}）：method=${notify.method} notified=${notify.notified.length} skipped=${notify.skipped.length} failures=${notify.failures.length}`);
              if (notify.failures.length === 0) break; // 无失败项 → 结束
              if (attempt < NOTIFY_RETRY.max) {
                console.log(`${LOG} 通知有失败项，${NOTIFY_RETRY.delayMs / 1000}s 后重试…`);
                await new Promise((r) => setTimeout(r, NOTIFY_RETRY.delayMs));
              }
            } catch (err) {
              notifyOutcome = { error: String(err?.message ?? err) };
              console.warn(`${LOG} 已重启通知异常（尝试 ${attempt}/${NOTIFY_RETRY.max}）：${String(err?.message ?? err)}`);
              if (attempt < NOTIFY_RETRY.max) {
                await new Promise((r) => setTimeout(r, NOTIFY_RETRY.delayMs));
              }
            }
          }
          // 诊断留痕：把 notify 结果（含 failures 的 error 细节）写进 state.currentRound.notify。
          try {
            const curN = await state.readState();
            if (curN && !curN.corrupt && curN.currentRound) {
              curN.currentRound.notify = notifyOutcome;
              if (curN.currentRound.notifyDone === true) {
                curN.archivedRequests = [];
                delete curN.archivedRoundId;
              }
              await state.writeState(curN);
            }
          } catch { /* 诊断写入失败不影响主流程 */ }
        }
        return;
      }

      if (!Array.isArray(snap.requests) || snap.requests.length === 0) {
        // ---- 恢复补发检查（M10 第 10 轮实测死区）：succeeded + notifyDone=false + 有归档
        // 的排队请求 → 上一轮恢复分支在通知前被插件重载/宿主重启打断，通知永久丢失。
        // 此时从 archivedRequests 恢复快照做补发（带重试），补发完清归档。
        const archivedForThisRound = !snap.archivedRoundId || snap.archivedRoundId === round?.id;
        if (round && round.status === 'succeeded' && round.notifyDone === false && archivedForThisRound
            && Array.isArray(snap.archivedRequests) && snap.archivedRequests.length > 0) {
          console.log(`${LOG} 检测到未完成通知的成功轮次（${round.id}），从归档补发通知`);
          const NOTIFY_RETRY = { max: 3, delayMs: 5000 };
          let notifyOutcome = null;
          for (let attempt = 1; attempt <= NOTIFY_RETRY.max; attempt++) {
            try {
              const force = attempt > 1;
              const notify = await sendOnce(ctx, state, snap.archivedRequests, {
                preferSoft: false, force, detail: cfgStr(config, 'notifyDetail', 'full'),
              });
              notifyOutcome = notify;
              console.log(`${LOG} 补发通知（尝试 ${attempt}/${NOTIFY_RETRY.max}）：notified=${notify.notified.length} failures=${notify.failures.length}`);
              if (notify.failures.length === 0) break;
              if (attempt < NOTIFY_RETRY.max) await new Promise((r) => setTimeout(r, NOTIFY_RETRY.delayMs));
            } catch (err) {
              notifyOutcome = { error: String(err?.message ?? err) };
              if (attempt < NOTIFY_RETRY.max) await new Promise((r) => setTimeout(r, NOTIFY_RETRY.delayMs));
            }
          }
          // 诊断留痕
          try {
            const curN = await state.readState();
            if (curN && !curN.corrupt && curN.currentRound) {
              curN.currentRound.notify = notifyOutcome;
              if (curN.currentRound.notifyDone === true) {
                curN.archivedRequests = [];
                delete curN.archivedRoundId;
              }
              await state.writeState(curN);
            }
          } catch { /* 诊断写入失败不影响 */ }
        }
        return;
      }
      const endedRound = snap.currentRound;
      if (endedRound && !ENDED_ROUND_STATUSES.includes(endedRound.status)) return; // 轮次进行中
      let liveAgents = [];
      try {
        liveAgents = getAgentsService(ctx)?.list?.() ?? [];
      } catch (err) {
        // agents 服务不可用：视为"无已知会话"。保守起见仅告警不触发中断逻辑。
        console.warn(`${LOG} agents 服务不可用，跳过忙判定：${String(err?.message ?? err)}`);
        liveAgents = [];
      }
      const busy = liveAgents.filter((agent) => isAgentBusy(ctx, agent));
      if (busy.length > 0) {
        console.log(`${LOG} 仍有会话正在跑 turn（${busy.map((a) => a.id).join(', ')}），本轮不触发`);
        return;
      }
      console.log(`${LOG} 触发条件满足（队列 ${snap.requests.length} 项、无进行中 turn、无进行中轮次）`);
      // 跨进程防并发：若已有 supervise 在跑（锁存活），跳过本轮触发，避免与进行中的
      // 监督进程并发、级联反复重启。
      const { backupsDir } = deriveDirs(state.filePath);
      if (supervisorActive(backupsDir)) {
        console.log(`${LOG} 检测到活跃监督进程（锁存活），跳过触发，等待其结束`);
        return;
      }
      await onTrigger(ctx, state, config);
    } catch (err) {
      console.warn(`${LOG} watchdog tick 异常：${String(err?.stack ?? err)}`);
    } finally {
      tickInFlight = false;
    }
  }

  // ---- 1) 全局工具 auto_restart_enqueue ----
  ctx.tools.register({
    name: 'auto_restart_enqueue',
    description:
      '登记或取消一个"重启宿主"的需求。当宿主上没有正在运行的会话时，'
      + '守护插件会自动安全地完成一次宿主重启，重启成功后向你发送"已重启"。'
      + 'action=enqueue 登记需求（同一会话重复登记视为已在队列）；'
      + 'action=cancel 取消本会话的排队。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: {
          type: 'string',
          enum: ['enqueue', 'cancel'],
          description: 'enqueue=登记重启需求；cancel=取消本会话的排队',
        },
        reason: {
          type: 'string',
          description: '可选，重启原因（登记时记录，便于事后诊断）',
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['outcome'],
        properties: {
          outcome: { type: 'string', enum: OUTCOMES },
          removed: { type: 'boolean', description: 'cancel 时是否确实移除了排队项' },
        },
      },
      // 返回给模型的是简洁中文文本，不吐原始对象 JSON（任务书要求）。
      render: (_args, value) => {
        const v = value ?? {};
        switch (v.outcome) {
          case 'enqueued':
            return [{ type: 'text', text: '已加入重启队列' }];
          case 'deduped':
            return [{ type: 'text', text: '已在重启队列中（重复请求，未重复入队）' }];
          case 'cancelled':
            return [{ type: 'text', text: v.removed ? '已取消排队' : '该会话本就不在队列中' }];
          case 'not-queued':
            return [{ type: 'text', text: '当前没有排队项可取消' }];
          case 'round-in-progress':
            return [{ type: 'text', text: '当前已有重启轮次进行中，未重复入队' }];
          case 'corrupt':
            return [{ type: 'text', text: '状态文件损坏，请人工检查' }];
          case 'no-session':
            return [{ type: 'text', text: '无法确定调用方会话身份，未入队' }];
          default:
            return [{ type: 'text', text: '操作失败，请稍后重试' }];
        }
      },
    },
    async execute(args, exec) {
      const action = args?.action;
      if (action !== 'enqueue' && action !== 'cancel') {
        return { outcome: 'error' };
      }
      const sessionId = callerSessionId(ctx, exec);
      if (typeof sessionId !== 'string' || sessionId === '') {
        return { outcome: 'no-session' };
      }
      if (action === 'cancel') {
        const res = await state.dequeue(sessionId);
        if (res.corrupt) return { outcome: 'corrupt' };
        return { outcome: 'cancelled', removed: !!res.removed };
      }
      // enqueue：先读状态做轮次短路（任务书 2b：已有未终结轮次则不重复入队）。
      const snap = await state.readState();
      if (snap.corrupt) return { outcome: 'corrupt' };
      const round = snap.currentRound;
      if (round && !ENDED_ROUND_STATUSES.includes(round.status)) {
        return { outcome: 'round-in-progress' };
      }
      const res = await state.enqueue(sessionId, typeof args?.reason === 'string' ? args.reason : '');
      if (res.corrupt) return { outcome: 'corrupt' };
      return { outcome: res.added ? 'enqueued' : 'deduped' };
    },
  });

  // ---- 2) watchdog（随 ctx.effect 注册，插件卸载时清理 interval）----
  ctx.effect(() => {
    let disposeTimer = null;
    let currentMs = -1;
    let stopped = false;
    const arm = () => {
      if (stopped) return;
      const ms = cfgNum(config, 'watchdogPollMs', DEFAULT_WATCHDOG_POLL_MS);
      if (ms === currentMs && disposeTimer) return;
      try { disposeTimer?.(); } catch { /* 旧定时器已清理 */ }
      currentMs = ms;
      disposeTimer = ctx.interval(() => { arm(); void tick(); }, ms);
    };
    arm();
    return () => { stopped = true; try { disposeTimer?.(); } catch { /* 已清理 */ } };
  }, 'auto-restart-guard:watchdog');
}
