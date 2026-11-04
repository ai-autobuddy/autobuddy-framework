// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// bff/audio-asr.js —— C.160 / P23 长音频转写（零第三方依赖，只用 Node 内置 fetch/FormData/Blob）
// GW.184（2026-10-26）补正：说话人分离已打通，改走 SS-senseaudio-asr-pro ＋ 官方参数名。
//
// ⚠️ 能力边界（2026-10-26 两轮实测，宁缺勿编）：
//   ✔ 转写可用：网关 `POST /v1/audio/transcriptions`，response_format=verbose_json
//     返回 duration ＋ segments[{id,start,end,text}]，时间轴齐全，可直接做长音频分段回看。
//   ✔ 说话人分离可用（仅高精度模型）：参数名是 **enable_speaker_diarization=true**（不是 diarization），
//     配合 max_speakers（2~8）使用；响应里每个 segment 多出 `speaker` 字段（speaker_0 / speaker_1 …）。
//     实测：男声＋女声两段拼接（9.216s）→ speaker_0 / speaker_1 正确分开，文本与时间轴均正确。
//     ⚠️ 参数名写错（如 diarization / speaker_number）会被上游**静默忽略**，不报错只是没有 speaker 字段 —— 这是坑。
//     ⚠️ 标准版（asr-1.5）传了也不生效；只有 asr-pro 会吐 speaker。故开启分离时自动切到 pro。
//   ✘ omni 多模态模型在本网关无可用渠道（503 model_not_found），不要试图绕道。
//
// 出处：官方文档《音色列表 / API 参考》域为 docs.senseaudio.cn；
//   参数名与模型支持范围以 docs.senseaudio.cn 与 api.senseaudio.cn 实调为准。
//
// 设计取舍：
//   · 入参沿用 BFF 既有约定（与 /kb/docs/upload 的 pdfBase64 同构）：JSON ＋ base64，不用 multipart 解析。
//   · 只允许白名单模型，防止调用方传任意模型名把网关当任意后端用。
//   · 文件名做 ASCII 化，避免 FormData 在部分 undici 版本上对非 ASCII filename 编码不一致。

'use strict';

// 上限口径（GW.184 实测）：上游对单个音频文件有 10 MB 硬限制，超了直接回
//   {"code":"invalid_request_error","message":"audio file size exceeds limit"}
//   ⇒ 客户端提前在 9.5 MiB 处拦下并给出可执行提示，不让客户等到上游报错。
//   （48 MB 那个旧上限是错的，11.8 MB 实测被上游拒收；文档同样写 ≤10MB）
const MAX_AUDIO_BYTES = 9953280;            // 9.5 MiB（= 9.5 × 1024 × 1024），≈ 100 分钟 64kbps mp3
const MAX_BODY_CHARS = 16 * 1024 * 1024;    // base64 后请求体上限（9.5MB × 4/3 ≈ 12.7MB，留余量）
const DEFAULT_TIMEOUT_MS = 240000;          // 公网 nginx 读超时 300s，留 60s 余量

// 白名单：实测 200 且能吐 segments 的排前面
// diarization=true 表示该模型实测会返回 segments[].speaker（网关侧路由也已放通）
const ASR_MODELS = [
  { id: 'SS-senseaudio-asr-1.5-260319', label: '标准转写（默认）', segments: true, diarization: false,
    note: '实测 2.5s 返回中文；verbose_json 带 start/end 时间轴' },
  { id: 'SS-senseaudio-asr-pro-1.5-260319', label: '高精度转写（支持说话人分离）', segments: true, diarization: true,
    note: '会议/访谈首选；开启分离后每个分段带 speaker 标签，质量优先、耗时略高' },
  { id: 'SS-senseaudio-asr-lite-1.5-260319', label: '极速转写', segments: false, diarization: false,
    note: '只回整段 text，无时间轴；适合短音频求快' },
  { id: 'SS-senseaudio-asr-deepthink-1.5-260319', label: '深度思考转写', segments: false, diarization: false,
    note: '只回整段 text；适合口音重 / 术语多的素材' },
];
const DEFAULT_MODEL = ASR_MODELS[0].id;
const MODEL_SET = new Set(ASR_MODELS.map((m) => m.id));
const DIARIZATION_MODEL = 'SS-senseaudio-asr-pro-1.5-260319';

