/**
 * 自动重启守护 —— 浏览器端设置页。
 *
 * 以 DSH 客户端模块格式直接编写（无构建）：向官方 `settings.section` slot 注册
 * 「自动重启守护」页面，通过 `ctx.configForms` 读写本插件的 Config（volatile 字段），
 * 保存走 Host 校验并持久化到 profile patch。
 */
window.__ModuleLoader__.load({
  id: '@local/auto-restart-guard',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useMemo, useSyncExternalStore } = React;

    const NS = 'auto-restart-guard';
    const SECTION_ID = 'auto-restart-guard';
    const DRAFT_KEY = `${NS}:settings-draft`;

    const zh = {
      title: '自动重启守护',
      intro: '调整守护插件的重启与通知参数。保存后写入当前 profile 配置。',
      banner: '生效时机：守护轮询间隔保存后即时生效；其余参数下一轮重启时生效，进行中的轮次不受影响。',
      loading: '正在读取配置…',
      unavailable: '当前不可用：找不到本插件的配置项。',
      save: '保存',
      saving: '保存中…',
      saved: '已保存',
      resetDone: '已恢复默认',
      discarded: '已放弃更改',
      draftRestored: '已恢复上次未保存的更改',
      noChanges: '没有修改',
      unsaved: '有未保存的更改',
      footerNote: '仅保存修改过的字段',
      invalid: '输入无效：',
      saveRejected: '保存被拒绝，请检查输入后重试',
      conflict: '配置已被其他窗口更新，请刷新或重新加载后再保存',
      saveFailed: '保存失败：',
      readonly: '当前配置为只读，无法保存',
      overridden: '已覆盖',
      reset: '恢复默认',
      discard: '放弃更改',
      'group.notify': '通知',
      'group.tuning': '重启调优',
      'group.rescue': '救援与定时备份',
      'tag.basic': '基本',
      'tag.usuallyUnchanged': '通常无需修改',
      'subgroup.polling': '触发与轮询',
      'subgroup.recovery': '恢复与备份',
      'fields.notifyDetail': '重启通知详细程度',
      'fields.watchdogPollMs': '守护轮询间隔（毫秒）',
      'fields.healthPollMs': '监督进程健康检查间隔（毫秒）',
      'fields.killWaitSeconds': '结束宿主后等待（秒）',
      'fields.healthTimeoutSeconds': '健康检查超时（秒）',
      'fields.maxAttempts': '恢复尝试上限',
      'fields.backupRetention': '快照保留份数',
      'fields.rescueDeployDir': '救援脚本部署目录',
      'fields.backupIntervalHours': '定时备份间隔（小时）',
      'hints.notifyDetail': '重启成功后发回原会话的通知详细度；默认“详细”。',
      'hints.watchdogPollMs': '检查是否有排队重启请求的周期；保存后即时生效。默认 2000，范围 100–60000，须为 100 的倍数。',
      'hints.healthPollMs': '监督进程拉起宿主后检查健康标记的间隔；下一轮生效。默认 2000，范围 100–60000。',
      'hints.killWaitSeconds': '确认宿主退出后等待多久再拉起；下一轮生效。默认 20。过小可能导致进程或端口未完全释放。',
      'hints.healthTimeoutSeconds': '超时后进入恢复流程；下一轮生效。默认 60，范围 5–600。',
      'hints.maxAttempts': '一轮内最多尝试几份旧快照；下一轮生效。默认 3，范围 1–20。健康基线始终最后兜底，调大恢复更久。',
      'hints.backupRetention': '下一轮创建快照时按新值清理旧快照；默认 10，范围 1–200。调低可能移除更早的回退点。',
      'hints.rescueDeployDir': '修改后会自动重新部署脚本、桌面入口和计划任务。默认 Desktop\\DSH救援。',
      'hints.backupIntervalHours': '自动备份的频率；保存后自动重新注册计划任务。默认 1，范围 1–24。',
      'options.full': '详细（含恢复记录与日志路径）',
      'options.brief': '简要（状态·耗时·回退版本）',
      'options.minimal': '仅「已重启」',
      'readonly.label': '定时备份计划',
      'readonly.tag': '只读',
      'readonly.value': 'DSHRescueAuto · 每 {hours} 小时 · 保留 96 份',
      'readonly.hint': '保留份数暂由救援脚本管理，暂未开放调整。',
      'status.title': '运行状态',
      'status.tag': '只读',
      'status.loading': '正在读取运行状态…',
      'status.unavailable': '运行状态暂不可用',
      'status.updated': '更新于 {time} · 每 10 秒自动刷新',
      'status.refreshFailed': '刷新失败',
      'status.corrupt': '状态文件损坏，运行数据不可读',
      'status.queue': '排队请求',
      'status.queueValue': '{n} 项',
      'status.round': '最近轮次',
      'status.roundNone': '暂无记录',
      'status.roundPending': '进行中',
      'status.roundSucceeded': '成功',
      'status.roundFailed': '失败',
      'status.roundRecovered': '成功（经 {n} 次恢复尝试，已回退）',
      'status.rollback': '回退版本',
      'status.rollbackNone': '无',
      'status.rollbackUnknown': '未知（旧记录）',
      'status.rollbackBaseline': '健康基线（{label}）',
      'status.snapshots': '时间链快照',
      'status.snapshotsValue': '{n} 份',
      'status.supervisor': '监督进程',
      'status.supervisorRunning': '运行中',
      'status.supervisorIdle': '未运行',
      'status.nextBackup': '下次定时备份',
      'status.nextBackupUnknown': '未知',
    };
    const en = {
      title: 'Auto-restart guard',
      intro: 'Adjust restart and notification settings. Saving writes to the current profile configuration.',
      banner: 'Takes effect: the watchdog poll interval applies immediately after saving; other parameters apply to the next restart round. An in-progress round is not affected.',
      loading: 'Loading configuration…',
      unavailable: 'Unavailable: this plugin has no configuration entry.',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved',
      resetDone: 'Restored default',
      discarded: 'Changes discarded',
      draftRestored: 'Restored unsaved changes from this tab',
      noChanges: 'No changes',
      unsaved: 'Unsaved changes',
      footerNote: 'Only modified fields are saved',
      invalid: 'Invalid input: ',
      saveRejected: 'Save was rejected; check the values and try again',
      conflict: 'Configuration was updated in another window. Refresh or reload before saving.',
      saveFailed: 'Save failed: ',
      readonly: 'Configuration is read-only',
      overridden: 'overridden',
      reset: 'Reset',
      discard: 'Discard',
      'group.notify': 'Notifications',
      'group.tuning': 'Restart tuning',
      'group.rescue': 'Rescue & scheduled backup',
      'tag.basic': 'Basic',
      'tag.usuallyUnchanged': 'Usually no change needed',
      'subgroup.polling': 'Trigger & polling',
      'subgroup.recovery': 'Recovery & backups',
      'fields.notifyDetail': 'Restart notice detail',
      'fields.watchdogPollMs': 'Watchdog poll interval (ms)',
      'fields.healthPollMs': 'Supervisor health poll interval (ms)',
      'fields.killWaitSeconds': 'Wait after host exit (s)',
      'fields.healthTimeoutSeconds': 'Health check timeout (s)',
      'fields.maxAttempts': 'Recovery attempt limit',
      'fields.backupRetention': 'Snapshots to keep',
      'fields.rescueDeployDir': 'Rescue script deploy directory',
      'fields.backupIntervalHours': 'Scheduled backup interval (hours)',
      'hints.notifyDetail': 'How much detail the notice carries back to the original session; default Detailed.',
      'hints.watchdogPollMs': 'How often queued restart requests are checked; applies immediately after saving. Default 2000, range 100–60000, in multiples of 100.',
      'hints.healthPollMs': 'How often the supervisor polls for the health marker after launch; applies to the next round. Default 2000, range 100–60000.',
      'hints.killWaitSeconds': 'Delay between confirmed host exit and relaunch; applies to the next round. Default 20. Too small may leave processes or ports unreleased.',
      'hints.healthTimeoutSeconds': 'Timeout before recovery starts; applies to the next round. Default 60, range 5–600.',
      'hints.maxAttempts': 'Old snapshots tried in one round; applies to the next round. Default 3, range 1–20. The healthy baseline is always the final fallback; larger values take longer.',
      'hints.backupRetention': 'Older snapshots are pruned when the next snapshot is created; default 10, range 1–200. Lowering it may remove earlier rollback points.',
      'hints.rescueDeployDir': 'Redeploys the script, desktop shortcut and scheduled task automatically after saving. Default Desktop\\DSH救援.',
      'hints.backupIntervalHours': 'How often automatic backups run; saving re-registers the scheduled task. Default 1, range 1–24.',
      'options.full': 'Detailed (recovery records and log path)',
      'options.brief': 'Brief (status · duration · rollback)',
      'options.minimal': 'Notice text only',
      'readonly.label': 'Scheduled backup',
      'readonly.tag': 'Read-only',
      'readonly.value': 'DSHRescueAuto · every {hours}h · keeps 96 snapshots',
      'readonly.hint': 'Retention is managed by the rescue script and is not configurable here yet.',
      'status.title': 'Runtime status',
      'status.tag': 'Read-only',
      'status.loading': 'Loading runtime status…',
      'status.unavailable': 'Runtime status is unavailable',
      'status.updated': 'Updated at {time} · refreshes every 10s',
      'status.refreshFailed': 'refresh failed',
      'status.corrupt': 'State file is corrupt; runtime status is unreadable',
      'status.queue': 'Queued requests',
      'status.queueValue': '{n} item(s)',
      'status.round': 'Latest round',
      'status.roundNone': 'No record yet',
      'status.roundPending': 'In progress',
      'status.roundSucceeded': 'Succeeded',
      'status.roundFailed': 'Failed',
      'status.roundRecovered': 'Succeeded after {n} recovery attempts (rolled back)',
      'status.rollback': 'Rollback version',
      'status.rollbackNone': 'None',
      'status.rollbackUnknown': 'Unknown (legacy record)',
      'status.rollbackBaseline': 'Healthy baseline ({label})',
      'status.snapshots': 'Snapshot chain',
      'status.snapshotsValue': '{n} snapshot(s)',
      'status.supervisor': 'Supervisor process',
      'status.supervisorRunning': 'Running',
      'status.supervisorIdle': 'Not running',
      'status.nextBackup': 'Next scheduled backup',
      'status.nextBackupUnknown': 'Unknown',
    };

    const FIELDS = [
      { key: 'notifyDetail', type: 'select', options: ['full', 'brief', 'minimal'] },
      { key: 'watchdogPollMs', type: 'number', min: 100, max: 60000, step: 100, integer: true },
      { key: 'healthPollMs', type: 'number', min: 100, max: 60000, step: 100, integer: true },
      { key: 'killWaitSeconds', type: 'number', min: 0, max: 600, step: 1, integer: true },
      { key: 'healthTimeoutSeconds', type: 'number', min: 5, max: 600, step: 1, integer: true },
      { key: 'maxAttempts', type: 'number', min: 1, max: 20, step: 1, integer: true },
      { key: 'backupRetention', type: 'number', min: 1, max: 200, step: 1, integer: true },
      { key: 'rescueDeployDir', type: 'text' },
      { key: 'backupIntervalHours', type: 'number', min: 1, max: 24, step: 1, integer: true },
    ];
    const FIELD_BY_KEY = Object.fromEntries(FIELDS.map((f) => [f.key, f]));

    const SECTIONS = [
      { id: 'notify', titleKey: 'group.notify', tagKey: 'tag.basic', fields: ['notifyDetail'] },
      {
        id: 'tuning',
        titleKey: 'group.tuning',
        tagKey: 'tag.usuallyUnchanged',
        subgroups: [
          { titleKey: 'subgroup.polling', fields: ['watchdogPollMs', 'healthPollMs'] },
          { titleKey: 'subgroup.recovery', fields: ['killWaitSeconds', 'healthTimeoutSeconds', 'maxAttempts', 'backupRetention'] },
        ],
      },
      { id: 'rescue', titleKey: 'group.rescue', tagKey: 'tag.usuallyUnchanged', fields: ['rescueDeployDir', 'backupIntervalHours'], readonlyRow: true },
    ];

    const CSS = `
      .arg-root { width: 100%; min-width: 0; display: flex; flex-direction: column; gap: 22px; padding: 6px 0 0; color: var(--dsw-alias-label-primary, #0f1115); }
      .arg-header { display: flex; flex-direction: column; gap: 6px; }
      .arg-title { margin: 0; font-size: 18px; font-weight: 500; line-height: 28px; }
      .arg-intro { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary, #81858c); }
      .arg-banner { display: flex; align-items: flex-start; gap: 8px; margin-top: 2px; padding: 9px 12px; border: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,0.1)); border-radius: var(--dsw-radius-md, 12px); background: var(--dsw-alias-bg-module-platform, #f5f6f7); color: var(--dsw-alias-label-secondary, #61666b); font-size: 12px; line-height: 18px; }
      .arg-banner-dot { flex: none; width: 6px; height: 6px; margin-top: 6px; border-radius: 50%; background: var(--dsw-alias-button-info-fill, #4176e6); }
      .arg-group { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
      .arg-group-head { display: flex; align-items: center; gap: 8px; padding-left: 2px; }
      .arg-group-title { margin: 0; font-size: 13px; font-weight: 500; line-height: 22px; }
      .arg-group-tag { font-size: 11px; line-height: 18px; color: var(--dsw-alias-label-tertiary, #81858c); }
      .arg-card { min-width: 0; padding: 0 16px; border: 0.5px solid var(--dsw-alias-settings-card-stroke, rgba(0,0,0,0.16)); border-radius: var(--dsw-radius-xl, 20px); background: var(--dsw-alias-settings-card-fill, #fff); }
      .arg-subhead { margin: 10px 0 0; font-size: 12px; font-weight: 500; line-height: 18px; color: var(--dsw-alias-label-tertiary, #81858c); }
      .arg-row + .arg-subhead { margin-top: 2px; padding-top: 10px; border-top: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,0.1)); }
      .arg-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; flex-wrap: wrap; padding: 12px 0; }
      .arg-row + .arg-row { border-top: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,0.1)); }
      .arg-row-main { flex: 1 1 190px; min-width: 0; }
      .arg-label-line { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-height: 22px; }
      .arg-label { font-size: 13.5px; font-weight: 500; line-height: 22px; color: var(--dsw-alias-label-primary, #0f1115); }
      .arg-badge { display: inline-flex; align-items: center; height: 18px; padding: 0 6px; border: 1px solid var(--dsw-alias-border-l4, rgba(0,0,0,0.16)); border-radius: 99px; font-size: 10.5px; line-height: 1; color: var(--dsw-alias-label-tertiary, #81858c); }
      .arg-hint { margin-top: 2px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary, #81858c); }
      .arg-hint-invalid { color: var(--dsw-alias-state-error-primary, #ec1313); }
      .arg-control { flex: none; padding-top: 1px; }
      .arg-input { width: 100%; height: 36px; box-sizing: border-box; padding: 0 12px; border: 1px solid transparent; border-radius: var(--dsw-radius-md, 12px); background: var(--dsw-alias-bg-module-platform, #f5f6f7); color: var(--dsw-alias-label-primary, #0f1115); font: inherit; font-size: 14px; line-height: 22px; }
      .arg-input:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(38,49,72,0.06)); }
      .arg-input:focus-visible { outline: 2px solid var(--dsw-alias-border-selected, #adb2b8); outline-offset: 1px; }
      .arg-input[aria-invalid="true"] { border-color: var(--dsw-alias-state-error-primary, #ec1313); }
      .arg-input:disabled { opacity: 0.55; cursor: not-allowed; }
      input.arg-input[type="number"] { appearance: textfield; -moz-appearance: textfield; }
      input.arg-input[type="number"]::-webkit-outer-spin-button, input.arg-input[type="number"]::-webkit-inner-spin-button { -webkit-appearance: none; margin: 0; }
      select.arg-input { appearance: none; -webkit-appearance: none; padding-right: 32px; cursor: pointer; }
      select.arg-input:disabled { cursor: not-allowed; }
      .arg-select-wrap { position: relative; }
      .arg-select-chevron { position: absolute; right: 13px; top: 50%; width: 7px; height: 7px; margin-top: -5px; border-right: 1.5px solid var(--dsw-alias-label-tertiary, #81858c); border-bottom: 1.5px solid var(--dsw-alias-label-tertiary, #81858c); transform: rotate(45deg); pointer-events: none; }
      .arg-link, .arg-btn { font: inherit; cursor: pointer; }
      .arg-link { padding: 0; border: none; background: transparent; color: var(--dsw-alias-label-tertiary, #81858c); font-size: 12px; line-height: 18px; text-decoration: underline; text-underline-offset: 2px; }
      .arg-link:hover:not(:disabled) { color: var(--dsw-alias-label-primary, #0f1115); }
      .arg-link:disabled { opacity: 0.45; cursor: default; }
      .arg-btn { height: 32px; display: inline-flex; align-items: center; justify-content: center; padding: 0 12px; border: none; border-radius: 8px; background: transparent; color: var(--dsw-alias-label-secondary, #61666b); font-size: 13px; line-height: 22px; }
      .arg-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, rgba(38,49,72,0.06)); color: var(--dsw-alias-label-primary, #0f1115); }
      .arg-btn:disabled { opacity: 0.45; cursor: default; }
      .arg-btn-primary { padding: 0 18px; background: var(--dsw-alias-button-info-fill, #4176e6); color: var(--dsw-alias-label-primary-foreground, #fff); font-weight: 500; }
      .arg-btn-primary:hover:not(:disabled) { background: var(--dsw-alias-button-info-hover, #7aaaff); color: var(--dsw-alias-label-primary-foreground, #fff); }
      .arg-link:focus-visible, .arg-btn:focus-visible { outline: 2px solid var(--dsw-alias-border-selected, #adb2b8); outline-offset: 2px; }
      .arg-footer { position: sticky; bottom: 0; z-index: 2; display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; margin: 2px -24px -24px; padding: 11px 24px; border-top: 1px solid var(--dsw-alias-border-l2, rgba(0,0,0,0.1)); background: var(--dsw-alias-bg-layer-2, #ffffff); }
      .arg-footer-status { flex: 1 1 180px; min-width: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary, #81858c); }
      .arg-footer-actions { display: flex; align-items: center; gap: 8px; flex: none; }
      .arg-state { margin: 0; font-size: 13px; line-height: 22px; color: var(--dsw-alias-label-secondary, #61666b); }
    `;

    function snapshotFieldValue(snapshot, key) {
      const value = snapshot && snapshot.value && typeof snapshot.value === 'object' ? snapshot.value[key] : undefined;
      return value === undefined || value === null ? '' : String(value);
    }

    function snapshotValues(snapshot) {
      const out = {};
      for (const f of FIELDS) out[f.key] = snapshotFieldValue(snapshot, f.key);
      return out;
    }

    function isOverridden(snapshot, key) {
      return !!(snapshot && snapshot.user && typeof snapshot.user === 'object'
        && Object.prototype.hasOwnProperty.call(snapshot.user, key));
    }

    function validate(field, raw) {
      if (field.type === 'number') {
        if (String(raw).trim() === '') return null;
        const n = Number(raw);
        if (!Number.isFinite(n)) return null;
        if (field.integer && !Number.isInteger(n)) return null;
        if (n < field.min || n > field.max) return null;
        if (Number.isFinite(field.step) && field.step > 1 && n % field.step !== 0) return null;
        return n;
      }
      if (field.type === 'select') return field.options.includes(raw) ? raw : null;
      const s = String(raw ?? '').trim();
      return s === '' ? null : s;
    }

    function readStoredDraft() {
      try {
        const raw = sessionStorage.getItem(DRAFT_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        const out = {};
        for (const f of FIELDS) {
          if (typeof parsed[f.key] === 'string') out[f.key] = parsed[f.key];
        }
        return Object.keys(out).length > 0 ? out : null;
      } catch {
        return null;
      }
    }

    function clearStoredDraft() {
      try { sessionStorage.removeItem(DRAFT_KEY); } catch { /* 隐私模式等场景忽略 */ }
    }

    function storeDraft(draft) {
      try {
        if (draft) sessionStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
        else sessionStorage.removeItem(DRAFT_KEY);
      } catch { /* 隐私模式等场景忽略 */ }
    }

    function FieldRow(props) {
      const { field, value, overridden, disabled, invalid, onChange, onReset, t } = props;
      const id = `arg-${field.key}`;
      const hintId = `${id}-hint`;
      let control;
      if (field.type === 'select') {
        control = h('div', { className: 'arg-select-wrap' },
          h('select', {
            id, className: 'arg-input', value, disabled,
            'aria-invalid': invalid ? 'true' : 'false',
            'aria-describedby': hintId,
            onChange: (e) => onChange(e.target.value),
          }, field.options.map((o) => h('option', { key: o, value: o }, t(`options.${o}`)))),
          h('span', { className: 'arg-select-chevron', 'aria-hidden': 'true' }),
        );
      } else {
        control = h('input', {
          id, className: 'arg-input',
          type: field.type === 'number' ? 'number' : 'text',
          value, disabled,
          'aria-invalid': invalid ? 'true' : 'false',
          'aria-describedby': hintId,
          ...(field.type === 'number'
            ? { min: field.min, max: field.max, step: field.step, inputMode: 'numeric' }
            : { spellCheck: false, autoComplete: 'off' }),
          onChange: (e) => onChange(e.target.value),
        });
      }
      const controlWidth = field.type === 'number' ? '112px' : '240px';
      return h('div', { className: 'arg-row' },
        h('div', { className: 'arg-row-main' },
          h('div', { className: 'arg-label-line' },
            h('label', { className: 'arg-label', htmlFor: id }, t(`fields.${field.key}`)),
            overridden ? h('span', { className: 'arg-badge' }, t('overridden')) : null,
            overridden
              ? h('button', { type: 'button', className: 'arg-link', disabled, onClick: onReset }, t('reset'))
              : null,
          ),
          h('div', { id: hintId, className: 'arg-hint' }, t(`hints.${field.key}`)),
        ),
        h('div', { className: 'arg-control', style: { width: controlWidth } }, control),
      );
    }

    function ReadonlyRow({ t, intervalHours }) {
      const hours = String(intervalHours || '1');
      return h('div', { className: 'arg-row' },
        h('div', { className: 'arg-row-main' },
          h('div', { className: 'arg-label-line' },
            h('span', { className: 'arg-label' }, t('readonly.label')),
            h('span', { className: 'arg-badge' }, t('readonly.tag')),
          ),
          h('div', { className: 'arg-hint' }, t('readonly.hint')),
        ),
        h('div', { className: 'arg-control', style: { width: '240px' } },
          h('span', {
            style: {
              display: 'inline-block', paddingTop: '8px', textAlign: 'right',
              fontSize: '12px', lineHeight: '18px',
              color: 'var(--dsw-alias-label-secondary, #61666b)',
            },
          }, t('readonly.value').replace('{hours}', hours)),
        ),
      );
    }

    function formatClock(iso, withDate) {
      if (typeof iso !== 'string' || iso === '') return null;
      const d = new Date(iso);
      if (!Number.isFinite(d.getTime())) return null;
      return withDate
        ? d.toLocaleString([], { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
        : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
    }

    function StatusCard({ t }) {
      const [status, setStatus] = useState({ state: 'loading', data: null, error: '' });

      useEffect(() => {
        let cancelled = false;
        const load = async () => {
          try {
            const res = await fetch('/auto-restart-guard/status', {
              credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/json' },
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            if (!cancelled) setStatus({ state: 'ready', data, error: '' });
          } catch (err) {
            if (!cancelled) {
              setStatus((prev) => (prev.data
                ? { ...prev, error: String(err && err.message ? err.message : err) }
                : { state: 'unavailable', data: null, error: String(err && err.message ? err.message : err) }));
            }
          }
        };
        void load();
        const timer = setInterval(() => { if (document.visibilityState !== 'hidden') void load(); }, 10000);
        const onFocus = () => { void load(); };
        window.addEventListener('focus', onFocus);
        return () => { cancelled = true; clearInterval(timer); window.removeEventListener('focus', onFocus); };
      }, []);

      const data = status.data;
      const round = data && data.round ? data.round : null;
      let roundText = t('status.roundNone');
      if (round) {
        if (round.status === 'pending') roundText = t('status.roundPending');
        else if (round.status === 'succeeded') {
          roundText = round.recovered
            ? t('status.roundRecovered').replace('{n}', String(round.attempts ?? '?'))
            : t('status.roundSucceeded');
        } else roundText = t('status.roundFailed');
        const stamp = formatClock(round.status === 'pending' ? round.startedAt : round.completedAt, true);
        if (stamp) roundText = `${roundText} · ${stamp}`;
      }

      let rollbackText = '—';
      if (round) {
        if (round.recovered) {
          if (round.recoveredFrom && round.recoveredFrom.label) {
            rollbackText = round.recoveredFrom.kind === 'baseline'
              ? t('status.rollbackBaseline').replace('{label}', round.recoveredFrom.label)
              : round.recoveredFrom.label;
          } else rollbackText = t('status.rollbackUnknown');
        } else if (round.status === 'succeeded') rollbackText = t('status.rollbackNone');
      }

      const rows = data && !data.corrupt ? [
        [t('status.queue'), t('status.queueValue').replace('{n}', String(data.queueCount ?? 0))],
        [t('status.round'), roundText],
        [t('status.rollback'), rollbackText],
        [t('status.snapshots'), t('status.snapshotsValue').replace('{n}', String(data.snapshotCount ?? 0))],
        [t('status.supervisor'), data.supervisorRunning ? t('status.supervisorRunning') : t('status.supervisorIdle')],
        [t('status.nextBackup'), formatClock(data.backup && data.backup.nextRunAt, true) || t('status.nextBackupUnknown')],
      ] : [];

      let footText = '';
      if (status.state === 'loading') footText = t('status.loading');
      else if (status.state === 'unavailable') footText = t('status.unavailable');
      else if (data && data.corrupt) footText = t('status.corrupt');
      else if (data) {
        footText = t('status.updated').replace('{time}', formatClock(data.generatedAt, false) || '—');
        if (status.error) footText += ` · ${t('status.refreshFailed')}`;
      }

      return h('section', { className: 'arg-group', 'aria-labelledby': 'arg-group-status' },
        h('div', { className: 'arg-group-head' },
          h('h3', { id: 'arg-group-status', className: 'arg-group-title' }, t('status.title')),
          h('span', { className: 'arg-group-tag' }, t('status.tag')),
        ),
        h('div', { className: 'arg-card', 'aria-busy': status.state === 'loading' ? 'true' : 'false' },
          rows.map(([label, value]) => h('div', { className: 'arg-row', key: label },
            h('div', { className: 'arg-row-main' }, h('span', { className: 'arg-label' }, label)),
            h('div', { className: 'arg-control', style: { width: 'auto', maxWidth: '68%', textAlign: 'right' } },
              h('span', {
                style: {
                  display: 'inline-block', paddingTop: '1px', fontSize: '13px', lineHeight: '22px',
                  color: 'var(--dsw-alias-label-secondary, #61666b)', wordBreak: 'break-word',
                },
              }, value),
            ),
          )),
          h('div', { className: 'arg-hint', role: 'status', 'aria-live': 'polite', style: { paddingBottom: '12px' } }, footText),
        ),
      );
    }

    function GuardSettingsPage(props) {
      const { form, t } = props;
      const subscribe = (cb) => form.subscribe(cb);
      const getSnapshot = () => form.getSnapshot();
      const snapshot = useSyncExternalStore(subscribe, getSnapshot);
      const initialDraft = useMemo(() => readStoredDraft(), []);
      const [draft, setDraft] = useState(initialDraft);
      const [busy, setBusy] = useState(false);
      const [message, setMessage] = useState(initialDraft ? t('draftRestored') : '');
      const [invalidKey, setInvalidKey] = useState(null);

      const ready = snapshot.status === 'ready';
      const baseValues = snapshotValues(snapshot);
      const values = { ...baseValues, ...(draft || {}) };
      const dirty = ready && FIELDS.some((f) => String(values[f.key]) !== baseValues[f.key]);
      const canEdit = ready && snapshot.writable && !busy;

      const valuesJson = JSON.stringify(values);
      useEffect(() => {
        if (!ready) return undefined;
        if (dirty) {
          const delta = {};
          for (const f of FIELDS) {
            if (values[f.key] !== baseValues[f.key]) delta[f.key] = values[f.key];
          }
          storeDraft(Object.keys(delta).length > 0 ? delta : null);
        } else {
          clearStoredDraft();
        }
        return undefined;
      }, [ready, dirty, valuesJson]);

      useEffect(() => {
        if (!dirty) return undefined;
        const handler = (e) => {
          e.preventDefault();
          e.returnValue = '';
          return '';
        };
        window.addEventListener('beforeunload', handler);
        return () => window.removeEventListener('beforeunload', handler);
      }, [dirty]);

      useEffect(() => {
        if (!invalidKey) return;
        const el = document.getElementById(`arg-${invalidKey}`);
        if (el && typeof el.focus === 'function') el.focus();
      }, [invalidKey]);

      const setValue = (key, value) => {
        setMessage('');
        setInvalidKey(null);
        setDraft((prev) => {
          const next = { ...(prev || {}), [key]: value };
          if (String(value) === baseValues[key]) delete next[key];
          return Object.keys(next).length > 0 ? next : null;
        });
      };

      const discard = () => {
        if (!canEdit) return;
        setDraft(null);
        clearStoredDraft();
        setInvalidKey(null);
        setMessage(t('discarded'));
      };

      const save = async () => {
        if (!canEdit) return;
        const ops = [];
        for (const f of FIELDS) {
          if (String(values[f.key]) === baseValues[f.key]) continue;
          const parsed = validate(f, values[f.key]);
          if (parsed === null) {
            setInvalidKey(f.key);
            setMessage(`${t('invalid')}${t(`fields.${f.key}`)}`);
            return;
          }
          ops.push({ op: 'set', path: [f.key], value: parsed });
        }
        if (ops.length === 0) {
          setDraft(null);
          clearStoredDraft();
          setMessage(t('noChanges'));
          return;
        }
        setBusy(true);
        setMessage('');
        setInvalidKey(null);
        try {
          const ok = await form.mutate(ops, snapshot.revision);
          if (ok) {
            setDraft(null);
            clearStoredDraft();
            setMessage(t('saved'));
          } else {
            const latest = form.getSnapshot();
            setMessage(latest && latest.revision !== snapshot.revision ? t('conflict') : t('saveRejected'));
          }
        } catch (err) {
          setMessage(`${t('saveFailed')}${String(err && err.message ? err.message : err)}`);
        } finally {
          setBusy(false);
        }
      };

      const resetField = async (key) => {
        if (!canEdit) return;
        setBusy(true);
        setMessage('');
        setInvalidKey(null);
        try {
          const ok = await form.unset(key);
          if (ok) {
            setDraft((prev) => {
              if (!prev) return prev;
              const next = { ...prev };
              delete next[key];
              for (const k of Object.keys(next)) {
                if (next[k] === baseValues[k]) delete next[k];
              }
              return Object.keys(next).length > 0 ? next : null;
            });
            setMessage(t('resetDone'));
          } else {
            const latest = form.getSnapshot();
            setMessage(latest && latest.revision !== snapshot.revision ? t('conflict') : t('saveRejected'));
          }
        } catch (err) {
          setMessage(`${t('saveFailed')}${String(err && err.message ? err.message : err)}`);
        } finally {
          setBusy(false);
        }
      };

      const renderField = (key) => {
        const field = FIELD_BY_KEY[key];
        return h(FieldRow, {
          key,
          field,
          value: values[key],
          overridden: isOverridden(snapshot, key),
          disabled: !canEdit,
          invalid: invalidKey === key,
          onChange: (v) => setValue(key, v),
          onReset: () => { void resetField(key); },
          t,
        });
      };

      const renderGroup = (section) => {
        const rows = section.subgroups
          ? section.subgroups.flatMap((sg) => [
            h('h4', { key: `sg-${sg.titleKey}`, className: 'arg-subhead' }, t(sg.titleKey)),
            ...sg.fields.map(renderField),
          ])
          : [
            ...section.fields.map(renderField),
            ...(section.readonlyRow ? [h(ReadonlyRow, { key: 'readonly-row', t, intervalHours: baseValues.backupIntervalHours })] : []),
          ];
        return h('section', {
          key: section.id,
          className: 'arg-group',
          'aria-labelledby': `arg-group-${section.id}`,
        },
        h('div', { className: 'arg-group-head' },
          h('h3', { id: `arg-group-${section.id}`, className: 'arg-group-title' }, t(section.titleKey)),
          section.tagKey ? h('span', { className: 'arg-group-tag' }, t(section.tagKey)) : null,
        ),
        h('div', { className: 'arg-card' }, rows));
      };

      let footerStatus = t('footerNote');
      if (!ready) footerStatus = '';
      else if (!snapshot.writable) footerStatus = t('readonly');
      else if (message) footerStatus = message;
      else if (dirty) footerStatus = t('unsaved');

      return h(React.Fragment, null,
        h('style', null, CSS),
        h('div', { className: 'arg-root' },
          h('div', { className: 'arg-header' },
            h('h2', { className: 'arg-title' }, t('title')),
            h('p', { className: 'arg-intro' }, t('intro')),
            h('div', { className: 'arg-banner', role: 'note' },
              h('span', { className: 'arg-banner-dot', 'aria-hidden': 'true' }),
              h('span', null, t('banner')),
            ),
          ),
          h(StatusCard, { t }),
          !ready
            ? h('p', { className: 'arg-state' },
              snapshot.status === 'unavailable' ? t('unavailable') : t('loading'))
            : SECTIONS.map(renderGroup),
          ready
            ? h('div', { className: 'arg-footer' },
              h('span', { className: 'arg-footer-status', role: 'status', 'aria-live': 'polite' }, footerStatus),
              h('div', { className: 'arg-footer-actions' },
                h('button', {
                  type: 'button', className: 'arg-btn',
                  disabled: !canEdit || !dirty, onClick: discard,
                }, t('discard')),
                h('button', {
                  type: 'button', className: 'arg-btn arg-btn-primary',
                  disabled: !canEdit || !dirty || busy, onClick: () => { void save(); },
                }, busy ? t('saving') : t('save')),
              ),
            )
            : null,
        ),
      );
    }

    return {
      inject: ['slots', 'locale', 'configForms'],
      apply(ctx) {
        const t = ctx.locale.bind(NS);
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'auto-restart-guard: settings locale');

        // 不写死 Loader 条目 id：从 settings.describe 的命名空间列表里按本插件字段识别。
        const describeFace = ctx.configForms.describe();
        let offPage = null;
        let currentNs = null;
        const sync = () => {
          const snap = describeFace.getSnapshot();
          const namespaces = snap && snap.view && Array.isArray(snap.view.namespaces) ? snap.view.namespaces : [];
          const match = namespaces.find((n) => n && n.value && typeof n.value === 'object'
            && Object.prototype.hasOwnProperty.call(n.value, 'rescueDeployDir')
            && Object.prototype.hasOwnProperty.call(n.value, 'killWaitSeconds'));
          const ns = match ? match.ns : null;
          if (ns === currentNs) return;
          if (offPage) {
            try { offPage(); } catch { /* 已注销 */ }
            offPage = null;
          }
          currentNs = ns;
          if (!ns) return;
          const form = ctx.configForms.get(ns);
          offPage = ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: SECTION_ID,
            order: 60,
            label: () => t('title'),
            locale: NS,
          }, (slotProps) => h(GuardSettingsPage, { ...(slotProps || {}), form, t })));
        };

        ctx.effect(() => {
          const unsubscribe = describeFace.subscribe(sync);
          void describeFace.ensure();
          sync();
          return () => {
            unsubscribe();
            if (offPage) {
              try { offPage(); } catch { /* 已注销 */ }
              offPage = null;
            }
          };
        }, 'auto-restart-guard: settings section');
      },
    };
  },
});
