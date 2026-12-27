# 自动重启守护 —— 方案框架（DESIGN）

> 状态：已与用户确认决策，等待设计文档审阅后进入实施。
> 显示名（中文）：自动重启守护
> 包名：`@local/auto-restart-guard`
> 类型：Host-only bundle（无 Client 侧代码，无构建步骤）
> 源码目录：`D:\deepseek\plugin\auto-restart-guard`（本目录，与文档同处一地）
> 适用 DSH 版本：0.3.0-rc.2（`engines.dsh` 据此声明）

---

## 1. 目标与背景

让任意会话（会话 = Agent 运行实例）能够登记一个"重启宿主"的需求；当宿主上没有正在运行的会话时，自动完成一次**安全且可自愈**的宿主重启；重启成功后向所有排队会话各发送一句"已重启"；若重启失败，自动从备份回退配置并重试，尽量让宿主回到可用状态。

关键约束性事实（来自实地侦察）：

- 插件运行在宿主进程内，宿主一退出插件即停止，因此**重启执行者必须是独立于宿主的监督进程**。
- 宿主 Web GUI 端口跨重启会变化（如 2816 → 4968 → 13471），**不能用固定端口探测就绪**，改用"新宿主内插件写 healthy 标记 + 新 URL 到状态文件"作为就绪信号。
- 通知由重启后的新宿主内插件投递：`sessionController.resolveAgent(sessionId)` 取到 live Agent 后
  `agent.followup(text)` 唤醒原会话（失败时退回 `session.append` + flush）。`schedule` 投递辅助函数仍在
  `lib/notify.js` 中保留，但当前真实流程**未使用**它作为主通道（历史设计口径已废弃）。
- `ctx.sessions.list()` / `ctx.agents.list()` + `turnBoundaryOf()` 可用于判定活动会话。

## 2. 需求（8 步流程）与落地方式

| # | 需求 | 落地 |
|---|------|------|
| 1 | 暴露全局工具类，任何会话可调用 | `apply(ctx, config)` 中 `ctx.tools.register` 注册工具 `auto_restart_enqueue`（所有会话可见） |
| 2 | 会话调用工具进入队列 | 工具把当前 `sessionId` + 请求原因写入状态文件队列（持久化、去重） |
| 3 | 无活跃会话时开始重启 | 插件内 watchdog interval 轮询：队列非空 且 无正在跑 turn 的会话 → 进入重启流程 |
| 4 | 重启前安全检查 | BOM 检查、YAML/JSON 合法性、备份快照存在性与可读性，全部通过才继续 |
| 5 | 新进程执行重启 | spawn detached 监督进程：结束宿主 → 等 20 秒 → 拉起宿主 |
| 6 | 监控集群状态，起不来/崩溃则恢复并重拉 | 监督进程轮询 healthy 标记；超时或进程死亡 → 时间链回溯恢复 → 重新拉起（≤ 上限轮数） |
| 7 | 成功后给队列会话发"已重启" | 新宿主内插件在 armed 分支直接向每个排队会话 `followup` 通知（详细度由 `notifyDetail` 控制）；失败按会话重试/补发，`notifyDone` + `notifiedSessions` 去重 |
| 8 | 失败后自动查因修复并开启下一次重启 | 监督进程记录轮次级诊断（文件差异/BOM/解析错误）；确定性原因自动修复（恢复快照），语义级原因留待宿主恢复后会话分析；成功后执行 7 |

## 3. 已确认决策（用户拍板记录）

| 决策点 | 结论 |
|--------|------|
| 验收方式 | 支持"干跑验证 + 择机真实重启"；**真实重启前必须征求用户同意**，由用户挑空闲时间 |
| 活跃会话判定 | **只排除正在跑 turn 的会话**（所有 live agents 均无进行中 turn 才视为空闲） |
| 命名 | 目录英文 `auto-restart-guard`、包名 `@local/auto-restart-guard`、**仅显示名用中文**"自动重启守护" |
| 备份范围 | `cordis.yml`、`cordis.patch.yml`、`package.json`；**凭据类文件不备份**（避免敏感凭据外溢到插件目录） |
| 队列取消 | 支持：会话可再次调用工具取消自己的排队 |
| 通知内容 | 初版仅发送"已重启"；2026-12-27 改为可配置详细度，默认 `full`：状态、耗时、回退版本、恢复记录、日志与备份路径（见 §19） |
| 失败恢复策略 | 时间链回溯（见 §7），不采用"选最近备份" |

