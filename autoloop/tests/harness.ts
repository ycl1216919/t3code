// In-memory T3 Workflow runtime harness for deterministic unit testing.
// Enforces real T3 Workflow constraints: unique step names, reserved prefixes,
// new-thread options rejected alongside `thread`, and durable store/ask/sleep recording.
import type { AskAnswerValue, AskChoiceDef, T3RuntimeGlobals } from "../engine/types.ts";

const NEW_THREAD_OPTIONS = [
  "project",
  "environment",
  "model",
  "title",
  "workspace",
  "runtimeMode",
  "interactionMode",
];

const EFFECT_BRAND = Symbol("FakeEffect");

interface FakeEffect<A = unknown> {
  readonly [EFFECT_BRAND]: true;
  readonly exec: () => Promise<A>;
  [Symbol.iterator](): Iterator<FakeEffect<A>, A, A>;
}

function makeEffect<A>(exec: () => Promise<A>): FakeEffect<A> {
  const eff: FakeEffect<A> = {
    [EFFECT_BRAND]: true,
    exec,
    [Symbol.iterator]() {
      let yielded = false;
      return {
        next(value?: A) {
          if (!yielded) {
            yielded = true;
            return { done: false, value: eff };
          }
          return { done: true, value: value as A };
        },
      };
    },
  };
  return eff;
}

function isFakeEffect(value: unknown): value is FakeEffect {
  return typeof value === "object" && value !== null && EFFECT_BRAND in value;
}

export interface RecordedAgentCall {
  readonly name: string;
  readonly options: Record<string, unknown>;
}

export interface RecordedAskCall {
  readonly name: string;
  readonly title: string;
  readonly choices: ReadonlyArray<string | AskChoiceDef>;
  readonly kind?: string;
  readonly data?: unknown;
  readonly timeout?: string;
}

export interface HarnessConfig {
  readonly agentHandler: (
    call: RecordedAgentCall,
    index: number,
  ) =>
    | { readonly outcome: "done"; readonly value: unknown; readonly threadId?: string }
    | { readonly outcome: "failed"; readonly reason: string; readonly threadId?: string };
  readonly askHandler?: (
    call: RecordedAskCall,
    index: number,
  ) => AskAnswerValue | null;
  readonly initialStore?: Readonly<Record<string, unknown>>;
}

export interface HarnessState {
  readonly runtime: T3RuntimeGlobals;
  readonly run: <A>(effect: unknown) => Promise<A>;
  readonly steps: string[];
  readonly agentCalls: RecordedAgentCall[];
  readonly askCalls: RecordedAskCall[];
  readonly sleeps: Array<{ readonly name: string; readonly duration: string }>;
  readonly pools: Array<{ readonly pool: string; readonly limit: number }>;
  readonly stops: string[];
  readonly titles: string[];
  readonly tags: Array<ReadonlyArray<string>>;
  readonly storeMap: Map<string, unknown>;
}

