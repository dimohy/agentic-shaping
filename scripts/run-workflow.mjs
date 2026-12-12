import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, openSync, closeSync, writeSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { catalogBytes, checkFingerprint, digest, logsMatch, originalCheck, renderWorkflow, resolveWorkflowExecutable,
  stageFingerprint, validateWorkflowPlan, validateWorkflowState } from '../evals/workflow-execution.mjs';

// Search versioned and new project commands without scanning build products or
// executing a candidate. The caller checks purpose and required arguments.
export function findWorkflowCommands(query, cwd = process.cwd()) {
  const normalize = text => text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const terms = query.trim().split(/\s+/).map(normalize).filter(Boolean);
  if (!terms.length) throw Error('workflow-search-term-required');
  const files = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--',
    'scripts/', 'tools/', 'evals/', 'tests/', 'hooks/'], { cwd, encoding: 'utf8', windowsHide: true });
  if (files.error) throw files.error;
  if (files.status !== 0) throw Error('workflow-project-inventory-failed: ' + files.stderr.trim());
  return [...new Set(files.stdout.split('\0'))].filter(file => /\.(?:mjs|cjs|js|ts|py|ps1|sh|cmd|bat)$/i.test(file)
    && !/(^|\/)(?:bin|obj|artifacts|node_modules|\.venv)\//i.test(file)
    && terms.every(term => normalize(file).includes(term))
    && lstatSync(resolve(cwd, file), { throwIfNoEntry: false })?.isFile()).sort();
}

// Use only the most recent attempt in this stage. A failed check, a missing
// record or a different dependency cannot be replaced with an older success.
function priorResult(row, attempt, index, id, hash) {
  const generation = row.history?.length ?? 0;
  const previous = row.attempts.at(-2) ?? row.history?.at(-1)?.attempts.at(-1);
  if (!previous || !['passed', 'failed'].includes(previous.status)) return;
  const last = previous.checks[index];
  if (last?.checkSha256 !== hash || last.status !== 'passed' || last.exitCode !== 0) return;
  const ref = last.reusedFrom ?? { generation: attempt.number === 1 ? generation - 1 : generation, attempt: previous.number };
  const source = originalCheck(row, ref, index);
  if (source?.checkSha256 !== hash || source.id !== id || source.id !== last.id) return;
  if (!logsMatch(source)) throw Error('workflow-log-changed');
  return { ...source, reusedFrom: ref };
}

// Only the failed step and outcome belong in the display. Command arguments,
// file paths and program output can contain private data and stay in local logs.
function failureNote(attempt) {
  for (const [kind, records] of [['수정', attempt.repairs], ['검사', attempt.checks], ['실행', attempt.actions]]) {
    const failed = records.at(-1);
    if (!failed || failed.status === 'passed') continue;
    const outcome = failed.status === 'timeout' ? '시간 초과' : failed.status === 'log-limit' ? '로그 한도 초과'
      : failed.exitCode == null ? '실행 실패' : '종료 코드 ' + failed.exitCode;
    return `${kind} ${failed.id ?? records.length} 실패(${outcome})`;
  }
  return '검사 도중 입력 변경';
}

