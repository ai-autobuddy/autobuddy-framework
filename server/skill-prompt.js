// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// AutoBuddy 技能清单按需注入（C.149 · P0-2）
// 背景：技能数量到几百个时，「每个技能一行名字+描述」的清单会把系统提示顶到十几 KB，
//   每轮都随上下文发一次 —— 既烧 token 又挤占模型注意力（真正相关的规程反而被淹）。
// 口径（照老板 P0-2 原话「只注入命中触发词的技能」）：
//   ① 本轮命中的技能：正文/摘要由上层注入，清单里**不再重复列**（重复=纯浪费）
//   ② 未命中的技能：只列名字，不列描述（描述通常比名字长 2~4 倍）
//   ③ 总量硬上限（默认 60 条），超出部分折成一行「另有 N 个技能（说出技能名即可调用）」
//   ⇒ 名字不会丢（模型仍知道有哪些能力可点名调用），体积按实测口径大幅下降。
// ⚠️ 这是纯函数，不碰文件与网络，便于单元测试；禁用开关为 max=Infinity + namesOnly=false 即可还原旧行为。

'use strict';

const SKILL_LIST_MAX = 60;      // 清单最多列多少条（超出折行）
const SKILL_DESC_MAX = 36;      // 未命中技能描述截断长度（仅 namesOnly=false 时生效）

function skillName(it) {
  return String((it && (it.name || it.slug || it.id)) || '').trim();
}

function skillDesc(it, max) {
  const d = String((it && (it.desc || it.summary || it.cat)) || '').replace(/\s+/g, ' ').trim();
  if (!d) return '';
  return d.length > max ? d.slice(0, max) + '…' : d;
}

/**
 * @param {Array} items 技能数组（可含 noModelInvoke / deferLoad 标记）
 * @param {Object} opts { isHit(skill)->bool, max, descMax, namesOnly, enableModelInvocationOnly }
 * @returns {{text:string, shown:number, hidden:number, total:number, hit:number}}
 */
function formatSkillList(items, opts) {
  const o = opts || {};
  const max = (o.max === Infinity) ? Infinity : Math.max(1, Number(o.max) || SKILL_LIST_MAX);
  const descMax = Math.max(0, Number(o.descMax) || SKILL_DESC_MAX);
  const isHit = typeof o.isHit === 'function' ? o.isHit : () => false;
  const arr = (Array.isArray(items) ? items : [])
    .filter((x) => x && (o.enableModelInvocationOnly === false ? true : !x.noModelInvoke));

  const lines = [];
  let hidden = 0;
  let hit = 0;
  for (const it of arr) {
    if (isHit(it)) { hit++; continue; }          // 命中技能正文已注入，清单不重复
    const n = skillName(it);
    if (!n) continue;
    if (lines.length >= max) { hidden++; continue; }
    const d = (it.deferLoad || o.namesOnly) ? '' : skillDesc(it, descMax);
    lines.push('・' + n + (d ? '：' + d : ''));
  }
  let text = lines.join('\n');
  if (hidden > 0) text += (text ? '\n' : '') + '…另有 ' + hidden + ' 个技能（说出技能名即可调用）';
  return { text, shown: lines.length, hidden, total: arr.length, hit };
}

module.exports = { SKILL_LIST_MAX, SKILL_DESC_MAX, formatSkillList, skillName };
