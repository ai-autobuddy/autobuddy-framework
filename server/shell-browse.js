// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// ============================================================================
// C.278（批二②）：壳内浏览引擎的 BFF 侧客户端
//
// 【一句话】把 `browser_use` 的动作转交给壳里的真实视图执行，并把它的话翻成模型能读的文本。
//
// 【为什么要单独一个文件】
//   bff/index.js 已经 83 万字节，browser_use 里再塞 200 行翻包/格式化代码，
//   以后谁都不敢动它。这里只做三件事：读凭据 → POST → 格式化。
//
// 【怎么找到壳】
//   壳里的 ai-browse.js 启动时监听 127.0.0.1 的随机端口，并把 {port, token, pid}
//   写进 ~/.autobuddy/shell-browse.json（权限 0600，退出即删）。
//   BFF 是 main.js 的子进程，同一台机器同一用户 ⇒ 读这个文件即可拿到入口。
//   不这么做的话就得改 main.js 往 BFF 的 env 里塞令牌 —— 而 main.js 是保护项、
//   同时间段还有别的会话在改它，能不动就不动。
//
// 【失败怎么办】
//   任何「壳不在／令牌失效／端口不通」都标记 fallback=true，让 index.js 退回旧的外部 Chrome 路径，
//   老壳（没带本模块的客户端）与网页版行为完全不变。
// ============================================================================
'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const CRED_FILE = process.env.AB_SHELL_BROWSE_CRED || path.join(os.homedir(), '.autobuddy', 'shell-browse.json');
const CACHE_TTL = 5000;      // 凭据读盘缓存 5s（避免每个动作都碰磁盘）
const REQ_TIMEOUT = 45000;   // 导航 20s + 快照/截图余量

let _cache = { at: 0, v: null };

function readCred(force) {
  const now = Date.now();
  if (!force && _cache.v !== undefined && now - _cache.at < CACHE_TTL) return _cache.v;
  let v = null;
  try {
    const raw = fs.readFileSync(CRED_FILE, 'utf8');
    const j = JSON.parse(raw);
    if (j && j.port && j.token && String(j.ver || '').indexOf('c278') === 0) {
      v = { port: Number(j.port), token: String(j.token), pid: Number(j.pid) || 0 };
    }
  } catch (_) { v = null; }
  _cache = { at: now, v: v };
  return v;
}

/** 开关：AB_BROWSER_SHELL=0 可强制走旧的外部 Chrome（排障/对比用） */
function enabled() {
  return String(process.env.AB_BROWSER_SHELL == null ? '1' : process.env.AB_BROWSER_SHELL) !== '0';
}

function alive(pid) {
  if (!pid) return true;   // 拿不到 pid 就不拦（可能是别的实例写的）
  try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === 'EPERM'; }
}

/** 壳内引擎现在可用吗（只读判断，不发请求） */
function available() {
  if (!enabled()) return false;
  const c = readCred();
  return !!(c && c.port && c.token && alive(c.pid));
}

function post(cred, payload) {
  return new Promise(function (resolve, reject) {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = http.request({
      host: '127.0.0.1',
      port: cred.port,
      path: '/browse',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
        Authorization: 'Bearer ' + cred.token,
      },
      timeout: REQ_TIMEOUT,
    }, function (res) {
      const chunks = [];
      let n = 0;
      res.on('data', function (c) {
        n += c.length;
        if (n > 4 * 1024 * 1024) { try { req.destroy(); } catch (_) {} return; }
        chunks.push(c);
      });
      res.on('end', function () {
        let j = null;
        try { j = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
        catch (e) { return reject(wrapErr('E_PARSE', '壳返回了看不懂的内容', true)); }
        if (j && j.ok) return resolve(j.data || {});
        const e = wrapErr((j && j.code) || 'E_SHELL', (j && j.msg) || '壳内浏览引擎返回失败', softFallback(j && j.code));
        e.retryWithNew = !!(j && j.code === 'E_NO_PAGE');
        return reject(e);
      });
    });
    req.on('timeout', function () { try { req.destroy(); } catch (_) {} reject(wrapErr('E_TIMEOUT', '壳内浏览引擎响应超时', true)); });
    req.on('error', function (e) { reject(wrapErr('E_CONN', '连不上壳内浏览引擎：' + (e && e.message), true)); });
    req.write(body);
    req.end();
  });
}

function wrapErr(code, msg, fallback) {
  const e = new Error(msg);
  e.code = code;
  e.fallback = !!fallback;
  return e;
}

/** 哪些失败该退回旧引擎：壳不在/连不上/令牌失效/没页面 ⇒ 退回；业务错（找不到元素）⇒ 不退回，直接告诉模型 */
function softFallback(code) {
  return code === 'E_CONN' || code === 'E_AUTH' || code === 'E_TIMEOUT' || code === 'E_REMOTE' || code === 'E_404' || code === 'E_NO_PAGE';
}

