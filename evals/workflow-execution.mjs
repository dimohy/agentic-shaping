import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { delimiter, extname, isAbsolute, join, resolve } from 'node:path';

export const digest = value => createHash('sha256').update(value).digest('hex');
export const catalogBytes = readFileSync(new URL('../workflows/catalog.v1.json', import.meta.url));
export const workflowCatalog = JSON.parse(catalogBytes);
const text = value => typeof value === 'string' && value.trim().length > 0;
const fail = code => ({ allowed: false, code });
const specificTaskSummary = value => text(value) && !workflowCatalog.workflows.some(workflow =>
  [workflow.id, workflow.label, ...workflow.kinds].some(category => category.toLowerCase() === value.trim().toLowerCase()));

export function validateWorkflowPlan(plan) {
  if (!plan || plan.schemaVersion !== 1 || !/^[a-zA-Z0-9_-]{1,80}$/.test(plan.runId ?? '')
      || plan.scopeAuthorized !== true || !text(plan.task?.summary) || !text(plan.selectionReason)) return fail('workflow-plan-invalid');
  const chosen = workflowCatalog.workflows.find(x => x.id === plan.workflowId);
  if (!chosen || !chosen.kinds.includes(plan.task.kind)) return fail('workflow-kind-mismatch');
  if (!specificTaskSummary(plan.task.summary)) return fail('workflow-task-summary-required');
  if (!Array.isArray(plan.stages) || !Array.isArray(plan.omittedStages)) return fail('workflow-stages-invalid');
  const selected = plan.stages.map(x => x.id);
  if (new Set(selected).size !== selected.length) return fail('workflow-stage-duplicate');
  if (chosen.stages.some(x => x.required && !selected.includes(x.id))) return fail('workflow-required-stage-missing');
  const ordered = chosen.stages.filter(x => selected.includes(x.id)).map(x => x.id);
  if (JSON.stringify(ordered) !== JSON.stringify(selected)) return fail('workflow-stage-order');
  const omitted = chosen.stages.filter(x => !selected.includes(x.id));
  if (plan.omittedStages.length !== omitted.length || omitted.some(x =>
      !plan.omittedStages.some(o => o.id === x.id && text(o.reason)))) return fail('workflow-omission-unexplained');
  const seenChecks = new Map();
  for (const stage of plan.stages) {
    if (!Array.isArray(stage.inputs) || !stage.inputs.length || stage.inputs.some(x => !text(x))
        || !Array.isArray(stage.actions) || !Array.isArray(stage.checks) || !stage.checks.length
        || !Array.isArray(stage.repairs) || !Number.isInteger(stage.maxAttempts) || stage.maxAttempts < 1 || stage.maxAttempts > 5
        || !Number.isInteger(stage.maxDurationMs) || stage.maxDurationMs < 100 || stage.maxDurationMs > 3_600_000)
      return fail('workflow-stage-contract');
    if (stage.checks.some(c => !text(c.id)) || new Set(stage.checks.map(c => c.id)).size !== stage.checks.length)
      return fail('workflow-check-contract');
    for (const command of [...stage.actions, ...stage.checks.map(x => x.command), ...stage.repairs]) {
      if (!command || !text(command.executable) || !text(command.cwd) || !text(command.label)
          || !Array.isArray(command.args) || command.args.some(x => typeof x !== 'string')
          || !Number.isInteger(command.timeoutMs) || command.timeoutMs < 10 || command.timeoutMs > stage.maxDurationMs)
        return fail('workflow-command-contract');
    }
    for (const check of stage.checks) {
      const { scope, reuse, command } = check;
      if (scope !== undefined && !['focused', 'full'].includes(scope)) return fail('workflow-check-scope');
      if (scope === 'full' && stage.id !== 'verify') return fail('workflow-full-check-stage');
      const key = JSON.stringify([command.executable, command.cwd, command.args]);
      if (seenChecks.has(key) && (seenChecks.get(key) === 'full' || scope === 'full'))
        return fail('workflow-duplicate-full-check');
      seenChecks.set(key, scope);
      // Only explicitly independent, deterministic checks may reuse a result.
      // Their inputs extend (never replace) the common stage inputs.
      if (reuse !== undefined && (!Array.isArray(reuse?.inputs) || !reuse.inputs.length || !reuse.inputs.every(text)
          || !Array.isArray(reuse.environment) || !reuse.environment.every(name => text(name) && !name.includes('='))))
        return fail('workflow-reuse-dependencies');
    }
  }
  return { allowed: true, code: 'workflow-plan-ready', workflow: chosen };
}

