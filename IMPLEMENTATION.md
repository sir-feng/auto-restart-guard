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
- **现行实现（2026-12-27 口径，取代早期设想的 schedule 主通道）**：新宿主插件在 armed 分支（或死区补发）
  对每个排队会话 `sessionController.resolveAgent(sessionId)` → `agent.followup(text)` 直接投递；
  `schedule.create` 辅助函数 `registerScheduleNotify` 仍保留但当前流程未调用。
- 恢复后重试：`succeeded && !notifyDone` → 对未送达会话重发；`notifiedSessions` 按会话去重，
  全部送达后置 `notifyDone`。
- 通知文本 2026-12-27 起由 `lib/notify-text.js` 的 `buildNotice` 按 `notifyDetail` 生成（默认 full）；
  `minimal` 仍为固定文本 `已重启`。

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
全部字段标 `.volatile()`。`apply` 用 `unwrapVolatile`/`cfgNum` 解包 Volatile 引用后取值。
**更正（2026-12-27）**：已安装 DSH 0.3.0-rc.4 的 `dsh-settings` 文档写明「按 schema 自动生成设置页
目前没有已发布的客户端这样做」，只导出 Config 不会出现设置页；实际设置页见 §9。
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

## 9. 设置页与详细重启通知（2026-12-27）

**设置页**
- 新增 `client.js`（无构建，`window.__ModuleLoader__.load({ id:'@local/auto-restart-guard', factory(require){...} })`），
  由 `package.json` 的 `./client` 导出 + `dsh.client`（platform=web，inject locale/ui-settings）加载。
- `apply` 中 `ctx.configForms.describe()` 订阅共享镜像，按本插件独有字段（`rescueDeployDir` +
  `killWaitSeconds`）找到命名空间（当前 `include:auto-restart-guard`，不写死）；`ctx.configForms.get(ns)`
  得到官方表单（`getSnapshot/subscribe/mutate/unset`，带 revision）。向 `settings.section` 注册
  `{ id:'auto-restart-guard', order:60, label }`，组件用 React + `useSyncExternalStore` 渲染草稿表单；
  保存 `mutate([{op:'set',path:[key],value}], revision)`，已覆盖字段可 `unset` 恢复默认。
- 校验：数字字段在客户端按 Config 的 min/max/integer 预检，非法输入只提示不写盘；Host 仍做最终校验。
- Host `apply` 里 `ctx.inject(['settings'], c => c.settings?.configure?.({ auto:false }))` 声明自带页面。

**配置**
- `Config` 新增 `watchdogPollMs`（100–60000，step 100，默认 2000）与 `notifyDetail`
  （union full|brief|minimal，默认 full），均 `.volatile()`。
- watchdog 改为可重排定时器：每轮 tick 前按当前 `watchdogPollMs` 重新设置 interval，修改即时生效；
  `healthPollMs` 只传给监督进程做健康轮询。

**通知数据与文本**
- `bin/supervise.js`：首次拉起前写 `result.{recovered:false, attempts:0, recoveredFrom:null}`；
  每次恢复拉起前写 `{recovered:true, attempts:attempt, recoveredFrom:{kind,label,path}}`。
  `finishSuccess` 也带 `recoveredFrom`；`lib/state.js` 的 `completeRound` 改为合并 result
  （已 succeeded 时同样合并）并写 `completedAt`。
- 新增 `lib/notify-text.js`：`buildNotice(round,{detail,stateFilePath})`；full 输出状态/轮次/耗时/
  重启前快照/回退版本/恢复记录（≤10 条）/日志路径/备份目录/新地址；brief 仅状态/耗时/回退版本；
  minimal 仅 `已重启`；旧状态缺字段时省略或标注。
- `lib/notify.js`：`deliverDirect` 接收文本；`sendOnce`/soft/fallback/registerScheduleNotify 通过
  `noticeFromState` 生成文本；重试复用同一文本；去重与投递逻辑不变。
- 仍只在 succeeded 时通知；失败轮次诊断留在 state 与 `logs/supervise-<roundId>.log`。

**验证记录（2026-12-27）**
- `node scripts/notify-text-test.mjs`：10/10。
- `node scripts/dryrun.mjs`：12/12（新增 full/minimal 断言与恢复路径 recoveredFrom/attempts/completedAt 落盘用例）。
- `node bin/supervise.js --selftest`：6/6；`node scripts/fault-injection-test.mjs`：19/19。
- 真实 Web 设置页（本机 12798）：设置侧栏出现「自动重启守护」，8 字段回显正确；修改 `notifyDetail`
  保存 → `cordis.patch.yml` 出现 `notifyDetail: brief`；点「恢复默认」→ 文件与测试前备份逐字节一致；
  输入越界 watchdogPollMs=999999 → 提示「输入无效」且文件未变。
- 真实宿主重启（2026-12-27）：正常路径 round-1798361859223 首次成功，通知字段正确；故障注入回退
  round-1798363273213（把 auto-restart-guard 的 maxAttempts 覆盖为 999，YAML 合法且 6 项安全检查通过）
  → 新宿主不健康 → 恢复尝试 1 仍失败（snapshot-20261227092113）→ 尝试 2 回退 snapshot-20261227091957
  成功；通知显示「经 2 次恢复尝试，已回退」，回退版本/恢复记录/日志路径正确；回退后 profile 三件套
  与注入前备份逐字节一致。