// 说话人分离能力声明：供 /audio/asr/models 直接下发，避免前端各写一份
const DIARIZATION_FACT = {
  supported: true,
  model: DIARIZATION_MODEL,
  paramName: 'enable_speaker_diarization',
  maxSpeakersParam: 'max_speakers',
  maxSpeakersRange: [2, 8],
  speakersField: 'segments[].speaker',
  note: '仅高精度模型支持；其他模型传了会被上游静默忽略，本模块会自动切到高精度模型',
  probedAt: '2026-10-26',
};

function asrError(status, message, extra) {
  const e = new Error(message);
  e.status = status;
  if (extra) Object.assign(e, extra);
  return e;
}

// 按魔数嗅探格式（不信任调用方给的扩展名）
function sniffFormat(buf) {
  if (!buf || buf.length < 12) return null;
  const b = buf;
  if (b[0] === 0x49 && b[1] === 0x44 && b[2] === 0x33) return { ext: 'mp3', mime: 'audio/mpeg' };        // ID3
  if (b[0] === 0xFF && (b[1] & 0xE0) === 0xE0) return { ext: 'mp3', mime: 'audio/mpeg' };                 // MPEG 帧同步
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46) return { ext: 'wav', mime: 'audio/wav' }; // RIFF
  if (b[0] === 0x4F && b[1] === 0x67 && b[2] === 0x67 && b[3] === 0x53) return { ext: 'ogg', mime: 'audio/ogg' }; // OggS
  if (b[0] === 0x66 && b[1] === 0x4C && b[2] === 0x61 && b[3] === 0x43) return { ext: 'flac', mime: 'audio/flac' }; // fLaC
  if (b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) return { ext: 'm4a', mime: 'audio/mp4' };   // ....ftyp
  if (b[0] === 0x1A && b[1] === 0x45 && b[2] === 0xDF && b[3] === 0xA3) return { ext: 'webm', mime: 'audio/webm' }; // EBML
  return null;
}

function safeName(name, ext) {
  const raw = String(name || '').trim();
  // 先把扩展名单独摘出来：直接整体清洗会把中文一起清成下划线，
  // 而剥掉开头下划线时又会把「.」一起吃掉，导致「双人对话.mp3」→「mp3.mp3」（GW.184 自测抓到的真 bug）
  const m = /\.([A-Za-z0-9]{2,5})$/.exec(raw);
  const rawExt = m ? m[1].toLowerCase() : '';
  const stemRaw = m ? raw.slice(0, m.index) : raw;
  const stem = stemRaw.replace(/[^\w\-]+/g, '_').replace(/^[_\-]+|[_\-]+$/g, '').slice(0, 60);
  const useExt = rawExt || ext;
  if (!stem || !/[A-Za-z0-9]/.test(stem)) return 'audio.' + useExt;   // 纯中文名 → 统一成 audio.<真实格式>
  return stem + '.' + useExt;
}

function decodeAudio(audioBase64) {
  const b64 = String(audioBase64 || '').replace(/^data:[^;,]*;base64,/, '').replace(/\s+/g, '');
  if (!b64) throw asrError(400, '缺少 audioBase64（音频内容为空）');
  let buf;
  try { buf = Buffer.from(b64, 'base64'); } catch (_) { throw asrError(400, 'audioBase64 不是合法的 base64'); }
  if (!buf.length) throw asrError(400, '音频解码后为空，请检查上传内容');
  if (buf.length > MAX_AUDIO_BYTES) {
    throw asrError(413, `音频过大：${(buf.length / 1048576).toFixed(1)} MB，单次上限 ${(MAX_AUDIO_BYTES / 1048576).toFixed(1)} MB`
      + '（转写服务对单个文件有 10 MB 硬限制）。请切段后再转，例如按 30 分钟一段拆开。', { code: 'ASR_TOO_LARGE' });
  }
  const fmt = sniffFormat(buf);
  if (!fmt) throw asrError(415, '无法识别的音频格式（支持 mp3 / wav / m4a / ogg / flac / webm）');
  return { buf, fmt };
}

