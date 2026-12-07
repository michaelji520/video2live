/**
 * 把一段视频做成实况照片：一张带 Apple 元数据的照片 + 一段同标识的 MOV。
 */

import { demux, type DemuxedFile } from './mp4';
import { buildExifTiff, embedExifIntoJpeg } from './exif';
import { buildHeic, encodeHevcFrame } from './heic';
import { transcodeAudioToAac } from './audio';
import { t } from '../i18n';
import { buildLivePhotoMovie, type EncodedAudioPacket, type EncodedVideoSample } from './mov';

export type Shape = 'original' | '9:16' | '1:1';
export type Fill = 'crop' | 'blur' | 'bars';

export interface BuildOptions {
  file: File;
  /** 片段起点（秒，绝对时间） */
  start: number;
  /** 片段长度（秒） */
  length: number;
  /** 照片取自片段内的哪一刻（秒，相对片段起点） */
  photoOffset: number;
  shape: Shape;
  fill: Fill;
  /** -1..1，裁剪时画面偏移 */
  offsetX: number;
  offsetY: number;
  onProgress?: (progress: number, note?: string) => void;
  signal?: AbortSignal;
  /** 已解析过的容器信息（加载阶段为读时长做过一次，复用避免再解一遍） */
  demuxed?: DemuxedFile;
}

export interface BuildResult {
  photo: Blob;
  /** 界面预览用的 JPEG 缩略图（浏览器显示不了 HEIC，不能直接拿 photo 当缩略图） */
  thumb: Blob;
  photoExt: 'HEIC' | 'JPG';
  movie: Blob;
  identifier: string;
  width: number;
  height: number;
  photoWidth: number;
  photoHeight: number;
  stillTime: number;
  frames: number;
  hasSound: boolean;
  duration: number;
  /** 是否走了码流直通（画面零重编码） */
  lossless: boolean;
  /** 实际使用的码率（直通时为源码率，未知时为 0） */
  bitrate: number;
  /** 输出帧率 */
  frameRate: number;
}

const VIDEO_MAX = 3840;
const PHOTO_MAX = 4032;
const VIDEO_TIMESCALE = 600;

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

export function displaySize(width: number, height: number, rotation: number) {
  return rotation === 90 || rotation === 270
    ? { width: height, height: width }
    : { width, height };
}

/** 根据外形算出输出尺寸 */
export function targetSize(
  srcW: number,
  srcH: number,
  shape: Shape,
  max: number,
): { width: number; height: number } {
  if (shape === 'original') {
    const scale = Math.min(1, max / Math.max(srcW, srcH));
    return { width: even(srcW * scale), height: even(srcH * scale) };
  }
  const ratio = shape === '9:16' ? 16 / 9 : 1;
  let short = Math.min(srcW, srcH, 2160);
  let w = short;
  let h = short * ratio;
  if (Math.max(w, h) > max) {
    const s = max / Math.max(w, h);
    w *= s;
    h *= s;
  }
  return { width: even(w), height: even(h) };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 由 UI 层注入的诊断日志钩子，库层不直接依赖它 */
let dbgSafe: (msg: string) => void = () => {};
export function setDebugHook(fn: (msg: string) => void) {
  dbgSafe = fn;
}

/** BufferSource -> Uint8Array（不复制视图） */
const toBytes = (src: BufferSource): Uint8Array =>
  src instanceof ArrayBuffer
    ? new Uint8Array(src)
    : new Uint8Array(src.buffer as ArrayBuffer, src.byteOffset, src.byteLength);

async function waitFor(predicate: () => boolean, signal?: AbortSignal) {
  // 超时按「页面可见的时长」累计：iOS Safari 切到后台会暂停编码器，
  // 期间队列不动，照墙钟计时会误报超时。
  const pageHidden = () =>
    typeof document !== 'undefined' && document.visibilityState === 'hidden';
  let waited = 0;
  while (!predicate()) {
    if (signal?.aborted) throw new Error(t('errCancelled'));
    await sleep(8);
    if (!pageHidden()) waited += 8;
    if (waited > 120_000) {
      throw new Error(
        pageHidden()
          ? t('errTimeoutHidden')
          : t('errTimeout'),
      );
    }
  }
}

/** 把源画面画到目标画布，处理裁剪 / 模糊底 / 黑边 */
export function paint(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  source: CanvasImageSource,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number,
  fill: Fill,
  offsetX: number,
  offsetY: number,
) {
  ctx.clearRect(0, 0, dstW, dstH);
  const targetRatio = dstW / dstH;
  const srcRatio = srcW / srcH;

  const cover = () => {
    let dw: number;
    let dh: number;
    if (srcRatio > targetRatio) {
      dh = dstH;
      dw = dstH * srcRatio;
    } else {
      dw = dstW;
      dh = dstW / srcRatio;
    }
    const dx = (dstW - dw) * (0.5 + offsetX * 0.5);
    const dy = (dstH - dh) * (0.5 + offsetY * 0.5);
    ctx.drawImage(source, dx, dy, dw, dh);
  };

  const contain = () => {
    let dw: number;
    let dh: number;
    if (srcRatio > targetRatio) {
      dw = dstW;
      dh = dstW / srcRatio;
    } else {
      dh = dstH;
      dw = dstH * srcRatio;
    }
    ctx.drawImage(source, (dstW - dw) / 2, (dstH - dh) / 2, dw, dh);
  };

  if (fill === 'blur') {
    ctx.save();
    ctx.filter = `blur(${Math.max(12, Math.round(dstW / 40))}px)`;
    ctx.translate(dstW / 2, dstH / 2);
    ctx.scale(1.18, 1.18);
    ctx.translate(-dstW / 2, -dstH / 2);
    cover();
    ctx.restore();
    contain();
  } else if (fill === 'bars') {
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, dstW, dstH);
    contain();
  } else {
    cover();
  }
}