**设置页改版（2026-12-27）**
- `client.js`：改为 3 个固定可见分组（通知 / 重启调优 / 救援与定时备份）+ 卡片；样式改用官方
  `--dsw-alias-*` / `--dsw-radius-*` token（含 hover/focus/disabled/invalid 状态）；页首加生效时机条；
  每条提示补默认值/范围/风险；`notifyDetail` 选项中文；底部 sticky 保存栏含「放弃更改」「保存」与状态文字；
  客户端补 step 校验并聚焦非法字段；保存被拒时区分 revision 冲突提示；草稿以差异字段存
  `sessionStorage`、`beforeunload` 提示、保存/放弃清理、打开恢复；逐字段恢复默认不丢其他草稿。
- `index.js`：仅同步 Config 字段 description 文案，逻辑未动。
- 当时延后的两项（只读运行状态区、`backupIntervalHours`）已在 §10 完成；任务名与 `KeepAuto` 仍不暴露。
- 实机验证（127.0.0.1:6079）：3 组 / 8 字段回显、sticky 栏滚动全程可见且不遮末行、2050 被拦截并聚焦、
  notifyDetail 保存→patch→恢复默认撤销、草稿关闭重开恢复与放弃清空均通过；回归 10/10、12/12、6/6、19/19。

## 10. 运行状态区、定时备份间隔、通知去重（2026-12-27）

**只读运行状态区**
- `index.js`：用 `ctx.inject(['webServer'], ...)` + `webCtx.webServer.register({ kind:'exact',
  path:'/auto-restart-guard/status', resource })` 注册同源只读接口（默认 auth required）；
  返回 `generatedAt / corrupt / queueCount / round{id,status,startedAt,completedAt,recovered,attempts,
  recoveredFrom{kind,label}} / snapshotCount / supervisorRunning / backup{intervalHours,nextRunAt}`。
  `nextRunAt` 由 `Get-ScheduledTaskInfo DSHRescueAuto` 取（只读、缓存 10s）；不返回 sessionId / 路径。
- `client.js`：顶部加「运行状态（只读）」卡片，10s 自动刷新 + 聚焦刷新，显示队列数、最近轮次、
  回退版本、快照份数、监督进程、下次定时备份与更新时间；只读无操作入口；接口失败时显示不可用。

**定时备份间隔**
- `index.js` Config 新增 `backupIntervalHours`（1–24 整小时，默认 1，`.volatile()`）。
  启动传 `ensureRescueDeployed({rescueDeployDir, backupIntervalHours})`；watchdog tick 检测这两个值变化时
  自动重新部署/重注册（无需重载插件）。
- `lib/rescue-deploy.js`：`ensureScheduledTask(deployDir, hours)` 同时校验动作与触发间隔
  `Triggers[0].Repetition.Interval === PT<hours>H`，不匹配才重注册；修复 `$dst` 双反斜杠导致
  始终误判需重注册的问题。`TASK_NAME` 改为导出供状态接口复用；`KeepAuto=96` 仍固定不暴露。
- `client.js`：救援组加「定时备份间隔（小时）」字段；只读「定时备份计划」动态显示每 N 小时。

**通知去重与归档清理**
- `lib/state.js`：`beginRound` 增加 `notifiedSessions: []`；新增 `markSessionNotified(sessionId)`。
- `lib/notify.js`：`sendOnce / fallbackScheduleNotify / attemptSoftResumeNotify` 按 `notifiedSessions`
  跳过已送达会话，成功后写入记录；全部送达才置 `notifyDone`；旧状态缺字段按空集合处理。
- `index.js`：armed 分支清队列时 `archivedRequests = curQ.requests`（覆盖，不再 concat）并写
  `archivedRoundId`；通知/补发完成后若 `notifyDone === true` 清空 `archivedRequests` 并删除
  `archivedRoundId`；死区补发只处理属于当前成功轮的归档。
- `bin/supervise.js`：终局失败归档时同步写 `archivedRoundId`。
- 测试：新增 `scripts/notify-retry-test.mjs` 4/4（部分失败后只补失败项、force 不重复、旧状态兼容）。

**验证记录**
- 只读接口同源 fetch（127.0.0.1:6079）：queue=0、round succeeded recovered=2、
  recoveredFrom=`snapshot-20261227091957`、snapshotCount=9、supervisorRunning=false、
  backup.intervalHours=1 + nextRunAt 有效。
- 设置页：「运行状态」卡片出现并显示上述数据；「定时备份间隔（小时）」可回显；
  保存 2 → patch `backupIntervalHours: 2` → 5 秒内任务触发间隔 `PT2H`、NextRunTime 更新；
  恢复默认 → 覆盖行消失、触发间隔回到 `PT1H`；随后 `ensureScheduledTask(...,1)` 返回 ok 不再重注册。
- 回归：notify-text 10/10、notify-retry 4/4、dryrun 12/12、selftest 6/6、fault-injection 19/19。
- 清理：确认含 `maxAttempts: 999` 的故障测试快照 `snapshot-20261227092113` 已删除；当前快照链 9 份。
- 未做：多会话部分失败/归档清理的真实重启端到端复验（仅单元测试与代码核对）。
