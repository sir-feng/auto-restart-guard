/**
 * lib/rescue-deploy.js —— 救援脚本桌面部署 + 自检（合并第 2 项，M-A 范围）。
 *
 * 设计（用户 2026-12-21 拍板）：
 *   - 救援执行体留在 DSH 外部（桌面固定目录），DSH 崩溃后依然可用；
 *   - 脚本源码单一权威源 = 本插件 lib/rescue/dsh-rescue.ps1（带 UTF-8 BOM）；
 *   - 桌面只留一个入口 .lnk（指向桌面脚本 menu）；
 *   - 自检：启动时比对 sha256 + BOM，缺失/被改/编码坏 → 从插件源重装；
 *   - 计划任务 DSHRescueAuto 动作自带自愈（DSH 不在线时段兜底）。
 *
 * 依赖：node:fs / node:path / node:child_process，零第三方依赖，UTF-8 无 BOM。
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const LOG = '[auto-restart-guard/rescue-deploy]';

/** 插件内置源脚本（byte-exact 复制源，带 BOM）。 */
const SOURCE_PS1 = join(import.meta.dirname, 'rescue', 'dsh-rescue.ps1');

/** 计划任务名（自动备份，脚本自愈后执行 backup -Auto）。 */
export const TASK_NAME = 'DSHRescueAuto';