## 4. 总体架构

```
宿主进程内（Host bundle）                        独立监督进程（detached，宿主死亡后仍存活）
────────────────────────                        ────────────────────────────────────────
全局工具 auto_restart_enqueue                   
   ├─ 入队/取消 → state.json（固定路径）  ←─────  读任务参数
watchdog（轮询活跃会话判定）                      
安全检查（BOM/YAML/JSON）                        
时间链快照备份 backups/快照-<ts>/                 
┌─ 触发后：spawn 监督进程（detached）────────→  ① 结束宿主进程
│                                               ② 等 20 秒
│                                               ③ 拉起宿主（原启动方式）
│                                               ④ 轮询 healthy 标记（2s 间隔，默认 60s 超时）
│                                               ⑤ 成功 → 更新 state；失败 → 时间链回溯恢复 → 重拉
└─（宿主被杀，插件随宿主终止）                   ⑥ 每轮失败写诊断日志
宿主恢复，插件重新加载
  ├─ 检测 round succeeded → resolveAgent → followup 投递通知（每个排队会话）
  └─ 更新健康基线快照、清空/归档队列
```

## 5. 数据与状态设计

### 5.1 状态目录（默认，可配置）

```
<DSH_PROFILE_DIR>/auto-restart-guard/
├── state.json        # 队列 + 轮次状态（监督进程与插件交接的唯一事实源）
├── backups/          # 时间链快照（滚动保留）
│   ├── snapshot-<UTC-ts>/
│   │   ├── cordis.yml
│   │   ├── cordis.patch.yml
│   │   ├── package.json
│   │   └── manifest.json        # 指纹 + 来源时间 + 校验信息
│   └── baseline-healthy/        # 上次成功启动的健康基线（永久保留）
└── logs/             # 监督进程轮次诊断日志（供失败后分析）
```

- 监督进程通过**继承的环境变量** `DSH_PROFILE_DIR` 解析该路径，无需猜绝对路径。
- 状态目录固定为 `<DSH_PROFILE_DIR>/auto-restart-guard/`（`resolveStatePath` 支持 code 传入
  `config.filePath` / `config.baseDir`，但不在设置页 Config schema 暴露）；可配项见 §11
  （如 `rescueDeployDir`、`backupIntervalHours`）。

### 5.2 state.json 结构（草案）

```jsonc
{
  "version": 1,
  "requests": [                 // 队列：带请求方会话
    { "sessionId": "session-…", "reason": "…", "requestedAt": "…" }
  ],
  "currentRound": null | {
    "id": "round-<ts>",
    "status": "pending | succeeded | failed",
    "startedAt": "…",
    "attempts": 0,
    "backupPath": "…",
    "failures": [               // 每次恢复尝试的诊断摘要
      { "attempt": 1, "snapshotTried": "…", "reason": "…", "diffFiles": ["…"] }
    ],
    "notifyDone": false
  },
  "healthyBaseline": { "path": "…", "updatedAt": "…" }
}
```

## 6. 重启流程（时序）

1. **触发**：watchdog 发现 队列非空 且 无正在跑 turn 的会话 → 开始一个新轮次（`currentRound.status = pending`）。
2. **安全检查**（§8）全通过才继续；任一失败 → 中止本轮，向请求会话报告原因，队列保留待修复。
3. **快照备份**：创建时间链快照（`snapshot-<ts>`，含 manifest 指纹），并标记"本轮备份完成"。
4. **通知**：重启前不登记 schedule 投递；新宿主加载本插件后，在 armed 分支直接对每个排队会话
   `resolveAgent → followup(通知文本)`。文本由 `notifyDetail` 生成（默认 `full`，`minimal` 为仅「已重启」）。
