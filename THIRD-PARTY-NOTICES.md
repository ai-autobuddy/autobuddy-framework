# Third-Party Notices

AutoBuddy Framework includes the third-party software listed below. Each component
is provided under its own license, and the terms of that license govern that
component. Nothing in this file grants any right to use the "AutoBuddy", "DaNiu AI"
or "大牛 AI" names, logos, or other brand assets.

This project itself is licensed under the Apache License 2.0 — see [`LICENSE`](LICENSE).

Where a component's license requires that a copy of the license text travel with the
distribution, the full text is reproduced under [`licenses/`](licenses/). Components
licensed under Apache-2.0 are covered by the [`LICENSE`](LICENSE) file in the root of
this repository.

---

## Runtime

| Component | Version | License | License text | Project |
|---|---|---|---|---|
| Electron | 43.4.1 | MIT | https://github.com/electron/electron/blob/main/LICENSE | https://github.com/electron/electron |

Electron bundles Chromium and Node.js, each of which carries its own set of
third-party licenses. As is standard practice, those are referenced rather than
enumerated: the complete notices are available through `chrome://credits` inside the
running application, and at the URLs above.

## Bundled front-end libraries

These libraries are used by the AutoBuddy web client. When the web client is built,
they are placed under `web/vendor/`. Full license texts are reproduced under
[`licenses/`](licenses/) in this repository.

| Component | Version | License | Copyright | License text |
|---|---|---|---|---|
| Apache ECharts | 5.6.1 | Apache-2.0 | Licensed to the Apache Software Foundation (ASF) | `LICENSE` (root) |
| PDF.js (pdfjs-dist) | — | Apache-2.0 | Copyright 2023 Mozilla Foundation | `LICENSE` (root) |
| SheetJS (xlsx, Community Edition) | 0.18.5 | Apache-2.0 | Copyright SheetJS LLC | `LICENSE` (root) |
| docx-preview | — | Apache-2.0 | Copyright Volodymyr Baydalka | `LICENSE` (root) |
| KaTeX | 0.16.11 | MIT | Copyright (c) 2013-2020 Khan Academy and other contributors | [`licenses/katex/LICENSE`](licenses/katex/LICENSE) |
| markdown-it | 14.1.0 | MIT | Copyright (c) 2014 Vitaly Puzrin, Alex Kocharin | [`licenses/markdown-it/LICENSE`](licenses/markdown-it/LICENSE) |
| highlight.js | 11.11.1 | BSD-3-Clause | Copyright (c) 2006, Ivan Sagalaev | [`licenses/highlight.js/LICENSE`](licenses/highlight.js/LICENSE) |
| JSZip | 3.10.1 | MIT (dual MIT / GPLv3 — used here under the MIT option) | Copyright (c) 2009-2016 Stuart Knightley | [`licenses/jszip/LICENSE`](licenses/jszip/LICENSE) |
| ExcelJS | 4.4.0 (2023-10 build) | MIT | Copyright (c) 2014-2019 Guyon Roche | [`licenses/exceljs/LICENSE`](licenses/exceljs/LICENSE) |
| PptxGenJS | 3.12.0 | MIT | Copyright (c) 2015-2022 Brent Ely | [`licenses/pptxgenjs/LICENSE`](licenses/pptxgenjs/LICENSE) |
| Yjs | — | MIT | Copyright (c) 2023 Kevin Jahns | MIT text, see below |
| React | 18.3.1 | MIT | Copyright (c) Facebook, Inc. and its affiliates | [`licenses/react/LICENSE`](licenses/react/LICENSE) |
| ReactDOM | 18.3.1 | MIT | Copyright (c) Facebook, Inc. and its affiliates | [`licenses/react/LICENSE`](licenses/react/LICENSE) |
| React Flow (@xyflow/react) | — | MIT | Copyright (c) 2019-2024 webkid GmbH | [`licenses/xyflow/LICENSE`](licenses/xyflow/LICENSE) |

JSZip additionally bundles **pako** (MIT, https://github.com/nodeca/pako). Because
this project uses JSZip under the MIT option, the GPLv3 alternative does not apply to
this distribution.

## Server dependencies

| Component | License | License text | Project |
|---|---|---|---|
| qrcode | MIT | MIT text, see below | https://github.com/soldair/node-qrcode |
| better-sqlite3 (optional) | MIT | MIT text, see below | https://github.com/WiseLibs/better-sqlite3 |

`better-sqlite3` is an optional dependency. The runtime falls back to the built-in
`node:sqlite` module when it is not installed.

## Fonts

| Component | Version | License | Copyright |
|---|---|---|---|
| Noto Sans SC (subset, 51 web-font slices) | 2.002 | SIL Open Font License 1.1 | Copyright (c) 2014-2020 Adobe |

The font is distributed as a character subset; per the OFL the original font name is
retained in the font metadata and the copyright / license notice is preserved inside
every `woff2` file. Full license text:
[`licenses/noto-sans-sc-OFL.txt`](licenses/noto-sans-sc-OFL.txt)
(source: https://scripts.sil.org/OFL). We claim no ownership of the typeface.

## Artwork

| Asset | Source | License |
|---|---|---|
| Fluent Emoji 3D | Microsoft `fluentui-emoji` | MIT — https://github.com/microsoft/fluentui-emoji |
| Simple Icons | `simple-icons` | CC0 1.0 — https://github.com/simple-icons/simple-icons |

Product names and logos shown in the user interface (for example DingTalk, WeCom,
Feishu, GitHub) are trademarks of their respective owners. They are used only to
identify the corresponding services for compatibility purposes. No endorsement or
affiliation is implied.

## Deliberately not included

**PPTXjs** and its bundled dependencies (jQuery 1.11.3, D3 3.5.10, NVD3 1.8.1) are
**not** part of this repository. They are excluded because they carry outdated
versions with known security advisories. `.pptx` rendering is not a supported
capability of this framework.

## MIT license text

The components listed above that are licensed under MIT share the following text;
the copyright line for each component is given in the tables.

```
Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

## License compatibility

All third-party components distributed with this project are licensed under
MIT, BSD-3-Clause, Apache-2.0, SIL OFL 1.1, or CC0. All of these are compatible with
redistribution under Apache-2.0.

Components under **GPL / AGPL / SSPL** are not permitted in this project: they would
require the project as a whole to adopt a copyleft license. If you are contributing,
check the license of anything you add.

---

*If you believe a component is listed incorrectly or is missing, please open an issue.*
