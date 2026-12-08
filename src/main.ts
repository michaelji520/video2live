import './style.css';
import { buildLivePhoto, grabFrames, paint, setDebugHook, targetSize, type BuildResult, type Fill, type Shape } from './lib/livephoto';
import { demux, type DemuxedFile } from './lib/mp4';
import { buildPvtZip } from './lib/zip';
import { initI18n, onLangChange, t, toggleLang, type TKey } from './i18n';
import { initMonetize } from './monetize';

initI18n();
void initMonetize();

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

/* ---------------- 诊断日志（只在排查时用，正常流程零开销） ---------------- */

const dbgLines: string[] = [];
function dbg(msg: string) {
  dbgLines.push(`${new Date().toISOString().slice(11, 23)} ${msg}`);
  if (dbgLines.length > 60) dbgLines.shift();
}

let lastVideoError = '';
let lastDemuxError = '';

setDebugHook((msg) => dbg(msg));

const els = {
  dropzone: $('dropzone'),
  pickBtn: $<HTMLButtonElement>('pickBtn'),
  fileInput: $<HTMLInputElement>('fileInput'),
  stageBody: $('stageBody'),
  video: $<HTMLVideoElement>('video'),
  clipLabel: $('clipLabel'),
  strip: $('strip'),
  stripFrames: $('stripFrames'),
  shadeLeft: $('shadeLeft'),
  shadeRight: $('shadeRight'),
  selection: $('selection'),
  photoMarker: $('photoMarker'),
  preview: $('preview'),
  previewCanvas: $<HTMLCanvasElement>('previewCanvas'),
  soundBtn: $<HTMLButtonElement>('soundBtn'),
  soundLabel: $('soundLabel'),
  changeBtn: $<HTMLButtonElement>('changeBtn'),
  videoMeta: $('videoMeta'),

  startRange: $<HTMLInputElement>('startRange'),
  lengthRange: $<HTMLInputElement>('lengthRange'),
  photoRange: $<HTMLInputElement>('photoRange'),
  startValue: $('startValue'),
  lengthValue: $('lengthValue'),
  photoValue: $('photoValue'),

  shapeChips: $('shapeChips'),
  fillRow: $('fillRow'),
  fillChips: $('fillChips'),
  shapeHint: $('shapeHint'),

  makeBtn: $<HTMLButtonElement>('makeBtn'),
  langBtn: $<HTMLButtonElement>('langBtn'),
  clipHint: $('clipHint'),
  debugBtn: $<HTMLButtonElement>('debugBtn'),
  cancelBtn: $<HTMLButtonElement>('cancelBtn'),
  progress: $('progress'),
  progressBar: $('progressBar'),
  progressText: $('progressText'),
  errorText: $('errorText'),

  result: $('result'),
  resultThumb: $<HTMLImageElement>('resultThumb'),
  resultTitle: $('resultTitle'),
  resultMeta: $('resultMeta'),
  downloadZip: $<HTMLButtonElement>('downloadZip'),
  downloadPhoto: $<HTMLButtonElement>('downloadPhoto'),
  downloadMovie: $<HTMLButtonElement>('downloadMovie'),
};

const MAX_LENGTH = 5;

const state = {
  file: null as File | null,
  url: null as string | null,
  demuxed: null as DemuxedFile | null,
  staticFrame: null as ImageBitmap | null,
  playable: true,
  duration: 0,
  start: 0,
  length: 3,
  photoOffset: 0,
  shape: 'original' as Shape,
  fill: 'crop' as Fill,
  offsetX: 0,
  offsetY: 0,
  busy: false,
  result: null as BuildResult | null,
  zip: null as Blob | null,
  stem: 'live_photo',
  controller: null as AbortController | null,
};

const fmt = (s: number) => `${s.toFixed(1)} s`;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/* ---------------- 加载视频 ---------------- */

async function loadFile(file: File) {
  if (!/\.(mp4|mov|m4v|webm)$/i.test(file.name) && !/mp4|quicktime|webm/i.test(file.type)) {
    showError(t('errFileType'));
    return;
  }
  hideError();
  // 换文件前先掐掉悬停播放，否则旧片段会跟着新视频继续转
  stopHoverPlay(false);
  state.file = file;
  if (state.url) URL.revokeObjectURL(state.url);
  state.url = URL.createObjectURL(file);
  state.result = null;
  state.zip = null;
  state.demuxed = null;
  state.staticFrame = null;
  els.result.hidden = true;

  els.dropzone.hidden = true;
  els.stageBody.hidden = false;
  els.video.src = state.url;

  state.playable = await waitVideoReady();
  state.duration = await readDuration(file);
  if (!state.duration) {
    showError(t('errNoDuration'));
    return;
  }
  // 浏览器放不了不代表生成不了（生成走 WebCodecs），先别提示，
  // 等下面的兜底预览跑完，真取不到画面再说
  if (state.duration < 0.6) {
    showError(t('errTooShort'));
    return;
  }
  if (file.size > 600 * 1024 * 1024) {
    showError(t('errTooLarge'));
    return;
  }

  state.start = 0;
  state.length = Math.min(3, Math.min(MAX_LENGTH, state.duration));
  state.photoOffset = 0;

  setupRanges();
  syncUI();

  // <video> 能用就照常走预览；用不了（ProRes、10-bit HEVC 等）就用 WebCodecs 抓帧补上
  const videoUsable = els.video.videoWidth > 0 && !els.video.error;
  if (videoUsable) {
    drawPreview();
    startFrameLoop();
    buildStrip();
  } else {
    dbg(`video 不可用（videoWidth=${els.video.videoWidth}），改用解码器抓帧`);
    await buildFallbackPreview();
  }
  els.makeBtn.disabled = false;
  refreshVideoMeta();
}

