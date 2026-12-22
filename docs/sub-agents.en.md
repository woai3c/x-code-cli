# Sub-agents (the `task` tool) — Usage Guide

X-Code CLI supports sub-agent delegation through the `task` tool: the model
can hand an independent sub-task (research, code review, planning) to a
sub-agent with its own system prompt, isolated context window, and
optionally a different model. The sub-agent runs to completion and only
its final answer is folded back into the main agent — intermediate work
doesn't pollute the main conversation.

中文版：[sub-agents.md](./sub-agents.md)

---

## Built-in sub-agents

Three core sub-agents ship by default (plus the opt-in `browser`, and an internal `goal-verifier` used automatically by `/goal`):

| Name      | Best for                                                                  | Tool whitelist                                                  |
| --------- | ------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `explore` | Searching a large codebase for a symbol / keyword / call chain; read-only | `readFile`, `glob`, `grep`, `listDir`, `shell` (read-only only) |
| `plan`    | Given a task, explore the code and produce an implementation plan         | `readFile`, `glob`, `grep`, `listDir` (read-only)               |
| `worker`  | Implementing code changes, fixing tests, and running bounded tasks        | default full tool set (minus `task`, `askUser`, `exitPlanMode`) |

> Tool names are **camelCase** — they match the keys in `toolRegistry`
> (`packages/core/src/tools/index.ts`). The snake_case spellings
> (`read_file`, `write_file`, etc.) **don't match anything** and silently
> leave the sub-agent with an empty tool set.
>
> Built-in `explore` (and `goal-verifier`) enforce **both** `shellReadOnlyOnly`
> (every command segment must pass the read-only shell classifier, rejecting
> redirects, `tsc -b`, and any mutating/emitting command) and the keyword
> blocklist in `packages/core/src/agent/sub-agents/built-in.ts:SHELL_DENY_KEYWORDS`.
> Custom sub-agents can configure keyword blocklists via `shellRestrictions`
> in frontmatter.
>
> The `plan` built-in sub-agent produces a Markdown plan rather than switching
> the parent session's permission mode. The `/plan` CLI command/flag and the
> `plan` sub-agent are different things.

The main agent invokes them via the `task` tool:

```text
(the agent calls something like:)
task(subagent_type="explore", description="find all callers of formatDate",
     prompt="Search the repo for callers of formatDate(). Return paths + line numbers.")
```

The sub-agent runs in isolated context (capped by `maxTurns`) and returns
only its final assistant text. Token usage is accumulated into the main
session.

---

## Configuring sub-agent models (`/agent`)

Every sub-agent **inherits the main conversation's active model by default** (`inherit`). When using an architect-executor workflow (for example, keeping `explore` and `plan` on the main flagship model while setting `worker` to a faster or lower-cost coding model), configure models live without restarting via `/agent`:

- `/agent` — interactive two-step picker (choose `worker` / `explore` / `plan` or `All sub-agents`, then choose a model or `Inherit`)
- `/agent list` — list registered sub-agents and their effective models
- `/agent worker <model|inherit>` — set or reset `worker`'s model (aliases supported, e.g. `/agent worker sol`, `/agent worker inherit`)
- `/agent model <model|inherit>` — set or reset the default model for all sub-agents
- `/agent reset` — reset all sub-agents back to inheriting the main model

Settings persist in `~/.x-code/config.json` under `subAgentModels` and `subAgentModel`. Resolution precedence: `subAgentModels[name]` > custom `.md` frontmatter `model` > `subAgentModel` > parent session model (internal `goal-verifier` ignores the global `subAgentModel` fallback so auditing stays on the main model unless `subAgentModels["goal-verifier"]` is explicitly set).

---

## Browser automation

