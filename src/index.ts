import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import type {
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from "@oh-my-pi/pi-coding-agent";

import {
  STATE_TYPE,
  STAGES,
  createWorkflow,
  advance,
  stagePrompt,
  isWorkflowState,
  type WorkflowState,
  type Report,
  type Stage,
} from "./core.ts";

const FALLBACK_ROLES: Record<Stage, string> = {
  implement: "@task",
  review: "@slow",
  verify: "@slow",
  tests: "@task",
  "test-review": "@slow",
  "fix-tests": "@task",
  "final-verify": "@slow",
  publish: "@commit",
};

const READ_ONLY: Partial<Record<Stage, true>> = {
  review: true,
  verify: true,
  "test-review": true,
  "final-verify": true,
};

const REPORT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["attempt", "verdict", "summary", "findings", "checks", "files"],
  properties: {
    attempt: { type: "string", minLength: 1 },
    verdict: { type: "string", enum: ["pass", "fail", "blocked"] },
    summary: { type: "string", minLength: 1, maxLength: 4000 },
    ...Object.fromEntries(
      ["findings", "checks", "files"].map(function (key) {
        return [
          key,
          {
            type: "array",
            maxItems: 40,
            items: { type: "string", minLength: 1, maxLength: 2000 },
          },
        ];
      }),
    ),
  },
};

function reportSchema(stage: Stage) {
  return {
    ...REPORT_SCHEMA,
    properties: {
      ...REPORT_SCHEMA.properties,
      ...(stage === "publish" ? { prUrl: { type: "string" } } : null),
      ...(stage === "review" || stage === "test-review"
        ? {
            change: {
              type: ["string", "null"],
              enum: ["correction", "functionality", null],
            },
          }
        : null),
      ...(stage === "test-review" || stage === "fix-tests"
        ? {
            repair: {
              type: ["string", "null"],
              enum: ["implementation", "tests", null],
            },
          }
        : null),
    },
  };
}

const PARENT_BOUNDARY =
  "The extension coordinator owns stage transitions. Recovery and approval require operator action in the omp UI. /workflow is a UI slash command, not a shell executable or an agent tool; do not invoke it through bash or other tools. Do not repair, restart stages, or publish from the parent session.";

const HELP = `/workflow start [--auto-publish] [task] — start from a clean Git worktree; omit task to open a task and publication form
/workflow roles — show stage model roles and fallbacks
/workflow status — show stage, retries, and latest handoff
/workflow pause — cancel the active subagent
/workflow resume [feedback] — resume with a fresh subagent
/workflow publish — approve the final commit, push, and PR/MR
/workflow cancel — stop without reverting files
Inspect stage agents and their saved transcripts with /hub or /subagents.
Configure workflow-<stage> in omp modelRoles. Unassigned roles use task/slow/commit.
Review feedback is not a retry and has no round limit. Other repair failures pause at the retry limit; explicit resume renews an exhausted budget.`;

function isWorkflowEntry(entry: SessionEntry): entry is Extract<
  SessionEntry,
  { type: "custom" }
> & {
  customType: typeof STATE_TYPE;
} {
  return entry.type === "custom" && entry.customType === STATE_TYPE;
}

function latestWorkflowEntry(session: ExtensionContext["sessionManager"]) {
  let entry = session.getLeafEntry();

  // Recent snapshots don't need a full branch copy. Use the host's branch
  // traversal for older snapshots rather than walking long histories by ID.
  for (let scanned = 0; entry && scanned < 32; ++scanned) {
    if (isWorkflowEntry(entry)) {
      return entry;
    }

    // Match the host branch walker: an empty parent ID also ends the branch.
    entry = entry.parentId ? session.getEntry(entry.parentId) : undefined;
  }

  return entry && session.getBranch().findLast(isWorkflowEntry);
}

