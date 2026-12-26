import assert from "node:assert/strict";
import { test } from "node:test";

import {
  STAGES,
  advance,
  createWorkflow,
  isWorkflowState,
  stagePrompt,
  validateReport,
  type Report,
  type Stage,
  type WorkflowState,
} from "../src/core.ts";

function workflow(overrides: Partial<WorkflowState> = {}): WorkflowState {
  return {
    ...createWorkflow({
      task: "Implement keyboard navigation for the results panel",
      cwd: "/workspace/project",
      baseCommit: "0123456789abcdef0123456789abcdef01234567",
      originalBranch: "main",
      autoPublish: false,
    }),
    ...overrides,
  };
}

function report(state: WorkflowState, overrides: Partial<Report> = {}): Report {
  return {
    attempt: state.attempt,
    verdict: "pass",
    summary: "Completed the scoped work and inspected the result.",
    findings: [],
    checks: ["node --test tests/results.test.ts: passed"],
    files: ["src/results.ts"],
    ...(state.stage === "publish"
      ? { prUrl: "https://github.com/example/project/pull/42" }
      : null),
    ...overrides,
  };
}

function rejected(
  state: WorkflowState,
  overrides: Record<string, unknown>,
): void {
  assert.throws(function () {
    return validateReport(state, { ...report(state), ...overrides } as Report);
  });
}

test("creation captures the task and baseline with bounded retry settings", function () {
  const state = workflow();
  assert.equal(
    state.task,
    "Implement keyboard navigation for the results panel",
  );
  assert.equal(state.cwd, "/workspace/project");
  assert.equal(state.baseCommit, "0123456789abcdef0123456789abcdef01234567");
  assert.equal(state.originalBranch, "main");
  assert.equal(state.stage, "implement");
  assert.equal(state.status, "running");
  assert.equal(state.retries, 0);
  assert.equal(state.maxRetries, 3);
  assert.equal(state.autoPublish, false);
  assert.deepEqual(state.history, []);
  const uuid =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  assert.match(state.id, uuid);
  assert.match(state.attempt, uuid);
  for (const maxRetries of [1, 20]) {
    const created = createWorkflow({ ...state, maxRetries });
    assert.equal(created.maxRetries, maxRetries);
  }
  for (const task of ["", " \n\t"]) {
    assert.throws(function () {
      return createWorkflow({ ...state, task });
    });
  }
  for (const maxRetries of [0, -1, 21, 1.5, NaN, Infinity]) {
    assert.throws(function () {
      return createWorkflow({ ...state, maxRetries });
    });
  }
});

test("successful stages reach explicit publication approval, then finish only after a publication report", function () {
  let state = workflow();
  const sequence: Stage[] = [
    "implement",
    "review",
    "verify",
    "tests",
    "test-review",
    "final-verify",
  ];
  for (const stage of sequence) {
    assert.equal(state.stage, stage);
    assert.equal(state.status, "running");
    const before = structuredClone(state);
    const result = report(state);
    const next = advance(state, result);
    assert.deepEqual(
      state,
      before,
      "advancing must not mutate persisted input",
    );
    assert.notEqual(next.attempt, state.attempt);
    assert.equal(next.id, state.id);
    assert.deepEqual(next.history.at(-1), { stage, report: result });
    state = next;
  }
  assert.equal(state.stage, "publish");
  assert.equal(state.status, "awaiting-publish");
  assert.throws(function () {
    return validateReport(state, report(state));
  });
  // The adapter grants approval by returning the publication stage to running.
  state = { ...state, status: "running" };
  const published = advance(state, report(state));
  assert.equal(published.stage, "publish");
  assert.equal(published.status, "done");
  assert.equal(
    published.history.at(-1)?.report.prUrl,
    "https://github.com/example/project/pull/42",
  );
});

test("explicit auto-publication skips only the approval wait", function () {
  const state = workflow({ stage: "final-verify", autoPublish: true });
  const next = advance(state, report(state));
  assert.equal(next.stage, "publish");
  assert.equal(next.status, "running");
  assert.equal(advance(next, report(next)).status, "done");
});

