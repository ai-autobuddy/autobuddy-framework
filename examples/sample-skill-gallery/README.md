# Sample Skill Gallery · 超级技能库示例

一个「AI 技能库」子系统的**完整可运行示例**：纯静态页面 + JSON 数据，无后端、无登录、无计费。

## 这是什么

| 文件 | 作用 |
| --- | --- |
| `index.html` | 单文件静态页（浅色），含搜索 / 分类 / 分页 / 详情 |
| `skills_data.json` | 全量技能数据（**75,682 条**，25 个分类，约 41.6 MB） |
| `skills_data.json.gz` | 同一份数据的 gzip 压缩版（约 9.8 MB，页面优先取它） |

单条技能字段：`category`（分类）· `title`（名称）· `description`（简介）· `link`（外链）· `slug` · `author` · `version` · `downloads` · `installs` · `stars` · `date` · `topics`

分类示例（前 5）：AI与大模型 17,800 ・ 其他综合技能 9,513 ・ 编程与开发 6,872 ・ Word处理 6,224 ・ 操作电脑 5,825

## 怎么跑

直接用浏览器打开 `index.html`，或在仓库根起一个静态服务：

```bash
python3 -m http.server 8080
# 打开 http://localhost:8080/examples/sample-skill-gallery/
```

页面会自动找 `./skills_sample.json` → 回退 `./skills_data.json.gz` → 回退 `./skills_data.json`。
**注意**：`index.html` 用 `fetch` 取数据，`file://` 直接双击打开会被浏览器拦，请走上面的本地静态服务。

## 数据契约（换成你自己的数据）

`skills_data.json` 就是一个 JSON 数组，每项一条技能（字段见上）。要接自己的数据源：

- 把 `skills_data.json` 换成自己的同结构数组即可；
- 或只放一个 `skills_sample.json`（同结构、条数少），页面会优先用它。

## 怎么挂进框架

按 [`docs/integration-guide.md`](../../docs/integration-guide.md) 的 `SUB_META` 六字段登记：

```json
{ "ico": "layer-group", "name": "超级技能库", "desc": "AI 技能全量库，按需取用",
  "cmd": "帮我找一个做数据可视化的技能", "url": "https://your-host/subsystems/skill-gallery/index.html", "live": false }
```

## 版权说明

技能数据来源于公开互联网（ClawHub / skills.sh），仅供学习交流，所有商标归原公司所有；外链跳转目标由各自站点负责。
