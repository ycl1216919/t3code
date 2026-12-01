// A+B Hybrid Mobile Bridge: sends concise alert/decision notifications to a single visible
// T3 Code Chat thread ("[AutoLoop 管家]") so the official App Store iPhone App delivers
// native iOS Push Notifications + Live Activities and lets you reply directly in chat to
// wake sleeping AutoLoop workflows (via `autoloop/cli.ts answer`).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { MobileBridgeConfig, T3RuntimeGlobals } from "./types.ts";

export const MOBILE_BRIDGE_THREAD_KEY = "autoloop/mobile-bridge/thread-id";

export function mobileBridgeStoreKey(channel?: string): string {
  const clean = channel?.trim();
  if (!clean || clean === "default") return MOBILE_BRIDGE_THREAD_KEY;
  return `${MOBILE_BRIDGE_THREAD_KEY}/${clean}`;
}

export function resolveMobileBridge(
  bridge: MobileBridgeConfig | undefined,
  channel?: string,
): MobileBridgeConfig | undefined {
  if (!bridge || !bridge.enabled) return bridge;
  if (!channel) return bridge;
  const target = bridge.channels?.[channel];
  if (!target) return bridge;
  return {
    ...bridge,
    project: target.project ?? bridge.project,
    threadTitle: target.threadTitle,
    provider: target.provider ?? bridge.provider,
    model: target.model ?? bridge.model,
    notifyOn: target.notifyOn ?? bridge.notifyOn,
    storeKey: target.storeKey ?? mobileBridgeStoreKey(channel),
  };
}

export type BridgeEventKind = "ask" | "review" | "circuit" | "failed" | "done";

export interface BridgeNotice {
  readonly kind: BridgeEventKind;
  readonly runId: string;
  readonly waitName?: string;
  readonly ruleName: string;
  readonly title: string;
  readonly summary: string;
  readonly detail?: string;
  readonly options?: ReadonlyArray<{ readonly value: string; readonly description?: string }>;
  readonly subject?: string | null;
  readonly link?: string | null;
}

export interface BridgeTransport {
  readonly startThread: (input: {
    readonly project: string;
    readonly title: string;
    readonly message: string;
    readonly provider?: string;
    readonly model?: string;
  }) => Promise<{ readonly ok: true; readonly threadId: string } | { readonly ok: false; readonly error: string }>;
  readonly sendThread: (input: {
    readonly threadId: string;
    readonly message: string;
  }) => Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string; readonly missing?: boolean }>;
}

/**
 * Resolves the T3 CLI invocation bypassing `cmd.exe` on Windows when possible so JSON/Chinese args
 * are never corrupted by batch `%*` quote stripping.
 */
export function resolveT3Command(): { readonly command: string; readonly prefixArgs: string[]; readonly env: NodeJS.ProcessEnv } {
  const t3Home = process.env.T3CODE_HOME?.trim() || path.join(homedir(), ".t3");
  const env: NodeJS.ProcessEnv = { ...process.env, T3CODE_HOME: t3Home };

  if (process.platform === "win32") {
    const cmdFile = path.join(t3Home, "bin", "t3.cmd");
    if (existsSync(cmdFile)) {
      const content = readFileSync(cmdFile, "utf8");
      const match = /"([^"]+T3 Code[^"]*\.exe)"\s+"([^"]+bin\.mjs)"/i.exec(content);
      if (match?.[1] && match?.[2] && existsSync(match[1])) {
        env.ELECTRON_RUN_AS_NODE = "1";
        env.T3CODE_DESKTOP_CLI_LAUNCHER = "1";
        env.T3CODE_CLI_PATH = cmdFile;
        return { command: match[1], prefixArgs: [match[2]], env };
      }
    }
    return { command: path.join(t3Home, "bin", "t3.cmd"), prefixArgs: [], env };
  }

  const unixBin = path.join(t3Home, "bin", "t3");
  return { command: existsSync(unixBin) ? unixBin : "t3", prefixArgs: [], env };
}