/**
 * 读视频时长。
 *
 * iOS Safari 有个老问题：MP4 的 moov 在文件尾部时，<video> 未播放前
 * duration 返回 Infinity（不是 NaN），直接 Number.isFinite 判断会误判成读不出。
 *
 * 三层兜底：正常读 → seek 到末尾逼它算 → 自己解析容器。
 */
async function readDuration(file: File): Promise<number> {
  const v = els.video;
  dbg(`file: ${file.name} | ${file.size}B | type=${file.type || '(空)'}`);
  dbg(`video: readyState=${v.readyState} duration=${v.duration} w=${v.videoWidth} h=${v.videoHeight}`);
  if (Number.isFinite(v.duration) && v.duration > 0) return v.duration;

  // 第二层：seek 到极远处，浏览器会把 currentTime 夹到末尾并算出真实时长
  const bySeek = await new Promise<number>((resolve) => {
    let settled = false;
    const finish = (d: number) => {
      if (settled) return;
      settled = true;
      v.removeEventListener('durationchange', check);
      v.removeEventListener('timeupdate', check);
      if (Number.isFinite(d) && d > 0) {
        try {
          v.currentTime = 0;
        } catch {
          /* ignore */
        }
        resolve(d);
      } else {
        resolve(0);
      }
    };
    const check = () => finish(v.duration);
    v.addEventListener('durationchange', check);
    v.addEventListener('timeupdate', check);
    try {
      v.currentTime = 1e7;
    } catch {
      finish(0);
    }
    setTimeout(() => finish(v.duration), 1500);
  });
  dbg('seek 兜底结果: ' + bySeek);
  if (bySeek > 0) return bySeek;

  // 第三层：直接解析容器头，读 mvhd 里的时长。
  // 这条不依赖 <video>，即使浏览器完全放不了这个文件也能拿到时长。
  if (file.size > 300 * 1024 * 1024) {
    dbg('文件超过 300MB，跳过 demux 兜底');
    return 0;
  }
  try {
    const info = await demux(file);
    // 缓存下来，生成时直接复用，省一次解析
    state.demuxed = info;
    dbg(`demux 成功: ${info.video.codec} ${info.video.width}x${info.video.height} ${info.duration.toFixed(2)}s 音频=${info.audio ? info.audio.codec : '无'}`);
    return info.duration;
  } catch (e) {
    lastDemuxError = e instanceof Error ? e.message : String(e);
    dbg('demux 失败: ' + lastDemuxError);
    return 0;
  }
}

function waitVideoReady() {
  return new Promise<boolean>((resolve) => {
    const v = els.video;
    if (v.readyState >= 1) return resolve(true);
    const done = (ok: boolean) => {
      v.removeEventListener('loadedmetadata', onOk);
      v.removeEventListener('error', onErr);
      resolve(ok);
    };
    const onOk = () => done(true);
    const onErr = () => {
      const e = v.error;
      lastVideoError = e ? `code=${e.code} ${e.message || ''}` : 'error 事件（无 error 对象）';
      dbg('video error: ' + lastVideoError);
      done(false);
    };
    v.addEventListener('loadedmetadata', onOk, { once: true });
    v.addEventListener('error', onErr, { once: true });
    setTimeout(() => done(v.readyState >= 1), 8000);
  });
}

function setupRanges() {
  const maxStart = Math.max(0, state.duration - state.length);
  els.startRange.min = '0';
  els.startRange.max = String(maxStart);
  els.startRange.step = '0.01';
  els.startRange.value = String(state.start);
  els.startRange.disabled = false;

  const maxLen = Math.min(MAX_LENGTH, state.duration);
  els.lengthRange.min = String(Math.min(0.5, maxLen));
  els.lengthRange.max = String(maxLen);
  els.lengthRange.step = '0.1';
  els.lengthRange.value = String(state.length);
  els.lengthRange.disabled = false;

  els.photoRange.min = '0';
  els.photoRange.max = String(state.length);
  els.photoRange.step = '0.01';
  els.photoRange.value = String(state.photoOffset);
  els.photoRange.disabled = false;

}

/* ---------------- 实时预览（外形裁剪 / 拖动取景） ---------------- */

const pctx = els.previewCanvas.getContext('2d', { alpha: false })!;
let frameLoopOn = false;

// 容器尺寸缓存：每帧都 getBoundingClientRect 会强制同步排版，60fps 下非常卡
let previewBox = { w: 0, h: 0, dpr: 1 };

function refreshPreviewBox() {
  const r = els.preview.getBoundingClientRect();
  previewBox = {
    w: r.width,
    h: r.height,
    dpr: Math.min(2, window.devicePixelRatio || 1),
  };
}

