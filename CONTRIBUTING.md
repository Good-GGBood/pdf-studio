# 参与开发

1. 使用 Node.js 24，根目录运行 `npm run setup`。不需要服务器账号或密钥。
2. 主工作台开发使用 `npm run dev`。修改配套编辑器时可以运行 `npm --prefix companion/edit-my-pdf run dev`，但两个不同端口不能验证 IndexedDB 交接。
3. 提交前执行 `npm test` 与 `npm run build:site`，用 `npm run serve` 检查组合产物。CI 使用同样的安装、测试和构建命令。
4. 新增回归用例放入 `tools/*.test.mjs`，显式加入 package.json 的测试命令。测试 PDF 仅使用生成的合成内容；请勿提交真实文档、密码、会话数据、日志或个人路径。
5. 界面变动请检查桌面和手机、浅色和深色、Tab 键、Esc、Ctrl+K 及错误恢复。改动导出逻辑时对比页数、文字、表单和非拉丁字符。
6. 更新依赖时同步锁文件、许可证和本地资源；不要临时引用在线字体、脚本或第三方文件处理服务。

提交问题时附版本、浏览器、复现步骤、预期与实际结果。涉及隐私或安全问题时不要公开个人材料，请使用仓库可用的私密报告渠道。

## 可选的浏览器回归

在独立虚拟环境中安装 Python Playwright。先运行 `npm run build:site` 和 `npm run serve`，另开终端进入仓库根目录：

```sh
python -m pip install playwright
python -m playwright install chromium
python tools/ui-smoke.py
python tools/ui-workflow.py
python tools/ui-pages.py
python tools/ui-search.py
python tools/ui-output.py
python tools/ui-regression.py
```

第一个脚本验证首页、导出、OCR 和跨编辑器交接；第二个验证最近文件、整批导入失败、表单分来源填写与恢复、CSV 导入和可编辑 PDF 下载回读；第三个验证页面整理、空白识别、撤销隔离、拖放、体检、书签拆分和下载回读；第四个验证全文查找、正则与 CSV、按选区覆盖并回读 PDF、批量高亮和撤销、窄屏排版、文字提取以及模拟语音的停止与恢复；第五个检查批注筛选与 Markdown、分页 CSV、长清单及页码跳转，回读导出 PDF、清单链接、编号和纸张，核对密文像素、单页 PNG、剪贴板替身、长图、图片包、去底色及 OCR 文字层；还覆盖书签树编辑、导入校验、CSV 和 Markdown 往返、选页与完整 PDF 目录回读、窄屏深色菜单。转换测试动态生成三页合成表格，回读 XLSX、CSV、ZIP、DOCX，另测页眉页脚取消和指定页写入。

第六个脚本按 PS-01 至 PS-20 复测导出隔离、扫描、表单与批注、附件和编辑器交接等问题。可用 `python tools/ui-regression.py forms attachments` 单独复测部分流程，下载文件在浏览器外用 PDF.js 回读。

本机已有 Edge 时也可跳过第二条下载命令，在 PowerShell 中设置 `$env:BROWSER_CHANNEL='msedge'`。脚本使用独立无头浏览器上下文与仓库内合成样本；不读取个人浏览器配置或上传文档。临时文件保存在被忽略的 `.test-artifacts/`。浏览器测试独立于 npm test，需手动运行。