/**
 * 用 WebCodecs 抓取指定时间点的画面。
 *
 * 用途：某些格式（ProRes、10-bit HEVC 等）Safari 的 <video> 打不开，
 * 预览区和帧条会全空。这条路径绕开 <video>，直接解码成图。
 *
 * 因为是顺序解码，必须从关键帧一路解到最晚的目标时间，所以只用短视频
 * （实况照片本身也就 5 秒内）。
 */
export async function grabFrames(
  info: DemuxedFile,
  times: number[],
  maxWidth = 480,
): Promise<{ bitmaps: (ImageBitmap | null)[]; error: string }> {
  const v = info.video;
  const bitmaps: (ImageBitmap | null)[] = times.map(() => null);
  if (!v.samples.length || !times.length) return { bitmaps, error: '没有样本' };

  const ts = v.timescale;
  const targets = times.map((t) => t * 1e6);
  const lastTarget = Math.max(...targets);
  const startIdx = Math.max(0, v.samples.findIndex((s) => s.isKey));

  // 帧间隔的一半多一点作为命中窗口，保证每个目标都能落到某一帧上
  const frameDurUs = (v.samples[startIdx]?.duration ?? 1) / ts * 1e6;
  const hitWindow = Math.max(20000, frameDurUs * 1.6);

  const scale = Math.min(1, maxWidth / Math.max(1, v.width));
  const cw = Math.max(2, Math.round(v.width * scale));
  const ch = Math.max(2, Math.round(v.height * scale));
  const canvas = new OffscreenCanvas(cw, ch);
  const ctx = canvas.getContext('2d', { alpha: false })!;
  ctx.imageSmoothingQuality = 'medium';

  let failure = '';
  const decoder = new VideoDecoder({
    output: (frame) => {
      try {
        const t = frame.timestamp;
        for (let i = 0; i < targets.length; i++) {
          if (bitmaps[i]) continue;
          if (Math.abs(t - targets[i]) <= hitWindow) {
            ctx.drawImage(frame as unknown as CanvasImageSource, 0, 0, cw, ch);
            // transferToImageBitmap 会清空画布，所以每次都立刻取走
            bitmaps[i] = canvas.transferToImageBitmap();
          }
        }
      } finally {
        frame.close();
      }
    },
    error: (e) => {
      failure = e instanceof Error ? e.message : String(e);
    },
  });

  try {
    decoder.configure({
      codec: v.codec,
      description: v.description.length ? v.description : undefined,
      codedWidth: v.width,
      codedHeight: v.height,
    });
  } catch (e) {
    return { bitmaps, error: `解码器拒绝 ${v.codec}: ${(e as Error).message}` };
  }

  for (let i = startIdx; i < v.samples.length; i++) {
    if (failure) break;
    if (bitmaps.every(Boolean)) break;
    const smp = v.samples[i];
    const tUs = (smp.cts / ts) * 1e6;
    if (tUs > lastTarget + hitWindow) break;

    decoder.decode(
      new EncodedVideoChunk({
        type: smp.isKey ? 'key' : 'delta',
        timestamp: Math.round(tUs),
        duration: Math.round((smp.duration / ts) * 1e6),
        data: new Uint8Array(info.data, smp.offset, smp.size),
      }),
    );
    if (decoder.decodeQueueSize > 16) await new Promise<void>((r) => setTimeout(r, 4));
  }

  try {
    await decoder.flush();
  } catch {
    /* flush 抛错一般伴随 error 回调，用 failure 判断 */
  }
  try {
    decoder.close();
  } catch {
    /* ignore */
  }

  return { bitmaps, error: failure };
}

