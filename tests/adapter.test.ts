/* eslint-disable @typescript-eslint/no-non-null-assertion */
/* eslint-disable @typescript-eslint/no-invalid-void-type */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import workflow from "../src/index.ts";
import { STATE_TYPE, type WorkflowState } from "../src/core.ts";

import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

type TaskData = Pick<
  WorkflowState,
  "attempt" | "stage" | "task" | "baseCommit" | "feedback"
> & { root: string };

interface TestReport {
  attempt: string;
  verdict: string;
  summary: string;
  findings: string[];
  checks: string[];
  files: string[];
  prUrl?: string;
  repair?: string | null;
  change?: string;
}

interface RunOptions {
  id: string;
  task: string;
  agent: { name: string; model: string | string[] };
  modelOverride?: string | string[];
  modelRole: string;
  keepAlive: boolean;
  artifactsDir: string;
  sessionFile: string;
  followUp?: boolean;
  outputSchema: {
    properties: Record<
      string,
      { type: string | string[]; enum: (string | null)[] }
    >;
  };
}

interface TestResult {
  exitCode: number;
  aborted: boolean;
  truncated: boolean;
  output: string;
  stderr: string;
  structuredOutput?: { status: string; data: unknown };
}

interface ResultContext {
  data: TaskData;
  report: TestReport;
  result: TestResult & {
    structuredOutput: { status: string; data: TestReport };
  };
  runOptions: RunOptions;
  index: number;
}

interface BranchEntry {
  type: string;
  customType: string;
  data: WorkflowState;
}

interface HostOptions {
  branch?: BranchEntry[];
  emptyIdEntry?: BranchEntry;
  beforeGit?: () => void | Promise<void>;
  root?: string;
  noHead?: boolean;
  dirty?: boolean;
  noArtifacts?: boolean;
  missingAll?: boolean;
  missingCustom?: boolean;
  activeMode?: boolean;
  form?: (html: string) => unknown | Promise<unknown>;
  result?: (context: ResultContext) => TestResult | Promise<TestResult>;
}

interface BusyHost {
  setJobs: (jobs: object[]) => void;
  setIdle: (idle: boolean) => void;
  setPending: (pending: boolean) => void;
}

interface Job {
  id: string;
  callback: (context: { signal: AbortSignal }) => Promise<string>;
  controller: AbortController;
  done: boolean;
}

const STAGES = [
  "implement",
  "review",
  "verify",
  "tests",
  "test-review",
  "final-verify",
];

const ALL_STAGES = [
  ...STAGES.slice(0, 5),
  "fix-tests",
  "final-verify",
  "publish",
];

const PR_URL = "https://github.com/acme/repo/pull/42";
const SESSION_DIR = mkdtempSync(join(tmpdir(), "omp-workflow-tests-"));

after(() => rmSync(SESSION_DIR, { recursive: true, force: true }));

function taskData(task: string) {
  const match = task.match(
    /<workflow-data[^>]*>\s*([\s\S]*?)\s*<\/workflow-data>/,
  );
  assert.ok(
    match,
    "each native child receives the structured task and handoff",
  );
  return JSON.parse(match[1]) as TaskData;
}

