# 接入指南 —— 把 AutoBuddy Framework 装进你自己的宿主

> 这份文档回答一个具体问题：**我已经有自己的桌面应用（或正在写一个），怎么把框架的能力接进来，而不是从头造一套调度、宿主、编排、通知？**

读完你会得到：一条能跑通的接入路径、每步对应的最小代码、以及一份「什么该自己做、什么交给框架」的分工表。

---

## 目录

| 🧭 章节 | 🧭 章节 |
| --- | --- |
| ▪ [一、先决定：你要接的是哪一层](#一先决定你要接的是哪一层) | ▪ [二、环境与安装](#二环境与安装) |
| ▪ [三、最小接入：五行跑起任务总线](#三最小接入五行跑起任务总线) | ▪ [四、逐层接入](#四逐层接入) |
| ▪ [五、模块清单与职责](#五模块清单与职责) | ▪ [六、子系统接入规范](#六子系统接入规范) |
| ▪ [七、能力边界：这些由你的宿主决定](#七能力边界这些由你的宿主决定) | ▪ [八、常见问题](#八常见问题) |

---

## 一、先决定：你要接的是哪一层

框架不是一个「整包替换」的黑盒，它是**一堆可以单独拿走的模块**。先看清三个层次，再决定接多深。

| 层 | 你得到什么 | 典型接入方式 | 适合谁 |
| --- | --- | --- | --- |
| ○ **单模块层** | 某个具体机制：并发控制、崩溃自愈、审批闸、变更账本…… | `require` 一个 `.js` 直接用，不依赖 Electron | 只缺一两块能力的现有项目 |
| △ **框架层** | 宿主 + 调度 + 编排 + 通知 + 权限 串成一条链 | 在自己的 `main.js` 里依次 init 这几个模块 | 正在写 Electron 桌面应用 |
| ◇ **完整宿主层** | 上面全部 + 子系统宿主 + 跨端通信 + 产物落盘 | 按 `SUB_META` 规范把子系统挂进来 | 要做「一个壳装很多子系统」的产品 |

> 💡 **不必一次接完。** 绝大多数的真实接入是从「只缺并发控制」或「只缺崩溃自愈」开始的。框架的设计原则就是**每块都能单独拿走**——`task-bus.js` 单独用不需要任何其它模块，`dn-approve-gate.js` 在纯 Node 里就能跑测试。

---

## 二、环境与安装

```bash
git clone https://github.com/ai-autobuddy/autobuddy-framework.git
cd autobuddy-framework
npm install
npm run verify          # 只读自检，看它报 35 modules / OK 就说明环境没问题
```

**环境要求**

▪ Node.js **≥ 18**（`package.json` 的 `engines` 字段已声明）
▪ 用 Electron 的宿主，Electron 内置 Node 版本需 ≥ 18
▪ 除 `qrcode`（生成登录二维码）外**无运行时依赖**；`better-sqlite3` 是可选依赖，用来把知识库检索从「内存倒排」升到「FTS5」，**装不上不影响任何功能**，框架会自动降级

**两种接法**

| 接法 | 做法 | 适用 |
| --- | --- | --- |
| 复制文件 | 只把需要的 `core/*.js` 拷进你的项目 | 只需要一两个模块 |
| 作为子目录 | 把整个仓库放进你的项目（如 `vendor/autobuddy-framework/`） | 要用多块能力，且希望跟随上游更新 |

> △ 本仓库的 `core/` `server/` 是**从唯一真源单向导出的副本**。你在上游仓库提的 PR 会被合回真源；但如果你在自己的项目里改这些文件，下次同步会被覆盖——所以**要改就改上游**（见 [CONTRIBUTING.md](../CONTRIBUTING.md) 第三节），或者在你自己项目里包一层适配器。

---

## 三、最小接入：五行跑起任务总线

先跑通这个，再往下看。这是全仓库唯一一个「复制过去就能用、零依赖、零配置」的模块。

```js
const { TaskBus } = require('./core/task-bus.js');

const bus = new TaskBus({ cpuLimit: 2, ioLimit: 8 });
const r = await bus.submit('my-subsystem', 'io', async () => {
  return await fetchSomething();
}, '拉取数据');
// r = { ok: true, result: ... } 或 { ok: false, msg, code }
```

完整可运行的示例在 [`examples/sample-minimal-host/index.js`](../examples/sample-minimal-host/index.js)，直接跑：

```bash
node examples/sample-minimal-host/index.js
```

它会演示四件事：CPU 池并发上限、单子系统配额、**超时必定归还池位**、归还后立即可用。

**为什么「超时归还池位」值得单独说**

任务总线的池位只在任务结束时归还，这是最直觉的写法。但只要有**一个任务永不返回**（网络挂住、子进程僵死、Promise 忘了 resolve），那个池位就永久泄漏；泄漏 8 次，整个 IO 池瘫痪，用户看到的是「点了没反应」。

框架的写法是：任务级超时定时器 + `_released` 幂等标记，**正常返回 / 抛错 / 超时三条出口都归还**。

```js
// core/task-bus.js 的三条出口（简化）
.then((r) => { t.resolve({ ok: true, result: r }); release(); })
.catch((e) => { t.resolve({ ok: false, msg: e.message }); release(); })
// 超时定时器
t._timer = setTimeout(() => { t.resolve({ ok: false, code: 'TASK_TIMEOUT' }); release(); }, tmo);
```

> ⚠️ **实现细节提示**：超时句柄内部调用了 `unref()`，目的是不让一个没人等的超时定时器把进程钉住不退出。副作用是——如果你在**纯 Node 脚本**里 `await` 一个永不返回的任务，而进程里没有任何其它活着的 handle，事件循环会直接空转退出，超时回调**永远不会触发**。
> 真实宿主（Electron 主进程、HTTP 服务）里常驻事件循环不会有这个问题；纯 Node 测试脚本里请自己挂一个保活定时器。示例文件第 66 行附近有一行注释说明了这件事。

---

## 四、逐层接入

### 4.1 第一层：并发与事件（地基）

| 模块 | 一行职责 | 单独可用 |
| --- | --- | --- |
| `task-bus.js` | 任务提交与并发限流，CPU / IO 双池 + 单子系统配额 | ✅ 零依赖 |
| `event-bus.js` | 进程内事件管道，环形缓冲留最近 N 条 | ✅ 单例，`require` 即用 |

```js
const bus = require('./core/event-bus.js');       // 单例，直接用

bus.subscribe('task.done', (e) => {
  console.log('任务完成', e.payload.name);
});
bus.recent('task.', 20);                          // 回看最近 20 条 task.* 事件
```

**接入要点**

▪ `task-bus` 每次状态变化都会往 `event-bus` 发事件（`task.start` / `task.done` / `task.timeout`）；如果 `event-bus` 加载失败，`task-bus` 照常工作，只是不发事件——**事件是增强，不是前置**
▪ `event-bus` 是**进程内单例**，不跨进程、不跨机器。要做跨端推送，订阅 `event-bus` 后自己往你的通道发
▪ 环形缓冲默认保留最近 200 条，够做「最近发生了什么」的排障，不是审计日志

### 4.2 第二层：宿主与自愈

| 模块 | 一行职责 |
| --- | --- |
| `subsystem-host.js` | WebContentsView 生命周期：单实例、挂载、崩溃重载、导航节流 |
| `resource-manager.js` | 渲染进程资源追踪：内存水位、崩溃计数、熔断判定 |
| `self-heal.js` | 卡死自愈：心跳探测 → 倒计时提示 → 受控重启 → 熔断 |

这三个模块**依赖 Electron 运行时**（要用 `WebContentsView`、`BrowserWindow`），不能脱离宿主单独跑。

```js
const { initSubsystemHost } = require('./core/subsystem-host.js');

const host = initSubsystemHost({ win: mainWindow, log: console.log });
host.registerView('my-subsystem', { url: 'https://example.com/app' });
host.showExclusive('my-subsystem');               // 独占显示
host.snapshot();                                  // 当前所有宿主的真实状态
```

**接入要点**

▪ **崩溃与卡死是两件事，别混在一起做**。崩溃（`render-process-gone`，进程没了）由 `subsystem-host` 的自动重载处理；卡死（进程还在但界面不响应）由 `self-heal` 的心跳探测处理。两者的熔断计数是**分开**记的。
▪ `self-heal` 的重启策略是「**先弹 3 秒倒计时再重启**」，且重启后**不自动重跑任务**，只给一个「继续」按钮——客户点了才重跑。这是刻意的：自动重跑会重复扣积分、重复推流。
▪ 熔断窗口 30 分钟、最多重启 2 次。触发熔断后不再自动救，改为上报。**不要把这个值调大**来「减少打扰」——熔断是为了让问题暴露，不是为了掩盖。

### 4.3 第三层：编排与调度

| 模块 | 一行职责 |
| --- | --- |
| `orchestrator.js` | DAG 编排：A 的产出喂给 B，无依赖的步骤并行 |
| `scheduler.js` | 给编排计划装触发器：到点 / 每隔 N / 事件触发 |
| `notify-center.js` | 事件收口并按优先级路由到三个出口 |

```js
const { initOrchestrator } = require('./core/orchestrator.js');

const orch = initOrchestrator({ bus, eventBus, log: console.log });
await orch.run({
  id: 'daily-flow',
  steps: [
    { id: 'collect', sub: 'crawler', pool: 'io', run: async (ctx) => fetchLeads() },
    { id: 'write',   sub: 'writer',  pool: 'cpu', needs: ['collect'],
      run: async (ctx) => writeCopy(ctx.steps.collect) },
  ],
});
```

**接入要点**

▪ 步骤之间的数据传递走 `ctx.steps[stepId]`，**返回值必须是可序列化的**——编排器可能把它落盘以便恢复
▪ `pool` 选 `cpu` 还是 `io` 有实际影响：CPU 池单子系统配额只有 1（同子系统任务串行），IO 池是 3。把 IO 密集的活投进 CPU 池，会让你的子系统自己排队堵自己
▪ 单步失败的处理策略是 `abort`（默认，整条链停）或 `continue`（跳过继续）。**涉及扣费、推流的链必须用 `abort`**

### 4.4 第四层：权限与审计

| 模块 | 一行职责 |
| --- | --- |
| `dn-approve-gate.js` | 审批闸内核：要不要弹窗、弹完怎么算、批准后重试一次 |
| `dn-changes-main.js` | 变更账本：改写前拍 checkpoint，可回滚、可 diff |
| `dn-tool-bridge.js` | 主进程 ↔ 工具宿主的 JSON-RPC 客户端（薄通道） |
| `skill-loader.js` | 技能目录 → 允许工具白名单的数据面（只出数据不裁决） |

```js
const { create } = require('./core/dn-approve-gate.js');

const gate = create({ ttlMs: 60_000 });
if (gate.isNeedsConfirm(target, cmd)) {
  const verdict = await gate.ask(target, cmd);   // 'once' | 'session' | 'deny'
  // 关窗 / 超时 / 弹窗报错，一律按 deny（fail-closed）
}
```

**接入要点**

▪ **审批闸刻意不含 UI**。它不建窗口、不发 IPC、不 `require('electron')`——所以 30 多个用例能在纯 Node 里跑，不用起 Electron。窗口由你建，闸只管判定
▪ **默认拒绝**。超时、关窗、弹窗自身异常，全部按 `deny` 处理。想「宽松一点」的念头请打住——这一条是安全基线，不是体验偏好
▪ `dn-tool-bridge` 是**薄通道**，不含任何业务判断。审批、记账、路径校验全在主进程侧。这样拆的好处是通道可以整个换掉（换成 IPC、换成 HTTP）而不影响策略

### 4.5 第五层：交付与更新

| 模块 | 一行职责 |
| --- | --- |
| `dn-artifacts-main.js` | 产物落盘：`<root>/<子系统>/<日期>/` + `meta.json` + `_manifest.json` |
| `dn-updater.js` | 清单驱动的一键更新：比对版本、下载、md5 校验、安装 |
| `engine-installer.js` | 引擎安装器：边下边并、可中断、支持分卷 |

```js
const { createUpdater } = require('./core/dn-updater.js');

const upd = createUpdater({
  manifestUrl: 'https://your-domain.example.com/client-version.json',
  onProgress: (p) => updateBar(p),
});
const r = await upd.check();
```

**接入要点**

▪ **框架不绑定任何发布源**。`manifestUrl` 必须由你传入（或设环境变量 `AB_MANIFEST_URL`）。**没配就完全不做更新检查**（fail-closed），而不是拿一个空地址去发请求
▪ 更新清单格式就一份 JSON：版本号 / 直链 / 体积 / md5 / 更新说明。**md5 对不上就拒绝执行**，防半包与被替换
▪ `engine-installer` 解压调的是 Windows 10 1803+ 自带的 `tar.exe`（bsdtar，通吃 zip / tar.gz / zip64），**不引第三方解压库**，客户机上不需要额外装东西

---

## 五、模块清单与职责

`core/` 共 24 个模块。下表的「依赖 Electron」一列决定它能不能脱离宿主单独跑。

| 模块 | 职责 | 依赖 Electron |
| --- | --- | --- |
| `task-bus.js` | 任务并发限流，CPU / IO 双池 | ✕ |
| `event-bus.js` | 进程内事件管道 + 环形缓冲 | ✕ |
| `orchestrator.js` | DAG 任务编排 | ✕ |
| `scheduler.js` | 三类触发器 + 轻量 cron | ✕ |
| `notify-center.js` | 优先级路由的通知中心 | ✕ |
| `dn-approve-gate.js` | 审批闸内核（fail-closed） | ✕ |
| `dn-changes-main.js` | 文件变更账本，可回滚 | ✕ |
| `dn-artifacts-main.js` | 产物落盘规范实现 | ✕ |
| `dn-updater.js` | 清单驱动的客户端更新 | ✕ |
| `engine-installer.js` | 引擎安装 / 分卷 / 校验 | ✕ |
| `skill-loader.js` | 技能目录解析与工具白名单 | ✕ |
| `agent-runtime.js` | 外部智能体注册表与只读探测 | ✕ |
| `proc-host.js` | CLI 智能体执行宿主（参数数组化） | ✕ |
| `dn-tool-bridge.js` | 主进程 ↔ 工具宿主 JSON-RPC | ✕ |
| `tool-host.js` | 工具执行宿主（独立进程） | ✕ |
| `udl-engine-installer.js` | 引擎安装流程编排 | ✕ |
| `subsystem-host.js` | WebContentsView 生命周期管理 | ✅ |
| `resource-manager.js` | 渲染进程资源追踪与熔断 | ✅ |
| `self-heal.js` | 卡死自愈（心跳 + 倒计时 + 重启） | ◐ |
| `ai-browse.js` | 壳内浏览引擎：语义定位 + 截图理解 | ◐ |
| `udl-engine-guide.js` | 引擎引导页与版本检查 | ✅ |
| `udl-engine-guide-preload.js` | 引导页 preload 桥 | ✅ |
| `udl-preload.js` | 通用 preload 桥 | ✅ |
| `usv-preload.js` | 子系统视图 preload 桥 | ✅ |

> 注：「依赖 Electron」按「怎么加载」分三档判定，**已逐文件在纯 Node 里实测**：
>
> ▪ **✕（18 个）** 纯 Node 直接 `require`，无任何 Electron 参与
> ▪ **◐ 延迟加载（2 个）** `self-heal.js`、`ai-browse.js` —— 顶部不写死 `require('electron')`，改为在真正用到时才 `try { require('electron') } catch`。所以**能加载、能单测**，但自愈要看门狗窗口、浏览引擎要起宿主，脱离 Electron 只能跑逻辑部分
> ▪ **✅ 硬依赖（6 个）** `subsystem-host.js`、`resource-manager.js` 与 4 个 preload 桥 —— 顶部直接 `const { ... } = require('electron')`，脱离 Electron 连加载都失败
>
> 同为「探测式」写法，`scheduler.js` 属于 ✕ 那一档：它 `try { require('electron') } catch` 只用来拿 `app.getPath('userData')` 当任务落盘位置，拿不到就退化为不落盘，**功能不减**。
> 标 ✕ 的模块在纯 Node 环境可直接 `require` 并测试。
>
> `dn-approve-gate.js` 头部注释里那句「不 require('electron')」是它自己的设计约束：它**刻意**不碰 Electron，好让 30 多个用例能在纯 Node 里跑，不用起宿主。

---

## 六、子系统接入规范

一个子系统接入框架，**只需要填一份 6 字段的元信息**，不需要改框架代码。

```js
const SUB_META = {
  ico:  'tool',                                  // 图标标识
  name: 'Sample Tool Advisor',                   // 显示名
  desc: 'Recommends a suitable tool for a task.',// 一句话描述
  cmd:  'Recommend a tool for the following task',// 指挥提示词
  url:  'https://example.invalid/subsystems/x',  // 能力入口地址
  live: false,                                   // 是否在线可用
};
```

`examples/sample-tool-advisor/index.js` 就是这个数据契约的可运行示例，它只做校验、不启动任何东西：

```bash
node examples/sample-tool-advisor/index.js
```

**六个字段的取舍**

▪ `cmd` 是**指挥提示词**，不是描述。用户点这个子系统时，框架会把 `cmd` + 用户输入一起交给模型。写成「帮我看一下」和写成「针对以下业务场景，从候选工具中选出最匹配的一个，并说明理由」——模型的表现差一个档次
▪ `url` 可以是本地页面也可以是远程页面。远程页面由框架统一做宿主管理，你不需要自己处理崩溃隔离和资源回收
▪ `live` 是**运行时状态**，不是静态配置。不在线时框架会把它灰掉而不是让用户点了才失败

**扩展点数据结构**

| 扩展点 | 字段数 | 说明 |
| --- | --- | --- |
| 子系统 `SUB_META` | 6 | `ico` `name` `desc` `cmd` `url` `live` |
| 专家 `expert[]` | 10 | 含 `disclaimer`、`intro_structured` 等结构化字段 |
| 技能 `skill[]` | 9 | 含 `prompt`、`cat`、`intro` |
| 插件 `plugin[]` | 9 | 与技能同构，多一个 `cat` 分类 |
| 知识库 `library[]` | 10 | 含 `kb_id`、`hot`、`subs` |
| 自动化模板 `templates[]` | 5 | `cat` `dept` `items[]` → `ico`/`name`/`desc`/`trigger`/`cmd` |

字段完整定义见 README「10.2 扩展点规范」。

---

## 七、能力边界：这些由你的宿主决定

框架**刻意只做通用那一层**。下面这些事它不替你做，但都留了钩子——不是「要么全盘接受要么别用」。

| 由宿主决定的事 | 为什么框架不管 | 框架留的钩子 |
| --- | --- | --- |
| **发行形态与交付策略** | 同一套框架可能做成内部工具、SaaS 客户端或开源项目，三者做法完全不同 | 宿主启动前的初始化钩子、产物落盘前的事件 |
| **界面层的呈现与约束** | 调试入口是否开放、界面元素如何呈现，属产品决策 | `webPreferences`、启动参数、渲染层注入点 |
| **账号体系与用户身份** | 每个产品都不一样，且与你自己的数据模型强绑定 | `SUB_META.live` 的运行时切换、事件总线上的业务事件 |
| **模型选择与路由策略** | 框架只负责「调用」，不决定「调哪个」 | 你把模型客户端注入给编排器 / 工具宿主 |
| **子系统的业务实现** | —— | `SUB_META` + 能力入口 URL |

> 一句话：**框架负责「把链路跑通」，不替你决定「这条链路长成什么样」。**

如果你发现自己想在框架里改代码来实现上面任一项，先回来看看这一节——大概率不用改框架。

---

## 八、常见问题

**Q：我只想要崩溃自愈，别的都不要，怎么接？**
只拷 `self-heal.js` 和它 `require` 的 `event-bus.js`，在 `app.whenReady()` 之后调 `initSelfHeal({ win, ... })`。其余模块不会被加载。

**Q：`npm run verify` 报模块数不对怎么办？**
`verify.js` 不写死模块数，它按 `find core -name '*.js'` 动态统计。数字对不上通常说明你**删了或加了文件**——这是正常现象，不是报错。真正会 fail 的是 SPDX 头缺失和合规文件缺失。

**Q：能不能不用 Electron，纯 Node 起一个服务？**
可以。`scripts/serve.js` 就是这样一个骨架（`/health` + `/v1/docs`），零 Electron、零框架依赖。除标了 ✅ 的那批模块外，`core/` 里绝大多数是纯 Node 的。

**Q：`better-sqlite3` 装不上会怎样？**
框架自动降级到 JS 倒排索引，功能不减少，只是大知识库时检索慢一些。`npm install` 时看到它的编译警告可以忽略。

**Q：为什么 `core/` 里的注释提到「投影」「真源」？**
因为 `core/` `server/` 是从一个内部真源单向导出的副本。这句话对使用者没影响，只是提醒贡献者：**改要改上游**，否则下次同步冲掉。

**Q：示例跑起来卡在第 [3] 步不动？**
看上面第三节末尾 `unref()` 的说明。纯 Node 脚本里挂个 `setInterval` 保活即可。

---

## 还缺什么

这份指南覆盖了「怎么接」，还没有覆盖「接完怎么调优」「生产部署注意事项」。这两块计划在后续批次补，具体节奏见 README [路线图](../README.md#十三路线图)。如果你在接入中踩到坑，欢迎开 Issue —— 那正是这份文档最需要补的地方。
