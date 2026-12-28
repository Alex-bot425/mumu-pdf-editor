# 缪缪 PDF 编辑器（PWA）

手机优先的 PDF 编辑器，可添加到 iPhone 主屏幕像独立 App 一样使用，离线可用。
纯静态站、无构建步骤；PDF 只在浏览器本地处理，不上传服务器。

## 功能

- 打开 PDF、翻页、按钮缩放、页码显示
- 画笔 / 荧光笔批注（颜色、粗细可选）
- 添加文字（渲染为透明 PNG 嵌入，中文无字体问题），可拖动、调大小
- 手写签名板，签名可拖动、调大小
- 橡皮删除批注、撤销
- 页面管理：缩略图、删页、旋转、调序、合并另一个 PDF、提取选中页导出
- 导出走 Web Share（iOS 分享面板存到「文件」）或下载
- 加密 / 损坏 / 超大（>80MB）文件有友好提示

## 部署（GitHub Pages 子路径即可）

把整个目录推到仓库，开启 Pages 即可。所有资源都是相对路径，
service worker scope 相对当前目录，子路径（如 `username.github.io/pdf-editor-pwa/`）可直接用。
必须 HTTPS（GitHub Pages 自带）service worker 才能注册、离线才生效。

注意：

- 更新代码后把 `sw.js` 里的 `CACHE_VERSION` 改大一号，否则用户拿到的是旧缓存。
- iOS 首次需在 Safari 打开 → 分享 → 添加到主屏幕；之后从图标打开，
  首次联网打开一次后即可离线使用。
- 第三方库已 vendoring 在 `vendor/`（PDF.js 3.11.174、pdf-lib 1.17.1），不依赖 CDN；
  许可证见 `vendor/LICENSE-*.txt/md`。

## 本地运行与测试

```bash
python3 -m http.server 8000   # 然后访问 http://localhost:8000
node tests/core.test.js       # 导出核心逻辑测试（页数/旋转/批注嵌入/提取）
```

## 已知限制

- 不能像 Word 那样改 PDF 原有文字（批注是叠加层）。
- 加密 PDF 打不开（会提示先去密码）。
- 页面 CropBox 原点非 (0,0) 的罕见 PDF，批注位置可能有偏移。
- 超大文件（>80MB）拒绝打开，避免手机浏览器崩溃；30MB 以上会提醒耐心等待。
- iOS PWA 不能从微信/文件 App 直接「用此应用打开」PDF，需先打开应用再选文件。
