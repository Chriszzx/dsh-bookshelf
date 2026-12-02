# Changelog / 变更记录

## Unreleased / 未发布

## [0.7.0](https://github.com/Chriszzx/dsh-bookshelf/releases/tag/v0.7.0) · 2026-12-01

- 阅读器的 Esc 与返回按钮都会先保存书签、标注和进度。保存失败可以在原页重试，在最后一页退出会询问是否标记读完。\
  Esc and Back both save bookmarks, annotations and progress before closing. You can retry a failed save on the same page. Leaving the last page offers to mark the book as finished.
- 旧书库可直接打开。每本书首次成功保存后使用独立的阅读记录，大书库翻页只写当前书籍。遇到损坏的阅读记录时，书架会提示并继续显示可读取的进度。\
  Existing libraries open directly. The first successful save gives each book its own reading record, so a page turn writes only that book. The shelf reports damaged records and still displays available progress.
- 大 PDF 可按需分段加载，书架只提取可见 EPUB 的封面。进入阅读器会取消后台封面请求。按文件名导入时也可识别 PDF 和 EPUB。\
  Large PDFs load in byte ranges. The shelf extracts covers for visible EPUBs and cancels pending cover requests when you open a book. Import recognizes PDF and EPUB by filename.
- 朗读会遵守本地引擎的首次和常规超时。Windows 试听使用所选系统音色，播放倍速只应用一次。多窗口可分别保存设置，切换语音端点或格式会生成新音频，缓存写入失败时可通过临时音频继续播放。\
  Read-aloud honors the local engine’s cold and warm timeouts. Windows previews use the selected system voice, and playback applies the speed once. Settings edits merge across windows. Changing the speech endpoint or format generates fresh audio, and a failed cache write falls back to temporary audio.
- 升级后，系统音色、Edge 和 DeepSeek 可以继续使用 0.6.6 已缓存的逐句朗读。修复了本地语音服务以通用二进制响应返回 MP3 时可能播放噪声、返回网页时仍提示测试成功的问题。\
  System voices, Edge and DeepSeek reuse sentence audio cached by 0.6.6. Local speech playback recognizes MP3 frames in binary responses and reports an error when the service returns a web page.
- 恢复会话时，讨论页保留之前的手动打开记录。折叠侧栏或切换到其他标签会隐藏「打开讨论页」按钮。\
  Restoring a session remembers whether you opened its discussion page manually. Collapsing the sidebar or switching tabs hides the “Open discussion page” button.
- 对话右上角的「打开讨论页」按钮只在自己打开过讨论页后出现；插件自动带入页面时不再显示该按钮，中英文界面也统一把这一面称为「讨论页」。\
  Show the “Open discussion page” button only after you open the discussion page yourself; automatic page hand-offs no longer leave it pinned to the conversation, and the surface is called the discussion page in both languages.
- 书架首次加载成功后显示一份六段使用指南，之后可随时点标题栏的信息按钮重开；DSH Plugins 页的插件详情改为自带插图的预览，不再显示 README。\
  Open a six-section getting-started guide once after the shelf first loads and reopen it from the header info button; the plugin detail page in the DSH Plugins page now shows a self-contained illustration instead of the README.
- 朗读可接入本地 OpenAI 兼容语音服务：内置 Kokoro-FastAPI、vLLM-Omni（Qwen3-TTS）与 Xinference 预设，也可自定义地址、模型、音色与格式；克隆类引擎可填引擎所在机器上的参考音频路径与参考文本。书架「朗读」设置与 DSH Plugins 页的插件配置都可填写，配置页会显示服务是否可达并刷新音色列表。服务需自行启动，首次请求有更长的冷启动超时且超时后不自动重试，更换模型或参考音频后不会复用旧音频。\
  Read aloud through a local OpenAI-compatible speech service: built-in presets for Kokoro-FastAPI, vLLM-Omni (Qwen3-TTS) and Xinference, or a custom endpoint with its own model, voice and format; cloning engines take a reference audio path on the engine’s machine plus its transcript. Configure it in Read-aloud settings or on the plugin configuration page in DSH Plugins, which shows whether the service answers and refreshes its voice list. Start the engine yourself: the first request gets a longer cold-start timeout and is not retried, and changing the model or reference audio no longer reuses cached audio.
- 浏览器回归测试改为独立工作流，按三个套件组并行执行；失败时保留带套件名的日志并直接标注到出错的文件与行，语法与单元门禁不再被浏览器偶发失败拖红，四个最易受时序影响的套件改为按实际状态等待。\
  Run the browser regressions as their own workflow in three parallel suite groups; a failure keeps a suite-tagged log and annotates the failing file and line, the syntax and unit gate is no longer reddened by an end-to-end flake, and four timing-sensitive suites now wait on observable state instead of fixed delays.

