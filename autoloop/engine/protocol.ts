// AutoLoop-for-T3 protocol constants, validation, receipt schema, and safe duration calculation.
import type { LoopReceipt, ReceiptLater, T3RuntimeGlobals } from "./types.ts";

export const MAX_HOPS = 8;
export const MIN_SLEEP_MINUTES = 1;
export const MAX_SLEEP_MINUTES = 7 * 24 * 60; // 7 days
export const DEFAULT_ASK_TIMEOUT = "7 days";
export const MAX_MEMO_CHARS = 4000;
export const MAX_DETAIL_CHARS = 4000;
export const MAX_SUMMARY_CHARS = 200;
export const MAX_MEMOS_KEPT = 20;

export const DEFAULT_ASK_FIRST: ReadonlyArray<string> = [
  "删数据",
  "停服",
  "花钱",
  "对外发消息",
  "改产品方向",
  "新建或轮换密钥",
  "修改权限",
];

// Matches AutoLoop's strict prompt-safe identifier allowlist so untrusted text cannot smuggle instructions.
const SAFE_SUBJECT = /^[A-Za-z0-9#._:/@-]{1,100}$/;
const SAFE_EVENT_TYPE = /^[a-z][a-z0-9_.-]{0,63}$/;
const SAFE_LINK = /^https?:\/\/[\x21-\x7e]{1,490}$/;

export function sanitizeSubject(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return SAFE_SUBJECT.test(trimmed) ? trimmed : null;
}

export function sanitizeEventType(value: string): string {
  const trimmed = value.trim();
  if (!SAFE_EVENT_TYPE.test(trimmed)) {
    throw new Error(`非法事件类型：${value}（仅允许小写字母、数字和 _ . -，最多 64 字符）`);
  }
  return trimmed;
}

export function sanitizeLink(value: string | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!SAFE_LINK.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

export function clampText(value: string | undefined, maxChars: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const points = [...trimmed];
  return points.length <= maxChars ? trimmed : `${points.slice(0, maxChars - 1).join("")}…`;
}

/**
 * Computes a T3 `sleep()` duration string from `ReceiptLater`.
 * Rejects unparseable or past timestamps gracefully by clamping to [1 minute, 7 days].
 */
export function resolveLaterDuration(
  later: ReceiptLater,
  nowMs: number = Date.now(),
): { readonly duration: string; readonly minutes: number; readonly clamped: boolean } | { readonly error: string } {
  let rawMinutes: number | null = null;
  if (typeof later.delayMinutes === "number" && Number.isFinite(later.delayMinutes)) {
    rawMinutes = Math.ceil(later.delayMinutes);
  } else if (typeof later.until === "string" && later.until.trim() !== "") {
    const target = Date.parse(later.until);
    if (!Number.isFinite(target)) {
      return { error: `later.until 不是有效 ISO 时间：${later.until}` };
    }
    rawMinutes = Math.ceil((target - nowMs) / 60_000);
  } else {
    return { error: "later 必须提供 delayMinutes 或 until" };
  }

  const minutes = Math.min(MAX_SLEEP_MINUTES, Math.max(MIN_SLEEP_MINUTES, rawMinutes));
  return {
    duration: `${minutes} minutes`,
    minutes,
    clamped: minutes !== rawMinutes,
  };
}

/** Validates semantic consistency of a LoopReceipt beyond JSON Schema shape. */
export function validateReceiptSemantics(
  receipt: LoopReceipt,
  allowedHandoffs: ReadonlyArray<string>,
): string | null {
  if (!receipt.summary.trim()) return "回执缺少 summary";
  if (receipt.outcome === "ask") {
    if (!receipt.ask) return "outcome 为 ask 时必须提供 ask 对象";
    if (!receipt.ask.title.trim()) return "ask.title 不能为空";
    if (!Array.isArray(receipt.ask.options) || receipt.ask.options.length < 1) {
      return "ask.options 至少包含 1 个选项";
    }
  }
  if (receipt.outcome === "later") {
    if (!receipt.later) return "outcome 为 later 时必须提供 later 对象";
    if (!receipt.later.about.trim()) return "later.about 不能为空";
    const resolved = resolveLaterDuration(receipt.later);
    if ("error" in resolved) return resolved.error;
  }
  if (receipt.outcome === "handoff") {
    if (!receipt.handoff) return "outcome 为 handoff 时必须提供 handoff 对象";
    if (!receipt.handoff.to.trim()) return "handoff.to 不能为空";
    if (!allowedHandoffs.includes(receipt.handoff.to)) {
      return `规则禁止交接给未授权的 Agent：${receipt.handoff.to}（允许：${allowedHandoffs.join("、") || "无"}）`;
    }
  }
  return null;
}

/** Builds the Effect v4 Schema passed to `T3.agent(..., { returns })` using the active runtime's Schema global. */
export function buildReceiptSchema(rt: T3RuntimeGlobals): unknown {
  const { Schema } = rt;
  return Schema.Struct({
    outcome: Schema.Literals(["done", "nothing", "ask", "later", "handoff"]),
    summary: Schema.String,
    memo: Schema.optional(Schema.String),
    ask: Schema.optional(
      Schema.Struct({
        title: Schema.String,
        text: Schema.String,
        options: Schema.Array(Schema.String),
        recommend: Schema.optional(Schema.Number),
        about: Schema.optional(Schema.String),
        kind: Schema.optional(Schema.String),
        allowCustom: Schema.optional(Schema.Boolean),
      }),
    ),
    later: Schema.optional(
      Schema.Struct({
        delayMinutes: Schema.optional(Schema.Number),
        until: Schema.optional(Schema.String),
        about: Schema.String,
      }),
    ),
    handoff: Schema.optional(
      Schema.Struct({
        to: Schema.String,
        about: Schema.String,
        freshThread: Schema.optional(Schema.Boolean),
      }),
    ),
  });
}
