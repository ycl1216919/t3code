# AutoLoop-for-T3（T3 Code 原生跨 AI 自动循环引擎）

将 **Agent AutoLoop** 的无人值守闭环机制引入 **T3 Code 原生 Durable Workflows**，并通过 **A + B 混合管家桥** 适配 **App Store 官方 iPhone T3 Code App**——免额外客户端、享 iOS 原生推送，在手机对话里直接发起任务或回复拍板。

## 核心能力

1. **A + B 混合 iPhone 管家桥（`engine/mobile-bridge.ts`）**：
   - 后台循环、休眠复查与跨 AI 开发审查在隐藏 Workflow 中安静运行，不刷屏聊天列表；
   - 遇到 `ask` 拍板、连续 2 轮审查僵局、8 跳熔断、执行报错/超时或任务完成时，自动往首页常驻线程 **`[AutoLoop 管家]`** 发一条简明卡片并触发 iOS 推送；
   - 直接在手机 `[AutoLoop 管家]` 回复选择或理由，管家调用 `cli.ts answer` 唤醒休眠中的 Workflow 继续推进。
2. **回执驱动的动态 Loop（`engine/loop.ts`）**：支持 `done` / `nothing` / `ask` / `later`（零消耗休眠） / `handoff`（跨 AI 接力）与跨轮 `memo`。
3. **8 层 `hops` 熔断（`engine/protocol.ts`）**：跨 `ask` / `later` / `handoff` 累计不重置，触顶强制熔断并推送告警。
4. **指令与数据分离（`engine/sandbox.ts`）**：外部正文只落盘至隔离只读 `context.json`（`0600`），不拼进系统提示词；仓库路径、模型、权限、Worktree 策略全部锁定在 `autoloop.rules.json` 中，并附 `askFirst` 红线。
5. **声明式通用角色池 + 运行时护栏（`engine/rules.ts`）**：同一 `rule:subject` 自动走 `T3.within` 串行锁，支持随时 `pause` / `resume`。
6. **跨 AI 实现 ↔ 独立审查闭环（`engine/review-loop.ts`）**：
   - 实现者在独立 Git Worktree 开发并自测（自动先读仓库 `AGENTS.md` / `progress.md`）；
   - 跨模型独立审查官只读分级（仅 `blocking` 挡上线问题打回原会话修复，`suggestion` 不阻断）；
   - 连续 2 轮挡上线、实现/审查报错或超时、等待拍板超时均自动推手机告警，支持新开线程重试/重审、本人放行或终止。

---

## 快速开始

```bash
# 1. 运行全部不变量与单元测试（零外部依赖，Node 24+）
node --disable-warning=ExperimentalWarning --test autoloop/tests/*.test.ts

# 2. 部署引擎与工作流模板到 ~/.t3/workflows/（不触碰 userdata 数据库）
node autoloop/cli.ts deploy --templates

# 3. 编辑 ~/.t3/workflows/autoloop/autoloop.rules.json 填入你的本地仓库绝对路径，然后校验
node autoloop/cli.ts check
# （首次部署或更新引擎子模块后，重启一次 T3 Code 使 Server 加载最新模块）
```

## 日常命令

```bash
# 启动一次跨 AI 实现↔独立审查闭环（支持 --rule / --implementer / --reviewer / --baseRef / --subject）
node autoloop/cli.ts dev-review \
  --rule task-loop \
  --implementer codex \
  --reviewer claude-reviewer \
  --baseRef main \
  --subject "pr-42" \
  --title "修复登录超时" \
  --detail "补充超时重试与单测"

# 手动启动任意声明式规则
node autoloop/cli.ts run task-loop --summary "整理本周改动" --key manual-1

# 回答等待中的拍板卡片并唤醒工作流
node autoloop/cli.ts answer --run "<runId>" --wait "<waitName>" --choice "<选项>" [--reason "<说明>"]

# 即时暂停 / 恢复某条规则
node autoloop/cli.ts pause daily-brief
node autoloop/cli.ts resume daily-brief
```