5. **spawn 监督进程**（detached、继承环境、任务参数写入状态文件），插件随即等待宿主被杀。
6. **监督进程执行**：结束宿主进程 → 等 20 秒 → 以原启动方式拉起宿主。
7. **监控**：每 2 秒轮询——(a) 新宿主进程存活 且 (b) 状态文件出现 `round succeeded` 的 healthy 标记（由新宿主内插件写入）→ 判定成功。
8. **成功**：监督进程把轮次标记为 `succeeded` 后退出；新宿主内插件发现 succeeded 且 `notifyDone=false` → 向排队会话投递通知（按 `notifiedSessions` 跳过已送达会话），全部送达后清 `archivedRequests`，更新健康基线并归档轮次记录。
9. **失败**：超时 / 进程崩溃 → 时间链回溯恢复（§7）→ 重新拉起 → 重试。达到上限（默认 3 轮）仍失败 → 标记 `failed` + 完整诊断日志，保留现场供人工/恢复后会话分析。

## 7. 备份与恢复：时间链回溯（核心设计）

> 背景问题：若崩溃根源是 3 小时前的改动，而"最近的备份"是 1 小时前做的，直接选最近的备份恢复会夹带坏改动，宿主依旧崩溃。

**结论：恢复不选"最近一份"，而是按时间链从新到旧逐份尝试，直到找到能启动的配置。**

- **快照链**：每次重启前生成一份新快照（含内容指纹），滚动保留最近 N 份（默认 10，可配置）。
- **健康基线**：每次宿主成功启动后，把当前 trio 配置单独存为 `baseline-healthy/`，永久保留（不被滚动清理）。
- **恢复算法**（监督进程内）：
  1. 取快照链按时间倒序排列（最新在前）。
  2. 依序尝试：恢复该快照 → 拉起宿主 → 轮询 healthy 标记。
  3. 某份起不来 → 记录该份的差异清单（与相邻快照对比出的文件 + 解析/BOM 错误）→ 换更旧一份。
  4. 直到成功，或链用尽。
- **场景验证**：3 小时前坏改动 + 1 小时前快照 → 第 1 份（1 小时前）拉起失败 → 回退到 4~5 小时前的快照（无坏改动）→ 启动成功。✓
- **链用尽兜底**：尝试从 `baseline-healthy/` 恢复（仍不保证成功，但配置回到最近一次已知可启动状态），并保留现场 + 完整诊断，向人工汇报，不再无限重试。
- **差异诊断**：每次恢复失败时记录"该快照相对其上一份快照的变更文件清单 + 解析/BOM 错误"，写入 `logs/`，作为第 8 步"自动查因"的实据。

## 8. 安全检查清单（重启前必检）

- [ ] `cordis.yml` 存在且可解析（YAML）
- [ ] `cordis.patch.yml` 存在且可解析（YAML，无 BOM）
- [ ] `package.json` 存在且可解析（JSON，无 BOM）
- [ ] 文本文件头不含 BOM（`EF BB BF`）——团队已有"写配置禁 BOM / 校验可解析"的既定规程
- [ ] 本轮时间链快照已生成、manifest 指纹可读、文件可读
- [ ] 健康基线存在（供回溯兜底）——**基线缺失不判失败**：首次运行时基线本来就不存在（由"上次成功启动后"生成），此时降级为 passed 标注"首次运行无健康基线"，回溯兜底退化为仅快照链（与 M5 chooseRecoverySequence 的 warn-not-block 语义一致）。若此处卡死，首次入队即触发 watchdog 失败循环（M9 实测发现）。
- 任一**硬失败**（trio 缺失/不可解析/BOM/快照 manifest 坏）→ 中止重启，向请求会话给出具体失败项；不带着坏配置进入重启。

## 9. 通知机制（"已重启"）

- **实际通道（2026-12-27 口径）**：新宿主插件加载后，`armed` 分支（或请求清空后的死区补发分支）
  对每个排队会话 `sessionController.resolveAgent(sessionId)` 取 live Agent → `agent.followup(text)`；
  无 agent 时退回 `session.append('user/message')` + `sessions.flush`。`lib/notify.js` 的
  `registerScheduleNotify` 仍保留为未使用的辅助导出，不是当前主通道。
- **软集成 `sessionAutoResume`（可选，不硬依赖）**：`attemptSoftResumeNotify` 可订阅其 `watch` 流，
  只对 `resumed` 的会话投递；但当前 index.js 的调用统一传 `preferSoft:false`（避免
  `sessionAutoResume.decide` 对 followup turn 的 inbox 做 splice 导致 turn 被中断），所以默认不启用该通道。
  缺失该服务不影响守护。
- **通知文本**：由 `buildNotice(round,{detail,stateFilePath})` 生成；默认 `full`，`brief` 精简，
  `minimal` 仅「已重启」；旧轮次缺字段自动省略/标注。