/** 计算文件 sha256。 */
function sha256(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

/** 读前 3 字节判断 UTF-8 BOM。 */
function hasBom(p) {
  try {
    const b = readFileSync(p);
    return b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf;
  } catch {
    return false;
  }
}

/**
 * 确保部署的脚本与源一致；不一致（缺失/被改/无 BOM）即从插件源重装。
 * @returns {Promise<{ deployed: boolean, reason: string }>}
 */
export async function ensureScriptDeployed(deployDir) {
  const dst = join(deployDir, 'dsh-rescue.ps1');
  let needsDeploy = false;
  let reason = '';
  try {
    if (!existsSync(dst)) { needsDeploy = true; reason = 'missing'; }
    else if (sha256(dst) !== sha256(SOURCE_PS1)) { needsDeploy = true; reason = 'content mismatch'; }
    else if (!hasBom(dst)) { needsDeploy = true; reason = 'BOM missing'; }
  } catch (err) {
    needsDeploy = true;
    reason = `read error: ${String(err?.message ?? err)}`;
  }
  if (!needsDeploy) return { deployed: false, reason: 'ok' };
  mkdirSync(deployDir, { recursive: true });
  writeFileSync(dst, readFileSync(SOURCE_PS1));
  console.log(`${LOG} 已重装桌面救援脚本（${reason}）：\n  ${dst}`);
  return { deployed: true, reason };
}

/**
 * 确保桌面入口 .lnk 存在且指向 deployDir/dsh-rescue.ps1（menu）。
 * 用 PowerShell WScript.Shell 创建/修正；已存在且 TargetPath 正确则不动。
 * @returns {Promise<{ fixed: boolean, detail: string }>}
 */
export async function ensureDesktopShortcut(deployDir) {
  const ps1 = join(deployDir, 'dsh-rescue.ps1');
  const desktop = join(homedir(), 'Desktop');
  const lnk = join(desktop, 'DSH救援.lnk');
  // PS 单引号字符串中反斜杠是字面量，无需转义；只转义单引号。
  const q = (s) => String(s).replace(/'/g, "''");
  const ps = [
    `$ErrorActionPreference='Stop'`,
    `$sh=New-Object -ComObject WScript.Shell`,
    `$lnk='${q(lnk)}'`,
    `$t='${q(ps1)}'`,
    `if(Test-Path $lnk){ $c=$sh.CreateShortcut($lnk); if($c.TargetPath -eq 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe' -and $c.Arguments -like '*$t*menu*'){ Write-Output 'ok'; exit 0 } }`,
    `$c=$sh.CreateShortcut($lnk)`,
    `$c.TargetPath='C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'`,
    `$c.Arguments='-NoProfile -ExecutionPolicy Bypass -File "${q(ps1)}" menu'`,
    `$c.WorkingDirectory='${q(deployDir)}'`,
    `$c.Description='DSH 救援（体检/备份/回滚）'`,
    `$c.Save()`,
    `Write-Output 'created'`,
  ].join('\n');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) return { fixed: false, detail: `lnk fix failed: ${String(r.stderr ?? r.stdout ?? '').slice(0, 200)}` };
  return { fixed: r.stdout.trim() === 'created', detail: r.stdout.trim() };
}

/**
 * 确保计划任务 DSHRescueAuto 存在且动作指向桌面脚本（自带自愈后 backup -Auto）。
 * 动作序列：比对 sha256 → 必要时 Copy-Item → 执行 backup -Auto。
 * @param {number} [backupIntervalHours] 定时备份间隔（1–24 小时，默认 1）
 * @returns {Promise<{ fixed: boolean, detail: string }>}
 */
export async function ensureScheduledTask(deployDir, backupIntervalHours = 1) {
  const ps1 = join(deployDir, 'dsh-rescue.ps1');
  const src = SOURCE_PS1;
  const psq = (s) => String(s).replace(/'/g, "''");
  const hours = Math.min(24, Math.max(1, Math.round(Number(backupIntervalHours) || 1)));
  const expectedInterval = `PT${hours}H`;
  const ps = [
    `$ErrorActionPreference='Stop'`,
    `$t='${TASK_NAME}'`,
    `$src='${psq(src)}'`,
    `$dst='${psq(ps1)}'`,
    `$existing = Get-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue`,
    `if($existing -and $existing.State -eq 'Ready'){`,
    `  $a = $existing.Actions[0].Execute + ' ' + $existing.Actions[0].Arguments`,
    `  $rep = ''`,
    `  if($existing.Triggers -and $existing.Triggers.Count -gt 0 -and $existing.Triggers[0].Repetition){ $rep = [string]$existing.Triggers[0].Repetition.Interval }`,
    `  if($a -like "*$dst*backup*" -and $rep -ieq '${expectedInterval}'){ Write-Output 'ok'; exit 0 }`,
    `}`,
    // 注意：$cmd 里的路径必须**烘焙进命令文本**（JS 模板 ${} 插值），
    // 不能引用注册脚本的 $src/$dst 变量——任务真正执行时是全新 powershell 会话，
    // 那些变量不存在（M-A 实施实测：23:28 那次运行自愈失效、备份未产出）。
    `$cmd = 'if((Get-FileHash "${src}").Hash -ne (Get-FileHash "${ps1}").Hash){Copy-Item "${src}" "${ps1}" -Force}; & "${ps1}" backup -Auto'`,
    `$arg = '-NoProfile -ExecutionPolicy Bypass -Command "' + $cmd + '"'`,
    `$act = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $arg`,
    `$trg = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Hours ${hours})`,
    `$set = New-ScheduledTaskSettingsSet -StartWhenAvailable -DontStopOnIdleEnd`,
    `Register-ScheduledTask -TaskName $t -Action $act -Trigger $trg -Settings $set -Force | Out-Null`,
    `Write-Output 'created'`,
  ].join('\n');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true });
  if (r.status !== 0) return { fixed: false, detail: `task fix failed: ${String(r.stderr ?? r.stdout ?? '').slice(0, 200)}` };
  return { fixed: r.stdout.trim() === 'created', detail: r.stdout.trim() };
}

/**
 * 一键入口：确保脚本部署 + 桌面入口 + 计划任务全部就位。
 * @param {{ rescueDeployDir?: string, backupIntervalHours?: number }} [config] 部署目录（缺省 <Desktop>/DSH救援）与备份间隔小时数
 */
export async function ensureRescueDeployed(config = {}) {
  const deployDir = config.rescueDeployDir || join(homedir(), 'Desktop', 'DSH救援');
  const backupIntervalHours = Math.min(24, Math.max(1, Math.round(Number(config.backupIntervalHours) || 1)));
  const results = [];
  const s = await ensureScriptDeployed(deployDir);
  results.push({ step: 'script', ...s });
  const l = await ensureDesktopShortcut(deployDir);
  results.push({ step: 'shortcut', ...l });
  const t = await ensureScheduledTask(deployDir, backupIntervalHours);
  results.push({ step: 'task', ...t });
  console.log(`${LOG} 部署自检完成：${results.map((x) => `${x.step}=${x.fixed ? 'fixed' : 'ok'}`).join(', ')}`);
  return results;
}