// 上游错误码 → 人话（保留 raw 供排查，不把上游原文直接甩给客户）
// 历史：网关按 token 分组放渠道，客户自持 key（组 desk）原本调 SS-senseaudio-asr-* 会回
//   503「No available channel for model … for desk」。GW.184 已建 ASR 专用渠道放通 desk /
//   ab-auto / Automation / default 四组，该错误应只在渠道被停用或换组时出现。
function upstreamMessage(status, data, raw) {
  const code = (data && (data.error && (data.error.code || data.error.type))) || '';
  const msg = (data && data.error && data.error.message) || String(raw || '').slice(0, 200);
  if (/no available channel|model_not_found/i.test(msg)) {
    return { code: 'ASR_NO_CHANNEL',
      message: '当前账号所在的网关分组没有开通转写渠道，转写能力暂不可用（可联系管理员开通，或改用已开通的账号）' };
  }
  if (status === 503) return { code: 'ASR_UPSTREAM_503', message: '转写服务当前不可用，请稍后重试' };
  if (status === 401 || status === 403) return { code: 'ASR_AUTH', message: '网关鉴权失败，请重新登录后再试' };
  if (status === 413) return { code: 'ASR_TOO_LARGE', message: '音频超过上游大小限制（单文件 10 MB），请压缩或切段后再试' };
  if (/size exceeds limit|too large/i.test(msg)) {
    return { code: 'ASR_TOO_LARGE', message: '音频超过上游大小限制（单文件 10 MB），请压缩或切段后再试' };
  }
  if (status === 429) return { code: 'ASR_RATE_LIMIT', message: '请求过于频繁，请稍后重试' };
  if (status >= 500) return { code: 'ASR_UPSTREAM_5XX', message: '上游转写服务异常' + (code ? `（${code}）` : '') };
  return { code: 'ASR_UPSTREAM', message: msg || `上游返回 ${status}` };
}

function normSpeaker(v) {
  const s = String(v == null ? '' : v).trim();
  return s || null;
}

function normalizeSegments(data) {
  const segs = data && data.segments;
  if (!Array.isArray(segs)) return null;
  return segs.map((s, i) => {
    const o = {
      id: Number.isFinite(s.id) ? s.id : i,
      start: Number(s.start) || 0,
      end: Number(s.end) || 0,
      text: String(s.text || '').trim(),
    };
    const sp = normSpeaker(s.speaker);
    if (sp) o.speaker = sp;                 // 只在真有值时才挂字段，不伪造空的
    return o;
  }).filter((s) => s.text);
}

// 把逐段 speaker 汇总成「谁说了多久、说了几段」，方便前端直接渲染
function summarizeSpeakers(segments) {
  if (!Array.isArray(segments) || !segments.length) return null;
  if (!segments.some((s) => s.speaker)) return null;
  const map = new Map();
  for (const s of segments) {
    const k = s.speaker || 'unknown';
    let it = map.get(k);
    if (!it) { it = { id: k, segments: 0, seconds: 0, chars: 0, firstAt: s.start, lastAt: s.end }; map.set(k, it); }
    it.segments += 1;
    it.seconds += Math.max(0, s.end - s.start);
    it.chars += s.text.length;
    if (s.start < it.firstAt) it.firstAt = s.start;
    if (s.end > it.lastAt) it.lastAt = s.end;
  }
  return Array.from(map.values())
    .sort((a, b) => a.firstAt - b.firstAt)
    .map((it) => ({
      id: it.id,
      segments: it.segments,
      seconds: Math.round(it.seconds * 1000) / 1000,
      chars: it.chars,
      firstAt: it.firstAt,
      lastAt: it.lastAt,
    }));
}

/**
 * 转写一段音频。
 * @param {object} input  { audioBase64, name?, model?, language?, prompt?, diarization?, maxSpeakers? }
 * @param {object} deps   { baseUrl, getApiKey, timeoutMs? }
 * @returns {Promise<object>} { ok, model, text, duration, segments, speakers, diarization, audio, usedMs }
 */