export function createWorkflowHarness(config: HarnessConfig): HarnessState {
  const usedNames = new Set<string>();
  const steps: string[] = [];
  const agentCalls: RecordedAgentCall[] = [];
  const askCalls: RecordedAskCall[] = [];
  const sleeps: Array<{ readonly name: string; readonly duration: string }> = [];
  const pools: Array<{ readonly pool: string; readonly limit: number }> = [];
  const stops: string[] = [];
  const titles: string[] = [];
  const tags: Array<ReadonlyArray<string>> = [];
  const storeMap = new Map<string, unknown>(Object.entries(config.initialStore ?? {}));
  let threadCounter = 0;

  const claimName = (name: string) => {
    if (name === "onEnd") throw new Error(`Reserved step name: ${name}`);
    if (name.startsWith("@pool:")) throw new Error(`Reserved pool step prefix: ${name}`);
    if (usedNames.has(name)) {
      throw new Error(`Duplicate step name in workflow run: "${name}"`);
    }
    usedNames.add(name);
    steps.push(name);
  };

  const runEffect = async (eff: unknown): Promise<unknown> => {
    if (isFakeEffect(eff)) {
      return await eff.exec();
    }
    return eff;
  };

  const Option = {
    isNone: (opt: unknown) =>
      typeof opt === "object" && opt !== null && (opt as { _tag?: string })._tag === "None",
    isSome: (opt: unknown) =>
      typeof opt === "object" && opt !== null && (opt as { _tag?: string })._tag === "Some",
    getOrUndefined: <A>(opt: unknown): A | undefined =>
      Option.isSome(opt) ? (opt as { value: A }).value : undefined,
  };
  const some = <A>(value: A) => ({ _tag: "Some", value });
  const none = () => ({ _tag: "None" });

  const Effect = {
    succeed: <A>(value: A): FakeEffect<A> => makeEffect(async () => value),
    sync: <A>(fn: () => A): FakeEffect<A> => makeEffect(async () => fn()),
    promise: <A>(fn: () => Promise<A>): FakeEffect<A> => makeEffect(() => fn()),
    gen: <A>(body: () => Generator<unknown, A, unknown>): FakeEffect<A> =>
      makeEffect(async () => {
        const iter = body();
        let next = iter.next();
        while (!next.done) {
          const val = await runEffect(next.value);
          next = iter.next(val);
        }
        return next.value;
      }),
    fn:
      <Args extends ReadonlyArray<unknown>, A>(
        body: (...args: Args) => Generator<unknown, A, unknown>,
      ) =>
      (...args: Args): FakeEffect<A> =>
        Effect.gen(() => body(...args)),
  };

  const Schema = {
    String: { kind: "string" },
    Number: { kind: "number" },
    Boolean: { kind: "boolean" },
    Void: { kind: "void" },
    Null: { kind: "null" },
    Json: { kind: "json" },
    Struct: (fields: Record<string, unknown>) => ({ kind: "struct", fields }),
    Array: (item: unknown) => ({ kind: "array", item }),
    Literals: (values: ReadonlyArray<string>) => ({ kind: "literals", values }),
    NullOr: (item: unknown) => ({ kind: "nullOr", item }),
    optional: (item: unknown) => ({ kind: "optional", item }),
  };

  const invokeAgent = (name: string, options: Record<string, unknown>, returnFailure: boolean): FakeEffect =>
    makeEffect(async () => {
      claimName(name);
      if (options.thread !== undefined) {
        const illegal = NEW_THREAD_OPTIONS.filter((key) => options[key] !== undefined);
        if (illegal.length > 0) {
          throw new Error(
            `agent("${name}") continues thread and cannot pass ${illegal.join(", ")}`,
          );
        }
      }
      const call: RecordedAgentCall = { name, options };
      const idx = agentCalls.length;
      agentCalls.push(call);
      const res = config.agentHandler(call, idx);
      const existingThread = options.thread as { threadId: string } | undefined;
      const threadId =
        res.threadId ?? existingThread?.threadId ?? `thread-${++threadCounter}`;
      if (res.outcome === "failed") {
        if (!returnFailure) throw new Error(`Agent step "${name}" failed: ${res.reason}`);
        return { outcome: "failed", reason: res.reason, thread: { threadId } };
      }
      if (returnFailure) {
        return { outcome: "done", value: res.value, thread: { threadId } };
      }
      return { value: res.value, thread: { threadId } };
    });

  const agentFn = Object.assign(
    <A = string>(name: string, options: Record<string, unknown>) => invokeAgent(name, options, false) as unknown as A,
    {
      try: <A = string>(name: string, options: Record<string, unknown>) =>
        invokeAgent(name, options, true) as unknown as A,
    },
  );

  const T3: T3RuntimeGlobals["T3"] = {
    step: (name, _options, code): FakeEffect =>
      makeEffect(async () => {
        claimName(name);
        return await runEffect(code);
      }),
    agent: agentFn,
    ask: (name, options): FakeEffect =>
      makeEffect(async () => {
        claimName(name);
        const call: RecordedAskCall = {
          name,
          title: options.title,
          choices: options.choices,
          kind: options.kind,
          data: options.data,
          timeout: options.timeout,
        };
        const idx = askCalls.length;
        askCalls.push(call);
        const ans = config.askHandler ? config.askHandler(call, idx) : null;
        return ans === null ? none() : some(ans);
      }),
    sleep: (name, duration): FakeEffect =>
      makeEffect(async () => {
        claimName(name);
        sleeps.push({ name, duration });
      }),
    within: (pool, opts, body): FakeEffect =>
      makeEffect(async () => {
        pools.push({ pool, limit: opts.limit });
        return await runEffect(body);
      }),
    title: (text): FakeEffect =>
      makeEffect(async () => {
        titles.push(text);
      }),
    tags: (values): FakeEffect =>
      makeEffect(async () => {
        tags.push(values);
      }),
    subject: (_value): FakeEffect => makeEffect(async () => {}),
    stop: (reason): FakeEffect =>
      makeEffect(async () => {
        stops.push(reason);
      }),
    skip: (reason): FakeEffect =>
      makeEffect(async () => {
        stops.push(`skip:${reason}`);
      }),
    store: {
      entry: <A>(key: string) => ({
        get: makeEffect(async () => (storeMap.has(key) ? some(storeMap.get(key) as A) : none())) as unknown,
        set: (value: A) =>
          makeEffect(async () => {
            storeMap.set(key, value);
          }) as unknown,
        delete: makeEffect(async () => {
          storeMap.delete(key);
        }) as unknown,
      }),
    },
  };

  const runtime: T3RuntimeGlobals = { T3, Effect, Schema, Option };
  return {
    runtime,
    run: <A>(effect: unknown) => runEffect(effect) as Promise<A>,
    steps,
    agentCalls,
    askCalls,
    sleeps,
    pools,
    stops,
    titles,
    tags,
    storeMap,
  };
}