// No model, Git remote, real background scheduler, or publication service is contacted.
function host(options: HostOptions = {}) {
  const handlers = new Map<
    string,
    ((event: object, context: typeof ctx) => unknown)[]
  >();
  const branch = structuredClone(options.branch ?? []);
  const notifications: string[] = [];
  const calls: RunOptions[] = [];
  const jobs: Job[] = [];
  const cancellations: string[] = [];
  const selectors: string[] = [];
  const messages: unknown[] = [];
  const tools: unknown[] = [];
  let command: {
    handler: (args: string, context: typeof ctx) => Promise<void>;
  };
  let sessionId = "one";
  let idle = true;
  let pendingMessages = false;
  let externalJobs: object[] = [];
  const pi = {
    on(name: string, handler: (event: object, context: typeof ctx) => unknown) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerCommand(_name: string, value: typeof command) {
      command = value;
    },
    registerTool(value: unknown) {
      tools.push(value);
    },
    appendEntry(customType: string, data: WorkflowState) {
      branch.push({ type: "custom", customType, data: structuredClone(data) });
    },
    sendMessage(payload: unknown) {
      messages.push(payload);
    },
    async exec(_command: string, args: string[]) {
      await options.beforeGit?.();
      if (options.noHead && args.includes("HEAD"))
        return { stdout: "", stderr: "No HEAD", code: 128, killed: false };
      const root = options.root ?? "/repo";
      const stdout =
        args[0] === "symbolic-ref"
          ? "main\n"
          : args[0] === "status"
            ? options.dirty
              ? " M tracked.ts\n?? new.ts\n"
              : ""
            : args.includes("HEAD")
              ? `${root}\nabc123\n`
              : `${root}\n`;
      return { stdout, stderr: "", code: 0, killed: false };
    },
    pi: {
      async runSubagentFollowUpTurn(
        options: Omit<RunOptions, "task"> & { message: string },
      ) {
        assert.ok(
          calls.some(function (call) {
            return call.id === options.id;
          }),
          "follow-up targets an existing worker",
        );
        return this.runSubprocess({
          ...options,
          task: options.message,
          followUp: true,
        });
      },
      async runSubprocess(...args: unknown[]): Promise<TestResult> {
        const runOptions = args.find(function (value): value is RunOptions {
          return (
            value !== null &&
            typeof value === "object" &&
            "task" in value &&
            typeof value.task === "string"
          );
        });
        assert.ok(runOptions, "native subprocess receives run options");
        assert.match(
          selectedModel(runOptions),
          /^fake\//,
          "isolated child settings cannot resolve the parent's model-role aliases",
        );
        if (!runOptions.followUp)
          assert.deepEqual(runOptions.agent.model, runOptions.modelOverride);
        calls.push(runOptions);
        const data = taskData(runOptions.task);
        const report: TestReport = {
          attempt: data.attempt,
          verdict: "pass",
          summary: "Inspected the diff and ran relevant checks.",
          findings: [],
          checks: ["node --test affected.test.ts: passed"],
          files: ["src/feature.ts"],
          ...(data.stage === "publish" ? { prUrl: PR_URL } : {}),
        };
        // Strict providers may materialize optional properties. A routing enum
        // without a null choice would force a repair target even on pass.
        const repair = runOptions.outputSchema.properties.repair;
        if (repair)
          report.repair = repair.enum.includes(null) ? null : repair.enum[0];
        const result = {
          exitCode: 0,
          aborted: false,
          truncated: false,
          output: JSON.stringify(report),
          stderr: "",
          structuredOutput: { status: "valid", data: report },
        };
        return options.result
          ? await options.result({
              data,
              report,
              result,
              runOptions,
              index: calls.length - 1,
            })
          : result;
      },
    },
  };
  const ctx = {
    agent: { kind: "main" },
    cwd: "/repo",
    sessionManager: {
      getSessionId: function () {
        return sessionId;
      },
      getBranch: function () {
        return branch;
      },
      getLeafEntry() {
        return this.getEntry(String(branch.length - 1));
      },
      getEntry(id: string) {
        if (id === "") {
          const entry = options.emptyIdEntry;
          return entry && { ...entry, parentId: null };
        }
        const index = Number(id);
        const entry = branch[index];
        const parentId = index
          ? String(index - 1)
          : options.emptyIdEntry
            ? ""
            : null;
        return entry && { ...entry, parentId };
      },
      ensureOnDisk: async function () {},
      getArtifactsDir: function () {
        return options.noArtifacts ? null : join(SESSION_DIR, sessionId);
      },
      getSessionFile: function () {
        return join(SESSION_DIR, `${sessionId}.jsonl`);
      },
    },
    ui: {
      notify: function (message: string) {
        return notifications.push(message);
      },
      setStatus() {},
      async formDialog(html: string) {
        return await options.form?.(html);
      },
    },
    isIdle: function () {
      return idle;
    },
    hasPendingMessages: function () {
      return pendingMessages;
    },
    getAsyncJobSnapshot: function () {
      return {
        running: [
          ...externalJobs,
          ...jobs.filter(function (job) {
            return !job.done && !job.controller.signal.aborted;
          }),
        ],
      };
    },
    startAsyncJob(...args: unknown[]) {
      const callback = args.find(function (value): value is Job["callback"] {
        return typeof value === "function";
      });
      assert.ok(
        callback,
        "background work is supplied as a callback, not executed by the parent model",
      );
      const job = {
        id: `job-${jobs.length + 1}`,
        callback,
        controller: new AbortController(),
        done: false,
      };
      jobs.push(job);
      return job.id;
    },
    cancelAsyncJob(id: string) {
      cancellations.push(id);
      const job = jobs.find(function (job) {
        return job.id === id;
      });
      job?.controller.abort();
      return Boolean(job);
    },
    models: {
      resolve(selector: string) {
        selectors.push(selector);
        if (
          options.missingAll ||
          (options.missingCustom && selector.startsWith("@workflow-"))
        )
          return undefined;
        return {
          provider: "fake",
          id: selector.replace(/^@/, ""),
          name: selector,
        };
      },
    },
    sessionModes: {
      getState: function () {
        return {
          plan: { status: options.activeMode ? "active" : "inactive" },
          vibe: { status: "inactive" },
          goal: { status: "inactive" },
          loop: { status: "inactive" },
        };
      },
    },
  };
  workflow(pi as unknown as ExtensionAPI);
  function latest() {
    return branch.findLast(function (entry) {
      return entry.type === "custom" && entry.customType === STATE_TYPE;
    })?.data;
  }
  async function emit(name: string, event = {}, context = ctx) {
    let result;
    for (const handler of handlers.get(name) ?? [])
      result = await handler(event, context);
    return result;
  }
  return {
    branch,
    notifications,
    calls,
    jobs,
    cancellations,
    selectors,
    messages,
    tools,
    ctx,
    latest,
    emit,
    command: function (args: string) {
      return command.handler(args, ctx);
    },
    async drive(job = jobs.at(-1)) {
      assert.ok(job, "a workflow background job was scheduled");
      try {
        return await job.callback({ signal: job.controller.signal });
      } finally {
        job.done = true;
      }
    },
    setSession: function (value: string) {
      sessionId = value;
    },
    setIdle: function (value: boolean) {
      idle = value;
    },
    setPending: function (value: boolean) {
      pendingMessages = value;
    },
    setJobs: function (value: object[]) {
      externalJobs = value;
    },
  };
}

