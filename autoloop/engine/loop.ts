// Core durable AutoLoop runner on top of T3 Code Workflows.
// Implements: receipt-driven dynamic looping, 8-hop circuit breaker, instruction-data separation,
// zero-token suspend (ask / sleep), per-rule pause switch, lane serialization, and cross-AI handoffs.
import { notifyMobileBridge, type BridgeTransport } from "./mobile-bridge.ts";
import {
  buildReceiptSchema,
  MAX_HOPS,
  resolveLaterDuration,
  sanitizeEventType,
  sanitizeLink,
  sanitizeSubject,
  validateReceiptSemantics,
} from "./protocol.ts";
import { buildContextDocument, buildSafeBrief, defaultContextRoot, writeContextFile } from "./sandbox.ts";
import {
  resolveRuntime,
  type AgentProfile,
  type AgentThreadRef,
  type AskAnswerValue,
  type AskChoiceDef,
  type AutoLoopConfig,
  type LoopEventInput,
  type LoopReceipt,
  type LoopRule,
  type RecordedAnswer,
  type RecordedMemo,
  type T3RuntimeGlobals,
} from "./types.ts";

export const AUTOLOOP_ASK_KINDS = {
  decision: "需要你拍板",
  approval: "高危操作审批",
  review: "代码审查裁决",
  circuit: "循环熔断告警",
} as const;

export interface RunLoopOptions {
  readonly config: AutoLoopConfig;
  readonly ruleKey: string;
  readonly event: LoopEventInput;
  readonly runId: string;
  readonly runtime?: T3RuntimeGlobals;
  /** Disable `within` lane serialization (e.g. when caller already holds a lane lock). */
  readonly serializeLane?: boolean;
  /** Override context directory (primarily for tests). */
  readonly contextRoot?: string;
  /** Override mobile bridge transport (primarily for tests). */
  readonly bridgeTransport?: BridgeTransport;
}

export interface LoopRunOutcome {
  readonly status: "done" | "nothing" | "paused" | "circuit_tripped" | "timed_out" | "stopped";
  readonly rule: string;
  readonly lane: string;
  readonly hops: number;
  readonly summary: string;
  readonly lastAgent: string;
  readonly threads: Readonly<Record<string, string>>;
  readonly memos: ReadonlyArray<RecordedMemo>;
}

export function pauseStoreKey(ruleKey: string): string {
  return `autoloop/paused/${ruleKey}`;
}

function buildAskChoices(receiptAsk: NonNullable<LoopReceipt["ask"]>): AskChoiceDef[] {
  const choices: AskChoiceDef[] = receiptAsk.options.map((opt, idx) => ({
    value: opt,
    ...(receiptAsk.recommend === idx ? { description: "Agent 推荐" } : {}),
  }));
  if (receiptAsk.allowCustom !== false && !choices.some((c) => c.value === "自定义指令")) {
    choices.push({
      value: "自定义指令",
      description: "输入你自己的处理指示",
      requireReason: true,
    });
  }
  return choices;
}

function buildAgentCallOptions(input: {
  readonly rule: LoopRule;
  readonly profile: AgentProfile;
  readonly agentKey: string;
  readonly brief: string;
  readonly receiptSchema: unknown;
  readonly existingThread: AgentThreadRef | undefined;
  readonly forceFresh: boolean;
  readonly subject: string | null;
}): Record<string, unknown> {
  const { rule, profile, brief, receiptSchema, existingThread, forceFresh, subject } = input;
  const shouldContinue = rule.resumeThread && existingThread !== undefined && !forceFresh;
  if (shouldContinue) {
    return {
      thread: existingThread,
      brief,
      returns: receiptSchema,
      ...(profile.timeout ? { timeout: profile.timeout } : {}),
      ...(profile.quiet ? { quiet: profile.quiet } : {}),
    };
  }
  const titleSuffix = subject ? ` · ${subject}` : "";
  return {
    project: rule.project,
    brief,
    returns: receiptSchema,
    title: `[AutoLoop] ${rule.name}${titleSuffix} (${profile.name})`,
    runtimeMode: profile.runtimeMode,
    ...(profile.model ? { model: profile.model } : {}),
    ...(profile.workspace ? { workspace: profile.workspace } : {}),
    ...(profile.interactionMode ? { interactionMode: profile.interactionMode } : {}),
    ...(profile.environment ? { environment: profile.environment } : {}),
    ...(profile.timeout ? { timeout: profile.timeout } : {}),
    ...(profile.quiet ? { quiet: profile.quiet } : {}),
  };
}