for (const stage of STAGES) {
  test(`${stage} failures route to the appropriate repair stage or pause publication`, function () {
    const state = workflow({ stage });
    const failure = report(state, {
      verdict: "fail",
      findings: ["ArrowDown skips a result."],
    });
    const next = advance(state, failure);
    if (stage === "publish") {
      assert.equal(next.stage, "publish");
      assert.equal(next.status, "paused");
      assert.throws(function () {
        return validateReport(next, report(next));
      }, "publication must not automatically retry");
    } else {
      assert.equal(
        next.stage,
        stage === "test-review" || stage === "fix-tests"
          ? "fix-tests"
          : "implement",
      );
      assert.equal(next.status, "running");
      assert.equal(
        next.retries,
        stage === "review" || stage === "test-review" ? 0 : 1,
      );
    }
    assert.deepEqual(next.history.at(-1), { stage, report: failure });
  });

  test(`${stage} blocked reports pause in place without consuming a repair attempt`, function () {
    const state = workflow({ stage, retries: 2 });
    const blocked = report(state, {
      verdict: "blocked",
      summary: "Required local tool is unavailable.",
    });
    const next = advance(state, blocked);
    assert.equal(next.stage, stage);
    assert.equal(next.status, "paused");
    assert.equal(next.retries, 2);
    assert.notEqual(next.attempt, state.attempt);
    assert.deepEqual(next.history.at(-1), { stage, report: blocked });
  });
}

test("production defects discovered during test review or repair restart all production gates", function () {
  for (const stage of ["test-review", "fix-tests"] as const) {
    const state = workflow({ stage });
    const next = advance(
      state,
      report(state, {
        verdict: "fail",
        findings: ["Production accepts invalid input"],
        repair: "implementation",
      }),
    );
    assert.equal(next.stage, "implement");
    assert.equal(next.status, "running");
    assert.equal(advance(next, report(next)).stage, "review");
  }
  rejected(workflow(), {
    verdict: "fail",
    findings: ["Bug"],
    repair: "implementation",
  });
  rejected(workflow({ stage: "test-review" }), { repair: "tests" });
  rejected(workflow({ stage: "fix-tests" }), {
    verdict: "fail",
    findings: ["Bug"],
    repair: "unknown",
  });
});

test("null repair targets do not prevent passing, blocking, or restoring reports", function () {
  for (const stage of STAGES) {
    for (const verdict of ["pass", "blocked"] as const) {
      const state = workflow({ stage });
      const next = advance(state, report(state, { verdict, repair: null }));
      assert.equal(
        next.status,
        verdict === "blocked"
          ? "paused"
          : stage === "publish"
            ? "done"
            : stage === "final-verify"
              ? "awaiting-publish"
              : "running",
      );
      assert.equal(isWorkflowState(JSON.parse(JSON.stringify(next))), true);
      rejected(state, { verdict, repair: "implementation" });
      rejected(state, { verdict, repair: "tests" });
    }
  }
});

test("review change classification is validated and persisted worker references are checked", function () {
  for (const stage of ["review", "test-review"] as const) {
    const state = workflow({
      stage,
      workers: {
        implement: { id: "implementation-agent", stage: "implement" },
        tests: { id: "test-agent", stage: "tests" },
      },
    });
    for (const change of [
      "correction",
      "functionality",
      null,
      undefined,
    ] as const) {
      const next = advance(
        state,
        report(state, { verdict: "fail", findings: ["Finding"], change }),
      );
      assert.equal(
        next.continuation?.id,
        stage === "review" ? "implementation-agent" : "test-agent",
      );
      assert.equal(isWorkflowState(JSON.parse(JSON.stringify(next))), true);
    }
    for (const change of ["invalid", 1, {}])
      rejected(state, { verdict: "fail", findings: ["Finding"], change });
    for (const verdict of ["pass", "blocked"])
      rejected(state, { verdict, change: "correction" });
  }
  rejected(workflow(), {
    verdict: "fail",
    findings: ["Finding"],
    change: "functionality",
  });
  for (const invalid of [
    { workers: [] },
    { workers: { implement: { id: "", stage: "implement" } } },
    { workers: { tests: { id: "agent", stage: "review" } } },
    { workers: { review: { id: "agent", stage: "implement" } } },
    { workers: { "test-review": { id: "", stage: "test-review" } } },
    { continuation: { id: "agent", stage: "tests" } },
    { stage: "review", continuation: { id: "agent", stage: "implement" } },
    { stage: "verify", continuation: { id: "agent", stage: "review" } },
  ])
    assert.equal(
      isWorkflowState(workflow(invalid as Partial<WorkflowState>)),
      false,
    );
});

