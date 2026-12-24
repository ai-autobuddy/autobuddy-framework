// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// ============================================================================
// 壳内浏览引擎 —— 让「AI 操作的页」和「用户看的页」是同一页
// 语义定位 + 截图理解 —— 让 AI 不用猜 CSS，也看得懂自己截的图
//
// 【为什么要有这个文件】
//   改造前是**两套浏览器**：
//     · 用户看的：壳内子系统 WebContentsView（肉眼可见、用户自己登录的）
//     · AI 操作的：外部 Chrome 子进程（--headless=new + windowsHide）⇒ 用户**完全看不见**，
//       而且用临时 user-data-dir（登录态是空的），还要求客户机上装了 Chrome/Edge。
//   后果就是「演示时用户看不到 AI 在干什么」，也是「浏览器能力结构性缺口」的根因。
//   本模块把 AI 的手伸进**壳里那个真实视图**：同一个 WebContents、同一份 cookie、同一块屏幕。
//
// 【怎么做到不改 main.js】
//   main.js 属于核心文件、改动面大，本模块一行都不改它。
//   本模块由 subsystem-host.js（main.js 早已 require 并 init）在末尾**自举**：
//   依赖只有三样，全部由宿主注入 ——
//     getView(id)      拿到某个已登记宿主的 WebContentsView（用来操作「用户当前页」）
//     getWin()         主窗（用来算内容区 bounds、发气泡提示）
//     ensureView/show  自建「AI 浏览页」时复用既有生命周期管理（单实例/崩溃自愈/弹窗护栏）
//   故 main.js 一行都不动，回滚＝删本文件 ＋ 还原 subsystem-host.js。
//
// 【两条目标线（约定：优先用户当前页）】
//   target='current'（默认）→ 用户眼前那个可见子系统页，真·同一页、登录态 100% 共用
//                        ↓ 没有可见的子系统页时
//   target='new'          → 自建一个可见的 AI 浏览页（用户也能看着它动）
//   两种情况用户都看得见 —— 这是本模块与旧路径的本质差别。
//
// 【安全边界】
//   ▪ 端点只监听 127.0.0.1，且再校验来源地址必须回环
//   ▪ Bearer 令牌每次启动随机生成，只写进 ~/.autobuddy/shell-browse.json（0600），退出即删
//   ▪ 只放行 http/https；file:// javascript: data: blob: 一律拒
//   ▪ 单次请求体 1 MB、正文 12,000 字、元素 200 个上限，防止被页面反过来撑爆内存
//   ▪ 绝不操作主窗自身的 webContents（那是产品 UI，误点会动到授权/开关）
// ============================================================================
'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const CRED_DIR = path.join(os.homedir(), '.autobuddy');
// 【自测隔离】正式路径固定 ~/.autobuddy/shell-browse.json；自测用 env 指到临时文件，
//   免得把正在跑的壳的凭据覆盖掉（BFF 会读到测试端点，真实客户端当场失联）。
const CRED_FILE = process.env.AB_SHELL_BROWSE_CRED || path.join(CRED_DIR, 'shell-browse.json');
const SHOT_DIR = process.env.AB_SHELL_BROWSE_SHOTS || path.join(os.homedir(), '.autobuddy', 'shots');

const MAX_BODY = 1024 * 1024;      // 单次请求体上限
const NAV_TIMEOUT = 20000;         // 导航等待上限
const MAX_REFS = 200;              // 快照最多给模型看多少个可交互元素
const MAX_READ = 12000;            // 单次取正文上限
const TOP_OFFSET = 32 + 44;        // 菜单栏 32 + 顶栏 44（与 main.js AB_TOP_OFFSET 同值）
const AI_ID = 'ai-browse';         // 自建浏览页的宿主 id
const MARK_TTL = 25000;            // 「AI 操作中」蓝框最长挂多久

let HOST = null;                   // 宿主注入的 API
let LOG = () => {};
let SRV = null;
let TOKEN = '';
let PORT = 0;
let _readyResolve = null;
// 端点就绪信号：listen 是异步的，调用方（自测/体检）需要知道端口什么时候真的可用
const READY = new Promise(function (rs) { _readyResolve = rs; });
const MARKED = new Map();          // webContents.id -> { key, at }
const SHOT_SEQ = { n: 0 };

// ---------------------------------------------------------------- 工具

function ok(data) { return { ok: true, data: data === undefined ? null : data }; }
function err(code, msg, extra) {
  const o = { ok: false, code: code, msg: msg };
  if (extra && typeof extra === 'object') {
    for (const k in extra) { if (extra[k] !== undefined && o[k] === undefined) o[k] = extra[k]; }
  }
  return o;
}

