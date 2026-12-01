// Failure cases prevented: broken autoloop.rules.json silently passes validation; relative project
// path, unknown agent, unauthorized handoff target, maxHops > 8, or typo'd keys go undetected.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { parseAutoLoopConfig, RulesValidationError } from "../engine/rules.ts";

const examplePath = path.join(import.meta.dirname, "..", "templates", "autoloop-rules.example.json");

test("example rules file parses cleanly", () => {
  const config = parseAutoLoopConfig(readFileSync(examplePath, "utf8"));
  assert.ok("codex" in config.agents);
  assert.ok("claude-reviewer" in config.agents);
  assert.ok("daily-brief" in config.rules);
  assert.ok("task-loop" in config.rules);
  assert.equal(config.rules["task-loop"]!.maxHops, 8);
});

test("rejects relative project paths, maxHops > 8, unregistered handoffs, and unknown fields", () => {
  const bad = JSON.stringify({
    extraTop: true,
    agents: {
      codex: { name: "Codex", runtimeMode: "invalid-mode" },
    },
    rules: {
      r1: {
        name: "测试",
        project: "./relative/path",
        agent: "codex",
        prompt: "do work",
        maxHops: 12,
        allowedHandoffs: ["ghost-agent"],
        unknownField: 123,
      },
    },
  });

  assert.throws(
    () => parseAutoLoopConfig(bad),
    (err: unknown) => {
      assert.ok(err instanceof RulesValidationError);
      const joined = err.issues.join("\n");
      assert.match(joined, /未知字段：extraTop/);
      assert.match(joined, /runtimeMode/);
      assert.match(joined, /绝对目录路径/);
      assert.match(joined, /maxHops/);
      assert.match(joined, /ghost-agent/);
      assert.match(joined, /未知字段：unknownField/);
      return true;
    },
  );
});