export function runT3Cli(
  args: ReadonlyArray<string>,
  timeoutMs = 30_000,
): { readonly ok: boolean; readonly stdout: string; readonly stderr: string; readonly code: number | null } {
  const resolved = resolveT3Command();
  const isCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(resolved.command);
  const res = spawnSync(resolved.command, [...resolved.prefixArgs, ...args], {
    encoding: "utf8",
    timeout: timeoutMs,
    env: resolved.env,
    shell: isCmd,
    windowsHide: true,
  });
  return {
    ok: res.status === 0,
    stdout: (res.stdout ?? "").trim(),
    stderr: (res.stderr ?? "").trim(),
    code: res.status,
  };
}

/**
 * Non-blocking T3 CLI invocation for use inside T3 Server workflow steps.
 * Must NEVER use spawnSync inside the server process because `t3 thread` calls back into the same HTTP server.
 */
export function runT3CliAsync(
  args: ReadonlyArray<string>,
  timeoutMs = 30_000,
): Promise<{ readonly ok: boolean; readonly stdout: string; readonly stderr: string; readonly code: number | null }> {
  const resolved = resolveT3Command();
  const isCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(resolved.command);
  return new Promise((resolve) => {
    const child = spawn(resolved.command, [...resolved.prefixArgs, ...args], {
      env: resolved.env,
      shell: isCmd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (code: number | null, extraErr?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const errOut = [stderr.trim(), extraErr].filter(Boolean).join(" ").trim();
      resolve({ ok: code === 0, stdout: stdout.trim(), stderr: errOut, code });
    };
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      finish(null, `timed out after ${timeoutMs}ms`);
    }, timeoutMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => finish(null, err.message));
    child.on("close", (code) => finish(code));
  });
}

export function parseLastJson(text: string): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {}
  const end = text.lastIndexOf("}");
  if (end < 0) return null;
  for (let start = text.lastIndexOf("{", end); start >= 0; start = start ? text.lastIndexOf("{", start - 1) : -1) {
    try {
      const parsed = JSON.parse(text.slice(start, end + 1));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {}
  }
  return null;
}

export const defaultBridgeTransport: BridgeTransport = {
  async startThread(input) {
    const args = [
      "thread",
      "start",
      "--title",
      input.title,
      ...(input.provider && input.model ? ["--provider", input.provider, "--model", input.model] : []),
      "--json",
      input.project,
      input.message,
    ];
    const res = await runT3CliAsync(args);
    const json = parseLastJson(res.stdout);
    if (res.ok && typeof json?.threadId === "string" && json.threadId) {
      return { ok: true, threadId: json.threadId };
    }
    return { ok: false, error: res.stderr || res.stdout || `t3 thread start exited ${res.code}` };
  },
  async sendThread(input) {
    const res = await runT3CliAsync(["thread", "send", "--json", input.threadId, input.message]);
    if (res.ok) return { ok: true };
    const err = res.stderr || res.stdout || `t3 thread send exited ${res.code}`;
    const missing = /not found|deleted|archived|thread_not_found/i.test(err);
    return { ok: false, error: err, missing };
  },
};

