# 文档索引

本目录存放面向**接入方与贡献者**的说明文档。产品全景、参数、路线图在根目录 [README](../README.md)。

---

## 现有文档

| 文档 | 讲什么 | 适合谁 |
| --- | --- | --- |
| [接入指南](integration-guide.md) | 五层接入顺序、每层最小代码、19 个模块的职责与 Electron 依赖表、能力边界、常见问题 | 想把框架接进自己项目的人 |
| [../README.md](../README.md) | 这是什么、边界在哪、工作原理、实测参数、生态规模、路线图 | 第一次接触这个项目的人 |
| [../CONTRIBUTING.md](../CONTRIBUTING.md) | 提 Issue / PR 的规矩、代码风格、投影关系 | 想提代码的人 |
| [../SECURITY.md](../SECURITY.md) | 怎么报安全漏洞、支持范围 | 发现安全问题的人 |
| [../CHANGELOG.md](../CHANGELOG.md) | 每个版本改了什么 | 升级前想看差异的人 |

---

## 图片资源

`images/` 下是本项目产品形态的实拍截图。README 正文只引用 `05-subsystems.png`（子系统工作台）一张，其余作为资源保留在仓库内，供文档或后续页面按需引用：

| 文件 | 内容 | README 正文引用 |
| --- | --- | --- |
| `05-subsystems.png` | 子系统工作台 | ✅ 是（图 1） |
| `00-home.png` | 主界面 | ○ 否 |
| `01-chat-and-tasks.png` | 对话与任务 | ○ 否 |
| `02-six-departments.png` | 六大部门 | ○ 否 |
| `03-automation-templates.png` | 自动化模板 | ○ 否 |
| `04-workflow-canvas.png` | 流程画布 | ○ 否 |
| `06-client-demo.png` | 桌面客户端 | ○ 否 |
| `logo.png` | 项目标识 | ✅ 是（页首 logo） |

---

## 尚未补齐（按批次补）

▪ **生产部署注意事项** —— 打包、签名、自动更新的运维口径
▪ **性能调优指南** —— 池并发取值、知识库索引策略、内存水位设定
▪ **CLI 脚手架** —— 一条命令生成最小可跑宿主

节奏见根目录 README [路线图](../README.md#十三路线图)。文档缺失或与代码不符，按 [CONTRIBUTING.md](../CONTRIBUTING.md) 第二节开 Issue 即可 —— 这属于我们明确接受的贡献。
