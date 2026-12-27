/**
 * scripts/notify-retry-test.mjs —— 多会话通知重试去重与状态记录测试。
 *
 * 场景：3 个排队会话，其中 B 首次投递失败（会话暂不可用），A/C 成功；
 * 下一次 sendOnce 只补发 B，不重复打扰 A/C；全部送达后 notifyDone=true。
 * 全程用临时状态目录与假 sessions 服务，不碰真实宿主。
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateStore, emptyState } from '../lib/state.js';
import { sendOnce } from '../lib/notify.js';

const results = [];
function test(name, fn) {
  try {
    fn();
    results.push({ name, ok: true });
    console.log(`PASS | ${name}`);
  } catch (err) {
    results.push({ name, ok: false });
    console.log(`FAIL | ${name} | ${String(err?.message ?? err)}`);
  }
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'notify-retry-'));
  const store = new StateStore({ filePath: join(dir, 'state.json') });
  try {
    await store.writeState(emptyState());
    await store.beginRound({ id: 'round-retry' });
    await store.completeRound({ healthy: true, recovered: false, attempts: 0 });
    await store.enqueue('session-A', 't');
    await store.enqueue('session-B', 't');
    await store.enqueue('session-C', 't');
    const requests = (await store.readState()).requests;

    let bFailedOnce = false;
    const delivered = [];
    const ctx = {
      sessions: {
        get(id) {
          if (id === 'session-B') {
            if (!bFailedOnce) { bFailedOnce = true; return undefined; } // 仅第一次：会话暂不可用 → 投递失败
          }
          return {
            append(tuples) {
              delivered.push({ id, text: tuples?.[0]?.[1]?.content?.[0]?.text });
            },
          };
        },
        flush: async () => {},
      },
      get: () => undefined, // 无 sessionAutoResume / sessionController
    };

    const first = await sendOnce(ctx, store, requests, { preferSoft: false });
    const state1 = await store.readState();
    test('首次：A/C 成功，B 失败；notifyDone 保持 false', () => {
      assert.deepEqual(first.notified.sort(), ['session-A', 'session-C']);
      assert.equal(first.failures.length, 1);
      assert.equal(first.failures[0].sessionId, 'session-B');
      assert.equal(state1.currentRound.notifyDone, false);
      assert.deepEqual([...state1.currentRound.notifiedSessions].sort(), ['session-A', 'session-C']);
    });

    delivered.length = 0;
    const second = await sendOnce(ctx, store, requests, { preferSoft: false });
    const state2 = await store.readState();
    test('重试：只补发 B，不重复发给 A/C；全部送达后 notifyDone=true', () => {
      assert.deepEqual(second.notified, ['session-B']);
      assert.deepEqual(second.skipped.sort(), ['session-A', 'session-C']);
      assert.equal(second.failures.length, 0);
      assert.deepEqual(delivered.map((d) => d.id), ['session-B']);
      assert.equal(state2.currentRound.notifyDone, true);
      assert.deepEqual([...state2.currentRound.notifiedSessions].sort(), ['session-A', 'session-B', 'session-C']);
    });

    delivered.length = 0;
    const third = await sendOnce(ctx, store, requests, { preferSoft: false });
    const fourth = await sendOnce(ctx, store, requests, { preferSoft: false, force: true });
    test('已完成后再次调用（含 force）不再投递', () => {
      assert.equal(third.notified.length, 0);
      assert.equal(fourth.notified.length, 0);
      assert.equal(delivered.length, 0);
    });

    // 旧状态（缺 notifiedSessions 字段）应回退为空集合，不因缺字段丢通知。
    const legacyDir = mkdtempSync(join(tmpdir(), 'notify-legacy-'));
    try {
      const legacy = new StateStore({ filePath: join(legacyDir, 'state.json') });
      await legacy.writeState(emptyState());
      await legacy.beginRound({ id: 'round-legacy' });
      await legacy.completeRound({ healthy: true });
      await legacy.enqueue('session-X', 't');
      const st = await legacy.readState();
      delete st.currentRound.notifiedSessions;
      await legacy.writeState(st);
      const legacyDelivered = [];
      const legacyCtx = {
        sessions: {
          get: (id) => ({ append: (tuples) => legacyDelivered.push({ id, text: tuples?.[0]?.[1]?.content?.[0]?.text }) }),
          flush: async () => {},
        },
        get: () => undefined,
      };
      const res = await sendOnce(legacyCtx, legacy, (await legacy.readState()).requests, { preferSoft: false });
      test('旧状态缺 notifiedSessions：仍能正常通知', () => {
        assert.deepEqual(res.notified, ['session-X']);
        assert.equal(legacyDelivered.length, 1);
        assert.ok(legacyDelivered[0].text.startsWith('已重启'));
      });
    } finally {
      rmSync(legacyDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const failed = results.filter((r) => !r.ok);
  console.log('----');
  console.log(`[notify-retry-test] 汇总：${results.length - failed.length}/${results.length} 通过`);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
