# dsh-bookshelf

A local PDF and EPUB bookshelf and reader for the [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) Web GUI. It integrates reading, annotations, speech synthesis, and page-level AI discussions into a native sidebar workspace.

DeepSeek Harness Web GUI 的本地 PDF / EPUB 书架与阅读器，将阅读、标注、语音合成与页面级 AI 讨论整合在原生的侧栏工作区中。

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Platforms](https://img.shields.io/badge/platforms-macOS%20%7C%20Windows-lightgrey)
![DSH](https://img.shields.io/badge/DSH-%3E%3D0.2.0--rc.2%20%3C0.3.0-4f46e5)
![Node](https://img.shields.io/badge/node-%5E22.19%20%7C%7C%20%3E%3D24.0-339933)

![0.6.4 cover view showing unread, in-progress and finished books / 0.6.4 书架与阅读状态](docs/images/shelf.png)

## Overview / 概览

- **Speech Synthesis & Audiobooks**: Live read-aloud with sentence highlighting and auto-pagination, plus background whole-book rendering with upfront DeepSeek cost estimates. Read aloud can also call a local OpenAI-compatible speech service that you run yourself.
  **语音朗读与整书合成**：支持逐句高亮与自动翻页的实时朗读，以及带 DeepSeek 费用预估的后台整书音频生成；朗读也可接入你自己启动的本地 OpenAI 兼容语音服务。
- **Page-Level AI Discussion**: Snapshot visible page text into any workspace to start a native DSH conversation with an `@file` reference.
  **页面级 AI 讨论**：将当前可见页面快照保存至工作区，并附带 `@file` 引用直接发起原生对话。
- **Non-Destructive Library**: Import files, link local folders, or link macOS Apple Books libraries without altering original files.
  **无损书库管理**：支持文件导入、文件夹链接及 macOS Apple Books 书库链接，绝不修改原始文件。
- **Native Reading Experience**: Adapts to DSH light, dark, and custom themes with paginated EPUBs and single-page or continuous PDF views, TOC, bookmarks, and per-book highlight/underline styles.
  **原生阅读体验**：自适应 DSH 浅色、深色与自定义主题，提供 EPUB 分页、PDF 单页与连续视图、目录、书签及按书记忆的高亮与下划线样式。
- **Guided Onboarding**: A six-section getting-started guide opens after the first successful shelf load, and the header info button reopens it at any time; the DSH Plugins page previews the plugin with a built-in illustration.
  **上手引导**：书架首次成功加载后会弹出六段使用指南，之后可随时点标题栏的信息按钮重开；DSH Plugins 页的插件详情使用自带插图预览。

## Screenshots / 截图

| | |
|---|---|
| [![Read aloud with a local system voice](docs/images/read-aloud.png)](docs/GALLERY.md) | [![Whole-book audiobook estimate](docs/images/audiobook.png)](docs/GALLERY.md) |
| [![Discuss this page](docs/images/discussion.png)](docs/GALLERY.md) | [![Apple Books import](docs/images/apple-books.png)](docs/GALLERY.md) |

See the [gallery](docs/GALLERY.md) for more screenshots.

更多截图见[图集](docs/GALLERY.md)。

## Install / 安装

Requires DSH `>=0.2.0-rc.2 <0.3.0` and Node `^22.19.0 || >=24.0.0` on macOS or Windows.

需要 DSH `>=0.2.0-rc.2 <0.3.0` 与 Node `^22.19.0 || >=24.0.0`，支持 macOS 与 Windows。

```sh
dsh plugin --profile web add github:Chriszzx/dsh-bookshelf
```

DSH installs the plugin directly from GitHub. Restart the profile to open Bookshelf in the sidebar. Append the release tag to install a specific version, such as `github:Chriszzx/dsh-bookshelf#v0.7.0`.

DSH 直接从 GitHub 安装插件。重启该 profile 后，从侧栏打开书架。要安装指定版本，可在仓库地址后加标签，例如 `github:Chriszzx/dsh-bookshelf#v0.7.0`。

Releases also provide a `.tgz` and SHA-256 checksum. Install a downloaded package with `dsh plugin --profile web add ./dsh-bookshelf-X.Y.Z.tgz`. [Releases](https://github.com/Chriszzx/dsh-bookshelf/releases) · [Changelog](CHANGELOG.md)

也可下载 Release 中的 `.tgz` 和 SHA-256 校验文件，使用 `dsh plugin --profile web add ./dsh-bookshelf-X.Y.Z.tgz` 安装下载的包。[版本发布](https://github.com/Chriszzx/dsh-bookshelf/releases) · [变更记录](CHANGELOG.md)

## Core Capabilities / 核心功能

**Shelf & Organization.** Import via file picker, drag-and-drop, or folder links. Manage titles with search, sorting, custom tags, and reading statuses (`Unread`, `Reading`, `Finished`), in either cover or list view. Each entry shows the title, author and status, with a percentage while reading. Both views use the filename for a missing title and “Unnamed author” for a missing author.

**书架与整理。** 支持文件选择、拖拽或文件夹链接导入。提供搜索、排序、自定义标签与阅读状态（未读 / 正在阅读 / 已读完），可在封面与列表间切换。两种视图均显示书名、作者和阅读状态，在读时显示百分比。书架以文件名补全缺失的书名，以「未命名作者」补全缺失的作者。

**Reader & Annotations.** EPUBs open in paginated single-page or adaptive spreads with a table of contents. EPUB typography follows the publication, including unencrypted, unobfuscated regular, bold and italic faces. Missing faces fall back automatically. Changing the text size preserves heading and quotation hierarchy. Choose a reading font or switch back to the publisher’s font in reading settings. PDFs support zoom and single-page or continuous views. A failed state load offers a retry that restores the saved position and bookmarks. Separate windows can add or remove bookmarks and annotations independently. Select text to copy with citation, read aloud, or apply custom highlights and underlines; bookmarks and annotations share a searchable, sortable sidebar.

**阅读与标注。** EPUB 支持单页或自适应跨页阅读和目录跳转，默认采用原书字体与排版层级，支持原书中未经加密或混淆的常规、粗体和斜体字面。缺失字面时自动回退，调字号后仍保留标题与引文层级，可在阅读设置中更换正文字体或恢复原书字体。PDF 支持缩放、单页和连续视图。读取记录失败时可重试找回进度与书签。在两个窗口中分别增删书签和标注，也会保留各自的修改。选中文本即可带出处复制、朗读或添加高亮与下划线；所有标注与书签统一汇总在可搜索、可排序的侧栏中。

From 0.6.6, EPUB reading progress and new bookmarks follow the passage across font changes, window resizes, and single-page or spread layouts. Existing bookmarks still open at their saved chapter anchor or approximate position. The sidebar's position sort interleaves bookmarks and annotations in reading order.

从 0.6.6 起，EPUB 阅读进度和新建书签会跟随原文，换字体、调整窗口或切换单双页后仍能回到原处。旧书签继续按已有章节锚点或大致位置跳转。侧栏的「按位置」会把书签和标注按正文顺序混排。

**Live Read-Aloud.** Floating frosted-glass controls for play/pause, sentence stepping, speed, and voice selection. Supports offline system voices (`say` on macOS, SAPI on Windows), Edge TTS (keyless), DeepSeek TTS, OpenAI-compatible endpoints, and a local OpenAI-compatible service on your own machine, with automatic language matching by default.

**实时朗读。** 底部毛玻璃控制栏提供播放/暂停、上下句切换、语速与音色选择。支持离线系统音色（macOS `say`、Windows SAPI）、Edge 语音（免 Key）、DeepSeek 语音、OpenAI 兼容接口，以及本机自建的 OpenAI 兼容语音服务，默认按书籍语言自动匹配音色。

**Whole-Book Audio.** Render an entire book into a single audio file (`WAV` or `MP3`) in the background via the book's `More` menu. Review the character count, duration and file size before confirming. DeepSeek also shows estimated cost. Repeating the same confirmed request reuses the existing task.

**整书语音合成。** 通过书籍「更多」菜单在后台将整书合成为单个音频文件（`WAV` 或 `MP3`）。确认前可预览字数、时长与体积，选择 DeepSeek 时还会显示预计费用。重复启动同一次已确认的估算会复用已有任务。

**Local Speech Service.** Read aloud can call an OpenAI-compatible speech service on your own machine. Pick the Kokoro-FastAPI (`http://127.0.0.1:8880/v1`), vLLM-Omni · Qwen3-TTS (`http://127.0.0.1:8091/v1`) or Xinference · CosyVoice2 (`http://127.0.0.1:9997/v1`) preset — the addresses are examples, not fixed defaults — or choose a custom OpenAI-compatible endpoint and enter its base URL (ending in `/v1`), model and voice. Audio is cached and played as WAV or MP3, and an engine that streams raw PCM is wrapped into WAV automatically. Cloning engines also take a reference audio path on the machine that runs the engine plus the transcript of that audio. The form reports whether the service answers, refreshes the engine’s voice list, and sends one test sentence; configure it in Read-aloud settings or on the `ui-bookshelf` row’s Configure page in DSH Plugins. Engines are yours to start: the plugin never launches or manages engine processes. The first request after an engine starts may take 10–60 seconds to load weights, so it has its own longer timeout and a timed-out first request is not retried. The cache key covers the preset, model and reference audio, so changing them never replays old audio.

**本地语音服务。** 朗读也可以调用你本机的 OpenAI 兼容语音服务。可选择 Kokoro-FastAPI（`http://127.0.0.1:8880/v1`）、vLLM-Omni · Qwen3-TTS（`http://127.0.0.1:8091/v1`）或 Xinference · CosyVoice2（`http://127.0.0.1:9997/v1`）预设——这些地址只是示例，不是固定默认值——也可以选择「自定义 OpenAI 兼容端点」，填写以 `/v1` 结尾的服务地址、模型与音色。音频按 WAV 或 MP3 缓存和播放，引擎若只输出裸 PCM 会自动补上 WAV 头。克隆类引擎还可填写参考音频路径（在引擎所在机器上）与参考文本。配置页会显示服务是否可达、可刷新引擎的音色列表，并可发送一句测试；可在书架「朗读」设置或 DSH Plugins 页 `ui-bookshelf` 行的 Configure 页配置。引擎需要自行启动：插件不会拉起或管理引擎进程。引擎启动后的首次请求可能要花 10–60 秒加载权重，因此有单独的更长超时，首次请求超时后不会自动重试。缓存按预设、模型与参考音频区分，更换后不会重放旧音频。

**Page Discussion & Apple Books.** The folded-page discussion button captures visible text into your target workspace and opens a native DSH chat pre-filled with `@file`; the snapshot stays fixed in that conversation’s discussion page, and the “Open discussion page” shortcut appears in the conversation header only after you open the discussion page yourself. On macOS, `Apple Books` links local EPUB and PDF assets directly into the shelf.

**页面讨论与 Apple Books。** 点击工具栏的折角书页图标即可「讨论此页」，将当前可见文本保存至目标工作区，并打开预填 `@file` 的原生对话；快照固定在该会话的「讨论页」中，只有你自己打开过讨论页后，对话右上角才会出现「打开讨论页」的快捷按钮。在 macOS 上可通过「Apple Books」直接将本地书库中的 EPUB 与 PDF 链接至书架。

## Data & Privacy / 数据与隐私

Since 0.6.4, bookshelf HTTP routes require DSH Connection to admit the caller before any operation. This protects book files, reading state, and configured speech services with DSH's Host/Origin and authentication checks.

从 0.6.4 起，书架的 HTTP 路由在处理请求前统一通过 DSH Connection 准入，使用 DSH 的 Host、Origin 和身份检查保护书籍文件、阅读状态与已配置的语音服务。

The shelf stores its data in `$DSH_HOME/bookshelf`. From 0.7.0, each book’s progress, bookmarks, annotations and reading settings live in `states/<book-id>.json`. Existing books read their record from `state.json` until the next successful save for that book. Include both `states/` and `state.json` when backing up an upgraded library.

书架数据位于 `$DSH_HOME/bookshelf`。从 0.7.0 起，每本书的进度、书签、标注和阅读设置保存在 `states/<书籍 ID>.json`。升级后，已有书籍继续从 `state.json` 读取记录，直到该书首次成功保存。备份升级后的书库时，请同时保留 `states/` 和 `state.json`。

`library.json` contains the book index and `tags.json` contains the tags. Speech settings live in `tts.json`, and keys in `tts-secrets.json` (mode `0600`, write-only in the UI). You can also supply keys through `DEEPSEEK_API_KEY` or `BOOKSHELF_TTS_OPENAI_KEY`. `tts-cache/` holds up to 512 MB of sentence audio. Temporary audio in `tts-scratch/` expires after ten minutes.

`library.json` 保存书籍目录，`tags.json` 保存标签。语音设置保存在 `tts.json`，密钥保存在 `tts-secrets.json`（权限 `0600`，界面仅支持写入）。也可通过 `DEEPSEEK_API_KEY` 或 `BOOKSHELF_TTS_OPENAI_KEY` 提供密钥。`tts-cache/` 最多缓存 512 MB 的逐句音频，`tts-scratch/` 中的临时音频在十分钟后过期。

Reading, annotations, Apple Books indexing, and system voices run completely offline. Cloud TTS providers receive text only when invoked. A local speech service stays on your machine: it receives the sentence being read and the reference audio path you configured, and the plugin never uploads your library. Deleting a book from the shelf never touches original source files.

阅读、标注、Apple Books 索引与系统音色完全离线运行；云端语音服务仅在调用时接收对应文本。本地语音服务完全在你自己的机器上运行：它只接收正在朗读的句子和你填写的参考音频路径，插件不会上传书库。从书架删除书籍绝不会影响原始文件。

## Development / 开发

```sh
node scripts/run-checks.mjs all          # syntax + unit/API + browser regressions
node tests/run-browser.mjs tts-playback  # one suite
node tests/run-browser.mjs --group a     # one suite group (a, b or c)
node tests/run-browser.mjs --list-groups # group names and their suites
```

Requires Chrome and local React UMD fixtures; automated tests never contact external TTS endpoints. CI keeps the syntax and unit gate in `test.yml` and runs the browser suites in the separate `browser.yml` workflow, where each group can be re-run on its own. See the [development guide](docs/DEVELOPMENT.md) for local installation, validation, and releases.

测试需 Chrome 与本地 React UMD 依赖，自动化测试不请求外部语音服务。CI 在 `test.yml` 中运行语法与单元门禁，浏览器套件由独立的 `browser.yml` 按套件组执行、可单独重跑。本地安装、验收和发布流程见[开发文档](docs/DEVELOPMENT.md)。

## License / 许可

MIT.