// ------------------------------------------------------------ 结果格式化

function fmtRefs(refs, limit) {
  const arr = Array.isArray(refs) ? refs : [];
  const top = arr.slice(0, limit || 60);
  const lines = top.map(function (r) {
    let s = '[' + r.ref + '] <' + r.tag + (r.type ? ' type=' + r.type : '') + '> ' + (r.text || '(无文字)');
    if (r.href) s += '  → ' + String(r.href).slice(0, 90);
    if (r.disabled) s += ' （灰的/不可用）';
    return s;
  });
  if (arr.length > top.length) lines.push('…另有 ' + (arr.length - top.length) + ' 个元素未列出（可用 action=snapshot 再取）');
  return lines.join('\n');
}

function fmtPage(d, head) {
  const out = [];
  out.push((head || '') + '标题：' + (d.title || '(无)'));
  out.push('网址：' + (d.url || '(未知)'));
  if (typeof d.scrollY === 'number') out.push('位置：已滚到 ' + d.scrollY + 'px（整页高 ' + (d.docH || '?') + 'px）');
  out.push('');
  out.push('页面上可点的/可填的（共 ' + (d.count || 0) + ' 个，这里列前 ' + Math.min(60, (d.refs || []).length) + ' 个；点的时候把 [编号] 传给 ref）：');
  out.push(fmtRefs(d.refs, 60));
  return out.join('\n');
}

// ------------------------------------------------------------ 对外主入口

/**
 * 在壳内视图里执行一个浏览器动作。
 * @param {object} a   browser_use 的原始参数
 * @returns {Promise<{summary:string, content:string, raw:object}>}
 * @throws  Error（带 code / fallback 标记，由调用方决定是否退回旧引擎）
 */