export async function buildLivePhoto(opts: BuildOptions): Promise<BuildResult> {
  const progress = (p: number, note?: string) => opts.onProgress?.(p, note);
  const { signal } = opts;
  const state = { error: null as Error | null };

  progress(0.02, 'noteRead');
  const info: DemuxedFile = opts.demuxed ?? (await demux(opts.file));
  const video = info.video;
  if (!video.samples.length) throw new Error(t('errNoSamples'));

  const shown = displaySize(video.width, video.height, video.rotation);
  const out = targetSize(shown.width, shown.height, opts.shape, VIDEO_MAX);
  const photoSize = targetSize(shown.width, shown.height, opts.shape, PHOTO_MAX);

  const start = Math.max(0, Math.min(opts.start, Math.max(0, info.duration - 0.2)));
  const length = Math.max(0.5, Math.min(opts.length, 5, Math.max(0.5, info.duration - start)));
  const end = start + length;
  const ts = video.timescale;
  const startUs = Math.round(start * 1e6);
  const endUs = Math.round(end * 1e6);
  // 源文件的 edit list 会把首帧的显示时间往后挪，比较前先归一化
  const editStartUs = (video.editStart / ts) * 1e6;
  const displayUs = (cts: number) => (cts / ts) * 1e6 - editStartUs;

  /* ---- 取样范围：回溯到最近的关键帧 ---- */
  let firstVisible = video.samples.findIndex((s) => displayUs(s.cts) >= startUs - 1);
  if (firstVisible < 0) firstVisible = 0;
  let lastVisible = firstVisible;
  for (let i = firstVisible; i < video.samples.length; i++) {
    if (displayUs(video.samples[i].cts) <= endUs + 1) lastVisible = i;
    else break;
  }
  let decodeFrom = firstVisible;
  while (decodeFrom > 0 && !video.samples[decodeFrom].isKey) decodeFrom--;

  const clipSamples = video.samples.slice(decodeFrom, lastVisible + 1);
  if (!clipSamples.length) throw new Error(t('errNoFrames'));

  /* ---- 画布 ---- */
  const upright = new OffscreenCanvas(shown.width, shown.height);
  const uprightCtx = upright.getContext('2d', { alpha: false })!;
  uprightCtx.imageSmoothingQuality = 'high';

  const outCanvas = new OffscreenCanvas(out.width, out.height);
  const outCtx = outCanvas.getContext('2d', { alpha: false })!;
  outCtx.imageSmoothingQuality = 'high';

  const drawUpright = (frame: VideoFrame) => {
    uprightCtx.save();
    uprightCtx.fillStyle = '#000';
    uprightCtx.fillRect(0, 0, shown.width, shown.height);
    const rot = video.rotation;
    if (rot === 0) {
      uprightCtx.drawImage(frame, 0, 0, shown.width, shown.height);
    } else {
      const rw = rot === 90 || rot === 270 ? shown.height : shown.width;
      const rh = rot === 90 || rot === 270 ? shown.width : shown.height;
      uprightCtx.translate(shown.width / 2, shown.height / 2);
      uprightCtx.rotate((rot * Math.PI) / 180);
      uprightCtx.drawImage(frame, -rw / 2, -rh / 2, rw, rh);
    }
    uprightCtx.restore();
  };

  // 源帧率：取样本时长中位数推出来的值，夹在 1~120 之间防止脏数据
  const srcFps = Math.min(120, Math.max(1, Math.round(video.frameRate || 30)));
  const outFps = srcFps;

  /* ---- 能不能直接复用原始码流（零损失） ---- */
  const codecTag = video.codec.startsWith('hvc1')
    ? 'hvc1'
    : video.codec.startsWith('avc1')
      ? 'avc1'
      : null;
  // 不裁切、不缩放、源是 H.264/HEVC → 原始编码块直接搬。
  // 用「输出尺寸 == 显示尺寸」判断有没有真的裁：竖屏源选 9:16 时比例本来就对，
  // 裁切是空操作，这种情况也能直通。
  // 旋转不用重编码：把源的 display matrix 一起抄进 tkhd，播放器自己转。
  const passthrough =
    !!codecTag && out.width === shown.width && out.height === shown.height;

  /* ---- 编码器（直通时不需要） ---- */
  let config: VideoEncoderConfig | null = null;
  const chunks: EncodedVideoSample[] = [];
  let framesOut = 0;
  let avcDescription: Uint8Array | null = null;

  // 源视频轨的实际码率：样本字节数 / 时长，比容器开销量出来的准
  const srcVideoBytes = video.samples.reduce((a, s) => a + s.size, 0);
  const srcVideoSeconds = video.samples.reduce((a, s) => a + s.duration, 0) / ts;
  const srcVideoBitrate = srcVideoSeconds > 0 ? (srcVideoBytes * 8) / srcVideoSeconds : 0;

  let encoder: VideoEncoder | null = null;
  if (!passthrough) {
    config = await pickVideoConfig(
      out.width,
      out.height,
      outFps,
      srcVideoBitrate,
      video.width * video.height,
    );
    encoder = new VideoEncoder({
    output: (chunk, meta) => {
      const desc = (meta as VideoEncoderMetadata | undefined)?.decoderConfig?.description;
      if (desc && !avcDescription) avcDescription = toBytes(desc);
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      chunks.push({
        data,
        duration: Math.max(1, Math.round(((chunk.duration ?? 33333) / 1e6) * VIDEO_TIMESCALE)),
        dts: 0,
        cts: Math.round((chunk.timestamp / 1e6) * VIDEO_TIMESCALE),
        isKey: chunk.type === 'key',
      });
    },
      error: (e) => {
        state.error = e instanceof Error ? e : new Error(String(e));
      },
    });
    encoder.configure(config);
  }

  /* ---- 照片帧 ---- */
  const photoTargetUs = startUs + opts.photoOffset * 1e6;
  let bestPhotoDist = Infinity;
  let photoCanvas: OffscreenCanvas | null = null;
  // 实际选中的那一帧相对片段起点的时间（秒），写进 still-image-time
  let photoTimeSec = opts.photoOffset;

  const totalToEncode = clipSamples.filter((s) => {
    const t = displayUs(s.cts);
    return t >= startUs - 1 && t <= endUs + 1;
  }).length;

  /* ---- 解码器 ---- */
  const decoder = new VideoDecoder({
    output: (frame) => {
      try {
        const raw = frame.timestamp;
        const t = raw - editStartUs; // 归一化到"播放时间"
        if (t < startUs - 1 || t > endUs + 1) {
          frame.close();
          return;
        }
        const grabPhoto = (src: CanvasImageSource) => {
          const pc = new OffscreenCanvas(photoSize.width, photoSize.height);
          const pctx = pc.getContext('2d', { alpha: false })!;
          pctx.imageSmoothingQuality = 'high';
          paint(
            pctx,
            src,
            shown.width,
            shown.height,
            photoSize.width,
            photoSize.height,
            opts.fill,
            opts.offsetX,
            opts.offsetY,
          );
          photoCanvas = pc;
        };

        // 直通模式：只要照片，不碰画面
        if (passthrough) {
          const dist = Math.abs(t - photoTargetUs);
          if (dist < bestPhotoDist) {
            bestPhotoDist = dist;
            photoTimeSec = Math.max(0, Math.min(length, (t - startUs) / 1e6));
            if (video.rotation === 0) {
              grabPhoto(frame as unknown as CanvasImageSource);
            } else {
              // 码流是编码方向（可能侧着），照片得先摆正
              drawUpright(frame);
              grabPhoto(upright);
            }
          }
          frame.close();
          return;
        }

        drawUpright(frame);

        const dist = Math.abs(t - photoTargetUs);
        if (dist < bestPhotoDist) {
          bestPhotoDist = dist;
          photoTimeSec = Math.max(0, Math.min(length, (t - startUs) / 1e6));
          grabPhoto(upright);
        }

        paint(outCtx, upright, shown.width, shown.height, out.width, out.height, opts.fill, opts.offsetX, opts.offsetY);
        const vf = new VideoFrame(outCanvas, {
          timestamp: Math.max(0, Math.round(t - startUs)),
          duration: Math.round(frame.duration && frame.duration > 0 ? frame.duration : 33333),
        });
        frame.close();
        encoder!.encode(vf, { keyFrame: framesOut % Math.max(1, outFps) === 0 });
        vf.close();
        framesOut += 1;
        if (totalToEncode > 0) {
          progress(0.08 + 0.78 * Math.min(1, framesOut / totalToEncode), 'noteEncode');
        }
      } catch (e: any) {
        state.error = e instanceof Error ? e : new Error(String(e));
        frame.close();
      }
    },
    error: (e) => {
      state.error = e instanceof Error ? e : new Error(String(e));
    },
  });

  try {
    // 不要指定 hardwareAcceleration：VP8 只有软解，强制硬件会让 configure
    // 直接失败并关闭解码器（后续 decode 就报 closed codec）
    decoder.configure({
      codec: video.codec,
      description: video.description.length ? video.description : undefined,
      codedWidth: video.width,
      codedHeight: video.height,
    });
  } catch (e) {
    throw new Error(t('errDecodeUnsupported', { codec: video.codec }));
  }

  const closeQuietly = (c: { state: string; close(): void } | null) => {
    try {
      if (c && c.state !== 'closed') c.close();
    } catch {
      /* 已经关了就算了 */
    }
  };

  // 不管正常结束、取消还是报错，都要把解码器/编码器关掉。
  // 否则每取消一次就漏一个硬件解码实例，多试几次浏览器就分配不出新的了。
  // 排查用：记录切片参数，越界的话直接报明确错误，别让解码器吐模糊信息
  const firstSample = clipSamples[0];
  dbgSafe(
    `切片: ${clipSamples.length} 个样本 | 首个 offset=${firstSample.offset} size=${firstSample.size} key=${firstSample.isKey} | 文件 ${info.data.byteLength}B | description ${video.description.length}B | ${video.codec} ${video.width}x${video.height} | stbl: ${video.sampleCheck}`,
  );
  const overrun = clipSamples.find((x) => x.size <= 0 || x.offset + x.size > info.data.byteLength);
  if (overrun) {
    throw new Error(
      `样本越界: offset=${overrun.offset} size=${overrun.size} 文件长度=${info.data.byteLength}`,
    );
  }

  try {
    let fed = 0;
    for (const s of clipSamples) {
      if (state.error) throw state.error;
      if (signal?.aborted) throw new Error(t('errCancelled'));
      if ((decoder as { state?: string }).state === 'closed') {
        throw new Error(t('errDecoderInit', { codec: video.codec }));
      }
      await waitFor(() => decoder.decodeQueueSize < 8, signal);
      decoder.decode(
        new EncodedVideoChunk({
          type: s.isKey ? 'key' : 'delta',
          timestamp: Math.round((s.cts / ts) * 1e6),
          duration: Math.round((s.duration / ts) * 1e6),
          data: new Uint8Array(info.data, s.offset, s.size),
        }),
      );
      // 解码阶段也要给进度，4K 长片段光解码就有一两秒
      if (++fed % 8 === 0) {
        progress(0.02 + 0.06 * Math.min(1, fed / clipSamples.length), 'noteDecode');
      }
    }
    await decoder.flush();
    if (encoder) {
      await waitFor(() => encoder!.encodeQueueSize === 0, signal);
      await encoder.flush();
    }
  } finally {
    closeQuietly(decoder);
    closeQuietly(encoder);
  }

  if (state.error) throw state.error;

  /* ---- 直通：直接拿原始编码块，一个像素都不重编码 ---- */
  let videoSamples: EncodedVideoSample[];
  let videoEdit: { mediaTime: number; duration: number } | undefined;
  if (passthrough) {
    // 保持原始解码顺序（H.264 有 B 帧时 cts ≠ dts，重排会毁掉码流），
    // 只把时间轴平移到 0，并用 ctts 保留显示偏移。
    //
    // 起点如果落在关键帧之间，不能直接从那儿切：P/B 帧没有参考帧解不出来。
    // 所以从最近的关键帧开始搬，把前面那截的时长记下来，交给 edit list 跳过。
    const picked = clipSamples.filter((s) => displayUs(s.cts) <= endUs + 1);
    let leadTicks = 0;
    for (const s of picked) {
      if (displayUs(s.cts) >= startUs - 1) break;
      leadTicks += Math.max(1, Math.round((s.duration / ts) * VIDEO_TIMESCALE));
    }
    let acc = 0;
    videoSamples = picked.map((s) => {
      const duration = Math.max(1, Math.round((s.duration / ts) * VIDEO_TIMESCALE));
      const offset = Math.round(((s.cts - s.dts) / ts) * VIDEO_TIMESCALE);
      const dts = acc;
      acc += duration;
      return {
        data: new Uint8Array(info.data, s.offset, s.size),
        duration,
        dts,
        cts: Math.max(0, dts + offset),
        isKey: s.isKey,
      };
    });
    if (leadTicks > 0) videoEdit = { mediaTime: leadTicks, duration: 0 };
  } else {
    videoSamples = chunks;
    videoSamples.sort((a, b) => a.cts - b.cts);

    // Safari 的 chunk.duration 不可信（毫秒量级/空值），按微秒换算后每帧只剩 1 tick，
    // 整段时长被压成 0.1 秒 —— iOS 编辑里实况帧条几乎没有长度就是这么来的。
    // 时间戳是我们自己喂进去的微秒值，用相邻帧差值重建时长最可靠。
    const nominal = Math.max(1, Math.round(VIDEO_TIMESCALE / Math.max(1, outFps)));
    const deltas: number[] = [];
    for (let i = 1; i < videoSamples.length; i++) {
      deltas.push(videoSamples[i].cts - videoSamples[i - 1].cts);
    }
    const sane = deltas.length > 0 && deltas.every((d) => d > 1 && d <= nominal * 4);
    let cursor = 0;
    videoSamples.forEach((c, i) => {
      const dur = sane ? (deltas[i] ?? deltas[deltas.length - 1]) : nominal;
      c.duration = Math.max(1, dur);
      // 编码器输出没有 B 帧，显示顺序就是解码顺序，时间轴直接重排
      c.dts = cursor;
      c.cts = cursor;
      cursor += c.duration;
    });
    dbgSafe(
      `重编码时间轴: ${videoSamples.length} 帧 ${(cursor / VIDEO_TIMESCALE).toFixed(2)}s ` +
        `fps=${outFps} 依据=${sane ? '时间戳' : '固定帧率'}`,
    );
  }

  if (!videoSamples.length) throw new Error(t('errNoWritableFrames'));
  const totalTicks = videoSamples.reduce((a, b) => a + b.duration, 0);
  // 少于 2 帧或时长不足 0.2 秒的成片，iOS 会显示成"不会动"的实况，宁可明确报错
  if (videoSamples.length < 2 || totalTicks < Math.round(VIDEO_TIMESCALE * 0.2)) {
    throw new Error(t('errTimeline'));
  }
  if (videoEdit) videoEdit.duration = Math.max(1, totalTicks - videoEdit.mediaTime);

  /* ---- 音频：AAC 直接复用，不重编码 ---- */
  let audioPayload:
    | {
        sampleRate: number;
        channels: number;
        description: Uint8Array;
        packets: EncodedAudioPacket[];
        priming: number;
      }
    | undefined;
  const audio = info.audio;
  if (audio && audio.samples.length) {
    if (audio.codec.startsWith('mp4a') && audio.description.length) {
      // 已经是 AAC：原样搬，不重编码
      const packets: EncodedAudioPacket[] = [];
      for (const s of audio.samples) {
        const t = (s.cts / audio.timescale) * 1e6;
        if (t < startUs - 25000 || t > endUs) continue;
        packets.push({ data: new Uint8Array(info.data, s.offset, s.size), duration: 1024 });
      }
      if (packets.length > 2) {
        audioPayload = {
          sampleRate: audio.sampleRate,
          channels: audio.channels,
          description: audio.description,
          packets,
          // 只有从文件开头截取时，源文件的编码前导静音才适用
          priming: start < 0.05 ? audio.priming : 0,
        };
      }
    } else if (audio.codec === 'opus' || audio.codec === 'vorbis') {
      // WebM 常见：解成 PCM 再编 AAC，否则 iOS 不认这个音轨
      progress(0.88, 'noteAudio');
      audioPayload = (await transcodeAudioToAac(info.data, audio, startUs, endUs)) ?? undefined;
    }
  }

  /* ---- 照片 ---- */
  progress(0.9, 'notePhoto');
  const identifier = crypto.randomUUID().toUpperCase();
  const createdAt = new Date();

  // 照片优先 HEIC（和 iPhone 相机一致），编码器不支持时退回 JPEG
  const photoCanvasFinal = (photoCanvas ?? outCanvas) as OffscreenCanvas;
  const pw = photoCanvas ? photoSize.width : out.width;
  const ph = photoCanvas ? photoSize.height : out.height;

  // 缩略图统一用 JPEG：Chrome / 未安装 HEIF 扩展的浏览器渲染不了 HEIC
  const thumb = await photoCanvasFinal.convertToBlob({ type: 'image/jpeg', quality: 0.8 });

  let photo: Blob;
  let photoExt: 'HEIC' | 'JPG' = 'HEIC';
  try {
    const { imageData, hvcC } = await encodeHevcFrame(photoCanvasFinal, pw, ph);
    photo = buildHeic({
      imageData,
      hvcC,
      width: pw,
      height: ph,
      exif: buildExifTiff(identifier, createdAt),
    });
  } catch {
    const jpegBlob = await photoCanvasFinal.convertToBlob({ type: 'image/jpeg', quality: 0.98 });
    const jpeg = new Uint8Array(await jpegBlob.arrayBuffer());
    photo = new Blob([embedExifIntoJpeg(jpeg, identifier, createdAt) as BlobPart], {
      type: 'image/jpeg',
    });
    photoExt = 'JPG';
  }

  /* ---- 封装 ---- */
  progress(0.95, 'notePackage');
  const description = passthrough
    ? video.description
    : avcDescription ?? (await getAvcDescription(config!));
  const movie = buildLivePhotoMovie({
    // 直通时保持编码尺寸并把源矩阵写回去；重编时画面已转正，用显示尺寸 + 单位矩阵
    width: passthrough ? video.width : out.width,
    height: passthrough ? video.height : out.height,
    videoTimescale: VIDEO_TIMESCALE,
    codec: passthrough ? codecTag! : config!.codec.startsWith('hvc1') ? 'hvc1' : 'avc1',
    description,
    samples: videoSamples,
    audio: audioPayload,
    identifier,
    stillTime: photoTimeSec,
    createdAt,
    matrix: passthrough ? video.matrix : undefined,
    videoEdit,
  });

  progress(1, 'noteDone');
  return {
    photo,
    thumb,
    photoExt,
    movie,
    identifier,
    // 对外报显示尺寸（用户看到的画面）；编码尺寸只写进容器，不影响这里
    width: out.width,
    height: out.height,
    photoWidth: photoSize.width,
    photoHeight: photoSize.height,
    stillTime: photoTimeSec,
    frames: videoSamples.length,
    lossless: passthrough,
    // 报实际码率（字节数换算），不是编码器给的目标值
    bitrate: Math.round(
      (videoSamples.reduce((a, b) => a + b.data.length, 0) * 8) /
        Math.max(0.001, totalTicks / VIDEO_TIMESCALE),
    ),
    frameRate: outFps,
    hasSound: !!audioPayload,
    duration: totalTicks / VIDEO_TIMESCALE,
  };
}