- **投递去重**：`notifyDone` 置位表示本轮全部送达；`notifiedSessions` 按会话记录本轮已成功送达的
  sessionId，重试只补未送达会话；`archivedRequests` 只属于当前轮，全部送达后清空（不再无限累加）。

## 10. 失败自愈（第 8 步）

| 失败类型 | 处理 |
|----------|------|
| 配置损坏（BOM/解析错误，已定位） | 监督进程自动用时间链中更早快照恢复（§7），记录差异 |
| 拉起后程序性崩溃（健康检查失败） | 同上：回溯恢复 → 重拉，≤ 上限轮数 |
| 语义级原因（如某插件与新版本不兼容但语法合法） | 机器可判定的恢复均失败后，保留现场（快照链 + 诊断日志），宿主恢复后由请求方会话读取诊断、分析并修复，再发起下一次重启 |
| 监督进程自身孤儿 | 重启流程幂等：新监督进程启动时先清理残留旧监督进程（按任务锁），防双写状态文件 |

## 11. 配置项（草案，Config 校验）

```jsonc
{
  "killWaitSeconds": 20,          // 杀宿主后等待秒数
  "healthTimeoutSeconds": 60,     // 健康超时
  "healthPollMs": 2000,           // 监督进程健康轮询间隔
  "watchdogPollMs": 2000,         // watchdog 检查队列的轮询间隔（2026-12-27 拆分）
  "maxAttempts": 3,               // 单轮内恢复重试上限
  "backupRetention": 10,          // 时间链保留份数
  "rescueDeployDir": "<Desktop>/DSH救援",  // 救援脚本部署目录
  "backupIntervalHours": 1,       // 定时备份间隔（1–24 小时；2026-12-27）
  "notifyDetail": "full"          // full | brief | minimal（2026-12-27）
}
```

## 12. 非目标 / 反目标

- 不做独立桌面/Web GUI；设置页由浏览器半侧注册到 DSH 设置面板（2026-12-27，见 §19），不新增独立页面或服务器。
- 不备份任何凭据类文件。
- 不在用户未明确同意时执行真实重启（干跑除外）。
- 不处理人为关机、断电、死机等宿主不可控场景（这些场景下监督进程也无法自愈，如实记录）。
- 不引入新依赖（监督进程基于宿主自带 Node runtime 编写，零第三方依赖）。

## 13. 风险与缓解

| 风险 | 缓解 |
|------|------|
| Web 端口跨重启变化，固定探测失效 | 就绪信号 = 新宿主内插件写 healthy 标记 + 新 URL 到状态文件；监督轮询该标记 |
| 监督进程成为孤儿/重复启动 | 任务锁（state 内 round id + 单一 pid 记录），启动时清理残留 |
| 队列数据损坏 | state.json 写入用"临时文件 + 原子改名"，损坏时从最近快照后的 `logs` 恢复诊断 |
| 通知投递失败/部分失败 | 插件按会话重试（`notifiedSessions` 跳过已送达）+ `notifyDone` 终态去重；归档仅当前轮 |
| 恢复把配置回退到用户不想要的状态 | 时间链全程留档、滚动保留 10 份 + 永久健康基线；文档记录每份快照的时间与来源 |
| 真实重启打断用户正在进行的会话 | 触发条件只排除"正在跑 turn 的会话"；真实重启前必须征求用户同意并择机执行 |

## 14. 验收标准

**干跑（不真杀宿主）**：模拟完整链路——入队 → 安全检查 → 快照 → 恢复选择逻辑 → 通知登记，全部走通且状态文件正确、无残留。

**真实重启（用户同意后择机）**：宿主被监督进程结束 → 20 秒后重启 → 健康标记出现 → 排队会话收到且仅收到"已重启"→ 健康基线更新 → 队列清空。

---
*编制：2026-12-16 · DSH 0.3.0-rc.2 · 侦察工具：cordis_inspect（Host Service / Runtime）、profile 只读核查*
---

## 15. M10 真实重启实测记录（2026-12-16）

首次真实重启暴露的缺陷与修复（均已回归）：

1. `taskkill /T` 连坐杀监督进程自己（监督进程在宿主根 10600 的进程树里，日志停在「已写入 armed 标记」）。
   修复：`supervise.js` kill 不再用 /T；新增 `listTreeVictimsWin(rootPid)` 枚举宿主根进程树并**排除监督进程自身子树**，逐个 `taskkill /PID x /F`。
