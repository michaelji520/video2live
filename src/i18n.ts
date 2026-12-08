/**
 * 极简 i18n：两套字典 + 一个 t()。
 *
 * 静态文案在 HTML 里用 data-i18n / data-i18n-html 标记，切换语言时重扫一遍；
 * 代码里拼的文案直接调 t()。没有引入库，这个体量的项目用不上。
 */

export type Lang = 'zh' | 'en';

const zh = {
  pageTitle: '视频转实况照片 · Video to Live Photo',
  pageDesc:
    '把 MP4 / MOV / WebM 视频变成 iPhone 实况照片。选片段、挑封面帧、裁成 9:16 壁纸，全程在浏览器里完成，视频不会上传。',
  langBtn: 'EN',
  langBtnTitle: 'Switch to English',

  pill: '本地处理 · 不上传',
  heroTitle: '把视频变成<em>实况照片</em>',
  heroDesc:
    '选一段视频，挑一帧当封面，生成一张在 iPhone 上按住就会动的实况照片。画面和声音都保留，直接存进「照片」。',

  dzStrong: '把视频拖进来',
  dzDesc: 'MP4、MOV、WebM，文件不会离开这台设备',
  dzBtn: '选择视频',

  changeVideo: '换一个视频',
  stripAria: '片段选择',
  videoMeta: '{w}×{h} · {dur}',
  soundEnable: '开启声音',
  soundMute: '关闭声音',

  sectionClip: '片段',
  clipHintMax: '最长 5 秒',
  clipHintShort: '视频只有 {dur}',
  labelStart: '开始于',
  labelLength: '长度',
  labelPhoto: '封面帧',

  sectionShape: '外形',
  shapeOriginal: '原尺寸',
  shape916: '9:16 壁纸',
  shape11: '1:1 方形',
  shapeHintOriginal: '保持视频原本的比例。做锁屏壁纸就选 9:16。',
  shapeHintShaped: '裁成手机屏幕的比例，适合做锁屏壁纸。',

  labelFill: '画面填充',
  fillCrop: '裁剪',
  fillBlur: '模糊',
  fillBars: '黑边',
  fillHint: '拖动下方预览可以直接调整取景位置。',

  makeBtn: '生成实况照片',
  makeBtnBusy: '处理中…',
  cancelBtn: '取消',
  canceling: '正在取消…',
  progressDefault: '准备中…',

  sectionDone: '完成',
  resultAlt: '实况照片封面',
  resultSub: '照片 + 视频，已配对好标识',
  downloadZip: '下载 .pvt.zip',
  downloadPhoto: '只要照片 ({ext})',
  downloadMovie: '只要视频 (MOV)',

  metaLossless: '无损直通 {rate}',
  metaReencoded: '已重编码 {rate}',
  metaSoundOn: '带声音',
  metaSoundOff: '无声音',
  metaFrames: '{n} 帧',
  metaSize: '{w}×{h}',

  progressReady: '好了，可以下载了',
  progressFailed: '生成失败：{msg}',
  progressCancelled: '已取消',

  noteRead: '读取视频',
  noteDecode: '解码画面',
  noteEncode: '编码画面',
  noteAudio: '转换声音',
  notePhoto: '生成照片',
  notePackage: '封装实况照片',
  notePacking: '打包中…',
  noteDone: '完成',

  errFileType: '请选择 MP4、MOV 或 WebM 视频文件',
  errCantOpen: '浏览器打不开这个视频（可能是 HEVC 编码），生成可能会失败',
  errNoDuration: '读不出视频时长。如果是 iCloud 里还没下载的文件，先存到本地再试。',
  errNoPreview: '这个格式浏览器不能直接预览，但可以正常生成。预览区会是空的。',
  errTooShort: '视频太短了，实况照片至少要 0.6 秒的画面',
  errTooLarge: '这个视频超过 600MB，浏览器里处理会非常慢，先剪短再试',

  errNoSamples: '这个视频的样本表读不出来，换一个文件试试',
  errNoFrames: '这段视频没有可用的帧',
  errDecodeUnsupported: '这个视频的编码格式（{codec}）浏览器解不了，先转成 H.264 MP4 试试',
  errDecoderInit: '解码器初始化失败（{codec}），这个格式浏览器可能不支持',
  errNoWritableFrames: '没有可写入的画面，换一个视频试试',
  errTimeline: '生成的视频时长异常（几乎为零），换一段视频重试',
  affTitle: '顺手看看',
  disclosure: '本站部分链接是推广链接：你通过它们购买，我可能拿到佣金，不影响你支付的价格。',
  footerPrivacy: '隐私政策',
  footerAbout: '关于',
  footNote: '本地处理 · 不上传 · 免费',
  errNoEncoder: '这个浏览器没法编码视频，换新版 Chrome / Edge / Safari 试试',
  errNoCodecConfig: '拿不到视频编码参数',
  errCancelled: '已取消',
  errTimeout: '处理超时，换更短的片段或更小的视频试试',
  errTimeoutHidden: '处理超时：这个标签页在后台被系统暂停了，切回前台再试一次',

  helpInstallTitle: '怎么放到 iPhone 上',
  helpInstall1: '点「下载 .pvt.zip」，文件会进到「文件」App 的「下载」里。',
  helpInstall2: '在「文件」里点一下这个 zip，它会解压出一个 <code>.pvt</code> 文件。',
  helpInstall3: '点开它，点顶部文件名旁边的「存储到照片」，就会作为实况照片进相册。',
  helpInstall4: '做锁屏：设置 › 墙纸 › 添加新墙纸 › 照片，选它，打开左下角的实况按钮。',
  helpMac:
    'Mac 上更简单：解压后把整个 <code>.pvt</code> 拖进「照片」，iCloud 会同步到 iPhone。',

  helpWhyTitle: '为什么是两张文件',
  helpWhy1:
    '实况照片本质上是一张照片 + 一段约 3 秒的视频，两者带着同一个内容标识：照片写在 EXIF 的 Apple MakerNote 里，视频写在 <code>com.apple.quicktime.content.identifier</code> 里。标识一致，「照片」才会把它们当成一张。',
  helpWhy2:
    '视频里还多一条 9 字节的元数据轨（<code>mebx</code>），用 edit list 标记照片对应的是第几秒，这样长按时的定格画面和封面帧能对得上。',

  helpQualityTitle: '画质与兼容性',
  helpQuality1:
    '当输出尺寸和源画面一致时（选「原尺寸」，或竖屏源选 9:16 这类比例本来就对的），只要源是 H.264 / HEVC，画面就<strong>直接搬进新容器，一帧都不重编码</strong>，码流与源文件逐字节相同，4K 进 4K 出，帧率和旋转也原样保留。真正需要裁切（横屏裁 9:16、任何裁 1:1）、或源是 VP9 / AV1 时，才会以 HEVC 重编，码率按源码率换算，属视觉无损。',
  helpQuality2:
    '照片是 HEIC（HEVC 帧内编码），最长边不超过 4032，写入完整的 Apple 元数据。声音原样搬运、不重新压缩；WebM 的 Opus 声音会转成 AAC，否则 iOS 不认。需要 Chrome / Edge 94+ 或 Safari 16.4+ 的 WebCodecs 支持。',
};

