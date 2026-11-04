// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// watermark.js —— C.183 试用版产物水印（主进程，烧在文件里，改前端去不掉）
//
// 产品口径（2026-10-28 老板拍板）：
//   正版客户 → 一点水印都不打；
//   未授权 / 试用 / 被冻结 / 品牌被换 / 文件被改 → 导出产物烧「DaNiu-AI 试用版」角标。
//
// 设计原则：
//   · **fail-closed**：判定该打水印时，只要水印素材缺失或 ffmpeg 失败，就**拒绝交付产物**。
//     绝不能"水印失败就跳过"——那等于给白嫖开一条路。
//   · 只处理最终产物文件，不解析上游 ffmpeg 命令，避免注入复杂 filter 时把原命令搞坏。
//   · 全程异步 spawn，不阻塞主线程。
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// 水印位置：右下角，距边 36px（实测 1280x720 ~ 4K 观感都合适）
const WM_MARGIN = 36;

function _run(ffmpegPath, args, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => { if (!done) { done = true; resolve(r); } };
    let child;
    try {
      child = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (e) {
      return finish({ ok: false, code: -1, err: String((e && e.message) || e) });
    }
    let stderr = '';
    try { child.stderr.on('data', (d) => { if (stderr.length < 4000) stderr += String(d); }); } catch (_) {}
    const t = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
      finish({ ok: false, code: -2, err: 'timeout' });
    }, timeoutMs || 300000);
    child.on('error', (e) => { clearTimeout(t); finish({ ok: false, code: -3, err: String((e && e.message) || e) }); });
    child.on('close', (code) => { clearTimeout(t); finish({ ok: code === 0, code: code, err: code === 0 ? '' : stderr.slice(-800) }); });
  });
}

// 是否需要打水印。白名单放行：只有"正版且四项全绿"才免水印。
// licenseStatus 传 licenseStatus() 的返回；无授权信息时按需打水印处理（fail-closed）。
function shouldWatermark(licenseStatus) {
  const ls = licenseStatus || {};
  const g = global.__guardState || {};
  if (ls.licensed !== true) return { wm: true, reason: 'not_licensed' };
  if (ls.frozen || global.__licenseFrozen) return { wm: true, reason: 'license_frozen' };
  if (g.clockRollback) return { wm: true, reason: 'clock_rollback' };
  if (g.brandViolated) return { wm: true, reason: 'brand_tampered' };
  if (global.__integrityDegraded) return { wm: true, reason: 'integrity_degraded' };
  return { wm: false, reason: 'licensed_ok' };
}

// 给视频文件原地烧水印。成功返回 { ok:true }，文件已被替换。
// 失败返回 { ok:false, reason, detail } —— 调用方必须据此拒绝交付，不得静默放行。
async function burnTrialWatermark(opts) {
  const o = opts || {};
  const videoPath = o.videoPath;
  const ffmpegPath = o.ffmpegPath;
  const wmPngPath = o.wmPngPath;

  if (!videoPath || !fs.existsSync(videoPath)) return { ok: false, reason: 'video_missing' };
  if (!ffmpegPath || !fs.existsSync(ffmpegPath)) return { ok: false, reason: 'ffmpeg_missing' };
  // 素材缺失必须硬失败：客户删掉水印图就等于免水印，这条路要封死
  if (!wmPngPath || !fs.existsSync(wmPngPath)) return { ok: false, reason: 'watermark_asset_missing' };

  const ext = path.extname(videoPath) || '.mp4';
  const tmp = videoPath + '.wm' + ext;
  try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}

  const args = [
    '-y',
    '-i', videoPath,
    '-i', wmPngPath,
    // 必须给 overlay 输出命名并显式 map，否则 -map 0:v:0 会取到「原始未处理流」，
    // 水印被静默丢弃（2026-10-28 实测踩到：文件变了、返回成功，但画面里没有水印）。
    '-filter_complex', '[0:v][1:v]overlay=W-w-' + WM_MARGIN + ':H-h-' + WM_MARGIN + '[v]',
    '-map', '[v]',
    '-map', '0:a?',
    '-c:a', 'copy',
    '-c:v', 'libx264',
    '-preset', 'veryfast',
    '-crf', '18',
    '-pix_fmt', 'yuv420p',
    tmp,
  ];

  const r = await _run(ffmpegPath, args, o.timeoutMs || 600000);
  if (!r.ok) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
    return { ok: false, reason: 'ffmpeg_failed', detail: r.err || ('exit ' + r.code) };
  }
  if (!fs.existsSync(tmp) || fs.statSync(tmp).size < 1024) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
    return { ok: false, reason: 'output_invalid' };
  }

  // 原子替换：先备份原文件，替换成功后删除备份
  const bak = videoPath + '.orig';
  try {
    if (fs.existsSync(bak)) fs.unlinkSync(bak);
    fs.renameSync(videoPath, bak);
    fs.renameSync(tmp, videoPath);
    try { fs.unlinkSync(bak); } catch (_) {}
  } catch (e) {
    // 替换失败要尽力还原原文件，不能把客户的产物搞丢
    try { if (!fs.existsSync(videoPath) && fs.existsSync(bak)) fs.renameSync(bak, videoPath); } catch (_) {}
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (_) {}
    return { ok: false, reason: 'replace_failed', detail: String((e && e.message) || e) };
  }

  return { ok: true, watermarked: true, size: fs.statSync(videoPath).size };
}

module.exports = { shouldWatermark, burnTrialWatermark, WM_MARGIN };
