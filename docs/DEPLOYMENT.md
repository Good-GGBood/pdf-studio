# 自托管与排查

## 双编辑器

在仓库根目录执行 `npm run setup`、`npm run build:site`。将生成的 **site 目录的内容** 放到静态站点根目录。不要直接把源码、node_modules 或测试目录当作网站根目录。

- 入口：`/tools/pdf-studio/`
- 原文编辑：`/tools/edit-my-pdf/`
- 两个路径需要完全相同的协议、主机名和端口。推荐 HTTPS；本机测试使用 `npm run serve`。不要用 file:// 双击 HTML。
- `site/index.html` 仅用于独立站点跳转。已有主站只需部署这两个子目录，不要覆盖原首页。
- 原文编辑器使用前端路由。刷新会话地址时必须回退到该编辑器的 index.html；不要为丢失的 JS、WASM 或模型返回 HTML。

Nginx 示例（放入配置好站点根目录和 MIME 映射的 server 块）：

```nginx
location /tools/pdf-studio/ {
    try_files $uri $uri/ =404;
}
location /tools/edit-my-pdf/edit/ {
    try_files $uri /tools/edit-my-pdf/index.html;
}
location /tools/edit-my-pdf/ {
    try_files $uri $uri/ =404;
}
```

## 仅主工作台

`npm ci && npm run build` 生成 `dist/`。部署到 `/tools/pdf-studio/`。如不提供配套目录，跨编辑器功能不可用。单独的 `npm run preview` 也只预览主工作台。

## 故障排查

| 症状 | 检查 |
| --- | --- |
| 打开后白屏 | 检查 URL 尾部斜杠、静态目录与网络面板 404；升级后刷新旧缓存 |
| 字形缺失 | 核对 fonts、pdfjs 下的 cmaps 与 standard_fonts；确认没有返回 HTML |
| OCR 长时间等待 | 首次需要加载模型和 WASM。检查 tessdata 下两份 .gz 未被服务器提前解压，wasm 返回 application/wasm |
| 跨编辑器失败 | 检查同源、浏览器存储配额和临时记录时效；原文编辑器支持 /edit/ 路由回退 |
| 文档太大或浏览器崩溃 | 降低缩放、分批拆分，优先使用桌面浏览器，保存后再执行整本文字识别 |

发布前在隐私窗口测试：示例打开 → 两页切换 → 编辑 → 下载 → 在独立阅读器打开；再测试主工作台 → 原文编辑 → 刷新会话地址。网页资源下载、浏览器本地存储和用户导出的文件是三个独立环节。
