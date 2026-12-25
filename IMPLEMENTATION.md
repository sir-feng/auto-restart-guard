# 自动重启守护 —— 实施文档（IMPLEMENTATION）

> 前置：`DESIGN.md`（方案框架）审阅通过后按此文档实施。
> 目录：`D:\deepseek\plugin\auto-restart-guard`（源码与文档同目录）

---

## 1. 预计文件清单

```
auto-restart-guard/
├── DESIGN.md                 # 方案框架（本目录）
├── IMPLEMENTATION.md         # 本文件
├── package.json              # bundle 清单（@local/auto-restart-guard）
├── cordis.patch.yml          # 插件行插入
├── index.js                  # 插件入口 apply(ctx, config)
├── lib/
│   ├── state.js              # 状态文件读写（原子写、队列、轮次）
│   ├── checks.js             # 安全检查（BOM / YAML / JSON / 快照存在性）
│   ├── backup.js             # 时间链快照 + 健康基线 + 回溯恢复算法
│   ├── notify.js             # schedule 投递登记 + 兜底补发 + 去重
│   └── supervisor.js         # 监督进程（被杀/等待/拉起/轮询/恢复重试）
├── bin/
│   └── supervise.js          # detached 入口，node bin/supervise.js（零依赖）
├── locale/
│   ├── zh.json               # meta.title="自动重启守护"（显示名，中文）
│   └── en.json               # meta.title / description
├── icon.svg                  # 自绘图标（按 dsh-doc artwork 规范）
└── scripts/
    └── dryrun.mjs            # 干跑验证（不真杀宿主）
```

## 2. 里程碑与任务顺序

| 里程碑 | 内容 | 验收 |
|--------|------|------|
| M0 | 目录与文档固定（本文件 + DESIGN.md） | 用户确认文档 |
| M1 | bundle 骨架：`package.json` / `cordis.patch.yml` / `index.js` / `locale` / `icon` | 语法与 manifest 校验通过；`dsh.bundle.patch` 指向存在 |
| M2 | `lib/state.js`：状态文件原子读写、队列入队/取消、轮次字段 | 单元自测：并发写、损坏恢复 |
| M3 | `lib/checks.js`：BOM / YAML / JSON / 快照存在性 | 自测：坏文件正确报出具体项 |
| M4 | 全局工具注册 + watchdog（活跃判定：只排除正在跑 turn 的会话） | 工具在所有会话可见；判定逻辑自测 |
| M5 | `lib/backup.js`：时间链快照、指纹 manifest、健康基线、回溯恢复算法 | 自测覆盖"3 小时前坏改动 + 1 小时前快照"场景 |
| M6 | `bin/supervise.js` 监督进程：杀宿主 → 等 20s → 拉起 → 轮询 healthy → 恢复重试 | 干跑模式全流程走通 |
| M7 | `lib/notify.js`：schedule 登记 + 恢复后兜底补发 + 去重；**软集成 `sessionAutoResume`**（探测服务，可用时读 `watch` 只对 `resumed` 会话发"已重启"，缺失则退回主/兜底通道；不作为硬 `inject` 依赖） | 干跑验证投递登记、去重与 resumed 过滤 |
| M8 | 干跑集成验证（`scripts/dryrun.mjs`） | 见 DESIGN §14 干跑验收 |
| M9 | 安装 bundle 到 profile（**征求用户同意后**执行 `install_bundle`） | 插件行可见、可配置 |
| M10 | 真实重启验收（**用户同意 + 用户挑时间**） | 见 DESIGN §14 真实重启验收 |

## 3. 实施要点（按模块）

### 3.1 状态文件（lib/state.js）
- 写：临时文件 + `rename` 原子替换；读：损坏时读 `logs` 与既有快照做诊断，不静默重建。
- 队列：`requests` 数组，按 sessionId 去重；再次调用 = 取消（从队列移除并记录取消日志）。
- 轮次：`currentRound` 唯一；`succeeded` 一次性消费（`notifyDone` 标志）。