async function transcribe(input, deps) {
  const opts = input || {};
  if (!deps || !deps.baseUrl || typeof deps.getApiKey !== 'function') {
    throw asrError(500, '转写模块未正确初始化（缺 baseUrl / getApiKey）');
  }
  const { buf, fmt } = decodeAudio(opts.audioBase64);

  const wantDiar = opts.diarization === true || opts.diarization === 'true' || opts.diarization === 1;
  let model = String(opts.model || '').trim() || DEFAULT_MODEL;
  if (!MODEL_SET.has(model)) {
    throw asrError(400, `不支持的转写模型：${model}（可用：${ASR_MODELS.map((m) => m.id).join(' / ')}）`);
  }
  // 说话人分离只有高精度模型真生效；调用方选了别的模型又要求分离时自动切换并如实回报
  let modelSwitched = false;
  if (wantDiar) {
    const meta = ASR_MODELS.find((m) => m.id === model);
    if (!meta || !meta.diarization) { model = DIARIZATION_MODEL; modelSwitched = true; }
  }
  const diarOn = wantDiar;
  const maxSpeakers = (() => {
    const n = parseInt(opts.maxSpeakers, 10);
    if (!Number.isFinite(n)) return null;
    return Math.min(DIARIZATION_FACT.maxSpeakersRange[1], Math.max(DIARIZATION_FACT.maxSpeakersRange[0], n));
  })();

  const name = safeName(opts.name, fmt.ext);
  const fd = new FormData();
  fd.append('file', new Blob([buf], { type: fmt.mime }), name);
  fd.append('model', model);
  fd.append('response_format', 'verbose_json');
  if (opts.language) fd.append('language', String(opts.language).slice(0, 16));
  if (opts.prompt) fd.append('prompt', String(opts.prompt).slice(0, 800));
  if (diarOn) {
    // ⚠️ 参数名必须是 enable_speaker_diarization，写成 diarization 会被上游静默忽略
    fd.append('enable_speaker_diarization', 'true');
    if (maxSpeakers) fd.append('max_speakers', String(maxSpeakers));
  }

  const key = await deps.getApiKey();
  if (!key) throw asrError(503, '网关密钥不可用，请重新登录后再试');

  const t0 = Date.now();
  let resp;
  try {
    resp = await fetch(deps.baseUrl.replace(/\/$/, '') + '/audio/transcriptions', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key },
      body: fd,
      signal: AbortSignal.timeout(deps.timeoutMs || DEFAULT_TIMEOUT_MS),
    });
  } catch (e) {
    if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
      throw asrError(504, '转写超时（音频较长或上游拥堵），请切段后重试');
    }
    throw asrError(502, '连不上转写服务：' + (e && e.message ? e.message : '网络错误'));
  }

  const raw = await resp.text();
  let data = null;
  try { data = JSON.parse(raw); } catch (_) { /* 上游可能回纯文本 */ }
  const usedMs = Date.now() - t0;

  if (!resp.ok) {
    const m = upstreamMessage(resp.status, data, raw);
    throw asrError(resp.status >= 500 ? 502 : resp.status, m.message, {
      upstreamStatus: resp.status, code: m.code,
    });
  }

  const text = String((data && data.text) || (typeof raw === 'string' && !data ? raw : '') || '').trim();
  if (!text) throw asrError(422, '上游返回空转写结果（音频可能无人声或过短）');

  const segments = normalizeSegments(data);
  const speakers = summarizeSpeakers(segments);
  return {
    ok: true,
    model,
    modelSwitched,                  // 因开启分离而自动换成高精度模型时为 true
    text,
    duration: Number((data && data.duration) || 0) || null,
    segments,                       // 无时间轴时返回 null，不伪装成空数组
    hasTimeline: Array.isArray(segments) && segments.length > 0,
    speakers,                       // 没开分离或上游没吐 speaker 时为 null
    hasSpeakers: Array.isArray(speakers) && speakers.length > 0,
    diarization: DIARIZATION_FACT,
    audio: { name, format: fmt.ext, mime: fmt.mime, bytes: buf.length },
    usedMs,
  };
}

module.exports = {
  ASR_MODELS,
  DEFAULT_MODEL,
  DIARIZATION_MODEL,
  DIARIZATION_FACT,
  MAX_AUDIO_BYTES,
  MAX_BODY_CHARS,
  sniffFormat,
  summarizeSpeakers,
  transcribe,
};