async function start(
  options: HostOptions = {},
  args = "start Implement the requested feature",
) {
  const h = host(options);
  await h.emit("session_start");
  await h.command(args);
  return h;
}

function selectedModel(
  options: Pick<RunOptions, "modelOverride"> & { agent?: RunOptions["agent"] },
): string {
  const value = options.modelOverride ?? options.agent?.model;
  assert.ok(value);
  return Array.isArray(value) ? value[0] : value;
}

test("native stages run independently in one background job and await explicit publication", async function () {
  const h = await start();
  assert.equal(
    h.calls.length,
    0,
    "scheduling does not execute a parent-model stage",
  );
  await h.drive();
  assert.deepEqual(
    h.calls.map(function (call) {
      return taskData(call.task).stage;
    }),
    STAGES,
  );
  assert.equal(h.latest()?.status, "awaiting-publish");
  assert.equal(h.jobs.length, 1);
  for (const call of h.calls) {
    const data = taskData(call.task);
    assert.equal(call.agent.name, `workflow-${data.stage}`);
    assert.equal(selectedModel(call), `fake/workflow-${data.stage}`);
    assert.equal(call.modelRole, `@workflow-${data.stage}`);
    assert.equal(
      call.keepAlive,
      true,
      "finished and failed children stay in the native agent registry",
    );
    assert.equal(
      call.artifactsDir,
      h.ctx.sessionManager.getArtifactsDir(),
      "Hub discovers history in the parent session tree",
    );
    assert.equal(call.sessionFile, h.ctx.sessionManager.getSessionFile());
    assert.equal(data.task, "Implement the requested feature");
    assert.equal(data.root, "/repo");
    assert.equal(data.baseCommit, "abc123");
    assert.doesNotMatch(call.task, /workflow_report/);
  }
  assert.equal(
    new Set(
      h.calls.map(function (call) {
        return taskData(call.task).attempt;
      }),
    ).size,
    STAGES.length,
  );
  assert.equal(
    h.messages.length,
    0,
    "native children do not trigger main-session model turns",
  );
  assert.equal(h.tools.length, 0, "there is no parent-session report tool");
  assert.ok(
    h.branch.every(function (entry) {
      return entry.type === "custom" && entry.customType === STATE_TYPE;
    }),
  );
  const oldContext = [
    { role: "user", content: "Old implementation conversation" },
  ];
  assert.equal(
    await h.emit("context", { messages: oldContext }),
    undefined,
    "main context is not rewritten",
  );
  await h.command("publish");
  assert.equal(h.jobs.length, 2);
  await h.drive();
  assert.equal(h.latest()?.status, "done");
  assert.equal(h.calls.at(-1)?.agent.name, "workflow-publish");
  assert.equal(h.latest()?.history.at(-1)?.report.prUrl, PR_URL);
  assert.ok(
    h.notifications.some(function (text) {
      return text.includes(PR_URL);
    }),
  );
});

test("auto-publication runs every stage and publishes in the same job", async function () {
  const h = await start({}, "start --auto-publish Implement feature");
  await h.drive();
  assert.deepEqual(
    h.calls.map(function (call) {
      return taskData(call.task).stage;
    }),
    [...STAGES, "publish"],
  );
  assert.equal(h.latest()?.status, "done");
  assert.equal(h.jobs.length, 1);
});

test("test-review and fix-tests failures automatically route both repair kinds", async function () {
  for (const failingStage of ["test-review", "fix-tests"]) {
    for (const repair of ["implementation", "tests"]) {
      let failed = false;
      const h = await start({
        result: function ({ data, report, result }) {
          if (
            data.stage === "test-review" &&
            failingStage === "fix-tests" &&
            !failed
          ) {
            report.verdict = "fail";
            report.findings = ["Missing edge-case coverage"];
            report.repair = "tests";
          }
          if (data.stage === failingStage && !failed) {
            failed = true;
            report.verdict = "fail";
            report.summary = "The empty-input case still fails.";
            report.findings = ["A reproducible defect remains"];
            report.repair = repair;
          }
          return result;
        },
      });
      await h.drive();
      const stages = h.calls.map(function (call) {
        return taskData(call.task).stage;
      });
      const failureIndex = stages.findIndex((stage) => stage === failingStage);
      const target = repair === "implementation" ? "implement" : "fix-tests";
      assert.equal(stages[failureIndex + 1], target);
      const heading =
        failingStage === "test-review"
          ? `Workflow review feedback: test-review → ${target}`
          : `Workflow retry: fix-tests → ${target} (repair failures 1/3)`;
      assert.ok(
        h.notifications.includes(
          `${heading}.\nThe empty-input case still fails.\nFinding: A reproducible defect remains`,
        ),
      );
      assert.equal(h.latest()?.status, "awaiting-publish");
      assert.equal(
        h.jobs.length,
        1,
        "repairs and later gates do not need a parent-model turn",
      );
    }
  }
});