2. 成功后未清队列 → 新宿主 watchdog 再次触发 → 无限重启循环（12:12–12:30 实测 7 个宿主 pid 被连环杀）。
   修复：index.js 恢复分支在 completeRound + sendOnce 后把 requests 清空。
3. `killWaitSeconds` 只当"等退出"超时、未真正「等 20 秒再拉起」。
   修复：确认宿主退出后再 `await sleep(waitMs)` 才拉起。
4. 带空格的 `hostLaunchCommand` 被 `splitCommandString` 拆散（exe 路径含空格 → spawn ENOENT）。
   修复：`buildSupervisorArgs` 用 quoteCommandPart 给含空白参数加引号（与 parseCommandString 对称）。
5. `tick` 调 `onTrigger(ctx,state)` 未传 config → 配置覆盖不生效。修复：补传 config。

---

## 16. M10 后续轮次复盘（第 9–15 轮，2026-12-16/17）

**最终通过**：第 15 轮 round-1797437660272 — 入队 → watchdog 判空闲 → 杀树 → 等 20s → 最小化拉起 → 新宿主 tick 恢复 → 归档清队列 → `resolveAgent` → `agent.followup("已重启")` → 该轮 turn 正常完成（无 interrupted）。

后续轮次发现并修复：

6. `UserMessage` 缺 `role:'user'` → `session.append` 校验不过 → 投递静默失败（第 9 轮）。
   修复：deliverDirect 的 message 补 `role:'user'`。
7. cordis inject 限制：未 inject 时访问 `ctx.sessions` / `ctx.agents` / `ctx.sessionController` 属性会抛 `cannot get property ... without inject`。
   修复：统一 `getService(ctx, name)`（先试属性 → catch → `ctx.get(name)` 无 inject 读法）。
8. `session.append('user/message')` 只写事件记录、**不唤醒 agent loop**（"收到已重启但会话没反应"，第 12 轮）。
   修复：deliverDirect 拿到 agent 后走 `agent.followup(message)`（"Queue an ordinary follow-up turn and wake the driver"）；无 agent 才退回 append。
9. 通知后 `sessionAutoResume.decide({dismiss})` 会对该会话 inbox 做 splice → 刚唤醒的 followup turn 被中断（"任务已停止"，第 12 轮）。
   修复：dismiss 移到 followup 之前，且只对 watch 首帧中确实 `awaiting-decision` 的会话 dismiss。
10. 重试闸门：`fallbackScheduleNotify` 的 needsNotify 检查不认 force；失败时无条件 `markNotifyDone()` → 重试被挡死（第 13 轮）。
    修复：fallbackScheduleNotify 接受 `options.force`；**只在 failures.length===0 时 markNotifyDone**；sendOnce 透传 options。
11. `armed` 写在 kill 前 → 旧宿主 watchdog 在「写 armed → taskkill 生效」~6s 窗口读到 `pending+armed`，抢跑 completeRound+followup → 随即被杀 → `turn/end interrupted`（第 14 轮）。
    修复：`armed` 改为**宿主确认退出之后**写（旧宿主已死，只有新宿主能看到）。
12. 重启后客户端抢前台焦点（Electron 无 `--hidden` 参数，`windowsHide` 只管 console）。
    修复：Windows 拉起改用 PowerShell `Start-Process -WindowStyle Minimized`；`pollHealthy` 在 launchedPid=null 时只看状态文件 healthy 标记（不再跟踪已死 hostPid）。
13. 第 10 轮：恢复分支"先清队列再通知"中途插件重载 → notifyDone 未置位 → 通知丢失。
    修复：tick 增加**死区补发**分支（succeeded && notifyDone=false && archivedRequests 非空 → 从归档补发）。
14. 第 9 轮：通知期间 watchdog 竞争窗口导致二次 kill → 修复：先归档清队列再通知（`archivedRequests`）。
15. 第 9 轮：`resolveAgent` 新宿主启动初期"会话不可用（未加载或已归档）" → 通知带 3 次重试（5s 间隔）。

---

## 17. 故障注入测试与救援插件化（2026-12-21）