async function run(a) {
  const act = String((a && a.action) || 'open').trim().toLowerCase();
  const cred = readCred();
  if (!cred) throw wrapErr('E_UNAVAILABLE', '壳内浏览引擎没有就绪（凭据文件不存在）', true);

  const payload = {
    action: act === 'shot' ? 'shot' : act,
    target: String(a.target || 'current'),
    url: a.url,
    ref: a.ref,
    selector: a.selector,
    text: a.text,
    // C.281：type 的「按框名定位」走 field；find 的「找什么」走 text
    field: a.field,
    role: a.role,
    exact: !!a.exact,
    limit: a.limit,
    key: a.key,
    dy: a.dy,
    max_chars: a.max_chars,
    path: a.path,
    full_page: !!a.full_page,
  };

  const d = await post(cred, payload);

  if (act === 'status') {
    const pages = Array.isArray(d.pages) ? d.pages : [];
    return {
      summary: '壳内浏览页 ' + pages.length + ' 个',
      content: pages.length
        ? '以下页面都在客户端窗口里，客户正看着：\n' + pages.map(function (p) {
            return '· ' + p.id + (p.visible ? '（正在看）' : '（已收起）') + ' · ' + (p.url || '(空白)');
          }).join('\n')
        : '壳里当前没有打开任何网页。',
      raw: d,
    };
  }

  if (act === 'close') {
    return { summary: d.closed ? '已收起 AI 浏览页' : '没有开着的 AI 浏览页', content: d.note || '已处理。', raw: d };
  }

  if (act === 'open') {
    return {
      summary: '已在客户端窗口里打开「' + (d.title || d.url) + '」· 可操作元素 ' + (d.count || 0) + ' 个',
      content: fmtPage(d, d.created ? '已在客户端里新开一页（客户看得见）：\n' : '已在客户当前这一页里打开（同一页、登录态还是客户的）：\n') +
        (d.waited === 'timeout' ? '\n（页面 20 秒没加载完就先读了结构，可能还在加载）' : ''),
      raw: d,
    };
  }

  if (act === 'snapshot') {
    return { summary: '页面结构已读到（可操作 ' + (d.count || 0) + ' 个）', content: fmtPage(d, ''), raw: d };
  }

  // C.281：语义查找 —— 把「页面上写着『搜索』的那个按钮」直接变成可点的编号
  if (act === 'find') {
    const refs = Array.isArray(d.refs) ? d.refs : [];
    if (!refs.length) {
      return { summary: '没找到「' + (d.query || '') + '」', content: '页面里没找到含「' + (d.query || '') + '」的可点元素。可以换一种说法，或先 action=snapshot 看全貌。', raw: d };
    }
    const lines = refs.map(function (r) {
      return '[' + r.ref + '] <' + r.tag + '> 「' + (r.text || '(无文字)') + '」' +
        (r.inView ? '' : '  （在屏幕外，点之前我会自己滚过去）') +
        '  位置 ' + r.x + ',' + r.y;
    });
    return {
      summary: '找到 ' + d.matches + ' 个含「' + d.query + '」的元素，列了 ' + refs.length + ' 个',
      content: '含「' + d.query + '」的元素共 ' + d.matches + ' 个，按贴近程度排序：\n' + lines.join('\n') +
        (d.ambiguous ? '\n\n有多个匹配 —— 认定哪个就把前面的 [编号] 交给 ref（这些编号在本页一直有效，直到下一次 snapshot）。' : '') +
        '\n\n下一步：action=click ref=<编号>｜若它是个输入框，用 action=type ref=<编号> text=要填的内容',
      raw: d,
    };
  }

  if (act === 'click') {
    const i = d.clicked || {};
    const tieNote = (d.ties > 1)
      ? '\n注意：页面里有 ' + d.ties + ' 个元素都符合这个描述，我点了最像的那个。要换成别的，先用 action=find 看清单，再按编号点。'
      : '';
    return {
      summary: '已点击「' + String(i.text || i.tag || '').slice(0, 20) + '」',
      content: '已在客户端窗口里点开 <' + (i.tag || '?') + '>「' + (i.text || '') + '」' +
        (d.how === 'text' ? '（按文字找到的，没用选择器）' : '') +
        (i.href ? '\n指向：' + i.href : '') +
        (d.urlChanged ? '\n页面已跳到：' + d.url : '\n页面没跳转（可能只是展开/收起）') +
        tieNote,
      raw: d,
    };
  }

  if (act === 'type') {
    const tieNote = (d.ties > 1)
      ? '\n注意：有 ' + d.ties + ' 个框都符合这个描述，我填了最像的那个。要换，先用 action=find role=input 看清单。'
      : '';
    return {
      summary: '已填入 ' + String(d.filled || '').length + ' 个字',
      content: '已往 <' + (d.tag || 'input') + '> 填好：' + String(d.filled || '') +
        (d.how === 'text' ? '（按框的提示文字找到的）' : '') +
        '\n（没按回车；要提交请接着 action=press key=Enter，或 action=click 那个提交按钮）' + tieNote,
      raw: d,
    };
  }

  if (act === 'press') {
    return { summary: '已按键 ' + d.key, content: '已按下 ' + d.key + ' 键。' + (d.url ? '\n当前网址：' + d.url : ''), raw: d };
  }

  if (act === 'read') {
    if (!d.chars) return { summary: '这一块没读到文字', content: '（没读到文字：选择器可能不对，或这块还没加载出来）', raw: d };
    return {
      summary: '读到 ' + d.chars + ' 字',
      content: (d.title ? '《' + d.title + '》\n\n' : '') + d.text + (d.truncated ? '\n\n（后面还有，需要全量可以再读一次并调大 max_chars）' : ''),
      raw: d,
    };
  }

  if (act === 'scroll') {
    return {
      summary: '已滚动 ' + d.dy + 'px',
      content: '滚到 ' + d.scrollY + 'px（整页高 ' + d.docH + 'px，视口 ' + d.viewH + 'px）。',
      raw: d,
    };
  }

  if (act === 'back') {
    return { summary: '已后退', content: '已退回上一页：' + (d.url || '(未知)'), raw: d };
  }

  if (act === 'shot') {
    const p = d.probe || {};
    const els = Array.isArray(d.elements) ? d.elements : [];
    const warns = Array.isArray(d.warnings) ? d.warnings : [];
    const out = [];
    out.push('截图：' + d.path + '（' + Math.round((d.bytes || 0) / 1024) + ' KB，' +
      ((d.size && d.size.width) || '?') + '×' + ((d.size && d.size.height) || '?') + '）');
    if (typeof p.inkRatio === 'number') {
      out.push('画面体检：有内容像素 ' + (Math.round(p.inkRatio * 1000) / 10) + '%，平均亮度 ' + p.meanLum +
        '（采样 ' + p.sampled + ' 点）');
    }
    if (warns.length) out.push('⚠ ' + warns.join('\n⚠ '));
    if (els.length) {
      out.push('');
      out.push('截图这块画面里，现在有这些可操作元素（坐标以左上角为原点，单位像素）：');
      out.push(els.slice(0, 15).map(function (e) {
        return '[' + e.ref + '] <' + e.tag + '> 「' + (e.text || '') + '」 @ ' + e.x + ',' + e.y + ' ' + e.w + '×' + e.ht;
      }).join('\n'));
      if (els.length > 15) out.push('…另有 ' + (els.length - 15) + ' 个在视口内未列出');
    } else {
      out.push('（视口里没有带编号的元素 —— 如果刚打开页面还没 snapshot，先 snapshot 一次再看截图）');
    }
    if (d.note) out.push(d.note);
    return {
      summary: '截图已存到 ' + d.path + (p.blank ? ' · ⚠ 疑似白屏' : '') + (d.overlay ? ' · ⚠ 有弹窗遮挡' : ''),
      content: out.join('\n'),
      raw: d,
    };
  }

  return { summary: '已执行 ' + act, content: JSON.stringify(d), raw: d };
}

module.exports = {
  available,
  enabled,
  readCred,
  run,
  CRED_FILE,
};
