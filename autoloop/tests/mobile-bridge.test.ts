// Failure cases prevented:
// - Mobile bridge spawns a new chat thread on every notification instead of reusing one inbox thread
// - Deleted/archived inbox thread permanently breaks notifications instead of recreating once
// - A failed push notification crashes the main AutoLoop workflow instead of degrading gracefully
// - Formatted decision card omits the exact `cli.ts answer --run ... --wait ...` wake command
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { runAutoLoop, type LoopRunOutcome } from "../engine/loop.ts";
import {
  formatMobileBridgeMessage,
  MOBILE_BRIDGE_THREAD_KEY,
  type BridgeTransport,
} from "../engine/mobile-bridge.ts";
import { DEFAULT_ASK_FIRST } from "../engine/protocol.ts";
import type { AutoLoopConfig, LoopReceipt } from "../engine/types.ts";
import { createWorkflowHarness } from "./harness.ts";

const scratch = mkdtempSync(path.join(tmpdir(), "autoloop-t3-bridge-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const bridgeConfig: AutoLoopConfig = {
  timezone: "Asia/Tokyo",
  contextDir: scratch,
  askFirst: DEFAULT_ASK_FIRST,
  mobileBridge: {
    enabled: true,
    project: "/workspace/hub",
    threadTitle: "[AutoLoop 管家]",
    provider: "claudeAgent",
    model: "claude-haiku-5-5",
    cliPath: "/workspace/autoloop/cli.ts",
    notifyOn: ["ask", "done", "circuit", "failed", "review"],
  },
  agents: {
    codex: { name: "Codex", runtimeMode: "auto-accept-edits" },
  },
  rules: {
    r1: {
      name: "测试推送",
      project: "/workspace/hub",
      agent: "codex",
      prompt: "test",
      maxHops: 4,
      askTimeout: "1 day",
      resumeThread: true,
      allowedHandoffs: [],
      askFirst: DEFAULT_ASK_FIRST,
    },
  },
};

test("creates one persistent inbox thread on first ask and reuses it for done notification", async () => {
  const started: Array<{ title: string; message: string; provider?: string; model?: string }> = [];
  const sent: Array<{ threadId: string; message: string }> = [];

  const transport: BridgeTransport = {
    async startThread(input) {
      started.push(input);
      return { ok: true, threadId: "inbox-thread-1" };
    },
    async sendThread(input) {
      sent.push(input);
      return { ok: true };
    },
  };

  const receipts: LoopReceipt[] = [
    {
      outcome: "ask",
      summary: "选颜色",
      ask: { title: "选一个颜色", text: "随便选", options: ["蓝色", "绿色"], recommend: 0 },
    },
    {
      outcome: "done",
      summary: "选了蓝色，已收尾",
    },
  ];

  const h = createWorkflowHarness({
    agentHandler: (_c, i) => ({ outcome: "done", value: receipts[i]! }),
    askHandler: () => ({ choice: "蓝色" }),
  });

  const outcome = await h.run<LoopRunOutcome>(
    runAutoLoop({
      config: bridgeConfig,
      ruleKey: "r1",
      runId: "run-bridge-1",
      event: { id: "e1", source: "owner", type: "task.manual" },
      runtime: h.runtime,
      bridgeTransport: transport,
    }),
  );

  assert.equal(outcome.status, "done");
  assert.equal(started.length, 1, "must create inbox thread once");
  assert.equal(started[0]!.title, "[AutoLoop 管家]");
  assert.equal(started[0]!.provider, "claudeAgent");
  assert.equal(started[0]!.model, "claude-haiku-5-5");
  assert.match(started[0]!.message, /answer --run "run-bridge-1" --wait "ask-1"/);
  assert.equal(sent.length, 1, "done notice must reuse the same inbox thread");
  assert.equal(sent[0]!.threadId, "inbox-thread-1");
  assert.equal(h.storeMap.get(MOBILE_BRIDGE_THREAD_KEY), "inbox-thread-1");
});

test("recreates inbox thread automatically if previously stored thread was deleted", async () => {
  let startCount = 0;
  const transport: BridgeTransport = {
    async startThread() {
      startCount += 1;
      return { ok: true, threadId: `inbox-recreated-${startCount}` };
    },
    async sendThread() {
      return { ok: false, error: "thread_not_found", missing: true };
    },
  };

  const h = createWorkflowHarness({
    agentHandler: () => ({ outcome: "done", value: { outcome: "done", summary: "ok" } }),
    initialStore: { [MOBILE_BRIDGE_THREAD_KEY]: "deleted-thread-old" },
  });

  const outcome = await h.run<LoopRunOutcome>(
    runAutoLoop({
      config: bridgeConfig,
      ruleKey: "r1",
      runId: "run-bridge-recreate",
      event: { id: "e2", source: "owner", type: "task.manual" },
      runtime: h.runtime,
      bridgeTransport: transport,
    }),
  );

  assert.equal(outcome.status, "done");
  assert.equal(startCount, 1);
  assert.equal(h.storeMap.get(MOBILE_BRIDGE_THREAD_KEY), "inbox-recreated-1");
});

test("bridge delivery failure is best-effort and never breaks the workflow ask/done flow", async () => {
  const transport: BridgeTransport = {
    startThread: async () => ({ ok: false, error: "server temporarily busy" }),
    sendThread: async () => ({ ok: false, error: "server temporarily busy" }),
  };

  const receipts: LoopReceipt[] = [
    {
      outcome: "ask",
      summary: "需要确认",
      ask: { title: "继续？", text: "说明", options: ["是", "否"] },
    },
    { outcome: "done", summary: "已完成" },
  ];

  const h = createWorkflowHarness({
    agentHandler: (_c, i) => ({ outcome: "done", value: receipts[i]! }),
    askHandler: () => ({ choice: "是" }),
  });

  const outcome = await h.run<LoopRunOutcome>(
    runAutoLoop({
      config: bridgeConfig,
      ruleKey: "r1",
      runId: "run-bridge-fail",
      event: { id: "e3", source: "owner", type: "task.manual" },
      runtime: h.runtime,
      bridgeTransport: transport,
    }),
  );

  assert.equal(outcome.status, "done");
  assert.equal(h.askCalls.length, 1);
});

test("formatMobileBridgeMessage embeds wake command for ask notices and omits it for done notices", () => {
  const askMsg = formatMobileBridgeMessage(
    {
      kind: "ask",
      runId: "r-9",
      waitName: "ask-2",
      ruleName: "巡检",
      title: "要重启吗",
      summary: "CPU 100%",
      options: [{ value: "重启", description: "Agent 推荐" }, { value: "忽略" }],
    },
    "/workspace/autoloop/cli.ts",
  );
  assert.match(askMsg, /1\. 重启（Agent 推荐）/);
  assert.match(askMsg, /answer --run "r-9" --wait "ask-2"/);

  const doneMsg = formatMobileBridgeMessage(
    { kind: "done", runId: "r-9", ruleName: "巡检", title: "巡检完成", summary: "一切正常" },
    "/workspace/autoloop/cli.ts",
  );
  assert.ok(!doneMsg.includes("answer --run"));
});

test("multi-channel mobileBridge routes rules to isolated concierge threads and store keys", async () => {
  const started: Array<{ project: string; title: string; message: string }> = [];
  const transport: BridgeTransport = {
    async startThread(input) {
      started.push({ project: input.project, title: input.title, message: input.message });
      return { ok: true, threadId: `thread-${started.length}` };
    },
    async sendThread() {
      return { ok: true };
    },
  };

  const multiConfig: AutoLoopConfig = {
    ...bridgeConfig,
    mobileBridge: {
      ...bridgeConfig.mobileBridge!,
      threadTitle: "[AutoLoop 开发]",
      channels: {
        dev: { threadTitle: "[AutoLoop 开发]", storeKey: MOBILE_BRIDGE_THREAD_KEY },
        sns: { threadTitle: "[AutoLoop SNS]", project: "/workspace/shop" },
      },
    },
    rules: {
      ...bridgeConfig.rules,
      sns: {
        ...bridgeConfig.rules.r1!,
        name: "SNS 宣传闭环",
        project: "/workspace/shop",
        bridgeChannel: "sns",
      },
    },
  };

  const h = createWorkflowHarness({
    agentHandler: () => ({ outcome: "done", value: { outcome: "done", summary: "SNS 草案已完成" } }),
    initialStore: { [MOBILE_BRIDGE_THREAD_KEY]: "existing-dev-thread" },
  });

  const outcome = await h.run<LoopRunOutcome>(
    runAutoLoop({
      config: multiConfig,
      ruleKey: "sns",
      runId: "run-sns-1",
      event: { id: "e-sns", source: "owner", type: "sns.manual" },
      runtime: h.runtime,
      bridgeTransport: transport,
    }),
  );

  assert.equal(outcome.status, "done");
  assert.equal(started.length, 1);
  assert.equal(started[0]!.project, "/workspace/shop");
  assert.equal(started[0]!.title, "[AutoLoop SNS]");
  assert.match(started[0]!.message, /【AutoLoop SNS · 任务已完成】/);
  assert.equal(h.storeMap.get(MOBILE_BRIDGE_THREAD_KEY), "existing-dev-thread", "dev concierge must stay untouched");
  assert.equal(h.storeMap.get(`${MOBILE_BRIDGE_THREAD_KEY}/sns`), "thread-1");
});