test("review exchanges retain both peers for corrections and functionality", async function () {
  for (const review of ["review", "test-review"]) {
    for (const change of ["correction", "functionality"]) {
      for (const repair of review === "review"
        ? [undefined]
        : ["tests", "implementation"]) {
        let failures = 0;
        const h = await start({
          result: function ({ data, report, result }) {
            if (
              review === "test-review" &&
              repair === "implementation" &&
              failures > 0
            ) {
              const reply = `Ready for review: counterargument ${failures}; caller validation excludes invalid input`;
              if (data.stage === "implement") {
                report.summary = reply;
              } else if (data.stage === "test-review") {
                assert.ok(
                  data.feedback.includes(reply),
                  "the test reviewer receives the implementer's response through the intervening gates",
                );
              }
            }
            if (data.stage === review && failures < 2) {
              failures++;
              report.verdict = "fail";
              report.findings = [`Actionable finding ${failures}`];
              report.change = change;
              if (repair) report.repair = repair;
            }
            return result;
          },
        });
        await h.drive();
        assert.equal(h.latest()?.status, "awaiting-publish");
        const target =
          review === "review" || repair === "implementation"
            ? "implement"
            : "fix-tests";
        const reviews = h.calls.filter(function (call) {
          return taskData(call.task).stage === review;
        });
        assert.equal(
          new Set(
            reviews.map(function (call) {
              return call.id;
            }),
          ).size,
          1,
          "follow-up reviews retain the independent reviewer's conversation",
        );
        for (const [index, call] of h.calls.entries()) {
          const data = taskData(call.task);
          if (
            data.stage !== target ||
            !data.feedback.includes("Actionable finding")
          )
            continue;
          const previous = h.calls.slice(0, index).findLast(function (entry) {
            const stage = taskData(entry.task).stage;
            return target === "implement"
              ? stage === "implement"
              : stage === "tests" || stage === "fix-tests";
          });
          assert.ok(previous);
          assert.equal(call.followUp, true);
          assert.equal(call.id, previous.id);
          assert.notEqual(
            data.attempt,
            taskData(previous.task).attempt,
            "each correction still has a fresh report attempt",
          );
          assert.ok(data.feedback.includes("Actionable finding"));
        }
      }
    }
  }
});

test("reviewers receive ready replies and counterarguments through unlimited follow-up turns", async function () {
  for (const stage of ["review", "test-review"]) {
    let objections = 0;
    let responses = 0;
    const h = await start({
      result: function ({ data, report, result, runOptions }) {
        if (data.stage === stage) {
          if (objections > 0) {
            assert.equal(runOptions.followUp, true);
            assert.ok(
              data.feedback.includes(
                `Ready for review: ${responses % 2 ? "fixed" : "counterargument"} ${responses}`,
              ),
              "the retained reviewer receives the worker's latest response",
            );
          }
          if (objections < 8) {
            report.verdict = "fail";
            report.findings = [`Objection ${++objections}`];
          }
        } else if (
          data.stage === (stage === "review" ? "implement" : "fix-tests") &&
          data.feedback.includes("Objection")
        ) {
          assert.equal(runOptions.followUp, true);
          assert.ok(data.feedback.includes(`Objection ${objections}`));
          responses++;
          report.summary = `Ready for review: ${responses % 2 ? "fixed" : "counterargument"} ${responses}`;
        }
        return result;
      },
    });
    await h.drive();
    assert.equal(objections, 8);
    assert.equal(responses, 8);
    assert.equal(h.latest()?.status, "awaiting-publish");
    assert.equal(h.latest()?.retries, 0);
    assert.equal(
      h.notifications.filter((text) =>
        text.startsWith(`Workflow review feedback: ${stage} →`),
      ).length,
      8,
    );
    assert.ok(
      !h.notifications.some((text) => text.startsWith("Workflow retry:")),
    );
    const reviews = h.calls.filter(
      (call) => taskData(call.task).stage === stage,
    );
    assert.equal(reviews.length, 9);
    assert.equal(new Set(reviews.map((call) => call.id)).size, 1);
    assert.equal(reviews[0].followUp, undefined);
    assert.equal(
      new Set(reviews.map((call) => taskData(call.task).attempt)).size,
      9,
    );
    assert.equal(h.jobs.length, 1);
  }
});

