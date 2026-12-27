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
    const { useState, useSyncExternalStore } = React;

    const NS = 'auto-restart-guard';
    const SECTION_ID = 'auto-restart-guard';

    const zh = {
      title: '自动重启守护',
      intro: '调整守护插件的重启与通知参数。保存后写入当前 profile 配置。',
      loading: '正在读取配置…',
      unavailable: '当前不可用：找不到本插件的配置项。',
      save: '保存',
      saving: '保存中…',
      saved: '已保存',
      noChanges: '没有修改',
      invalid: '输入无效：',
      saveRejected: '保存被拒绝，请检查输入或刷新后重试',
      saveFailed: '保存失败：',
      readonly: '当前配置为只读，无法保存',
      overridden: '已覆盖',
      reset: '恢复默认',
      'fields.watchdogPollMs': 'watchdog 检查间隔（毫秒）',
      'fields.healthPollMs': '健康轮询间隔（毫秒）',
      'fields.killWaitSeconds': '结束宿主后等待（秒）',
      'fields.healthTimeoutSeconds': '健康轮询超时（秒）',
      'fields.maxAttempts': '恢复尝试上限',
      'fields.backupRetention': '快照保留份数',
      'fields.rescueDeployDir': '救援脚本部署目录',
      'fields.notifyDetail': '重启通知详细程度',
      'hints.watchdogPollMs': '检查是否有排队请求的周期，保存后即时生效。',
      'hints.healthPollMs': '监督进程拉起宿主后检查健康标记的间隔，下一轮生效。',
      'hints.killWaitSeconds': '确认宿主退出后等待多久再拉起，下一轮生效。',
      'hints.healthTimeoutSeconds': '健康标记出现前最多等待多久，超时进入恢复，下一轮生效。',
      'hints.maxAttempts': '一轮内最多尝试回退多少份快照（健康基线兜底不受影响），下一轮生效。',
      'hints.backupRetention': '时间链快照滚动保留份数，健康基线不参与清理。',
      'hints.rescueDeployDir': '桌面救援脚本部署目录，修改后需重载插件才重新部署。',
      'hints.notifyDetail': 'full 含轮次、恢复记录、日志与备份路径；brief 只含状态/耗时/回退版本；minimal 仅「已重启」。',
      'options.full': 'full（详细排错）',
      'options.brief': 'brief（简要）',
      'options.minimal': 'minimal（仅「已重启」）',
    };
    const en = {
      title: 'Auto-restart guard',
      intro: 'Adjust restart and notification settings. Saving writes to the current profile configuration.',
      loading: 'Loading configuration…',
      unavailable: 'Unavailable: this plugin has no configuration entry.',
      save: 'Save',
      saving: 'Saving…',
      saved: 'Saved',
      noChanges: 'No changes',
      invalid: 'Invalid input: ',
      saveRejected: 'Save was rejected; check the values or refresh and try again',
      saveFailed: 'Save failed: ',
      readonly: 'Configuration is read-only',
      overridden: 'overridden',
      reset: 'Reset',
      'fields.watchdogPollMs': 'Watchdog check interval (ms)',
      'fields.healthPollMs': 'Health poll interval (ms)',
      'fields.killWaitSeconds': 'Wait after host exit (s)',
      'fields.healthTimeoutSeconds': 'Health poll timeout (s)',
      'fields.maxAttempts': 'Recovery attempt limit',
      'fields.backupRetention': 'Snapshots to keep',
      'fields.rescueDeployDir': 'Rescue script deploy directory',
      'fields.notifyDetail': 'Restart notice detail',
      'hints.watchdogPollMs': 'How often queued requests are checked; takes effect immediately.',
      'hints.healthPollMs': 'How often the supervisor polls for the health marker; applies to the next round.',
      'hints.killWaitSeconds': 'Delay between confirmed host exit and relaunch; applies to the next round.',
      'hints.healthTimeoutSeconds': 'How long to wait for the health marker before recovery; applies to the next round.',
      'hints.maxAttempts': 'How many snapshots to try in one round (the healthy baseline fallback is unaffected); applies to the next round.',
      'hints.backupRetention': 'Rolling snapshot retention; the healthy baseline is never pruned.',
      'hints.rescueDeployDir': 'Desktop rescue script directory; changing it requires a plugin reload to redeploy.',
      'hints.notifyDetail': 'full includes round, recovery records, log and backup paths; brief includes status/duration/rollback; minimal is only the notice text.',
      'options.full': 'full (detailed)',
      'options.brief': 'brief',
      'options.minimal': 'minimal (notice text only)',
    };

    const FIELDS = [
      { key: 'watchdogPollMs', type: 'number', min: 100, max: 60000, step: 100, integer: true },
      { key: 'healthPollMs', type: 'number', min: 100, max: 60000, step: 100, integer: true },
      { key: 'killWaitSeconds', type: 'number', min: 0, max: 600, step: 1, integer: true },
      { key: 'healthTimeoutSeconds', type: 'number', min: 5, max: 600, step: 1, integer: true },
      { key: 'maxAttempts', type: 'number', min: 1, max: 20, step: 1, integer: true },
      { key: 'backupRetention', type: 'number', min: 1, max: 200, step: 1, integer: true },
      { key: 'rescueDeployDir', type: 'text' },
      { key: 'notifyDetail', type: 'select', options: ['full', 'brief', 'minimal'] },
    ];

    const inputStyle = {
      width: '100%', boxSizing: 'border-box', padding: '6px 8px',
      border: '1px solid rgba(127,127,127,0.35)', borderRadius: '6px',
      background: 'transparent', color: 'inherit', font: 'inherit',
    };
    const buttonStyle = {
      padding: '6px 14px', borderRadius: '6px', cursor: 'pointer',
      border: '1px solid rgba(127,127,127,0.35)', background: 'transparent', color: 'inherit', font: 'inherit',
    };
    const linkButtonStyle = {
      padding: '0', border: 'none', background: 'transparent', color: 'inherit',
      textDecoration: 'underline', cursor: 'pointer', font: 'inherit', fontSize: '12px', opacity: 0.75,
    };

    function snapshotValues(snapshot) {
      const value = snapshot && snapshot.value && typeof snapshot.value === 'object' ? snapshot.value : {};
      const out = {};
      for (const f of FIELDS) {
        const v = value[f.key];
        out[f.key] = v === undefined || v === null ? '' : String(v);
      }
      return out;
    }

    function isOverridden(snapshot, key) {
      return !!(snapshot && snapshot.user && typeof snapshot.user === 'object'
        && Object.prototype.hasOwnProperty.call(snapshot.user, key));
    }

    function validate(field, raw) {
      if (field.type === 'number') {
        const n = Number(raw);
        if (raw === '' || !Number.isFinite(n)) return null;
        if (field.integer && !Number.isInteger(n)) return null;
        if (n < field.min || n > field.max) return null;
        return n;
      }
      if (field.type === 'select') return field.options.includes(raw) ? raw : null;
      const s = String(raw ?? '').trim();
      return s === '' ? null : s;
    }

    function FieldRow(props) {
      const { field, value, overridden, disabled, onChange, onReset, t } = props;
      const label = t(`fields.${field.key}`);
      const hint = t(`hints.${field.key}`);
      const control = field.type === 'select'
        ? h('select', {
          id: `arg-${field.key}`, value, disabled, style: inputStyle,
          onChange: (e) => onChange(e.target.value),
        }, field.options.map((o) => h('option', { key: o, value: o }, t(`options.${o}`))))
        : h('input', {
          id: `arg-${field.key}`, type: field.type === 'number' ? 'number' : 'text',
          value, disabled, style: inputStyle,
          ...(field.type === 'number' ? { min: field.min, max: field.max, step: field.step } : {}),
          onChange: (e) => onChange(e.target.value),
        });
      return h('div', { style: { display: 'grid', gap: '4px' } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
          h('label', { htmlFor: `arg-${field.key}`, style: { fontSize: '13px', fontWeight: 600 } }, label),
          overridden
            ? h('span', {
              style: {
                fontSize: '11px', padding: '1px 6px',
                border: '1px solid currentColor', borderRadius: '8px', opacity: 0.7,
              },
            }, t('overridden'))
            : null,
          overridden
            ? h('button', { type: 'button', onClick: onReset, disabled, style: linkButtonStyle }, t('reset'))
            : null,
        ),
        control,
        h('div', { style: { fontSize: '12px', opacity: 0.65 } }, hint),
      );
    }

    function GuardSettingsPage(props) {
      const { form, t } = props;
      const subscribe = (cb) => form.subscribe(cb);
      const getSnapshot = () => form.getSnapshot();
      const snapshot = useSyncExternalStore(subscribe, getSnapshot);
      const [draft, setDraft] = useState(null);
      const [busy, setBusy] = useState(false);
      const [message, setMessage] = useState('');

      const ready = snapshot.status === 'ready';
      const values = draft ?? snapshotValues(snapshot);
      const canEdit = ready && snapshot.writable && !busy;

      const setValue = (key, value) => {
        setMessage('');
        setDraft({ ...values, [key]: value });
      };

      const save = async () => {
        if (!canEdit) return;
        const ops = [];
        for (const f of FIELDS) {
          const current = snapshot.value ? snapshot.value[f.key] : undefined;
          if (String(values[f.key]) === String(current === undefined || current === null ? '' : current)) continue;
          const parsed = validate(f, values[f.key]);
          if (parsed === null) {
            setMessage(`${t('invalid')}${t(`fields.${f.key}`)}`);
            return;
          }
          ops.push({ op: 'set', path: [f.key], value: parsed });
        }
        if (ops.length === 0) {
          setMessage(t('noChanges'));
          return;
        }
        setBusy(true);
        setMessage('');
        try {
          const ok = await form.mutate(ops, snapshot.revision);
          setMessage(ok ? t('saved') : t('saveRejected'));
          if (ok) setDraft(null);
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
        try {
          const ok = await form.unset(key);
          setMessage(ok ? t('saved') : t('saveRejected'));
          if (ok) setDraft(null);
        } catch (err) {
          setMessage(`${t('saveFailed')}${String(err && err.message ? err.message : err)}`);
        } finally {
          setBusy(false);
        }
      };

      return h('div', { style: { display: 'flex', flexDirection: 'column', gap: '16px', padding: '4px 0' } },
        h('h2', { style: { fontSize: '18px', margin: 0 } }, t('title')),
        h('p', { style: { margin: 0, fontSize: '13px', opacity: 0.7 } }, t('intro')),
        !ready
          ? h('div', { style: { fontSize: '13px', opacity: 0.7 } },
            snapshot.status === 'unavailable' ? t('unavailable') : t('loading'))
          : FIELDS.map((f) => h(FieldRow, {
            key: f.key,
            field: f,
            value: values[f.key],
            overridden: isOverridden(snapshot, f.key),
            disabled: !canEdit,
            onChange: (v) => setValue(f.key, v),
            onReset: () => { void resetField(f.key); },
            t,
          })),
        ready
          ? h('div', { style: { display: 'flex', alignItems: 'center', gap: '10px', flexWrap: 'wrap' } },
            h('button', {
              type: 'button', onClick: () => { void save(); }, disabled: !canEdit, style: buttonStyle,
            }, busy ? t('saving') : t('save')),
            message ? h('span', { 'aria-live': 'polite', style: { fontSize: '12px', opacity: 0.8 } }, message) : null,
            snapshot.writable ? null : h('span', { style: { fontSize: '12px', opacity: 0.7 } }, t('readonly')),
          )
          : null,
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
