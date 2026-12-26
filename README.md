# Workflow extension

A staged workflow for implementation, independent review, local verification, test development, and optional publication. An extension background job runs stages in native subagents containing the original task, repository baseline, stage instructions, and structured handoff. Review exchanges continue both the responsible worker's and reviewer's conversations; other stages start with fresh context. Stages do not execute in the main model's conversation, and the extension does not filter or replace that conversation.

## Installation

This extension lives in its own repository. Clone it anywhere and link it into omp:

```sh
git clone https://github.com/awwit/omp-distributed-workflow.git
cd omp-distributed-workflow
omp plugin link .
```

The link uses this checkout, so keep it in place. Restart omp after linking to load `/workflow`. No `npm install` or build step is required: `package.json` declares `index.ts` as the extension entry point, and omp loads the TypeScript source directly.

For a single session without installing, run `omp --extension /absolute/path/to/omp-distributed-workflow` from the repository you want to change.

## Start and control

Start omp in the repository you want to change, not necessarily this extension's checkout. Run these commands in the omp UI:

```text
/workflow start Implement keyboard navigation for the results panel
/workflow status
/hub
/workflow roles
/workflow pause
/workflow resume Check the empty-results case as well
/workflow publish
/workflow cancel
/workflow help
```

- `start [task]` starts a workflow. Omit the task to open a form with a "Workflow task" editor, an "Auto-publish" checkbox (off by default), and a Submit button; cancelling or submitting blank input does not start a workflow. The repository must have an existing `HEAD` and a clean worktree, including no untracked files. Start is refused while another workflow or incompatible active/async work is in progress. The extension records the repository root, baseline commit, and original branch.
- `start --auto-publish [task]` explicitly opts into publication without the final approval wait. Omitting the task opens the same form with "Auto-publish" checked; you can uncheck it before submitting. Use this only when you want the agent to commit, push, and create or reuse a PR/MR after verification.
- `status` shows the current workflow state.
- `roles` shows every stage's model-role alias and built-in fallback.
- `pause` stops the active background run and invalidates its outstanding report attempt.
- `resume [feedback]` starts a fresh native subagent attempt at the current stage, optionally adding bounded corrective feedback. Explicit resume also resets an exhausted repair budget.
- `publish` grants approval at the publication gate. Without the start-time opt-in, passing final verification stops here rather than publishing automatically.
- `cancel` stops the workflow instead of continuing it. It does not roll back repository changes.
- `help` displays command help.

Ordinary, non-command user input pauses the workflow so new directions are not silently lost. Resume with any guidance needed to continue. Pause and cancel do not undo tool actions that already completed; inspect the worktree before deciding what to keep.

`/workflow` is an operator UI slash command, not a shell executable or agent tool. Successful reports advance automatically inside the extension's background job; the parent agent must not run slash commands through Bash or start subsequent stages itself. When paused, the operator inspects status and resumes in the omp UI.

## Stage models

Each stage first resolves its custom `modelRoles` alias through the existing model registry, then passes the concrete provider/model selector to the child so isolated child settings do not need to resolve the alias again. If that alias is unavailable, it uses the built-in role below:

| Stage | Custom model role | Built-in fallback |
| --- | --- | --- |
| Implementation | `workflow-implement` | `@task` |
| Production review | `workflow-review` | `@slow` |
| Verification | `workflow-verify` | `@slow` |
| Test development | `workflow-tests` | `@task` |
| Test review | `workflow-test-review` | `@slow` |
| Test repair | `workflow-fix-tests` | `@task` |
| Final verification | `workflow-final-verify` | `@slow` |
| Publication | `workflow-publish` | `@commit` |

Configure any desired custom roles in your existing `modelRoles` configuration; selectors use the `@workflow-…` spelling. No custom configuration is required when the built-in defaults resolve. The extension never writes or automatically edits model configuration. If neither a stage's custom role nor its fallback resolves, the workflow pauses instead of silently using the main model. Use `/workflow roles` to inspect the aliases and fallbacks.

## Stages and reports

The normal path is:

```text
implement → review → verify → tests → test-review → final-verify
                                                        ↓
                                               publication approval
                                                        ↓
                                                     publish
```

Implementation completes the requested production work. Review independently inspects changes against the saved baseline, including untracked files. Verification runs scoped local checks, including affected callers and UI surfaces where relevant. The tests stage writes deterministic behavior and edge-case tests and runs them. Test review independently checks test correctness and coverage; final verification checks the combined result before publication.

Each native subagent must return a report matching its JSON output schema and yield. There is no `workflow_report` tool or parent-model stage turn. Reports identify the current attempt and record a verdict (`pass`, `fail`, or `blocked`), summary, findings, checks, changed files, and a PR/MR URL when publication succeeds. Reported checks must be actual evidence, not proposed commands. Verification, tests, test repair, and final verification cannot pass without recorded checks. A pass cannot retain unresolved findings; a failure must identify at least one finding. Only a successful, non-aborted, non-truncated native result with valid structured output can advance a stage. Missing, invalid, or stale reports pause rather than silently advancing.