test("the reviewer is not instantiated until the implementer finishes", async function () {
  const entered = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const h = await start({
    result: async function ({ data, result }) {
      if (data.stage === "implement") {
        entered.resolve();
        await ready.promise;
      }
      return result;
    },
  });
  const running = h.drive();
  await entered.promise;
  assert.deepEqual(
    h.calls.map((call) => taskData(call.task).stage),
    ["implement"],
  );
  ready.resolve();
  await running;
  assert.equal(taskData(h.calls[1].task).stage, "review");
  assert.equal(h.latest()?.status, "awaiting-publish");
});

test("a failed reviewer continuation pauses without substituting a fresh reviewer", async function () {
  for (const failure of ["exception", "stale", "invalid"]) {
    let reviews = 0;
    const h = await start({
      result: function ({ data, report, result }) {
        if (data.stage === "review") {
          if (reviews++ === 0) {
            report.verdict = "fail";
            report.findings = ["Repair this defect"];
          } else if (failure === "exception") {
            throw new Error("Cannot reopen reviewer");
          } else if (failure === "stale") {
            report.attempt = "old-attempt";
          } else {
            return { ...result, structuredOutput: undefined };
          }
        }
        return result;
      },
    });
    await h.drive();
    assert.equal(h.latest()?.status, "paused");
    assert.equal(h.latest()?.stage, "review");
    assert.equal(h.latest()?.history.length, 3);
    const calls = h.calls.filter(
      (call) => taskData(call.task).stage === "review",
    );
    assert.equal(calls.length, 2);
    assert.equal(calls[1].followUp, true);
    assert.equal(calls[0].id, calls[1].id);
  }
});

test("explicit resume starts fresh after a paused review exchange", async function () {
  let reviews = 0;
  let blocked = false;
  const h = await start({
    result: function ({ data, report, result }) {
      if (data.stage === "review" && reviews++ === 0) {
        report.verdict = "fail";
        report.findings = ["Correction still needed"];
      } else if (
        data.stage === "implement" &&
        data.feedback.includes("Correction") &&
        !blocked
      ) {
        blocked = true;
        report.verdict = "blocked";
        report.summary = "Required local tool unavailable";
      }
      return result;
    },
  });
  await h.drive();
  assert.equal(h.latest()?.status, "paused");
  const restored = structuredClone(h.latest());
  assert.ok(restored?.workers?.review);
  assert.ok(restored.workers.implement);
  await h.emit("session_start");
  assert.deepEqual(
    h.latest()?.workers,
    restored.workers,
    "peer references survive restoration",
  );
  await h.command("resume");
  const offset = h.calls.length;
  await h.drive();
  assert.equal(h.calls[offset].followUp, undefined);
  assert.notEqual(h.calls[offset].id, restored.workers.implement.id);
  const review = h.calls
    .slice(offset)
    .find((call) => taskData(call.task).stage === "review");
  assert.ok(review);
  assert.equal(review.followUp, undefined);
  assert.notEqual(review.id, restored.workers.review.id);
  assert.equal(h.latest()?.status, "awaiting-publish");
});

test("stage schemas exclude inapplicable report fields and permit no repair target", async function () {
  const h = await start({}, "start --auto-publish Implement feature");
  await h.drive();
  for (const call of h.calls) {
    const stage = taskData(call.task).stage;
    const properties = call.outputSchema.properties;
    assert.equal("prUrl" in properties, stage === "publish");
    assert.equal("repair" in properties, stage === "test-review");
    assert.equal(
      "change" in properties,
      stage === "review" || stage === "test-review",
    );
    if (properties.repair) {
      assert.ok(properties.repair.type.includes("null"));
      assert.ok(properties.repair.enum.includes(null));
    }
  }
  assert.equal(h.latest()?.status, "done");
});

test("paused job results tell the parent that recovery belongs to the operator UI", async function () {
  const h = await start({
    result: function () {
      throw new Error("Provider unavailable");
    },
  });
  const output = await h.drive();
  assert.match(output, /Provider unavailable/);
  assert.match(output, /operator action in the omp UI/);
  assert.match(output, /not a shell executable or an agent tool/);
  assert.doesNotMatch(
    output,
    /Inspect \/workflow status|Use \/workflow resume/,
  );
  assert.equal(h.latest()?.stage, "implement");
  assert.equal(h.latest()?.status, "paused");
});

test("the workflow pauses on the third repair failure by default", async function () {
  const h = await start({
    result: function ({ report, result }) {
      report.verdict = "fail";
      report.summary = "Focused verification failed.";
      report.findings = ["The empty-input regression persists."];
      return result;
    },
  });
  await h.drive();

  assert.equal(h.calls.length, 3);
  assert.deepEqual(
    h.notifications
      .filter((text) => text.startsWith("Workflow retry:"))
      .map((text) => text.match(/repair failures \d\/3/)?.[0]),
    ["repair failures 1/3", "repair failures 2/3"],
  );
  assert.match(
    h.notifications.at(-1)!,
    /Repair retry budget exhausted \(3\/3\): Focused verification failed/,
  );
});