### 3.2 安全检查（lib/checks.js）
- 逐项执行 DESIGN §8；任一失败返回 `{ ok:false, failures:[...] }`，**不带着坏配置进入重启**。
- BOM 检测：读文件头 3 字节 `EF BB BF`；YAML 解析用宿主自带能力（零依赖：用 `node:util` 的 `parseArgs` 之类不行则按需最小实现——实施时以可用且无新增依赖为准）。
- 无第三方依赖约束：优先复用 DSH 安装内已有工具（如 `dsh` CLI 的 `--dump-config` 只读校验），避免引入 node_modules。

### 3.3 时间链备份与回溯恢复（lib/backup.js）
- 快照：拷贝 trio 到 `backups/snapshot-<UTC-ts>/` + `manifest.json`（逐文件 sha256 指纹 + 来源时间）。
- 健康基线：宿主恢复成功时更新 `baseline-healthy/`。
- 回溯算法（核心，严格遵守）：
  1. 快照链按时间倒序；
  2. 依序恢复 → 拉起 → 轮询；
  3. 失败记录差异（相对相邻快照的变更文件 + 解析/BOM 错误）→ 回退更旧；
  4. 链用尽 → 恢复 `baseline-healthy/`（仅一次）→ 仍失败则标记 `failed` 保留现场。
- 幂等：监督进程启动时按轮次 id 清理残留旧监督进程（防双写）。

### 3.4 监督进程（bin/supervise.js）
- detached spawn（`windowsHide`、继承 `DSH_*` 环境），从 state.json 读任务参数。
- 步骤：结束宿主进程（目标进程 = 由配置/环境给出并经复核）→ 等 `killWaitSeconds`（20）→ 按"原启动方式"拉起（实施时记录宿主启动命令行并复核目标可执行文件路径，确认无误才执行）→ 轮询 healthy 标记（`healthPollMs`/`healthTimeoutSeconds`）→ 成功写 `succeeded` / 失败走回溯。
- 日志：每轮 append 到 `logs/supervise-<roundId>.log`（时间戳 + 动作 + 结果）。

### 3.5 通知（lib/notify.js）
- 重启前：对每个排队会话 `schedule.create({ title, prompt: "已重启", timing: { kind:'after', after_seconds: 0 } 或即时 run, target: { kind:'session', sessionId } })` —— 具体用 after-0 还是 `run` 即时送达以实施时实测为准。
- 恢复后兜底：`succeeded && !notifyDone` → 直接写消息"已重启"→ 置 `notifyDone`。
- 通知文本固定为 `已重启`。

### 3.6 全局工具（index.js）
- `ctx.tools.register({ name: 'auto_restart_enqueue', description, parameters })`：参数 `{ action: 'enqueue'|'cancel', reason?: string }`。
- 返回：入队/取消结果 + 轮次状态摘要；若当前已有正在进行轮次则返回"进行中"而非重复入队。

## 4. 验证策略

- 每模块带最小自测脚本（node 直跑，无框架）。
- M8 干跑：不杀宿主、不真重启；用"模拟状态"把 杀/等/拉/轮询 全流程走一遍；检查状态文件正确、无残留。
- M10 真实重启：必须 **用户同意 + 用户挑时间**；验收按 DESIGN §14。

## 5. 打开项 / 实施时需实测确认

1. `schedule` 投递"即时"触达宿主的准确用法（after-0 vs 一次性 daily COUNT=1，或 `run`）——以实测为准并回写本文档。
2. 宿主"原启动方式"的捕获与复核：当前为 Desktop 版（`DeepSeek Harness.exe`，DSH_INSTALL_DIR 指向 app.asar），实施时记录并核对启动命令行，确认可执行文件路径后才拉起。
3. 监督进程用宿主自带 Node runtime 启动的准确命令（`DSH_NODE_EXECUTABLE` 当前指向 `DeepSeek Harness.exe`，需 `ELECTRON_RUN_AS_NODE=1` 等形态——实施时实测哪种能跑通 node 脚本）。
4. `engines.dsh` 版本声明：对照 `references/dsh-version.md` 与运行时 `0.3.0-rc.2`。

---
*编制：2026-12-16 · 与 DESIGN.md 配套。*

---

## 6. 里程碑最终状态（2026-12-17）

