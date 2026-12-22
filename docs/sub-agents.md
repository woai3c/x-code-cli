# 子 Agent（task 工具）— 使用指南

X-Code CLI 通过 `task` 工具支持子 agent 委派：模型可以把某个独立子任务（研究、code review、计划等）派给一个有自己 system prompt、独立上下文窗口、可选不同 model 的子 agent，运行完只把最终结论回填给主 agent。这样主对话不被中间过程污染。

英文版：[sub-agents.en.md](./sub-agents.en.md)

---

## 内置子 agent

CLI 默认提供 3 个核心子 agent（另有可选的 `browser`，以及仅供 `/goal` 内部验收使用的隐藏 `goal-verifier`）：

| 名字      | 适合                                                      | 工具白名单                                                   |
| --------- | --------------------------------------------------------- | ------------------------------------------------------------ |
| `explore` | 在大代码库里搜索某个关键字 / 符号 / 调用链；只 read，不改 | `readFile`、`glob`、`grep`、`listDir`、`shell`（仅只读命令） |
| `plan`    | 给定任务，探索代码并产出实施计划                          | `readFile`、`glob`、`grep`、`listDir`（只读）                |
| `worker`  | 在父 agent 指定的范围内执行编码实现、修复测试与多步任务   | 默认完整工具集（排除 `task`、`askUser`、`exitPlanMode`）     |

> 工具名是 **camelCase**（跟代码里 `toolRegistry` 的 key 一致）——`read_file`、`write_file` 这种 snake_case 写法**不会匹配**，会让子 agent 拿到一个空工具集。
>
> 内置 `explore`（及 `goal-verifier`）同时开启 `shellReadOnlyOnly`（每条子命令都必须通过只读分类器，拦截重定向、`tsc -b` 等一切产生写入或产物的命令）与 `shellRestrictions` 关键字黑名单（`packages/core/src/agent/sub-agents/built-in.ts:SHELL_DENY_KEYWORDS`）。自定义子 agent 可在 frontmatter 中通过 `shellRestrictions` 配置关键字黑名单。
>
> `plan` 内置 sub-agent 的产出是纯 Markdown 计划文本，不会切换主会话的权限模式。`/plan` 这个 CLI 命令/参数跟 `plan` sub-agent 是两件事。

主 agent 通过 `task` 工具调用它们：

```text
（agent 自动调用，等价于：）
task(subagent_type="explore", description="find all callers of formatDate",
     prompt="Search the repo for callers of formatDate(). Return paths + line numbers.")
```

子 agent 在隔离上下文里跑（最多 `maxTurns` 轮），结束后只返回最终的 assistant text。Token 用量记入主会话。

---

## 设置子 agent 模型（`/agent`）

所有子 agent **默认继承主会话当前模型**（`inherit`）。如果你想采用「主模型做架构师与决策、子模型做执行者」的分工（例如主会话用旗舰推理模型，将 `worker` 设为低一档的高性价比编码模型），可通过 `/agent` 命令配置，热生效且无需重启：

- `/agent`：两步交互式选择（先选 `worker` / `explore` / `plan` 或全局默认，再从可用模型或 `Inherit` 中选择）
- `/agent list`：查看所有子 agent 及其当前生效模型
- `/agent worker <model|inherit>`：单独设置或重置 `worker` 的模型（支持别名，如 `/agent worker sol`、`/agent worker inherit`）
- `/agent model <model|inherit>`：设置或重置所有子 agent 的默认模型
- `/agent reset`：将所有子 agent 重置为继承主会话模型

配置持久化在 `~/.x-code/config.json` 的 `subAgentModels` / `subAgentModel` 字段中。解析优先级：`subAgentModels[name]` > 自定义 `.md` frontmatter 的 `model` > `subAgentModel` > 主会话模型（内部验收用的 `goal-verifier` 忽略全局 `subAgentModel`，默认保持与主会话同模型以保证审计强度，除非显式设置 `subAgentModels["goal-verifier"]`）。

---

## 浏览器自动化