type Dict = typeof zh;

const en: Dict = {
  pageTitle: 'Video to Live Photo',
  pageDesc:
    'Turn an MP4 / MOV / WebM video into an iPhone Live Photo. Pick a clip, choose the cover frame, crop to 9:16 — all in your browser, nothing is uploaded.',
  langBtn: '中文',
  langBtnTitle: '切换到中文',

  pill: 'Runs locally · no upload',
  heroTitle: 'Turn a video into a <em>Live Photo</em>',
  heroDesc:
    'Pick a clip, choose a frame as the cover, and get a Live Photo that moves when you press and hold it on iPhone. Picture and sound are kept — it goes straight into Photos.',

  dzStrong: 'Drop a video here',
  dzDesc: 'MP4, MOV or WebM. The file never leaves this device.',
  dzBtn: 'Choose a video',

  changeVideo: 'Choose another',
  stripAria: 'Clip selection',
  videoMeta: '{w}×{h} · {dur}',
  soundEnable: 'Turn sound on',
  soundMute: 'Mute preview',

  sectionClip: 'Clip',
  clipHintMax: 'Up to 5s',
  clipHintShort: 'Only {dur} long',
  labelStart: 'Starts at',
  labelLength: 'Length',
  labelPhoto: 'Cover frame',

  sectionShape: 'Shape',
  shapeOriginal: 'Original',
  shape916: '9:16',
  shape11: '1:1',
  shapeHintOriginal: 'Keep the video’s own aspect ratio. Choose 9:16 for a lock screen wallpaper.',
  shapeHintShaped: 'Cropped to a phone screen — good for a lock screen wallpaper.',

  labelFill: 'Fill',
  fillCrop: 'Crop',
  fillBlur: 'Blur',
  fillBars: 'Bars',
  fillHint: 'Drag the preview below to reframe.',

  makeBtn: 'Make Live Photo',
  makeBtnBusy: 'Working…',
  cancelBtn: 'Cancel',
  canceling: 'Cancelling…',
  progressDefault: 'Preparing…',

  sectionDone: 'Done',
  resultAlt: 'Live Photo cover',
  resultSub: 'Photo + video, identifiers already paired',
  downloadZip: 'Download .pvt.zip',
  downloadPhoto: 'Photo only ({ext})',
  downloadMovie: 'Video only (MOV)',

  metaLossless: 'lossless passthrough {rate}',
  metaReencoded: 're-encoded {rate}',
  metaSoundOn: 'with sound',
  metaSoundOff: 'silent',
  metaFrames: '{n} frames',
  metaSize: '{w}×{h}',

  progressReady: 'Ready to download',
  progressFailed: 'Failed: {msg}',
  progressCancelled: 'Cancelled',

  noteRead: 'Reading video',
  noteDecode: 'Decoding',
  noteEncode: 'Encoding',
  noteAudio: 'Converting audio',
  notePhoto: 'Rendering photo',
  notePackage: 'Writing container',
  notePacking: 'Packing…',
  noteDone: 'Done',

  errFileType: 'Please choose an MP4, MOV or WebM video',
  errCantOpen: 'The browser cannot open this video (HEVC?), conversion may fail',
  errNoDuration: 'Could not read the video duration. If the file is still in iCloud, download it to the device first.',
  errNoPreview: 'This browser cannot preview this format, but conversion still works. The preview area stays blank.',
  errTooShort: 'Too short: a Live Photo needs at least 0.6s of footage',
  errTooLarge: 'This file is over 600MB. Processing in a browser would be very slow — trim it first.',

  errNoSamples: 'Could not read the sample table of this video — try another file',
  errNoFrames: 'No usable frames in this clip',
  errDecodeUnsupported: 'This browser cannot decode {codec} — convert it to H.264 MP4 first',
  errDecoderInit: 'Decoder failed to start ({codec}); this format may be unsupported',
  errNoWritableFrames: 'No frames to write — try another video',
  errTimeline: 'The generated clip has almost no duration — try another video',
  affTitle: 'Worth a look',
  disclosure:
    'Some links on this page are affiliate links: if you buy through them I may earn a commission, at no extra cost to you.',
  footerPrivacy: 'Privacy',
  footerAbout: 'About',
  footNote: 'Runs locally · no upload · free',
  errNoEncoder: 'This browser cannot encode video — try a newer Chrome / Edge / Safari',
  errNoCodecConfig: 'Could not obtain encoder parameters',
  errCancelled: 'Cancelled',
  errTimeout: 'Timed out — try a shorter clip or a smaller video',
  errTimeoutHidden: 'Timed out: the tab was suspended in the background. Bring it back and retry.',

  helpInstallTitle: 'Getting it onto iPhone',
  helpInstall1: 'Tap “Download .pvt.zip”; it lands in the Files app under Downloads.',
  helpInstall2: 'Tap the zip in Files — it expands into a <code>.pvt</code> file.',
  helpInstall3:
    'Open it, then tap “Save to Photos” next to the filename at the top. It is added as a Live Photo.',
  helpInstall4:
    'Lock screen: Settings › Wallpaper › Add New Wallpaper › Photos, pick it, and turn on the Live button at bottom left.',
  helpMac:
    'On a Mac it is easier: unzip and drag the whole <code>.pvt</code> into Photos — iCloud syncs it to your iPhone.',

  helpWhyTitle: 'Why two files',
  helpWhy1:
    'A Live Photo is really a still plus a ~3 second video, tied together by one content identifier: the still carries it in EXIF Apple MakerNote, the video in <code>com.apple.quicktime.content.identifier</code>. Only matching identifiers make Photos treat them as one item.',
  helpWhy2:
    'The video also carries a 9-byte metadata track (<code>mebx</code>) whose edit list marks which second the still belongs to, so the freeze frame lines up with the cover.',

  helpQualityTitle: 'Quality & compatibility',
  helpQuality1:
    'When the output size matches the source frame (Original, or 9:16 on a portrait source where the ratio already fits) and the source is H.264 / HEVC, the video is <strong>copied into the new container without a single frame re-encoded</strong> — the bitstream is byte-identical, 4K in and 4K out, frame rate and rotation preserved. Only real cropping (9:16 from landscape, any 1:1) or a VP9 / AV1 source triggers a HEVC re-encode, with the bitrate derived from the source — visually lossless.',
  helpQuality2:
    'The still is HEIC (HEVC intra), up to 4032 on the long edge, with full Apple metadata. Audio is passed through untouched; Opus from WebM is transcoded to AAC, otherwise iOS will not play it. Requires WebCodecs: Chrome / Edge 94+ or Safari 16.4+.',
};

