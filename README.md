# 自动重启守护（auto-restart-guard）

[![DSH](https://img.shields.io/badge/DeepSeek%20Harness-0.3.x%20%7C%200.4.x-blue)](https://github.com/deepseek-ai/deepseek-harness)

一个 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）插件：让任意会话排队请求**安全重启宿主**。重启前执行安全检查与时间链快照备份，由独立监督进程执行重启；故障时按时间链回退配置并重试（健康基线最终兜底）；成功后向每个排队会话回传**详细通知**。自带设置页（含实时只读运行状态）与桌面救援工具自动部署。

## 功能

- **排队重启**：任何会话调用 `auto_restart_enqueue` 工具登记重启需求（`enqueue` / `cancel`），按会话去重；watchdog 在「队列非空 + 无正在运行 turn 的会话 + 无进行中轮次 + 无活跃监督进程」时自动触发。
- **重启前安全检查**：`cordis.yml` / `cordis.patch.yml` / `package.json` 存在性、可解析性（YAML/JSON）、无 BOM、时间链快照可读、健康基线可读，6 项全过才继续。
- **时间链备份**：重启前自动创建快照（含 sha256 manifest），滚动保留（默认 10 份，可配）；上次成功启动的配置单独保存为 `baseline-healthy` 永久保留。
- **独立监督进程**：以 detached 方式启动，核对宿主进程目标（pid / 进程树 / 可执行白名单）后受控结束宿主 → 等待 `killWaitSeconds` → 拉起新宿主 → 轮询健康标记。
- **故障自动回退**：健康检查超时按时间链从新到旧逐份回退快照并重拉，`maxAttempts` 用尽后仍以健康基线兜底；每轮失败记录差异文件与诊断日志。
- **详细通知**：成功后向每个排队会话投递通知，包含状态、轮次、耗时、重启前快照、回退版本、恢复记录（逐次尝试与差异文件）、日志路径、备份目录；三档详细度可配。通知按会话记录送达，重试只补未送达会话。
- **设置页**：DSH 设置面板新增「自动重启守护」页——运行状态（只读实时刷新）、通知、重启调优、救援与定时备份四组；带默认值/范围/生效时机提示、草稿保护、逐字段恢复默认。
- **定时备份**：自动注册 Windows 计划任务 `DSHRescueAuto`（间隔 1–24 小时可配），在 DSH 不在线时也按计划执行配置快照（保留 96 份）。
- **桌面救援入口**：自动部署 `Desktop\DSH救援\dsh-rescue.ps1` 与 `DSH救援.lnk`，提供 check / backup / restore / list / status 等手动救援命令。

## 安装

### 方式一：从本地目录（推荐用于开发）

```powershell
# 在 DSH 插件管理页「添加插件」输入本地路径，或使用 plugin_manager
# 也可以直接把仓库 clone 到任意目录后以 link 方式登记
git clone https://github.com/sir-feng/auto-restart-guard.git
```

然后在 profile 的 `package.json` 中登记（或经插件管理 UI 安装）：

```json
{
  "dependencies": {
    "@local/auto-restart-guard": "link:D:/path/to/auto-restart-guard"
  }
}
```

### 方式二：git 依赖

```json
{
  "dependencies": {
    "@local/auto-restart-guard": "github:sir-feng/auto-restart-guard"
  }
}
```

安装后在插件管理页启用即可。插件为 host + client 双端 bundle，无构建步骤，仅依赖 `@deepseek-ai/schemastery`（宿主自带生态包）。

## 使用

### 排队重启

任意会话中调用工具：

```
auto_restart_enqueue { "action": "enqueue", "reason": "安装新插件后需要重启" }
```

- 同一会话重复登记自动去重；`cancel` 取消本会话排队。
- 宿主空闲时自动开始重启；重启完成后每个排队会话会收到通知并被唤醒新一轮对话。
- ⚠️ **真实重启会结束当前宿主进程**：请在没有重要后台任务时使用。本插件已在真实环境验证正常路径与故障回退路径。

### 设置页

侧栏 → 设置 → **自动重启守护**：

| 分组 | 字段 | 说明 |
|---|---|---|
| 运行状态 | —（只读） | 排队数、最近轮次、回退版本、快照份数、监督进程、下次定时备份；10 秒自动刷新 |
| 通知 | `notifyDetail` | 通知详细程度：`full`（详细排错，默认）/ `brief`（简要）/ `minimal`（仅「已重启」） |
| 重启调优 | `watchdogPollMs` | 守护轮询间隔（毫秒），保存后即时生效，默认 2000 |
| | `healthPollMs` | 监督进程健康检查间隔（毫秒），默认 2000 |
| | `killWaitSeconds` | 结束宿主后等待秒数，默认 20 |
| | `healthTimeoutSeconds` | 健康检查超时秒数，默认 60 |
| | `maxAttempts` | 恢复尝试上限，默认 3（健康基线始终最后兜底） |
| | `backupRetention` | 时间链快照保留份数，默认 10 |
| 救援与定时备份 | `rescueDeployDir` | 救援脚本部署目录，默认 `Desktop\DSH救援` |
| | `backupIntervalHours` | 定时备份间隔（小时），默认 1，范围 1–24 |

所有字段带默认值/范围/生效时机提示；支持草稿保存、逐字段恢复默认、未保存离开提示。

### 手动救援

桌面双击 `DSH救援` 快捷方式，或命令行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\Desktop\DSH救援\dsh-rescue.ps1" status
# check | backup | restore | list | install | uninstall | clean | menu
```

## 架构

```
宿主进程内（Host + Client bundle）              独立监督进程（detached）
──────────────────────────────                ────────────────────────
auto_restart_enqueue 工具（全局）               ① 核对目标宿主进程（pid/树/exe）
watchdog（队列+空闲+锁判定）                    ② 受控结束宿主（排除自身子树）
安全检查（BOM/YAML/JSON/快照/基线）              ③ 写 armed 标记 → 确认退出
时间链快照 backups/snapshot-<ts>/               ④ 等 killWaitSeconds → 拉起新宿主
┌─ 触发：spawn 监督进程 ───────────────────→   ⑤ 轮询健康标记（healthy 写入即成功）
│                                              ⑥ 失败 → 时间链回退 → 重拉（≤ maxAttempts）
宿主恢复，插件重新加载                           ⑦ 基线兜底；终局失败保留现场+诊断
  ├─ armed 分支：标记 succeeded → 按会话通知
  └─ 更新健康基线、清空归档队列
浏览器端设置页（settings.section slot）
```

- **状态文件**：`<DSH_PROFILE_DIR>/auto-restart-guard/state.json`（原子写、损坏不静默重建）——监督进程与插件交接的唯一事实源。
- **通知通道**：新宿主插件 `resolveAgent(sessionId)` → `agent.followup(文本)` 直接唤醒原会话；`sessionAutoResume` 软集成可选、不硬依赖。
- **就绪信号**：不猜端口——新宿主插件把 healthy 标记写入状态文件，监督进程轮询该标记。
- **Desktop 边界**：DSH Desktop 外壳无宿主→外壳重启通道（插件自退会被外壳判为异常），因此受控结束经目标核对后执行；详见 `DESIGN.md` §20。

## 目录结构

```
auto-restart-guard/
├── index.js              # Host 插件入口：工具注册、watchdog、状态接口、配置
├── client.js             # 浏览器端设置页（settings.section + configForms）
├── lib/
│   ├── state.js          # state.json 原子读写、队列、轮次
│   ├── checks.js         # 重启前安全检查
│   ├── backup.js         # 时间链快照、健康基线、回溯恢复算法
│   ├── notify.js         # 通知投递、按会话去重、软集成
│   ├── notify-text.js    # 通知文本生成（full/brief/minimal）
│   ├── rescue-deploy.js  # 救援脚本/入口/计划任务部署自检
│   └── rescue/dsh-rescue.ps1  # 桌面救援脚本（单一权威源）
├── bin/supervise.js      # 独立监督进程（CLI + selftest）
├── scripts/              # 干跑、故障注入、单测脚本
├── locale/               # 设置页与插件元数据文案（zh/en）
└── DESIGN.md / IMPLEMENTATION.md  # 设计与实施文档（含全部实测记录）
```

## 测试

```powershell
node scripts/dryrun.mjs            # 干跑集成验证（不碰真实宿主）
node bin/supervise.js --selftest   # 监督进程自测
node scripts/fault-injection-test.mjs  # 故障注入（备份/回退）
node scripts/notify-text-test.mjs  # 通知文本单测
node scripts/notify-retry-test.mjs # 多会话通知重试去重单测
```

当前基线：dryrun 12/12、selftest 6/6、fault-injection 19/19、notify-text 10/10、notify-retry 4/4。

## 已验证

- 真实宿主重启（正常路径）：首次尝试成功，通知字段完整（round-1798361859223）。
- 真实故障回退：注入非法插件配置 → 健康超时 → 第 1 次恢复失败 → 第 2 次回退干净快照成功，通知显示回退版本与恢复记录（round-1798363273213）。
- 设置页实机验证：字段回显、保存持久化、恢复默认、越界拦截、草稿恢复、运行状态实时刷新。
- 详见 `DESIGN.md` §15–§21 与 `IMPLEMENTATION.md`。

## 兼容性

- DSH：`^0.3.0-rc.2 || ^0.4.0-rc.1`（已在 0.3.0-rc.4 Desktop 实测）
- 平台：Windows（计划任务、受控结束、PowerShell 救援部署均按 Windows 实现并实测）
- 权限：插件仅在**用户同意**后执行真实重启；状态与日志写入 profile 的 `auto-restart-guard/` 目录，救援脚本部署到 `rescueDeployDir` 指定的桌面目录