test("test repairs return to independent test review", function () {
  const state = workflow({ stage: "fix-tests", retries: 2 });
  const next = advance(state, report(state));
  assert.equal(next.stage, "test-review");
  assert.equal(next.status, "running");
});

for (const stage of [
  "implement",
  "verify",
  "tests",
  "fix-tests",
  "final-verify",
] as const) {
  test(`${stage} exhausts its repair budget without losing the target repair stage`, function () {
    const state = workflow({ stage, retries: 1, maxRetries: 2 });
    const next = advance(
      state,
      report(state, {
        verdict: "fail",
        findings: ["A reproducible issue remains."],
      }),
    );
    assert.equal(next.retries, 2);
    assert.equal(next.status, "paused");
    assert.equal(next.stage, stage === "fix-tests" ? "fix-tests" : "implement");
    assert.throws(function () {
      return validateReport(next, report(next));
    });
  });
}

test("review exchanges retain both peers beyond the repair budget and history window", function () {
  for (const stage of ["review", "test-review"] as const) {
    const target = stage === "review" ? "implement" : "fix-tests";
    const reviewer = { id: `${stage}-agent`, stage };
    const implementer = {
      id: "implementation-agent",
      stage: "implement" as const,
    };
    const tester = { id: "test-agent", stage: "tests" as const };
    let state = workflow({
      stage,
      maxRetries: 1,
      workers: { implement: implementer, tests: tester, [stage]: reviewer },
    });
    for (let round = 0; round < 15; round++) {
      const feedback = `Finding ${round}`;
      state = advance(
        state,
        report(state, { verdict: "fail", findings: [feedback] }),
      );
      assert.equal(state.stage, target);
      assert.equal(state.status, "running");
      assert.equal(state.retries, 0);
      assert.deepEqual(
        state.continuation,
        stage === "review" ? implementer : tester,
      );
      assert.match(state.feedback, new RegExp(feedback));
      const ready = `Ready for review: verified fix or counterargument ${round}`;
      state = advance(state, report(state, { summary: ready }));
      assert.equal(state.stage, stage);
      assert.deepEqual(state.continuation, reviewer);
      assert.match(state.feedback, new RegExp(ready));
      assert.equal(isWorkflowState(JSON.parse(JSON.stringify(state))), true);
    }
    assert.equal(state.history.length, 12);
    state = advance(state, report(state));
    assert.equal(state.stage, stage === "review" ? "verify" : "final-verify");
    assert.equal(state.continuation, undefined);
  }
});