const dicts: Record<Lang, Dict> = { zh, en };

const STORAGE_KEY = 'v2l-lang';

let current: Lang = 'zh';

export type TKey = keyof Dict;

export function detectLang(): Lang {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'zh' || saved === 'en') return saved;
  } catch {
    /* 隐私模式下 localStorage 可能不可用 */
  }
  const nav = typeof navigator !== 'undefined' ? navigator.language || '' : '';
  return nav.toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

export function getLang(): Lang {
  return current;
}

/** 取文案。params 用 {name} 占位。 */
export function t(key: TKey, params?: Record<string, string | number>): string {
  const s = dicts[current][key] ?? dicts.zh[key] ?? key;
  if (!params) return s;
  return s.replace(/\{(\w+)\}/g, (_, k: string) => String(params[k] ?? ''));
}

/** 静态文案里的 HTML 片段（仅限本模块字典，内容可控） */
export function th(key: TKey): string {
  return dicts[current][key] ?? dicts.zh[key] ?? key;
}

// 允许多个订阅者：main.ts 和 monetize.ts 都要跟着语言重绘，
// 单槽实现会让后注册的把先注册的顶掉（联盟卡片就卡在旧语言上）
const listeners: Array<() => void> = [];

export function onLangChange(cb: () => void) {
  listeners.push(cb);
}

