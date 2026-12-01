// Failure cases prevented:
// - Non-blocking suggestions erroneously reject an approved PR
// - Blocking findings fail to loop back to the implementer's original worktree thread
// - Two consecutive blocking review rounds loop forever instead of escalating to iPhone owner
// - Owner override ("放行通过") or termination ("终止任务") is ignored
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { runDevReviewLoop, type DevReviewOutcome } from "../engine/review-loop.ts";
import type { BridgeTransport } from "../engine/mobile-bridge.ts";
import type { AgentProfile, MobileBridgeConfig } from "../engine/types.ts";
import { createWorkflowHarness } from "./harness.ts";

const scratch = mkdtempSync(path.join(tmpdir(), "autoloop-t3-review-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const implementer: AgentProfile = {
  name: "Codex",
  runtimeMode: "auto-accept-edits",
  workspace: { type: "worktree", baseRef: "main" },
};
const reviewer: AgentProfile = {
  name: "Claude Code",
  runtimeMode: "approval-required",
  interactionMode: "plan",
};

test("round 1 blocking finding loops back to original implementer thread, round 2 approves with suggestions", async () => {
  const responses: unknown[] = [
    { status: "ready_for_review", summary: "初版实现", branch: "feat/x", commit: "aaa111", checksRun: ["test"] },
    {
      verdict: "changes_requested",
      summary: "发现 1 条安全问题",
      findings: [
        { severity: "blocking", location: "auth.ts:12", issue: "未校验签名", impact: "可伪造请求" },
      ],
    },
    { status: "ready_for_review", summary: "已补签名校验", branch: "feat/x", commit: "bbb222", checksRun: ["test"] },
    {
      verdict: "approved",
      summary: "安全问题已修复",
      findings: [
        { severity: "suggestion", location: "auth.ts:30", issue: "变量命名可更短", impact: "仅可读性" },
      ],
    },
  ];

  const h = createWorkflowHarness({
    agentHandler: (_call, i) => ({ outcome: "done", value: responses[i]! }),
  });

  const outcome = await h.run<DevReviewOutcome>(
    runDevReviewLoop({
      project: "/workspace/project",
      runId: "rev-1",
      taskTitle: "Webhook 验签",
      taskDetail: "实现 HMAC-SHA256 验签",
      subject: "#55",
      baseRef: "origin/main",
      implementer,
      reviewer,
      contextRoot: scratch,
      runtime: h.runtime,
    }),
  );

  assert.equal(outcome.status, "approved");
  assert.equal(outcome.rounds, 2);
  assert.equal(outcome.commit, "bbb222");
  assert.equal(h.askCalls.length, 0, "resolved within 2 rounds should stay silent");
  // Implementer & reviewer briefs enforce reading repo-local AGENTS.md / progress.md,
  // path/1-based line verification, unmeasured-claim guards, and <=15-line fact summaries.
  assert.match(String(h.agentCalls[0]!.options.brief), /AGENTS\.md.*progress\.md/);
  assert.match(String(h.agentCalls[0]!.options.brief), /not measured/);
  assert.match(String(h.agentCalls[0]!.options.brief), /15 行/);
  assert.match(String(h.agentCalls[1]!.options.brief), /AGENTS\.md/);
  assert.match(String(h.agentCalls[1]!.options.brief), /1-based/);
  assert.match(String(h.agentCalls[1]!.options.brief), /not measured/);
  assert.deepEqual(h.agentCalls[0]!.options.workspace, { type: "worktree", baseRef: "origin/main" });
  // Implementer round 2 must resume round 1's worktree thread.
  assert.deepEqual(h.agentCalls[2]!.options.thread, { threadId: "thread-1" });
  // Reviewer round 2 must resume round 1's review thread.
  assert.deepEqual(h.agentCalls[3]!.options.thread, { threadId: "thread-2" });
});

test("two consecutive blocking rounds escalate to iPhone owner decision and honor owner override", async () => {
  const responses: unknown[] = [
    { status: "ready_for_review", summary: "R1", branch: "feat/y", commit: "c1" },
    {
      verdict: "changes_requested",
      summary: "R1 blocking",
      findings: [{ severity: "blocking", location: "a.ts:1", issue: "b1", impact: "i1" }],
    },
    { status: "ready_for_review", summary: "R2", branch: "feat/y", commit: "c2" },
    {
      verdict: "changes_requested",
      summary: "R2 still blocking",
      findings: [{ severity: "blocking", location: "a.ts:2", issue: "b2", impact: "i2" }],
    },
  ];

  const h = createWorkflowHarness({
    agentHandler: (_call, i) => ({ outcome: "done", value: responses[i]! }),
    askHandler: () => ({ choice: "放行通过", reason: "已知边界，测试环境可接受" }),
  });

  const outcome = await h.run<DevReviewOutcome>(
    runDevReviewLoop({
      project: "/workspace/project",
      runId: "rev-2",
      taskTitle: "重构同步器",
      taskDetail: "优化批处理逻辑",
      implementer,
      reviewer,
      maxBlockingRounds: 2,
      contextRoot: scratch,
      runtime: h.runtime,
    }),
  );

  assert.equal(outcome.status, "approved_by_owner");
  assert.equal(outcome.rounds, 2);
  assert.equal(h.askCalls.length, 1);
  assert.equal(h.askCalls[0]!.kind, "review");
  assert.match(h.askCalls[0]!.title, /连续 2 轮存在挡上线问题/);
});

const testBridge: MobileBridgeConfig = {
  enabled: true,
  project: "/workspace/hub",
  notifyOn: ["ask", "review", "circuit", "failed", "done"],
};

function makeFakeTransport() {
  const messages: string[] = [];
  const transport: BridgeTransport = {
    async startThread(input) {
      messages.push(input.message);
      return { ok: true, threadId: "bridge-thread-1" };
    },
    async sendThread(input) {
      messages.push(input.message);
      return { ok: true };
    },
  };
  return { transport, messages };
}

test("implementer crash/400 pushes mobile failure alert and fresh-thread retry recovers cleanly", async () => {
  const { transport, messages } = makeFakeTransport();
  let implCalls = 0;

  const h = createWorkflowHarness({
    agentHandler: (call) => {
      if (call.name.startsWith("implement-")) {
        implCalls += 1;
        if (implCalls === 1) {
          return { outcome: "failed", reason: "Provider error: 400 Bad Request" };
        }
        return {
          outcome: "done",
          value: { status: "ready_for_review", summary: "重试实现成功", branch: "feat/ok", commit: "ddd444" },
        };
      }
      return {
        outcome: "done",
        value: { verdict: "approved", summary: "通过", findings: [] },
      };
    },
    askHandler: () => ({ choice: "新开线程重试" }),
  });

  const outcome = await h.run<DevReviewOutcome>(
    runDevReviewLoop({
      project: "/workspace/project",
      runId: "rev-crash-1",
      taskTitle: "移动端模块接入",
      taskDetail: "接入共享核心与单元测试",
      implementer,
      reviewer,
      contextRoot: scratch,
      mobileBridge: testBridge,
      bridgeTransport: transport,
      runtime: h.runtime,
    }),
  );

  assert.equal(outcome.status, "approved");
  assert.equal(outcome.commit, "ddd444");
  assert.equal(h.askCalls.length, 1);
  assert.match(h.askCalls[0]!.name, /^dev-failed-1-1$/);
  // Second implementer call must start a fresh thread (no `thread` option).
  assert.equal(h.agentCalls[1]!.options.thread, undefined);
  assert.equal(h.agentCalls[1]!.name, "implement-1-retry-2");
  // Mobile bridge received both the failure alert and the final approval alert.
  assert.equal(messages.length, 2);
  assert.match(messages[0]!, /执行失败待处理/);
  assert.match(messages[0]!, /400 Bad Request/);
  assert.match(messages[1]!, /任务已完成/);
});

test("reviewer timeout pushes mobile failure alert and retries review without re-running implementer", async () => {
  const { transport, messages } = makeFakeTransport();
  let revCalls = 0;
  let implCalls = 0;

  const h = createWorkflowHarness({
    agentHandler: (call) => {
      if (call.name.startsWith("implement-")) {
        implCalls += 1;
        return {
          outcome: "done",
          value: { status: "ready_for_review", summary: "完成", branch: "feat/r", commit: "eee555" },
        };
      }
      revCalls += 1;
      if (revCalls === 1) {
        return { outcome: "failed", reason: "the agent's turn was stopped: it was not done after 30m" };
      }
      return { outcome: "done", value: { verdict: "approved", summary: "重审通过", findings: [] } };
    },
    askHandler: () => ({ choice: "新开线程重审" }),
  });

  const outcome = await h.run<DevReviewOutcome>(
    runDevReviewLoop({
      project: "/workspace/project",
      runId: "rev-timeout-1",
      taskTitle: "Web 模块切换",
      taskDetail: "切换到共享核心接口",
      implementer,
      reviewer,
      contextRoot: scratch,
      mobileBridge: testBridge,
      bridgeTransport: transport,
      runtime: h.runtime,
    }),
  );

  assert.equal(outcome.status, "approved");
  assert.equal(implCalls, 1, "must not re-run implementer when only reviewer timed out");
  assert.equal(revCalls, 2);
  assert.equal(h.agentCalls[2]!.options.thread, undefined);
  assert.equal(h.agentCalls[2]!.name, "review-1-retry-2");
  assert.equal(messages.length, 2);
  assert.match(messages[0]!, /独立审查出错/);
  assert.match(messages[0]!, /30m/);
  assert.match(messages[1]!, /任务已完成/);
});

test("waiting-for-owner timeout pushes failure alert before stopping", async () => {
  const { transport, messages } = makeFakeTransport();

  const h = createWorkflowHarness({
    agentHandler: () => ({
      outcome: "done",
      value: {
        status: "needs_owner",
        summary: "需要决策",
        question: { title: "选方案", text: "A 还是 B", options: ["A", "B"] },
      },
    }),
    askHandler: () => null, // Simulate ask timeout
  });

  const outcome = await h.run<DevReviewOutcome>(
    runDevReviewLoop({
      project: "/workspace/project",
      runId: "rev-ask-timeout-1",
      taskTitle: "拍板超时测试",
      taskDetail: "验证超时推送",
      implementer,
      reviewer,
      contextRoot: scratch,
      mobileBridge: testBridge,
      bridgeTransport: transport,
      runtime: h.runtime,
    }),
  );

  assert.equal(outcome.status, "timed_out");
  assert.equal(messages.length, 2);
  assert.match(messages[0]!, /待你拍板/);
  assert.match(messages[1]!, /执行失败待处理/);
  assert.match(messages[1]!, /超时/);
});