test("missing custom model roles use stage-specific built-in defaults", async function () {
  const h = await start(
    { missingCustom: true },
    "start --auto-publish Implement feature",
  );
  await h.drive();
  assert.equal(h.latest()?.status, "done");
  assert.deepEqual(h.calls.map(selectedModel), [
    "fake/task",
    "fake/slow",
    "fake/slow",
    "fake/task",
    "fake/slow",
    "fake/slow",
    "fake/commit",
  ]);
  assert.deepEqual(
    h.calls.map(function (call) {
      return call.modelRole;
    }),
    ["@task", "@slow", "@slow", "@task", "@slow", "@slow", "@commit"],
  );
  assert.ok(h.selectors.includes("@workflow-implement"));
  assert.ok(h.selectors.includes("@task"));
});

test("roles lists every custom alias and its built-in fallback without starting work", async function () {
  const h = host({ missingCustom: true });
  await h.command("roles");
  const output = h.notifications.join("\n");
  for (const stage of ALL_STAGES)
    assert.match(output, new RegExp(`@workflow-${stage}\\b`));
  for (const fallback of ["task", "slow", "commit"])
    assert.match(output, new RegExp(`@${fallback}\\b`));
  assert.equal(h.jobs.length, 0);
  assert.equal(h.latest(), undefined);
});

test("unavailable custom and default models pause without starting a child", async function () {
  const h = await start({ missingAll: true });
  if (h.jobs.length) await h.drive();
  assert.equal(h.latest()?.status, "paused");
  assert.equal(h.latest()?.stage, "implement");
  assert.equal(h.calls.length, 0);
  assert.match(
    `${h.latest()?.pauseReason}\n${h.notifications.join("\n")}`,
    /model|role/i,
  );
});

test("dirty worktrees, absent HEAD, active modes, and busy sessions refuse start", async function () {
  for (const options of [
    { dirty: true },
    { noHead: true },
    { activeMode: true },
  ]) {
    const h = await start(options);
    assert.equal(h.latest(), undefined);
    assert.equal(h.jobs.length, 0);
    assert.ok(h.notifications.length > 0);
  }
  for (const busy of [
    function (h: BusyHost) {
      return h.setJobs([{}]);
    },
    function (h: BusyHost) {
      return h.setIdle(false);
    },
    function (h: BusyHost) {
      return h.setPending(true);
    },
  ]) {
    const h = host();
    await h.emit("session_start");
    busy(h);
    await h.command("start task");
    assert.equal(h.latest(), undefined);
    assert.equal(h.jobs.length, 0);
    assert.match(h.notifications.join("\n"), /idle|background|busy/i);
  }
});

test("start and resume preserve whitespace in Git worktree paths", async function () {
  const root = "/repo with\nnewline ";
  const h = await start({ root });
  assert.equal(h.latest()?.cwd, root);
  assert.equal(h.latest()?.baseCommit, "abc123");
  assert.equal(h.latest()?.originalBranch, "main");

  await h.command("pause");
  await h.command("resume");
  assert.equal(h.latest()?.status, "running");
  assert.equal(h.latest()?.cwd, root);
});

test("omitted tasks use a form with editable auto-publication", async function () {
  for (const initial of [false, true]) {
    for (const autoPublish of [false, true]) {
      const h = await start(
        {
          form: function (html) {
            assert.match(
              html,
              /<label>Workflow task <textarea name="task"><\/textarea><\/label>/,
            );
            assert.match(html, /type="checkbox" name="autoPublish"/);
            assert.match(html, /> Auto-publish<\/label>/);
            assert.equal(html.includes(" checked"), initial);
            return {
              task: "  Implement feature\n\nKeep keyboard navigation.  ",
              autoPublish: autoPublish ? ["yes"] : [],
            };
          },
        },
        initial ? "start --auto-publish" : "start",
      );
      assert.equal(
        h.latest()?.task,
        "Implement feature\n\nKeep keyboard navigation.",
      );
      assert.equal(h.latest()?.autoPublish, autoPublish);
      await h.drive();
      assert.equal(
        taskData(h.calls[0].task).task,
        "Implement feature\n\nKeep keyboard navigation.",
      );
      assert.equal(
        h.latest()?.status,
        autoPublish ? "done" : "awaiting-publish",
      );
    }
  }
});

test("cancelled or blank task input leaves start available for another attempt", async function () {
  for (const input of [undefined, "", " \n\t "]) {
    const h = await start(
      {
        form: function () {
          return input === undefined ? undefined : { task: input };
        },
      },
      "start",
    );
    assert.equal(h.latest(), undefined);
    assert.equal(h.jobs.length, 0);
    assert.deepEqual(h.notifications, []);
    await h.command("start Inline task");
    assert.equal(h.latest()?.task, "Inline task");
  }
});

test("inline tasks do not open the form", async function () {
  for (const autoPublish of [false, true]) {
    const h = await start(
      {
        form: function () {
          assert.fail("inline tasks must not prompt");
        },
      },
      `start ${autoPublish ? "--auto-publish " : ""}Implement the requested feature`,
    );
    assert.equal(h.latest()?.task, "Implement the requested feature");
    assert.equal(h.latest()?.autoPublish, autoPublish);
  }
});