function drawPreview() {
  const shaped = state.shape !== 'original';
  // 没有静态帧且用原尺寸时，直接交给 <video> 显示，省一次绘制
  if (!shaped && !state.staticFrame) {
    els.previewCanvas.hidden = true;
    els.video.hidden = false;
    stopFrameLoop();
    return;
  }
  if (!state.duration) return;

  // 源：优先静态帧（<video> 打不开时），否则用视频元素
  const source: CanvasImageSource = state.staticFrame ?? els.video;
  const vw = state.staticFrame ? state.staticFrame.width : els.video.videoWidth;
  const vh = state.staticFrame ? state.staticFrame.height : els.video.videoHeight;
  if (!vw || !vh) return;

  if (!previewBox.w || !previewBox.h) refreshPreviewBox();
  if (!previewBox.w || !previewBox.h) return;

  els.previewCanvas.hidden = false;
  els.video.hidden = true;

  // 预览画布按「显示尺寸 × dpr」开，不按输出分辨率。
  // 之前固定 1080 宽，4K 视频每帧都要把 4K 缩到 1080 再缩到屏幕，纯浪费。
  const shape = targetSize(vw, vh, state.shape, 1080);
  const aspect = shape.width / shape.height;
  const cssW = Math.min(previewBox.w, previewBox.h * aspect);
  const cssH = cssW / aspect;
  const cw = Math.max(2, Math.round(cssW * previewBox.dpr));
  const ch = Math.max(2, Math.round(cssH * previewBox.dpr));

  if (els.previewCanvas.width !== cw) els.previewCanvas.width = cw;
  if (els.previewCanvas.height !== ch) els.previewCanvas.height = ch;

  pctx.imageSmoothingQuality = 'medium';
  paint(pctx, source, vw, vh, cw, ch, state.fill, state.offsetX, state.offsetY);
}

let frameCbId = 0;

function startFrameLoop() {
  // 静态帧模式下没有视频帧回调，逐帧重绘也没意义
  if (frameLoopOn || state.shape === 'original' || state.staticFrame) return;
  const video = els.video as HTMLVideoElement & {
    requestVideoFrameCallback?: (cb: () => void) => number;
    cancelVideoFrameCallback?: (id: number) => void;
  };
  if (typeof video.requestVideoFrameCallback !== 'function') return;
  frameLoopOn = true;
  const tick = () => {
    // 切回原尺寸就没必要继续逐帧重绘了
    if (state.shape === 'original') {
      frameLoopOn = false;
      frameCbId = 0;
      return;
    }
    drawPreview();
    frameCbId = video.requestVideoFrameCallback?.(tick) ?? 0;
  };
  frameCbId = video.requestVideoFrameCallback(tick) ?? 0;
}

function stopFrameLoop() {
  if (!frameLoopOn) return;
  frameLoopOn = false;
  const video = els.video as HTMLVideoElement & { cancelVideoFrameCallback?: (id: number) => void };
  if (frameCbId) video.cancelVideoFrameCallback?.(frameCbId);
  frameCbId = 0;
}

let viewDrag: { x: number; y: number; ox: number; oy: number } | null = null;

els.preview.addEventListener('pointerdown', (e) => {
  if (state.shape === 'original') return;
  els.preview.setPointerCapture(e.pointerId);
  viewDrag = { x: e.clientX, y: e.clientY, ox: state.offsetX, oy: state.offsetY };
});

els.preview.addEventListener('pointermove', (e) => {
  if (!viewDrag) return;
  const rect = els.preview.getBoundingClientRect();
  state.offsetX = clamp(viewDrag.ox - (e.clientX - viewDrag.x) / (rect.width * 0.45), -1, 1);
  state.offsetY = clamp(viewDrag.oy - (e.clientY - viewDrag.y) / (rect.height * 0.45), -1, 1);
  drawPreview();
});

els.preview.addEventListener('pointerup', () => {
  viewDrag = null;
});
els.preview.addEventListener('pointercancel', () => {
  viewDrag = null;
});

/* ---------------- 悬停播放 ---------------- */

// 触屏设备上 pointerenter 会在点按之后才触发，行为很怪，干脆不启用
const hoverCapable = window.matchMedia('(hover: hover) and (pointer: fine)');

let hoverPlaying = false;
let hoverRaf = 0;
// 默认带声音播；被自动播放策略拦下才退到静音，并把声音开关摆出来
let soundOn = true;

/** 静帧时刻：从这一帧开始播，最接近成品实况照片的观感 */
function stillTime() {
  return clamp(state.start + state.photoOffset, 0, Math.max(0, state.duration - 0.02));
}

function canHoverPlay() {
  const v = els.video;
  // 浏览器解不出来的文件（ProRes / 10bit HEVC 等）只有静态帧，没得播
  return !state.staticFrame && state.playable && !v.error && v.readyState >= 1 && v.videoWidth > 0;
}

function hoverTick() {
  if (!hoverPlaying) return;
  const v = els.video;
  if (state.busy || !canHoverPlay()) {
    stopHoverPlay(false);
    return;
  }
  // 播到选区末尾就绕回片段开头，三秒的片段循环起来才像实况照片
  if (v.currentTime >= state.start + state.length - 0.02) {
    v.currentTime = state.start;
  }
  hoverRaf = requestAnimationFrame(hoverTick);
}