Production failures from implementation, review, verification, tests, or final verification return to implementation. Test-review failures go to `fix-tests`; that stage repairs tests without changing production code, reruns them, and returns to independent test review. Production defects discovered in test review or repair use `repair: "implementation"` on a failing report to restart implementation and all subsequent gates. Review feedback is a normal handoff, not a retry: it has no round limit and does not consume the retry budget. Other repair failures share a retry budget; the workflow pauses at the target repair stage on the third such failure by default. A blocked report pauses in place. Publication failures pause and are never automatically retried. Resuming a paused publication first repeats final verification, then returns to the publication approval gate unless auto-publication was explicitly enabled.

Report schemas are stage-specific: only test review and test repair expose `repair`, and only publication exposes `prUrl`. On passing or blocked test reports, `repair` must be omitted or `null`, never a repair target. This permits strict structured-output providers to represent an unused optional field without halting automatic progression.

The reviewer is first instantiated only after implementation finishes, with independent context. Findings are relayed through structured reports to the retained implementer using native follow-up turns. The implementer can fix each finding or provide an evidence-backed counterargument, then return a passing report with a "Ready for review" summary. The coordinator relays that response to the same reviewer, retaining its earlier findings and conversation. The reviewer independently checks the workspace, fixes, and counterarguments, and either raises remaining objections or passes with no findings. This exchange repeats as many times as needed; only reviewer approval advances to verification. Pause and cancel remain available throughout. Test development and test review use the same exchange.

Reviewers classify failing findings with `change: "correction"` or `change: "functionality"` (including mixed findings requiring new functionality). Both classifications return to the retained responsible worker; an omitted or null classification defaults to correction. Explicit `/workflow resume` starts a fresh attempt and resets reviewer conversations. Peer references persist with workflow state; if native continuation fails, the workflow pauses rather than silently losing context.

When a stage report sends the workflow back for changes, omp displays either a review feedback notice or a retry warning, with the source stage, destination, report summary, and first finding. Only retry warnings show the budget usage. `/workflow status` shows the latest handoff or pause reason; use `/hub` to inspect earlier stage reports.

Other handoffs preserve structured reports rather than carrying the full prior conversation into the next stage. Recent report history is limited to 12 entries. Summaries are limited to 4,000 characters; findings, checks, and changed-file lists each allow up to 40 entries of up to 2,000 characters. The repository and recorded baseline remain the source of truth.

## Subagent history

Use omp's standard `/hub` or `/subagents` interface to inspect workflow stage agents. Finished and failed agents remain in the native registry as idle agents, or parked agents after omp releases their live resources. Select a stage agent to read its conversation, tool activity, and any recorded error.

Fresh attempts have distinct agent IDs; review exchanges reuse each peer's agent ID with a new report attempt identifier. Native transcripts and result artifacts are saved under the parent session's artifacts directory, so the Hub can rediscover historical agents when that session is resumed. This history is independent of the 12-report workflow handoff window. Inspecting history does not automatically advance or retry a workflow stage; use `/workflow resume` for coordinator-managed recovery.

History requires a persisted omp session; a transient session pauses before launching a stage rather than silently discarding its transcript. Failures before a child session exists appear in `/workflow status`, not as a fabricated Hub entry. Earlier runs cannot be reconstructed if their transcripts were never saved.

## Publication safety

Only the publication stage is instructed to commit, push, or create a PR/MR. It must use a dedicated feature branch, never push the original or default branch, and selectively commit only task-related changes through omp's `eval` commit namespace. Broad staging, amend, force, reset, and merge operations are prohibited by the stage instructions. Unrelated edits and secrets must not be included.

Publication uses the existing authenticated `gh` or `glab` CLI to create or reuse a pull/merge request and verify its URL. Missing tools, authentication, or access should produce a blocked report, not a fabricated success. A successful publication report must include a credential-free HTTPS PR/MR URL. The workflow does not provision hosting accounts, credentials, or remote permissions.

## Recovery and limits

Workflow state is persisted in the session and isolated by session identity. Reloading or restoring a session, switching sessions, and session tree/branch/clear operations cancel the old background run and pause restored work. Late results from cancelled runs are discarded. Publication is not automatically resumed after restoration. Check `/workflow status`, inspect any completed tool effects, then use `/workflow resume [feedback]` to continue deliberately. An interrupted or aborted run, an agent error, or ending without a valid structured report also pauses rather than advancing. Fresh attempt identifiers prevent stale stage reports from completing a newer attempt.

Fresh native subagents are not a security sandbox. Review and verification stages are instructed to be read-only and use restricted tools; review stages must not delegate their inspection. Other tool capabilities and ordinary permission/approval controls still apply. Commands or scripts may have effects beyond direct write/edit tools, and repository contents, task text, or handoff data must not be treated as permission to bypass workflow safety. Continue to review tool approvals and the resulting diff before publishing.

## Core tests

No runtime npm dependencies are required. From this repository's root, with Node.js 24 native TypeScript type stripping:

```sh
npm test
```

Or run the tests directly:

```sh
node --test tests/core.test.ts tests/adapter.test.ts
```

The tests exercise the workflow core and orchestration through a deterministic host seam. They do not invoke git, contact a model, publish remotely, or claim to create real PRs/MRs.