test("cancellation during task input prevents a late submission from starting work", async function () {
  const gate = Promise.withResolvers<{ task: string; autoPublish: string[] }>();
  const entered = Promise.withResolvers<void>();
  const h = host({
    form: async function () {
      entered.resolve();
      return await gate.promise;
    },
  });
  await h.emit("session_start");
  const pending = h.command("start");
  await entered.promise;
  await h.command("cancel");
  gate.resolve({ task: "Late task", autoPublish: ["yes"] });
  await pending;
  assert.equal(h.latest(), undefined);
  assert.equal(h.jobs.length, 0);
  await h.command("start New task");
  assert.equal(h.latest()?.task, "New task");
});

test("operator cancellation invalidates an in-flight workflow start", async function () {
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let first = true;
  const h = host({
    beforeGit: async function () {
      if (!first) return;
      first = false;
      entered.resolve();
      await gate.promise;
    },
  });
  await h.emit("session_start");
  const pendingStart = h.command("start Implement feature");
  await entered.promise;
  await h.command("cancel");
  gate.resolve();
  await pendingStart;
  assert.equal(h.latest(), undefined);
  assert.equal(h.jobs.length, 0);
});

test("subprocess failure or invalid native structured output never advances", async function () {
  const failures: NonNullable<HostOptions["result"]>[] = [
    function () {
      throw new Error("Provider unavailable");
    },
    function ({ result }) {
      return { ...result, exitCode: 1 };
    },
    function ({ result }) {
      return { ...result, aborted: true };
    },
    function ({ result }) {
      return { ...result, truncated: true };
    },
    function ({ result }) {
      return { ...result, structuredOutput: undefined };
    },
    function ({ result }) {
      return {
        ...result,
        structuredOutput: {
          status: "invalid",
          data: result.structuredOutput.data,
        },
      };
    },
    function ({ result }) {
      return {
        ...result,
        structuredOutput: { status: "valid", data: { verdict: "pass" } },
      };
    },
    function ({ result, report }) {
      return {
        ...result,
        structuredOutput: {
          status: "valid",
          data: { ...report, attempt: "stale-attempt" },
        },
      };
    },
  ];
  for (const result of failures) {
    const h = await start({ result });
    await h.drive();
    assert.equal(h.latest()?.status, "paused");
    assert.equal(h.latest()?.stage, "implement");
    assert.equal(h.latest()?.history.length, 0);
    assert.equal(h.latest()?.workers?.implement, undefined);
    assert.equal(h.calls.length, 1);
  }
});

test("pause and cancel abort initial work or reviewer follow-ups and discard late results", async function () {
  for (const command of ["pause", "cancel"]) {
    for (const followUp of [false, true]) {
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let reviews = 0;
      const h = await start({
        result: async function ({ data, result, report }) {
          if (!followUp || (data.stage === "review" && reviews++ > 0)) {
            entered.resolve();
            await release.promise;
          } else if (data.stage === "review") {
            report.verdict = "fail";
            report.findings = ["Correction needed"];
          }
          return result;
        },
      });
      const running = h.drive();
      await entered.promise;
      await h.command(command);
      assert.ok(h.cancellations.includes(h.jobs[0].id));
      assert.equal(h.jobs[0].controller.signal.aborted, true);
      release.resolve();
      await running;
      assert.equal(
        h.latest()?.status,
        command === "pause" ? "paused" : "cancelled",
      );
      assert.equal(h.latest()?.history.length, followUp ? 3 : 0);
      assert.equal(h.calls.length, followUp ? 4 : 1);
    }
  }
});

test("external background-job abortion pauses and rejects a late valid report", async function () {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const h = await start({
    result: async function ({ result }) {
      entered.resolve();
      await release.promise;
      return result;
    },
  });
  const running = h.drive();
  await entered.promise;
  h.jobs[0].controller.abort();
  release.resolve();
  await running;
  assert.equal(h.latest()?.status, "paused");
  assert.equal(h.latest()?.stage, "implement");
  assert.equal(h.latest()?.history.length, 0);
  assert.equal(h.calls.length, 1);
});

test("cancelled workflows remain cancelled on restoration without scheduling work", async function () {
  const h = await start();
  await h.command("cancel");
  const restored = host({ branch: h.branch });
  await restored.emit("session_start");
  assert.equal(restored.latest()?.status, "cancelled");
  assert.equal(restored.jobs.length, 0);
});

test("restoration uses the newest workflow entry even when earlier or unrelated entries disagree", async function () {
  const h = await start();
  await h.command("cancel");

  const valid = h.branch.at(-1)!;
  const malformed = { ...valid, data: { ...valid.data, task: " " } };
  const unrelated = { ...valid, customType: "unrelated" };

  for (const tailLength of [1, 64]) {
    const tail = Array.from({ length: tailLength }, () => unrelated);
    const restored = host({ branch: [malformed, valid, ...tail] });
    await restored.emit("session_start");
    assert.deepEqual(restored.notifications, []);
    await restored.command("status");
    assert.match(restored.notifications.at(-1)!, /Stage: implement; cancelled/);

    const rejected = host({ branch: [valid, malformed, ...tail] });
    await rejected.emit("session_start");
    assert.match(
      rejected.notifications.at(-1)!,
      /Invalid saved workflow state/,
    );
    await rejected.command("status");
    assert.match(rejected.notifications.at(-1)!, /^No workflow\./);
  }
});