// Hash declared input files and actual executable bytes; callers must declare the
// complete dependency set. This does not discover undeclared semantic dependencies.
export function resolveWorkflowExecutable(command, cwd = process.cwd()) {
  const explicit = isAbsolute(command) || command.includes('/') || command.includes('\\');
  const extensions = process.platform === 'win32' && !extname(command) ? ['', '.exe', '.com'] : [''];
  const paths = explicit ? [resolve(cwd, command)] : (process.env.PATH ?? '').split(delimiter)
    .filter(Boolean).flatMap(dir => extensions.map(extension => resolve(cwd, join(dir.replace(/^"|"$/g, ''), command + extension))));
  for (const candidate of paths) {
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
      return realpathSync(candidate);
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) throw error;
    }
  }
  throw Error(`workflow-executable-not-found:${command}`);
}

// Hash the same executable or shared input only once within a synchronous
// snapshot. Never carry the cache across an action, a check or a resume.
function snapshot() {
  const hashes = new Map();
  return path => {
    const file = realpathSync(path);
    if (!hashes.has(file)) hashes.set(file, digest(readFileSync(file)));
    return [file, hashes.get(file)];
  };
}
function commandInputs(c, read) {
  if (!statSync(c.cwd).isDirectory()) throw Error('workflow-working-directory-missing');
  const executable = resolveWorkflowExecutable(c.executable, c.cwd);
  return { executable, sha256: read(executable)[1], args: c.args, cwd: resolve(c.cwd) };
}

// Values are used in memory only. State files contain the digest, never the
// environment. The declared tool/script, inputs and expected output must match.
function dependencies(check, read) {
  const { args, cwd } = check.command;
  const script = /^-file$/i.test(args[0]) ? args[1] : args[0];
  const files = check.reuse.inputs.map(read);
  // A change to an interpreter's direct script must also invalidate the check.
  // Transitive dependencies and indirect entry points are declared by the plan.
  if (script && !script.startsWith('-') && /\.(?:[cm]?js|ts|py|ps1|sh|cmd|bat)$/i.test(script))
    files.push(read(resolve(cwd, script)));
  return { files,
    environment: check.reuse.environment.map(name => [name, process.env[name] ?? null]) };
}
export function checkFingerprint(stage, check) {
  const read = snapshot();
  return digest(JSON.stringify([stage.id, check.id, check.scope, stage.inputs.map(read),
    commandInputs(check.command, read), check.command.timeoutMs, dependencies(check, read)]));
}
export function stageFingerprint(stage) {
  const read = snapshot();
  const files = stage.inputs.map(read);
  const commands = [...stage.actions, ...stage.checks.map(x => x.command), ...stage.repairs].map(c => commandInputs(c, read));
  const reusable = stage.checks.filter(check => check.reuse).map(check => dependencies(check, read));
  return digest(JSON.stringify({ files, commands, ...(reusable.length ? { reusable } : {}) }));
}

export function originalCheck(row, ref, index) {
  if (!ref || !Number.isInteger(ref.generation) || ref.generation < 0 || !Number.isInteger(ref.attempt) || ref.attempt < 1)
    return;
  const group = ref.generation === (row.history?.length ?? 0) ? row : row.history?.[ref.generation];
  const attempt = group?.attempts?.[ref.attempt - 1];
  if (attempt?.number !== ref.attempt || !['passed', 'failed'].includes(attempt.status)) return;
  const result = attempt.checks?.[index];
  if (result?.status === 'passed' && result.exitCode === 0 && !Object.hasOwn(result, 'reusedFrom')
      && text(result.stdoutPath) && text(result.stderrPath) && Date.parse(result.finishedUtc) >= Date.parse(result.startedUtc)
      && ['checkSha256', 'stdoutSha256', 'stderrSha256', 'executableSha256'].every(key => /^[a-f0-9]{64}$/.test(result[key])))
    return result;
}

