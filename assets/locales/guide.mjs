// Bookshelf locale dictionary — first-run usage guide (shelf info dialog).
// Browser module loaded by the locale loader in client.js (classic script, so
// no static import). `en` and `zh` must keep the same key set. Every sentence
// here is user-visible copy for FeatureGuideDialog; keep it to one sentence per
// section — the dialog is a scrollable list of six short paragraphs.

export const en = {
  guideOpen: 'Open the usage guide',
  guideTitle: 'Getting started',
  guideHint: 'Six things this shelf can do. Reopen this guide from the info button in the header.',
  guideDone: 'Got it',
  guideImportTitle: 'Import books',
  guideImportBody: 'Add EPUB or PDF files with Import, drop them onto the shelf, link a local folder, or link your Apple Books library on macOS.',
  guideReadingTitle: 'Reading',
  guideReadingBody: 'EPUB books open as one page or a facing spread with a table of contents; PDFs keep zoom plus single-page or continuous view; every book reopens where you stopped.',
  guideReadingShortcut: '← / →',
  guideAnnotationsTitle: 'Annotations & bookmarks',
  guideAnnotationsBody: 'Select text to highlight it, underline it, or copy it with its source; bookmarks and annotations share one searchable sidebar you can sort by position or time.',
  guideSpeechTitle: 'Read aloud & whole-book audio',
  guideSpeechBody: 'Read aloud follows each sentence with automatic page turns and adjustable voice and speed; the book’s More menu renders the whole book to one audio file after showing its duration, size, and any paid-voice cost.',
  guideDiscussTitle: 'Discuss this page',
  guideDiscussBody: 'The folded-page button snapshots the visible text and starts a native conversation with an @file reference; the snapshot stays fixed in that conversation.',
  guideDataTitle: 'Where your data lives',
  guideDataBody: 'Everything lives under $DSH_HOME/bookshelf — library, progress, bookmarks, annotations, speech settings, and cache — and removing a book never touches the original file.',
}

export const zh = {
  guideOpen: '打开使用指南',
  guideTitle: '使用指南',
  guideHint: '六段内容概览这块书架；之后随时点标题栏的信息图标重开。',
  guideDone: '知道了',
  guideImportTitle: '导入书籍',
  guideImportBody: '用「导入书籍」添加 EPUB 或 PDF，也可以把文件拖到书架、链接本地文件夹，或在 macOS 上链接 Apple Books 书库。',
  guideReadingTitle: '阅读',
  guideReadingBody: 'EPUB 以单页或跨页显示并带目录，PDF 支持缩放以及单页、连续视图；每本书都会回到上次停下的位置。',
  guideReadingShortcut: '← / →',
  guideAnnotationsTitle: '标注与书签',
  guideAnnotationsBody: '选中文字即可高亮、加下划线，或带出处复制；书签与标注汇总在同一个可搜索的侧栏，可按位置或时间排序。',
  guideSpeechTitle: '朗读与整书音频',
  guideSpeechBody: '朗读会逐句跟进并自动翻页，音色与语速可调；书籍「更多」菜单能把整书合成为单个音频文件，开始前给出时长、体积以及付费音色的费用预估。',
  guideDiscussTitle: '讨论此页',
  guideDiscussBody: '点工具栏的折角书页按钮即可把当前可见文字做成快照，并带 @file 引用发起原生对话；快照会固定在该会话中。',
  guideDataTitle: '数据位置',
  guideDataBody: '所有内容都在 $DSH_HOME/bookshelf 下：书库、进度、书签、标注、语音配置与缓存；从书架移除书籍不会改动原始文件。',
}