test("test review receives production replies after gate restarts and history eviction", function () {
  for (const stage of ["test-review", "fix-tests"] as const) {
    const reviewer = { id: "test-review-agent", stage: "test-review" as const };
    let state = workflow({
      stage,
      workers: { "test-review": reviewer },
    });
    state = advance(
      state,
      report(state, {
        verdict: "fail",
        findings: ["Invalid input reaches the production handler"],
        repair: "implementation",
      }),
    );
    state = JSON.parse(JSON.stringify(state)) as WorkflowState;
    assert.equal(isWorkflowState(state), true);

    const response = report(state, {
      summary:
        "Ready for review: counterargument; caller validation rejects invalid input",
      checks: ["node --test tests/input-validation.test.ts: passed"],
      files: ["src/input-validation.ts"],
    });
    state = advance(state, response);

    // Independent production objections must not overwrite the original reply.
    for (let round = 0; round < 7; round++) {
      state = advance(
        state,
        report(state, {
          verdict: "fail",
          findings: [`Unrelated production defect ${round}`],
        }),
      );
      state = advance(
        state,
        report(state, { summary: `Ready for review: production fix ${round}` }),
      );
    }
    assert.equal(
      state.history.some((entry) => entry.report.summary === response.summary),
      false,
      "the reply must survive after its report leaves the history window",
    );
    state = JSON.parse(JSON.stringify(state)) as WorkflowState;
    assert.equal(isWorkflowState(state), true);

    for (const gate of ["review", "verify", "tests"]) {
      assert.equal(state.stage, gate);
      state = advance(state, report(state, { summary: `${gate} passed` }));
    }
    assert.equal(state.stage, "test-review");
    assert.deepEqual(state.continuation, reviewer);
    const match = stagePrompt(state).match(
      /<workflow-data[^>]*>\s*([\s\S]*?)\s*<\/workflow-data>/,
    );
    assert.ok(match);
    const data = JSON.parse(match[1]) as { feedback: string };
    for (const evidence of [
      "tests passed",
      response.summary,
      ...response.checks,
      ...response.files,
    ]) {
      assert.ok(data.feedback.includes(evidence), `missing ${evidence}`);
    }

    state = advance(
      state,
      report(state, {
        verdict: "fail",
        findings: ["Add a missing boundary-case test"],
        repair: "tests",
      }),
    );
    state = advance(state, report(state));
    assert.equal(state.stage, "test-review");
    assert.ok(
      !state.feedback.includes(response.summary),
      "a delivered production reply must not leak into later test exchanges",
    );
  }
});

test("completed attempts cannot report in the next stage and inactive workflows reject reports", function () {
  const state = workflow();
  const completed = report(state);
  const next = advance(state, completed);
  assert.equal(next.history.length, 1);
  assert.throws(function () {
    return validateReport(next, completed);
  });
  rejected(state, { attempt: "stale-attempt" });
  for (const status of [
    "paused",
    "awaiting-publish",
    "done",
    "cancelled",
  ] as const) {
    const inactive = { ...state, status };
    assert.throws(function () {
      return validateReport(inactive, report(inactive));
    });
  }
});

test("advancing rejects invalid outcomes without changing persisted state", function () {
  const state = workflow();
  const before = structuredClone(state);
  for (const invalid of [
    report(state, { attempt: "stale-attempt" }),
    report(state, { verdict: "fail", findings: [] }),
    report(state, { findings: ["An unresolved regression remains."] }),
    report(state, { summary: "" }),
  ]) {
    assert.throws(function () {
      return advance(state, invalid);
    });
    assert.deepEqual(state, before);
  }
  const paused = { ...state, status: "paused" as const };
  assert.throws(function () {
    return advance(paused, report(paused));
  });
});

test("handoffs retain bounded history and the latest actionable evidence", function () {
  let state = workflow({ maxRetries: 20 });
  const reports: Report[] = [];
  for (let index = 0; index < 14; index++) {
    const current = report(state, {
      verdict: "fail",
      summary: `Repair finding ${index}`,
      findings: [`Visible bug ${index}`],
      checks: [`Scoped check ${index}: failed`],
      files: [`src/changed-${index}.ts`],
    });
    reports.push(current);
    state = advance(state, current);
  }
  assert.equal(state.history.length, 12);
  assert.deepEqual(
    state.history.map(function (entry) {
      return entry.report;
    }),
    reports.slice(-12),
  );
  for (const evidence of [
    "Repair finding 13",
    "Visible bug 13",
    "Scoped check 13: failed",
    "src/changed-13.ts",
  ]) {
    assert.ok(
      state.feedback.includes(evidence),
      `handoff must preserve ${evidence}`,
    );
  }
});