`browser` is an opt-in built-in sub-agent and is **not registered by
default**. It drives a real browser (powered by
[@playwright/mcp](https://github.com/microsoft/playwright-mcp)) for tasks that
`webFetch` / `webSearch` can't handle: logged-in pages, JS-rendered SPAs, form
filling, multi-step flows. It works primarily from the **accessibility tree**
(text-based, so it works across every provider, including non-multimodal
models); on vision-capable models it can also screenshot the page for
canvas / maps / charts and other visual-only content. A text-only model can
use a configured vision-capable provider to receive a text description.

Lightweight visual checking is independent: the main agent can use
`browserVisualCheck` for local web apps by default, without `/browser on`.

**Enable interactive Browser Use** (any of the three):

- At runtime: `/browser on` (hot — no restart; `/browser off` disables it and
  leaves the shared browser connection available when visual checks are still on)
- Session-only CLI flag: `xc --browser` (does not change saved config)
- Config: `"browser": { "enabled": true }` in `~/.x-code/config.json`

Automatic local visual checks default to on. Toggle them independently with
`/browser check-on` / `/browser check-off`, or set
`"browser": { "visualCheck": false }`.

**Reuse your already-open browser by default (signed-in state preserved)**:

X-Code defaults to `mode: "attach"`, attaching to your already-open Chrome or
Edge browser via remote debugging so existing cookies, SSO, and 2FA sessions
are reused without opening a blank browser.

1. Open `chrome://inspect/#remote-debugging` in Chrome (or
   `edge://inspect/#remote-debugging` in Edge) and check **Allow remote
   debugging for this browser instance**.
2. On first connect, approve the browser's remote-debugging permission prompt.
3. Exiting the CLI or running `/browser close` closes only the CDP WebSocket —
   it **never closes your real browser or existing tabs**, and the `browser`
   sub-agent is instructed not to close or disturb unrelated user tabs.

If no debuggable browser is running, interactive `browser` tasks report a
one-step setup hint instead of silently opening a blank browser. Local
`browserVisualCheck` calls automatically fall back to a temporary headless
isolated instance (`--isolated --headless`) so local UI checks never block your
workflow, and automatically upgrade to the attached browser once available.

**`/browser` commands**:

- `/browser` or `/browser status` — show enabled state, connection mode, live
  session status, and open-browser attach readiness (also reported by `/doctor`)
- `/browser mode <attach|auto|extension|managed|isolated>`:
  - `attach` (default): attach to an open Chrome/Edge instance; fail with setup
    instructions for interactive tasks when none is detected; fall back to
    headless isolated for local visual checks
  - `auto`: attach when an open browser is ready, otherwise fall back to a
    managed browser
  - `extension`: connect via the Playwright Browser Extension (with tab groups)
  - `managed`: launch a dedicated per-workspace persistent profile (guarded by
    a workspace profile lease)
  - `isolated`: launch an ephemeral in-memory browser per session
- `/browser attach <auto|chrome|msedge|http://127.0.0.1:9222>` — auto-detect an
  open browser, pick a specific Chromium channel, or connect to an explicit CDP
  endpoint (such as `--remote-debugging-port`, Electron apps, or SSH tunnels)
- `/browser headless <on|off>` — toggle headless launches for `managed` /
  `isolated` modes
- `/browser close` — disconnect the attached browser or close a managed browser

**Prerequisites**: Node and Chrome/Edge installed locally; no Chrome extension
is required for default `attach` mode. First use starts a pinned, tested
`@playwright/mcp` release with `--no-webmcp` and URL secret redaction enabled.
Optional config:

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

> `browser` defaults to `chrome`. Attach mode probes `chrome`, `chrome-beta`,
> `chrome-dev`, `chrome-canary`, and `msedge` channels; `managed` / `isolated`
> also accept `chromium`, `firefox`, and `webkit`. Set `"cdpEndpoint"` for an
> explicit CDP URL or `"profileDirName"` for `extension` mode. `vision` controls
> extra coordinate-based mouse controls while screenshots remain available.

The system prompt asks the model to choose between two paths:

- After visual web changes, the default-enabled `browserVisualCheck` opens a
  local `localhost` page in a temporary tab and returns one viewport screenshot
  plus deterministic DOM layout checks (horizontal overflow, broken images,
  blank body), console errors, and failed network requests (4xx/5xx/FAILED). It
  verifies the final URL before and after capture, rejects external redirects,
  closes the temporary tab by its stable Playwright Page identity, then restores
  the prior Page through the MCP tab API. Incomplete close/restore cleanup is
  reported explicitly. Navigation snapshots never enter model context, and the
  image is replaced with a short placeholder after the model has inspected it.
  Raw screenshot base64 is not written to `~/.x-code/projects/<project-key>/sessions/*.jsonl`;
  occasional MCP output files live only under the current system temp directory.
  Three consecutive checks without a file modification trip a circuit breaker; a
  successful edit resets it.
- Clicking, typing, authentication, and other multi-step flows require
  `/browser on` (or `xc --browser`) and use the interactive `browser`
  sub-agent. Older page snapshots embedded in prior browser actions are
  surgically pruned so only the newest snapshot stays in full context while
  keeping prior URLs, results, and errors. When hitting a login wall, 2FA,
  CAPTCHA, or sensitive submission, the `browser` sub-agent can pause in place
  via `askUser` so you can finish the step in the browser and resume without
  losing context.

This is a model decision, not a deterministic post-build hook, so it can be
skipped. You can explicitly ask for a visual check when verification matters.

**Isolation and security**: the full browser tool set (navigate / snapshot /
click …) remains private to the `browser` sub-agent. The main loop only exposes
the narrow `browserVisualCheck` interface. Both paths share one serialized
browser session. Attached sessions hide `browser_close`, disable page WebMCP
tool injection (`--no-webmcp`), and keep `browser_evaluate` and
`browser_file_upload` gated behind per-call confirmation ("yes" approves a
single call rather than the entire session). Screenshots, page content, console
logs, and network output are always treated as untrusted data, and common
secrets and terminal control sequences are scrubbed from diagnostics.

The `localhost` restriction covers only the top-level page and its final
redirects; it is not a network sandbox. The local application can still load
CDNs, APIs, or other external resources according to its own code. Enforce
offline behavior in the app or test environment when that is required.

---

## Writing custom sub-agents

Drop a `.md` file under either path:

| Scope   | Path                             |
| ------- | -------------------------------- |
| User    | `~/.x-code/agents/<name>.md`     |
| Project | `<cwd>/.x-code/agents/<name>.md` |

Loaded at startup; `/plugin refresh` also re-scans them mid-session
(custom sub-agents share the reload path with plugin-contributed ones).
Project-level wins over user-scope of the same name; both override
built-ins.

> **Windows paths**: `~/.x-code` maps to `%USERPROFILE%\.x-code`.

### File format

```markdown
---
name: my-agent # required; the model invokes this name in task()
description: One sentence on when to use this agent. The model reads this to decide. # required
tools: [readFile, grep, glob] # optional: whitelist of allowed tools (camelCase)
disallowedTools: [shell] # optional: deny on top of the whitelist
model: anthropic:claude-haiku-5-5 # optional: override the parent model (use a cheaper one)
maxTurns: 15 # optional: hard turn cap (default 30)
shellRestrictions: [rm, mv] # optional: keyword blacklist for shell commands (only meaningful when shell is in tools)
---

Your system prompt goes here. Can be multi-paragraph — this is the
entire "instruction set" the sub-agent receives.

If you want the sub-agent to know what tools it has, list them at the
end — but it's not required; the whitelist is enforced regardless.
```

`name` and `description` are required. Every optional field shown above is
also type-checked when present; an invalid file is skipped with a warning.

### Example: bench-runner

`~/.x-code/agents/bench-runner.md`:

```markdown
---
name: bench-runner
description: Run the benchmark suite once in isolation and report numbers + any regression
tools: [shell, readFile]
model: anthropic:claude-haiku-5-5
maxTurns: 8
shellRestrictions: [rm, sudo, npm publish]
---

Your task is to run the project's bench suite and report results.

1. Execute `pnpm bench` and collect the output
2. Read ./bench-baseline.json for baseline numbers
3. Compare: any operation slower than baseline by >10% counts as a regression
4. Format your output as plain text (no markdown):

   Bench results (vs baseline):
   - sort 1k: 12.3ms (baseline 12.0ms, +2.5%, OK)
   - sort 10k: 178.0ms (baseline 134.0ms, +32.8%, ⚠ regression)

   Verdict: 1 regression

Don't try to fix any regression — just report.
```

When you ask the main agent "run bench and see if anything regressed", it
auto-dispatches via task:

```text
> run bench and see if anything regressed
[agent calls task(subagent_type="bench-runner", ...)]
```

---

## Sub-agent constraints

1. **No recursion**: a sub-agent cannot call the `task` tool. The
   runtime rejects it.
2. **Shared AbortSignal**: Esc cancels the main agent and all running
   sub-agents simultaneously.
3. **Plan mode gating**: when the parent session is in plan mode, **only
   read-only sub-agents** (`explore`, `plan`, or custom sub-agents with an
   explicit read-only `tools` allowlist) may run — `worker`, `browser`, and
   unrestricted custom sub-agents are rejected before plan approval. Any
   sub-agent that does run in plan mode also has `writeFile`, `edit`, `shell`,
   `shellOutput`, `killShell`, and `exitPlanMode` stripped from its tool set.
4. **Rewind integration**: files edited or created by `worker` (or custom
   sub-agents) via `edit` / `writeFile` are recorded in the root session's
   checkpoints so `/rewind` rolls them back cleanly.
5. **Isolated context**: a sub-agent doesn't see the parent's message history.
   It receives its definition prompt, project knowledge, relevant recalled
   memory, and the `prompt` argument passed to `task()`.
6. **Shared token usage**: sub-agent token use rolls up into the
   parent's total.

---

## Writing `tools` and `disallowedTools`

- `tools: [...]` — whitelist. Only the listed tools are available.
  **Omitting `tools` = full tool set** (minus `task`).
- `disallowedTools: [...]` — blacklist. Applied on top of the whitelist.

A common read-only combo:

```yaml
tools: [readFile, glob, grep, listDir, webFetch, webSearch]
```

Shell access with dangerous-command guards:

```yaml
tools: [readFile, shell, glob]
shellRestrictions: [rm, sudo, npm publish, git push]
```

The full set of built-in tool names (**must be camelCase**, matching the
`toolRegistry` keys in `packages/core/src/tools/index.ts`): `readFile`,
`writeFile`, `edit`, `shell`, `glob`, `grep`, `listDir`, `webSearch`,
`webFetch`, `askUser`, `exitPlanMode`, `shellOutput`, `killShell`, plus
`activateSkill` (when skills are loaded) and `listMcpResources` /
`readMcpResource` / `<server>__<tool>` (when MCP is active). The `task` tool is
always denied (recursion guard), and root-only tools (`memorySearch`,
`browserVisualCheck`, `getGoal`, `updateGoal`, `listAgents`, `sendMessage`,
`toolSearch`) are never registered for sub-agents.

When `shell` is allowed, the runner automatically adds `shellOutput` and
`killShell` so background commands remain manageable. A definition that
denies either companion through `disallowedTools` is rejected. See
[shell-sessions.en.md](./shell-sessions.en.md).

---

## When to write a sub-agent — and when not to

**Yes**:

- Repetitive research / verification flows where you keep redoing the same prompt
- Offloading work to a cheaper model (haiku / glm-flash)
- Restricting tools to read-only / shell-only subsets
- Tasks with a fixed output format (bench reports, PR checklists)

**No**:

- One-off tasks (just say it in the main conversation)
- Tasks where the system prompt is nearly identical to general usage —
  use a [skill](./skills.en.md) instead

Rule of thumb: sub-agent ≈ "named callable sub-process"; skill ≈
"embedded prompt template".

---

## Relationship to plugins

A plugin's manifest can declare `agents: "./agents"`; the `.md` files
under that path become available sub-agents. They load identically to
hand-authored user-scope sub-agents, with a `pluginId` tag attached. See
[plugins.en.md](./plugins.en.md).
