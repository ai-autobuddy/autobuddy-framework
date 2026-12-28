<div align="center">
  <img src="docs/images/logo.png" width="88" alt="AutoBuddy Framework logo" />
</div>

<h1 align="center">AutoBuddy Framework</h1>

<p align="center"><strong>A place for AI agents to call home</strong><br/>
Local-first, pluggable agent host framework　｜　Scheduling · Orchestration · Notification · Security · Multi-device delivery</p>

<p align="center">
<a href="README.md"><b>中文</b></a> ・ <a href="README.en.md"><b>English</b></a>
</p>

<div align="center">

<a href="LICENSE" target="_blank" rel="noopener noreferrer"><img src="https://img.shields.io/badge/License-Apache%202.0-0F6E56?style=flat-square" alt="License" /></a>
<a href="https://github.com/ai-autobuddy/autobuddy-framework" target="_blank" rel="noopener noreferrer"><img src="https://img.shields.io/badge/Version-v0.3.2-185FA5?style=flat-square" alt="Version" /></a>
<a href="https://nodejs.org/" target="_blank" rel="noopener noreferrer"><img src="https://img.shields.io/badge/Node-%E2%89%A518-339933?style=flat-square&amp;logo=node.js&amp;logoColor=white" alt="Node" /></a>
<a href="https://www.electronjs.org/" target="_blank" rel="noopener noreferrer"><img src="https://img.shields.io/badge/Electron-3%20Layers-47848F?style=flat-square" alt="Electron" /></a>
<a href="https://github.com/ai-autobuddy/autobuddy-framework/pulls" target="_blank" rel="noopener noreferrer"><img src="https://img.shields.io/badge/PRs-welcome-D4537E?style=flat-square" alt="PRs welcome" /></a>

</div>

<div align="center">

<a href="#3-quick-start-from-first-run-to-first-line-of-code"><b>▶️ Run it in 3 minutes</b></a> ・ <a href="docs/integration-guide.md">📘 Integration guide</a> ・ <a href="examples/sample-minimal-host/index.js">🧩 Runnable example</a> ・ <a href="https://daniu-ai.com/autobuddy/">🖥️ Live demo</a>

</div>

---

## 📌 Introduction

AutoBuddy Framework is the open-sourced framework layer of AutoBuddy, the AI orchestration hub.

