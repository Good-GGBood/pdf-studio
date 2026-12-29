# PDF Studio

一套可自托管的中文 PDF 工作台。浏览器负责渲染、编辑和生成文件，静态站点只需提供代码、字体、OCR 模型和示例。无需配置数据库、账号服务或上传接口。

**[下载最新版](https://github.com/Good-GGBood/pdf-studio/releases/latest)** · [独立体验站](https://haokeyizhiyuan.com/tools/pdf-studio/) · [快速开始](#快速开始) · [部署与排查](docs/DEPLOYMENT.md) · [开发指南](CONTRIBUTING.md) · [更新日志](CHANGELOG.md) · [第三方许可](NOTICE.md)

> 体验站独立部署，版本可能落后于仓库。要体验本仓库的版本，请按下方步骤本地运行。处理重要文件时保留原件，下载后在另一个阅读器中复核。

![PDF Studio 首页，带本机文件入口与六项常用工具](docs/images/home.png)

## 快速开始

**已有静态服务器？** 从 [Releases](https://github.com/Good-GGBood/pdf-studio/releases) 下载带有 `site` 标记的压缩包，无需 npm 和构建。按[部署说明](docs/DEPLOYMENT.md)配置站点根目录和原文编辑器的会话回退。直接双击 HTML 不能正确加载 Worker。

安装 Node.js 24 和 npm，预留空间给两套依赖、中文字体和中英文识别模型。第一次安装需要联网。

```sh
git clone https://github.com/Good-GGBood/pdf-studio.git
cd pdf-studio
npm run setup
npm test
npm run build:site
npm run serve
```

打开 **[http://127.0.0.1:5179/tools/pdf-studio/](http://127.0.0.1:5179/tools/pdf-studio/)**。按 Ctrl+C 结束。上面的命令同时提供主工作台和配套编辑器，支持同源传递 PDF。

只开发主工作台：`npm ci` 后运行 `npm run dev`，访问 [5178 端口](http://127.0.0.1:5178/tools/pdf-studio/)。Windows 可双击 `start.bat`。此模式不提供配套编辑器，请用完整构建验证跨编辑器操作。

## 可以做什么

| 场景 | 在哪里操作 | 适用范围 |
| --- | --- | --- |
| 阅读和定位 | 左侧页面、目录、批注；底部阅读栏 | 缩略图、跳页、搜索、缩放、连续阅读 |
| 编辑与批注 | 开始 | 选择对象、添加文字、改字、画笔、高亮、矩形、箭头 |
| 图片与签名 | 插入 | 图片、签名、印章、水印、页码、页眉页脚 |
| 整理页面 | 开始 → 合并；页面 | 追加、旋转、复制、删除、拆分、裁剪、拼版和扫描整理 |
| 表单 | 表单 | 填写、字段、导入、CSV 导出；复杂表单请复核 |
| 扫描件 | 工具 | 中英文 OCR、文本提取、生成可搜索 PDF、压缩、对比 |
| 保护 | 保护 | 设置文档密码、文档检查、脱敏；不要把白色遮挡当作删除敏感内容 |
| 格式转换 | 转换、导出 | PDF、图片、文本、Word、Excel 等；复杂排版与扫描表格可能需要人工调整 |
| 长段文字 | 原文编辑 | 将当前 PDF 送到配套编辑器，支持改原字、长文本续页、图片和可视签名 |

**第一次使用**：打开内置两页示例，在第一页添加文字，切换到第二页测试 OCR，再点击「下载 PDF」。Ctrl+K 搜索工具，F1 查看快捷键。原文编辑不是 Word 式无损重排；扫描图片没有可直接修改的文字层。图片签名不等于证书数字签名。

![PDF Studio 编辑界面](docs/images/editor.png)

### 工作台与编辑器

- 首页直接打开或拖入多份 PDF 时，按浏览器提供的文件顺序合并；如需追加到正在编辑的文档，请使用「开始 → 合并」。保存前核对缩略图和顺序。
- 首页拖入多张图片可生成多页 PDF。在已打开的页面内拖入图片则作为可移动的图片对象插入。混合 PDF 和图片请分批处理。
- 点击首页的拆分、转换、识别或压缩按钮，选择 PDF 后会定位到对应工具。先确认页面和参数，再执行具体操作。压缩可能会把文字转为位图。
- 点击编辑器左上角的蓝色图标返回首页。点「继续编辑」或按 Esc 返回当前文档。最近文件是导入时的原始副本，**不是**编辑后的草稿。
- 双击原文进行覆盖式改字。原始文字可能仍可搜索、复制或提取，不应据此隐藏隐私。跨段落编辑请使用「原文编辑」；跨编辑器交接的是输出 PDF，而非两个应用共享的撤销栈。

<details>
<summary>手机布局与测试记录</summary>

<img src="docs/images/mobile.png" width="320" alt="手机工作台"> <img src="docs/images/mobile-editor.png" width="320" alt="手机编辑器">

见[验证记录](docs/VERIFICATION.md)。

</details>

## 文件与隐私

- 工作台通过浏览器 File API 读取所选文件，导出生成本机下载。PDF.js、字体、OCR 资源由站点自身提供。访问网站仍会向服务器请求网页和资源。
- 草稿、最近文件、原文编辑会话等会写入当前站点的 IndexedDB；偏好设置使用本机存储。打开受保护文件后，本地草稿可能含可阅读的文档内容。共享设备上请谨慎使用。
- 两个编辑器通过同源 IndexedDB 交接；链接中是临时标识，不包含 PDF。接收成功后确认删除，超时记录在后续清理时回收，不是云同步。
- 清除站点数据、存储配额不足或结束隐私窗口都可能丢失草稿。请先下载重要文件。不要在不受信任的站点处理敏感材料。

## 项目结构

| 路径 | 内容 |
| --- | --- |
| `index.html`、`src/main.js` | 界面、命令、文档状态、事件和操作流程 |
| `src/viewer.js`、`src/reader-*`、`src/scroll.js` | PDF.js 渲染、视图和缩放 |
| `src/annotate.js`、`src/text-edit.js`、`src/exporter.js` | 图层、改字和 PDF 写入 |
| `src/store.js`、`src/draft-*.js`、`src/pdf-transfer.js` | 本地存储、草稿和交接协议 |
| `src/ocr*.js`、`src/docx.js`、`src/xlsx.js` | 文字识别、格式转换 |
| `public/` | 字体、识别模型、Worker、测试和演示材料 |
| `companion/edit-my-pdf/` | 配套原文编辑器，独立的 React + TypeScript + Vite 工程 |
| `tools/` | 测试、示例生成、打包、预览 |
| `dist/`、`site/` | 构建生成的主站产物与双编辑器站点，不提交 |

## License

本项目原创代码以 [MIT](LICENSE) 许可发布。配套编辑器基于 [VR Patel 的 Edit My PDF](https://github.com/vr-patel/editmypdf)。字体、OCR 模型、Twemoji 及第三方库适用各自许可，请保留 [NOTICE.md](NOTICE.md) 中列出的归属与声明。