- **故障注入测试**（计划第 1 项）：`scripts/fault-injection-test.mjs`，隔离临时目录验证备份/回滚
  能力——建时间链快照 + 健康基线 → 注入坏配置（BOM 坏 YAML/坏 JSON）→ chooseRecoverySequence
  倒序 + baseline 兜底 → restoreSnapshot 恢复（sha256 匹配、现场备份 tmp-restore 存在）→
  restoreBaseline 兜底 → 损坏快照跳过 → diffSnapshot 识别变化。19/19 通过。
- **救援插件化**（计划第 2 项，M-A 方案）：救援执行体留在 DSH 外部（桌面 `DSH救援\dsh-rescue.ps1`），
  源码单一权威源 = `lib/rescue/dsh-rescue.ps1`；插件启动自检（sha256 + BOM）自动重装；
  计划任务 DSHRescueAuto 动作自带自愈（DSH 不在线时段兜底）；桌面唯一入口 `DSH救援.lnk`。
  实测：任务触发 Result 0、快照产出；实施中修 3 个 bug（mkdir、变量未持久化、lnk 转义）。

## 18. 设置页注册（2026-12-22）

- `index.js` 导出 `Config`（schemastery `z.object`），6 个字段全部 `.volatile()`：
  healthPollMs / killWaitSeconds / maxAttempts / healthTimeoutSeconds / backupRetention / rescueDeployDir。
- **更正（2026-12-27）**：`Config` 只让宿主可内省 schema；已安装 DSH 0.3.0-rc.4 的 `dsh-settings` 文档写明
  按 schema 自动生成设置页「目前没有已发布的客户端这样做」，因此只导出 Config 不会出现设置页。
  实际设置页由 `client.js` 向官方 `settings.section` slot 注册（见 §19）。
- `apply` 经 `unwrapVolatile`/`cfgNum` 解包 Volatile 引用取值。
- `backupRetention` 落地：`pruneSnapshots` 滚动保留最近 N 份快照，基线不动，经 CLI `--backup-retention` 接线。
- 实测：Config.listConfigs 状态 absent→schema；spawn 捕获确认 volatile 值正确传入监督进程。

## 19. 设置页 + 详细重启通知（2026-12-27）

- **设置页（浏览器半侧）**：新增 `client.js`（纯 JS、无构建，`window.__ModuleLoader__.load` 格式），
  `package.json` 增加 `./client` 导出与 `dsh.client`（platform=web，inject locale/ui-settings）。
  在 `apply` 中通过 `ctx.configForms.describe()` 找到本插件的配置命名空间（本机为
  `include:auto-restart-guard`，不写死），用 `ctx.configForms.get(ns)` 绑定官方表单；向
  `settings.section` 注册 id=`auto-restart-guard`、order=60 的页面。保存走 `form.mutate(ops, revision)`
  （Host 校验并持久化到 profile patch），逐字段「恢复默认」走 `form.unset`。Host 端在
  `ctx.inject(['settings'], ...)` 中调用 `settings.configure({ auto: false })` 声明自带页面。
- **配置项**：新增 `watchdogPollMs`（默认 2000，watchdog 改用可重排定时器，修改即时生效）与
  `notifyDetail`（full|brief|minimal，默认 full）。`healthPollMs` 仅用于监督进程健康轮询。
- **通知数据**：监督进程在拉起前把 `recovered/attempts/recoveredFrom` 写入 `currentRound.result`
  （恢复时 `recoveredFrom={kind,label,path}`，快照 label 取目录名、基线为 baseline-healthy）；
  `completeRound` 写 `completedAt` 并把 result 改为**合并**而非覆盖，已 succeeded 时也合并
  （新宿主 armed 分支先置 healthy 时，finishSuccess 仍能补全 recoveredFrom，旧字段 url/backup 不丢）。
- **通知文本**：新增 `lib/notify-text.js` 的 `buildNotice(round,{detail,stateFilePath})`，`lib/notify.js`
  的直接投递/兜底/软通道共用；文本在发送时按当前轮次生成，重试内容一致。`full` 含：状态（首次/经 N 次
  恢复尝试已回退）、轮次 id、耗时（startedAt→completedAt）、重启前快照、回退版本（快照名/健康基线/无）、
  恢复记录（触发 + 各次失败原因与差异文件 + 成功尝试，最多 10 条）、日志
  `<profileDir>/auto-restart-guard/logs/supervise-<roundId>.log`、备份目录、新地址（有则带）。
  `brief` 仅状态/耗时/回退版本；`minimal` 仅「已重启」。旧状态缺字段时省略或标注「未知（旧记录）」。