M1–M10 全部完成并验收：
- M1–M8 各里程碑经子代理实现 + PM 独立复测（干跑 10/10、supervise selftest 6/6）。
- M9 安装：bundle active，全局工具 `auto_restart_enqueue` 会话可见。
- M10 真实验收：共 15 轮迭代，第 15 轮（round-1797437660272）通过——见 DESIGN §15/§16 的 15 条修复清单。
- 最终链路：入队 → watchdog 判空闲 → 杀树（排除自身）→ 等 20s → 最小化拉起 → 新宿主 tick 恢复
  → 归档清队列 → `sessionController.resolveAgent` → `agent.followup("已重启")` → 通知重试/死区自愈。

## 7. 后续计划（用户 2026-12-17 追加）

1. **构造故障测试备份回滚能力**：已完成（2026-12-21）——`scripts/fault-injection-test.mjs`，
   隔离临时目录故障注入，19/19 通过（详见 DESIGN §17）。
2. **与桌面上的 dsh 救援合并 + 设置项暴露**：已完成（2026-12-21，M-A 方案）——
   见 IMPLEMENTATION §8。

> 2026-12-17 已完成：文档收口、验证残留归档、state 复位。

---

## 8. 救援能力插件化（M-A 合并，2026-12-21）

**方案**（用户拍板）：救援执行体留在 DSH 外部，脚本源码单一权威源收进插件。

- **源层**：`lib/rescue/dsh-rescue.ps1`（byte-exact 复制自 .tools，带 UTF-8 BOM，sha256 基准）。
- **部署层**：`lib/rescue-deploy.js` —— `ensureRescueDeployed(config)`：
  - `ensureScriptDeployed`：桌面脚本缺失/sha256 不一致/无 BOM → 从插件源重装（先 mkdir）；
  - `ensureDesktopShortcut`：桌面唯一入口 `DSH救援.lnk` → powershell -File 桌面脚本 menu；
  - `ensureScheduledTask`：`DSHRescueAuto` 计划任务动作烘焙内联路径（自愈比对 sha256 → backup -Auto）。
- **调用层**：插件 `apply()` 启动时静默调用 `ensureRescueDeployed`（config.rescueDeployDir 可覆盖）。
- **设置项**（cordis.patch.yml config）：healthPollMs / killWaitSeconds / maxAttempts /
  healthTimeoutSeconds / backupRetention / rescueDeployDir。

**设置页注册（M-B，2026-12-22）**：index.js 导出 `Config = z.object({...})`（@deepseek-ai/schemastery），
全部字段标 `.volatile()`。宿主 settings 按 schema 自动生成设置页表单，改后无需重载插件即可生效
（loader 走 volatile-only 热更新）。`apply` 用 `unwrapVolatile`/`cfgNum` 解包 Volatile 引用后取值。
新增 `backupRetention` 滚动保留实现：`lib/backup.js` 的 `pruneSnapshots(backupDir, retention)`
（按时间倒序删超量旧快照，baseline-healthy 不动），经 `--backup-retention` CLI 接线进
`bin/supervise.js`，快照创建后立即清理。实测：`Config.listConfigs` 状态 absent→schema；
spawn 捕获确认 killWait=45/maxAttempts=5/backupRetention=7/healthTimeout=90 正确传入监督进程。
- **已砍掉**：`auto_rescue` 会话内工具（用户 2026-12-21 决定不做）；cmd 启动器（.lnk 直调 powershell）。

**实测**（2026-12-21 23:28–23:38）：
- 部署：桌面脚本 BOM ✓、lnk 指向 ✓、计划任务 Ready ✓；手动触发任务 Result 0、快照
  `20261221-233717-auto-desktop` 产出 ✓；
- 修复两个实施 bug：①部署目录不存在的 mkdir；②计划任务动作引用了注册脚本变量
  `$dst/$src`（任务执行是新会话，变量不存在）→ 改为烘焙内联路径；③lnk 参数双反斜杠转义。
- 回归：dryrun 10/10、selftest 6/6、fault-injection 19/19 ✓。
- 桌面最终态：`DSH救援.lnk`（唯一入口）+ `DSH救援\dsh-rescue.ps1`；旧 `DSH一键还原.lnk` 已移除。