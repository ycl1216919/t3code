// AutoLoop-for-T3 lightweight CLI:
// - check [rules.json]       Validate declarative rules
// - deploy [--target]        Deploy engine & templates into ~/.t3/workflows/ (never touches userdata)
// - run <rule> [...]         Start an autoloop-run workflow safely (bypasses Windows .cmd quote bugs)
// - dev-review [...]         Start an autoloop-dev-review cross-AI workflow safely
// - answer --run --wait ...  Answer a waiting workflow question (used by iPhone [AutoLoop 管家] chat or user)
// - pause / resume <rule>    Toggle per-rule pause switch in T3 workflow store
import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pauseStoreKey } from "./engine/loop.ts";
import { runT3Cli } from "./engine/mobile-bridge.ts";
import { loadAutoLoopConfig, RulesValidationError } from "./engine/rules.ts";

const ROOT = import.meta.dirname;
const ENGINE_SRC = path.join(ROOT, "engine");
const TEMPLATES_SRC = path.join(ROOT, "templates");

function defaultWorkflowsDir(): string {
  const override = process.env.T3CODE_WORKFLOWS?.trim();
  if (override) return override;
  const t3Home = process.env.T3CODE_HOME?.trim() || path.join(homedir(), ".t3");
  return path.join(t3Home, "workflows");
}

function parseFlags(args: string[]): { readonly positional: string[]; readonly flags: Record<string, string | boolean> } {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith("--")) {
      const name = arg.slice(2);
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[name] = next;
        i += 1;
      } else {
        flags[name] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function strFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const val = flags[name];
  return typeof val === "string" && val.trim() !== "" ? val : undefined;
}

function usage() {
  console.log(
    [
      "AutoLoop-for-T3 工具命令：",
      "  node autoloop/cli.ts check [rules.json]                               校验声明式规则文件",
      "  node autoloop/cli.ts deploy [--target <目录>] [--templates]           部署引擎到 T3 workflows 目录",
      "  node autoloop/cli.ts run <rule> [--key K] [--subject S] [--summary T] 安全启动 autoloop-run（免 Windows 引号转义）",
      "  node autoloop/cli.ts dev-review --title T --detail D [--rule R]       安全启动跨 AI 实现↔审查闭环",
      "  node autoloop/cli.ts answer --run R --wait W --choice C [--reason X]  回答等待中的拍板卡片并唤醒工作流",
      "  node autoloop/cli.ts pause <rule> / resume <rule>                     暂停 / 恢复某条规则",
      "",
      "默认工作流目录：$T3CODE_WORKFLOWS 或 ~/.t3/workflows（绝不触碰 userdata 数据库）。",
    ].join("\n"),
  );
}

function runCheck(fileArg?: string) {
  const target = fileArg
    ? path.resolve(fileArg)
    : path.join(defaultWorkflowsDir(), "autoloop", "autoloop.rules.json");
  if (!existsSync(target)) {
    console.error(`找不到规则文件：${target}`);
    process.exit(1);
  }
  try {
    const config = loadAutoLoopConfig(target);
    console.log(`校验通过：${target}`);
    console.log(`- 时区：${config.timezone}`);
    console.log(`- 已登记 Agent（${Object.keys(config.agents).length}）：${Object.keys(config.agents).join("、")}`);
    console.log(`- 已登记规则（${Object.keys(config.rules).length}）：${Object.keys(config.rules).join("、")}`);
    if (config.mobileBridge?.enabled) {
      const chNames = config.mobileBridge.channels
        ? Object.entries(config.mobileBridge.channels)
            .map(([k, v]) => `${k}→${v.threadTitle}`)
            .join("、")
        : "";
      console.log(
        `- iPhone 管家推送桥：已开启（默认：${config.mobileBridge.threadTitle ?? "[AutoLoop 管家]"}${chNames ? `；分群：${chNames}` : ""}）`,
      );
    }
  } catch (error) {
    if (error instanceof RulesValidationError) {
      console.error(error.message);
    } else {
      console.error((error as Error).message);
    }
    process.exit(1);
  }
}