export async function runWorkflow(planPath, statePath, options = {}) {
  planPath = resolve(planPath); statePath = resolve(statePath);
  const raw = readFileSync(planPath), plan = JSON.parse(raw), decision = validateWorkflowPlan(plan);
  if (!decision.allowed) throw Error(decision.code);
  if (options.focus && (options.step || plan.workflowId !== 'system-change')) throw Error('workflow-focus-requires-system-change');
  // Probe every declared file/executable before launching any action.
  plan.stages.forEach(stageFingerprint);
  mkdirSync(dirname(statePath), { recursive: true });
  const lock = `${statePath}.lock`;
  mkdirSync(lock); // Concurrent writers and abandoned locks fail closed.
  writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, startedUtc: new Date().toISOString() }));
  let state, cancelled = false, activeChild, lastDisplay;
  const stopChild = child => {
    if (!child?.pid) return;
    if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
  };
  const cancel = () => { cancelled = true; stopChild(activeChild); };
  process.on('SIGINT', cancel); process.on('SIGTERM', cancel);
  options.signal?.addEventListener('abort', cancel, { once: true });
  const save = () => {
    state.updatedUtc = new Date().toISOString();
    writeFileSync(`${statePath}.tmp`, JSON.stringify(state, null, 2) + '\n');
    for (let attempt = 0; ; attempt++) {
      try { renameSync(`${statePath}.tmp`, statePath); break; }
      catch (error) {
        // Windows can briefly deny replacement of a recently observed file. Keep the old
        // state and atomic rename semantics; persistent denial remains a fatal error.
        if (process.platform !== 'win32' || error.code !== 'EPERM' || attempt >= 4) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (2 ** attempt));
      }
    }
    const display = renderWorkflow(state, plan);
    writeFileSync(`${statePath}.md`, display + '\n');
    if (display !== lastDisplay) options.onDisplay?.(display);
    lastDisplay = display;
  };
  const invalidateFrom = index => {
    for (const row of state.stages.slice(index)) {
      if (row.status === 'pending' && !row.attempts.length) continue;
      row.history = [...(row.history ?? []), { reason: 'inputs-changed', inputSha256: row.inputSha256,
        startedUtc: row.startedUtc, attempts: row.attempts }];
      row.status = 'pending'; row.attempts = []; row.inputSha256 = null;
      row.note = '입력이 바뀌어 다시 검증합니다'; delete row.startedUtc;
    }
  };
  const staleCompleted = () => state.stages.findIndex((x, i) => x.status === 'completed'
    && x.inputSha256 !== stageFingerprint(plan.stages[i]));
  try {
    if (existsSync(statePath)) {
      if (!options.resume) throw Error('workflow-state-exists-use-resume');
      state = JSON.parse(readFileSync(statePath, 'utf8'));
      let dependencyRevision = -1;
      if (state.planSha256 !== digest(raw) && options.replanFrom && options.reason?.trim()) {
        const previousRaw = readFileSync(options.replanFrom), previous = JSON.parse(previousRaw);
        if (digest(previousRaw) !== state.planSha256) throw Error('workflow-replan-source-mismatch');
        const withoutInputs = value => ({ ...value, stages: value.stages.map(({ inputs, ...rest }) => rest) });
        if (JSON.stringify(withoutInputs(previous)) !== JSON.stringify(withoutInputs(plan))
            || previous.stages.some((stage, i) => stage.inputs.some(path => !plan.stages[i].inputs.includes(path))))
          throw Error('workflow-replan-scope-or-check-change');
        dependencyRevision = plan.stages.findIndex((stage, i) => JSON.stringify(stage.inputs) !== JSON.stringify(previous.stages[i].inputs));
        if (dependencyRevision < 0) throw Error('workflow-replan-without-new-dependencies');
        state.planHistory = [...(state.planHistory ?? []), { previousPlanSha256: state.planSha256,
          nextPlanSha256: digest(raw), reason: options.reason, atUtc: new Date().toISOString(), firstAffectedStage: plan.stages[dependencyRevision].id }];
        state.planSha256 = digest(raw);
      }
      if (state.planSha256 !== digest(raw) || state.catalogSha256 !== digest(catalogBytes)) throw Error('workflow-resume-plan-changed');
      if (state.activeCommand?.pid) throw Error('workflow-interrupted-child-requires-inspection');
      const stateDecision = validateWorkflowState(plan, state, true);
      if (!stateDecision.allowed) throw Error(stateDecision.code);
      const observedStale = staleCompleted();
      const stale = dependencyRevision < 0 ? observedStale : observedStale < 0 ? dependencyRevision : Math.min(dependencyRevision, observedStale);
      if (stale >= 0) invalidateFrom(stale);
    } else {
      state = { schemaVersion: 1, contractId: 'AS-WF-001', runId: plan.runId, planSha256: digest(raw),
        catalogSha256: digest(catalogBytes), workflowId: decision.workflow.id, workflowVersion: JSON.parse(catalogBytes).version,
        workflowLabel: decision.workflow.label, taskKind: plan.task.kind, selectionReason: plan.selectionReason,
        scopePreserved: true, status: 'running', stages: plan.stages.map(x => ({ id: x.id,
          label: decision.workflow.stages.find(s => s.id === x.id).label, status: 'pending', attempts: [], note: '실행 전' })) };
    }
    const currentIndex = state.stages.findIndex(x => x.status !== 'completed');
    if (options.step && state.stages[currentIndex]?.id !== options.step) throw Error('workflow-out-of-order-launch');
    save();
    async function execute(command, stage, row, attempt, type, index) {
      if (cancelled) return { status: 'cancelled', exitCode: null };
      const remaining = stage.maxDurationMs - (Date.now() - Date.parse(row.startedUtc));
      if (remaining <= 0) return { status: 'timeout', exitCode: null };
      const logDir = `${statePath}.logs`; mkdirSync(logDir, { recursive: true });
      const prefix = `${row.id}-${row.history?.length ?? 0}-${attempt.number}-${type}-${index}`;
      const stdoutPath = join(logDir, `${prefix}.stdout.log`), stderrPath = join(logDir, `${prefix}.stderr.log`);
      const out = openSync(stdoutPath, 'wx'), err = openSync(stderrPath, 'wx');
      const executable = resolveWorkflowExecutable(command.executable, command.cwd);
      const result = { label: command.label, executableSha256: digest(readFileSync(executable)),
        startedUtc: new Date().toISOString(), status: 'running', exitCode: null, stdoutPath, stderrPath };
      let timedOut = false, overflow = false, bytes = 0;
      const child = spawn(executable, command.args, { cwd: command.cwd, shell: false,
        windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
      activeChild = child; state.activeCommand = { pid: child.pid, stageId: row.id, label: command.label }; save();
      const timer = setTimeout(() => { timedOut = true; stopChild(child); }, Math.min(command.timeoutMs, remaining));
      for (const [stream, fd] of [[child.stdout, out], [child.stderr, err]]) stream.on('data', buffer => {
        bytes += buffer.length;
        if (bytes > 16 * 1024 * 1024) { overflow = true; stopChild(child); return; }
        writeSync(fd, buffer);
      });
      await new Promise(resolve => { child.once('error', e => { result.error = e.message; }); child.once('close', (code, signal) => {
        result.exitCode = code; result.signal = signal; resolve();
      }); });
      clearTimeout(timer); closeSync(out); closeSync(err); activeChild = undefined; delete state.activeCommand;
      result.finishedUtc = new Date().toISOString();
      result.status = cancelled ? 'cancelled' : timedOut ? 'timeout' : overflow ? 'log-limit' : result.exitCode === 0 ? 'passed' : 'failed';
      result.stdoutSha256 = digest(readFileSync(stdoutPath)); result.stderrSha256 = digest(readFileSync(stderrPath));
      save(); return result;
    }
    for (let i = 0; i < plan.stages.length; i++) {
      const stage = plan.stages[i], row = state.stages[i];
      if (row.status === 'completed') continue;
      if (options.focus && !['define', 'implement'].includes(stage.id)) break;
      const stale = staleCompleted();
      if (stale >= 0) { invalidateFrom(stale); state.status = 'needs-rework'; save(); return state; }
      row.startedUtc ??= new Date().toISOString();
      while (!cancelled && row.attempts.length < stage.maxAttempts && Date.now() - Date.parse(row.startedUtc) < stage.maxDurationMs) {
        const input = stageFingerprint(stage), last = row.attempts.at(-1);
        // Actions can generate the very input that failed verification. Compare
        // the repaired files to what the check actually saw, before redoing work.
        if (last && last.status === 'failed' && (last.verificationInputSha256 ?? last.inputSha256) === input) {
          row.status = 'needs-rework'; row.note = failureNote(last) + ' · 입력이 같아 중단했습니다. 원인을 수정한 뒤 재개하세요'; break;
        }
        const attempt = { number: row.attempts.length + 1, inputSha256: input, actions: [], checks: [], repairs: [], status: 'running' };
        row.attempts.push(attempt); row.status = 'running'; state.status = 'running'; row.note = `시도 ${attempt.number}/${stage.maxAttempts}`; save();
        for (let j = 0; j < stage.actions.length; j++) {
          const result = await execute(stage.actions[j], stage, row, attempt, 'action', j); attempt.actions.push(result);
          if (result.status !== 'passed') break;
        }
        const actionPassed = attempt.actions.length === stage.actions.length && attempt.actions.every(x => x.status === 'passed');
        if (actionPassed && !cancelled) {
          attempt.verificationInputSha256 = stageFingerprint(stage);
          row.status = 'verifying'; row.note = '단계 완료 조건 검사 중'; save();
          for (let j = 0; j < stage.checks.length; j++) {
            const check = stage.checks[j];
            const hash = check.reuse && checkFingerprint(stage, check);
            const prior = hash && priorResult(row, attempt, j, check.id, hash);
            if (prior) { attempt.checks.push(prior); continue; }
            const result = await execute(check.command, stage, row, attempt, 'check', j);
            if (hash && result.status === 'passed') {
              if (hash === checkFingerprint(stage, check)) result.checkSha256 = hash;
              else result.status = 'inputs-changed';
            }
            attempt.checks.push({ id: check.id, ...result });
            if (result.status !== 'passed') break;
          }
        }
        if (!cancelled && actionPassed && attempt.checks.length === stage.checks.length && attempt.checks.every(x => x.status === 'passed')
            && attempt.verificationInputSha256 === stageFingerprint(stage)) {
          attempt.status = 'passed'; row.status = 'completed'; row.inputSha256 = attempt.verificationInputSha256;
          const reused = attempt.checks.filter(x => x.reusedFrom).length;
          row.note = `검증 ${attempt.checks.length}/${stage.checks.length} 통과` + (reused ? ` · 기존 결과 ${reused}건 재사용` : '');
          save(); break;
        }
        attempt.status = cancelled ? 'cancelled' : 'failed';
        if (!cancelled && stage.repairs.length && row.attempts.length < stage.maxAttempts) {
          row.status = 'retrying'; row.note = failureNote(attempt) + ' · 수정 후 재검증'; save();
          for (let j = 0; j < stage.repairs.length; j++) {
            const result = await execute(stage.repairs[j], stage, row, attempt, 'repair', j); attempt.repairs.push(result);
            if (result.status !== 'passed') break;
          }
          if (attempt.repairs.every(x => x.status === 'passed')) continue;
        }
        row.status = cancelled ? 'cancelled' : 'needs-rework';
        row.note = cancelled ? '취소로 검증 미완료' : failureNote(attempt) + ' · 해당 단계의 로그를 확인하고 수정 후 재개하세요';
        save(); break;
      }
      if (row.status !== 'completed') {
        if (row.attempts.length >= stage.maxAttempts || Date.now() - Date.parse(row.startedUtc) >= stage.maxDurationMs) {
          row.status = 'blocked';
          const last = row.attempts.at(-1);
          row.note = (last?.status === 'failed' ? failureNote(last) + ' · ' : '') + '정해 둔 시도·시간 한도에 도달했습니다';
        }
        state.status = cancelled ? 'cancelled' : row.status; save(); return state;
      }
      if (options.step) break;
    }
    const stale = staleCompleted();
    if (stale >= 0) { invalidateFrom(stale); state.status = 'needs-rework'; save(); return state; }
    state.status = state.stages.every(x => x.status === 'completed') ? 'completed' : 'running';
    if (options.focus && state.status === 'running') {
      const next = state.stages.find(x => x.status !== 'completed');
      if (next.status === 'pending') next.note = '수정을 마친 뒤 --resume으로 남은 검사를 실행하세요';
      else state.status = next.status;
    }
    save(); return state;
  } finally {
    process.off('SIGINT', cancel); process.off('SIGTERM', cancel); options.signal?.removeEventListener('abort', cancel);
    rmSync(lock, { recursive: true });
  }
}

async function main([plan, state, ...args]) {
  if (plan === '--find') {
    if (!state || args.length > 1) { console.error('Usage: run-workflow.mjs --find TERM [PROJECT]'); process.exitCode = 64; }
    else try { console.log(JSON.stringify(findWorkflowCommands(state, args[0]), null, 2)); }
    catch (error) { console.error(error.message); process.exitCode = 2; }
    return;
  }
  const parsed = {}; let valid = true;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--resume') parsed.resume = true;
    else if (args[i] === '--focus') parsed.focus = true;
    else if (['--step', '--replan-from', '--reason'].includes(args[i]) && args[i + 1] && !args[i + 1].startsWith('--')) {
      parsed[args[i] === '--step' ? 'step' : args[i] === '--replan-from' ? 'replanFrom' : 'reason'] = args[++i];
    } else { valid = false; break; }
  }
  if (!plan || !state || !valid || (parsed.replanFrom && (!parsed.reason || !parsed.resume))) {
    console.error('Usage: run-workflow.mjs PLAN STATE [--resume] [--focus | --step ID] [--replan-from PREVIOUS --reason TEXT]'); process.exitCode = 64;
  }
  else try {
    const result = await runWorkflow(plan, state, { ...parsed,
      onDisplay: text => process.stdout.write(text + '\n\n') });
    process.exitCode = result.status === 'completed' || ((parsed.step || parsed.focus) && result.status === 'running') ? 0 : 2;
  } catch (error) { console.error(error.message); process.exitCode = 2; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  await main(process.argv.slice(2));