function setSoundUI() {
  els.soundLabel.textContent = t(soundOn ? 'soundMute' : 'soundEnable');
  els.soundBtn.classList.toggle('on', soundOn);
  els.soundBtn.setAttribute('aria-pressed', String(soundOn));
}

function playHover(v: HTMLVideoElement) {
  const p = v.play();
  if (!p) return; // 老浏览器 play() 不返回 Promise
  p.catch(() => {
    if (!hoverPlaying) return;
    // 带声音被自动播放策略拦下：先静音播起来，再把开关摆给用户点
    if (!v.muted) {
      v.muted = true;
      soundOn = false;
      setSoundUI();
      playHover(v);
      return;
    }
    stopHoverPlay(false);
  });
}

function startHoverPlay() {
  if (hoverPlaying || state.busy || !hoverCapable.matches || !canHoverPlay()) return;
  hoverPlaying = true;
  const v = els.video;
  v.currentTime = stillTime();
  v.muted = !soundOn;
  v.volume = 0.8;
  els.soundBtn.hidden = false;
  setSoundUI();
  playHover(v);
  hoverRaf = requestAnimationFrame(hoverTick);
}

function stopHoverPlay(rewind: boolean) {
  if (!hoverPlaying) return;
  hoverPlaying = false;
  if (hoverRaf) cancelAnimationFrame(hoverRaf);
  hoverRaf = 0;
  els.soundBtn.hidden = true;
  const v = els.video;
  v.pause();
  if (rewind && state.duration) {
    v.currentTime = stillTime();
    // 画布模式下画的是隐藏的 video，暂停后得手动补一帧，否则停在最后一帧
    v.addEventListener('seeked', () => {
      if (!hoverPlaying) drawPreview();
    }, { once: true });
  }
}

// 声音开关：点击本身就是用户手势，带声播放这次一定放行
els.soundBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
els.soundBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  soundOn = !soundOn;
  const v = els.video;
  v.muted = !soundOn;
  setSoundUI();
  if (soundOn && hoverPlaying) playHover(v);
});

if (hoverCapable.matches) {
  els.preview.addEventListener('pointerenter', (e) => {
    if (e.pointerType === 'mouse') startHoverPlay();
  });
  els.preview.addEventListener('pointerleave', () => stopHoverPlay(true));
  // 切到后台就别在后台偷偷播了，顺手回到静帧，免得回来时停在半截
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopHoverPlay(true);
  });
}

/* ---------------- 帧条缩略图 ---------------- */

let stripToken = 0;

/** 给独立的 video 元素 seek，不碰主播放器 */
function seekVideo(v: HTMLVideoElement, t: number, duration: number) {
  return new Promise<void>((resolve) => {
    const target = clamp(t, 0, Math.max(0, duration - 0.02));
    if (Math.abs(v.currentTime - target) < 0.004) return resolve();
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      v.removeEventListener('seeked', finish);
      resolve();
    };
    v.addEventListener('seeked', finish);
    v.currentTime = target;
    // 4K 上 seek 偶尔不回调，兜一下底，别把整个流程卡死
    setTimeout(finish, 1200);
  });
}

/** ImageBitmap -> dataURL，给 <img> 用 */
function bitmapToDataUrl(bmp: ImageBitmap, quality = 0.6): string {
  const c = document.createElement('canvas');
  c.width = bmp.width;
  c.height = bmp.height;
  const ctx = c.getContext('2d')!;
  ctx.drawImage(bmp, 0, 0);
  return c.toDataURL('image/jpeg', quality);
}

/**
 * <video> 打不开时的预览：直接用 WebCodecs 解出画面。
 *
 * 实况照片本来就是短视频，顺序解码到末尾的成本可以接受。
 */
async function buildFallbackPreview() {
  if (!state.demuxed) {
    imgsCleanup();
    return;
  }
  const count = 10;
  els.stripFrames.innerHTML = '';
  const imgs: HTMLImageElement[] = [];
  for (let i = 0; i < count; i++) {
    const img = document.createElement('img');
    img.alt = '';
    img.className = 'strip-loading';
    els.stripFrames.appendChild(img);
    imgs.push(img);
  }

  const times = Array.from({ length: count }, (_, i) => ((i + 0.5) / count) * state.duration * 0.999);
  const { bitmaps, error } = await grabFrames(state.demuxed, times, 240);

  let filled = 0;
  bitmaps.forEach((bmp, i) => {
    if (!bmp) return;
    imgs[i].src = bitmapToDataUrl(bmp);
    imgs[i].classList.remove('strip-loading');
    filled++;
  });
  imgs.forEach((img) => img.classList.remove('strip-loading'));

  if (error) dbg('抓帧失败: ' + error);

  if (filled === 0) {
    if (!state.playable) showNotice(t('errNoPreview'));
    return;
  }

  // 首帧做预览
  state.staticFrame = bitmaps[0] ?? bitmaps.find(Boolean) ?? null;
  dbg(`解码兜底预览：抓到 ${filled}/${count} 帧`);
  drawPreview();
}

function imgsCleanup() {
  els.stripFrames.querySelectorAll('.strip-loading').forEach((el) => el.classList.remove('strip-loading'));
}

