// Declarative rules loader and strict validator (inspired by AutoLoop's rules.json).
// Every project path, model, worktree strategy, runtimeMode, and handoff target is locked here.
import { readFileSync } from "node:fs";
import { DEFAULT_ASK_FIRST, DEFAULT_ASK_TIMEOUT, MAX_HOPS } from "./protocol.ts";
import type {
  AgentProfile,
  AutoLoopConfig,
  LoopRule,
  MobileBridgeChannelConfig,
  MobileBridgeConfig,
  RuntimeMode,
} from "./types.ts";

export class RulesValidationError extends Error {
  readonly issues: ReadonlyArray<string>;
  constructor(issues: ReadonlyArray<string>) {
    super(`autoloop.rules.json 校验失败：\n- ${issues.join("\n- ")}`);
    this.name = "RulesValidationError";
    this.issues = issues;
  }
}

const ID_PATTERN = /^[a-z][a-z0-9-]*$/;
const RUNTIME_MODES: ReadonlySet<string> = new Set<RuntimeMode>([
  "full-access",
  "auto",
  "auto-accept-edits",
  "approval-required",
]);
const INTERACTION_MODES: ReadonlySet<string> = new Set(["default", "plan"]);
const ABS_FOLDER = /^(~[/\\]|\/|[a-z]:[/\\]|\\\\[^\\]+\\[^\\]+)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function checkUnknownKeys(
  issues: string[],
  where: string,
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) issues.push(`${where} 包含未知字段：${key}`);
  }
}