export function formatMobileBridgeMessage(
  notice: BridgeNotice,
  cliPath: string,
  channelLabel = "AutoLoop 管家",
): string {
  const kindLabel: Record<BridgeEventKind, string> = {
    ask: "待你拍板",
    review: "审查僵局待裁决",
    circuit: "循环熔断告警",
    failed: "执行失败待处理",
    done: "任务已完成",
  };

  const lines: string[] = [
    `【${channelLabel} · ${kindLabel[notice.kind]}】`,
    `规则：${notice.ruleName}`,
    `标题：${notice.title}`,
    `摘要：${notice.summary}`,
  ];
  if (notice.subject) lines.push(`对象：${notice.subject}`);
  if (notice.detail) lines.push(`说明：${notice.detail}`);
  if (notice.link) lines.push(`参考链接：${notice.link}`);

  if (notice.waitName && notice.options && notice.options.length > 0) {
    lines.push("", "可选项：");
    notice.options.forEach((opt, idx) => {
      const desc = opt.description ? `（${opt.description}）` : "";
      lines.push(`${idx + 1}. ${opt.value}${desc}`);
    });
    lines.push(
      "",
      "---",
      "【给管家助手的固定指令】",
      "1. 现在请用极简中文把上面的标题、摘要和编号选项直接呈现给用户，然后结束本轮，等待用户在手机上回复（不要替用户做决定，不要调用任何修改代码的工具）。",
      "2. 等用户在下一条消息回复选项编号、选项名或自定义说明后，请立刻执行下面这条命令唤醒后台工作流，并向用户确认已提交：",
      `   node "${cliPath}" answer --run "${notice.runId}" --wait "${notice.waitName}" --choice "<用户选择的准确选项value>" [--reason "<用户补充理由>"]`,
      "   （若用户提供了自由文字指令，--choice 用 \"自定义指令\" 并把原话传给 --reason；若需强制理由的选项未给理由，用用户原话作为 --reason。）",
    );
  } else {
    lines.push(
      "",
      "---",
      "【给管家助手的固定指令】",
      "请用一句话简明播报上述进展给用户，然后直接结束本轮，不要执行任何额外操作。",
    );
  }

  return lines.join("\n");
}

/**
 * Best-effort notification to the single persistent "[AutoLoop 管家]" Chat thread.
 * Runs inside a journaled T3 `step` and never throws to break the main workflow loop.
 */
export function notifyMobileBridge(input: {
  readonly stepName: string;
  readonly bridge: MobileBridgeConfig | undefined;
  readonly notice: BridgeNotice;
  readonly rt: T3RuntimeGlobals;
  readonly transport?: BridgeTransport;
}): unknown {
  const { T3, Effect, Schema, Option } = input.rt;
  const bridge = input.bridge;
  if (!bridge || !bridge.enabled) return Effect.succeed(null);
  if (bridge.notifyOn && !bridge.notifyOn.includes(input.notice.kind)) {
    return Effect.succeed(null);
  }

  const transport = input.transport ?? defaultBridgeTransport;
  const storeKey = bridge.storeKey ?? MOBILE_BRIDGE_THREAD_KEY;
  const threadEntry = T3.store.entry<string>(storeKey, Schema.String);
  const cliPath = bridge.cliPath ?? "autoloop/cli.ts";
  const threadTitle = bridge.threadTitle ?? "[AutoLoop 管家]";
  const channelLabel = threadTitle.replace(/^\[|\]$/g, "").trim() || "AutoLoop 管家";
  const message = formatMobileBridgeMessage(input.notice, cliPath, channelLabel);

  return T3.step(
    input.stepName,
    {
      returns: Schema.Struct({
        delivered: Schema.Boolean,
        threadId: Schema.NullOr(Schema.String),
        error: Schema.optional(Schema.String),
      }),
    },
    Effect.gen(function* () {
      const savedOpt = yield* threadEntry.get;
      const savedThreadId = Option.getOrUndefined<string>(savedOpt);

      if (savedThreadId) {
        const sent = (yield* Effect.promise(() =>
          transport.sendThread({ threadId: savedThreadId, message }),
        )) as { readonly ok: true } | { readonly ok: false; readonly error: string; readonly missing?: boolean };
        if (sent.ok) {
          return { delivered: true, threadId: savedThreadId };
        }
        if (!sent.missing) {
          return { delivered: false, threadId: savedThreadId, error: sent.error };
        }
        // Saved thread was deleted or archived; fall through and recreate.
      }

      const created = (yield* Effect.promise(() =>
        transport.startThread({
          project: bridge.project,
          title: bridge.threadTitle ?? "[AutoLoop 管家]",
          message,
          provider: bridge.provider,
          model: bridge.model,
        }),
      )) as { readonly ok: true; readonly threadId: string } | { readonly ok: false; readonly error: string };
      if (!created.ok) {
        return { delivered: false, threadId: null, error: created.error };
      }
      yield* threadEntry.set(created.threadId);
      return { delivered: true, threadId: created.threadId };
    }),
  );
}