function runDeploy(args: string[]) {
  const { flags } = parseFlags(args);
  const targetDir = strFlag(flags, "target") ? path.resolve(strFlag(flags, "target")!) : defaultWorkflowsDir();
  const withTemplates = flags.templates === true;

  const engineDest = path.join(targetDir, "autoloop");
  mkdirSync(engineDest, { recursive: true });

  const engineFiles = readdirSync(ENGINE_SRC).filter((f) => f.endsWith(".ts"));
  for (const file of engineFiles) {
    copyFileSync(path.join(ENGINE_SRC, file), path.join(engineDest, file));
  }
  console.log(`已部署引擎模块（${engineFiles.length} 个文件）→ ${engineDest}`);

  const rulesDest = path.join(engineDest, "autoloop.rules.json");
  if (!existsSync(rulesDest)) {
    copyFileSync(path.join(TEMPLATES_SRC, "autoloop-rules.example.json"), rulesDest);
    console.log(`已初始化示例规则 → ${rulesDest}（请按需修改 project 路径与模型 ID）`);
  } else {
    console.log(`保留已有规则文件：${rulesDest}`);
  }

  if (withTemplates) {
    const wfFiles = readdirSync(TEMPLATES_SRC).filter((f) => f.endsWith(".ts"));
    for (const file of wfFiles) {
      const dest = path.join(targetDir, file);
      if (existsSync(dest)) {
        console.log(`已存在模板，跳过覆盖：${dest}`);
      } else {
        copyFileSync(path.join(TEMPLATES_SRC, file), dest);
        console.log(`已部署工作流入口 → ${dest}`);
      }
    }
  } else {
    console.log("提示：加上 --templates 可同时复制示例工作流入口到 workflows 根目录。");
  }
}

function runStartLoop(args: string[]) {
  const { positional, flags } = parseFlags(args);
  const rule = positional[0] ?? strFlag(flags, "rule");
  if (!rule) {
    console.error("缺少规则名：node autoloop/cli.ts run <rule> [--key K]");
    process.exit(1);
  }
  const key = strFlag(flags, "key") ?? `${rule}-${Date.now()}`;
  const payload: Record<string, unknown> = { rule };
  for (const field of ["id", "type", "subject", "summary", "detail", "link"]) {
    const val = strFlag(flags, field);
    if (val !== undefined) payload[field] = val;
  }
  const res = runT3Cli(["workflow", "start", "autoloop-run", "--input", JSON.stringify(payload), "--key", key]);
  if (res.stdout) console.log(res.stdout);
  if (res.stderr) console.error(res.stderr);
  process.exit(res.ok ? 0 : 1);
}

function runDevReview(args: string[]) {
  const { flags } = parseFlags(args);
  const taskTitle = strFlag(flags, "title");
  const taskDetail = strFlag(flags, "detail");
  if (!taskTitle || !taskDetail) {
    console.error("缺少参数：node autoloop/cli.ts dev-review --title <标题> --detail <说明>");
    process.exit(1);
  }
  const key = strFlag(flags, "key") ?? `dev-review-${Date.now()}`;
  const payload: Record<string, unknown> = { taskTitle, taskDetail };
  for (const field of ["rule", "subject", "link", "baseRef", "implementer", "reviewer"]) {
    const val = strFlag(flags, field);
    if (val !== undefined) payload[field] = val;
  }
  const res = runT3Cli(["workflow", "start", "autoloop-dev-review", "--input", JSON.stringify(payload), "--key", key]);
  if (res.stdout) console.log(res.stdout);
  if (res.stderr) console.error(res.stderr);
  process.exit(res.ok ? 0 : 1);
}

function runAnswer(args: string[]) {
  const { flags } = parseFlags(args);
  const runId = strFlag(flags, "run");
  const waitName = strFlag(flags, "wait");
  const choice = strFlag(flags, "choice");
  const reason = strFlag(flags, "reason");
  if (!runId || !waitName || !choice) {
    console.error("缺少参数：node autoloop/cli.ts answer --run <runId> --wait <waitName> --choice <选项> [--reason <说明>]");
    process.exit(1);
  }
  const value: Record<string, string> = { choice };
  if (reason !== undefined) value.reason = reason;
  const res = runT3Cli(["workflow", "signal", JSON.stringify(value), "--run", runId, "--wait", waitName]);
  if (res.stdout) console.log(res.stdout);
  if (res.stderr) console.error(res.stderr);
  process.exit(res.ok ? 0 : 1);
}

function runPauseToggle(rule: string | undefined, paused: boolean) {
  if (!rule) {
    console.error(`缺少规则名：node autoloop/cli.ts ${paused ? "pause" : "resume"} <rule>`);
    process.exit(1);
  }
  const res = runT3Cli(["workflow", "store", "set", pauseStoreKey(rule), paused ? "true" : "false"]);
  if (res.stdout) console.log(res.stdout);
  if (res.stderr) console.error(res.stderr);
  if (res.ok) console.log(`规则「${rule}」已${paused ? "暂停" : "恢复"}。`);
  process.exit(res.ok ? 0 : 1);
}

const [command, ...rest] = process.argv.slice(2);
if (command === "check") runCheck(rest[0]);
else if (command === "deploy") runDeploy(rest);
else if (command === "run") runStartLoop(rest);
else if (command === "dev-review") runDevReview(rest);
else if (command === "answer") runAnswer(rest);
else if (command === "pause") runPauseToggle(rest[0], true);
else if (command === "resume") runPauseToggle(rest[0], false);
else usage();
