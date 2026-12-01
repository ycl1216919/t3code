// Shared types for AutoLoop-for-T3. Erasable TypeScript only so T3's Node loader runs files directly.

export type RuntimeMode = "full-access" | "auto" | "auto-accept-edits" | "approval-required";
export type InteractionMode = "default" | "plan";

export interface AgentModelConfig {
  readonly instanceId: string;
  readonly model: string;
  readonly options?: ReadonlyArray<{ readonly id: string; readonly value: string | boolean }>;
}

export type WorkspaceConfig =
  | { readonly type: "root" }
  | {
      readonly type: "worktree";
      readonly baseRef: string;
      readonly branch?: string;
      readonly startFromOrigin?: boolean;
    };

export interface AgentProfile {
  readonly name: string;
  readonly model?: AgentModelConfig;
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode?: InteractionMode;
  readonly workspace?: WorkspaceConfig;
  readonly timeout?: string;
  readonly quiet?: string;
  readonly environment?: string;
}

export interface LoopRule {
  readonly name: string;
  readonly project: string;
  readonly agent: string;
  readonly prompt: string;
  readonly skill?: string;
  readonly maxHops: number;
  readonly askTimeout: string;
  readonly resumeThread: boolean;
  readonly allowedHandoffs: ReadonlyArray<string>;
  readonly askFirst: ReadonlyArray<string>;
  readonly concurrency?: number;
  readonly tags?: ReadonlyArray<string>;
  readonly bridgeChannel?: string;
}

export interface MobileBridgeChannelConfig {
  readonly threadTitle: string;
  readonly project?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly storeKey?: string;
  readonly notifyOn?: ReadonlyArray<"ask" | "review" | "circuit" | "failed" | "done">;
}

export interface MobileBridgeConfig {
  readonly enabled: boolean;
  readonly project: string;
  readonly threadTitle?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly cliPath?: string;
  readonly storeKey?: string;
  readonly notifyOn?: ReadonlyArray<"ask" | "review" | "circuit" | "failed" | "done">;
  readonly channels?: Readonly<Record<string, MobileBridgeChannelConfig>>;
}

export interface AutoLoopConfig {
  readonly timezone: string;
  readonly contextDir?: string;
  readonly askFirst: ReadonlyArray<string>;
  readonly mobileBridge?: MobileBridgeConfig;
  readonly agents: Readonly<Record<string, AgentProfile>>;
  readonly rules: Readonly<Record<string, LoopRule>>;
}

export interface LoopEventInput {
  readonly id: string;
  readonly source: string;
  readonly type: string;
  readonly subject?: string;
  readonly summary?: string;
  readonly detail?: string;
  readonly link?: string;
  readonly receivedAt?: string;
  readonly initialHop?: number;
}

export interface ReceiptAsk {
  readonly title: string;
  readonly text: string;
  readonly options: ReadonlyArray<string>;
  readonly recommend?: number;
  readonly about?: string;
  readonly kind?: string;
  readonly allowCustom?: boolean;
}

export interface ReceiptLater {
  readonly delayMinutes?: number;
  readonly until?: string;
  readonly about: string;
}

export interface ReceiptHandoff {
  readonly to: string;
  readonly about: string;
  readonly freshThread?: boolean;
}

export interface LoopReceipt {
  readonly outcome: "done" | "nothing" | "ask" | "later" | "handoff";
  readonly summary: string;
  readonly memo?: string;
  readonly ask?: ReceiptAsk;
  readonly later?: ReceiptLater;
  readonly handoff?: ReceiptHandoff;
}

export interface RecordedAnswer {
  readonly hop: number;
  readonly title: string;
  readonly choice: string;
  readonly reason?: string;
  readonly answeredBy?: string;
  readonly answeredAt?: string;
  readonly about?: string;
}

export interface RecordedMemo {
  readonly hop: number;
  readonly agent: string;
  readonly outcome: LoopReceipt["outcome"];
  readonly summary: string;
  readonly memo?: string;
  readonly at: string;
}