/**
 * Runs a full AutoLoop durable cycle inside a T3 Workflow body.
 * Returns an Effect value compatible with `yield* runAutoLoop(...)`.
 */
export function runAutoLoop(options: RunLoopOptions): unknown {
  const rt = resolveRuntime(options.runtime);
  const { T3, Effect, Schema, Option } = rt;

  const rule = options.config.rules[options.ruleKey];
  if (!rule) {
    throw new Error(`未找到 AutoLoop 规则：${options.ruleKey}`);
  }
  const safeType = sanitizeEventType(options.event.type);
  const safeSubject = sanitizeSubject(options.event.subject);
  const safeLink = sanitizeLink(options.event.link);
  const lane = safeSubject ? `${options.ruleKey}:${safeSubject}` : options.ruleKey;
  const contextRoot = options.contextRoot ?? options.config.contextDir ?? defaultContextRoot();
  const receiptSchema = buildReceiptSchema(rt);

  const executeBody = Effect.gen(function* () {
    const titleBase = safeSubject ? `${rule.name} · ${safeSubject}` : rule.name;
    yield* T3.title(titleBase);
    yield* T3.tags(["autoloop", options.ruleKey, ...(rule.tags ?? [])]);
    if (safeLink) yield* T3.subject(safeLink);

    const pausedEntry = T3.store.entry<boolean>(pauseStoreKey(options.ruleKey), Schema.Boolean);
    const threadsByAgent: Record<string, AgentThreadRef> = {};
    const answers: RecordedAnswer[] = [];
    const memos: RecordedMemo[] = [];

    let currentAgentKey = rule.agent;
    let forceFreshNext = false;
    let hop = Math.max(0, Math.floor(options.event.initialHop ?? 0));
    let pendingTimer: { readonly about: string; readonly awakenedAt: string } | null = null;
    let pendingHandoff: { readonly from: string; readonly about: string } | null = null;
    let turnIndex = 0;

    const maxHops = Math.min(MAX_HOPS, rule.maxHops);

    const threadIdSummary = (): Record<string, string> =>
      Object.fromEntries(Object.entries(threadsByAgent).map(([k, v]) => [k, v.threadId]));

    while (true) {
      turnIndex += 1;

      const isPaused = (yield* T3.step(
        `pause-check-${turnIndex}`,
        { returns: Schema.Boolean },
        Effect.gen(function* () {
          const val = yield* pausedEntry.get;
          return Option.getOrUndefined<boolean>(val) === true;
        }),
      )) as boolean;

      if (isPaused) {
        const reason = `规则「${rule.name}」已暂停（通过 store 键 ${pauseStoreKey(options.ruleKey)} 控制）`;
        yield* T3.stop(reason);
        return {
          status: "paused",
          rule: options.ruleKey,
          lane,
          hops: hop,
          summary: reason,
          lastAgent: currentAgentKey,
          threads: threadIdSummary(),
          memos,
        } satisfies LoopRunOutcome;
      }

      if (hop >= maxHops) {
        const trippedMsg = `规则「${rule.name}」达到跳数上限（${hop}/${maxHops} 跳），已触发熔断以防无限循环。`;
        const waitName = `circuit-breaker-${turnIndex}`;
        const choices = [{ value: "确认停止", description: "保留现场线程，停止自动循环" }];
        yield* notifyMobileBridge({
          stepName: `notify-circuit-${turnIndex}`,
          bridge: options.config.mobileBridge,
          rt,
          transport: options.bridgeTransport,
          notice: {
            kind: "circuit",
            runId: options.runId,
            waitName,
            ruleName: rule.name,
            title: `${titleBase} 已达 ${maxHops} 跳上限`,
            summary: trippedMsg,
            options: choices,
            subject: safeSubject,
            link: safeLink,
          },
        });
        yield* T3.ask(waitName, {
          kind: "circuit",
          title: `[熔断] ${titleBase} 已达 ${maxHops} 跳上限`,
          choices,
          data: {
            rule: options.ruleKey,
            lane,
            hops: hop,
            maxHops,
            lastAgent: currentAgentKey,
            memos: memos.slice(-5),
          },
          timeout: rule.askTimeout,
        });
        return {
          status: "circuit_tripped",
          rule: options.ruleKey,
          lane,
          hops: hop,
          summary: trippedMsg,
          lastAgent: currentAgentKey,
          threads: threadIdSummary(),
          memos,
        } satisfies LoopRunOutcome;
      }

      const profile = options.config.agents[currentAgentKey];
      if (!profile) {
        const errMsg = `规则「${rule.name}」引用了未登记的 Agent：${currentAgentKey}`;
        yield* notifyMobileBridge({
          stepName: `notify-missing-agent-${turnIndex}`,
          bridge: options.config.mobileBridge,
          rt,
          transport: options.bridgeTransport,
          notice: {
            kind: "failed",
            runId: options.runId,
            ruleName: rule.name,
            title: `${titleBase} 配置错误`,
            summary: errMsg,
            subject: safeSubject,
            link: safeLink,
          },
        });
        yield* T3.stop(errMsg);
        return {
          status: "stopped",
          rule: options.ruleKey,
          lane,
          hops: hop,
          summary: errMsg,
          lastAgent: currentAgentKey,
          threads: threadIdSummary(),
          memos,
        } satisfies LoopRunOutcome;
      }

      const nextHop = hop + 1;
      const prepared = (yield* T3.step(
        `prepare-${turnIndex}`,
        {
          returns: Schema.Struct({
            contextFile: Schema.String,
            preparedAt: Schema.String,
            error: Schema.optional(Schema.String),
          }),
        },
        Effect.sync(() => {
          const preparedAt = new Date().toISOString();
          try {
            const doc = buildContextDocument({
              rule,
              runId: options.runId,
              lane,
              hop: nextHop,
              agent: currentAgentKey,
              event: options.event,
              answers,
              timer: pendingTimer,
              handoff: pendingHandoff,
              memos,
              nowIso: preparedAt,
            });
            const contextFile = writeContextFile(doc, contextRoot);
            return { contextFile, preparedAt };
          } catch (err) {
            return {
              contextFile: "",
              preparedAt,
              error: err instanceof Error ? err.message : String(err),
            };
          }
        }),
      )) as { readonly contextFile: string; readonly preparedAt: string; readonly error?: string };

      if (prepared.error) {
        const errMsg = `写入第 ${nextHop} 跳资料文件失败：${prepared.error}`;
        yield* notifyMobileBridge({
          stepName: `notify-prepare-failed-${turnIndex}`,
          bridge: options.config.mobileBridge,
          rt,
          transport: options.bridgeTransport,
          notice: {
            kind: "failed",
            runId: options.runId,
            ruleName: rule.name,
            title: `${titleBase} 准备阶段出错`,
            summary: errMsg,
            subject: safeSubject,
            link: safeLink,
          },
        });
        yield* T3.stop(errMsg);
        return {
          status: "stopped",
          rule: options.ruleKey,
          lane,
          hops: hop,
          summary: errMsg,
          lastAgent: currentAgentKey,
          threads: threadIdSummary(),
          memos,
        } satisfies LoopRunOutcome;
      }

      const brief = buildSafeBrief({
        rule,
        agentName: profile.name,
        hop: nextHop,
        contextFile: prepared.contextFile,
        safeType,
        safeSubject,
        safeLink,
        hasAnswer: answers.length > 0 && pendingTimer === null && pendingHandoff === null,
        hasTimer: pendingTimer !== null,
        handoffFrom: pendingHandoff?.from ?? null,
      });

      const agentCall = buildAgentCallOptions({
        rule,
        profile,
        agentKey: currentAgentKey,
        brief,
        receiptSchema,
        existingThread: threadsByAgent[currentAgentKey],
        forceFresh: forceFreshNext,
        subject: safeSubject,
      });

      const agentOutcome = (yield* T3.agent.try<LoopReceipt>(`turn-${turnIndex}`, agentCall)) as
        | { readonly outcome: "done"; readonly value: LoopReceipt; readonly thread: AgentThreadRef }
        | { readonly outcome: "failed"; readonly reason: string; readonly thread?: AgentThreadRef };

      hop = nextHop;
      pendingTimer = null;
      pendingHandoff = null;
      forceFreshNext = false;

      if (agentOutcome.thread) {
        threadsByAgent[currentAgentKey] = agentOutcome.thread;
      }

      if (agentOutcome.outcome === "failed") {
        const waitName = `turn-failed-${turnIndex}`;
        const failChoices = [
          { value: "重试本轮", description: "在原线程重试当前 Agent" },
          { value: "新开线程重试", description: "开启干净会话重试当前 Agent" },
          { value: "停止任务", description: "结束本轮循环，保留现场" },
        ];
        yield* notifyMobileBridge({
          stepName: `notify-failed-${turnIndex}`,
          bridge: options.config.mobileBridge,
          rt,
          transport: options.bridgeTransport,
          notice: {
            kind: "failed",
            runId: options.runId,
            waitName,
            ruleName: rule.name,
            title: `${titleBase} 第 ${hop} 跳出错`,
            summary: agentOutcome.reason,
            options: failChoices,
            subject: safeSubject,
            link: safeLink,
          },
        });
        const failDecision = yield* T3.ask(waitName, {
          kind: "decision",
          title: `[执行失败] ${titleBase} 第 ${hop} 跳出错`,
          choices: failChoices,
          data: {
            rule: options.ruleKey,
            agent: currentAgentKey,
            hop,
            reason: agentOutcome.reason,
          },
          timeout: rule.askTimeout,
        });
        if (Option.isNone(failDecision)) {
          const timeoutMsg = `第 ${hop} 跳失败且等待拍板超时：${agentOutcome.reason}`;
          yield* notifyMobileBridge({
            stepName: `notify-failed-timeout-${turnIndex}`,
            bridge: options.config.mobileBridge,
            rt,
            transport: options.bridgeTransport,
            notice: {
              kind: "failed",
              runId: options.runId,
              ruleName: rule.name,
              title: `${titleBase} 失败等待超时`,
              summary: timeoutMsg,
              subject: safeSubject,
              link: safeLink,
            },
          });
          yield* T3.stop(timeoutMsg);
          return {
            status: "timed_out",
            rule: options.ruleKey,
            lane,
            hops: hop,
            summary: agentOutcome.reason,
            lastAgent: currentAgentKey,
            threads: threadIdSummary(),
            memos,
          } satisfies LoopRunOutcome;
        }
        const picked = Option.getOrUndefined<AskAnswerValue>(failDecision)!;
        if (picked.choice === "停止任务") {
          yield* T3.stop(`用户决定在失败后停止：${agentOutcome.reason}`);
          return {
            status: "stopped",
            rule: options.ruleKey,
            lane,
            hops: hop,
            summary: agentOutcome.reason,
            lastAgent: currentAgentKey,
            threads: threadIdSummary(),
            memos,
          } satisfies LoopRunOutcome;
        }
        forceFreshNext = picked.choice === "新开线程重试";
        answers.push({
          hop,
          title: "执行失败恢复",
          choice: picked.choice,
          reason: picked.reason,
          answeredBy: picked.answeredBy,
          answeredAt: picked.answeredAt,
        });
        continue;
      }

      const receipt = agentOutcome.value;
      const semanticError = validateReceiptSemantics(receipt, rule.allowedHandoffs);
      if (semanticError !== null) {
        const waitName = `receipt-rejected-${turnIndex}`;
        const rejectChoices = [{ value: "确认停止", description: "拒绝执行该回执并终止循环" }];
        yield* notifyMobileBridge({
          stepName: `notify-rejected-${turnIndex}`,
          bridge: options.config.mobileBridge,
          rt,
          transport: options.bridgeTransport,
          notice: {
            kind: "circuit",
            runId: options.runId,
            waitName,
            ruleName: rule.name,
            title: `${titleBase} 第 ${hop} 跳回执被拒`,
            summary: semanticError,
            options: rejectChoices,
            subject: safeSubject,
            link: safeLink,
          },
        });
        yield* T3.ask(waitName, {
          kind: "circuit",
          title: `[回执被拒] ${titleBase} 第 ${hop} 跳越权或回执不完整`,
          choices: rejectChoices,
          data: {
            rule: options.ruleKey,
            agent: currentAgentKey,
            hop,
            problem: semanticError,
            receipt,
          },
          timeout: rule.askTimeout,
        });
        return {
          status: "stopped",
          rule: options.ruleKey,
          lane,
          hops: hop,
          summary: semanticError,
          lastAgent: currentAgentKey,
          threads: threadIdSummary(),
          memos,
        } satisfies LoopRunOutcome;
      }

      memos.push({
        hop,
        agent: currentAgentKey,
        outcome: receipt.outcome,
        summary: receipt.summary,
        ...(receipt.memo ? { memo: receipt.memo } : {}),
        at: prepared.preparedAt,
      });

      if (receipt.outcome === "done" || receipt.outcome === "nothing") {
        if (receipt.outcome === "done") {
          yield* notifyMobileBridge({
            stepName: `notify-done-${turnIndex}`,
            bridge: options.config.mobileBridge,
            rt,
            transport: options.bridgeTransport,
            notice: {
              kind: "done",
              runId: options.runId,
              ruleName: rule.name,
              title: `${titleBase} 已完成`,
              summary: receipt.summary,
              ...(receipt.memo ? { detail: receipt.memo.slice(0, 400) } : {}),
              subject: safeSubject,
              link: safeLink,
            },
          });
        }
        return {
          status: receipt.outcome,
          rule: options.ruleKey,
          lane,
          hops: hop,
          summary: receipt.summary,
          lastAgent: currentAgentKey,
          threads: threadIdSummary(),
          memos,
        } satisfies LoopRunOutcome;
      }

      if (receipt.outcome === "ask") {
        const askReq = receipt.ask!;
        const askKind =
          askReq.kind && askReq.kind in AUTOLOOP_ASK_KINDS ? askReq.kind : "decision";
        const waitName = `ask-${turnIndex}`;
        const askChoices = buildAskChoices(askReq);
        yield* notifyMobileBridge({
          stepName: `notify-ask-${turnIndex}`,
          bridge: options.config.mobileBridge,
          rt,
          transport: options.bridgeTransport,
          notice: {
            kind: "ask",
            runId: options.runId,
            waitName,
            ruleName: rule.name,
            title: askReq.title,
            summary: receipt.summary,
            detail: askReq.text,
            options: askChoices,
            subject: safeSubject,
            link: safeLink,
          },
        });
        const answerOpt = yield* T3.ask(waitName, {
          kind: askKind,
          title: `[${rule.name}] ${askReq.title}`,
          choices: askChoices,
          data: {
            rule: options.ruleKey,
            lane,
            hop,
            agent: profile.name,
            summary: receipt.summary,
            text: askReq.text,
            ...(askReq.about ? { about: askReq.about } : {}),
          },
          ...(safeLink ? { links: [{ label: "查看关联对象", url: safeLink }] } : {}),
          timeout: rule.askTimeout,
        });
        if (Option.isNone(answerOpt)) {
          const timeoutMsg = `等待本人拍板超时或已撤回：${askReq.title}`;
          yield* notifyMobileBridge({
            stepName: `notify-ask-timeout-${turnIndex}`,
            bridge: options.config.mobileBridge,
            rt,
            transport: options.bridgeTransport,
            notice: {
              kind: "failed",
              runId: options.runId,
              ruleName: rule.name,
              title: `${titleBase} 拍板等待超时`,
              summary: timeoutMsg,
              subject: safeSubject,
              link: safeLink,
            },
          });
          yield* T3.stop(timeoutMsg);
          return {
            status: "timed_out",
            rule: options.ruleKey,
            lane,
            hops: hop,
            summary: `等待拍板超时：${askReq.title}`,
            lastAgent: currentAgentKey,
            threads: threadIdSummary(),
            memos,
          } satisfies LoopRunOutcome;
        }
        const ans = Option.getOrUndefined<AskAnswerValue>(answerOpt)!;
        answers.push({
          hop,
          title: askReq.title,
          choice: ans.choice,
          ...(ans.reason ? { reason: ans.reason } : {}),
          ...(ans.answeredBy ? { answeredBy: ans.answeredBy } : {}),
          ...(ans.answeredAt ? { answeredAt: ans.answeredAt } : {}),
          ...(askReq.about ? { about: askReq.about } : {}),
        });
        continue;
      }

      if (receipt.outcome === "later") {
        const laterReq = receipt.later!;
        const sleepPlan = (yield* T3.step(
          `later-calc-${turnIndex}`,
          {
            returns: Schema.Struct({
              duration: Schema.String,
              awakenedAt: Schema.String,
              error: Schema.optional(Schema.String),
            }),
          },
          Effect.sync(() => {
            const nowMs = Date.now();
            const resolved = resolveLaterDuration(laterReq, nowMs);
            if ("error" in resolved) {
              return { duration: "", awakenedAt: "", error: resolved.error };
            }
            return {
              duration: resolved.duration,
              awakenedAt: new Date(nowMs + resolved.minutes * 60_000).toISOString(),
            };
          }),
        )) as { readonly duration: string; readonly awakenedAt: string; readonly error?: string };

        if (sleepPlan.error) {
          const errMsg = `第 ${hop} 跳预约等待参数无效：${sleepPlan.error}`;
          yield* notifyMobileBridge({
            stepName: `notify-later-failed-${turnIndex}`,
            bridge: options.config.mobileBridge,
            rt,
            transport: options.bridgeTransport,
            notice: {
              kind: "failed",
              runId: options.runId,
              ruleName: rule.name,
              title: `${titleBase} 预约等待失败`,
              summary: errMsg,
              subject: safeSubject,
              link: safeLink,
            },
          });
          yield* T3.stop(errMsg);
          return {
            status: "stopped",
            rule: options.ruleKey,
            lane,
            hops: hop,
            summary: errMsg,
            lastAgent: currentAgentKey,
            threads: threadIdSummary(),
            memos,
          } satisfies LoopRunOutcome;
        }

        yield* T3.sleep(`later-sleep-${turnIndex}`, sleepPlan.duration);
        pendingTimer = { about: laterReq.about, awakenedAt: sleepPlan.awakenedAt };
        continue;
      }

      if (receipt.outcome === "handoff") {
        const handoffReq = receipt.handoff!;
        pendingHandoff = { from: currentAgentKey, about: handoffReq.about };
        currentAgentKey = handoffReq.to;
        forceFreshNext = handoffReq.freshThread === true;
        continue;
      }
    }
  });

  if (options.serializeLane === false) {
    return executeBody;
  }
  return T3.within(`autoloop-lane:${lane}`, { limit: 1 }, executeBody);
}
