// T3 Code Workflow: Declarative AutoLoop Runner (Scheduled + Manual + Handoff + Ask/Later)
// Deploy into ~/.t3/workflows/ via `node autoloop/cli.ts deploy --templates`
// Pause/resume any rule anytime without editing files:
//   t3 workflow store set autoloop/paused/daily-brief true
//   t3 workflow store set autoloop/paused/daily-brief false
import path from "node:path";
import { AUTOLOOP_ASK_KINDS, runAutoLoop } from "./autoloop/loop.ts";
import { loadAutoLoopConfig } from "./autoloop/rules.ts";

declare const T3: any;
declare const Effect: any;
declare const Schema: any;

const { workflow, daily, Tick } = T3;
const RULES_PATH = path.join(import.meta.dirname, "autoloop", "autoloop.rules.json");

const ManualLoopPayload = Schema.Struct({
  rule: Schema.String,
  id: Schema.optional(Schema.String),
  type: Schema.optional(Schema.String),
  subject: Schema.optional(Schema.String),
  summary: Schema.optional(Schema.String),
  detail: Schema.optional(Schema.String),
  link: Schema.optional(Schema.String),
});

const dailyBrief = workflow(
  "autoloop-daily-brief",
  {
    version: 1,
    payload: Tick,
    triggers: [daily("09:00")],
    asks: AUTOLOOP_ASK_KINDS,
    concurrency: 1,
  },
  Effect.fn(function* (tick: { readonly scheduledAt: string }, run: { readonly id: string }) {
    const config = loadAutoLoopConfig(RULES_PATH);
    return yield* runAutoLoop({
      config,
      ruleKey: "daily-brief",
      runId: run.id,
      event: {
        id: `cron:${tick.scheduledAt}`,
        source: "schedule",
        type: "schedule.daily",
        summary: `每日定时巡检（${tick.scheduledAt}）`,
        receivedAt: tick.scheduledAt,
      },
    });
  }),
);

const manualLoop = workflow(
  "autoloop-run",
  {
    version: 1,
    payload: ManualLoopPayload,
    asks: AUTOLOOP_ASK_KINDS,
    concurrency: 3,
  },
  Effect.fn(function* (payload: any, run: { readonly id: string }) {
    const config = loadAutoLoopConfig(RULES_PATH);
    return yield* runAutoLoop({
      config,
      ruleKey: payload.rule,
      runId: run.id,
      event: {
        id: payload.id ?? `manual:${run.id}`,
        source: "owner",
        type: payload.type ?? "task.manual",
        subject: payload.subject,
        summary: payload.summary,
        detail: payload.detail,
        link: payload.link,
      },
    });
  }),
);

export default [dailyBrief, manualLoop];