/** 把 HTML 里带 data-i18n* 的节点刷成当前语言 */
export function applyStatic(root: ParentNode = document) {
  root.querySelectorAll<HTMLElement>('[data-i18n]').forEach((el) => {
    const key = el.dataset.i18n as TKey;
    if (key) el.textContent = t(key);
  });
  root.querySelectorAll<HTMLElement>('[data-i18n-html]').forEach((el) => {
    const key = el.dataset.i18nHtml as TKey;
    if (key) el.innerHTML = th(key);
  });
  root.querySelectorAll<HTMLElement>('[data-i18n-attr]').forEach((el) => {
    const spec = el.dataset.i18nAttr; // 形如 "aria-label:stripAria,title:langBtnTitle"
    if (!spec) return;
    for (const pair of spec.split(',')) {
      const [attr, key] = pair.split(':');
      if (!attr || !key) continue;
      el.setAttribute(attr.trim(), t(key.trim() as TKey));
    }
  });
  document.documentElement.lang = current === 'zh' ? 'zh-CN' : 'en';
  document.title = t('pageTitle');
  const desc = document.querySelector('meta[name="description"]');
  if (desc) desc.setAttribute('content', t('pageDesc'));
}

export function setLang(lang: Lang) {
  if (lang === current) return;
  current = lang;
  try {
    localStorage.setItem(STORAGE_KEY, lang);
  } catch {
    /* 忽略 */
  }
  applyStatic();
  listeners.forEach((cb) => {
    try {
      cb();
    } catch {
      /* 单个订阅者出错不影响其他重绘 */
    }
  });
}

export function toggleLang() {
  setLang(current === 'zh' ? 'en' : 'zh');
}

export function initI18n() {
  current = detectLang();
  applyStatic();
}