`browser` 是可选的内置子 agent，**默认不注册**——它能用真实浏览器（由 [@playwright/mcp](https://github.com/microsoft/playwright-mcp) 驱动）完成 `webFetch` / `webSearch` 搞不定的任务：登录态页面、JS 渲染的 SPA、表单填写、多步交互。优先基于**无障碍树**操作（文本化，跨所有厂商可用，含非多模态模型）；在支持视觉的模型上还能截图处理 canvas、地图、图表等纯视觉内容。纯文本模型可以借用已配置的视觉 provider 获取文字描述。

轻量视觉检查与它相互独立：主 agent 默认就能使用 `browserVisualCheck` 检查本地网页，不需要 `/browser on`。

**启用交互式 Browser Use**（任选其一）：

- 运行中：`/browser on`（热生效，无需重启；`/browser off` 只关闭交互式 Browser Use）
- 命令行一次性启用：`xc --browser`（仅本次会话生效，不改写持久化配置）
- 配置：`~/.x-code/config.json` 里 `"browser": { "enabled": true }`

本地视觉检查默认开启，可用 `/browser check-on` / `/browser check-off` 独立切换，也可以配置 `"browser": { "visualCheck": false }`。

**默认复用你已打开的浏览器（免重新登录）**：

X-Code 默认采用 `mode: "attach"`，优先附着到你日常已经打开的 Chrome / Edge 实例，直接复用现有的 Cookie、SSO、2FA 登录状态与标签页，**不会在未开启远程调试时偷偷新开一个空白浏览器**。

1. 在日常 Chrome 打开 `chrome://inspect/#remote-debugging`（Edge 为 `edge://inspect/#remote-debugging`），勾选 **Allow remote debugging for this browser instance**。
2. 首次附着时，浏览器窗口会弹出一次允许远程调试确认框，点击允许即可。
3. 退出 CLI 或执行 `/browser close` 时，只会断开 CDP 连接，**绝不会关闭你的真实浏览器或已有标签页**；`browser` 子 agent 也不会关闭你原有的标签页。

如果交互式任务遇到未开启远程调试的情况，X-Code 会直接给出一步开启指引，不会悄悄拉起空白浏览器；而只测 `localhost` 的 `browserVisualCheck` 在未检测到可附着浏览器时，会自动降级到无头临时隔离实例（`--isolated --headless`），不打断本地前端开发。

**常用 `/browser` 子命令**：

- `/browser` 或 `/browser status`：查看开启状态、连接模式、实时会话及本机可附着浏览器探测结果（`/doctor` 也会同步诊断）
- `/browser mode <attach|auto|extension|managed|isolated>`：切换连接模式
  - `attach`（默认）：优先附着已打开的 Chrome/Edge；交互式任务找不到时提示开启，不新开空白浏览器；`browserVisualCheck` 自动降级无头隔离实例
  - `auto`：优先附着已打开的浏览器；找不到时回退到独立托管浏览器
  - `extension`：通过 Playwright 官方浏览器扩展附着（支持 Tab Group 隔离）
  - `managed`：启动独立的按 workspace 持久化托管 profile（保留自身登录态，同 workspace 多 `xc` 进程由 profile 锁互斥）
  - `isolated`：每次启动内存临时隔离实例，不落盘
- `/browser attach <auto|chrome|msedge|http://127.0.0.1:9222>`：切换自动探测、指定浏览器渠道，或直连显式 CDP 地址（如手动 `--remote-debugging-port`、Electron 应用或 SSH 转发端口）
- `/browser headless <on|off>`：切换 `managed` / `isolated` 模式的无头开关
- `/browser close`：断开当前附着连接或关闭托管浏览器

**前置条件**：本机装了 Node 与 Chrome/Edge；默认 `attach` 模式无需安装浏览器扩展。首次连接会通过固定并验证版本的 `@playwright/mcp` 启动代理进程（自动启用 `--no-webmcp` 与 URL 敏感参数脱敏）。可选配置：

```json
{
  "browser": {
    "enabled": true,
    "visualCheck": true,
    "mode": "attach",
    "browser": "chrome",
    "headless": false,
    "viewport": "1280,800",
    "vision": true
  }
}
```

> `browser` 默认 `chrome`，在 `attach` 模式下支持自动探测 `chrome` / `chrome-beta` / `chrome-dev` / `chrome-canary` / `msedge` 等渠道；`managed` / `isolated` 还支持 `chromium` / `firefox` / `webkit`。需要显式连接端口时可配 `"cdpEndpoint": "http://127.0.0.1:9222"`；`extension` 模式可配 `"profileDirName": "Default"`。`vision` 控制额外的坐标操作能力，截图本身不受它影响。

系统 prompt 会让模型在两条路径中选择：

- 修改网页视觉效果后，默认可用的 `browserVisualCheck` 会在临时 tab 中打开本地 `localhost` 页面，返回一张当前视口截图、确定性 DOM 布局异常检查（横向溢出、坏图、空屏）、console error 摘要以及失败网络请求（4xx/5xx/FAILED）摘要。截图前后都会校验最终地址，外部重定向会被拒绝；随后按 Playwright 的稳定 Page 身份关闭本次临时 tab，并通过 MCP tab API 恢复原 tab。若关闭或恢复失败，结果会明确警告，不会静默声称清理成功。导航产生的无障碍树不会进入模型上下文；模型看完后，图片会在下一轮替换成短占位文本，避免重复计费。连续三次未修改代码的视觉检查会被熔断，修改文件后自动恢复。截图原始 base64 不会写入会话记录 `~/.x-code/projects/<project-key>/sessions/*.jsonl`；MCP 偶尔保存的文件只进入当前系统临时目录，由操作系统或缓存清理软件管理。
- 需要点击、输入、登录或多步操作时，开启 `/browser on`（或 `xc --browser`）后委派给 `browser` 子 agent。历史动作中重复的页面快照会被自动手术式折叠（仅保留最新一份完整快照，旧轮次仍保留 URL、结果与错误摘要），避免长任务 Token 膨胀。遇到登录墙、2FA、CAPTCHA 或高危提交时，`browser` 子 agent 可通过 `askUser` 原地暂停等待你在浏览器中完成操作后无缝继续，无需丢弃上下文重来。

这是模型决策，不是每次 build 后必触发的确定性 hook，因此模型可能跳过。需要强校验时可以显式要求「做一次视觉检查」。

**隔离与安全设计**：完整的浏览器工具（navigate / snapshot / click …）仍只注入给 `browser` 子 agent 的私有上下文；主 loop 只加载一个很小的 `browserVisualCheck` 窄接口。两条路径复用同一个有状态浏览器连接，并按完整浏览器任务串行执行，避免共享的“当前 tab”互相干扰；退出 CLI，或两项功能都关闭时才断开/退出。附着模式下会隐藏 `browser_close`，`browser_evaluate` 与 `browser_file_upload` 保持按次人工确认（点“允许一次”不会放行整场会话），并禁用页面 WebMCP 注入（`--no-webmcp`）。截图、网页内容、console 与网络输出始终按不可信数据处理，常见密钥及终端控制序列会先清理。

`localhost` 限制只约束顶层页面及其最终跳转，并不是网络沙箱；本地页面仍可按自身代码加载 CDN、接口或其他外部资源。需要验证完全离线的页面时，应由应用或测试环境自行阻断网络。

---

## 自定义子 agent

把 `.md` 文件放到下面任一目录即可：

| Scope | 路径                             |
| ----- | -------------------------------- |
| 用户  | `~/.x-code/agents/<name>.md`     |
| 项目  | `<cwd>/.x-code/agents/<name>.md` |

启动期自动扫描，运行中跑 `/plugin refresh` 也会重新加载（跟插件贡献的 sub-agent 一起）。项目级同名覆盖用户级；同名再覆盖内置。

> **Windows 路径**：`~/.x-code` 在 Windows 上是 `%USERPROFILE%\.x-code`。

### 文件格式

```markdown
---
name: my-agent # 必需，模型在 task() 里用这个名字调用
description: 一句话说清何时该用，模型会读这个做决定。 # 必需
tools: [readFile, grep, glob] # 可选，限定允许的工具白名单（注意 camelCase）
disallowedTools: [shell] # 可选，在白名单之上再禁
model: anthropic:claude-haiku-5-5 # 可选，覆盖父 model（用更便宜的）
maxTurns: 15 # 可选，硬上限轮次，默认 30
shellRestrictions: [rm, mv] # 可选，shell 命令关键字黑名单（只在 shell 在 tools 里时有意义）
---

你的 system prompt 写在这里。可以是多段——这是子 agent 收到的全部"指令"。

要让子 agent 知道它能用什么工具，可以在 prompt 末尾列出来，但不是必需的——
工具白名单已经由 frontmatter 的 `tools` 决定。
```

`name` 与 `description` 必填；上面列出的其他字段在出现时也会做类型校验。frontmatter 无效的文件会被跳过并输出 warning。

### 示例：bench-runner

`~/.x-code/agents/bench-runner.md`：

```markdown
---
name: bench-runner
description: 在隔离环境跑一次基准测试，返回数字 + 是否回归
tools: [shell, readFile]
model: anthropic:claude-haiku-5-5
maxTurns: 8
shellRestrictions: [rm, sudo, npm publish]
---

你的任务是跑当前项目的 bench 套件并报告结果。

1. 执行 `pnpm bench` 收集输出
2. 读 ./bench-baseline.json 拿到基线数字
3. 对比：每项操作和基线比慢超过 10% 算 regression
4. 输出格式（plain text，不要 markdown）：

   Bench results (vs baseline):
   - sort 1k: 12.3ms (baseline 12.0ms, +2.5%, OK)
   - sort 10k: 178.0ms (baseline 134.0ms, +32.8%, ⚠ regression)

   Verdict: 1 regression

不要试图修复 regression——只报告。
```

主 agent 在你提"跑下 bench 看有没有退步"时会自动派 task：

```text
> 跑下 bench 看有没有退步
[agent 调用 task(subagent_type="bench-runner", ...)]
```

---

## 子 agent 的约束

1. **禁递归**：子 agent 不能调 `task` 工具。运行时会拒绝。
2. **共享 AbortSignal**：用户 Esc 会同时杀掉主 agent 和所有运行中的子 agent。
3. **Plan 模式限制**：父 session 在 plan 模式下，**只允许显式只读的子 agent**（如内置 `explore`、`plan`，或白名单仅含只读内置工具的自定义子 agent）运行——`worker`、`browser` 及未声明只读白名单的自定义子 agent 会在派发时直接被拒绝；获准运行的只读子 agent 也会额外剥离 `writeFile`、`edit`、`shell`、`shellOutput`、`killShell` 与 `exitPlanMode`。
4. **文件快照与 `/rewind` 联动**：`worker` 等子 agent 通过 `edit` / `writeFile` 修改或新建的文件会自动记入主会话快照，主会话执行 `/rewind` 时可一并回滚。
5. **独立上下文**：子 agent 看不到主 session 的 message history；它会收到自己的定义 prompt、项目知识、相关召回记忆，以及 task 调用的 prompt 参数。
6. **Token 共享**：所有子 agent 的 token 用量加进父 session 的总账。

---

## `tools` / `disallowedTools` 的写法

- `tools: [...]` — 白名单。只列出来的能用。**不写 `tools` = 默认完整工具集**（task 除外）。
- `disallowedTools: [...]` — 黑名单。在白名单基础上再禁。

只读 agent 的常见组合：

```yaml
tools: [readFile, glob, grep, listDir, webFetch, webSearch]
```

需要 shell 但想拦截危险操作：

```yaml
tools: [readFile, shell, glob]
shellRestrictions: [rm, sudo, npm publish, git push]
```

可用内置工具名一览（**必须 camelCase**，跟 `packages/core/src/tools/index.ts` 的 `toolRegistry` 一致）：`readFile`、`writeFile`、`edit`、`shell`、`glob`、`grep`、`listDir`、`webSearch`、`webFetch`、`askUser`、`exitPlanMode`、`shellOutput`、`killShell`，以及按需注入的 `activateSkill`（存在已启用 skill 时）和 `listMcpResources` / `readMcpResource` / `<server>__<tool>`（MCP 激活时）。**`task` 工具永远禁用**（防递归）；`memorySearch`、`browserVisualCheck`、`getGoal`、`updateGoal`、`listAgents`、`sendMessage`、`toolSearch` 只注册给根 Agent，子 agent 拿不到。

允许 `shell` 时，运行器会自动补上 `shellOutput` 和 `killShell`，确保后台命令可继续读取和终止。因此不能在 `disallowedTools` 中禁用任一配套工具；这种定义会被拒绝。详见 [shell-sessions.md](./shell-sessions.md)。

---

## 何时该写子 agent？什么时候不该？

**该写**：

- 重复出现的研究 / 验证流程，主 agent 每次手写有差异
- 要用便宜 model（haiku / glm-flash）跑能 offload 的工作
- 想限制工具到只读 / 只 shell 等子集
- 输出格式有固定模式（如 bench 报告、PR 审查清单）

**不该写**：

- 一次性任务（直接写在主对话里更快）
- 子 agent 系统 prompt 跟普通 system prompt 几乎一样的（用 [skill](./skills.md) 而非 sub-agent）

经验：sub-agent ≈ "可被命名调用的子流程"；skill ≈ "嵌入提示词模板"。

---

## 与插件的关系

插件可以在 manifest 里声明 `agents: "./agents"`，子目录的 `.md` 文件就成为可用的子 agent，与你手写的用户级子 agent 完全一致，只是带 `pluginId` 标记。详见 [plugins.md](./plugins.md)。