It is a genuinely multi-device AI scheduling-and-execution system for the One-Person Company (OPC); it natively supports multiple AI departments + multiple agent subsystems + multi-plugin integration to assemble an **AI legion** that stands ready for dispatch at any moment. (Sibling open-source shell-layer repository — the DaNiu-AI Agents layout foundation: [DaNiu-AI-Agents](https://github.com/ai-autobuddy/DaNiu-AI-Agents))

Beyond the agent capabilities of a traditional AI assistant, its core is a **foundation** where AI agents can move in, get scheduled, and be delivered: host lifecycle, task scheduling, workflow orchestration, unified notification, permission confirmation, and multi-device delivery are all owned by the framework, so integrators focus only on what they do best — and achieve a **private-deployment AI ecosystem loop**.

> 🟢 **In one line**: the framework keeps the pipeline running and the results collected; the LLM thinks; agents and subsystems execute; you **set the goal** and **make the final call**.

![AutoBuddy home screen](docs/images/00-home.png)

<p align="center"><sub>🖼️ Figure 1 — AutoBuddy home screen (light theme, real screenshot): switch among six departments with one click and state your goal in one sentence</sub></p>

### 🧾 At a glance

| Item | Detail |
| --- | --- |
| 🏷️ Name | `autobuddy-framework` |
| 🎯 Position | Local-first, pluggable agent host framework (framework layer; no subsystem business logic) |
| 📜 License | Apache-2.0 (trademarks and brand assets are not licensed) |
| 🟩 Runtime | Node.js ≥ 18; Electron three-layer structure (Main / Renderer / Preload secure bridge) |
| 🔖 Version | `v0.3.2` — cross-platform fixes for session storage and write-protected directories (works on Linux with the optional native dependency installed) + framework-layer incremental sync |
| 📦 This batch | 31 core modules + 3 runnable scripts + 1 integration example |
| 👥 For | AI agent teams · vertical capability providers · developers embedding AI into their own products |

> 🖼️ **About the screenshots**: the images below come from AutoBuddy's operation docs and the real product UI. **All are light-theme real screenshots**, used to illustrate interaction patterns; on-screen counts change between versions — for public figures refer to the <a href="https://www.daniu-ai.com/autobuddy/whitepaper.html" target="_blank" rel="noopener noreferrer">business whitepaper V5.0</a>.

### 🔗 Related links

| Resource | URL |
| --- | --- |
| 🌐 **Website** | <a href="https://autobuddy.com.cn/" target="_blank" rel="noopener noreferrer">https://autobuddy.com.cn/</a> |
| 🖥️ **Live web demo** | <a href="https://daniu-ai.com/autobuddy/" target="_blank" rel="noopener noreferrer">https://daniu-ai.com/autobuddy/</a> |
| 🧩 **Integrated client demo** | <a href="https://www.daniu-ai.com/client/" target="_blank" rel="noopener noreferrer">https://www.daniu-ai.com/client/</a> |
| 📘 Business whitepaper V5.0 | <a href="https://www.daniu-ai.com/autobuddy/whitepaper.html" target="_blank" rel="noopener noreferrer">https://www.daniu-ai.com/autobuddy/whitepaper.html</a> |
| 📖 Operation docs | <a href="https://daniu-ai.com/autobuddy/docs/" target="_blank" rel="noopener noreferrer">https://daniu-ai.com/autobuddy/docs/</a> |
| 💻 This repository | <a href="https://github.com/ai-autobuddy/autobuddy-framework" target="_blank" rel="noopener noreferrer">https://github.com/ai-autobuddy/autobuddy-framework</a> |
| 🧱 **Sibling repository** `DaNiu-AI-Agents` (the AI integrated-agent building: top-bar layout foundation + subsystem plugin spec) | <a href="https://github.com/ai-autobuddy/DaNiu-AI-Agents" target="_blank" rel="noopener noreferrer">DaNiu-AI-Agents</a> |

<p align="center">
  <a href="https://www.daniu-ai.com/client/" target="_blank" rel="noopener noreferrer">
    <img src="docs/images/06-client-demo.png" alt="AutoBuddy integrated client demo, real screenshot" width="900" />
  </a>
</p>

<p align="center"><sub>▲ <b>Integrated client demo</b>: the full client form under hub orchestration (light theme, real screenshot). Click the image to open <a href="https://www.daniu-ai.com/client/" target="_blank" rel="noopener noreferrer">www.daniu-ai.com/client/</a></sub></p>

> 💡 **Open in a new tab**: hold **Ctrl** (**⌘** on macOS) and click any link to open it without leaving this page.

### 💬 Community

| Group | Number |
| --- | --- |
| 💬 AutoBuddy-OPC open-source QQ group | **1137207843** |
| 🔀 LLM relay & scheduling QQ group | **1067994827** |
| 🔑 Source Token self-service QQ group | **1127592429** |

### 🎯 The problem it solves

| Pain point | The framework's answer |
| --- | --- |
| 🔴 **Agent silos**: each has its own UI, account, and runtime — users hunt, register, and learn each one | Unified host management; once a capability moves in, it's visible and schedulable |
| 🟠 **Reinventing the wheel**: scheduling, notification, permissions, multi-device — every agent rebuilds them | The framework provides all six once; integrators fill in one 6-field table |
| 🟡 **Black-box execution**: a spinner for ages with no idea what's happening | 7 main states + 23 real-time event types, three-layer presentation, fully traceable |
| 🟣 **Lost work on interruption**: a dropped connection or closed page wastes tens of minutes | Resume from checkpoints; only re-dispatch the part that broke |
| 🔵 **Data distrust**: sessions and artifacts stored on someone else's server | Zero-retention architecture: content lands only on your machine; the server stores only metadata |

![Operation docs "Chat & tasks", real screenshot: three ways to assign a task in one sentence](docs/images/01-chat-and-tasks.png)

<p align="center"><sub>🖼️ Figure 2 — operation docs "Chat & tasks" (light theme, real screenshot): just say it / quick tags + details / ＠ and / commands — three ways to assign a task</sub></p>

### 👥 Who it's for

| Audience | What you take away |
| --- | --- |
| 🧠 Teams with an AI agent / vertical capability | Integrate via the 6-field `SUB_META`; instantly get scheduling, orchestration, notification, permissions, multi-device delivery |
| 🛠️ Developers embedding AI into their own product | Open API: change a single `base_url` and the OpenAI SDK works out of the box |
| 📚 Engineers who want to read framework source and suggest improvements | 31 modules to read, file issues, and open PRs |
| 🏢 Teams that care about data sovereignty | Zero retention + four self-hosted storage channels; you choose where artifacts land |

### 📑 ✨ What you get

- 🧩 **Capability packs first**: fully equipped from the start, no reliance on personal prompting skill
- 🎛️ **Clear division of labor**: the hub directs / the LLM thinks / agents and subsystems execute
- 👀 **Visible execution**: every step has a name, a state, a timestamp; collapsible and traceable
- 🔁 **Resumable on failure**: closed pages, dropped connections, and sleep never waste finished work
- 🛡️ **Data sovereignty**: zero retention is an architectural constraint, not a privacy-policy promise
- 🔌 **Low integration cost**: register a subsystem with 6 fields; a single `POST /v1/tool/call` exposes it externally

---

## Table of contents

| Section | Section | Section | Section |
| --- | --- | --- | --- |
| 📌 Introduction | 🧭 [1. What it is](#1-what-it-is) | 🧱 [2. Boundaries](#2-boundaries-open-framework-not-subsystems) | ▶️ [3. Quick start](#3-quick-start-from-first-run-to-first-line-of-code) |
| 🏗️ [4. Why a framework](#4-why-a-framework) | ⚙️ [5. How it works](#5-how-it-works-from-a-sentence-to-delivery) | 🚀 [6. Advantages](#6-advantages) | 📦 [7. Repo layout](#7-repo-layout) |
| 📊 [8. Measured parameters](#8-measured-parameters) | 🌐 [9. Ecosystem scale](#9-ecosystem-scale) | 🔌 [10. Integration paths](#10-integration-paths) | 🎬 [11. Typical playbooks](#11-typical-playbooks) |
| 🛡️ [12. Data privacy & compliance](#12-data-privacy--compliance) | 🗺️ [13. Roadmap](#13-roadmap) | 🤝 [14. Contributing](#14-contributing) | 📄 [15. License & credits](#15-license--credits) |

---

## 1. What it is

Today's AI agents are mostly **islands**: each has its own UI, account, and runtime. To use one, a user must find it, register, and learn it; for an agent to be useful, it has to rebuild all the engineering unrelated to its core capability — scheduling, notification, permissions, multi-device.

AutoBuddy Framework solves these engineering problems once, letting an agent **move into a building that's already built** and focus only on its own capability.

> **A local-first, pluggable host framework for AI agents.** It owns host lifecycle, task scheduling, workflow orchestration, unified notification, permission confirmation and cross-device delivery — so an agent only needs to bring its own capability.

△ It is the **framework layer** of an AI orchestration hub, not yet another chat tool
・ It doesn't compete with any agent on capability; it **assigns the right job to the right executor**
○ You only set the goal and make the final call

**The product form it serves — the One-Person Company (OPC)**: a business run by one person (or a tiny team) using AI and automation to complete full workflows. What distinguishes it from freelancing or a traditional sole proprietorship is **whether you own a reusable, scalable business system**. The test is a single question: **if you took a month off, would the business still run?**

A traditional company thinks "I need this done, so I'll hire someone"; a one-person company thinks "I need this done, so I'll **call a department**". The former's cost grows linearly with volume; the latter's is nearly constant. Process-design ability thus replaces hiring ability as the founder's core skill.

---

## 2. Boundaries: open framework, not subsystems

| ✅ Open (framework layer) | ✕ Not in this repo (business & application layer) |
| --- | --- |
| Framework shell: host management, task scheduling, orchestration, unified notification, permission confirmation, multi-device delivery | Each subsystem's business logic and private code |
| Subsystem integration spec and extension-point definitions | Internal model-pool composition and routing strategy |
| Data-structure specs for experts / skills / plugins / knowledge bases | Server-side orchestration and runtime configuration |
| Local service interface definitions | Production deployment config and connection secrets |
| Cross-device protocol (mobile ↔ desktop) | Brand assets and trademark rights |

> The foundation can be shared; each house has its own deed. What we open is a base that can hold countless agents — not every business that runs on top of it.

This repository **does not contain** any subsystem's business logic, **nor** a complete, independently runnable product. For public details, see appendix B of the whitepaper.

---

## 3. Quick start: from first run to first line of code

This chapter does one thing: within five minutes you'll **see the framework actually working**, and know where your next line of code goes.

### 🚀 3.1 Confirm the environment in 30 seconds

```bash
git clone https://github.com/ai-autobuddy/autobuddy-framework.git
cd autobuddy-framework
npm install

npm run verify      # read-only self-check: 31 modules + SPDX headers + compliance files
npm start           # minimal service skeleton, default 127.0.0.1:5180
```

`npm start` exposes only two endpoints to confirm the skeleton runs:

```bash
curl http://127.0.0.1:5180/health     # {"ok":true,...}
curl http://127.0.0.1:5180/v1/docs    # endpoints available in this batch and what's next
```

▪ Measured `npm run verify` output after cloning: `core/ 20 modules`, `server/ 11 modules`, `31 modules / 679 KB`, `OK` — seeing `OK` means your environment is correct (KB depends on checked-out line endings; CRLF checkouts on Windows read slightly higher, which is normal)
▪ `npm test` runs the full security and functional suite (56 tests), covering local file boundaries, network transfer limits, session persistence, scheduler structured validation and action allowlists, and WebView permission tiers
▪ The port can be overridden with `AB_FRAMEWORK_PORT`, the bind address with `AB_FRAMEWORK_HOST`
▪ **No runtime dependencies** except `qrcode`; `better-sqlite3` is optional and degrades gracefully if it can't be installed, with no functional impact

Two more scripts show what's already in the framework:

```bash
npm run example      # prints and validates a 6-field SUB_META example (data contract; starts nothing)
npm run example:bus  # runnable minimal host: task-bus concurrency and timeout release
```

### ✍️ 3.2 Write your first orchestrated task

The code below is **fully runnable**, not a sketch. It uses only three modules — pure Node, no Electron, no config files.

Create a file (e.g. `my-first-host.js`) in the repo root:

```js
const { TaskBus } = require('./core/task-bus.js');
const { initOrchestrator, run } = require('./core/orchestrator.js');
const events = require('./core/event-bus.js');

(async () => {
  // ① Task bus: separate CPU / IO pools with throttling; pool slots are always released on timeout
  const bus = new TaskBus({ cpuLimit: 2, ioLimit: 4 });

  // ② Hand the bus to the orchestrator so every step is scheduled through it
  initOrchestrator({ taskBus: bus });

  // ③ Subscribe to events to see when each step completes
  events.subscribe('orch.step.done', (e) => {
    console.log('[step]', e.payload.stepId, e.payload.ok);
  });

  // ④ Describe a three-step plan: a and b have no deps (same layer, parallel); c depends on both
  const result = await run({
    name: 'first-run',
    steps: [
      { id: 'a', sub: 'demo', pool: 'io', run: async () => 'item-1' },
      { id: 'b', sub: 'demo', pool: 'io', run: async () => 'item-2' },
      {
        id: 'c', sub: 'demo', pool: 'cpu',
        needs: ['a', 'b'],                                    // ← dependency declaration
        run: async (ctx) => ctx.steps.a.output + '/' + ctx.steps.b.output
      }
    ]
  });

  console.log('ok =', result.ok, '| runId =', result.runId);
  console.log('c  =', result.results.c);
})();
```

```bash
node my-first-host.js
```

Real output (measured locally, pasted verbatim):

```
[step] a true
[step] b true
[step] c true
ok = true | runId = R1
c  = { ok: true, output: 'item-1/item-2' }
```

**What each piece of this code does**

| Code | What it does | What you no longer write yourself |
| --- | --- | --- |
| `new TaskBus({ cpuLimit, ioLimit })` | Two pools throttled separately; each pool further split by per-subsystem quota | Concurrency control, queues, slot release |
| `initOrchestrator({ taskBus })` | Lets the orchestrator run every step through the bus | Scheduler glue code |
| `needs: ['a','b']` | Declares dependencies; independent steps run in parallel on the same layer | Topological sort, cycle detection |
| `ctx.steps.a.output` | Injects an upstream step's return value downstream | Inter-step argument passing, state machine |
| `events.subscribe('orch.step.done')` | Emits an event on every step completion | Progress reporting, log instrumentation |

**Three easy traps**

▪ `run` returns `{ ok, runId, results, error? }`. **Each step's outcome is recorded separately**: `results.c.ok` being true only means c succeeded — it doesn't prove a and b did; check `results.a.ok`
▪ The default is `onStepFail: 'abort'` — any failing step aborts the whole run; for "continue on failure and review later", pass `onStepFail: 'continue'`
▪ Slot release has three exits (normal return / throw / timeout) by design. If in a **pure Node script** you `await` a task that never returns, the timeout callback won't fire (an internal `unref` side effect) — you need your own keep-alive timer; see the comment near line 66 of `examples/sample-minimal-host/index.js`

### 🧭 3.3 Three paths from here

Having run the above, you know what the framework looks like. Next, pick by your actual need:

| What you want | Where to look next | Starting file |
| --- | --- | --- |
| Just add one or two capabilities into an **existing project** | `require` a single module directly; no need to adopt the whole stack | [`core/task-bus.js`](core/task-bus.js), [`core/self-heal.js`](core/self-heal.js); see [Integration guide · §1](docs/integration-guide.md) |
| **Register a subsystem** into a host | Fill in the 6-field `SUB_META`; no framework changes | [`examples/sample-tool-advisor/index.js`](examples/sample-tool-advisor/index.js) |
| Build a **full host**: multiple subsystems + crash isolation + multi-device | Integrate layer by layer in the five-layer order (concurrency → host → orchestration → permission → delivery) | [docs/integration-guide.md](docs/integration-guide.md) |

**A note on the "standard answer"**

Of the 20 modules in `core/`, **17 can be `require`d directly in pure Node** (measured file by file locally) — loadable, testable, and portable on their own; **2 hard-depend on Electron** — `subsystem-host.js` and `resource-manager.js`, which won't even load without Electron. `self-heal.js` and `scheduler.js` are **lazily loaded**: they don't hard-`require('electron')` at the top but pull it in via `try/catch` when used, so pure Node can `require` and unit-test them, though actually running them needs a host. For your first integration, **start with the pure-Node batch** to skip the host setup. The full list (with three tiers of "how it loads") is in [Integration guide · §5](docs/integration-guide.md).

**Release-stage note**: this repo is in the first "open framework shell" batch, exposing **framework-layer core module source**; `web/src/` is still a placeholder, and business endpoints and the full runtime are not part of this batch. The scripts above are a **real, runnable minimal skeleton**, not a complete product. The CLI scaffold is being added in batches (see [Roadmap](#13-roadmap)).

---

## 4. Why a framework

### 📦 △ An agent building its own wheels repeats six things

| Engineering problem | Provided by the framework | So integrators needn't rebuild |
| --- | --- | --- |
| Host management | Crash detection, circuit-breaking, resource reclamation | Your own daemon and isolation logic |
| Task scheduling | Scheduled / interval / event triggers, persisted tasks | Your own timers and recovery logic |
| Workflow orchestration | Multi-step dependencies, conditional branches, DAG cycle detection | Your own state machine |
| Unified notification | Multi-channel message routing and alerts | Integrating every push channel yourself |
| Permission & confirmation | Sensitive-action re-confirmation, permission-mode management | Designing your own auth dialogs and allowlists |
| Multi-device delivery | Desktop / web / mobile state sync and remote command | Your own long-lived connections and device binding |

> A good framework doesn't make itself stronger — it makes every agent that moves in stronger than it was alone.

### 🧬 ・ Three-layer architecture

```
        ┌────────────────────────────────────────────────────┐
        │  You  ○ set the goal (start)     ○ final call (end) │
        └──────────────────────┬─────────────────────────────┘
                               ▼
        ┌────────────────────────────────────────────────────┐
        │  Renderer  ○ web · desktop · mobile                 │
        │  Preload   ○ contextBridge allowlisted secure bridge│
        └──────────────────────┬─────────────────────────────┘
                               ▼  ipcMain.handle / ipcMain.on
        ┌────────────────────────────────────────────────────┐
        │  Main Process  ○ host · scheduling · orchestration  │
        │  core/         ○ 20 modules                         │
        └──────────────────────┬─────────────────────────────┘
                               ▼
        ┌────────────────────────────────────────────────────┐
        │  Local services ○ BFF · engine · MCP · snapshot     │
        │  server/        ○ 11 modules                        │
        └──────────────────────┬─────────────────────────────┘
                               ▼
        ┌────────────────────────────────────────────────────┐
        │  Subsystems / agents ○ supplied by integrators      │
        └────────────────────────────────────────────────────┘
```

△ **Three-layer structure**: Main Process + Renderer Process + Preload secure bridge, with separated responsibilities
・ **Security boundary up front**: the front end never touches runtime capabilities directly; everything is exposed via the `contextBridge.exposeInMainWorld()` allowlist
○ **No public exposure needed**: the desktop builds a WebSocket long-lived connection to mobile via a relay, so it can be commanded remotely

### 🏛️ ○ Three roles, no overstepping

| Role | Responsible for | Key trait |
| --- | --- | --- |
| AutoBuddy hub | Full-pipeline command: intent recognition, data gathering, validation, decomposition, orchestration, merging results | Doesn't do the work itself; keeps the pipeline running and results collected |
| LLM brain | Plan reasoning: turns vague requirements into executable paths and steps | Produces only plans, never delivers directly — avoids "thinking while doing" drift |
| Agents + subsystems | Actual execution: dispatch by task nature, each to its strength | Clear division among reasoning / decomposition / hosting / expression; 21 subsystems on call |

> The ceiling of capability depends not on how strong a single model is, but on **whether the system knows how to divide labor**.

### 🔄 ○ Capability-to-module map

This table maps framework capabilities to **real source files** in this repo, for easy per-module reading.

| Capability | Where in this repo | What it does |
| --- | --- | --- |
| Host lifecycle | `core/proc-host.js`, `core/subsystem-host.js`, `core/resource-manager.js` | Crash detection, circuit-breaking, resource reclamation — keeps a subsystem from taking down the host |
| Task scheduling | `core/scheduler.js`, `core/task-bus.js` | Scheduled / interval / event triggers; atomic task persistence, auto-recovery on restart |
| Workflow orchestration | `core/orchestrator.js`, `server/orch-parse.js` | Multi-step dependencies and conditional branches; DAG traversal with step caps and cycle detection |
| Unified notification | `core/notify-center.js`, `core/event-bus.js` | Multi-channel routing and event pub/sub |
| Permission & confirmation | `core/dn-approve-gate.js`, `core/skill-loader.js`, `core/dn-changes-main.js` | Sensitive-action re-confirmation (fail-closed), per-skill tool allowlists, an audit trail for every decision |
| In-shell browsing · remote execution | `server/shell-browse.js` | Hands browse actions to the shell's real view and turns results into model-readable text |
| Capability engine | `server/local-tools.js`, `server/mcp-hub.js`, `server/mcp-protocol.js` | Local capability registration, MCP protocol and authorization loop |
| Browser automation | `server/browser-driver.js`, `server/sandbox.js` | Self-built CDP bridge (zero third-party browser libs); pre-write snapshot and full rollback |
| Self-healing & fault tolerance | `core/self-heal.js`, `core/dn-changes-main.js` | Backoff retry on failure, checkpoint resume, change auditing |
| Knowledge retrieval | `server/session-store.js` | Session snapshots and reconnect recovery (full-text search opens in batches) |

---

## 5. How it works: from a sentence to delivery

This is the core diagram of the whole system: **from one sentence you say, to files produced and actions taken, through twelve stages**. Understand it and you understand how automation actually works for you.

### ⚙️ 5.1 The twelve-stage pipeline

| Phase | Stage | What happens here | Who |
| --- | --- | --- | --- |
| 1 · Intake & capability integration | `01` You invoke | State your goal in plain language — no prompt skills, no model picking; optionally tick experts / skills / tools to use | **You** |
| 1 · Intake & capability integration | `02` Capability-pack assembly | The six departments' built-in knowledge, plus the capabilities you ticked, packaged into a "capability pack" sent with your instruction | Hub |
| 1 · Intake & capability integration | `03` Hub takes over | Identifies the task type (e.g. a "content + acquisition" compound task), summons the relevant departments, and queues execution | Hub |
| 1 · Intake & capability integration | `04` Resource form | Auto-generates a structured form collecting product, selling points, audience, platform, style, and other essentials at once | Hub |
| 2 · Completion & dispatch | `05` Parameter completion | Validates gaps and suggests values, flags contradictions — avoids "AI running wild on incomplete info" | Hub |
| 2 · Completion & dispatch | `06` LLM brain thinks | Picks a model for the job and produces an execution plan with **ordering, dependencies, and risk flags**; plans only, no delivery | LLM brain |
| 2 · Completion & dispatch | `07` Multi-task allocation | Splits the plan into independent subtasks: parallel where possible, queued where ordered, never blocking each other | Hub |
| 2 · Completion & dispatch | `08` Invoke agents | Dispatches to the best-suited top agents: deep reasoning, automation decomposition, long-term hosting, international expression | Agent fleet |
| 2 · Completion & dispatch | `09` Invoke subsystems | Content production, growth, customer service, and other scenarios are handled by subsystems on call — 21 dispatched as needed | Subsystem fleet |
| 3 · Collection & delivery | `10` Partial results return | Results stream back in stages; every step's state is visible live (running / done / failed), failures auto-retry | System |
| 3 · Collection & delivery | `11` Merge results | Deduplicate, unify tone, fill missing structure — merges scattered outputs into one ready-to-use deliverable | Hub |
| 3 · Collection & delivery | `12` Deliver to you | Produces files (docs / images / video / slides) and performs real actions (publish / list / edit pages / upload to server); the final call is still yours | **You** |

○ **You're only needed at the first and last stages.**
△ The split between `08` and `09`: agents do the heavy "think it through, work it out" work; subsystems "get it done in a concrete business scenario" — both dispatched by the hub, not piled onto one model.
・ `12` also has an **artifact gate**: lookup actions like web search and page fetching aren't forced into a file — they go into a collapsible citation strip; only genuinely authored results enter the artifact panel.

### 👁️ 5.2 Capability packs first: the start is not a blank page

The most overlooked — and most valuable — stage is `02`. The generic approach starts from an empty dialog, where users supply background, craft prompts, and figure out the method. AutoBuddy starts from **the six departments' built-in knowledge** — industry methodology, business frameworks, scenario playbooks — plus the connectors, experts, skills, and tools you tick, packaged into a capability pack sent with your instruction.

| Dimension | Starting AI from scratch | Starting from AutoBuddy capability packs |
| --- | --- | --- |
| Starting point | Empty dialog; half an hour of background first | The six departments' existing knowledge and methods |
| What you do | Write prompts, pick tools, organize flow | State the goal + tick the capabilities to use |
| Execution quality | Depends on how well you "feed" it | Depends on system division of labor, not personal skill |
| Reusability | Every new session starts from zero | Capability packs can be saved, reused, and stacked |

> Others start from an empty dialog; you start from a fully assembled team.

### 🩹 5.3 Three capability tiers: from single skill to closed-loop autonomy

| Tier | Form | Typical scenario | Your role |
| --- | --- | --- | --- |
| L1 Single skill | Invoke one skill, finish one concrete thing | Turn this transcript into meeting minutes | Instruct, review, refine |
| L2 Department collaboration | Skills chained into a pipeline, auto-relayed within a department | Research → draft → polish → image suggestions | Set flow rules, spot-check output |
| L3 Closed-loop autonomy | Cross-department orchestration across six departments, from topic to distribution advice | This week's topic → draft → visuals → marketing strategy | **Only decide at the end — but you must decide** |

Even at L3, **two things are never outsourced**: **taste** (AI can give you 10 titles, but only you know which sounds like you) and **responsibility** (once content goes out, you bear the consequences). It's your ship — AI rows, you steer.

### 🧠 5.4 Six departments and cross-department orchestration

| Department | Category | Core duty | Key value |
| --- | --- | --- | --- |
| 🏛️ Admin office | Daily work | Documents, meeting minutes, todos, decision support | Saves you time immediately |
| ⚙️ Full-pipeline workflow engine | Automation | Pipeline orchestration, scheduled triggers, info aggregation | Eliminates repetitive work once and for all |
| 💻 Technical partner | Coding | Websites, scripts, tools, code review | Turns ideas into running things the same day |
| 🎨 Brand & visual | Design | Covers, illustrations, visual standards | Even a small business gets brand polish |
| 📺 Media group | Smart multimedia | Research, writing, style transfer, de-AI-ification | Produces great content |
| 📣 Growth & marketing | Marketing & acquisition | Social marketing, content marketing, ads, private-domain ops | Sells the content |

The first four keep the company running, the fifth makes the product, the sixth sells it.

![Six departments as an AI team, real screenshot](docs/images/02-six-departments.png)

<p align="center"><sub>🖼️ Figure 3 — six departments in place as an "AI team": each department can be assigned independently and its status checked</sub></p>

| Pipeline | Orchestration path | Problem solved |
| --- | --- | --- |
| Daily content | Workflow engine (scheduled trigger) → media group (draft) → brand & visual (images) → growth (titles) | Steady output, never breaks |
| Acquisition & conversion | Technical partner (landing page) → media group (case study) → growth (conversion hooks + AEO/GEO) | Users come to you |
| Multi-platform distribution | Media group (master draft) → growth (N platform-specific rewrites) → brand & visual (images per size) | One piece of content, every platform |

### 📡 5.5 Two closed loops: creation and marketing

```
       Creation loop · Media group
       Research → deep draft → style transfer → de-AI → great work
                          ↓
       Marketing loop · Growth & marketing
       Social → content → ads → private domain → acquisition
                          ↓
       Deal · You
       Inquiry → you take it personally → close → repurchase → feeds next topic
```

Both loops must close — a missing one breaks the chain. Creation-only means "well written but unseen"; marketing-only means "loud but no substance". **Of the six departments, only "you" touches the outside world** — that's a product-level constraint, not a suggestion.

### 📤 5.6 Scheduling & orchestration engine (public technical detail)

| Item | Parameter / structure | Design intent |
| --- | --- | --- |
| Trigger types | `daily` fixed-time · `interval` interval · `event` event subscription · `once` one-shot | Multiple triggers under one engine |
| Plan structure | `{ name, onStepFail, steps[] }` — 4 fields | Serializable, easy to persist |
| Step structure | `{ id, sub, pool, name, needs[], run }` — 5 fields | Supports multi-step dependency orchestration |
| Task persistence | Atomic write: write `.tmp` first → replace `sched-jobs.json` | Auto-recovery on restart; interruption never corrupts |
| Restart recovery | Load on start + rebuild triggers; expired `once` tasks auto-skipped | Never lose task config |
| Scheduled check | Periodic poll + within-minute dedup mark | Avoids duplicate triggers at the same moment |
| Interval floor | `Math.max(5000, everyMs)`, minimum 5 seconds | Prevents misconfigured high-frequency jobs from overloading the system |
| Workflow nodes | `llm` model call · `tool` capability call · `condition` conditional branch | DAG traversal with step caps and cycle detection |

One automation can have many steps, run in order with each step's output feeding the next; a single step's failure can continue or abort, with up to three automatic retries. This isn't a "scheduled reminder" — it's **a business pipeline that runs itself to completion**.

![Automation templates, real screenshot](docs/images/03-automation-templates.png)

<p align="center"><sub>🖼️ Figure 4 — automation templates: scheduled / interval / event triggers, grouped by department, start with one click</sub></p>

![Workflow canvas, real screenshot](docs/images/04-workflow-canvas.png)

<p align="center"><sub>🖼️ Figure 5 — visual workflow canvas: start → condition / tool / model nodes → end</sub></p>

### 📊 5.7 Execution transparency: no more black box

| Layer | What you see | Design intent |
| --- | --- | --- |
| Fine-action layer | Step bar and timeline: "reading file…", "edited file +12 −3"; long processes collapsible | Detail is inspectable but doesn't crowd the screen |
| Sub-agent layer | Each sub-agent's name, state, and conclusion summary, always visible, not collapsed | Collaboration is visible, not one agent grinding alone |
| Summary layer | A per-round summary card aggregating output file count and key conclusions, with artifact links | Get the conclusion and deliverables at a glance |

・ **Seven main states**: queued / planning / waiting / generating / delivering / done, plus failure / retry / interrupted branches
・ **23 real-time event types**: model switch, tool call, sub-agent dispatch, file output, reasoning, error retry, queueing, and more — every action traceable
・ **Orchestration tiers**: light direct answers for small talk; step-by-step display for single tasks; complex tasks are decomposed first, sub-agents run in parallel, then merged and deduplicated
・ **Artifact threshold**: real write-type output, sufficient word count, and structural completeness — all three required to generate a file; lookups aren't forced into files
・ **Waiting is transparent too**: the queue shows how many are ahead and the ETA, cancellable anytime; longer waits offer an upgrade entry

> What reassures people isn't how smart the AI is, but that you can **see** it working.

### 🚀 5.8 Fault tolerance and three-layer self-healing

| Interruption / failure | What the framework does | What you feel |
| --- | --- | --- |
| Close page / restart browser | Unfinished answers stay on your machine, resumable within 24 hours, and it tells you where it stopped | Come back and continue, no need to re-ask |
| Dropped connection / background / sleep | Continuous heartbeat during execution so long tools aren't cut off mid-way; on reconnect, the missed half is resent | A brief disconnect doesn't affect the result |
| Truly unresumable | Reports the error honestly — **never pretends it finished** | You won't be fooled by a fake success |
| Conversation grows long | Auto-compresses context past a threshold, without extra model calls | Long tasks don't fail from "not fitting" |

| Self-healing layer | What it does | What it prevents |
| --- | --- | --- |
| Layer 1 · danger interception | Intercepts high-risk commands like delete, format, rollback — blocks and logs | Irreversible damage from runaway automation |
| Layer 2 · failure backoff | Retries with 60 / 120 / 240-second backoff on failure; stops and marks pending if still failing | Infinite retries, or permanent halt after one failure |
| Layer 3 · visible heartbeat | The scheduler heartbeats continuously; the dashboard shows "online · last heartbeat"; unauthorized / authorized-but-silent / unreachable are reported separately | "Is the service down?" left to guesswork |

｜ Timeout → one-click retry, completed steps not wasted ｜ Error → plain-language cause + actionable advice ｜ Mid-stop → finished parts kept as-is, resumable or re-runnable per stage ｜

> A reliable AI isn't one that never breaks, but one where **you don't start over after a break**.

### 🪜 5.9 Knowledge & memory: conversation is not a consumable, it's a compounding asset

| Layer | Mechanism | What it solves |
| --- | --- | --- |
| Passive accumulation | Methodology / pitfalls / business rules structured into tabular reports in the artifact panel | Reuse directly on new tasks; never hit the same pit twice |
| Active memory | Active retrieval, revision, forgetting, session summaries, cross-session todos | "Where did we get to?" answered without asking you; guards against memory pollution |
| Three-tier knowledge base | Tier A local keyword full-text index · Tier B vector semantics (recall across synonyms) · Tier C external knowledge-base integration | Your existing data stays where it is |

Results from all three tiers are fused via **RRF re-ranking** and labeled with which tiers they hit — you see why it answered that way. When you adopt a result, the system remembers it's more useful and weights it next time: **the more you use it, the sharper it gets — fully explainable**.

### 🌊 5.10 Cross-device communication: away but still present

| Item | Structure | Note |
| --- | --- | --- |
| Message types | 10: `auth` / `mp_auth` / `mp_bind` / `gen_bind_code` / `mp_ask` / `mp_status` / `mp_result` / `mp_mirror` / `ping` `pong` / `mp_error` | Full command loop + channel keep-alive |
| Topology | WebSocket long-lived connection: mobile → relay → desktop | Desktop needs no public exposure to be commanded |
| State feedback | `mp_ask` → `mp_status` (multi-stage) → `mp_result` → `mp_mirror` | Not "sent and forgotten" |
| Device binding | Scan → `gen_bind_code` → relay validation → `mp_bind` device authorization | Bindings maintained centrally by the relay |

Whether the founder is on a high-speed train, on-site with a client, or on vacation, they can still dispatch work, stop long tasks, and save good output back to the knowledge base; desktop workflows keep running, both ends mirrored with real-time state sync.

![Remote control from mobile, real screenshot](docs/images/07-mobile-control.jpg)

<p align="center"><sub>🖼️ Figure 6 — the AutoBuddy desktop main screen reads the same way: "Chat & tasks" in the left column, the workspace in the middle, and a virtual mouse lets you click directly</sub></p>

### 🛠️ 5.11 Delivery: five artifact types + five real actions

| Artifacts | Real actions |
| --- | --- |
| Documents / reports | Public publishing |
| Images / posters | Product listing |
| Video / audio | Webpage editing |
| Tables / data | Server upload |
| Presentations | Data sync |

**The final step is always your confirmation.** Local files and desktop operations happen only on your own machine; these capabilities don't exist server-side — not "we won't allow it", but your files simply aren't on the server.

---

## 6. Advantages

### 🔌 6.1 At a glance

| Dimension | Traditional DIY | AutoBuddy Framework |
| --- | --- | --- |
| Starting point | Empty dialog, re-explaining background each time | Six departments' built-in knowledge + reusable capability packs |
| Organization | Saved per tool, manually chained | Organized per **deliverable**, departments auto-relay |
| Division of labor | One model bears every task | Hub directs / LLM thinks / agents and subsystems execute |
| Process | Spinning black box, unknown activity | 7 main states + 23 event types, three-layer traceable presentation |
| Interruption | Start over | Resume from checkpoint, re-dispatch only the broken part |
| Scheduled tasks | Fail silently, discovered later | Three-layer self-healing: danger interception + backoff retry + visible heartbeat |
| Data | Process and artifacts often land server-side | Zero retention: content only on your machine; server stores only metadata |
| Multi-device | Each end its own stack | Unified relay; mobile is a full command center |
| Integration cost | Build scheduling, notification, permission, multi-device yourself | Fill in one 6-field `SUB_META` table to integrate |

### 📐 6.2 Nine core advantages

① 🟢 **Capability packs first** — fully equipped from the start, no reliance on personal prompting skill
② 🔵 **System division over single-point capability** — the ceiling depends on division of labor, not on one model's strength
③ 🟣 **Visible execution** — every step has a name, state, timestamp; collapsible and traceable
④ 🟠 **Resumable on failure** — closed pages, dropped connections, sleep never waste finished work
⑤ 🔴 **Three-layer self-healing** — scheduled tasks no longer fail silently
⑥ 🛡️ **Clear data sovereignty** — zero retention is an architectural constraint, not a privacy promise
⑦ 📍 **Bounded local capability** — desktop-only capabilities are naturally excluded externally; they simply don't exist on the server
⑧ ⚡ **Very low integration cost** — register a subsystem with 6 fields; one `POST /v1/tool/call` exposes it
⑨ 🔁 **Two-way channels** — capabilities can "move in" and be "called out"; the ecosystem isn't one-way supply

### 🌐 6.3 Three tiers of compute

| Tier | Position | What it solves |
| --- | --- | --- |
| Auto | Auto-scheduling; no compute worries to start | "Dare to begin" |
| Curated | For key deliverables, more professional reasoning and longer context | "Deliverables you can present" |
| Custom | Your own models, private parameters, dedicated routing | "Compute as your own asset" |

The external model-selection scheme is uniformly **`auto` + custom models**, never exposing upstream real model identifiers.

### 🎬 6.4 Five-step scheduling pipeline (gateway side)

```
① Request intake → ② Smart routing → ③ Protocol conversion → ④ Fault-tolerant dispatch → ⑤ Result return
   Unified entry    Match by task     Unified protocol    Retry /           Unified format
                     type             translated native   Key rotation /    usage recorded
                                         format          fallback
```

Unified intake, unified protocol, smart routing, automatic fallback, multi-key rotation, usage statistics, and permission isolation are all governed at the gateway; business code is written once, and model upgrades need no rewrite.

---

## 7. Repo layout

| Path | Contents | Count |
| --- | --- | --- |
| `core/` | Desktop main-process framework modules: host, scheduling, orchestration, notification, permission, self-healing, update | 20 `.js` |
| `server/` | Local service capability layer: tools, MCP, browser driver, pre-write snapshot, sessions, ASR | 11 `.js` |
| `web/src/` | Front-end projection area (placeholder, opens in batches) | Placeholder |
| `scripts/serve.js` | Minimal local service skeleton: `/health` `/v1/docs` | 1 |
| `scripts/verify.js` | Read-only self-check: modules, SPDX headers, compliance files | 1 |
| `scripts/build-web.js` | Front-end projection build hook | 1 |
| `examples/sample-tool-advisor/` | 6-field `SUB_META` integration example | 1 |
| `examples/sample-minimal-host/` | Runnable minimal host: task-bus concurrency and timeout release | 1 |
| `examples/sample-tool-gallery/` | [AI tool gallery example](examples/sample-tool-gallery/): static subsystem (18 categories · 2,576 tool cards) | 1 |
| `examples/sample-skill-gallery/` | [Skill gallery example](examples/sample-skill-gallery/): static subsystem (75,682 skills · 25 categories) | 1 |
| `docs/` | [Doc index](docs/README.md) + [integration guide](docs/integration-guide.md) + real screenshots | 2 docs + 8 images |
| `licenses/` | Third-party component license texts (incl. full JSZip, Noto Sans SC OFL) | 9 |
| `LICENSE` `NOTICE` `THIRD-PARTY-NOTICES.md` | Apache-2.0 text, 4(d) notice, third-party attribution list | 3 |
| `CONTRIBUTING.md` `SECURITY.md` `CODE_OF_CONDUCT.md` `CHANGELOG.md` | Contributing guide, security policy, code of conduct, changelog | 4 |
| `.github/` | Three issue templates, PR template, CI pipeline, dependency auto-update | 7 |

△ **Projection relationship**: `core/`, `server/`, `web/src/` are copies exported one-way from a single source of truth — please don't make long-term edits directly in these directories; external changes must be ported back to the source first, or the next export will overwrite them. Root-level skeleton files (README / LICENSE / NOTICE / scripts / examples) are not part of the projection.

---

## 8. Measured parameters

These are public technical parameters of the **complete product form**, describing the framework's scale and design trade-offs; they are **not the same measure** as the file counts in the current open-source batch. Source: whitepaper V5.0, appendix B.3.

| Dimension | Parameter | Note |
| --- | --- | --- |
| Process structure | Electron three layers | Main + Renderer + Preload secure bridge |
| Core modules | 16 | Independent responsibilities, individually understandable and maintainable |
| Runtime dependencies | 2 | Runtime + packager, no heavy framework baggage |
| IPC channels | 136 / 20 namespaces | Grouped by capability domain, clear boundaries |
| Public API for integrators | 6 groups | Host · events · orchestration · notification · scheduling · authorization |
| Local service endpoints | 125 / 52 top-level business domains | Two-level "domain / action" naming throughout |
| Cross-device message types | 10 | Full command loop + channel keep-alive |
| Relay endpoints | 92 | Three channels: authorization, command, artifacts |
| Total capabilities | 61 | Desktop 39 · shared 29 · desktop-only 10 (auto-excluded externally) |
| Knowledge retrieval | 3 tiers + RRF fusion | Local FTS5 / vector semantics / external KB, zero-install fallback |
| Browser automation | Zero third-party libs | Self-built minimal WebSocket client + CDP bridge |
| Execution transparency | 7 main states + 23 real-time event types | Every action traceable and dispatchable |
| Fault tolerance | 3 retries · 60/120/240s backoff | Errors come with actionable advice, no starting over |
| Persisted files | 28 | `meta.json` `memory.json` `kb.db` `run-records.jsonl` etc., generated at runtime, not shipped with the repo, predictable structure |
| Data retention | Zero retention | Session content, files, artifacts land only on your machine; the server stores only metadata |

> Numbers only grow with versions, never shrink; parameter sources and variable names are in whitepaper appendix B.3.1–B.3.10.

### 📌 What is not framework layer

The framework layer's boundary is the generic capability of "getting agents running". The following two categories are **deliberately kept outside the framework** and not provided here:

| Category | Typical modules | Why not framework layer |
| --- | --- | --- |
| **Distribution-form-specific** | Artifact branding and attribution, license-state determination, brand-consistency checks | The same framework may become an internal tool, a commercial client, or an open-source project — three very different approaches. If the generic layer presumes one, it makes product decisions for every adopter |
| **Host-specific policy** | UI presentation and constraints, environment integrity checks, concrete subsystem business logic | This code is tightly bound to a specific distribution form and shouldn't be decided by the framework |

Integrators needing such capabilities implement them in **their own host project** — the framework's event, host, and tool-bridge interfaces all leave hooks, so the framework itself needn't change. Three specific trade-offs (snapshot ≠ isolation, browser sandbox flags, debug-entry ownership) are documented in [SECURITY.md](SECURITY.md).

---

## 9. Ecosystem scale

These are public figures for the **AutoBuddy product and ecosystem**, describing the scale of scenarios the framework serves; **these assets are not shipped with this repository**. Source: whitepaper V5.0, chapters 1 and 9, and appendix A.

| Item | Public figure | Note |
| --- | --- | --- |
| "One-person company" organization | 6 departments / 21 subsystems | Each subsystem is a "commercial role ready on demand" |
| Unified external capability count | 251 / 238 / 155 / 29 | Industry experts / skills / plugins / MCP connectors |
| Automation templates · KB entries | 150 / 261 | Ready-to-use workflow recipes and knowledge assets |
| Integrated model scale | 300+ curated models | Centrally integrated by the platform; external selection is still `auto` + custom |
| Integrated ecosystem resources | 3000+ tools · 70k+ skills · 1500+ plugins · 400M+ KB files | Quality external resources centrally integrated |
| Industries covered | 20+ | Cross-industry methodology and recipes |

| Ecosystem segment | Subsystems | One line |
| --- | --- | --- |
| Compute foundation | 3 | Gives a one-person company big-tech compute |
| Content factory | 2 | Gives a one-person company a content production line |
| Growth & acquisition | 5 | Gives a one-person company a growth team |
| Personal AI robots | 5 | Keeps a one-person company running 7×24 |
| Top agent ecosystem | 5 | Gives a one-person company access to international leaders |
| Learning & growth | 1 | Keeps a one-person company evolving |

![21 subsystems, real screenshot](docs/images/05-subsystems.png)

<p align="center"><sub>🖼️ Figure 7 — subsystem workbench (light theme, real screenshot): each subsystem is a "commercial role ready on demand", 21 in total</sub></p>

---

## 10. Integration paths

### 🧾 10.1 Three steps

1. **Fill in subsystem metadata** — define icon, name, description, command prompt, page URL, and online status via the 6-field `SUB_META` (`ico` · `name` · `desc` · `cmd` · `url` · `live`), without changing framework code.
2. **Provide a capability entry** — a local or remote page works; the framework handles host management, crash isolation, and resource reclamation.
3. **Declare extension points** — register experts, skills, plugins, knowledge bases, or automation templates as needed; the framework folds them into scheduling and distribution.

After integrating you automatically get: host lifecycle guarantees · three-trigger scheduling · workflow orchestration · unified notification · permission & confirmation · multi-device delivery · artifact delivery.

> 📘 **Full step-by-step guide in [docs/integration-guide.md](docs/integration-guide.md)** — five-layer integration order, minimal code per layer, responsibilities and dependencies of 20 modules, and a boundary list of "what you write yourself". The section below is the quick-reference version.

### 🏁 10.2 Extension-point specs

| Extension point | Fields | Structure |
| --- | --- | --- |
| Subsystem `SUB_META` | 6 | `ico` `name` `desc` `cmd` `url` `live` |
| Expert `AB_STATIC_DATA.expert[]` | 10 | `id` `name` `domain` `avatar` `tagline` `disclaimer` `avatar_url` `hire_count` `trial_count` `intro_structured` |
| Skill `AB_STATIC_DATA.skill[]` | 9 | `id` `name` `ico` `desc` `prompt` `cat` `intro` `hire_count` `trial_count` |
| Plugin `AB_STATIC_DATA.plugin[]` | 9 | `id` `name` `ico` `desc` `prompt` `intro` `hire_count` `trial_count` `cat` |
| Curated KB `AB_LIBRARY[]` | 10 | `dept` `name` `desc` `tag` `subs` `count` `kb_id` `cover` `hot` `url` |
| Automation template `AUTO_TEMPLATES` | 5 | `cat` `dept` `items[]` → `ico` / `name` / `desc` / `trigger` / `cmd` |

### 🔐 10.3 Open API (the other channel)

Any system that supports the OpenAI SDK can integrate by changing a single `base_url`, with no code changes.

| Endpoint | Purpose | Note |
| --- | --- | --- |
| `POST /v1/chat/completions` | Chat completion | True streaming SSE passed through unbuffered |
| `GET /v1/models` | Available model list | Returns only `auto` and self-built models |
| `GET /v1/tools` | Capability list | Desktop-only local capabilities naturally excluded |
| `POST /v1/tool/call` | Directly invoke a capability | No dialog; good for precise tasks |
| `GET /v1/usage` | Usage query | Stats per key |
| `/v1/keys` | Issue / list / revoke | List contains no plaintext, only hashes and metadata |
| `GET /v1/docs` | API docs | No auth; trilingual examples copy-paste runnable |

> **Channel meaning**: framework integration lets capabilities "move in"; the open API lets capabilities be "called out". The former strengthens the system, the latter makes a capability part of someone else's product.

---

## 11. Typical playbooks

### ✅ 11.1 Four practical playbooks

| Playbook | For | Orchestration path | Output |
| --- | --- | --- | --- |
| A knowledge blogger's day | Content creators | Admin office organizes material → media group styled draft → brand & visual 3 cover versions → growth 10 titles + publish strategy → **you review and publish manually** | A deep piece that brings new followers |
| A solo consultancy's acquisition engine | Consulting / professional services | Technical partner builds landing page → media group writes case study → growth conversion hooks + AEO/GEO → **you decide** | Users find you on their own |
| A small shop owner's multi-platform distribution | Small business owners | Brand & visual detail-page visuals → media group batch multi-platform rewrites → growth per-platform rule adaptation → **you confirm** | 1 visual set + 5 platform versions + publish cadence |
| From 0 to the first acquisition piece | Just starting | Day 1 light up admin office → week 1 media group → weeks 2–3 design/workflow/tech → day 30 growth | Six departments in place, loop closed |

There's only one test for whether a department "works": **this week, did it actually save you time or make you money?**

### 🧩 11.2 Four "one-person company" recipes

| Company you want | Recommended light-up order | Key note |
| --- | --- | --- |
| Self-media studio | Admin office → media group → brand & visual → growth | Content-driven; visuals and marketing set the ceiling |
| Solo consultancy | Admin office → technical partner → media group → growth | Landing page first, then content-driven acquisition |
| Paid knowledge / courses | Media group → workflow engine → brand & visual → growth | Course production is a pipeline; stability above all |
| Small online shop | Brand & visual → media group → growth → workflow engine | Multi-platform distribution is the main battlefield |

### 🏗️ 11.3 Milestones

| Stage | Landmark | Done-when |
| --- | --- | --- |
| M1 Shelf formed | All six departments' core skills listed | 251 experts / 150 templates / 261 KB entries usable ✅ |
| M2 Pipeline connected | Four practical playbooks actually run through | Full flow has screen recordings and measured timings |
| M3 Data trustworthy | All whitepaper data re-verified | Every number has an original source link |
| M4 Ecosystem open | Creators can submit their own workflows | First third-party skill listed |
| M5 Template library live | "One-person company" recipe pack released | At least 4 industry recipes usable |

---

## 12. Data privacy & compliance

### 🎭 12.1 Zero retention is architectural

| Design | How it works | What it prevents |
| --- | --- | --- |
| Credential encryption | Repo URLs and keys are encrypted on disk, never stored in plaintext | Credentials aren't directly exposed if the machine is browsed |
| Use-and-discard | Connection credentials are used only during push — never in model inference, never in logs, never carried in sessions | Credentials don't leak accidentally through a conversation |
| Metadata only | The server records only "which artifact went where" — no artifact content, no session content | The platform can't access your business content |

・ Artifacts are written into **storage you specify**: the platform is a channel, not a warehouse
・ Progress is carried back by your computer; the server holds at most an in-memory copy that expires in 30 minutes
・ Document archiving stores only the index (filename, size, checksum), never the content
・ Four self-hosted channels: `WebDAV` (NAS / cloud drives) · `SFTP` (your own server) · `Webhook` (internal systems) · `SMTP` (email archiving)

> To judge whether a system truly hands you data sovereignty, don't read what it promises — look at **what it leaves on disk**.

### 📑 12.2 ✅ Four red lines

| Red line | The framework's approach |
| --- | --- |
| No auto-publishing | All content is published manually after your review; AI never presses "send" for you |
| No mass messaging | No bulk-DM or bulk-add capabilities |
| No exaggerated promises | No fake engagement, no gray-area work, no "guaranteed viral" or "guaranteed sale"; copy has built-in risk-word flags |
| Better absent than fabricated | Delete data that can't be found; flag uncertain facts; all citations must carry sources |

△ Humans steer, AI rows: AI does the executing; taste and the final call always stay with humans
・ High-risk advertising-law words are flagged in red when copy is produced; whether to keep them is your call
・ Content production requires source attribution — rewriting, not plagiarism; platform adaptation is based only on public rules

---

## 13. Roadmap

| Stage | Goal | Status |
| --- | --- | --- |
| Stage 1 · Framework capability published | Publish framework technical parameters and extension-point specs | ✅ Done with whitepaper V5.0 |
| Stage 2 · Framework shell open-sourced | Framework-layer code readable, issues and PRs open | 🟢 This repo: 31 core modules + runnable skeleton open |
| Stage 3 · Examples & integration docs | Integration guide, CLI scaffold, more runnable examples | ○ In batches (this batch delivered a minimal skeleton and 1 example) |
| Stage 4 · First agent subsystems, co-created | External teams integrate and get showcased in the ecosystem | ○ Timing TBD |
| Stage 5 · Framework & ecosystem co-governance | Community co-evolves the framework standard | ○ Timing TBD |

> We commit to the direction staying constant, not to specific dates.

---

## 14. Contributing

### 📖 Read these three first

| Document | When to read | Contents |
| --- | --- | --- |
| <a href="CONTRIBUTING.md" target="_blank" rel="noopener noreferrer">`CONTRIBUTING.md`</a> | Whenever you want to file an issue or PR | Repo boundaries, code style (SPDX headers / CommonJS / 2-space), commit-message conventions, self-check list, what's not accepted |
| <a href="SECURITY.md" target="_blank" rel="noopener noreferrer">`SECURITY.md`</a> | You found a vulnerability | Use the private advisory channel, not a public issue; includes handling timelines and scope |
| <a href="CODE_OF_CONDUCT.md" target="_blank" rel="noopener noreferrer">`CODE_OF_CONDUCT.md`</a> | Anytime | Behavioral baseline and reporting channels for this project |

Changes are recorded in <a href="CHANGELOG.md" target="_blank" rel="noopener noreferrer">`CHANGELOG.md`</a>; three issue templates (bug / suggestion / question) and a PR template ship with the repo — just fill them in.

### ✅ Contribution rules

・ Issues about framework-layer problems and PRs improving the engineering are welcome
・ Read `THIRD-PARTY-NOTICES.md` before contributing; submitted code is Apache-2.0 licensed — ensure you have the right to submit and it contains no restricted third-party code
・ Don't introduce subsystem business logic, production config, secrets, or user data in PRs
・ Before editing `core/`, `server/`, `web/src/`, note the [projection relationship](#7-repo-layout) to avoid being overwritten by the next export
・ All PRs go through CI: `npm run verify`, per-file syntax checks, skeleton smoke (start → probe → 404), LF line endings, credential-pattern scan, facade-file completeness. **Merged only when CI is green**

**FAQ**

| Question | Answer |
| --- | --- |
| Can this repo run the complete product directly? | No. The first batch opens only framework-layer source and a minimal skeleton; the full runtime and business endpoints aren't in this batch |
| Why does `npm start` have only two endpoints? | It's a minimal service to confirm the skeleton runs; business endpoints open in batches per the roadmap |
| Can I edit code in `core/` and open a PR? | Yes, but port it back to the single source of truth first, or the next projection export will overwrite it |
| Where's the model list? | External selection is uniformly `auto` + custom models; upstream real model identifiers aren't exposed |
| Can it auto-publish content? | No. That's a product-level restriction, not an option |

---

## 15. License & credits

△ **Code**: <a href="LICENSE" target="_blank" rel="noopener noreferrer">Apache License 2.0</a> ｜ Trademarks and brand assets are not licensed; see `NOTICE`
・ **Third-party components**: full license texts in <a href="licenses/" target="_blank" rel="noopener noreferrer">`licenses/`</a> and <a href="THIRD-PARTY-NOTICES.md" target="_blank" rel="noopener noreferrer">`THIRD-PARTY-NOTICES.md`</a>, including the complete JSZip license
○ **Credits**: AutoBuddy's skills come from quality open-source community projects. What we add on top is curation, Chinese-context adaptation, cross-skill workflow orchestration, and compliance guardrails — we don't "repackage and claim as self-built", and we preserve original author attribution.

---

<div align="center">

![Made with](https://img.shields.io/badge/Made%20with-%F0%9F%92%9A%20by%20DaNiu%20AI-0F6E56?style=flat-square)

AutoBuddy Framework ・ DaNiu AI Intelligent Technology ・ 2026

<a href="https://autobuddy.com.cn/" target="_blank" rel="noopener noreferrer">Website</a> ・ <a href="https://www.daniu-ai.com/autobuddy/whitepaper.html" target="_blank" rel="noopener noreferrer">Whitepaper</a> ・ <a href="https://daniu-ai.com/autobuddy/docs/" target="_blank" rel="noopener noreferrer">Docs</a> ・ <a href="README.md">中文</a>

</div>