function safeUrl(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  let u;
  try { u = new URL(s); } catch (_) { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  return u.toString();
}

function samePath(a, b) {
  return process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase() : path.resolve(a) === path.resolve(b);
}

function pathInside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

// 截图名只允许 png 文件名，且真实父目录必须留在 SHOT_DIR 下。
// 默认目录之外的绝对路径、../、目录链接、junction 和文件链接一律拒绝。
function shotTarget(raw) {
  const name = String(raw == null ? '' : raw).trim();
  if (name && (path.isAbsolute(name) || name !== path.basename(name)
    || !/^[A-Za-z0-9][A-Za-z0-9._-]*\.png$/i.test(name) || name.includes('..'))) {
    throw new Error('截图 path 只能是当前截图目录里的 .png 文件名，不能包含路径或连续点');
  }
  const ts = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  const file = path.resolve(SHOT_DIR, name || ('ai-browse-' + ts + '-' + SHOT_SEQ.n + '.png'));
  fs.mkdirSync(SHOT_DIR, { recursive: true });
  const root = fs.realpathSync(SHOT_DIR);
  if (!pathInside(root, file)) throw new Error('截图目标越出截图目录，已拒绝');
  const parent = fs.realpathSync(path.dirname(file));
  if (!pathInside(root, parent)) throw new Error('截图真实父目录越出截图目录，已拒绝');
  try {
    if (!samePath(fs.realpathSync(file), file)) throw new Error('截图真实目标越出截图目录，已拒绝');
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  return path.join(parent, path.basename(file));
}

function writeShot(raw, png) {
  const file = shotTarget(raw);
  // 打开目录句柄可约束后续同一目录的写入；Windows 不支持 fd 路径时走独占创建。
  if (process.platform !== 'win32') {
    const dirFd = fs.openSync(path.dirname(file), 'r');
    try {
      if (!samePath(fs.realpathSync(path.dirname(file)), fs.realpathSync('/proc/self/fd/' + dirFd))) {
        throw new Error('截图目录在写入前发生变化，已拒绝');
      }
    } finally { fs.closeSync(dirFd); }
  }
  // 独占创建避免覆盖已有文件或跟随刚被替换的文件链接。
  fs.writeFileSync(file, png, { flag: 'wx' });
  if (fs.lstatSync(file).isSymbolicLink()) {
    try { fs.unlinkSync(file); } catch (_) {}
    throw new Error('截图目标不能是符号链接');
  }
  return file;
}

function wcOf(view) {
  try {
    if (view && view.webContents && !view.webContents.isDestroyed()) return view.webContents;
  } catch (_) {}
  return null;
}

// 「AI 正在这一页操作」的蓝框：用 insertCSS 注入 outline，不碰页面 DOM、不改布局
async function mark(wc) {
  if (!wc) return;
  try {
    const prev = MARKED.get(wc.id);
    if (prev) { try { await wc.removeInsertedCSS(prev.key); } catch (_) {} }
    const key = await wc.insertCSS(
      'html{outline:3px solid rgba(37,99,235,.6) !important;outline-offset:-3px !important;}'
    );
    MARKED.set(wc.id, { key: key, at: Date.now() });
    if (wc.__dnMarkTimer) clearTimeout(wc.__dnMarkTimer);
    wc.__dnMarkTimer = setTimeout(function () {
      try { wc.removeInsertedCSS(key); } catch (_) {}
      MARKED.delete(wc.id);
    }, MARK_TTL);
    if (wc.__dnMarkTimer.unref) wc.__dnMarkTimer.unref();
  } catch (_) {}
}

// 发一条气泡给主窗（尽力而为：前端没接就当无事，不影响动作本身）
function bubble(text) {
  try {
    const win = HOST && HOST.getWin ? HOST.getWin() : null;
    if (win && !win.isDestroyed()) win.webContents.send('notify:bubble', { text: String(text || '') });
  } catch (_) {}
}

// ---------------------------------------------------------------- 目标页解析

/**
 * 选出这次动作要落在哪一页。
 * @returns {{rec:object|null, view:object|null, wc:object|null, target:string, id:string, created:boolean, reason:string}}
 */
function resolveTarget(target) {
  const t = String(target || 'current').toLowerCase();
  const isHttp = function (u) { return /^https?:/i.test(String(u || '')); };

  if (t !== 'new') {
    let list = [];
    try { list = (HOST && HOST.list ? HOST.list() : []) || []; } catch (_) { list = []; }
    // 只在「已登记、视图活着、真的可见、地址是 http(s)」的宿主里挑；
    // 主窗自身不在这个册子里（它由 main.js 管），天然排除 ⇒ 不会误点产品 UI。
    const cand = list.filter(function (h) {
      if (!h || !h.visible || h.external) return false;
      if (!/^https?:/i.test(String(h.url || ''))) return false;
      return !!wcOf(HOST.getView(h.id));
    });
    if (cand.length) {
      const pick = cand[cand.length - 1];   // 后挂的通常在最上层
      return { rec: pick, view: HOST.getView(pick.id), wc: wcOf(HOST.getView(pick.id)), target: 'current', id: pick.id, created: false, reason: '' };
    }
    if (t === 'current') {
      // 明确要「当前页」但没有可见页 → 不静默改用新页，交给调用方决定（BFF 会重试 new）
      return { rec: null, view: null, wc: null, target: 'current', id: '', created: false, reason: 'NO_VISIBLE_PAGE' };
    }
  }

  // 自建可见浏览页：复用宿主管理器的单实例 + 崩溃自愈 + 弹窗护栏
  const rec = HOST.ensureView(AI_ID, {
    url: 'about:blank',
    partition: 'persist:ai-browse',
    onWindowOpen: 'self',
  });
  const view = rec && rec.view ? rec.view : HOST.getView(AI_ID);
  if (!view) return { rec: null, view: null, wc: null, target: 'new', id: '', created: false, reason: 'NO_WINDOW_OR_VIEW' };
  layout();
  HOST.show(AI_ID, null);
  return { rec: rec, view: view, wc: wcOf(view), target: 'new', id: AI_ID, created: true, reason: '' };
}

// 自建浏览页的位置：主窗内容区，扣掉菜单栏 + 顶栏
function layout() {
  try {
    const win = HOST && HOST.getWin ? HOST.getWin() : null;
    if (!win || win.isDestroyed()) return;
    const b = win.getContentBounds();
    const w = Math.max(320, Math.round(b.width));
    const h = Math.max(160, Math.round(b.height - TOP_OFFSET));
    HOST.setBounds(AI_ID, { x: 0, y: TOP_OFFSET, width: w, height: h });
  } catch (_) {}
}

// ---------------------------------------------------------------- 截图体检
//
// 【为什么需要】模型看不见图（或看得不清）时，最容易出的错是「把白屏当成了内容」。
//   这里直接从 PNG 的像素里算出三件事，全部是**可核验的数字**，不靠猜：
//     inkRatio  画面里非白像素占比 —— 低于 0.3% 基本就是白屏
//     meanLum   平均亮度 —— 低于 18 基本就是全黑（渲染失败）
//     overlay   页面里有没有遮罩弹窗（由页面脚本 JS_LAYOUT 给）
//   阈值按真机实测定：内容页 2.8%、纯白页 0.0%（真机 36/36）。取 0.3% 留足稀疏页面的余量。
//   nativeImage.toBitmap() 给的是 BGRA 原始位图，采样步进取点，1600×900 约 9 万点，几毫秒。
const BLANK_INK = 0.003;
function probeBitmap(img) {
  try {
    const sz = img.getSize();
    const W = sz.width | 0;
    const H = sz.height | 0;
    if (!W || !H) return null;
    const bmp = img.toBitmap();
    if (!bmp || bmp.length < W * H * 4) return null;
    const step = Math.max(1, Math.floor(Math.min(W, H) / 240));
    let n = 0, ink = 0, lum = 0;
    for (let y = 0; y < H; y += step) {
      const row = y * W * 4;
      for (let x = 0; x < W; x += step) {
        const i = row + x * 4;
        const b = bmp[i], g = bmp[i + 1], r = bmp[i + 2];
        n++;
        lum += 0.299 * r + 0.587 * g + 0.114 * b;
        if (r < 245 || g < 245 || b < 245) ink++;
      }
    }
    if (!n) return null;
    const inkRatio = ink / n;
    const meanLum = lum / n;
    return {
      size: { width: W, height: H },
      sampled: n,
      inkRatio: Math.round(inkRatio * 1000) / 1000,
      meanLum: Math.round(meanLum),
      blank: inkRatio < BLANK_INK,
      nearBlack: meanLum < 18,
    };
  } catch (_) {
    return null;
  }
}

// ---------------------------------------------------------------- 页面内脚本

// 快照：把页面上「能点的、能填的」标上 data-dnref，回传给模型
const JS_SNAPSHOT = [
  '(function(){',
  '  var SEL="a[href],button,input,textarea,select,[role=button],[role=link],[role=tab],[role=menuitem],[contenteditable=true],summary";',
  '  try{var old=document.querySelectorAll("[data-dnref]");for(var k=0;k<old.length;k++)old[k].removeAttribute("data-dnref");}catch(e){}',
  '  var all=document.querySelectorAll(SEL);',
  '  var out=[],ref=0;',
  '  for(var i=0;i<all.length;i++){',
  '    if(ref>=' + MAX_REFS + ')break;',
  '    var el=all[i];',
  '    var r=el.getBoundingClientRect();',
  '    if(!r||r.width<3||r.height<3)continue;',
  '    var st=null;try{st=getComputedStyle(el);}catch(e){continue;}',
  '    if(!st||st.display==="none"||st.visibility==="hidden"||Number(st.opacity)===0)continue;',
  '    var t="";',
  '    try{t=(el.innerText||el.value||el.getAttribute("aria-label")||el.placeholder||el.title||el.alt||"").replace(/\\s+/g," ").trim();}catch(e){t="";}',
  '    var tag=(el.tagName||"").toLowerCase();',
  '    if(!t&&tag!=="input"&&tag!=="textarea"&&tag!=="select")continue;',
  '    if(t.length>80)t=t.slice(0,80);',
  '    ref++;',
  '    el.setAttribute("data-dnref",String(ref));',
  '    out.push({ref:ref,tag:tag,type:(el.type||""),text:t,href:(el.href||""),name:(el.name||""),disabled:!!el.disabled,x:Math.round(r.x),y:Math.round(r.y)});',
  '  }',
  '  var body=document.body||document.documentElement;',
  '  return {url:location.href,title:document.title,refs:out,count:out.length,scanned:all.length,',
  '    scrollY:Math.round(window.scrollY||0),docH:(body?body.scrollHeight:0),viewH:window.innerHeight};',
  '})()',
].join('\n');

// 按「人话」找元素 —— 页面上那个写着「登录」的按钮，不需要模型去猜它的 CSS 类名。
// 命中来源按可信度排序：可见文字 ＝ 输入值 ＝ aria-label ＝ placeholder ＝ title ＝ alt。
// 打分：完全相等 4 ＞ 开头相同 3 ＞ 包含 2，再按文字长度微调（越短越可能就是那个按钮本身）。
const JS_PICK_FN = [
  'function _pick(q,exact,formOnly){',
  '  function low(s){return String(s==null?"":s).replace(/\\s+/g," ").trim().toLowerCase();}',
  '  var want=low(q);if(!want)return null;',
  '  var SEL=formOnly?"input,textarea,select,[contenteditable=true]":"a[href],button,input,textarea,select,[role=button],[role=link],[role=tab],[role=menuitem],[contenteditable=true],summary";',
  '  var all=[];try{all=document.querySelectorAll(SEL);}catch(e){return null;}',
  '  var best=null,bs=0,ties=0;',
  '  for(var i=0;i<all.length;i++){',
  '    var el=all[i],r=null;',
  '    try{r=el.getBoundingClientRect();}catch(e){continue;}',
  '    if(!r||r.width<3||r.height<3)continue;',
  '    var st=null;try{st=getComputedStyle(el);}catch(e){continue;}',
  '    if(!st||st.display==="none"||st.visibility==="hidden"||Number(st.opacity)===0)continue;',
  '    var cand=[];',
  '    try{cand=[el.innerText||el.textContent||"",el.value||"",el.getAttribute("aria-label")||"",el.getAttribute("placeholder")||"",el.getAttribute("title")||"",el.getAttribute("alt")||""];}catch(e){cand=[];}',
  '    var sc=0;',
  '    for(var c=0;c<cand.length;c++){',
  '      var s=low(cand[c]);if(!s)continue;',
  '      var v=0;',
  '      if(s===want)v=4;',
  '      else if(!exact&&s.indexOf(want)===0)v=3;',
  '      else if(!exact&&s.indexOf(want)>=0)v=2;',
  '      if(!v)continue;',
  '      v+=Math.max(0,1-Math.min(s.length,120)/240);',
  '      if(v>sc)sc=v;',
  '    }',
  '    if(!sc)continue;',
  '    if(sc>bs+1e-9){bs=sc;best=el;ties=1;}',
  '    else if(Math.abs(sc-bs)<1e-9){ties++;}',
  '  }',
  '  return best?{el:best,score:bs,ties:ties}:null;',
  '}',
].join('\n');

// 点击：ref（快照编号）→ CSS 选择器 → 按文字找；先滚到视野内再点
const JS_CLICK = [
  '(function(ref,sel,q){',
  JS_PICK_FN,
  '  var el=null,why="",how="",ties=1;',
  '  if(ref){try{el=document.querySelector(\'[data-dnref="\'+ref+\'"]\');}catch(e){} if(el)how="ref"; else why="编号 "+ref+" 已失效（页面变了），请先 snapshot 或 find";}',
  '  if(!el&&sel){try{el=document.querySelector(sel);}catch(e){why="选择器语法错误";} if(el)how="selector";}',
  '  if(!el&&q){var p=_pick(q,false,false);if(p){el=p.el;how="text";ties=p.ties;why="";}}',
  '  if(!el)return {ok:false,why:why||"页面里找不到这个元素（页面可能已跳转，请重新看一次页面结构）"};',
  '  try{el.scrollIntoView({block:"center",inline:"center"});}catch(e){}',
  '  var r=el.getBoundingClientRect();',
  '  var info={tag:(el.tagName||"").toLowerCase(),text:(el.innerText||el.value||el.getAttribute("aria-label")||"").replace(/\\s+/g," ").trim().slice(0,60),href:(el.href||""),x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};',
  '  try{if(el.focus)el.focus();}catch(e){}',
  '  try{el.click();}catch(e){return {ok:false,why:"点击失败："+(e&&e.message?e.message:e)};}',
  '  return {ok:true,info:info,how:how,ties:ties,url:location.href};',
  '})',
].join('\n');

// 填字：必须走原生 setter，否则 React/Vue 受控组件收不到（直接改 value 会被框架覆盖回去）
const JS_TYPE = [
  '(function(ref,sel,q,text){',
  JS_PICK_FN,
  '  var el=null,why="",how="",ties=1;',
  '  if(ref){try{el=document.querySelector(\'[data-dnref="\'+ref+\'"]\');}catch(e){} if(el)how="ref"; else why="编号 "+ref+" 已失效，请先 find";}',
  '  if(!el&&sel){try{el=document.querySelector(sel);}catch(e){why="选择器语法错误";} if(el)how="selector";}',
  '  if(!el&&q){var p=_pick(q,false,true);if(p){el=p.el;how="text";ties=p.ties;why="";}}',
  '  if(!el)return {ok:false,why:why||"页面里找不到这个输入框"};',
  '  var tag0=(el.tagName||"").toLowerCase();',
  '  if(!(tag0==="input"||tag0==="textarea"||tag0==="select"||el.isContentEditable))return {ok:false,why:"找到的 <"+tag0+"> 不是输入框，请换个说法，或先用 action=find 看页面上有哪些输入框"};',
  '  try{el.scrollIntoView({block:"center"});}catch(e){}',
  '  try{if(el.focus)el.focus();}catch(e){}',
  '  if(el.isContentEditable&&tag0!=="input"&&tag0!=="textarea"){',
  '    try{el.textContent=text;}catch(e){return {ok:false,why:"写入被页面拒绝："+(e&&e.message?e.message:e)};}',
  '    try{el.dispatchEvent(new Event("input",{bubbles:true}));}catch(e){}',
  '    return {ok:true,value:String(el.textContent||"").slice(0,200),tag:"contenteditable",how:how,ties:ties};',
  '  }',
  '  var proto=null;',
  '  var tag=(el.tagName||"").toUpperCase();',
  '  if(tag==="TEXTAREA")proto=window.HTMLTextAreaElement&&HTMLTextAreaElement.prototype;',
  '  else if(tag==="SELECT")proto=window.HTMLSelectElement&&HTMLSelectElement.prototype;',
  '  else proto=window.HTMLInputElement&&HTMLInputElement.prototype;',
  '  var setter=null;',
  '  try{if(proto){var d=Object.getOwnPropertyDescriptor(proto,"value");if(d&&d.set)setter=d.set;}}catch(e){}',
  '  try{ if(setter)setter.call(el,text); else el.value=text; }catch(e){return {ok:false,why:"写入被页面拒绝："+(e&&e.message?e.message:e)};}',
  '  try{el.dispatchEvent(new Event("input",{bubbles:true}));}catch(e){}',
  '  try{el.dispatchEvent(new Event("change",{bubbles:true}));}catch(e){}',
  '  return {ok:true,value:String(el.value==null?"":el.value).slice(0,200),tag:tag.toLowerCase(),how:how,ties:ties};',
  '})',
].join('\n');

// 语义查找：给模型一支「按人话找」的手电筒。
// 找到的元素当场打上 data-dnref（编号从页面现有最大值往后接，不冲掉 snapshot 给的号），
// 模型下一步就能 action=click ref=<编号> —— 不用知道任何 CSS。
const JS_FIND = [
  '(function(q,role,exact,limit){',
  '  function norm(s){return String(s==null?"":s).replace(/\\s+/g," ").trim();}',
  '  function low(s){return norm(s).toLowerCase();}',
  '  var ROLE={',
  '    button:"button,[role=button],input[type=submit],input[type=button],input[type=reset]",',
  '    link:"a[href],[role=link]",',
  '    input:"input,textarea,select,[contenteditable=true]",',
  '    tab:"[role=tab]",',
  '    menuitem:"[role=menuitem]"',
  '  };',
  '  var SEL=ROLE[low(role)]||"a[href],button,input,textarea,select,[role=button],[role=link],[role=tab],[role=menuitem],[contenteditable=true],summary";',
  '  var want=low(q);',
  '  if(!want)return {ok:false,why:"请给我要找的文字（text 参数）"};',
  '  var all=[];try{all=document.querySelectorAll(SEL);}catch(e){all=[];}',
  '  var hits=[];',
  '  for(var i=0;i<all.length;i++){',
  '    var el=all[i],r=null;',
  '    try{r=el.getBoundingClientRect();}catch(e){continue;}',
  '    if(!r||r.width<3||r.height<3)continue;',
  '    var st=null;try{st=getComputedStyle(el);}catch(e){continue;}',
  '    if(!st||st.display==="none"||st.visibility==="hidden"||Number(st.opacity)===0)continue;',
  '    var cand=[];',
  '    try{cand=[["text",el.innerText||el.textContent||""],["value",el.value||""],["aria",el.getAttribute("aria-label")||""],["ph",el.getAttribute("placeholder")||""],["title",el.getAttribute("title")||""],["alt",el.getAttribute("alt")||""],["name",el.getAttribute("name")||""]];}catch(e){cand=[];}',
  '    var best=0,src="",shown="";',
  '    for(var c=0;c<cand.length;c++){',
  '      var s=low(cand[c][1]);if(!s)continue;',
  '      var sc=0;',
  '      if(s===want)sc=4;',
  '      else if(!exact&&s.indexOf(want)===0)sc=3;',
  '      else if(!exact&&s.indexOf(want)>=0)sc=2;',
  '      if(!sc)continue;',
  '      sc+=Math.max(0,1-Math.min(s.length,120)/240);',
  '      if(sc>best){best=sc;src=cand[c][0];shown=norm(cand[c][1]).slice(0,80);}',
  '    }',
  '    if(!best)continue;',
  '    hits.push({el:el,score:Math.round(best*100)/100,src:src,text:shown,r:r,tag:(el.tagName||"").toLowerCase(),href:(el.href||"")});',
  '  }',
  '  if(!hits.length)return {ok:false,why:"页面里没找到含「"+norm(q)+"」的元素",scanned:all.length};',
  '  hits.sort(function(a,b){return b.score-a.score;});',
  '  var maxRef=0;',
  '  try{var old=document.querySelectorAll("[data-dnref]");for(var k=0;k<old.length;k++){var v=Number(old[k].getAttribute("data-dnref"));if(v>maxRef)maxRef=v;}}catch(e){}',
  '  var n=Math.max(1,Math.min(20,Number(limit)||8));',
  '  var top=hits.slice(0,n),out=[];',
  '  for(var j=0;j<top.length;j++){',
  '    var h=top[j],rr=h.r;',
  '    var inView=(rr.top<window.innerHeight&&rr.bottom>0);',
  '    var ref=String(++maxRef);',
  '    try{h.el.setAttribute("data-dnref",ref);}catch(e){}',
  '    out.push({ref:ref,tag:h.tag,text:h.text,src:h.src,score:h.score,href:h.href,',
  '      x:Math.round(rr.x),y:Math.round(rr.y),w:Math.round(rr.width),ht:Math.round(rr.height),inView:!!inView});',
  '  }',
  '  return {ok:true,query:norm(q),matches:hits.length,shown:out.length,refs:out,ambiguous:hits.length>1,url:location.href,title:document.title};',
  '})',
].join('\n');

// 截图理解的地面真值：此刻视口里有哪些带编号的元素、各自在哪（像素坐标）、有没有弹窗挡着。
// 模型看不见图时，靠这份清单也能说清「截图里有什么、点哪儿」。
const JS_LAYOUT = [
  '(function(){',
  '  function norm(s){return String(s==null?"":s).replace(/\\s+/g," ").trim();}',
  '  var out=[];',
  '  var all=[];try{all=document.querySelectorAll("[data-dnref]");}catch(e){all=[];}',
  '  for(var i=0;i<all.length;i++){',
  '    var el=all[i],r=null;',
  '    try{r=el.getBoundingClientRect();}catch(e){continue;}',
  '    if(!r||r.width<3||r.height<3)continue;',
  '    if(r.bottom<0||r.top>window.innerHeight)continue;',
  '    var t="";',
  '    try{t=norm(el.innerText||el.value||el.getAttribute("aria-label")||el.placeholder||"").slice(0,50);}catch(e){t="";}',
  '    out.push({ref:el.getAttribute("data-dnref"),tag:(el.tagName||"").toLowerCase(),text:t,',
  '      x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),ht:Math.round(r.height)});',
  '    if(out.length>=60)break;',
  '  }',
  '  var ov=null;',
  '  try{',
  '    var d=document.querySelector("[role=dialog],[aria-modal=true],dialog[open],.modal,.Modal,.ant-modal,.el-dialog");',
  '    if(d){var rr=d.getBoundingClientRect();var st=getComputedStyle(d);',
  '      if(st&&st.display!=="none"&&st.visibility!=="hidden"&&Number(st.opacity)!==0&&rr.width>40&&rr.height>40){',
  '        ov={tag:(d.tagName||"").toLowerCase(),text:norm(d.innerText||"").slice(0,70),w:Math.round(rr.width),h:Math.round(rr.height)};}}',
  '  }catch(e){}',
  '  return {els:out,overlay:ov,scrollY:Math.round(window.scrollY||0),',
  '    docH:(document.body?document.body.scrollHeight:0),viewW:window.innerWidth,viewH:window.innerHeight,',
  '    title:document.title,url:location.href};',
  '})()',
].join('\n');

// 读正文
const JS_READ = [
  '(function(sel,max){',
  '  var el=null;',
  '  if(sel){try{el=document.querySelector(sel);}catch(e){return {ok:false,why:"选择器语法错误"};}}',
  '  var t="";',
  '  try{t=el?(el.innerText||el.textContent||""):((document.body&&document.body.innerText)||"");}catch(e){t="";}',
  '  t=String(t||"").replace(/[ \\t]+/g," ").replace(/\\n{3,}/g,"\\n\\n").trim();',
  '  var n=Math.max(1,Math.min(' + MAX_READ + ',Number(max)||6000));',
  '  return {ok:true,text:t.slice(0,n),chars:t.length,truncated:t.length>n,url:location.href,title:document.title};',
  '})',
].join('\n');

// ---------------------------------------------------------------- 动作实现

function waitLoad(wc, ms) {
  return new Promise(function (resolve) {
    let done = false;
    let timer = null;
    const finish = function (why) {
      if (done) return;
      done = true;
      if (timer) { clearTimeout(timer); timer = null; }
      try { wc.removeListener('did-finish-load', onLoad); } catch (_) {}
      resolve(why);
    };
    const onLoad = function () { finish('load'); };
    try { wc.once('did-finish-load', onLoad); } catch (_) { return finish('nolistener'); }
    timer = setTimeout(function () { finish('timeout'); }, ms || NAV_TIMEOUT);
    if (timer && timer.unref) timer.unref();
  });
}

async function actOpen(a) {
  const url = safeUrl(a.url);
  if (!url) return err('E_URL', '只支持 http/https 网址（file://、javascript: 这类本地协议一律不碰）');
  const r = resolveTarget(a.target === 'new' ? 'new' : (a.target || 'current'));
  if (!r.wc) {
    if (r.reason === 'NO_VISIBLE_PAGE') {
      // 用户当前没有打开的网页 → 自动改用自建可见浏览页（不是偷偷 headless）
      const r2 = resolveTarget('new');
      if (!r2.wc) return err('E_NO_PAGE', '没有可用的浏览页，且自建页创建失败');
      return actOpenOn(r2, url, a);
    }
    return err('E_NO_PAGE', '没有可用的浏览页（' + (r.reason || '未知') + '）');
  }
  return actOpenOn(r, url, a);
}

async function actOpenOn(r, url, a) {
  const wc = r.wc;
  await mark(wc);
  bubble('正在你眼前的页面里打开：' + url);
  let done = waitLoad(wc, NAV_TIMEOUT);
  try {
    await wc.loadURL(url);
  } catch (e) {
    // loadURL 在重定向/中断时会抛，但页面常常已经打开了 ⇒ 不直接判失败，交给快照说话
    LOG('WARN', '[AIB] loadURL 抛错（继续尝试快照）：' + (e && e.message));
  }
  const how = await done;
  const snap = await snapshotOf(wc);
  if (!snap.ok) return err('E_SNAPSHOT', '页面打开了但读不到结构：' + snap.why);
  return ok({
    target: r.target, id: r.id, created: r.created, waited: how,
    url: snap.data.url, title: snap.data.title,
    refs: snap.data.refs, count: snap.data.count, scanned: snap.data.scanned,
    scrollY: snap.data.scrollY, docH: snap.data.docH, viewH: snap.data.viewH,
  });
}

async function snapshotOf(wc) {
  try {
    const v = await wc.executeJavaScript(JS_SNAPSHOT, true);
    if (!v || typeof v !== 'object') return { ok: false, why: '页面返回了空结构' };
    return { ok: true, data: v };
  } catch (e) {
    return { ok: false, why: (e && e.message) || '脚本执行失败' };
  }
}

async function actSnapshot(a) {
  const r = resolveTarget(a.target || 'current');
  if (!r.wc) return err('E_NO_PAGE', '当前没有可读的网页' + (r.reason ? '（' + r.reason + '）' : ''));
  const snap = await snapshotOf(r.wc);
  if (!snap.ok) return err('E_SNAPSHOT', snap.why);
  return ok(Object.assign({ target: r.target, id: r.id }, snap.data));
}

async function actClick(a) {
  const r = resolveTarget(a.target || 'current');
  if (!r.wc) return err('E_NO_PAGE', '当前没有可点的网页');
  await mark(r.wc);
  let before = '';
  try { before = r.wc.getURL(); } catch (_) {}
  // ref → selector → text（按人话找）。三个都没给就明说缺什么，别瞎点。
  const q = String(a.text == null ? '' : a.text);
  if (a.ref == null && !String(a.selector || '').trim() && !q.trim()) {
    return err('E_ARG', '点哪个？给我 ref（页面结构里的编号）、selector（CSS）或 text（元素上的文字）之一');
  }
  try {
    const v = await r.wc.executeJavaScript(
      JS_CLICK + '(' + JSON.stringify(a.ref == null ? '' : String(a.ref)) + ',' +
        JSON.stringify(String(a.selector || '')) + ',' + JSON.stringify(q) + ')',
      true
    );
    if (!v || !v.ok) return err('E_NO_EL', (v && v.why) || '点击失败');
    // 点击可能触发跳转：给页面 1.2 秒稳住，再回报当前地址
    await new Promise(function (res) { setTimeout(res, 1200); });
    let url = '';
    try { url = r.wc.getURL(); } catch (_) {}
    return ok({
      target: r.target, id: r.id, clicked: v.info, how: v.how || '', ties: v.ties || 1,
      url: url, urlChanged: !!url && url !== before,
    });
  } catch (e) {
    return err('E_EVAL', '点击没成功：' + ((e && e.message) || '未知'));
  }
}

async function actType(a) {
  if (typeof a.text !== 'string') return err('E_ARG', 'text 必须是字符串');
  const r = resolveTarget(a.target || 'current');
  if (!r.wc) return err('E_NO_PAGE', '当前没有可填的网页');
  await mark(r.wc);
  // type 的定位可以按「这个框叫什么」来 —— field 是框的标签/占位符，text 是要填的内容。
  const q = String(a.field == null ? '' : a.field);
  if (a.ref == null && !String(a.selector || '').trim() && !q.trim()) {
    return err('E_ARG', '填哪个框？给我 ref、selector，或 field（输入框的提示文字/标签）之一');
  }
  try {
    const v = await r.wc.executeJavaScript(
      JS_TYPE + '(' + JSON.stringify(a.ref == null ? '' : String(a.ref)) + ',' +
        JSON.stringify(String(a.selector || '')) + ',' + JSON.stringify(q) + ',' +
        JSON.stringify(a.text) + ')',
      true
    );
    if (!v || !v.ok) return err('E_NO_EL', (v && v.why) || '填字失败');
    return ok({
      target: r.target, id: r.id, filled: v.value, tag: v.tag,
      how: v.how || '', ties: v.ties || 1,
    });
  } catch (e) {
    return err('E_EVAL', '填字没成功：' + ((e && e.message) || '未知'));
  }
}

// 语义查找 —— 按文字/角色找元素，当场发编号给模型，下一步按编号点
async function actFind(a) {
  const r = resolveTarget(a.target || 'current');
  if (!r.wc) return err('E_NO_PAGE', '当前没有可找的网页');
  const q = String(a.text == null ? '' : a.text);
  if (!q.trim()) return err('E_ARG', '找什么？给我 text（要找的文字）');
  await mark(r.wc);
  try {
    const v = await r.wc.executeJavaScript(
      JS_FIND + '(' + JSON.stringify(q) + ',' + JSON.stringify(String(a.role || '')) + ',' +
        (a.exact ? 'true' : 'false') + ',' + String(Number(a.limit) || 8) + ')',
      true
    );
    if (!v || !v.ok) return err('E_NO_EL', (v && v.why) || '没找到', { scanned: v && v.scanned });
    return ok({
      target: r.target, id: r.id, query: v.query, matches: v.matches,
      refs: v.refs, ambiguous: !!v.ambiguous, url: v.url, title: v.title,
    });
  } catch (e) {
    return err('E_EVAL', '查找失败：' + ((e && e.message) || '未知'));
  }
}

const KEY_MAP = {
  enter: 'Return', return: 'Return', tab: 'Tab', escape: 'Escape', esc: 'Escape',
  backspace: 'Backspace', delete: 'Delete', arrowup: 'Up', arrowdown: 'Down',
  arrowleft: 'Left', arrowright: 'Right', space: 'Space', pageup: 'PageUp', pagedown: 'PageDown',
};

async function actPress(a) {
  const r = resolveTarget(a.target || 'current');
  if (!r.wc) return err('E_NO_PAGE', '当前没有可操作的网页');
  const raw = String(a.key || 'Enter');
  const key = KEY_MAP[raw.toLowerCase()] || raw;
  try {
    r.wc.focus();
    r.wc.sendInputEvent({ type: 'keyDown', keyCode: key });
    if (key === 'Return' || key === 'Space' || key.length === 1) {
      r.wc.sendInputEvent({ type: 'char', keyCode: key === 'Space' ? ' ' : (key === 'Return' ? '\r' : key) });
    }
    r.wc.sendInputEvent({ type: 'keyUp', keyCode: key });
    await new Promise(function (res) { setTimeout(res, 400); });
    let url = '';
    try { url = r.wc.getURL(); } catch (_) {}
    return ok({ target: r.target, id: r.id, key: key, url: url });
  } catch (e) {
    return err('E_KEY', '按键没成功：' + ((e && e.message) || '未知'));
  }
}

async function actRead(a) {
  const r = resolveTarget(a.target || 'current');
  if (!r.wc) return err('E_NO_PAGE', '当前没有可读的网页');
  try {
    const v = await r.wc.executeJavaScript(
      JS_READ + '(' + JSON.stringify(String(a.selector || '')) + ',' + String(Number(a.max_chars) || 6000) + ')',
      true
    );
    if (!v || !v.ok) return err('E_READ', (v && v.why) || '读不到正文');
    return ok({ target: r.target, id: r.id, text: v.text, chars: v.chars, truncated: v.truncated, url: v.url, title: v.title });
  } catch (e) {
    return err('E_EVAL', '读正文失败：' + ((e && e.message) || '未知'));
  }
}

async function actScroll(a) {
  const r = resolveTarget(a.target || 'current');
  if (!r.wc) return err('E_NO_PAGE', '当前没有可滚的网页');
  const dy = Number(a.dy || 0) || 600;
  try {
    const v = await r.wc.executeJavaScript(
      '(function(d){window.scrollBy(0,d);return {y:Math.round(window.scrollY||0),h:(document.body?document.body.scrollHeight:0),v:window.innerHeight};})(' + dy + ')',
      true
    );
    return ok({ target: r.target, id: r.id, dy: dy, scrollY: (v && v.y) || 0, docH: (v && v.h) || 0, viewH: (v && v.v) || 0 });
  } catch (e) {
    return err('E_EVAL', '滚动失败：' + ((e && e.message) || '未知'));
  }
}

async function actBack(a) {
  const r = resolveTarget(a.target || 'current');
  if (!r.wc) return err('E_NO_PAGE', '当前没有可后退的网页');
  try {
    const can = r.wc.navigationHistory && r.wc.navigationHistory.canGoBack
      ? r.wc.navigationHistory.canGoBack()
      : (r.wc.canGoBack ? r.wc.canGoBack() : false);
    if (!can) return err('E_NO_HISTORY', '这一页没有上一页可退');
    const done = waitLoad(r.wc, NAV_TIMEOUT);
    if (r.wc.navigationHistory && r.wc.navigationHistory.goBack) r.wc.navigationHistory.goBack();
    else r.wc.goBack();
    await done;
    let url = '';
    try { url = r.wc.getURL(); } catch (_) {}
    return ok({ target: r.target, id: r.id, url: url });
  } catch (e) {
    return err('E_BACK', '后退失败：' + ((e && e.message) || '未知'));
  }
}

async function actShot(a) {
  const r = resolveTarget(a.target || 'current');
  if (!r.wc) return err('E_NO_PAGE', '当前没有可截图的网页');
  try {
    const img = await r.wc.capturePage();
    if (!img || img.isEmpty()) return err('E_SHOT', '截出来是空白（页面可能还在加载）');
    // 截图不等于是「看见了」—— 顺手把画面体检和元素坐标一起带回去
    const probe = probeBitmap(img);
    let lay = null;
    try { lay = await r.wc.executeJavaScript(JS_LAYOUT, true); } catch (_) { lay = null; }
    SHOT_SEQ.n++;
    const file = writeShot(String(a.path || '').trim(), img.toPNG());
    const png = fs.readFileSync(file);
    let url = '';
    try { url = r.wc.getURL(); } catch (_) {}
    const warns = [];
    if (probe && probe.blank) warns.push('整张图几乎全白（有内容像素仅 ' + Math.round(probe.inkRatio * 1000) / 10 + '%），大概率白屏或还没渲染完，别当成页面内容');
    if (probe && probe.nearBlack) warns.push('整张图几乎全黑（平均亮度 ' + probe.meanLum + '），渲染可能失败');
    if (lay && lay.overlay) warns.push('画面被一个弹窗/对话框挡着：「' + (lay.overlay.text || lay.overlay.tag) + '」');
    return ok({
      target: r.target, id: r.id, path: file, bytes: png.length,
      size: img.getSize(), url: url,
      probe: probe,
      overlay: (lay && lay.overlay) || null,
      elements: (lay && lay.els) || [],
      scrollY: (lay && lay.scrollY) || 0,
      docH: (lay && lay.docH) || 0,
      viewH: (lay && lay.viewH) || 0,
      warnings: warns,
      note: a.full_page ? '整页截图暂只截当前视口（页面很长时可用 action=scroll 分段截，或看 elements 里的坐标）' : '',
    });
  } catch (e) {
    return err('E_SHOT', '截图失败：' + ((e && e.message) || '未知'));
  }
}

async function actStatus(a) {
  let list = [];
  try { list = (HOST && HOST.list ? HOST.list() : []) || []; } catch (_) { list = []; }
  const pages = list.filter(function (h) {
    return h && !h.external && /^https?:/i.test(String(h.url || ''));
  }).map(function (h) {
    return { id: h.id, visible: !!h.visible, url: h.url || '', bounds: h.bounds || null };
  });
  return ok({ pages: pages, count: pages.length, aiView: !!HOST.getView(AI_ID) });
}

async function actClose() {
  try {
    const rec = HOST.list().find(function (h) { return h && h.id === AI_ID; });
    if (rec) HOST.hide(AI_ID);
    return ok({ closed: !!rec, note: rec ? '已收起 AI 浏览页（用户自己的页面没动）' : '没有开着的 AI 浏览页' });
  } catch (e) {
    return err('E_CLOSE', '收起失败：' + ((e && e.message) || '未知'));
  }
}

const ACTIONS = {
  open: actOpen,
  snapshot: actSnapshot,
  find: actFind,
  click: actClick,
  type: actType,
  press: actPress,
  read: actRead,
  scroll: actScroll,
  back: actBack,
  shot: actShot,
  status: actStatus,
  close: actClose,
};

// ---------------------------------------------------------------- HTTP 端点

function loopback(req) {
  const ra = String((req.socket && req.socket.remoteAddress) || '');
  return ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
}

function send(res, obj, code) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code || 200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise(function (resolve, reject) {
    let n = 0;
    const chunks = [];
    req.on('data', function (c) {
      n += c.length;
      if (n > MAX_BODY) { reject(new Error('请求体过大')); try { req.destroy(); } catch (_) {} return; }
      chunks.push(c);
    });
    req.on('end', function () {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { reject(new Error('请求体不是合法 JSON')); }
    });
    req.on('error', reject);
  });
}

function writeCred() {
  try {
    fs.mkdirSync(CRED_DIR, { recursive: true });
    const data = JSON.stringify({
      port: PORT, token: TOKEN, pid: process.pid, ver: 'c278',
      at: new Date().toISOString(),
    });
    fs.writeFileSync(CRED_FILE, data, { mode: 0o600 });
    try { fs.chmodSync(CRED_FILE, 0o600); } catch (_) {}
    return true;
  } catch (e) {
    LOG('WARN', '[AIB] 凭据文件写入失败：' + e.message);
    return false;
  }
}

function dropCred() {
  try {
    // 只删自己写的：pid 不符说明已被新实例接管
    const cur = JSON.parse(fs.readFileSync(CRED_FILE, 'utf8'));
    if (cur && Number(cur.pid) && Number(cur.pid) !== process.pid) return;
  } catch (_) {}
  try { fs.unlinkSync(CRED_FILE); } catch (_) {}
}

function startServer() {
  if (SRV) return;
  TOKEN = crypto.randomBytes(24).toString('hex');
  SRV = http.createServer(function (req, res) {
    if (!loopback(req)) return send(res, err('E_REMOTE', '只接受本机调用'), 403);
    const url = String(req.url || '');
    if (url !== '/browse') return send(res, err('E_404', '没有这个端点'), 404);
    if (String(req.method || '').toUpperCase() !== 'POST') return send(res, err('E_METHOD', '只接受 POST'), 405);
    const auth = String(req.headers.authorization || '');
    if (auth !== 'Bearer ' + TOKEN) return send(res, err('E_AUTH', '令牌不符'), 401);
    readBody(req).then(function (body) {
      const act = String((body && body.action) || '').toLowerCase();
      const fn = ACTIONS[act];
      if (!fn) return send(res, err('E_ACTION', '不认识的动作：' + act + '（可用：' + Object.keys(ACTIONS).join(' / ') + '）'), 400);
      return Promise.resolve()
        .then(function () { return fn(body || {}); })
        .then(function (out) { send(res, out, out && out.ok ? 200 : 400); })
        .catch(function (e) {
          LOG('WARN', '[AIB] ' + act + ' 异常：' + ((e && e.message) || e));
          send(res, err('E_INTERNAL', (e && e.message) || '内部错误'), 500);
        });
    }).catch(function (e) {
      send(res, err('E_BODY', (e && e.message) || '读请求失败'), 400);
    });
  });
  SRV.on('error', function (e) { LOG('ERROR', '[AIB] 端点启动失败：' + e.message); SRV = null; });
  SRV.listen(0, '127.0.0.1', function () {
    try { PORT = SRV.address().port; } catch (_) { PORT = 0; }
    writeCred();
    LOG('INFO', '[AIB] 壳内浏览引擎就绪 127.0.0.1:' + PORT + '（purpose=同一页）');
    try { if (_readyResolve) _readyResolve(PORT); } catch (_) {}
  });
  try { SRV.unref && SRV.unref(); } catch (_) {}
}

// ---------------------------------------------------------------- 自举入口

/**
 * 由 subsystem-host.js 在模块末尾调用（这样 main.js 一行都不用改）。
 * @param {{list:Function,getView:Function,getWin:Function,ensureView:Function,show:Function,hide:Function,setBounds:Function,log:Function}} api
 */
function install(api) {
  if (HOST) return { ok: true, already: true };
  if (!api || !api.list || !api.getView || !api.ensureView) {
    return { ok: false, msg: '宿主 API 不全，壳内浏览引擎未启用' };
  }
  HOST = api;
  if (api.log) LOG = api.log;
  try { startServer(); } catch (e) { LOG('WARN', '[AIB] 启动异常：' + e.message); }
  try { process.on('exit', dropCred); } catch (_) {}
  // 主窗尺寸变了跟着走（自建浏览页要始终压在内容区）
  try {
    const win = api.getWin ? api.getWin() : null;
    if (win && win.on) win.on('resize', function () { try { layout(); } catch (_) {} });
  } catch (_) {}
  return { ok: true, port: PORT };
}

module.exports = {
  install,
  ready: () => READY,          // 端点就绪 Promise（resolve 端口号）
  // 供自测/体检：不带 HTTP 直接跑动作
  _actions: ACTIONS,
  _resolve: resolveTarget,
  _cred: function () { return { port: PORT, file: CRED_FILE }; },
  CRED_FILE,
};
