# Sample Tool Gallery · AI 工具宝库示例

一个「AI 工具导航」子系统的**完整可运行示例**：纯静态页面 + 内嵌数据，无后端、无登录、无计费。

## 这是什么

- `index.html` —— 单文件静态页（浅色），内嵌 `const DATA = { sections: [...] }`
- 数据规模：**18 个分类 / 2,576 张工具卡**（热门工具 / AI写作 / AI PPT / AI图片 / AI视频 / AI办公 / AI编程 / AI设计 / AI音频 / AI趣味 / AI求职 / AI翻译 / AI学习 / AI法律 / AI金融 / AI营销 / AI大模型 / AI智能助手）
- 每张卡字段：`name`（名称）· `desc`（简介）· `url`（跳转地址）· `icon`（图标）

## 怎么跑

直接用浏览器打开 `index.html`，或在仓库根起一个静态服务：

```bash
python3 -m http.server 8080
# 打开 http://localhost:8080/examples/sample-tool-gallery/
```

不需要 Node 依赖、不联网取数、不调用任何后端接口。

## 数据契约（换成你自己的数据）

页面数据全部来自 `index.html` 里这一行：

```js
const DATA = {
  "sections": [
    { "id": "hot", "name": "热门工具", "icon": "<svg path>", "color": "#ff6b35",
      "cards": [ { "name": "…", "desc": "…", "url": "…", "icon": "…" } ] }
  ]
};
```

要接自己的数据源，两种做法：

- **改数据**：替换 `DATA.sections`（分类名、卡片数组）即可，渲染逻辑不用动。
- **改取数**：把 `const DATA = {...}` 换成 `fetch('./your-data.json').then(r => r.json())`，按同一结构返回。

## 怎么挂进框架

按 [`docs/integration-guide.md`](../../docs/integration-guide.md) 的 `SUB_META` 六字段登记：

```json
{ "ico": "gem", "name": "AI工具宝库", "desc": "AI 工具导航合集",
  "cmd": "帮我找适合做PPT的AI工具", "url": "https://your-host/subsystems/tool-gallery/index.html", "live": false }
```

## 版权说明

工具条目信息整理自公开互联网，仅供学习交流，所有商标归原公司所有；外链跳转目标由各自站点负责。