async function buildStrip() {
  const token = ++stripToken;
  const count = 10;

  els.stripFrames.innerHTML = '';
  const imgs: HTMLImageElement[] = [];
  for (let i = 0; i < count; i++) {
    const img = document.createElement('img');
    img.alt = '';
    img.className = 'strip-loading';
    els.stripFrames.appendChild(img);
    imgs.push(img);
  }

  if (!state.url) return;

  // 关键：用第二个 video 抓帧。
  // 之前是在主播放器上连做 12 次 seek，画面会一格一格地跳，而且 4K 每次 seek 都要几百毫秒。
  const grab = document.createElement('video');
  grab.muted = true;
  grab.playsInline = true;
  grab.preload = 'auto';
  grab.src = state.url;

  const cleanup = () => {
    grab.removeAttribute('src');
    grab.load();
  };

  const ready = await new Promise<boolean>((resolve) => {
    grab.addEventListener('loadeddata', () => resolve(true), { once: true });
    grab.addEventListener('error', () => resolve(false), { once: true });
    setTimeout(() => resolve(false), 5000);
  });
  if (!ready || token !== stripToken) {
    // 抓不了帧（浏览器不支持这个格式）就把骨架去掉，别一直转
    imgs.forEach((img) => img.classList.remove('strip-loading'));
    cleanup();
    return;
  }

  const duration = Number.isFinite(grab.duration) && grab.duration > 0 ? grab.duration : state.duration;
  const canvas = document.createElement('canvas');
  const cw = 160;
  const ch = Math.round((cw * (grab.videoHeight || 9)) / (grab.videoWidth || 16));
  canvas.width = cw;
  canvas.height = ch || 90;
  const ctx = canvas.getContext('2d');

  for (let i = 0; i < count; i++) {
    if (token !== stripToken) break;
    const t = ((i + 0.5) / count) * duration * 0.999;
    await seekVideo(grab, t, duration);
    if (token !== stripToken) break;
    if (!ctx) continue;
    const sw = grab.videoWidth;
    const sh = grab.videoHeight;
    if (!sw || !sh) continue;
    const scale = Math.max(canvas.width / sw, canvas.height / sh);
    const dw = sw * scale;
    const dh = sh * scale;
    ctx.drawImage(grab, (canvas.width - dw) / 2, (canvas.height - dh) / 2, dw, dh);
    imgs[i].src = canvas.toDataURL('image/jpeg', 0.55);
    imgs[i].classList.remove('strip-loading');
  }

  cleanup();
}

function seekTo(t: number) {
  return new Promise<void>((resolve) => {
    const v = els.video;
    const target = clamp(t, 0, Math.max(0, state.duration - 0.02));
    if (Math.abs(v.currentTime - target) < 0.005) return resolve();
    const onSeeked = () => resolve();
    v.addEventListener('seeked', onSeeked, { once: true });
    v.currentTime = target;
    setTimeout(() => {
      v.removeEventListener('seeked', onSeeked);
      resolve();
    }, 1500);
  });
}

/* ---------------- 选区交互 ---------------- */

let drag: { mode: 'l' | 'r' | 'move' | 'click'; startX: number; startVal: number } | null = null;

const timeAt = (clientX: number) => {
  const rect = els.strip.getBoundingClientRect();
  return clamp(((clientX - rect.left) / rect.width) * state.duration, 0, state.duration);
};

els.strip.addEventListener('pointerdown', (e) => {
  if (!state.duration) return;
  const target = e.target as HTMLElement;
  const handle = target.dataset.handle;
  const t = timeAt(e.clientX);
  els.strip.setPointerCapture(e.pointerId);

  if (handle === 'l' || handle === 'r') {
    drag = { mode: handle, startX: e.clientX, startVal: handle === 'l' ? state.start : state.length };
    return;
  }
  if (t >= state.start && t <= state.start + state.length) {
    // 点在选区里：设封面帧，同时允许平移
    state.photoOffset = clamp(t - state.start, 0, state.length);
    syncUI();
    drag = { mode: 'move', startX: e.clientX, startVal: state.start };
  } else {
    state.start = clamp(t - state.length / 2, 0, Math.max(0, state.duration - state.length));
    state.photoOffset = clamp(state.photoOffset, 0, state.length);
    syncUI();
    drag = { mode: 'move', startX: e.clientX, startVal: state.start };
  }
});

els.strip.addEventListener('pointermove', (e) => {
  if (!drag || !state.duration) return;
  const rect = els.strip.getBoundingClientRect();
  const dt = ((e.clientX - drag.startX) / rect.width) * state.duration;

  if (drag.mode === 'l') {
    const right = state.start + state.length;
    const ns = clamp(drag.startVal + dt, 0, right - 0.5);
    state.start = ns;
    state.length = clamp(right - ns, 0.5, MAX_LENGTH);
  } else if (drag.mode === 'r') {
    state.length = clamp(drag.startVal + dt, 0.5, Math.min(MAX_LENGTH, state.duration - state.start));
  } else {
    state.start = clamp(drag.startVal + dt, 0, Math.max(0, state.duration - state.length));
  }
  state.photoOffset = clamp(state.photoOffset, 0, state.length);
  syncUI();
});

els.strip.addEventListener('pointerup', () => {
  if (drag) {
    drag = null;
    seekTo(state.start + state.photoOffset);
  }
});
els.strip.addEventListener('pointercancel', () => {
  drag = null;
});