## [0.6.6](https://github.com/Chriszzx/dsh-bookshelf/releases/tag/v0.6.6) · 2026-11-19

- 将 EPUB 阅读位置的编解码从阅读器拆到独立模块，兼容 0.6.5 保存的进度。\
  Extract EPUB location encoding and decoding into a module compatible with progress saved by 0.6.5.
- 将 EPUB 的分栏、页数计算和跨页定位移至同一模块，供阅读页和全书页数统计共用。\
  Share EPUB column layout, page counting, and spread positioning between the reader and the book-wide page count.
- 修复 EPUB 重排后总页数相同但原文已换页时，阅读器仍停在旧页的问题。\
  Follow the reading position to its new page when EPUB reflow leaves the total page count unchanged.
- 新建 EPUB 书签跟随原文位置，切换字体或单双页后仍能跳回原处。书签和标注按正文顺序混排。\
  New EPUB bookmarks follow the original passage across font and spread changes. Bookmarks and annotations sort together in reading order.

## [0.6.5](https://github.com/Chriszzx/dsh-bookshelf/releases/tag/v0.6.5) · 2026-11-18

- 修复窄窗口下滚动条占位造成的阅读工具栏错位。\
  Keep reader toolbar buttons aligned when a scrollbar occupies space in a narrow window.
- 修复 EPUB 单双页切换时可能回到上一栏的问题，重新分页时以当前可见正文定位。\
  Keep the current passage in view when switching between single pages and spreads.
- 修复刚打开 PDF 就翻页时，初始定位可能覆盖所选页码并导致重开回到旧页的问题。\
  Keep an early page turn when opening a PDF and restore that page on reopen.

## [0.6.4](https://github.com/Chriszzx/dsh-bookshelf/releases/tag/v0.6.4) · 2026-11-18

- 书库、阅读记录、语音和阅读器资源统一通过 DSH Connection 检查。\
  Apply DSH Connection checks to bookshelf routes, including reader assets and speech.
- 读取失败后可重试恢复进度和书签，多窗口的书签与标注编辑按条目合并。整书语音复用同一次已确认估算的任务。\
  Restore progress and bookmarks on retry, merge independent edits across windows, and reuse the audio job for a previously confirmed estimate.
- EPUB 改用单页或自适应跨页，保留原书排版和可用的内嵌字体，缺失字面时回退。重新分页保留阅读位置和标注。\
  Use single pages or adaptive spreads for EPUBs, preserve publisher typography, and fall back for missing embedded font faces. Repagination retains reading position and annotations.
- 书架统一显示书名、作者与阅读状态，在读书籍另显示进度。阅读工具栏调整了返回、目录和「讨论此页」入口。\
  Show consistent title, author, status and progress in both shelf layouts. Align reader controls and update the page discussion icon.

## 0.6.3 · 2026-11-17

- 调整书架网格与阅读设置，固定目录和书签标签的位置。关闭朗读时清除高亮与字幕。\
  Refine the shelf grid and reader settings, pin reader sidebar tabs, and clear narration highlights and captions when closed.

## 0.6.2 · 2026-11-17

- 新增文本高亮与下划线，书签和标注统一在阅读侧栏管理。朗读支持选中文本并在对应位置继续。\
  Add text highlights and underlines, manage marks in a shared sidebar, and resume narration from a text selection.

## 0.6.1 · 2026-11-16

- 新增整书语音，支持预估时长和体积、后台生成以及在阅读器内播放。\
  Add whole-book audio with estimates, background rendering, and playback in the reader.

## 0.6.0 · 2026-11-16

- 新增逐句朗读与自动翻页，支持按书籍语言匹配音色，并提供系统音色、Edge、DeepSeek 和 OpenAI 兼容服务。\
  Add sentence-by-sentence narration with automatic page turns, language-based voice selection, and multiple speech providers.

## 0.5.2 · 2026-11-16

- 新增书架列表视图。\
  Add a list view for the bookshelf.

## 0.5.1 · 2026-11-16

- 在最后一页退出时确认是否标记为已读完。\
  Ask whether to mark a book as finished when leaving its last page.

## 0.5.0 · 2026-11-16

- 新增标签和阅读状态管理。\
  Add tags and reading statuses.

## 0.4.0 · 2026-11-15

- 提供本地 PDF／EPUB 书架、阅读器、导入及文件夹链接，支持恢复阅读位置和把页面带入 DSH 对话。\
  Provide a local PDF and EPUB bookshelf with imports, linked folders, reading position recovery, and page discussion in DSH.
