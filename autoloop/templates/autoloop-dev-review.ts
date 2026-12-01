// T3 Code Workflow: Cross-AI Implement <-> Independent Review Loop
// Deploy into ~/.t3/workflows/ via `node autoloop/cli.ts deploy --templates`
// Compatible 100% with App Store official T3 Code iPhone App (Workflows + Needs You + Threads).
import path from "node:path";
import { AUTOLOOP_ASK_KINDS } from "./autoloop/loop.ts";
import { resolveMobileBridge } from "./autoloop/mobile-bridge.ts";
import { runDevReviewLoop } from "./autoloop/review-loop.ts";
import { loadAutoLoopConfig } from "./autoloop/rules.ts";

declare const T3: any;
declare const Effect: any;
declare const Schema: any;

const { workflow } = T3;
const RULES_PATH = path.join(import.meta.dirname, "autoloop", "autoloop.rules.json");

const DevReviewPayload = Schema.Struct({
  rule: Schema.optional(Schema.String),
  taskTitle: Schema.String,
  taskDetail: Schema.String,
  subject: Schema.optional(Schema.String),
  link: Schema.optional(Schema.String),
  baseRef: Schema.optional(Schema.String),
  implementer: Schema.optional(Schema.String),
  reviewer: Schema.optional(Schema.String),
});

export default workflow(
  "autoloop-dev-review",
  {
    version: 1,
    payload: DevReviewPayload,
    asks: AUTOLOOP_ASK_KINDS,
    concurrency: 2,
  },
  Effect.fn(function* (payload: any, run: { readonly id: string }) {
    const config = loadAutoLoopConfig(RULES_PATH);
    const ruleKey = payload.rule ?? "task-loop";
    const rule = config.rules[ruleKey];
    if (!rule) throw new Error(`autoloop.rules.json 中未定义规则：${ruleKey}`);

    const implKey = payload.implementer ?? rule.agent;
    const revKey = payload.reviewer ?? "claude-reviewer";
    const implementer = config.agents[implKey];
    const reviewer = config.agents[revKey];
    if (!implementer) throw new Error(`未登记的实现者 Agent：${implKey}`);
    if (!reviewer) throw new Error(`未登记的审查者 Agent：${revKey}`);

    return yield* runDevReviewLoop({
      project: rule.project,
      runId: run.id,
      taskTitle: payload.taskTitle,
      taskDetail: payload.taskDetail,
      subject: payload.subject,
      link: payload.link,
      baseRef: payload.baseRef,
      implementer,
      reviewer,
      maxBlockingRounds: 2,
      askTimeout: rule.askTimeout,
      contextRoot: config.contextDir,
      mobileBridge: resolveMobileBridge(config.mobileBridge, rule.bridgeChannel),
    });
  }),
);