export interface TurnContextDocument {
  readonly untrustedDataNotice: string;
  readonly loop: {
    readonly rule: string;
    readonly runId: string;
    readonly lane: string;
    readonly hop: number;
    readonly maxHops: number;
    readonly agent: string;
  };
  readonly askFirst: ReadonlyArray<string>;
  readonly event: {
    readonly id: string;
    readonly source: string;
    readonly type: string;
    readonly subject: string | null;
    readonly summary: string | null;
    readonly detail: string | null;
    readonly link: string | null;
    readonly receivedAt: string;
  };
  readonly answers: ReadonlyArray<RecordedAnswer>;
  readonly timer: { readonly about: string; readonly awakenedAt: string } | null;
  readonly handoff: { readonly from: string; readonly about: string } | null;
  readonly memos: ReadonlyArray<RecordedMemo>;
}

export interface AgentThreadRef {
  readonly threadId: string;
  readonly environment?: string;
}

export interface AskChoiceDef {
  readonly value: string;
  readonly description?: string;
  readonly requireReason?: boolean;
}

export interface AskAnswerValue {
  readonly choice: string;
  readonly reason?: string;
  readonly answeredBy?: string;
  readonly answeredAt?: string;
}

/** Minimal surface of T3 Workflow globals required by the AutoLoop engine. */
export interface T3RuntimeGlobals {
  readonly T3: {
    readonly step: <A>(
      name: string,
      options: { readonly returns: unknown; readonly retry?: unknown },
      code: unknown,
    ) => unknown;
    readonly agent: {
      <A = string>(name: string, options: Record<string, unknown>): unknown;
      readonly try: <A = string>(name: string, options: Record<string, unknown>) => unknown;
    };
    readonly ask: (
      name: string,
      options: {
        readonly title: string;
        readonly choices: ReadonlyArray<string | AskChoiceDef>;
        readonly kind?: string;
        readonly data?: unknown;
        readonly links?: ReadonlyArray<{ readonly label: string; readonly url: string }>;
        readonly timeout?: string;
      },
    ) => unknown;
    readonly sleep: (name: string, duration: string) => unknown;
    readonly within: <A>(pool: string, options: { readonly limit: number }, body: unknown) => unknown;
    readonly title: (text: string) => unknown;
    readonly tags: (values: ReadonlyArray<string>) => unknown;
    readonly subject: (value: unknown) => unknown;
    readonly stop: (reason: string) => unknown;
    readonly skip: (reason: string) => unknown;
    readonly store: {
      readonly entry: <A>(
        key: string,
        schema: unknown,
      ) => {
        readonly get: unknown;
        readonly set: (value: A) => unknown;
        readonly delete: unknown;
      };
    };
  };
  readonly Effect: {
    readonly fn: <Args extends ReadonlyArray<unknown>, A>(
      body: (...args: Args) => Generator<unknown, A, unknown>,
    ) => (...args: Args) => unknown;
    readonly gen: <A>(body: () => Generator<unknown, A, unknown>) => unknown;
    readonly succeed: <A>(value: A) => unknown;
    readonly sync: <A>(fn: () => A) => unknown;
    readonly promise: <A>(fn: () => Promise<A>) => unknown;
  };
  readonly Schema: {
    readonly String: unknown;
    readonly Number: unknown;
    readonly Boolean: unknown;
    readonly Void: unknown;
    readonly Null: unknown;
    readonly Json: unknown;
    readonly Struct: (fields: Record<string, unknown>) => unknown;
    readonly Array: (item: unknown) => unknown;
    readonly Literals: (values: ReadonlyArray<string>) => unknown;
    readonly NullOr: (item: unknown) => unknown;
    readonly optional: (item: unknown) => unknown;
  };
  readonly Option: {
    readonly isNone: (opt: unknown) => boolean;
    readonly isSome: (opt: unknown) => boolean;
    readonly getOrUndefined: <A>(opt: unknown) => A | undefined;
  };
}

export function resolveRuntime(runtime?: T3RuntimeGlobals): T3RuntimeGlobals {
  if (runtime !== undefined) return runtime;
  const g = globalThis as unknown as Partial<T3RuntimeGlobals>;
  if (!g.T3 || !g.Effect || !g.Schema || !g.Option) {
    throw new Error(
      "AutoLoop-for-T3 requires T3 workflow globals (T3, Effect, Schema, Option). Run inside T3 Code workflows or pass a test runtime.",
    );
  }
  return { T3: g.T3, Effect: g.Effect, Schema: g.Schema, Option: g.Option };
}
