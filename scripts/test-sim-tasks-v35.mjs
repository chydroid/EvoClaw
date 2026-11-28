/**
 * EvoClaw v35 工作任务压测 — 10 项「真实办公/工程交付」级复杂多步任务，领域与 v12–v34 零重叠：
 *   1. 依赖许可证合规审计（Python，SPDX 归一 + 策略门禁 + 退出码）
 *   2. 事故时间线重建（Python，三源日志归一 + UTC 排序 + RCA）
 *   3. 无障碍(a11y)静态审计（Python，html.parser + 规则分级 + 报告）
 *   4. 日历 RRULE 展开（Node，RFC5545 子集 + DST + EXDATE）
 *   5. 邮箱分诊（Python，线程归并 + 分类 + 行动清单）
 *   6. OpenAPI 子集 lint（Node，$ref/operationId/参数/响应规则）
 *   7. 备份归档校验与恢复（Python，manifest sha256 + 篡改检出 + 安全解包）
 *   8. Dockerfile 静态分析（Python，指令解析 + 安全/体积规则）
 *   9. 发布计划与 CHANGELOG（Node，conventional commits → semver）
 *  10. INI → TOML 配置迁移（Python，重命名/默认值/类型校验 + dry-run diff）
 *
 * 断言纪律：harness 自带独立参考实现复算；runner 启动时 selfCheck + crossCheck 三方交叉门禁。
 */
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { PORT, apiRequest, snapshotStats, sleep, FIXTURE_HASHES, defineChecks } from './v14/lib.mjs';
import { WS, seed, saveFixtureHashes, loadFixtureHashes, selfCheck, crossCheck } from './test-v35-lib.mjs';
import { tasks as rawTasks } from './test-v35-tasks.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tasks = defineChecks(rawTasks);

