// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
'use strict';
/*
 * P8b · CLI Adapter —— 智能体接管框架 · CLI 执行宿主（首个闭环）
 * ------------------------------------------------------------------
 * 职责：把"已授权 + 已探测到"的 CLI 智能体真正跑起来——
 *   spawn（参数数组化、绝不走 shell）→ 捕获 stdout/stderr → 产物落用户本机
 *   ~/.autobuddy/agent-runs/<taskId>/ → 事件回 event-bus（agent.*）。
 *
 * 安全基线（与 _p8_agent_runtime_design.md §7 对齐）：
 *   1. 未授权（grant）一律拒绝执行；
 *   2. 只执行 manifest.launch.cmd 或探测到的真实路径；args 数组化，禁 shell 拼接；
 *   3. cwd 沙箱：默认 %USERPROFILE%/AutoBuddy-AgentWorkspace，禁指向系统盘根/敏感目录；
 *   4. 凭据只读用户本机环境/配置文件，绝不外发、不落我们服务器；
 *   5. 每次 start/delta/done/error/exit 发事件 + 落本地运行目录，全程可审计；
 *   6. stop() 立即 kill；revoke 后运行中任务不受影响但不接受新任务。
 *
 * 用法（程序内）：
 *   const { createProcHost } = require('./proc-host');
 *   const proc = createProcHost({ rt: agentRt, eventBus, log });
 *   const { taskId } = await proc.run('claude', { prompt: '把 README 翻成中文' });
 *   proc.stop(taskId);
 *
 * 命令行自检（需先 grant）：
 *   node proc-host.js run claude "用一句话介绍你自己"
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { expandVars } = require('./agent-runtime');

const RUNS_DIR = path.join(os.homedir(), '.autobuddy', 'agent-runs');
const WORKSPACE = path.join(os.homedir(), 'AutoBuddy-AgentWorkspace');
const MAX_BUF = 8 * 1024 * 1024;      // stdout 上限 8MB（防爆内存）
const DEFAULT_TIMEOUT = 10 * 60 * 1000; // 默认 10 分钟

// cwd 沙箱：禁系统关键目录
const FORBIDDEN_CWD = [/^c:\\$/i, /^c:\\windows/i, /^c:\\program files/i, /^\/$/, /^\/(etc|usr|bin|sbin|system)/i];
function safeCwd(cwd) {
  const p = cwd ? expandVars(cwd) : WORKSPACE;
  if (FORBIDDEN_CWD.some((re) => re.test(p))) throw new Error('工作目录不允许: ' + p);
  try { fs.mkdirSync(p, { recursive: true }); } catch (e) {}
  return p;
}

function createProcHost(opts) {
  opts = opts || {};
  const rt = opts.rt;                    // agent-runtime 实例（必须）
  const bus = opts.eventBus || null;     // event-bus（可选）
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const runs = new Map();                // taskId -> { proc, agentId, startedAt, status, outFile }

  function emit(topic, payload) {
    try { if (bus && typeof bus.publish === 'function') bus.publish(topic, payload || {}, 'proc-host'); } catch (e) {}
    log('[proc-host] ' + topic + ' ' + JSON.stringify(payload || {}).slice(0, 200));
  }

  // 渲染 manifest.launch：占位符 {detected} {prompt} {project} {secret:KEY}
  // 🔴 凭据绝不进命令行（2026-12-12 修7）：
  //   Windows 上进程命令行对**同用户任意进程可见**（WMI Win32_Process.CommandLine / 任务管理器详细列），
  //   把 {secret:OPENAI_API_KEY} 展开进 args，等于把密钥广播给机器上所有程序；
  //   而且 args 还会被写进 meta.json 落盘，进一步扩大暴露面。
  //   处理：这里**只登记名字**、不留值；真值在 run() 里改用环境变量注入子进程。
  function buildLaunch(m, probe, prompt, project, secretNames) {
    const L = m.launch || {};
    const cmdRaw = L.cmd === '{detected}' || !L.cmd ? (probe.path || '') : expandVars(L.cmd);
    if (!cmdRaw) throw new Error('未探测到可执行路径');
    const repl = (s) => String(s)
      .replace(/\{detected\}/g, probe.path || '')
      .replace(/\{prompt\}/g, prompt || '')
      .replace(/\{project\}/g, project || '')
      .replace(/\{secret:([A-Z0-9_]+)\}/gi, (_, k) => {
        // ② 命令行里只留一个占位，真值走环境变量（见 run 里的 buildSecretEnv）
        if (secretNames) secretNames.add(String(k).toUpperCase());
        return '';
      });
    const args = Array.isArray(L.args) ? L.args.map(repl).filter((a) => a !== '') : [];
    return { cmd: cmdRaw, args };
  }

  /**
   * 把 {secret:KEY} 从「命令行」改成「子进程环境变量」。
   * 兼容两种读法：原样 KEY 与 DN_SECRET_KEY 都放（有的工具只认自己的变量名）。
   * 没有密钥时返回 process.env 的浅拷贝（行为与原实现一致）。
   */
  function buildSecretEnv(names) {
    const env = Object.assign({}, process.env);
    if (!names || !names.size) return env;
    for (const k of names) {
      const v = process.env[k];
      if (v === undefined) continue;
      env[k] = v;
      env['DN_SECRET_' + k] = v;
    }
    return env;
  }

  // 脱敏：写进 meta.json / 日志 / 事件里的命令行，任何像密钥的片段都打码。
  //   为什么还要这一步：即使改走环境变量，args 里也可能有用户自己拼进来的 token；
  //   而 meta.json 是**长期留档**的，一旦落盘就再也收不回来。
  const SECRET_ARG_PATTERNS = [
    /(^|[\s"'=])(--?[A-Za-z0-9_-]*(?:key|token|secret|password|passwd|pwd|credential)[A-Za-z0-9_-]*)(=|\s+)(?:"[^"]*"|'[^']*'|\S+)/gi,
    /\b(sk|pk|ghp|gho|ghs|xox[bap]|AKIA)[A-Za-z0-9_-]{12,}/g,
    /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    /([?&](?:key|token|access_token|api_key|apikey|secret|signature)=)[^&\s"']+/gi,
  ];
  function redactArg(v) {
    let s = String(v == null ? '' : v);
    s = s.replace(SECRET_ARG_PATTERNS[0], (_, pre, flag, eq) => pre + flag + eq + '***');
    s = s.replace(SECRET_ARG_PATTERNS[1], (m) => m.slice(0, 6) + '***');
    s = s.replace(SECRET_ARG_PATTERNS[2], (_, pre) => pre + ' ***');
    s = s.replace(SECRET_ARG_PATTERNS[3], (_, pre) => pre + '***');
    return s;
  }
  function redactArgs(list) {
    return (Array.isArray(list) ? list : []).map(redactArg);
  }

  const api = {
    // 派活：run(agentId, { prompt, project, timeout }) → { taskId }
    async run(agentId, task) {
      if (!rt) throw new Error('proc-host 需要 agent-runtime 实例');
      const m = rt.get(agentId);
      if (!m) throw new Error('未知智能体: ' + agentId);
      const u = (rt.userState() || {})[agentId] || {};
      if (!u.granted) throw new Error('未授权接管，请先在「接管中心」授权: ' + agentId);
      let probe = rt._state.probes[agentId];
      if (!probe || !probe.installed || !probe.path) {
        await rt.detect([agentId]);
        probe = rt._state.probes[agentId];
      }
      if (!probe || !probe.installed || !probe.path) throw new Error('本机未安装: ' + agentId);

      const t = task || {};
      const prompt = String(t.prompt || '').trim();
      if (!prompt) throw new Error('任务内容为空');
      const project = t.project ? String(t.project) : null;
      const cwd = safeCwd(project);
      const secretNames = new Set();
      const { cmd, args } = buildLaunch(m, probe, prompt, project, secretNames);
      // prompt 走 stdin 的协议（stdinMode:'stdin'）则从 args 里去掉 {prompt} 已替换的项改喂 stdin
      const useStdin = m.protocol && m.protocol.stdinMode === 'stdin';
      const finalArgs = useStdin ? args.filter((a) => a !== prompt) : args;

      const taskId = 'ar_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const dir = path.join(RUNS_DIR, taskId);
      fs.mkdirSync(dir, { recursive: true });
      const outFile = path.join(dir, 'output.txt');
      const metaFile = path.join(dir, 'meta.json');

      const startedAt = Date.now();
      emit('agent.start', { taskId, agentId, cmd: path.basename(cmd), cwd });
      // Windows .cmd/.bat 启动策略（2026-09-25 实测）：
      //   ① shell:false 直拉 .cmd → EINVAL（Node 安全修复后禁止）；
      //   ② cmd /s /c + 引号 → cmd 吞引号/反斜杠转义双重坑（实测连错 3 次）；
      //   ③ shell:true → Node 拼行时丢反斜杠（C:\Users → C:Users）。
      //   ⇒ 最终方案：npm 系 .cmd 是 node 包装器，正则解析出 "%_prog%" "<...>\bin.js" 入口，
      //     用 process.execPath（当前 node）直拉；解析不到才退化 cmd /c（并告警）。
      let exe = cmd; let exeArgs = finalArgs;
      if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(cmd)) {
        let resolved = null;
        try {
          const body = fs.readFileSync(cmd, 'utf8');
          const m2 = body.match(/"%_prog%"\s+"([^"]+)"\s+%\*/);
          if (m2) {
            const jsEntry = m2[1].replace(/%dp0%/g, path.dirname(cmd).replace(/\\$/, ''));
            if (fs.existsSync(jsEntry)) resolved = { exe: process.execPath, args: [jsEntry].concat(finalArgs) };
          }
        } catch (e) { /* 解析失败走兜底 */ }
        if (resolved) {
          exe = resolved.exe; exeArgs = resolved.args;
        } else {
          // 🔴 安全拒绝（原先这里是 cmd /c 拼字符串的兜底路径）：
          //   cmd /s /c 收到的是**一整条命令字符串**，参数只能靠加引号"防空"。实测 Node 的
          //   spawn 在 Windows 上不做 argv 转义，引号里再出现 " & | ^ % 就会跳出引号成为命令分隔符，
          //   所以只把 " 转义成 \" 挡不住：一条带 & 的任务描述就能拼进第二条命令（命令注入）。
          //   ⇒ 一律不拼：解析不到 node 入口就明确报错，让调用方改用 .exe 入口或装正规版本。
          //   fail-closed 的成本是「个别老式 .cmd 得手工指定入口」，收益是这条注入面彻底消失。
          const err = new Error(
            '这个智能体是批处理启动器（' + path.basename(cmd) + '），但没能识别出它的 node 入口，'
            + '为避免参数被当成命令执行，本机不接管该启动方式。'
            + '请在「接管中心」改用可执行文件入口，或升级该工具到提供 .exe 的版本。'
          );
          err.code = 'CMD_LAUNCHER_UNSAFE';
          emit('agent.error', { taskId, agentId, error: err.message, code: err.code });
          throw err;
        }
      }
      const child = spawn(exe, exeArgs, {
        cwd, env: buildSecretEnv(secretNames), windowsHide: true, shell: false,
      });
      const rec = { proc: child, agentId, startedAt, status: 'running', outFile, dir };
      runs.set(taskId, rec);

      let out = ''; let err = ''; let outLen = 0;
      const ws = fs.createWriteStream(outFile, { flags: 'a' });
      child.stdout.on('data', (d) => {
        const s = d.toString('utf8');
        outLen += s.length;
        if (outLen < MAX_BUF) { out += s; ws.write(s); emit('agent.delta', { taskId, agentId, bytes: outLen }); }
      });
      child.stderr.on('data', (d) => { const s = d.toString('utf8'); err += s; ws.write('[stderr] ' + s); });
      if (useStdin) { try { child.stdin.write(prompt); child.stdin.end(); } catch (e) {} }
      else { try { child.stdin.end(); } catch (e) {} } // 立即关 stdin：claude -p 等会等 stdin，3s 后才继续（实测 warning）

      const timeout = Math.min(Number(t.timeout) || DEFAULT_TIMEOUT, 30 * 60 * 1000);
      const killer = setTimeout(() => {
        if (rec.status === 'running') { rec.status = 'timeout'; try { child.kill('SIGTERM'); } catch (e) {} }
      }, timeout);

      child.on('error', (e) => {
        clearTimeout(killer);
        rec.status = 'error';
        ws.end();
        fs.writeFileSync(metaFile, JSON.stringify({ taskId, agentId, cmd, args: redactArgs(finalArgs), secretEnv: [...secretNames], cwd, startedAt, endedAt: Date.now(), status: 'error', error: e.message }, null, 2));
        emit('agent.error', { taskId, agentId, error: e.message });
      });
      child.on('close', (code) => {
        clearTimeout(killer);
        if (rec.status === 'running') rec.status = code === 0 ? 'done' : 'error';
        ws.end();
        fs.writeFileSync(metaFile, JSON.stringify({
          taskId, agentId, cmd, args: redactArgs(finalArgs), secretEnv: [...secretNames], cwd, startedAt, endedAt: Date.now(),
          status: rec.status, exitCode: code, bytes: outLen,
        }, null, 2));
        emit(rec.status === 'done' ? 'agent.done' : 'agent.error', { taskId, agentId, status: rec.status, exitCode: code, bytes: outLen });
      });

      // 立即返回 taskId；调用方用 status()/result() 轮询
      return { taskId, agentId, dir, outFile };
    },

    // 等结果（带轮询）：await proc.wait(taskId) → { status, text, meta }
    async wait(taskId, pollMs) {
      const rec = runs.get(taskId);
      if (!rec) throw new Error('未知任务: ' + taskId);
      while (rec.status === 'running') {
        await new Promise((r) => setTimeout(r, pollMs || 500));
      }
      return api.result(taskId);
    },

    status(taskId) {
      const rec = runs.get(taskId);
      if (!rec) return { ok: false, err: 'unknown-task' };
      return { ok: true, taskId, agentId: rec.agentId, status: rec.status, startedAt: rec.startedAt };
    },

    result(taskId) {
      const rec = runs.get(taskId);
      if (!rec) throw new Error('未知任务: ' + taskId);
      let text = '';
      try { text = fs.readFileSync(rec.outFile, 'utf8'); } catch (e) {}
      let meta = {};
      try { meta = JSON.parse(fs.readFileSync(path.join(rec.dir, 'meta.json'), 'utf8')); } catch (e) {}
      return { ok: true, taskId, agentId: rec.agentId, status: rec.status, text, meta, dir: rec.dir };
    },

    stop(taskId) {
      const rec = runs.get(taskId);
      if (!rec) return { ok: false, err: 'unknown-task' };
      if (rec.status === 'running') { try { rec.proc.kill('SIGTERM'); } catch (e) {} rec.status = 'stopped'; }
      emit('agent.exit', { taskId, agentId: rec.agentId, reason: 'stopped-by-user' });
      return { ok: true, taskId };
    },

    list() {
      const out = [];
      for (const [taskId, r] of runs) out.push({ taskId, agentId: r.agentId, status: r.status, startedAt: r.startedAt, dir: r.dir });
      return out.sort((a, b) => b.startedAt - a.startedAt);
    },
  };
  return api;
}

