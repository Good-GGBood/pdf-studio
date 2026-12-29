# 归属与分发

- 主工作台原创部分：MIT，见 [LICENSE](LICENSE)。参考 [Mozilla PDF.js viewer](https://github.com/mozilla/pdf.js/blob/master/web/viewer.html) 的缩略图、导航与工具分区方案。没有打包 WPS 软件、图标或商标素材。
- PDF.js（Apache-2.0）、@cantoo/pdf-lib、@cantoo/fontkit、Fabric.js、JSZip、Tesseract.js 等采用锁文件中的版本。主工作台构建后见 `dist/THIRD-PARTY.txt`、`dist/licenses/` 和 `dist/SOURCE.json`。
- 配套原文编辑器：Copyright (c) 2026 VR Patel，[MIT](companion/edit-my-pdf/LICENSE)，[上游源码](https://github.com/vr-patel/editmypdf/tree/cb3ed0aa71ed2007bacc73f16c891364b40b5aa1)。保留原始版权、组件、测试、资源与版本记录；本项目集成中文导航、本地字体、图片插入、分页续写、缩略图、下载与跨编辑器交接。未包含上游站点发布流程。
- Noto Sans SC / Noto CJK：SIL Open Font License 1.1，见 [主工作台 OFL](public/licenses/Noto-OFL.txt) 和 [配套字体来源与实例化记录](companion/edit-my-pdf/public/fonts/noto-sc/SOURCE.json)。字体保留嵌入的版权信息。
- 英文、简体中文 OCR 模型：[tesseract-ocr/tessdata](https://github.com/tesseract-ocr/tessdata)，[Apache-2.0](public/licenses/tessdata-Apache-2.0.txt)。Worker 与 WASM 核心来自 [tesseract.js](https://github.com/naptha/tesseract.js) 和 [tesseract.js-core](https://github.com/naptha/tesseract.js-core)，见 public/licenses 下所附许可。
- Twemoji 图片：Copyright Twitter, Inc. and other contributors，[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)，[来源与声明](companion/edit-my-pdf/public/emojis/NOTICE.txt)。

重新分发站点时，请一并保留两套构建的许可证、第三方清单、字体与图形的版权说明。根目录 MIT 不替代这些许可。