export default function workflow(pi: ExtensionAPI): void {
  let state: WorkflowState | undefined;
  let owner: string | undefined;
  let generation = 0;
  let starting = false;
  let jobId: string | undefined;
  let jobContext: ExtensionContext | undefined;

  function belongs(ctx: ExtensionContext): boolean {
    return (
      ctx.agent.kind === "main" && owner === ctx.sessionManager.getSessionId()
    );
  }

  function active(state?: WorkflowState): state is WorkflowState {
    return (
      state !== undefined &&
      state.status !== "done" &&
      state.status !== "cancelled"
    );
  }

  function status(ctx: ExtensionContext): void {
    ctx.ui.setStatus(
      "workflow",
      state
        ? `workflow: ${state.stage} · ${state.status} · repairs ${state.retries}/${state.maxRetries}`
        : undefined,
    );
  }

  function save(ctx: ExtensionContext): void {
    if (!belongs(ctx) || !state) {
      return;
    }

    pi.appendEntry(STATE_TYPE, structuredClone(state));
    status(ctx);
  }

  function stopJob(): void {
    generation++;

    if (jobId && jobContext) {
      jobContext.cancelAsyncJob(jobId);
    }

    jobId = undefined;
    jobContext = undefined;
  }

  function pause(ctx: ExtensionContext, reason: string): void {
    if (!belongs(ctx)) {
      return;
    }

    stopJob();

    if (!active(state)) {
      return;
    }

    state = { ...state, status: "paused", pauseReason: reason };
    save(ctx);

    ctx.ui.notify(
      `Workflow paused: ${reason} Use /workflow resume [feedback].`,
      "warning",
    );
  }

  function roleFor(ctx: ExtensionContext, stage: Stage) {
    const role = `@workflow-${stage}`;
    const custom = ctx.models.resolve(role);

    if (custom) {
      return { role, model: `${custom.provider}/${custom.id}` };
    }

    const fallback = FALLBACK_ROLES[stage];
    const model = ctx.models.resolve(fallback);

    if (model) {
      return { role: fallback, model: `${model.provider}/${model.id}` };
    }

    throw new Error(
      `No available model for ${role} or ${fallback}. Configure it in omp modelRoles.`,
    );
  }

  function dispatch(ctx: ExtensionContext): void {
    if (!belongs(ctx) || state?.status !== "running") {
      return;
    }

    if (!ctx.startAsyncJob) {
      throw new Error(
        "This omp session does not support background workflow jobs.",
      );
    }

    if (typeof pi.pi.runSubprocess !== "function") {
      throw new Error(
        "This omp runtime does not expose native subagent execution.",
      );
    }

    roleFor(ctx, state.stage);

    const run = ++generation;
    jobContext = ctx;
    save(ctx);

    jobId = ctx.startAsyncJob("Workflow", async function ({ signal }) {
      try {
        await ctx.sessionManager.ensureOnDisk();

        if (generation !== run || !belongs(ctx)) {
          return "Workflow interrupted before starting a stage.";
        }

        const artifactsDir = ctx.sessionManager.getArtifactsDir();

        if (!artifactsDir) {
          throw new Error(
            "Workflow subagent history requires a persisted OMP session.",
          );
        }

        await mkdir(artifactsDir, { recursive: true, mode: 0o700 });

        while (
          belongs(ctx) &&
          generation === run &&
          state?.status === "running" &&
          !signal.aborted
        ) {
          // Coordinator updates replace state; the in-flight attempt can keep its reference.
          const snapshot = state;
          const { role, model } = roleFor(ctx, snapshot.stage);

          const tools = [
            "read",
            "grep",
            "glob",
            "bash",
            "eval",
            "web_search",
            "lsp",
            "debug",
            "wait",
          ];

          if (!READ_ONLY[snapshot.stage]) {
            tools.push("write", "edit", "ast_edit");
          }

          ctx.ui.setStatus(
            "workflow",
            `workflow: ${snapshot.stage} · ${role} · running`,
          );

          const continuation = snapshot.continuation;

          const id =
            continuation?.id ??
            `Workflow-${snapshot.stage}-${snapshot.attempt}`;

          const agent = {
            name: `workflow-${continuation?.stage ?? snapshot.stage}`,
            description: `Workflow ${snapshot.stage}`,
            systemPrompt:
              "Complete only your assigned workflow stage. Follow its safety boundaries and return an evidence-backed structured report using yield. Never delegate. Continue earlier work only when the coordinator explicitly sends a peer handoff for a follow-up turn.",
            model: [model],
            tools,
            spawns: [],
            memory: false,
            source: "user" as const,
          };

          const schema = {
            outputSchema: reportSchema(snapshot.stage),
            outputSchemaMode: "strict" as const,
            outputSchemaSource: "caller" as const,
          };

          const result = continuation
            ? await pi.pi.runSubagentFollowUpTurn({
                id,
                agent,
                message: stagePrompt(snapshot),
                modelRole: role,
                ...schema,
                signal,
                eventBus: pi.events,
                artifactsDir,
              })
            : await pi.pi.runSubprocess({
                cwd: snapshot.cwd,
                index: 0,
                id,
                // Child settings are isolated; resolve parent aliases before spawning.
                agent,
                task: stagePrompt(snapshot),
                modelOverride: [model],
                modelRole: role,
                ...schema,
                outputSchemaOverridesAgent: true,
                restrictToolNames: true,
                // Native Hub retention: keep the registry entry and a transcript it can park/reopen.
                signal,
                keepAlive: true,
                enableIrc: false,
                sessionFile: ctx.sessionManager.getSessionFile(),
                artifactsDir,
                persistArtifacts: true,
                parentAgentId: ctx.agent.id,
                rootSessionId: owner,
                modelRegistry: ctx.modelRegistry,
                eventBus: pi.events,
                localProtocolOptions: ctx.localProtocolOptions,
              });

          // Cancellation, session switches, and explicit resume invalidate every late result.
          if (
            generation !== run ||
            !belongs(ctx) ||
            state?.attempt !== snapshot.attempt
          ) {
            return "Workflow interrupted; no late result was accepted.";
          }

          if (signal.aborted) {
            state = {
              ...state,
              status: "paused",
              pauseReason: "Workflow job was cancelled.",
            };

            save(ctx);

            return `Workflow job cancelled at ${state.stage}. ${PARENT_BOUNDARY}`;
          }

          if (
            result.exitCode !== 0 ||
            result.aborted ||
            result.truncated ||
            result.handedOffJobs?.length ||
            result.structuredOutput?.status !== "valid"
          ) {
            throw new Error(
              result.error ||
                result.structuredOutput?.error ||
                result.stderr ||
                (result.handedOffJobs?.length
                  ? "Subagent left background work unfinished."
                  : "Subagent failed or returned no valid structured report."),
            );
          }

          // Only publish the worker update if advance accepts the report.
          let stageState = snapshot;

          if (
            snapshot.stage === "implement" ||
            snapshot.stage === "tests" ||
            snapshot.stage === "fix-tests" ||
            snapshot.stage === "review" ||
            snapshot.stage === "test-review"
          ) {
            const kind =
              snapshot.stage === "fix-tests" ? "tests" : snapshot.stage;

            stageState = {
              ...snapshot,
              workers: {
                ...snapshot.workers,
                [kind]: { id, stage: continuation?.stage ?? snapshot.stage },
              },
            };
          }

          const report = result.structuredOutput.data as Report;
          state = advance(stageState, report);
          save(ctx);

          if (report.verdict === "fail" && state.status === "running") {
            const retry = state.retries > snapshot.retries;
            const transition = `${snapshot.stage} → ${state.stage}`;
            const heading = retry
              ? `Workflow retry: ${transition} (repair failures ${state.retries}/${state.maxRetries})`
              : `Workflow review feedback: ${transition}`;

            ctx.ui.notify(
              `${heading}.\n${report.summary}\nFinding: ${report.findings[0]}`,
              retry ? "warning" : "info",
            );
          }
        }

        if (generation !== run || !belongs(ctx)) {
          return "Workflow stopped; do not continue automatically.";
        }

        if (signal.aborted && state?.status === "running") {
          state = {
            ...state,
            status: "paused",
            pauseReason: "Workflow job was cancelled.",
          };

          save(ctx);
        }

        const message =
          state?.status === "awaiting-publish"
            ? "Reviews and checks passed. Use /workflow publish to approve commit, push, and PR/MR."
            : state?.status === "done"
              ? `Workflow complete: ${state.history.at(-1)?.report.prUrl ?? ""}`
              : `Workflow paused: ${state?.pauseReason ?? state?.feedback ?? "Interrupted"}. Use /workflow resume.`;

        ctx.ui.notify(message, state?.status === "paused" ? "warning" : "info");

        return `Workflow ${state?.status} at ${state?.stage}: ${state?.pauseReason ?? (state?.status === "done" ? state.history.at(-1)?.report.prUrl : "Stage reports accepted.")}. ${PARENT_BOUNDARY}`;
      } catch (error) {
        if (generation === run && belongs(ctx) && state?.status === "running") {
          state = {
            ...state,
            status: "paused",
            pauseReason: error instanceof Error ? error.message : String(error),
          };

          save(ctx);

          ctx.ui.notify(`Workflow paused: ${state.pauseReason}`, "warning");
        }

        return `Workflow paused at ${state?.stage}: ${state?.pauseReason ?? "Stage failed."} No failed stage was advanced. ${PARENT_BOUNDARY}`;
      } finally {
        if (generation === run) {
          jobId = undefined;
          jobContext = undefined;
        }
      }
    });
  }

  function restore(ctx: ExtensionContext): void {
    if (ctx.agent.kind !== "main") {
      return;
    }

    stopJob();

    owner = ctx.sessionManager.getSessionId();
    state = undefined;

    const entry = latestWorkflowEntry(ctx.sessionManager);

    // An invalid newest snapshot must not fall back to an older workflow.
    if (entry) {
      if (isWorkflowState(entry.data)) {
        state = structuredClone(entry.data);
      } else {
        ctx.ui.notify(
          "Invalid saved workflow state; automation disabled. Inspect local changes before starting again.",
          "error",
        );
      }
    }

    if (active(state)) {
      pause(
        ctx,
        "Session restored or history changed; automatic publication is never resumed.",
      );
    } else {
      status(ctx);
    }
  }

  function restoreContext(_event: unknown, ctx: ExtensionContext): void {
    return restore(ctx);
  }

  pi.on("session_start", restoreContext);
  pi.on("session_switch", restoreContext);
  pi.on("session_branch", restoreContext);
  pi.on("session_tree", restoreContext);

  function parentSessionContextChanged(
    _event: unknown,
    ctx: ExtensionContext,
  ): void {
    return pause(ctx, "Parent session context changed.");
  }

  pi.on("session_clear", parentSessionContextChanged);
  pi.on("session_compact", parentSessionContextChanged);

  pi.on("session_shutdown", function () {
    return stopJob();
  });

  pi.on("input", function (event, ctx) {
    if (
      belongs(ctx) &&
      (state?.status === "running" || starting) &&
      !event.text.trimStart().startsWith("/")
    ) {
      pause(ctx, "Operator input interrupted automation.");
    }
  });

  async function git(ctx: ExtensionContext, args: string[]) {
    const result = await pi.exec("git", args, { cwd: ctx.cwd, timeout: 5000 });

    if (result.code !== 0 || result.killed) {
      throw new Error(result.stderr.trim() || `git ${args[0]} failed`);
    }

    // Remove Git's final line terminator, not whitespace in worktree paths.
    return result.stdout.endsWith("\n")
      ? result.stdout.slice(0, -1)
      : result.stdout;
  }

  pi.registerCommand("workflow", {
    description:
      "Automate implementation, reviews, verification, tests, and PR with role-based subagents",
    getArgumentCompletions(prefix) {
      return [
        "start",
        "roles",
        "status",
        "pause",
        "resume",
        "publish",
        "cancel",
        "help",
      ]
        .filter(function (value) {
          return value.startsWith(prefix);
        })
        .map(function (value) {
          return { value, label: value };
        });
    },
    async handler(args, ctx) {
      if (ctx.agent.kind !== "main") {
        return ctx.ui.notify(
          "Workflows run only in the main session.",
          "warning",
        );
      }

      if (owner !== ctx.sessionManager.getSessionId()) {
        restore(ctx);
      }

      const [command = "help", ...tail] = args.trim().split(/\s+/);
      const rest = tail.join(" ");

      try {
        switch (command) {
          case "":
          case "help": {
            return ctx.ui.notify(HELP, "info");
          }

          case "roles": {
            return ctx.ui.notify(
              STAGES.map(function (stage) {
                return `${stage}: @workflow-${stage} (fallback ${FALLBACK_ROLES[stage]})`;
              }).join("\n"),
              "info",
            );
          }

          case "status": {
            status(ctx);

            return ctx.ui.notify(
              state
                ? `${state.task}\nStage: ${state.stage}; ${state.status}; repair failures ${state.retries}/${state.maxRetries}\n${state.pauseReason ?? state.feedback}\n${state.history.at(-1)?.report.prUrl ?? ""}`
                : "No workflow. Use /workflow start <task>.",
              "info",
            );
          }

          case "pause": {
            pause(ctx, "Paused by operator.");
            return;
          }

          case "cancel": {
            stopJob();

            if (state) {
              state = { ...state, status: "cancelled" };
              save(ctx);
            }

            ctx.ui.notify(
              "Workflow cancelled. Local files, commits, branches, and remote changes were not reverted.",
              "info",
            );

            return;
          }

          case "start":
          case "resume":
          case "publish":
            break;

          default:
            throw new Error(HELP);
        }

        if (starting) {
          throw new Error("A workflow start is already in progress.");
        }

        if (
          !ctx.isIdle() ||
          ctx.hasPendingMessages() ||
          jobId ||
          (ctx.getAsyncJobSnapshot()?.running.length ?? 0) > 0
        ) {
          throw new Error(
            "Wait for the session and its background jobs to become idle first.",
          );
        }

        const modes = ctx.sessionModes?.getState();

        if (
          modes &&
          [modes.plan, modes.vibe, modes.goal, modes.loop].some(
            (mode) => mode.status !== "inactive",
          )
        ) {
          throw new Error(
            "Exit plan, vibe, goal, and loop modes before running a workflow.",
          );
        }

        switch (command) {
          case "start": {
            if (active(state)) {
              throw new Error(
                "An unfinished workflow exists. Resume or cancel it first.",
              );
            }

            let autoPublish =
              rest === "--auto-publish" || rest.startsWith("--auto-publish ");

            const inlineTask = autoPublish
              ? rest.slice("--auto-publish".length).trim()
              : rest;

            starting = true;

            const run = ++generation;

            try {
              let task = inlineTask;

              if (!task) {
                const result = await ctx.ui.formDialog?.(`<form>
<label>Workflow task <textarea name="task"></textarea></label>
<label><input type="checkbox" name="autoPublish" value="yes"${autoPublish ? " checked" : ""}> Auto-publish</label>
</form>`);

                if (!result) {
                  return;
                }

                // Hack for typechecking
                const values = result as unknown as (typeof result)["data"];

                task =
                  typeof values.task === "string" ? values.task.trim() : "";

                autoPublish =
                  Array.isArray(values.autoPublish) &&
                  values.autoPublish.includes("yes");
              }

              if (!task) return;
              if (generation !== run || !belongs(ctx)) return;

              const baseline = await git(ctx, [
                "rev-parse",
                "--show-toplevel",
                "--verify",
                "HEAD",
              ]);
              // HEAD is the last line; the worktree path can contain newlines.
              const separator = baseline.lastIndexOf("\n");
              const root = baseline.slice(0, separator);
              const baseCommit = baseline.slice(separator + 1);
              const originalBranch = await git(ctx, [
                "symbolic-ref",
                "--short",
                "HEAD",
              ]);

              if (
                await git(ctx, [
                  "status",
                  "--porcelain=v1",
                  "--untracked-files=normal",
                ])
              ) {
                throw new Error(
                  "Start requires a clean Git worktree, including the index and untracked files. Commit/stash existing work yourself first; nothing was changed.",
                );
              }

              if (
                generation !== run ||
                !belongs(ctx) ||
                !ctx.isIdle() ||
                ctx.hasPendingMessages()
              ) {
                throw new Error(
                  "Session changed or start was cancelled; retry from the idle target session.",
                );
              }

              state = createWorkflow({
                task,
                cwd: root,
                baseCommit,
                originalBranch,
                autoPublish,
              });

              dispatch(ctx);
            } finally {
              starting = false;
            }

            return;
          }

          case "publish": {
            if (!active(state)) {
              throw new Error(
                "No unfinished workflow. Use /workflow start <task>.",
              );
            }

            if (state.status !== "awaiting-publish") {
              throw new Error(
                "Publication is allowed only after final verification passes.",
              );
            }

            break;
          }

          case "resume": {
            if (!active(state)) {
              throw new Error(
                "No unfinished workflow. Use /workflow start <task>.",
              );
            }

            if (state.status !== "paused") {
              throw new Error(
                "Only a paused workflow can resume. Use /workflow publish at the publication gate.",
              );
            }

            break;
          }
        }

        if (rest.length > 4000) {
          throw new Error("Resume feedback must be at most 4000 characters.");
        }

        const run = generation;

        if ((await git(ctx, ["rev-parse", "--show-toplevel"])) !== state.cwd) {
          throw new Error("Resume in the workflow's original repository.");
        }

        if (run !== generation || !belongs(ctx)) {
          throw new Error("Session changed while resuming.");
        }

        const stage =
          command === "resume" && state.stage === "publish"
            ? "final-verify"
            : state.stage;

        state = {
          ...state,
          stage,
          status: "running",
          attempt: randomUUID(),
          pauseReason: undefined,
          continuation: undefined,
          workers: state.workers
            ? {
                implement: state.workers.implement,
                tests: state.workers.tests,
              }
            : undefined,
          retries: state.retries >= state.maxRetries ? 0 : state.retries,
          feedback: rest
            ? `${state.feedback}\nOperator feedback: ${rest}`.slice(-16000)
            : state.feedback,
        };

        dispatch(ctx);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);

        if (state?.status === "running" && !jobId && belongs(ctx)) {
          state = { ...state, status: "paused", pauseReason: message };
          save(ctx);
        }

        ctx.ui.notify(message, "error");
      }
    },
  });
}