/* ---------- 编码配置 ---------- */

/**
 * 选编码配置。
 *
 * 码率的基准是**源视频自己的码率**，不是某个绝对数值：
 * - 按像素比例换算（裁小了，需要的信息量也跟着少）
 * - 留 10% 余量，抵消重编码损失，保证不比源更糊
 * - 加地板/天花板，防止异常源把文件撑爆或压糊
 *
 * 之前按 0.5 bit/像素/帧 给，4K 会到 124 Mbps，是源的 5 倍，
 * 白占空间且画质早已在编码器效率的平缓区，没有收益。
 */
async function pickVideoConfig(
  width: number,
  height: number,
  fps: number,
  srcBitrate: number,
  srcPixels: number,
): Promise<VideoEncoderConfig> {
  const pixels = width * height;
  const scaled = srcBitrate > 0 ? srcBitrate * (pixels / Math.max(1, srcPixels)) * 1.1 : 0;
  const cap = (lower: number, upper: number) =>
    Math.round(
      Math.min(pixels * fps * upper, Math.max(pixels * fps * lower, scaled || pixels * fps * 0.12)),
    );

  // HEVC 优先（和 iPhone 相机一致，同码率画质更好）；
  // 退回 H.264 时把码率提上去补偿编码效率差距。
  const candidates: [string, number][] = [
    ['hvc1.1.6.L153.B0', cap(0.06, 0.3)],
    ['hvc1.1.6.L150.B0', cap(0.06, 0.3)],
    ['hvc1.1.6.L123.B0', cap(0.06, 0.3)],
    ['hvc1.1.6.L93.B0', cap(0.06, 0.3)],
    ['avc1.640033', cap(0.09, 0.42)],
    ['avc1.640028', cap(0.09, 0.42)],
    ['avc1.4d0028', cap(0.09, 0.42)],
    ['avc1.42e01f', cap(0.09, 0.42)],
  ];

  for (const [codec, bitrate] of candidates) {
    const isHevc = codec.startsWith('hvc1');
    const config = {
      codec,
      width,
      height,
      bitrate,
      framerate: fps,
      // 不设 latencyMode：默认就是画质优先，realtime 会明显掉画质
      ...(isHevc ? { hevc: { format: 'hevc' } } : { avc: { format: 'avc' } }),
    } as VideoEncoderConfig;
    try {
      const support = await VideoEncoder.isConfigSupported(config as any);
      if (support.supported) return config;
    } catch {
      /* 试下一个 */
    }
  }
  throw new Error(t('errNoEncoder'));
}

/** 兜底：单独跑一次极小规模的编码取 avcC */
async function getAvcDescription(config: VideoEncoderConfig) {
  let description: Uint8Array | null = null;
  const enc = new VideoEncoder({
    output: (_c, meta) => {
      const d = (meta as VideoEncoderMetadata | undefined)?.decoderConfig?.description;
      if (d && !description) description = toBytes(d);
    },
    error: () => {},
  });
  enc.configure(config);
  const canvas = new OffscreenCanvas(16, 16);
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, 16, 16);
  const f = new VideoFrame(canvas, { timestamp: 0, duration: 33333 });
  enc.encode(f, { keyFrame: true });
  f.close();
  await enc.flush();
  enc.close();
  if (description) return description;
  throw new Error(t('errNoCodecConfig'));
}

interface VideoEncoderMetadata {
  decoderConfig?: { description?: BufferSource };
}