- **仍不做**：失败轮次通知（宿主可能起不来，诊断留在 state 与日志）。
- **验证**：`scripts/notify-text-test.mjs` 10/10；`scripts/dryrun.mjs` 12/12（含恢复路径 recoveredFrom/
  attempts/completedAt 落盘且不被 armed 分支覆盖、minimal 文本）；selftest 6/6；fault-injection 19/19；
  真实 Web 设置页实测：出现「自动重启守护」、8 个字段回显、修改 notifyDetail 保存后
  `cordis.patch.yml` 出现 `notifyDetail: brief`、恢复默认后文件与备份逐字节一致、越界输入被拦截且不写盘。
- **真实重启实测（2026-12-27）**：
  - 正常路径 round-1798361859223：首次成功，通知含状态/轮次/耗时/重启前快照/回退版本：无/恢复记录：无/日志与备份路径。
  - 故障注入回退 round-1798363273213：把 `auto-restart-guard` 的 `maxAttempts` 覆盖为 999（YAML 合法、无 BOM，
    重启前 6 项安全检查通过）→ 新宿主插件加载失败、健康超时 → 恢复尝试 1 仍失败（snapshot-20261227092113）
    → 尝试 2 回退 `snapshot-20261227091957` 成功；通知显示「经 2 次恢复尝试，已回退」、回退版本与恢复记录正确；
    回退后 profile 三件套与注入前备份逐字节一致。

## 20. 设置页信息架构改版（2026-12-27）

- **信息架构**：3 个固定可见分组（不折叠）：**通知**（`notifyDetail`，置顶，标签「基本」）/
  **重启调优**（触发与轮询：`watchdogPollMs`、`healthPollMs`；恢复与备份：`killWaitSeconds`、
  `healthTimeoutSeconds`、`maxAttempts`、`backupRetention`；标签「通常无需修改」）/
  **救援与定时备份**（`rescueDeployDir` + `backupIntervalHours`（§21 新增）+ 只读「定时备份计划」行：
  `DSHRescueAuto · 每 N 小时 · 保留 96 份`）。
- **视觉**：沿用 DSH 设置页样式：18px/500 页标题、13px/500 组标题、0.5px 卡片描边 + 20px 圆角、
  36px 高控件 + 12px 圆角、行内左侧标签/说明 + 右侧控件；全部用官方
  `--dsw-alias-*` / `--dsw-radius-*` token（跟随主题），不硬编码白色；控件有
  hover / focus-visible / disabled / invalid 状态。
- **交互与文案**：页首加「生效时机」条；提示补默认值/范围/生效时机与关键风险；
  `notifyDetail` 选项改纯中文（详细 / 简要 / 仅「已重启」）；底部 sticky 保存栏含
  「放弃更改」「保存」与状态提示，无修改或只读时禁用；客户端校验 min/max/integer/step
  （100 的倍数）并聚焦首个非法字段；Host 拒绝时区分 revision 冲突与一般拒绝。
  对口径修正：`backupRetention` 是「下一轮创建快照时按新值清理旧快照」（不是立即清理）；
  `killWaitSeconds` 提示「过小可能导致进程或端口未完全释放」而不是无依据的硬建议；
  `maxAttempts` 说明「健康基线始终最后兜底；调大恢复更久」。
- **草稿保护**：未保存修改写 `sessionStorage`（仅差异字段），重新打开设置页自动恢复；
  `beforeunload` 提示；保存/放弃/恢复默认清理；逐字段「恢复默认」不影响其他草稿字段。
- **原计划延后、已于 §21 完成**：只读运行状态区；定时备份间隔 `backupIntervalHours`；
  任务名 / `KeepAuto` 仍不暴露。
- **验证（实机 127.0.0.1:6079）**：3 组 / 8 字段回显正常；底部保存栏在滚动顶部与底部都可见且不遮最后一行；
  `watchdogPollMs=2050` 被客户端拦截并聚焦该字段（`aria-invalid=true`）；`notifyDetail` 保存后
  `cordis.patch.yml` 出现对应值，恢复默认后撤销；修改 `watchdogPollMs` 后关闭再打开设置页恢复草稿
  （`sessionStorage` 仅存 `{"watchdogPollMs":"2100"}`），放弃更改后清空；现有回归
  notify-text 10/10、dryrun 12/12、selftest 6/6、fault-injection 19/19 全过。

