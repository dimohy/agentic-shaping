# Verified task workflows — AS-WF-001

Select `catalog.v1.json` by the current task kind, with a reason. Keep mandatory
stages in order; explain optional omissions. A small one-off task uses the two
stage `simple-task` workflow. Selection needs Agent judgment; matching a kind
does not prove semantic suitability.

## Reuse an existing command

Search the project before adding a script. For example, run
`node scripts/run-workflow.mjs --find "wiki test" PATH_TO_PROJECT`. The runner
matches every term against paths in `scripts`, `tools`, `evals`, `tests` and
`hooks`, ignoring case and punctuation. It lists tracked and nonignored new
files in Git without executing them. Check what each candidate actually does,
its inputs and its side effects. Use the matching command with new arguments.
If nothing matches, inspect the project's documented commands before deciding
whether the task needs any new code.

## Group edits before final verification

For a system change, put affected cases in `implement` and each mandatory full
suite once in `verify`. Use `scope: "focused"` or `scope: "full"` on checks.
The runner rejects a full check in an earlier stage and a duplicate of its
executable, working directory and arguments anywhere in the check list.

```sh
node scripts/run-workflow.mjs PLAN.json STATE.json --focus
node scripts/run-workflow.mjs PLAN.json STATE.json --resume --focus
node scripts/run-workflow.mjs PLAN.json STATE.json --resume
```

The first two commands stop after `implement`. A successful focused run
leaves the remaining stages pending. Use the last command after grouping edits
to run all remaining stages, including any selected independent review. For
precise control of individual stages, the existing commands still work.

```sh
node scripts/run-workflow.mjs PLAN.json STATE.json --step define
node scripts/run-workflow.mjs PLAN.json STATE.json --resume --step implement
node scripts/run-workflow.mjs PLAN.json STATE.json --resume
```

The plan contains `schemaVersion:1`, a unique `runId`, `scopeAuthorized:true`,
`task:{kind,summary}`, `workflowId`, `selectionReason`, `omittedStages:[{id,reason}]`
and selected `stages`. Each stage declares `id`, input file paths, `actions`,
`checks:[{id,command}]`, `repairs`, `maxAttempts` (1..5) and `maxDurationMs`.
A command contains an actual executable path, argument array, working directory,
safe display label and timeout. No shell is added. Reuse project commands and
validators; do not write a fresh wrapper for each action. Scope flags never grant
permissions. Use idempotent actions for stages that may need re-execution; do not
put irreversible publishing in an unbounded repair loop.

Every display starts with the concrete task from the bound `plan.task.summary`,
in the user's language, naming the target and action. For example, use
`Sollang 표현식 검증 완료 캐시 234개 정리`; `간단한 작업` only identifies a workflow
category and is rejected as a task summary. The renderer takes the validated plan
at every transition, so an old task title is never copied from a previous state.
Task text is escaped to keep newlines and pipes from injecting table rows.

The runner then prints workflow identity, current stage and stage results from durable
state and updates `STATE.json.md`. Show that table in the conversation at stage
transitions, verification failure, rework, interruption, resume and completion.
Never replace it with manually invented checkmarks. Logs are separate under
`STATE.json.logs`; keep secrets out of commands, labels, inputs and logs.

Every selected stage needs a real verifier. Action success alone cannot complete
it or launch a successor. Failed verification invokes that stage's declared
repair and rechecks within fixed attempt/time limits. Without a repair command,
the runner stops `needs-rework`: inspect the actual source, correct it, then resume
the same state. An unchanged failed input cannot be blindly retried, and resume
does not reset budgets. Completed stages are reused only while declared inputs
and executable bytes match. Changed upstream inputs invalidate affected stages
and successors while retaining historical records and logs.

If inspection reveals a missing input dependency, retain the exact previous plan
and explicitly resume with `--replan-from PREVIOUS.json --reason TEXT`. This
operation only adds input dependencies; it cannot change task scope, stage order,
commands, expectations or budgets, or remove inputs. It records both plan hashes
and invalidates affected stages with their previous attempts preserved. A changed
plan without this explicit, constrained operation remains blocked.

## Reuse a passing check on retry

Only opt in for a deterministic, independent check with known dependencies.
For example, give one check `"reuse":{"inputs":["tests/parser.mjs","src/parser.mjs"],"environment":["LANG"]}`.
List common inputs on the stage and additional files on each check. All input
paths are relative to the runner's working directory unless absolute. Use
`environment:[]` if the result is independent of environment variables.
Include configuration, fixtures, imported code and expected results. Leave
`reuse` out for live services, time-dependent checks, incomplete dependency
lists and operations that change the deliverable.

The runner compares the previous attempt's passing check with the current
inputs, command, executable bytes and declared environment. A direct script
argument is also hashed. Only a digest of the environment enters the state.
The original check and its logs must still match. A failed or missing check
cannot draw on an older pass. Actions and repairs always execute when needed.
Changing a common input invalidates every check in that stage. Changing an
individual input allows independent passes to stand. Use
`node evals/verify-workflow-execution.mjs --filter reuse-` for this area
during editing. An empty match fails and a filtered run never replaces the
complete test report.

Timeouts/cancellation terminate the active child tree. An abandoned lock or
interrupted child blocks resume until its process/state has been inspected; do
not delete a lock blindly. Failed, cancelled or unexecuted checks remain
unverified. This is enforcement inside this runner, not interception of all
commands in every Agent host. Remote Slogs validation checks supplied records;
it cannot certify remote process authenticity. Semantic/creative review still
requires the actual artifact, explicit judgment and the existing SOP evidence.

Verify actual execution and negative controls with:

```sh
node evals/verify-workflow-execution.mjs
```

Slogs provides `llm_wiki_workflow_catalog` and `llm_wiki_prepare_workflow` using the
same versioned catalog. Pass the **exact** plan JSON used by the runner and its
state JSON. Display accepted `renderedWorkflowText` unchanged. Omit state only
for initial selection; it displays pending stages and never completed execution.