export function parseAutoLoopConfig(jsonText: string): AutoLoopConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch (error) {
    throw new RulesValidationError([`不是合法 JSON：${(error as Error).message}`]);
  }
  const issues: string[] = [];
  if (!isRecord(raw)) {
    throw new RulesValidationError(["顶层必须是 JSON 对象"]);
  }

  checkUnknownKeys(
    issues,
    "顶层",
    raw,
    new Set(["$schema", "timezone", "contextDir", "askFirst", "mobileBridge", "agents", "rules"]),
  );

  const timezone =
    raw.timezone === undefined ? Intl.DateTimeFormat().resolvedOptions().timeZone : raw.timezone;
  if (!isNonEmptyString(timezone)) {
    issues.push("timezone 必须是非空时区字符串");
  } else {
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    } catch {
      issues.push(`timezone 无效：${timezone}`);
    }
  }

  if (raw.contextDir !== undefined && (!isNonEmptyString(raw.contextDir) || !ABS_FOLDER.test(raw.contextDir))) {
    issues.push("contextDir 必须是绝对路径");
  }

  const askFirstRaw = raw.askFirst ?? DEFAULT_ASK_FIRST;
  if (!Array.isArray(askFirstRaw) || !askFirstRaw.every(isNonEmptyString)) {
    issues.push("askFirst 必须是非空字符串数组");
  }
  const askFirst = Array.isArray(askFirstRaw) ? (askFirstRaw as string[]) : [...DEFAULT_ASK_FIRST];

  let mobileBridge: MobileBridgeConfig | undefined;
  const BRIDGE_KINDS = new Set(["ask", "review", "circuit", "failed", "done"]);
  if (raw.mobileBridge !== undefined) {
    if (!isRecord(raw.mobileBridge)) {
      issues.push("mobileBridge 必须是对象");
    } else {
      checkUnknownKeys(
        issues,
        "mobileBridge",
        raw.mobileBridge,
        new Set(["enabled", "project", "threadTitle", "provider", "model", "cliPath", "storeKey", "notifyOn", "channels"]),
      );
      if (typeof raw.mobileBridge.enabled !== "boolean") {
        issues.push("mobileBridge.enabled 必须是布尔值");
      }
      if (!isNonEmptyString(raw.mobileBridge.project) || !ABS_FOLDER.test(raw.mobileBridge.project)) {
        issues.push("mobileBridge.project 必须是绝对目录路径");
      }
      if ((raw.mobileBridge.provider !== undefined) !== (raw.mobileBridge.model !== undefined)) {
        issues.push("mobileBridge.provider 和 mobileBridge.model 必须成对填写或同时省略");
      }
      if (raw.mobileBridge.notifyOn !== undefined) {
        if (
          !Array.isArray(raw.mobileBridge.notifyOn) ||
          !raw.mobileBridge.notifyOn.every((k) => typeof k === "string" && BRIDGE_KINDS.has(k))
        ) {
          issues.push("mobileBridge.notifyOn 仅允许 ask / review / circuit / failed / done");
        }
      }
      let channels: Record<string, MobileBridgeChannelConfig> | undefined;
      if (raw.mobileBridge.channels !== undefined) {
        if (!isRecord(raw.mobileBridge.channels)) {
          issues.push("mobileBridge.channels 必须是对象");
        } else {
          channels = {};
          for (const [chKey, chRaw] of Object.entries(raw.mobileBridge.channels)) {
            const chWhere = `mobileBridge.channels.${chKey}`;
            if (!ID_PATTERN.test(chKey)) issues.push(`${chWhere} 编号只能用小写字母、数字和 -`);
            if (!isRecord(chRaw)) {
              issues.push(`${chWhere} 必须是对象`);
              continue;
            }
            checkUnknownKeys(
              issues,
              chWhere,
              chRaw,
              new Set(["threadTitle", "project", "provider", "model", "storeKey", "notifyOn"]),
            );
            if (!isNonEmptyString(chRaw.threadTitle)) {
              issues.push(`${chWhere}.threadTitle 不能为空`);
            }
            if (chRaw.project !== undefined && (!isNonEmptyString(chRaw.project) || !ABS_FOLDER.test(chRaw.project))) {
              issues.push(`${chWhere}.project 必须是绝对目录路径`);
            }
            if ((chRaw.provider !== undefined) !== (chRaw.model !== undefined)) {
              issues.push(`${chWhere}.provider 和 ${chWhere}.model 必须成对填写或同时省略`);
            }
            if (chRaw.notifyOn !== undefined) {
              if (
                !Array.isArray(chRaw.notifyOn) ||
                !chRaw.notifyOn.every((k) => typeof k === "string" && BRIDGE_KINDS.has(k))
              ) {
                issues.push(`${chWhere}.notifyOn 仅允许 ask / review / circuit / failed / done`);
              }
            }
            channels[chKey] = {
              threadTitle: String(chRaw.threadTitle ?? ""),
              ...(isNonEmptyString(chRaw.project) ? { project: chRaw.project } : {}),
              ...(isNonEmptyString(chRaw.provider) ? { provider: chRaw.provider } : {}),
              ...(isNonEmptyString(chRaw.model) ? { model: chRaw.model } : {}),
              ...(isNonEmptyString(chRaw.storeKey) ? { storeKey: chRaw.storeKey } : {}),
              ...(Array.isArray(chRaw.notifyOn)
                ? { notifyOn: chRaw.notifyOn as MobileBridgeChannelConfig["notifyOn"] }
                : {}),
            };
          }
        }
      }
      mobileBridge = {
        enabled: raw.mobileBridge.enabled === true,
        project: String(raw.mobileBridge.project ?? ""),
        ...(isNonEmptyString(raw.mobileBridge.threadTitle) ? { threadTitle: raw.mobileBridge.threadTitle } : {}),
        ...(isNonEmptyString(raw.mobileBridge.provider) ? { provider: raw.mobileBridge.provider } : {}),
        ...(isNonEmptyString(raw.mobileBridge.model) ? { model: raw.mobileBridge.model } : {}),
        ...(isNonEmptyString(raw.mobileBridge.cliPath) ? { cliPath: raw.mobileBridge.cliPath } : {}),
        ...(isNonEmptyString(raw.mobileBridge.storeKey) ? { storeKey: raw.mobileBridge.storeKey } : {}),
        ...(Array.isArray(raw.mobileBridge.notifyOn)
          ? { notifyOn: raw.mobileBridge.notifyOn as MobileBridgeConfig["notifyOn"] }
          : {}),
        ...(channels ? { channels } : {}),
      };
    }
  }

  const agents: Record<string, AgentProfile> = {};
  if (!isRecord(raw.agents) || Object.keys(raw.agents).length === 0) {
    issues.push("agents 必须是非空对象");
  } else {
    for (const [id, entry] of Object.entries(raw.agents)) {
      const where = `agents.${id}`;
      if (!ID_PATTERN.test(id)) issues.push(`${where} 编号只能用小写字母、数字和 -`);
      if (!isRecord(entry)) {
        issues.push(`${where} 必须是对象`);
        continue;
      }
      checkUnknownKeys(
        issues,
        where,
        entry,
        new Set(["name", "model", "runtimeMode", "interactionMode", "workspace", "timeout", "quiet", "environment"]),
      );
      if (!isNonEmptyString(entry.name)) issues.push(`${where}.name 不能为空`);

      const runtimeMode = entry.runtimeMode ?? "auto-accept-edits";
      if (typeof runtimeMode !== "string" || !RUNTIME_MODES.has(runtimeMode)) {
        issues.push(`${where}.runtimeMode 必须是 ${[...RUNTIME_MODES].join(" / ")}`);
      }
      if (
        entry.interactionMode !== undefined &&
        (typeof entry.interactionMode !== "string" || !INTERACTION_MODES.has(entry.interactionMode))
      ) {
        issues.push(`${where}.interactionMode 必须是 default / plan`);
      }

      if (entry.model !== undefined) {
        if (!isRecord(entry.model)) {
          issues.push(`${where}.model 必须是对象`);
        } else {
          checkUnknownKeys(issues, `${where}.model`, entry.model, new Set(["instanceId", "model", "options"]));
          if (!isNonEmptyString(entry.model.instanceId)) issues.push(`${where}.model.instanceId 不能为空`);
          if (!isNonEmptyString(entry.model.model)) issues.push(`${where}.model.model 不能为空`);
          if (entry.model.options !== undefined) {
            if (
              !Array.isArray(entry.model.options) ||
              !entry.model.options.every(
                (o) =>
                  isRecord(o) &&
                  isNonEmptyString(o.id) &&
                  (typeof o.value === "string" || typeof o.value === "boolean"),
              )
            ) {
              issues.push(`${where}.model.options 必须是 { id, value }[]`);
            }
          }
        }
      }

      if (entry.workspace !== undefined) {
        if (!isRecord(entry.workspace)) {
          issues.push(`${where}.workspace 必须是对象`);
        } else if (entry.workspace.type === "root") {
          checkUnknownKeys(issues, `${where}.workspace`, entry.workspace, new Set(["type"]));
        } else if (entry.workspace.type === "worktree") {
          checkUnknownKeys(
            issues,
            `${where}.workspace`,
            entry.workspace,
            new Set(["type", "baseRef", "branch", "startFromOrigin"]),
          );
          if (!isNonEmptyString(entry.workspace.baseRef)) {
            issues.push(`${where}.workspace.baseRef 不能为空`);
          }
        } else {
          issues.push(`${where}.workspace.type 只能是 root 或 worktree`);
        }
      }

      agents[id] = {
        name: String(entry.name ?? id),
        runtimeMode: (RUNTIME_MODES.has(String(runtimeMode)) ? runtimeMode : "auto-accept-edits") as RuntimeMode,
        ...(entry.model && isRecord(entry.model) ? { model: entry.model as AgentProfile["model"] } : {}),
        ...(entry.interactionMode ? { interactionMode: entry.interactionMode as AgentProfile["interactionMode"] } : {}),
        ...(entry.workspace && isRecord(entry.workspace)
          ? { workspace: entry.workspace as AgentProfile["workspace"] }
          : {}),
        ...(isNonEmptyString(entry.timeout) ? { timeout: entry.timeout } : {}),
        ...(isNonEmptyString(entry.quiet) ? { quiet: entry.quiet } : {}),
        ...(isNonEmptyString(entry.environment) ? { environment: entry.environment } : {}),
      };
    }
  }

  const rules: Record<string, LoopRule> = {};
  if (!isRecord(raw.rules) || Object.keys(raw.rules).length === 0) {
    issues.push("rules 必须是非空对象");
  } else {
    for (const [key, entry] of Object.entries(raw.rules)) {
      const where = `rules.${key}`;
      if (!ID_PATTERN.test(key)) issues.push(`${where} 编号只能用小写字母、数字和 -`);
      if (!isRecord(entry)) {
        issues.push(`${where} 必须是对象`);
        continue;
      }
      checkUnknownKeys(
        issues,
        where,
        entry,
        new Set([
          "name",
          "project",
          "agent",
          "prompt",
          "skill",
          "maxHops",
          "askTimeout",
          "resumeThread",
          "allowedHandoffs",
          "askFirst",
          "concurrency",
          "tags",
          "bridgeChannel",
        ]),
      );

      if (!isNonEmptyString(entry.name)) issues.push(`${where}.name 不能为空`);
      if (!isNonEmptyString(entry.project) || !ABS_FOLDER.test(entry.project)) {
        issues.push(`${where}.project 必须是绝对目录路径（不能由外部事件指定）`);
      }
      if (!isNonEmptyString(entry.agent) || !(entry.agent in agents)) {
        issues.push(`${where}.agent 不是已登记的 Agent：${String(entry.agent ?? "")}`);
      }
      if (!isNonEmptyString(entry.prompt)) issues.push(`${where}.prompt 不能为空`);

      const maxHops = entry.maxHops ?? MAX_HOPS;
      if (!Number.isInteger(maxHops) || (maxHops as number) < 1 || (maxHops as number) > MAX_HOPS) {
        issues.push(`${where}.maxHops 必须是 1 到 ${MAX_HOPS} 之间的整数`);
      }

      const allowedHandoffs = entry.allowedHandoffs ?? [];
      if (!Array.isArray(allowedHandoffs) || !allowedHandoffs.every(isNonEmptyString)) {
        issues.push(`${where}.allowedHandoffs 必须是 Agent 编号数组`);
      } else {
        for (const target of allowedHandoffs) {
          if (!(target in agents)) issues.push(`${where}.allowedHandoffs 包含未登记的 Agent：${target}`);
        }
      }

      const ruleAskFirst = entry.askFirst ?? askFirst;
      if (!Array.isArray(ruleAskFirst) || !ruleAskFirst.every(isNonEmptyString)) {
        issues.push(`${where}.askFirst 必须是非空字符串数组`);
      }

      if (entry.concurrency !== undefined && (!Number.isInteger(entry.concurrency) || (entry.concurrency as number) < 1)) {
        issues.push(`${where}.concurrency 必须是正整数`);
      }

      if (entry.bridgeChannel !== undefined) {
        if (!isNonEmptyString(entry.bridgeChannel)) {
          issues.push(`${where}.bridgeChannel 必须是非空字符串`);
        } else if (!mobileBridge?.channels || !(entry.bridgeChannel in mobileBridge.channels)) {
          issues.push(`${where}.bridgeChannel 未在 mobileBridge.channels 中登记：${entry.bridgeChannel}`);
        }
      }

      rules[key] = {
        name: String(entry.name ?? key),
        project: String(entry.project ?? ""),
        agent: String(entry.agent ?? ""),
        prompt: String(entry.prompt ?? ""),
        ...(isNonEmptyString(entry.skill) ? { skill: entry.skill } : {}),
        maxHops: Number(maxHops),
        askTimeout: isNonEmptyString(entry.askTimeout) ? entry.askTimeout : DEFAULT_ASK_TIMEOUT,
        resumeThread: typeof entry.resumeThread === "boolean" ? entry.resumeThread : true,
        allowedHandoffs: Array.isArray(allowedHandoffs) ? (allowedHandoffs as string[]) : [],
        askFirst: Array.isArray(ruleAskFirst) ? (ruleAskFirst as string[]) : askFirst,
        ...(typeof entry.concurrency === "number" ? { concurrency: entry.concurrency } : {}),
        ...(Array.isArray(entry.tags) && entry.tags.every(isNonEmptyString) ? { tags: entry.tags as string[] } : {}),
        ...(isNonEmptyString(entry.bridgeChannel) ? { bridgeChannel: entry.bridgeChannel } : {}),
      };
    }
  }

  if (issues.length > 0) throw new RulesValidationError(issues);

  return {
    timezone: String(timezone),
    ...(isNonEmptyString(raw.contextDir) ? { contextDir: raw.contextDir } : {}),
    askFirst,
    ...(mobileBridge ? { mobileBridge } : {}),
    agents,
    rules,
  };
}

export function loadAutoLoopConfig(filePath: string): AutoLoopConfig {
  const text = readFileSync(filePath, "utf8");
  return parseAutoLoopConfig(text);
}