test("report validation rejects malformed or contradictory outcomes", function () {
  const state = workflow();
  for (const summary of ["", "x".repeat(4001), null, 2])
    rejected(state, { summary });
  for (const verdict of ["success", "", null]) rejected(state, { verdict });
  for (const attempt of [undefined, null, 7]) rejected(state, { attempt });
  rejected(state, { verdict: "pass", findings: ["Known unfixed bug"] });
  rejected(state, { verdict: "fail", findings: [] });
  for (const field of ["findings", "checks", "files"]) {
    for (const value of [
      null,
      "not an array",
      [""],
      [7],
      ["x".repeat(2001)],
      Array(41).fill("entry"),
    ]) {
      rejected(state, { [field]: value });
    }
  }
  rejected(state, { prUrl: 42 });
  assert.doesNotThrow(function () {
    return validateReport(
      state,
      report(state, {
        summary: "x".repeat(4000),
        checks: Array(40).fill("x".repeat(2000)),
        files: Array(40).fill("x".repeat(2000)),
      }),
    );
  });
  assert.doesNotThrow(function () {
    return validateReport(
      state,
      report(state, {
        verdict: "fail",
        findings: Array(40).fill("x".repeat(2000)),
      }),
    );
  });
});

for (const stage of ["verify", "tests", "fix-tests", "final-verify"] as const) {
  test(`${stage} cannot pass without recorded check evidence`, function () {
    const state = workflow({ stage });
    rejected(state, { checks: [] });
    assert.doesNotThrow(function () {
      return validateReport(state, report(state));
    });
  });
}

test("publication requires a credential-free HTTPS pull or merge request URL", function () {
  const state = workflow({ stage: "publish" });
  for (const prUrl of [
    undefined,
    "",
    "not a URL",
    "http://github.com/example/project/pull/1",
    "https://github.com/example/project",
    "https://github.com/example/project/pull/nope",
    "https://github.com/example/project/issues/42",
    "https://user:secret@github.com/example/project/pull/42",
    "https://user@github.com/example/project/pull/42",
  ])
    rejected(state, { prUrl });
  for (const prUrl of [
    "https://github.com/example/project/pull/42",
    "https://gitlab.example.com/group/project/-/merge_requests/8",
  ])
    assert.doesNotThrow(function () {
      return validateReport(state, report(state, { prUrl }));
    });
});

test("restoration accepts serialized state and rejects malformed state and nested reports", function () {
  const state = workflow();
  const historical = advance(state, report(state));
  for (const valid of [
    state,
    historical,
    { ...historical, status: "paused" },
  ]) {
    assert.equal(isWorkflowState(JSON.parse(JSON.stringify(valid))), true);
  }
  const invalid: unknown[] = [
    null,
    undefined,
    [],
    "state",
    {},
    { ...state, version: 2 },
    { ...state, id: null },
    { ...state, task: "" },
    { ...state, cwd: 1 },
    { ...state, baseCommit: null },
    { ...state, originalBranch: [] },
    { ...state, stage: "unknown" },
    { ...state, status: "unknown" },
    { ...state, attempt: null },
    { ...state, retries: -1 },
    { ...state, retries: 0.5 },
    { ...state, retries: NaN },
    { ...state, maxRetries: 0 },
    { ...state, maxRetries: 1.5 },
    { ...state, maxRetries: 21 },
    { ...state, autoPublish: "false" },
    { ...state, feedback: [] },
    { ...state, testReviewResponse: "" },
    { ...state, testReviewResponse: 42 },
    { ...state, testReviewResponse: {} },
    { ...state, history: {} },
    { ...state, history: [null] },
    { ...state, history: [{ stage: "unknown", report: report(state) }] },
    {
      ...state,
      history: [
        { stage: "implement", report: { ...report(state), checks: [null] } },
      ],
    },
    { ...state, pauseReason: 42 },
  ];
  for (const value of invalid) assert.equal(isWorkflowState(value), false);
});