export function logsMatch(record) {
  return digest(readFileSync(record.stdoutPath)) === record.stdoutSha256
    && digest(readFileSync(record.stderrPath)) === record.stderrSha256;
}

export function validateWorkflowState(plan, state, verifyLocalLogs = false) {
  const choice = validateWorkflowPlan(plan);
  if (!choice.allowed || state.contractId !== 'AS-WF-001' || state.workflowId !== plan.workflowId
      || state.runId !== plan.runId || state.scopePreserved !== true || state.stages?.length !== plan.stages.length)
    return fail('workflow-state-binding');
  let unfinished = false;
  for (let i = 0; i < plan.stages.length; i++) {
    const row = state.stages[i], step = plan.stages[i];
    if (row.id !== step.id || row.label !== choice.workflow.stages.find(x => x.id === step.id).label
        || !Array.isArray(row.attempts) || row.attempts.length > step.maxAttempts) return fail('workflow-state-coverage');
    if (unfinished && row.status !== 'pending') return fail('workflow-stage-skip');
    if (row.status !== 'completed') { unfinished = true; continue; }
    const last = row.attempts.at(-1);
    if (!last || last.status !== 'passed' || last.verificationInputSha256 !== row.inputSha256
        || last.actions?.length !== step.actions.length || last.checks?.length !== step.checks.length)
      return fail('workflow-completion-unverified');
    for (const [j, record] of [...last.actions, ...last.checks].entries()) {
      if (record.status !== 'passed' || record.exitCode !== 0 || !/^[a-f0-9]{64}$/.test(record.stdoutSha256 ?? '')
          || !/^[a-f0-9]{64}$/.test(record.stderrSha256 ?? '') || !/^[a-f0-9]{64}$/.test(record.executableSha256 ?? ''))
        return fail('workflow-completion-unverified');
      const index = j - last.actions.length;
      if (index >= 0 && record.id !== step.checks[index].id)
        return fail('workflow-check-coverage');
      if (step.checks[index]?.reuse && !/^[a-f0-9]{64}$/.test(record.checkSha256 ?? ''))
        return fail('workflow-reuse-unverified');
      if (Object.hasOwn(record, 'reusedFrom')) {
        const original = originalCheck(row, record.reusedFrom, index);
        if (!step.checks[index]?.reuse || !original
            || ['id', 'checkSha256', 'executableSha256', 'stdoutSha256', 'stderrSha256', 'stdoutPath', 'stderrPath',
              'startedUtc', 'finishedUtc'].some(key => record[key] !== original[key]))
          return fail('workflow-reuse-unverified');
      }
      if (verifyLocalLogs && !logsMatch(record)) return fail('workflow-log-changed');
    }
  }
  if ((state.status === 'completed') !== state.stages.every(x => x.status === 'completed')) return fail('workflow-completion-unverified');
  return { allowed: true, code: 'workflow-state-valid' };
}

const labels = { pending: '대기', running: '실행 중', verifying: '검증 중', 'needs-rework': '수정 필요',
  retrying: '수정·재검증', blocked: '중단', cancelled: '취소', completed: '검증 완료' };
const cell = value => String(value).replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ');
export function renderWorkflow(state, plan) {
  if (!specificTaskSummary(plan?.task?.summary)) throw Error('workflow-task-summary-required');
  const current = state.stages.find(x => x.status !== 'completed');
  return `작업: ${cell(plan.task.summary)}\n워크플로우: ${cell(state.workflowLabel)} (${state.workflowId}@${state.workflowVersion})\n`
    + `현재 단계: ${current ? `${state.stages.indexOf(current) + 1}/${state.stages.length} ${cell(current.label)}` : '전체 단계 검증 완료'}\n\n`
    + '| 단계 | 상태 | 검증·다음 행동 |\n| --- | --- | --- |\n'
    + state.stages.map((x, i) => `| ${i + 1}. ${cell(x.label)} | ${labels[x.status] ?? cell(x.status)} | ${cell(x.note ?? '실행 전')} |`).join('\n');
}