test("restoration rejects malformed statuses instead of making them resumable", async function () {
  const h = await start();
  const snapshot = h.branch.at(-1)!;

  for (const status of [["done"], "constructor"]) {
    const restored = host({
      branch: [
        {
          ...snapshot,
          data: {
            ...snapshot.data,
            status: status as unknown as WorkflowState["status"],
          },
        },
      ],
    });
    await restored.emit("session_start");
    assert.match(
      restored.notifications.at(-1)!,
      /Invalid saved workflow state/,
    );
    await restored.command("resume");
    assert.match(restored.notifications.at(-1)!, /No unfinished workflow/);
  }
});

test("restoration does not follow an empty parent ID off the active branch", async function () {
  const h = await start();
  const snapshot = h.branch.at(-1)!;
  const restored = host({
    branch: [{ ...snapshot, customType: "unrelated" }],
    emptyIdEntry: snapshot,
  });

  await restored.emit("session_start");
  await restored.command("status");
  assert.match(restored.notifications.at(-1)!, /^No workflow\./);
});

test("restoration cancels the old run and late results cannot complete a resumed attempt", async function () {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const h = await start({
    result: async function ({ result, index }) {
      if (index === 0) {
        entered.resolve();
        await release.promise;
      }
      return result;
    },
  });
  const oldAttempt = h.latest()!.attempt;
  const oldRun = h.drive();
  await entered.promise;
  await h.emit("session_start");
  assert.equal(h.latest()?.status, "paused");
  assert.equal(h.jobs[0].controller.signal.aborted, true);
  await h.command("resume Handle empty input too");
  assert.notEqual(h.latest()?.attempt, oldAttempt);
  const resumedAttempt = h.latest()!.attempt;
  release.resolve();
  await oldRun;
  assert.equal(h.latest()?.attempt, resumedAttempt);
  assert.equal(h.latest()?.history.length, 0);
  await h.drive();
  assert.equal(h.latest()?.status, "awaiting-publish");
  assert.match(h.calls[1].task, /Handle empty input too/);
});

test("history changes pause active native work; restoring paused state never schedules automatically", async function () {
  for (const event of [
    "session_clear",
    "session_compact",
    "session_tree",
    "session_branch",
    "session_switch",
  ]) {
    const h = await start();
    await h.emit(event);
    assert.equal(h.latest()?.status, "paused");
    assert.equal(h.jobs[0].controller.signal.aborted, true);
    const restored = host({ branch: h.branch });
    await restored.emit("session_start");
    assert.equal(restored.latest()?.status, "paused");
    assert.equal(restored.jobs.length, 0);
  }
});

test("ordinary operator input pauses without consuming it; child contexts cannot control the workflow", async function () {
  const h = await start();
  const child = { ...h.ctx, agent: { kind: "sub" } };
  assert.equal(
    await h.emit("input", { text: "child input" }, child),
    undefined,
  );
  assert.equal(h.latest()?.status, "running");
  assert.equal(
    await h.emit("input", { text: "Please reconsider the design" }),
    undefined,
  );
  assert.equal(h.latest()?.status, "paused");
  assert.equal(h.jobs[0].controller.signal.aborted, true);
});

test("workflow refuses transient sessions rather than silently losing child transcripts", async function () {
  const h = await start({ noArtifacts: true });
  await h.drive();
  assert.equal(h.calls.length, 0);
  assert.equal(h.latest()?.status, "paused");
  assert.match(
    h.latest()?.pauseReason ?? "",
    /requires a persisted OMP session/,
  );
});

test("failed publication requires fresh verification before explicit publication approval", async function () {
  const h = await start({
    result: function ({ data, result, report }) {
      return data.stage === "publish"
        ? {
            ...result,
            structuredOutput: {
              status: "valid",
              data: {
                ...report,
                verdict: "blocked",
                summary: "GitHub authentication expired",
                prUrl: undefined,
              },
            },
          }
        : result;
    },
  });
  await h.drive();
  await h.command("publish");
  await h.drive();
  assert.equal(h.latest()?.status, "paused");
  assert.equal(h.latest()?.stage, "publish");
  await h.command("resume Credentials repaired");
  assert.equal(h.latest()?.stage, "final-verify");
  await h.drive();
  assert.equal(taskData(h.calls.at(-1)!.task).stage, "final-verify");
  assert.equal(h.latest()?.status, "awaiting-publish");
  assert.equal(
    h.calls.filter(function (call) {
      return taskData(call.task).stage === "publish";
    }).length,
    1,
  );
});