/* ---------------- 参数面板 ---------------- */

els.shapeChips.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest('.chip') as HTMLElement | null;
  if (!btn) return;
  state.shape = btn.dataset.shape as Shape;
  syncUI();
});

els.fillChips.addEventListener('click', (e) => {
  const btn = (e.target as HTMLElement).closest('.chip') as HTMLElement | null;
  if (!btn) return;
  state.fill = btn.dataset.fill as Fill;
  syncUI();
});

els.startRange.addEventListener('input', () => {
  state.start = Number(els.startRange.value);
  state.length = Math.min(state.length, state.duration - state.start);
  state.photoOffset = clamp(state.photoOffset, 0, state.length);
  syncUI();
  seekTo(state.start + state.photoOffset);
});

els.lengthRange.addEventListener('input', () => {
  state.length = Number(els.lengthRange.value);
  // 长度一变，起始位置的上限跟着变，否则滑杆永远停在 0，选不了中间片段
  els.startRange.max = String(Math.max(0, state.duration - state.length));
  if (state.start + state.length > state.duration) {
    state.start = Math.max(0, state.duration - state.length);
  }
  state.photoOffset = clamp(state.photoOffset, 0, state.length);
  syncUI();
});

els.photoRange.addEventListener('input', () => {
  state.photoOffset = Number(els.photoRange.value);
  syncUI();
  seekTo(state.start + state.photoOffset);
});

function syncUI() {
  const d = state.duration || 1;
  const pct = (t: number) => `${(t / d) * 100}%`;

  // 上限必须每次都跟着时长重算：拖手柄改了时长后，如果 max 还停在旧值，
  // 这里写进去的 value 会被浏览器直接截断，滑杆显示就和实际状态对不上了
  els.startRange.max = String(Math.max(0, state.duration - state.length));
  els.startRange.value = String(state.start);
  els.lengthRange.value = String(state.length);
  els.photoRange.max = String(state.length);
  els.photoRange.value = String(state.photoOffset);

  els.startValue.textContent = fmt(state.start);
  els.lengthValue.textContent = fmt(state.length);
  els.photoValue.textContent = fmt(state.photoOffset);

  els.selection.style.left = pct(state.start);
  els.selection.style.width = pct(state.length);
  els.shadeLeft.style.left = '0';
  els.shadeLeft.style.width = pct(state.start);
  els.shadeRight.style.left = pct(state.start + state.length);
  els.shadeRight.style.width = pct(Math.max(0, d - state.start - state.length));

  // 封面线的定位基准是 .strip-selection（宽度 = 选区），不是整条帧条，
  // 所以这里必须用「选区内的百分比」，用整段时长的百分比会被再压一次
  const offsetPct = (clamp(state.photoOffset, 0, state.length) / Math.max(state.length, 0.001)) * 100;
  els.photoMarker.style.left = `${offsetPct}%`;
  els.clipLabel.textContent = `${state.start.toFixed(1)}s – ${(state.start + state.length).toFixed(1)}s`;

  els.shapeChips.querySelectorAll<HTMLElement>('.chip').forEach((c) => {
    const on = c.dataset.shape === state.shape;
    c.classList.toggle('on', on);
    c.setAttribute('aria-checked', String(on));
  });
  els.fillChips.querySelectorAll<HTMLElement>('.chip').forEach((c) => {
    const on = c.dataset.fill === state.fill;
    c.classList.toggle('on', on);
    c.setAttribute('aria-checked', String(on));
  });

  const shaped = state.shape !== 'original';
  els.fillRow.hidden = !shaped;
  drawPreview();
  if (shaped) startFrameLoop();
  els.shapeHint.textContent = shaped ? t('shapeHintShaped') : t('shapeHintOriginal');
  els.clipHint.textContent =
    state.duration < MAX_LENGTH ? t('clipHintShort', { dur: fmt(state.duration) }) : t('clipHintMax');
}

function refreshVideoMeta() {
  if (!state.duration) return;
  // 浏览器放不了这个文件时 videoWidth 是 0，退回容器里解析出的尺寸
  const w = els.video.videoWidth || state.demuxed?.video.width || 0;
  const h = els.video.videoHeight || state.demuxed?.video.height || 0;
  els.videoMeta.textContent = t('videoMeta', { w, h, dur: fmt(state.duration) });
}

/* ---------------- 语言切换 ---------------- */

els.langBtn.addEventListener('click', () => toggleLang());

onLangChange(() => {
  // 静态文案由 applyStatic 刷完，这里补代码里拼的那些
  els.makeBtn.textContent = state.busy ? t('makeBtnBusy') : t('makeBtn');
  if (!els.soundBtn.hidden) setSoundUI();
  if (state.duration) {
    refreshVideoMeta();
    if (!els.stageBody.hidden) syncUI();
  }
  if (state.busy) {
    els.progressText.textContent = els.cancelBtn.disabled ? t('canceling') : lastProgress.note ? t(lastProgress.note) : t('progressDefault');
  } else if (state.result && !els.result.hidden) {
    els.progressText.textContent = t('progressReady');
    renderResultMeta(state.result);
    els.downloadPhoto.textContent = t('downloadPhoto', { ext: state.result.photoExt });
    els.downloadZip.textContent = t('downloadZip');
    els.downloadMovie.textContent = t('downloadMovie');
  }
  if (!els.errorText.hidden) {
    // 错误信息是旧语言拼的，直接收起，避免中英混排
    els.errorText.hidden = true;
  }
});

