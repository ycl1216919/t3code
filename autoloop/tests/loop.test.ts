// Failure cases prevented:
// - Agent `ask` loses context or opens a brand-new thread instead of resuming after iPhone answer
// - Agent `later` fails to sleep durably or loses timer `about` on wake
// - Cross-AI `handoff` passes new-thread options on a resumed thread or loses memos
// - Unauthorized `handoff` target executes despite rule allowlist
// - Hops counter resets on `ask` or `later`, allowing infinite token-burning loops past maxHops
// - Paused rule in T3.store still dispatches agents
// - Concurrent runs on the same subject lack lane serialization (`T3.within`)
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { pauseStoreKey, runAutoLoop, type LoopRunOutcome } from "../engine/loop.ts";
import { DEFAULT_ASK_FIRST } from "../engine/protocol.ts";
import type { AutoLoopConfig, LoopReceipt } from "../engine/types.ts";
import { createWorkflowHarness } from "./harness.ts";

const scratch = mkdtempSync(path.join(tmpdir(), "autoloop-t3-loop-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const baseConfig: AutoLoopConfig = {
  timezone: "Asia/Tokyo",
  contextDir: scratch,
  askFirst: DEFAULT_ASK_FIRST,
  agents: {
    codex: {
      name: "Codex",
      runtimeMode: "auto-accept-edits",
      workspace: { type: "worktree", baseRef: "main" },
    },
    claude: {
      name: "Claude Reviewer",
      runtimeMode: "approval-required",
      interactionMode: "plan",
    },
    forbidden: {
      name: "Forbidden Agent",
      runtimeMode: "full-access",
    },
  },
  rules: {
    "feature-loop": {
      name: "功能闭环",
      project: "/workspace/project",
      agent: "codex",
      prompt: "按资料文件完成开发并交审查。",
      maxHops: 4,
      askTimeout: "2 days",
      resumeThread: true,
      allowedHandoffs: ["claude", "codex"],
      askFirst: DEFAULT_ASK_FIRST,
      tags: ["dev"],
    },
  },
};

test("ask -> iPhone answer -> resume original thread -> later sleep -> handoff -> done", async () => {
  const receipts: LoopReceipt[] = [
    {
      outcome: "ask",
      summary: "需要确认是否删除旧缓存表",
      memo: "已在 worktree 完成 schema 草案",
      ask: {
        title: "是否删除旧缓存表？",
        text: "删除将释放 200MB 空间",
        options: ["确认删除", "保留旧表"],
        recommend: 0,
        about: "确认后继续迁移",
      },
    },
    {
      outcome: "later",
      summary: "已触发远程构建，30 分钟后复查",
      memo: "buildId=42",
      later: { delayMinutes: 30, about: "检查 buildId=42 是否绿灯" },
    },
    {
      outcome: "handoff",
      summary: "构建已绿，交 Claude 独立审查",
      memo: "branch=feat/cache commit=abc123",
      handoff: { to: "claude", about: "请审查 commit abc123 的安全性" },
    },
    {
      outcome: "done",
      summary: "审查通过，无挡上线问题",
      memo: "all clear",
    },
  ];

  const h = createWorkflowHarness({
    agentHandler: (_call, i) => ({ outcome: "done", value: receipts[i]! }),
    askHandler: () => ({ choice: "确认删除", reason: "已备份", answeredBy: "iPhone" }),
  });

  const outcome = await h.run<LoopRunOutcome>(
    runAutoLoop({
      config: baseConfig,
      ruleKey: "feature-loop",
      runId: "run-full-cycle",
      event: { id: "e1", source: "owner", type: "task.start", subject: "#101" },
      runtime: h.runtime,
    }),
  );

  assert.equal(outcome.status, "done");
  assert.equal(outcome.hops, 4);
  assert.equal(outcome.lastAgent, "claude");
  assert.deepEqual(h.pools, [{ pool: "autoloop-lane:feature-loop:#101", limit: 1 }]);
  assert.equal(h.askCalls.length, 1);
  assert.equal(h.sleeps.length, 1);
  assert.equal(h.sleeps[0]!.duration, "30 minutes");

  // Turn 1: fresh Codex thread; Turn 2 & 3: resumed same Codex thread; Turn 4: fresh Claude thread.
  assert.equal(h.agentCalls.length, 4);
  assert.equal(h.agentCalls[0]!.options.thread, undefined);
  assert.equal(h.agentCalls[0]!.options.runtimeMode, "auto-accept-edits");
  assert.deepEqual(h.agentCalls[1]!.options.thread, { threadId: "thread-1" });
  assert.equal(h.agentCalls[1]!.options.runtimeMode, undefined);
  assert.deepEqual(h.agentCalls[2]!.options.thread, { threadId: "thread-1" });
  assert.equal(h.agentCalls[3]!.options.thread, undefined);
  assert.equal(h.agentCalls[3]!.options.runtimeMode, "approval-required");
  assert.equal(h.agentCalls[3]!.options.interactionMode, "plan");

  // Verify turn 4 context file carries earlier human answer and handoff memo.
  const turn4CtxFile = path.join(scratch, "run-full-cycle", "turn-4-claude.json");
  const ctx = JSON.parse(readFileSync(turn4CtxFile, "utf8"));
  assert.equal(ctx.answers.length, 1);
  assert.equal(ctx.answers[0].choice, "确认删除");
  assert.equal(ctx.handoff.from, "codex");
  assert.equal(ctx.memos.length, 3);
});

test("circuit breaker trips at maxHops even across ask and later turns", async () => {
  const h = createWorkflowHarness({
    agentHandler: (_call, i) => ({
      outcome: "done",
      value:
        i % 2 === 0
          ? {
              outcome: "ask",
              summary: `第 ${i + 1} 轮提问`,
              ask: { title: `Q${i + 1}`, text: "继续吗", options: ["继续"] },
            }
          : {
              outcome: "later",
              summary: `第 ${i + 1} 轮预约复查`,
              later: { delayMinutes: 5, about: "复查" },
            },
    }),
    askHandler: () => ({ choice: "继续" }),
  });

  const outcome = await h.run<LoopRunOutcome>(
    runAutoLoop({
      config: baseConfig,
      ruleKey: "feature-loop",
      runId: "run-circuit",
      event: { id: "e2", source: "owner", type: "task.loop" },
      runtime: h.runtime,
    }),
  );

  assert.equal(outcome.status, "circuit_tripped");
  assert.equal(outcome.hops, 4);
  assert.equal(h.agentCalls.length, 4);
  assert.equal(h.askCalls.at(-1)!.kind, "circuit");
});

test("unauthorized handoff is rejected before dispatching target agent", async () => {
  const h = createWorkflowHarness({
    agentHandler: () => ({
      outcome: "done",
      value: {
        outcome: "handoff",
        summary: "企图转交给未授权的 full-access Agent",
        handoff: { to: "forbidden", about: "越权操作" },
      },
    }),
    askHandler: () => ({ choice: "确认停止" }),
  });

  const outcome = await h.run<LoopRunOutcome>(
    runAutoLoop({
      config: baseConfig,
      ruleKey: "feature-loop",
      runId: "run-unauth",
      event: { id: "e3", source: "webhook", type: "hook.in" },
      runtime: h.runtime,
    }),
  );

  assert.equal(outcome.status, "stopped");
  assert.match(outcome.summary, /未授权/);
  assert.equal(h.agentCalls.length, 1, "forbidden agent must never be invoked");
  assert.equal(h.askCalls[0]!.kind, "circuit");
});

test("paused rule in T3.store stops immediately without running any agent", async () => {
  const h = createWorkflowHarness({
    agentHandler: () => {
      throw new Error("should not invoke agent when paused");
    },
    initialStore: { [pauseStoreKey("feature-loop")]: true },
  });

  const outcome = await h.run<LoopRunOutcome>(
    runAutoLoop({
      config: baseConfig,
      ruleKey: "feature-loop",
      runId: "run-paused",
      event: { id: "e4", source: "schedule", type: "schedule.daily" },
      runtime: h.runtime,
    }),
  );

  assert.equal(outcome.status, "paused");
  assert.equal(h.agentCalls.length, 0);
  assert.equal(h.stops.length, 1);
});

test("failed agent turn escalates to iPhone and supports fresh-thread retry", async () => {
  let attempt = 0;
  const h = createWorkflowHarness({
    agentHandler: () => {
      attempt += 1;
      if (attempt === 1) return { outcome: "failed", reason: "provider crashed" };
      return { outcome: "done", value: { outcome: "done", summary: "新线程重试成功" } };
    },
    askHandler: () => ({ choice: "新开线程重试" }),
  });

  const outcome = await h.run<LoopRunOutcome>(
    runAutoLoop({
      config: baseConfig,
      ruleKey: "feature-loop",
      runId: "run-retry",
      event: { id: "e5", source: "owner", type: "task.manual" },
      runtime: h.runtime,
    }),
  );

  assert.equal(outcome.status, "done");
  assert.equal(h.agentCalls.length, 2);
  assert.equal(h.agentCalls[1]!.options.thread, undefined, "fresh retry must open a new thread");
});