for (const stage of STAGES) {
  test(`${stage} prompt carries the task, baseline, handoff and reporting obligation into fresh context`, function () {
    const seed = workflow();
    const state = workflow({
      stage,
      feedback:
        "Reproduce the empty-result keyboard regression before repairing it.",
      history: [
        {
          stage: "implement",
          report: report(seed, { files: ["src/results.ts"] }),
        },
        {
          stage: "tests",
          report: report(seed, { files: ["tests/results.test.ts"] }),
        },
      ],
    });
    const prompt = stagePrompt(state);
    for (const context of [
      state.task,
      state.cwd,
      state.baseCommit,
      state.originalBranch,
      state.attempt,
      state.stage,
      state.feedback,
      "src/results.ts",
      "tests/results.test.ts",
    ]) {
      assert.ok(
        prompt.includes(context),
        `fresh context must carry ${context}`,
      );
    }
    assert.match(prompt, /native yield/);
    assert.match(
      prompt,
      /JSON report object matching the required output schema/,
    );
    assert.match(prompt, /(?:exactly once|one report|single report)/i);
    assert.match(prompt, /(?:last|final) tool (?:action|call)/i);
    if (stage !== "publish") {
      assert.match(
        prompt,
        /(?:do not|never|no)[^\n.!]*(?:commit|push|publish)/i,
      );
    }
  });
}

test("review prompts require independent read-only inspection including untracked work", function () {
  for (const stage of ["review", "test-review"] as const) {
    const prompt = stagePrompt(workflow({ stage }));
    assert.match(prompt, /read.only/i);
    assert.match(prompt, /independen/i);
    assert.match(prompt, /diff/i);
    assert.match(prompt, /untracked/i);
    assert.match(prompt, /(?:no|never|do not)[^\n.!]*delegat/i);
    assert.match(prompt, /(?:evidence|actually inspect)/i);
  }
});

test("implementation, testing and verification prompts require real scoped work", function () {
  const implementation = stagePrompt(workflow());
  assert.match(implementation, /(?:implement|complete|finalize)/i);
  assert.match(implementation, /(?:finding|repair|fix)/i);
  assert.match(implementation, /check/i);
  const tests = stagePrompt(workflow({ stage: "tests" }));
  assert.match(tests, /deterministic/i);
  assert.match(tests, /(?:behavior|behaviour)/i);
  assert.match(tests, /edge.case/i);
  assert.match(tests, /run/i);
  const repair = stagePrompt(workflow({ stage: "fix-tests" }));
  assert.match(repair, /(?:rerun|re.run|run)/i);
  assert.match(repair, /(?:no|never|do not)[^\n.!]*production/i);
  for (const stage of ["verify", "final-verify"] as const) {
    const prompt = stagePrompt(workflow({ stage }));
    assert.match(prompt, /read.only/i);
    assert.match(prompt, /run/i);
    assert.match(prompt, /scoped/i);
    assert.match(prompt, /caller/i);
    assert.match(prompt, /(?:UI|user.interface)/i);
    assert.match(prompt, /(?:fail|implementation)/i);
  }
});

test("publication instructions constrain branch, commit ownership and verified remote publication", function () {
  const prompt = stagePrompt(workflow({ stage: "publish" }));
  assert.match(prompt, /(?:dedicated|feature)[^\n.!]*branch/i);
  assert.match(
    prompt,
    /(?:never|do not|no)[^\n.!]*(?:original|default)[^\n.!]*branch/i,
  );
  assert.match(prompt, /commit(?:\.draft| namespace)|eval[^\n.!]*commit/i);
  assert.match(prompt, /(?:unrelated|task.only|task changes)/i);
  assert.match(prompt, /(?:no|never|do not)[^\n.!]*secret/i);
  assert.match(prompt, /\bgh\b/);
  assert.match(prompt, /\bglab\b/);
  assert.match(prompt, /(?:verify|verified)[^\n.!]*(?:URL|link)/i);
  assert.match(prompt, /blocked/i);
});