/* ---------------- 生成 ---------------- */

function showError(msg: string) {
  els.errorText.textContent = msg;
  els.errorText.classList.remove('notice');
  els.errorText.hidden = false;
}

/** 非致命提示：用中性配色，别让用户以为出错了 */
function showNotice(msg: string) {
  els.errorText.textContent = msg;
  els.errorText.classList.add('notice');
  els.errorText.hidden = false;
}

function hideError() {
  els.errorText.hidden = true;
}

let lastProgress = { p: 0, note: null as TKey | null };

function setProgress(p: number, note?: TKey) {
  lastProgress = { p, note: note ?? lastProgress.note };
  els.progress.hidden = false;
  els.progressBar.style.width = `${Math.round(p * 100)}%`;
  els.progressText.textContent = note ? t(note) : t('progressDefault');
}

els.cancelBtn.addEventListener('click', () => {
  if (!state.busy || !state.controller) return;
  state.controller.abort();
  els.cancelBtn.disabled = true;
  els.progressText.textContent = t('canceling');
});

els.makeBtn.addEventListener('click', async () => {
  if (!state.file || state.busy) return;
  state.busy = true;
  hideError();
  els.makeBtn.disabled = true;
  els.result.hidden = true;
  els.makeBtn.textContent = t('makeBtnBusy');
  els.cancelBtn.disabled = false;
  els.cancelBtn.hidden = false;
  setProgress(0);

  try {
    state.controller = new AbortController();
    const result = await buildLivePhoto({
      file: state.file,
      start: state.start,
      length: state.length,
      photoOffset: state.photoOffset,
      shape: state.shape,
      fill: state.fill,
      offsetX: state.offsetX,
      offsetY: state.offsetY,
      signal: state.controller.signal,
      demuxed: state.demuxed ?? undefined,
      onProgress: (p, note) => setProgress(p, note as TKey),
    });

    state.result = result;
    const base = (state.file.name.replace(/\.[^.]+$/, '') || 'live_photo')
      .replace(/[^\w\u4e00-\u9fa5-]+/g, '_')
      .slice(0, 40);
    state.stem = `${base}_${result.identifier.slice(0, 8)}`;

    setProgress(0.98, 'notePacking');
    state.zip = await buildPvtZip(state.stem, result.photo, result.movie, result.photoExt);

    els.result.hidden = false;
    if (els.resultThumb.src.startsWith('blob:')) URL.revokeObjectURL(els.resultThumb.src);
    els.resultThumb.src = URL.createObjectURL(result.thumb);
    els.resultTitle.textContent = `${state.stem}.pvt.zip`;
    renderResultMeta(result);
    els.progressText.textContent = t('progressReady');
    els.cancelBtn.hidden = true;
    els.downloadPhoto.textContent = t('downloadPhoto', { ext: result.photoExt });
    els.downloadZip.textContent = t('downloadZip');
    els.downloadMovie.textContent = t('downloadMovie');
    els.result.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (e: any) {
    const msg = e?.message ?? String(e);
    showError(msg === t('errCancelled') ? t('errCancelled') : t('progressFailed', { msg }));
    els.progress.hidden = true;
  } finally {
    state.busy = false;
    els.makeBtn.disabled = false;
    els.makeBtn.textContent = t('makeBtn');
    els.cancelBtn.disabled = false;
    state.controller = null;
  }
});

function renderResultMeta(result: BuildResult) {
  const rate =
    result.bitrate >= 1_000_000
      ? `${(result.bitrate / 1_000_000).toFixed(1)} Mbps`
      : `${Math.round(result.bitrate / 1000)} kbps`;
  els.resultMeta.textContent = [
    t('metaSize', { w: result.width, h: result.height }),
    `${result.frameRate}fps`,
    t('metaFrames', { n: result.frames }),
    result.hasSound ? t('metaSoundOn') : t('metaSoundOff'),
    result.lossless ? t('metaLossless', { rate }) : t('metaReencoded', { rate }),
  ].join(' · ');
}

/* ---------------- 下载 ---------------- */

function download(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

els.downloadZip.addEventListener('click', () => {
  if (state.zip) download(state.zip, `${state.stem}.pvt.zip`);
});
els.downloadPhoto.addEventListener('click', () => {
  if (state.result) download(state.result.photo, `${state.stem}.${state.result.photoExt}`);
});
els.downloadMovie.addEventListener('click', () => {
  if (state.result) download(state.result.movie, `${state.stem}.MOV`);
});

/* ---------------- 文件选择 ---------------- */

els.pickBtn.addEventListener('click', () => els.fileInput.click());
els.changeBtn.addEventListener('click', () => els.fileInput.click());
els.fileInput.addEventListener('change', () => {
  const f = els.fileInput.files?.[0];
  if (f) loadFile(f);
  els.fileInput.value = '';
});

['dragenter', 'dragover'].forEach((evt) =>
  els.dropzone.addEventListener(evt, (e) => {
    e.preventDefault();
    els.dropzone.classList.add('over');
  }),
);
['dragleave', 'drop'].forEach((evt) =>
  els.dropzone.addEventListener(evt, (e) => {
    e.preventDefault();
    els.dropzone.classList.remove('over');
  }),
);
els.dropzone.addEventListener('drop', (e) => {
  const f = (e as DragEvent).dataTransfer?.files?.[0];
  if (f) loadFile(f);
});

document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => e.preventDefault());

window.addEventListener('resize', () => {
  refreshPreviewBox();
  drawPreview();
});

syncUI();

/* ---------------- 诊断面板 ---------------- */

async function collectDebug(): Promise<string> {
  const out: string[] = [];
  out.push('=== 环境 ===');
  out.push('UA: ' + navigator.userAgent);
  out.push(`平台: ${navigator.platform} | 语言: ${navigator.language}`);
  out.push(`视口: ${innerWidth}x${innerHeight} @${devicePixelRatio}x | 可见=${!document.hidden}`);
  out.push('安全上下文: ' + (isSecureContext ? '是' : '否'));

  out.push('');
  out.push('=== WebCodecs ===');
  out.push(`VideoDecoder: ${typeof VideoDecoder} | VideoEncoder: ${typeof VideoEncoder}`);
  out.push(`AudioDecoder: ${typeof AudioDecoder} | AudioEncoder: ${typeof AudioEncoder}`);
  out.push(`OffscreenCanvas: ${typeof OffscreenCanvas} | VideoFrame: ${typeof VideoFrame}`);

  if (typeof VideoEncoder !== 'undefined') {
    const codecs = ['hvc1.1.6.L93.B0', 'hvc1.1.6.L123.B0', 'hvc1.1.6.L153.B0', 'avc1.640028', 'avc1.42e01f'];
    for (const codec of codecs) {
      try {
        const s = await VideoEncoder.isConfigSupported({
          codec,
          width: 1080,
          height: 1920,
          bitrate: 8_000_000,
          framerate: 30,
        } as VideoEncoderConfig);
        out.push(`  编码 ${codec}: ${s.supported ? '支持' : '不支持'}`);
      } catch (e) {
        out.push(`  编码 ${codec}: 异常 ${(e as Error).message}`);
      }
    }
  }
  if (typeof VideoDecoder !== 'undefined') {
    const decs = ['avc1.640028', 'hvc1.1.6.L93.B0', 'vp09.00.10.08', 'vp8'];
    for (const codec of decs) {
      try {
        const s = await VideoDecoder.isConfigSupported({ codec } as VideoDecoderConfig);
        out.push(`  解码 ${codec}: ${s.supported ? '支持' : '不支持'}`);
      } catch (e) {
        out.push(`  解码 ${codec}: 异常 ${(e as Error).message}`);
      }
    }
  }

  out.push('');
  out.push('=== 当前文件 ===');
  if (state.file) {
    out.push(`名称: ${state.file.name}`);
    out.push(`大小: ${state.file.size} B (${(state.file.size / 1048576).toFixed(2)} MB)`);
    out.push(`type: ${state.file.type || '(空)'}`);
    out.push(`lastModified: ${new Date(state.file.lastModified).toISOString()}`);
  } else {
    out.push('(未选择)');
  }
  out.push('');
  out.push('=== 解析结果 ===');
  out.push(`state.duration: ${state.duration}`);
  out.push(`video 元素: readyState=${els.video.readyState} duration=${els.video.duration} ${els.video.videoWidth}x${els.video.videoHeight}`);
  out.push(`video error: ${lastVideoError || '(无)'}`);
  out.push(`demux error: ${lastDemuxError || '(无)'}`);
  if (state.demuxed) {
    const v = state.demuxed.video;
    out.push(`缓存的 demux: ${v.codec} ${v.width}x${v.height} ${state.demuxed.duration.toFixed(2)}s | 轨道 ${state.demuxed.audio ? 2 : 1}`);
    out.push(`样本表校验: ${v.sampleCheck}`);
    out.push(`样本数: ${v.samples.length} | 首个 offset=${v.samples[0]?.offset} size=${v.samples[0]?.size}`);
    out.push(`description: ${v.description.length} B | timescale=${v.timescale}`);
  } else {
    out.push('缓存的 demux: (无)');
  }

  out.push('');
  out.push('=== 日志 ===');
  out.push(dbgLines.length ? dbgLines.join('\n') : '(空)');
  return out.join('\n');
}

els.debugBtn.addEventListener('click', async () => {
  const panel = $('debugPanel');
  const pre = $('debugOut');
  panel.hidden = false;
  pre.textContent = '收集中…';
  try {
    pre.textContent = await collectDebug();
  } catch (e) {
    pre.textContent = '收集失败: ' + (e as Error).message;
  }
});

$('debugClose').addEventListener('click', () => {
  $('debugPanel').hidden = true;
});

$('debugCopy').addEventListener('click', async () => {
  const text = $('debugOut').textContent ?? '';
  try {
    await navigator.clipboard.writeText(text);
    $('debugCopy').textContent = '已复制';
    setTimeout(() => ($('debugCopy').textContent = '复制'), 1500);
  } catch {
    // 剪贴板可能被拒绝，退回选中文本让用户手动复制
    const range = document.createRange();
    range.selectNodeContents($('debugOut'));
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    $('debugCopy').textContent = '请长按选中复制';
  }
});