## 21. 运行状态区、定时备份参数与通知边界（2026-12-27）

- **只读运行状态区**：Host 用官方 `webServer` 服务注册 `GET /auto-restart-guard/status`
  （`kind:'exact'`，默认 `auth` required；不返回 sessionId / 路径）。返回：`generatedAt`、`corrupt`、
  `queueCount`、`round {id,status,startedAt,completedAt,recovered,attempts,recoveredFrom{kind,label}}`、
  `snapshotCount`、`supervisorRunning`、`backup {intervalHours,nextRunAt}`；`nextRunAt` 来自
  `Get-ScheduledTaskInfo DSHRescueAuto`，缓存 10 秒。设置页顶部新增「运行状态（只读）」卡片，
  10 秒自动刷新 + 窗口重新聚焦刷新，只读无操作入口。
- **定时备份间隔**：Config 新增 `backupIntervalHours`（1–24 整小时，默认 1，`.volatile()`）。
  `ensureScheduledTask(deployDir, hours)` 现在同时校验任务动作与触发间隔
  （`Triggers[0].Repetition.Interval` 应为 `PT<hours>H`），两者都匹配才 `ok`，否则（或任务不存在/非 Ready）
  重新注册。修复了原 `$dst` 路径经双反斜杠转义导致始终匹配失败、每次加载都重注册任务的问题。
  `apply` 启动时部署；watchdog tick 检测 `backupIntervalHours` / `rescueDeployDir` 变化后自动重新部署，
  因此保存后约一个 `watchdogPollMs` 内生效，无需重载插件。设置页救援组增加该字段并动态显示
  「定时备份计划」的间隔；`KeepAuto=96` 仍由救援脚本默认管理、不暴露；任务名固定 `DSHRescueAuto`。
- **通知去重与归档清理**：`round.notifiedSessions` 记录本轮已成功送达通知的 sessionId；重试时
  `sendOnce` / `fallbackScheduleNotify` 跳过这些会话，只补未送达；全部送达才置 `notifyDone=true`；
  旧状态缺该字段按空集合处理。`archivedRequests` 改为仅保存当前轮待补发请求（armed 分支清队列时
  覆盖而非拼接，并写 `archivedRoundId`）；通知全部送达后清空 `archivedRequests` 与 `archivedRoundId`；
  死区补发仅在该归档属于当前成功轮时执行。最终失败时监督进程归档亦写 `archivedRoundId`。
- **清理**：确认故障测试快照 `snapshot-20261227092113` 含 `maxAttempts: 999` 后删除（仅此一份）；
  当前快照链 9 份。旧文档口径（`schedule` 主通道 / `statePath`、`backupDir` / `running|recovering`）
  已在 §1/§2/§5/§6/§9/§13 修正为实际实现。
- **验证**：
  - `notify-retry-test.mjs` 4/4（A/C 首次成功、B 失败 → 重试只补 B → 全部完成；force 不再重复；
    旧状态缺 `notifiedSessions` 仍正常通知）。
  - `notify-text-test` 10/10、`dryrun` 12/12、`selftest` 6/6、`fault-injection` 19/19。
  - 只读接口（本机 127.0.0.1:6079 同源 fetch）：queue=0、round succeeded recovered=2、
    recoveredFrom=`snapshot-20261227091957`、snapshotCount=9、supervisorRunning=false、
    backup.intervalHours=1 + nextRunAt 有效；设置页出现「运行状态」卡片并正确显示各行。
  - 设置页新增「定时备份间隔（小时）」：保存 2 后 patch 出现 `backupIntervalHours: 2`，
    5 秒内 `DSHRescueAuto` 触发间隔变为 `PT2H` 且 NextRunTime 更新；点「恢复默认」后覆盖行消失、
    触发间隔回到 `PT1H`；之后调用 `ensureScheduledTask(..., 1)` 返回 `{fixed:false, detail:'ok'}`
    （不再无谓重注册）。
- **未做**：多会话部分失败/归档清理的真实重启复验（只有单元测试与代码核对）；Desktop 退出方式维持现状。
