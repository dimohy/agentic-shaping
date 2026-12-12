import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { findWorkflowCommands, runWorkflow } from '../scripts/run-workflow.mjs';
import { validateWorkflowPlan, validateWorkflowState, renderWorkflow, resolveWorkflowExecutable } from './workflow-execution.mjs';

const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--filter' || !args[1].trim()))
  throw Error('Usage: verify-workflow-execution.mjs [--filter NAME_FRAGMENT]');
const filter = args[1];
const root = mkdtempSync(join(tmpdir(), 'as-workflow-'));
const results = [];
const measurements = {};
let number = 0;
function fixture() {
  const dir = join(root, String(++number)); mkdirSync(dir);
  const input = join(dir, 'input.txt'), marker = join(dir, 'successor.txt'); writeFileSync(input, 'ok');
  const cmd = (label, code, timeoutMs = 2000) => ({ executable: process.execPath, cwd: dir, label,
    args: ['-e', code], timeoutMs });
  const verify = cmd('실제 파일 내용 검사', `if(require('fs').readFileSync(${JSON.stringify(input)},'utf8').trim()!=='ok')process.exit(1)`);
  const stage = id => ({ id, inputs: [input], actions: [], checks: [{ id: 'actual-file', command: structuredClone(verify) }], repairs: [], maxAttempts: 3, maxDurationMs: 15_000 });
  const plan = { schemaVersion: 1, runId: `run-${number}`, scopeAuthorized: true, task: { kind: 'simple-task', summary: '파일 수정과 확인' },
    workflowId: 'simple-task', selectionReason: '간단한 파일 처리이므로 처리·검증 두 단계를 선택함', omittedStages: [], stages: [stage('act'), stage('verify')] };
  plan.stages[1].actions = [cmd('후속 단계 표시', `require('fs').writeFileSync(${JSON.stringify(marker)},'executed')`)];
  const planPath = join(dir, 'plan.json'), statePath = join(dir, 'state.json');
  const save = () => writeFileSync(planPath, JSON.stringify(plan)); save();
  return { dir, input, marker, cmd, plan, planPath, statePath, save };
}
async function test(name, run) {
  if (filter && !name.includes(filter)) return;
  await run(); results.push({ name, passed: true });
}
try {
  await test('reuse-find-and-run-the-existing-command-without-rewriting-it', async () => {
    const f = fixture(), scripts = join(f.dir, 'scripts');
    const git = (...args) => execFileSync('git', args, { cwd: f.dir, windowsHide: true });
    git('init', '-q');
    mkdirSync(join(scripts, 'artifacts'), { recursive: true });
    const file = join(scripts, 'Check-Assets.mjs');
    const body = "import {appendFileSync} from 'node:fs';appendFileSync('runs','X');";
    writeFileSync(file, body); git('add', '--', 'scripts/Check-Assets.mjs');
    writeFileSync(join(scripts, 'check_assets.py'), '');
    writeFileSync(join(scripts, 'artifacts', 'checkAssets.mjs'), '');
    writeFileSync(join(scripts, 'checkAssets.md'), '');
    const matches = findWorkflowCommands('CHECK assets', f.dir);
    assert.deepEqual(matches, ['scripts/Check-Assets.mjs', 'scripts/check_assets.py']);
    assert.deepEqual(findWorkflowCommands('unrelated', f.dir), []);
    assert.throws(() => findWorkflowCommands('  ', f.dir), /term-required/);
    assert.equal(existsSync(join(f.dir, 'runs')), false);
    const check = f.plan.stages[0].checks[0];
    check.command.args = [matches[0]];
    check.reuse = { inputs: [f.input], environment: ['AS_WORKFLOW_TEST_VARIANT'] };
    f.save();
    const prior = process.env.AS_WORKFLOW_TEST_VARIANT;
    try {
      process.env.AS_WORKFLOW_TEST_VARIANT = 'first-fixture-value';
      const first = await runWorkflow(f.planPath, f.statePath);
      assert.equal(first.status, 'completed');
      assert.doesNotMatch(JSON.stringify(first), /first-fixture-value/);
      assert.equal(readFileSync(file, 'utf8'), body);
      process.env.AS_WORKFLOW_TEST_VARIANT = 'second-fixture-value';
      const next = await runWorkflow(f.planPath, f.statePath, { resume: true });
      assert.equal(next.status, 'completed');
      assert.equal(readFileSync(join(f.dir, 'runs'), 'utf8'), 'XX');
      writeFileSync(file, 'process.exit(3)');
      const changed = await runWorkflow(f.planPath, f.statePath, { resume: true });
      assert.equal(changed.status, 'needs-rework');
      assert.equal(changed.stages[0].attempts[0].checks[0].exitCode, 3);
    } finally {
      if (prior === undefined) delete process.env.AS_WORKFLOW_TEST_VARIANT;
      else process.env.AS_WORKFLOW_TEST_VARIANT = prior;
    }
  });
  await test('reuse-rejects-unknown-dependencies-and-duplicate-full-checks', async () => {
    const f = fixture(), early = f.plan.stages[0].checks[0], final = f.plan.stages[1].checks[0];
    await assert.rejects(runWorkflow(f.planPath, f.statePath, { focus: true }), /focus-requires-system-change/);
    early.scope = 'full';
    assert.equal(validateWorkflowPlan(f.plan).code, 'workflow-full-check-stage');
    early.scope = 'focused'; final.scope = 'full';
    assert.equal(validateWorkflowPlan(f.plan).code, 'workflow-duplicate-full-check');
    for (const reuse of [{ inputs: [] }, { inputs: [f.input] }, { inputs: [f.input], environment: ['K=V'] }]) {
      early.reuse = reuse;
      assert.equal(validateWorkflowPlan(f.plan).code, 'workflow-reuse-dependencies');
    }
    assert.equal(existsSync(f.statePath), false);
  });
  await test('reuse-focus-defers-final-suite-until-edits-are-grouped', async () => {
    const f = fixture();
    f.plan.task.kind = f.plan.workflowId = 'system-change';
    f.plan.omittedStages = [{ id: 'independent-review', reason: 'fixture' }];
    f.plan.stages = ['define', 'implement', 'verify', 'apply'].map(id => ({ ...structuredClone(f.plan.stages[0]), id }));
    const full = f.plan.stages[2].checks[0];
    full.scope = 'full';
    full.command = f.cmd('전체 검사', `require('fs').appendFileSync(${JSON.stringify(f.marker)}, 'F')`);
    f.save();
    const edits = ['ok', 'ok ', 'ok  '];
    for (const [i, value] of edits.entries()) {
      writeFileSync(f.input, value);
      const s = await runWorkflow(f.planPath, f.statePath + '.each', { resume: i > 0 });
      assert.equal(s.status, 'completed');
    }
    const each = readFileSync(f.marker, 'utf8');
    assert.equal(each, 'FFF');
    rmSync(f.marker);
    for (const [i, value] of edits.entries()) {
      writeFileSync(f.input, value);
      const s = await runWorkflow(f.planPath, f.statePath, { focus: true, resume: i > 0 });
      assert.equal(s.status, 'running');
      assert.deepEqual(s.stages.map(x => x.status), ['completed', 'completed', 'pending', 'pending']);
      assert.equal(existsSync(f.marker), false);
    }
    const done = await runWorkflow(f.planPath, f.statePath, { resume: true });
    assert.equal(done.status, 'completed');
    await runWorkflow(f.planPath, f.statePath, { resume: true });
    const grouped = readFileSync(f.marker, 'utf8');
    assert.equal(grouped, 'F');
    measurements.fullChecks = { edits: edits.length, each: each.length, grouped: grouped.length };
  });
  await test('reuse-independent-check-after-failure-and-input-change', async () => {
    const f = fixture(), stage = f.plan.stages[0], a = join(f.dir, 'a'), b = join(f.dir, 'b'), log = join(f.dir, 'trace');
    writeFileSync(a, 'ok'); writeFileSync(b, 'bad');
    stage.checks = [a, b].map((file, i) => ({ id: 'check-' + i, reuse: { inputs: [file], environment: [] },
      command: f.cmd('검사 ' + i, `const fs=require('fs'); fs.appendFileSync(${JSON.stringify(log)}, '${i}');
        if(fs.readFileSync(${JSON.stringify(file)},'utf8').trim()!=='ok')process.exit(1)`) }));
    const baseline = structuredClone(f.plan);
    baseline.stages[0].inputs.push(a, b);
    baseline.stages[0].checks.forEach(check => delete check.reuse);
    writeFileSync(f.planPath, JSON.stringify(baseline));
    assert.equal((await runWorkflow(f.planPath, f.statePath + '.each')).status, 'needs-rework');
    writeFileSync(b, 'ok');
    assert.equal((await runWorkflow(f.planPath, f.statePath + '.each', { resume: true })).status, 'completed');
    const each = readFileSync(log, 'utf8');
    assert.equal(each, '0101');
    writeFileSync(b, 'bad'); writeFileSync(log, ''); f.save();
    const failed = await runWorkflow(f.planPath, f.statePath);
    assert.equal(failed.status, 'needs-rework'); assert.equal(readFileSync(log, 'utf8'), '01');
    writeFileSync(b, 'ok');
    const passed = await runWorkflow(f.planPath, f.statePath, { resume: true });
    assert.equal(passed.status, 'completed'); assert.equal(readFileSync(log, 'utf8'), '011');
    assert.deepEqual(passed.stages[0].attempts[1].checks[0].reusedFrom, { generation: 0, attempt: 1 });
    assert.equal(validateWorkflowState(f.plan, passed, true).allowed, true);
    measurements.checksAfterOneRepair = { each: each.length, independent: readFileSync(log, 'utf8').length };
    const forged = structuredClone(passed);
    delete forged.stages[0].attempts[1].checks[1].checkSha256;
    assert.equal(validateWorkflowState(f.plan, forged).code, 'workflow-reuse-unverified');
    writeFileSync(a, 'ok ');
    const changed = await runWorkflow(f.planPath, f.statePath, { resume: true });
    assert.equal(readFileSync(log, 'utf8'), '0110');
    assert.equal(changed.status, 'completed');
    const reused = changed.stages[0].attempts[0].checks[1];
    assert.deepEqual(reused.reusedFrom, { generation: 0, attempt: 2 });
    reused.reusedFrom.attempt = 1;
    assert.equal(validateWorkflowState(f.plan, changed).allowed, false);
    writeFileSync(f.input, 'ok ');
    const shared = await runWorkflow(f.planPath, f.statePath, { resume: true });
    assert.equal(shared.status, 'completed');
    assert.equal(readFileSync(log, 'utf8'), '011001');
    writeFileSync(shared.stages[0].attempts[0].checks[0].stdoutPath, 'different');
    await assert.rejects(runWorkflow(f.planPath, f.statePath, { resume: true }), /log-changed/);
  });
  await test('every-display-identifies-the-concrete-task', async () => {
    const f = fixture(); f.plan.task.summary = 'Sollang 표현식 검증 완료 캐시 234개 정리'; f.save();
    const displays = [];
    const s = await runWorkflow(f.planPath, f.statePath, { onDisplay: x => displays.push(x) });
    assert.equal(s.status, 'completed');
    assert.ok(displays.length > 2 && displays.every(x => x.startsWith('작업: ' + f.plan.task.summary + '\n워크플로우: ')));
    assert.equal(readFileSync(f.statePath + '.md', 'utf8'), renderWorkflow(s, f.plan) + '\n');
    assert.throws(() => renderWorkflow(s), /workflow-task-summary-required/);
  });
  await test('category-only-or-empty-task-cannot-launch', async () => {
    for (const summary of ['', '  ', '간단한 작업', 'simple-task', '시스템 개선']) {
      const f = fixture(); f.plan.task.summary = summary; f.save();
      assert.equal(validateWorkflowPlan(f.plan).allowed, false);
      await assert.rejects(runWorkflow(f.planPath, f.statePath));
      assert.equal(existsSync(f.marker), false); assert.equal(existsSync(f.statePath), false);
    }
  });
  await test('task-title-cannot-inject-display-rows', async () => {
    const f = fixture(); f.plan.task.summary = 'Sollang | 캐시\n정리'; f.save();
    const s = await runWorkflow(f.planPath, f.statePath);
    assert.ok(renderWorkflow(s, f.plan).startsWith('작업: Sollang \\| 캐시 정리\n'));
  });
  await test('path-command-runs-and-hashes-resolved-executable', async () => {
    const f = fixture();
    for (const stage of f.plan.stages) for (const check of stage.checks) check.command.executable = basename(process.execPath);
    f.save();
    assert.equal(resolveWorkflowExecutable(basename(process.execPath)), resolveWorkflowExecutable(process.execPath));
    const state = await runWorkflow(f.planPath, f.statePath);
    assert.equal(state.status, 'completed'); assert.ok(existsSync(f.marker));
    assert.equal(validateWorkflowState(f.plan, state, true).allowed, true);
  });
  await test('relative-executable-is-resolved-from-command-working-directory', async () => {
    const f = fixture();
    const executable = relative(f.dir, process.execPath);
    // Different drive letters cannot be represented as a relative path on Windows.
    if (!/^[a-z]:/i.test(executable)) {
      assert.equal(resolveWorkflowExecutable(executable, f.dir), resolveWorkflowExecutable(process.execPath));
    }
    assert.throws(() => resolveWorkflowExecutable('./missing-executable', f.dir), /executable-not-found/);
    assert.throws(() => resolveWorkflowExecutable('as-workflow-does-not-exist-19428'), /executable-not-found/);
  });
  await test('normal-real-execution-and-display', async () => {
    const f = fixture(), displays = []; const s = await runWorkflow(f.planPath, f.statePath, { onDisplay: text => displays.push(text) });
    assert.equal(s.status, 'completed'); assert.ok(existsSync(f.marker)); assert.ok(displays.some(x => x.includes('검증 중')));
    assert.equal(renderWorkflow(s, f.plan).includes('전체 단계 검증 완료'), true);
    if (process.env.AS_WORKFLOW_EVIDENCE_DIR) {
      mkdirSync(process.env.AS_WORKFLOW_EVIDENCE_DIR, { recursive: true });
      writeFileSync(join(process.env.AS_WORKFLOW_EVIDENCE_DIR, 'normal-state.json'), JSON.stringify(s, null, 2));
      writeFileSync(join(process.env.AS_WORKFLOW_EVIDENCE_DIR, 'normal-plan.json'), readFileSync(f.planPath));
      writeFileSync(join(process.env.AS_WORKFLOW_EVIDENCE_DIR, 'normal-display.md'), renderWorkflow(s, f.plan));
    }
  });
  for (const [name, mutate, code] of [
    ['missing-required-stage', p => p.stages.pop(), 'workflow-required-stage-missing'],
    ['wrong-workflow-kind', p => p.task.kind = 'research', 'workflow-kind-mismatch'],
    ['stage-order', p => p.stages.reverse(), 'workflow-stage-order'],
    ['missing-verifier', p => p.stages[0].checks = [], 'workflow-stage-contract'],
    ['unauthorized-scope', p => p.scopeAuthorized = false, 'workflow-plan-invalid']
  ]) await test(name, async () => { const f = fixture(); mutate(f.plan); f.save();
    assert.equal(validateWorkflowPlan(f.plan).code, code); await assert.rejects(runWorkflow(f.planPath, f.statePath), new RegExp(code));
    assert.equal(existsSync(f.marker), false);
  });
  await test('unexplained-optional-omission', async () => { const f = fixture(); f.plan.workflowId = 'system-change'; f.plan.task.kind = 'system-change';
    f.plan.stages = ['define','implement','verify','apply'].map(id => ({ ...f.plan.stages[0], id }));
    assert.equal(validateWorkflowPlan(f.plan).code, 'workflow-omission-unexplained'); });
  await test('out-of-order-launch', async () => { const f = fixture(); await assert.rejects(runWorkflow(f.planPath, f.statePath, { step: 'verify' }), /out-of-order/); assert.equal(existsSync(f.marker), false); });
  await test('failed-verifier-blocks-successor', async () => { const f = fixture(); writeFileSync(f.input, 'bad');
    const s = await runWorkflow(f.planPath, f.statePath); assert.equal(s.status, 'needs-rework'); assert.equal(s.stages[1].status, 'pending'); assert.equal(existsSync(f.marker), false); });
  await test('repair-and-reverification-loop', async () => { const f = fixture(); writeFileSync(f.input, 'bad');
    f.plan.stages[0].repairs = [f.cmd('수정', `require('fs').writeFileSync(${JSON.stringify(f.input)},'ok')`)]; f.save();
    const s = await runWorkflow(f.planPath, f.statePath); assert.equal(s.status, 'completed'); assert.equal(s.stages[0].attempts.length, 2);
    assert.equal(s.stages[0].attempts[0].checks[0].exitCode, 1); assert.equal(s.stages[0].attempts[1].checks[0].exitCode, 0);
  });
  await test('unchanged-retry-is-blocked', async () => { const f = fixture(); writeFileSync(f.input, 'bad');
    f.plan.stages[0].repairs = [f.cmd('변경 없는 수정', 'process.exit(0)')]; f.save();
    const s = await runWorkflow(f.planPath, f.statePath); assert.equal(s.status, 'needs-rework'); assert.equal(s.stages[0].attempts.length, 1); });
  await test('generated-input-failure-stops-before-repeating-action', async () => {
    const f = fixture(), stage = f.plan.stages[0];
    stage.actions = [f.cmd('생성', `require('fs').writeFileSync(${JSON.stringify(f.input)},'bad-private-input')`)];
    stage.repairs = [f.cmd('변경 없음', 'process.exit(0)')]; f.save();
    const s = await runWorkflow(f.planPath, f.statePath);
    assert.equal(s.status, 'needs-rework'); assert.equal(s.stages[0].attempts.length, 1);
    assert.match(s.stages[0].note, /actual-file.*종료 코드 1.*입력이 같아/);
    assert.doesNotMatch(renderWorkflow(s, f.plan), /bad-private-input/);
    assert.equal(existsSync(f.marker), false);
  });
  await test('restoring-pre-action-input-allows-recheck', async () => {
    const f = fixture(), stage = f.plan.stages[0], once = join(f.dir, 'once');
    stage.actions = [f.cmd('처음에만 변경', `const fs=require('fs'); if(!fs.existsSync(${JSON.stringify(once)})){
      fs.writeFileSync(${JSON.stringify(once)},'');fs.writeFileSync(${JSON.stringify(f.input)},'bad')}`)];
    stage.repairs = [f.cmd('원래 입력 복구', `require('fs').writeFileSync(${JSON.stringify(f.input)},'ok')`)]; f.save();
    const s = await runWorkflow(f.planPath, f.statePath);
    assert.equal(s.status, 'completed'); assert.equal(s.stages[0].attempts.length, 2);
    assert.equal(s.stages[0].attempts[1].checks[0].exitCode, 0);
  });
  await test('resume-keeps-retry-budget', async () => { const f = fixture(); writeFileSync(f.input, 'bad'); f.plan.stages[0].maxAttempts = 1; f.save();
    await runWorkflow(f.planPath, f.statePath); writeFileSync(f.input, 'ok');
    const s = await runWorkflow(f.planPath, f.statePath, { resume: true }); assert.equal(s.status, 'blocked'); assert.equal(existsSync(f.marker), false); });
  await test('stale-input-invalidates-completed-stages', async () => { const f = fixture(); await runWorkflow(f.planPath, f.statePath);
    writeFileSync(f.input, 'ok\n'); const s = await runWorkflow(f.planPath, f.statePath, { resume: true });
    assert.equal(s.status, 'completed'); assert.equal(s.stages[0].history[0].reason, 'inputs-changed'); });
  await test('later-action-cannot-leave-stale-earlier-completion', async () => { const f = fixture();
    f.plan.stages[1].actions = [f.cmd('이전 입력 변경', `require('fs').appendFileSync(${JSON.stringify(f.input)},${JSON.stringify('\n')})`)]; f.save();
    const s = await runWorkflow(f.planPath, f.statePath); assert.equal(s.status, 'needs-rework');
    assert.equal(s.stages[0].status, 'pending'); assert.notEqual(s.status, 'completed'); });
  await test('changed-plan-cannot-resume', async () => { const f = fixture(); await runWorkflow(f.planPath, f.statePath);
    f.plan.selectionReason += ' changed'; f.save(); await assert.rejects(runWorkflow(f.planPath, f.statePath, { resume: true }), /resume-plan-changed/); });
  await test('explicit-dependency-revision-retains-history', async () => { const f = fixture(); await runWorkflow(f.planPath, f.statePath);
    const previous = join(f.dir, 'previous.json'); writeFileSync(previous, readFileSync(f.planPath));
    const added = join(f.dir, 'added.txt'); writeFileSync(added, 'dependency'); f.plan.stages[0].inputs.push(added); f.save();
    const s = await runWorkflow(f.planPath, f.statePath, { resume: true, replanFrom: previous, reason: '확인한 추가 입력을 검증 범위에 포함' });
    assert.equal(s.status, 'completed'); assert.equal(s.planHistory.length, 1); assert.ok(s.stages[0].history.length > 0); });
  await test('dependency-revision-cannot-weaken-checks', async () => { const f = fixture(); await runWorkflow(f.planPath, f.statePath);
    const previous = join(f.dir, 'previous.json'); writeFileSync(previous, readFileSync(f.planPath));
    f.plan.stages[0].checks[0].command = f.cmd('가짜 통과', 'process.exit(0)'); f.save();
    await assert.rejects(runWorkflow(f.planPath, f.statePath, { resume: true, replanFrom: previous, reason: '변경' }), /replan-scope-or-check-change/); });
  await test('dependency-revision-cannot-remove-inputs', async () => { const f = fixture();
    const added = join(f.dir, 'second.txt'); writeFileSync(added, 'dependency'); f.plan.stages[0].inputs.push(added); f.save();
    await runWorkflow(f.planPath, f.statePath); const previous = join(f.dir, 'previous.json'); writeFileSync(previous, readFileSync(f.planPath));
    f.plan.stages[0].inputs.pop(); f.save();
    await assert.rejects(runWorkflow(f.planPath, f.statePath, { resume: true, replanFrom: previous, reason: '변경' }), /replan-scope-or-check-change/); });
  await test('forged-completion-is-rejected-on-resume', async () => { const f = fixture(); const s = await runWorkflow(f.planPath, f.statePath);
    s.stages[0].attempts[0].checks[0].exitCode = 1; writeFileSync(f.statePath, JSON.stringify(s));
    await assert.rejects(runWorkflow(f.planPath, f.statePath, { resume: true }), /completion-unverified/); });
  await test('changed-log-is-rejected-on-resume', async () => { const f = fixture(); const s = await runWorkflow(f.planPath, f.statePath);
    writeFileSync(s.stages[0].attempts[0].checks[0].stdoutPath, 'changed');
    await assert.rejects(runWorkflow(f.planPath, f.statePath, { resume: true }), /log-changed/); });
  await test('completed-successor-cannot-bypass-unfinished-stage', async () => { const f = fixture(); const s = await runWorkflow(f.planPath, f.statePath);
    s.stages[0].status = 'pending'; assert.equal(validateWorkflowState(f.plan, s).code, 'workflow-stage-skip'); });
  await test('parallel-writer-is-blocked', async () => { const f = fixture(); mkdirSync(f.statePath + '.lock'); await assert.rejects(runWorkflow(f.planPath, f.statePath), /EEXIST/); });
  await test('timeout-kills-child-and-blocks-successor', async () => { const f = fixture(); f.plan.stages[0].checks[0].command = f.cmd('시간 초과',
    `setTimeout(()=>require('fs').writeFileSync(${JSON.stringify(f.marker)},'orphan'),800)`, 100); f.save();
    const s = await runWorkflow(f.planPath, f.statePath); assert.equal(s.stages[0].attempts[0].checks[0].status, 'timeout');
    await sleep(900); assert.equal(existsSync(f.marker), false); });
  await test('cancel-kills-child-and-keeps-unverified', async () => { const f = fixture(); f.plan.stages[0].checks[0].command = f.cmd('취소 대상', 'setTimeout(()=>{},5000)'); f.save();
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 120);
    const s = await runWorkflow(f.planPath, f.statePath, { signal: controller.signal }); clearTimeout(timer);
    assert.equal(s.status, 'cancelled'); assert.notEqual(s.stages[0].status, 'completed'); assert.equal(existsSync(f.marker), false); });
  assert.ok(results.length, 'No workflow test matched');
  const report = { passed: true, count: results.length, cases: results, measurements, ...(filter ? { filter } : {}) };
  if (process.env.AS_WORKFLOW_EVIDENCE_DIR && !filter) writeFileSync(join(process.env.AS_WORKFLOW_EVIDENCE_DIR, 'runner-tests.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally { rmSync(root, { recursive: true, force: true }); }