async function main() {
  const bad = [...selfCheck(), ...crossCheck()];
  if (bad.length) {
    console.error('FATAL harness 自校准失败: ' + bad.join('; '));
    process.exit(2);
  }
  console.log('✅ harness 自校准通过（T1-T10 参考实现 + 探针向量交叉校验）\n');

  console.log('='.repeat(80));
  console.log('EvoClaw v35 工作任务压测 — 10 任务（许可证/事故时间线/a11y/RRULE/邮件/OpenAPI/归档/Dockerfile/发布/配置迁移）');
  console.log(`Server: http://127.0.0.1:${PORT}  WS: ${WS}`);
  console.log('='.repeat(80) + '\n');

  const filter = process.env.TASK_FILTER
    ? new Set(process.env.TASK_FILTER.split(',').map((s) => parseInt(s.trim(), 10))) : null;
  const CHECK_ONLY = !!process.env.CHECK_ONLY;
  for (const t of tasks) {
    if (filter !== null && !filter.has(t.id)) continue;
    if (CHECK_ONLY) continue;
    try { fs.rmSync(t.dir, { recursive: true, force: true }); } catch { /* missing */ }
  }
  if (process.env.NO_SEED) {
    console.log('⏭️  NO_SEED=1 — 跳过输出目录清理与夹具写入');
  } else if (CHECK_ONLY) {
    loadFixtureHashes();
    console.log('⏭️  CHECK_ONLY=1 — 不重跑任务，仅对现有交付物执行核验');
  } else {
    seed();
    saveFixtureHashes();
    console.log(`🧼 已清空输出目录并写入夹具（${FIXTURE_HASHES.size} 个冻结文件）`);
  }

  const before = await snapshotStats();
  const results = [];
  const out = path.resolve(__dirname, filter === null ? 'test-results-v35.json' : `test-results-v35-r${process.env.TASK_FILTER.replace(/,/g, '-')}.json`);
  const save = () => fs.writeFileSync(out, JSON.stringify({ results, ts: new Date().toISOString(), before }, null, 2));
  const VERIFY_WINDOW_MS = Number(process.env.VERIFY_WINDOW_MS) || 1200000;
  const VERIFY_POLL_MS = Number(process.env.VERIFY_POLL_MS) || 45000;

  for (const task of tasks) {
    if (filter !== null && !filter.has(task.id)) continue;
    const sessionId = `v35-task-${task.id}-${Date.now()}`;
    console.log(`\n${'─'.repeat(80)}`);
    console.log(`[Task ${task.id}] ${task.name} (${task.type})`);
    console.log('─'.repeat(60));
    const startTime = Date.now();
    let timedOut = false, reply = '', tokens = 0;
    const receipts = [];
    if (!CHECK_ONLY) {
      let resp;
      try {
        resp = await apiRequest('POST', '/api/chat', { message: task.prompt, sessionId, stream: false });
      } catch (err) {
        timedOut = true;
        console.log(`⚠️  客户端超时（${err.message}），转延迟核验`);
        resp = { status: 0, data: { reply: '' } };
      }
      reply = resp.data?.reply || '';
      tokens = resp.data?.tokensUsed || 0;
      for (const f of resp.data?.files || []) receipts.push(f);
      if (resp.status !== 200 && resp.status !== 0) console.log(`⚠️  HTTP ${resp.status}`);
    }
    const duration = Date.now() - startTime;
    const isCheckpointReply = /⏳|检查点|后台继续|继续执行/.test(reply);
    let verdict;
    try { verdict = await task.check({ reply, tokens, duration, receipts }); }
    catch (e) { verdict = { ok: false, detail: 'check 异常: ' + String((e && e.message) || e).slice(0, 300) }; }
    let verifyWaited = 0;
    let sawActive = false;
    // ★ v36：软窗口只管「没有 durable 记录」的情况；一旦确认后台任务
    //   running/paused，就沿用它到硬上限（默认 40min）——T4 实证：durable
    //   任务跑了约 28min 才写完全部文件，20min 软窗口必然把它判成回归。
    const VERIFY_HARD_CAP_MS = Number(process.env.VERIFY_HARD_CAP_MS) || 2_400_000;
    // 延迟核验以「后台 durable 任务真正结束」为准，而不是固定睡眠次数。
    // 轮询 /api/durable-tasks?sessionId=：任务 running/paused 时**不核验**
    // （避免把写到一半的产物当最终态）；看到该 session 的任务全部结束才核验，
    // 且那一次核验即终态，不再空转。没有 durable 记录时退回旧的固定窗口。
    const durableState = async () => {
      try {
        const r = await apiRequest(
          'GET', `/api/durable-tasks?sessionId=${encodeURIComponent(sessionId)}`, null, 15000,
        );
        const list = r?.data?.tasks;
        if (!Array.isArray(list) || list.length === 0) return null;
        return list.some((t) => t.status === 'running' || t.status === 'paused') ? 'active' : 'done';
      } catch { return null; }
    };
    const runCheck = async () => {
      try { verdict = await task.check({ reply, tokens, duration, receipts }); }
      catch (e) { verdict = { ok: false, detail: 'check 异常: ' + String((e && e.message) || e).slice(0, 300) }; }
    };
    while (!verdict.ok && (timedOut || isCheckpointReply)) {
      const state = await durableState();
      if (state === 'active') {
        sawActive = true;
        if (verifyWaited >= VERIFY_HARD_CAP_MS) { await runCheck(); break; }
        await sleep(VERIFY_POLL_MS);
        verifyWaited += VERIFY_POLL_MS;
        continue;
      }
      if (!sawActive && verifyWaited >= VERIFY_WINDOW_MS) break; // 无 durable 记录：软窗口
      await runCheck();
      if (verdict.ok || state === 'done') break; // 后台结束或核验通过 → 终态
      await sleep(VERIFY_POLL_MS);
      verifyWaited += VERIFY_POLL_MS;
    }
    const delayNote = verifyWaited > 0 ? ` [延迟核验 ${Math.round(verifyWaited / 1000)}s]` : '';
    const status = verdict.ok ? 'success' : timedOut ? 'error' : 'regression';
    results.push({
      id: task.id, name: task.name, type: task.type, expect: task.expect,
      status, duration: duration + verifyWaited, tokens,
      detail: `${verdict.detail}${delayNote}`,
      replyPreview: reply.slice(0, 320).replace(/\n/g, ' '),
    });
    save();
    console.log(`${verdict.ok ? '✅' : '❌'} ${status.toUpperCase()} (${((duration + verifyWaited) / 1000).toFixed(1)}s, tokens=${tokens})`);
    console.log(`   ${results[results.length - 1].detail}`);
    console.log(`   preview: ${results[results.length - 1].replyPreview}...\n`);
  }

  const after = await snapshotStats();
  const globalChecks = [];
  for (const key of Object.keys(before)) {
    const b = before[key]?.value, a = after[key]?.value;
    const hard = key !== 'concurrent';
    if (b == null || a == null) { globalChecks.push([`stats:${key}`, false, '不可读', hard]); continue; }
    globalChecks.push([`stats:${key}`, a > b, `${b}→${a}${hard ? '' : '（依赖模型同轮并发调用，仅供参考）'}`, hard]);
  }
  console.log('\n' + '='.repeat(80));
  console.log('全局断言');
  console.log('='.repeat(80));
  for (const [name, ok, detail, hard] of globalChecks) console.log(`${ok ? '✅' : '❌'} ${name}: ${detail}`);
  console.log('\n' + '='.repeat(80));
  console.log('V35 SUMMARY');
  console.log('='.repeat(80));
  const pass = results.filter((r) => r.status === 'success').length;
  console.log(`Total: ${results.length} | pass: ${pass} | regression: ${results.filter((r) => r.status === 'regression').length} | error: ${results.filter((r) => r.status === 'error').length}`);
  for (const r of results) {
    console.log(`  ${r.id}. ${r.name} [${r.status}] ${(r.duration / 1000).toFixed(1)}s tokens=${r.tokens}`);
    console.log(`      ${r.detail}`);
  }
  const hardFail = globalChecks.some(([, ok, , hard]) => hard && !ok);
  console.log(`\n全局断言: ${hardFail ? 'FAIL' : 'PASS'}`);
  save();
  console.log(`\nResults saved: ${out}`);
  process.exit(pass === results.length && !hardFail ? 0 : 1);
}

main().catch((e) => { console.error('FATAL', e); process.exit(2); });
