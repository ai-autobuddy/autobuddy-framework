// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 DaNiu AI Intelligent Technology
// ima 知识库解析器 v2（API 驱动，零依赖，纯 HTTP POST）
// 绕过 ima 客户端拦截的正确路径：调 ima 内部接口
//   share 版：POST /cgi-bin/knowledge_share_get/get_share_info
//     body: { share_id, folder_id?, cursor?, limit? }
//   kb 版（v70 新增）：POST /cgi-bin/knowledge_share_get/channel_get_knowledge_list
//     body: { list_req: { knowledge_base_id, folder_id?, cursor?, limit?, sort_type:9, need_default_cover:true }, channel: ... }
// 无需登录、无需 JS 渲染、返回结构化 JSON（含 folder_id / abstract / cover_urls / introduction）
//
// 内容类型：media_type 99=文件夹(分类) 1=PDF 2=网址 其他=笔记/图片等
// 轻量化：不落盘、不缓存文件，实时请求实时返回

'use strict';

const API_SHARE = 'https://ima.qq.com/cgi-bin/knowledge_share_get/get_share_info';
const API_KB    = 'https://ima.qq.com/cgi-bin/knowledge_share_get/channel_get_knowledge_list';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

// 调 ima 内部接口拉某层列表（share 版）
async function fetchLevel(shareId, folderId, cursor) {
  const body = { share_id: shareId, cursor: cursor || '', limit: 20 };
  if (folderId) body.folder_id = folderId;
  const r = await fetch(API_SHARE, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': UA,
      'Referer': `https://ima.qq.com/wiki/?shareId=${shareId}`,
      'Origin': 'https://ima.qq.com',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error(`ima API ${r.status}`);
  const d = await r.json();
  if (d.code !== 0) throw new Error(`ima code ${d.code}: ${d.msg || ''}`);
  return d;
}

// 调 ima 内部接口拉某层列表（kb_id 版，v70 新增）
async function fetchLevelByKb(kbId, folderId, cursor) {
  const body = {
    list_req: {
      cursor: cursor || '',
      limit: 20,
      knowledge_base_id: kbId,
      sort_type: 9,
      need_default_cover: true,
    },
    channel: 'official_account',
  };
  if (folderId) body.list_req.folder_id = folderId;
  const r = await fetch(API_KB, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': UA,
      'Referer': `https://ima.qq.com/wiki/?knowledgeBaseId=${kbId}`,
      'Origin': 'https://ima.qq.com',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) throw new Error(`ima kb API ${r.status}`);
  const d = await r.json();
  if (d.code !== 0) throw new Error(`ima kb code ${d.code}: ${d.msg || ''}`);
  // kb 版返回结构是 list_rsp，统一成 share 版的字段名
  const rsp = d.list_rsp || d;
  return {
    knowledge_list: rsp.knowledge_list || [],
    total_size: rsp.total_size || 0,
    is_end: !!rsp.is_end,
    next_cursor: rsp.next_cursor || '',
    current_path: rsp.current_path || [],
  };
}

// 把 ima 内容项映射成统一结构
function mapItem(it) {
  const t = it.media_type;
  const isFolder = t === 99;
  const typeName = (it.media_type_info && it.media_type_info.name) || (isFolder ? '分类' : '文档');
  // 预览图：cover_urls 第一个（PDF 首页预览图，带签名可直接访问）
  let cover = '';
  if (Array.isArray(it.cover_urls) && it.cover_urls.length) cover = it.cover_urls[0];
  // 提清晰度：腾讯云数据万象参数前置（签名只对 path+首个参数有效，追加无效）
  // 原始 793x1122/18KB → 1600x2264/92KB（实测 2026-09-10，2倍分辨率）
  if (cover && cover.includes('image.myqcloud.com')) {
    const qi = cover.indexOf('?');
    const base = qi >= 0 ? cover.slice(0, qi) : cover;
    const qs = qi >= 0 ? cover.slice(qi + 1) : '';
    cover = base + '?imageMogr2/thumbnail/1600x' + (qs ? '&' + qs : '');
  }
  // 摘要：abstract 去掉 "AI摘要: " 前缀
  let summary = (it.abstract || '').replace(/^AI摘要[:：]\s*/, '').trim();
  // 正文预览：introduction（正文开头文本）
  let intro = (it.introduction || '').trim();
  // 网址类的直链
  let link = '';
  if (t === 2 && /^https?:/.test(it.raw_file_url || '')) link = it.raw_file_url;
  else if (t === 2 && /^https?:/.test(it.source_path || '')) link = it.source_path;

  return {
    title: it.title || '',
    type: typeName,
    isFolder,
    folderId: isFolder ? (it.folder_info && it.folder_info.folder_id) || it.media_id : '',
    fileCount: isFolder ? parseInt((it.folder_info && it.folder_info.file_number) || '0', 10) : 0,
    time: it.time_wording || '',
    summary,
    intro,
    cover,
    link,
    mediaType: t,
    fileSize: it.file_size || 0,
  };
}

// 解析某一层（根或某个分类），返回该层列表
// folderId 空 = 根层；cursor 用于分页加载更多
// 支持 shareId 或 kbId（二选一）
async function parseLevel(shareId, folderId, cursor, kbId) {
  const d = kbId
    ? await fetchLevelByKb(kbId, folderId, cursor || '')
    : await fetchLevel(shareId, folderId, cursor || '');
  const items = (d.knowledge_list || []).map(mapItem);
  // 知识库名：current_path 第一段
  let kbName = '';
  const cp = d.current_path || [];
  if (cp.length) kbName = cp[0].name || '';
  return {
    kbName,
    items,
    total: d.total_size || 0,
    isEnd: !!d.is_end,
    nextCursor: d.next_cursor || '',
    currentPath: cp.map(x => x.name),
    folderId: folderId || '',
  };
}

module.exports = { parseLevel, fetchLevel, fetchLevelByKb };