module.exports = { createProcHost, RUNS_DIR, WORKSPACE };

// ---------------------------------------------------------------------------
// 命令行自检：node proc-host.js run claude "用一句话介绍你自己"
// ---------------------------------------------------------------------------
if (require.main === module) {
  (async () => {
    const { createAgentRuntime } = require('./agent-runtime');
    const rt = createAgentRuntime({ shellRoot: __dirname, log: () => {} });
    await rt.init();
    const [, , cmd, agentId, ...rest] = process.argv;
    const prompt = rest.join(' ');
    if (cmd !== 'run' || !agentId || !prompt) {
      console.log('用法: node proc-host.js run <agentId> "<任务内容>"   （需先 node agent-runtime.js 并 grant）');
      process.exit(2);
    }
    const proc = createProcHost({ rt, log: (m) => console.log(m) });
    const { taskId } = await proc.run(agentId, { prompt });
    console.log('任务已下发: ' + taskId + '，等待执行…');
    const res = await proc.wait(taskId);
    console.log('== 状态: ' + res.status + ' ==');
    console.log(res.text.slice(0, 4000));
    console.log('== 产物目录: ' + res.dir + ' ==');
    process.exit(res.status === 'done' ? 0 : 1);
  })().catch((e) => { console.error('[proc-host] ' + e.message); process.exit(1); });
}
