/**
 * WebM / Matroska 解复用。
 *
 * 只解析实况照片需要的那部分：Tracks 拿到编码参数，Cluster 里的
 * SimpleBlock / BlockGroup 拿到每一帧的字节范围和时间戳。
 * 不依赖任何 wasm，纯 JS。
 */

import type { DemuxedFile, RawSample, TrackInfo } from './mp4';

/* ---------- EBML 基础 ---------- */

const ID = {
  EBML: 0x1a45dfa3,
  Segment: 0x18538067,
  Info: 0x1549a966,
  TimestampScale: 0x2ad7b1,
  Duration: 0x4489,
  Tracks: 0x1654ae6b,
  TrackEntry: 0xae,
  TrackNumber: 0xd7,
  TrackType: 0x83,
  CodecID: 0x86,
  CodecPrivate: 0x63a2,
  DefaultDuration: 0x23e383,
  Video: 0xe0,
  PixelWidth: 0xb0,
  PixelHeight: 0xba,
  Audio: 0xe1,
  SamplingFrequency: 0xb5,
  Channels: 0x9f,
  Cluster: 0x1f43b675,
  Timestamp: 0xe7,
  SimpleBlock: 0xa3,
  BlockGroup: 0xa0,
  Block: 0xa1,
} as const;

interface Elem {
  id: number;
  start: number;
  dataStart: number;
  end: number;
}

/** 读 EBML 变长整数；keepMarker=true 时保留标记位（用于 ID） */
function vint(d: Uint8Array, pos: number, keepMarker: boolean): { value: number; length: number } {
  const first = d[pos];
  if (first === undefined) return { value: -1, length: 0 };
  let mask = 0x80;
  let length = 1;
  while (length <= 8 && !(first & mask)) {
    mask >>= 1;
    length++;
  }
  if (length > 8) return { value: -1, length: 0 };
  let value = keepMarker ? first : first & (mask - 1);
  for (let i = 1; i < length; i++) value = value * 256 + (d[pos + i] ?? 0);
  return { value, length };
}

function readId(d: Uint8Array, pos: number) {
  const { value, length } = vint(d, pos, true);
  return { id: value, length };
}

function readSize(d: Uint8Array, pos: number) {
  const { value, length } = vint(d, pos, false);
  // 全 1 表示未知长度
  const unknown = length > 0 && value === Math.pow(2, 7 * length) - 1;
  return { size: unknown ? -1 : value, length };
}

function* children(d: Uint8Array, start: number, end: number): Generator<Elem> {
  let pos = start;
  while (pos < end) {
    const { id, length: idLen } = readId(d, pos);
    if (idLen === 0) return;
    const { size, length: sizeLen } = readSize(d, pos + idLen);
    if (sizeLen === 0) return;
    const dataStart = pos + idLen + sizeLen;
    // 未知长度（Segment / Cluster 常见）：吃到父级末尾
    const realEnd = size < 0 ? end : Math.min(dataStart + size, end);
    yield { id, start: pos, dataStart, end: realEnd };
    pos = realEnd;
  }
}

function findEl(d: Uint8Array, start: number, end: number, id: number): Elem | null {
  for (const el of children(d, start, end)) if (el.id === id) return el;
  return null;
}

function uint(d: Uint8Array, el: Elem) {
  let v = 0;
  for (let i = el.dataStart; i < el.end; i++) v = v * 256 + d[i];
  return v;
}

function float(d: Uint8Array, el: Elem) {
  const len = el.end - el.dataStart;
  const view = new DataView(d.buffer, d.byteOffset + el.dataStart, len);
  if (len === 4) return view.getFloat32(0);
  if (len === 8) return view.getFloat64(0);
  return 0;
}

function str(d: Uint8Array, el: Elem) {
  return new TextDecoder().decode(d.subarray(el.dataStart, el.end)).replace(/\0+$/, '');
}

/* ---------- 编码映射 ---------- */

/** 从 VP9 关键帧的未压缩头里读 profile 和位深，拼出 WebCodecs 要的 codec string */
function vp9CodecString(d: Uint8Array, offset: number): string {
  let profile = 0;
  let depth = 8;
  try {
    // 跳过可能的 NAL 前缀
    let p = offset;
    if (d[p] === 0 && d[p + 1] === 0 && d[p + 2] === 0 && d[p + 3] === 1) p += 4;
    else if (d[p] === 0 && d[p + 1] === 0 && d[p + 2] === 1) p += 3;
    const b0 = d[p];
    if ((b0 & 0xc0) === 0x80) {
      profile = ((b0 >> 4) & 1) | (((b0 >> 5) & 1) << 1);
      if (profile === 3) depth = 12;
      else if (profile >= 2) {
        // 再读一位 color_config 里的 bit_depth
        const bits = ((d[p] << 8) | d[p + 1]) >>> 0;
        depth = 8;
        // 保守处理：profile 2/3 常见 10/12bit，这里按 10 处理
        depth = profile === 2 ? 10 : 12;
        void bits;
      }
    }
  } catch {
    /* 用默认值 */
  }
  return `vp09.0${profile}.10.0${depth}`;
}

const AV1_DEFAULT = 'av01.0.04M.08';

function codecOf(codecId: string, d: Uint8Array, firstKeyOffset: number) {
  switch (codecId) {
    case 'V_VP8':
      return 'vp8';
    case 'V_VP9':
      return vp9CodecString(d, firstKeyOffset);
    case 'V_AV1':
      return AV1_DEFAULT;
    default:
      if (codecId.startsWith('V_')) return codecId.slice(2).toLowerCase();
      return '';
  }
}

/* ---------- lacing 拆分 ---------- */

/** 返回每一帧在文件里的 [offset, size] */
function splitBlock(d: Uint8Array, el: Elem): { offsets: number[]; sizes: number[]; keyframe: boolean; trackNumber: number; relTs: number } | null {
  let p = el.dataStart;
  const tn = vint(d, p, false);
  if (tn.length === 0) return null;
  p += tn.length;
  if (p + 3 > el.end) return null;
  const relTs = (d[p] << 8) | d[p + 1];
  const signedTs = relTs & 0x8000 ? relTs - 0x10000 : relTs;
  const flags = d[p + 2];
  p += 3;

  const lacing = (flags >> 1) & 0x03;
  const keyframe = (flags & 0x80) !== 0;

  if (lacing === 0) {
    return { offsets: [p], sizes: [el.end - p], keyframe, trackNumber: tn.value, relTs: signedTs };
  }

  // 有 lacing：先读 1 字节的帧数-1
  if (p >= el.end) return null;
  const count = d[p] + 1;
  p += 1;
  const sizes: number[] = [];

  if (lacing === 2) {
    // 固定长度
    const total = el.end - p;
    const each = Math.floor(total / count);
    for (let i = 0; i < count; i++) sizes.push(each);
  } else if (lacing === 1) {
    // Xiph：第一个用 1 字节标记，后续用累加
    let headerSize = 0;
    for (let i = 0; i < count - 1; i++) {
      let s = 0;
      let b: number;
      do {
        b = d[p + headerSize];
        headerSize++;
        s += b;
      } while (b === 255);
      sizes.push(s);
    }
    const known = sizes.reduce((a, b) => a + b, 0);
    sizes.push(el.end - p - headerSize - known);
    p += headerSize;
  } else {
    // EBML lacing
    const first = vint(d, p, false);
    const firstSize = first.value;
    let headerSize = first.length;
    sizes.push(firstSize);
    let prev = firstSize;
    for (let i = 1; i < count - 1; i++) {
      const diff = vint(d, p + headerSize, true);
      const signed = diff.value - (Math.pow(2, 7 * diff.length - 1) - 1);
      prev += signed;
      sizes.push(prev);
      headerSize += diff.length;
    }
    const known = sizes.reduce((a, b) => a + b, 0);
    sizes.push(el.end - p - headerSize - known);
    p += headerSize;
  }

  const offsets: number[] = [];
  let cursor = p;
  for (const s of sizes) {
    offsets.push(cursor);
    cursor += s;
  }
  return { offsets, sizes, keyframe, trackNumber: tn.value, relTs: signedTs };
}

/* ---------- 主流程 ---------- */

export function isWebm(data: ArrayBuffer): boolean {
  const b = new Uint8Array(data, 0, Math.min(4, data.byteLength));
  return b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3;
}

interface RawTrack {
  number: number;
  type: number;
  codecId: string;
  codecPrivate: Uint8Array;
  defaultDurationNs: number;
  width: number;
  height: number;
  sampleRate: number;
  channels: number;
}

export function demuxWebm(data: ArrayBuffer, name: string): DemuxedFile {
  const d = new Uint8Array(data);

  // EBML header 之后的 Segment
  const ebml = findEl(d, 0, d.length, ID.EBML);
  if (!ebml) throw new Error('不是有效的 WebM 文件');
  const segment = findEl(d, ebml.end, d.length, ID.Segment);
  if (!segment) throw new Error('WebM 里找不到 Segment');

  const info = findEl(d, segment.dataStart, segment.end, ID.Info);
  const tsScaleEl = info ? findEl(d, info.dataStart, info.end, ID.TimestampScale) : null;
  const tsScale = tsScaleEl ? uint(d, tsScaleEl) : 1_000_000; // ns
  const durEl = info ? findEl(d, info.dataStart, info.end, ID.Duration) : null;
  const duration = durEl ? (float(d, durEl) * tsScale) / 1e9 : 0;

  // 轨道
  const tracksEl = findEl(d, segment.dataStart, segment.end, ID.Tracks);
  if (!tracksEl) throw new Error('WebM 里没有轨道信息');

  const tracks: RawTrack[] = [];
  for (const te of children(d, tracksEl.dataStart, tracksEl.end)) {
    if (te.id !== ID.TrackEntry) continue;
    const t: RawTrack = {
      number: 0, type: 0, codecId: '', codecPrivate: new Uint8Array(0),
      defaultDurationNs: 0, width: 0, height: 0, sampleRate: 48000, channels: 2,
    };
    for (const sub of children(d, te.dataStart, te.end)) {
      switch (sub.id) {
        case ID.TrackNumber: t.number = uint(d, sub); break;
        case ID.TrackType: t.type = uint(d, sub); break;
        case ID.CodecID: t.codecId = str(d, sub); break;
        case ID.CodecPrivate: t.codecPrivate = d.slice(sub.dataStart, sub.end); break;
        case ID.DefaultDuration: t.defaultDurationNs = uint(d, sub); break;
        case ID.Video: {
          const w = findEl(d, sub.dataStart, sub.end, ID.PixelWidth);
          const h = findEl(d, sub.dataStart, sub.end, ID.PixelHeight);
          if (w) t.width = uint(d, w);
          if (h) t.height = uint(d, h);
          break;
        }
        case ID.Audio: {
          const sr = findEl(d, sub.dataStart, sub.end, ID.SamplingFrequency);
          const ch = findEl(d, sub.dataStart, sub.end, ID.Channels);
          if (sr) t.sampleRate = float(d, sr) || 48000;
          if (ch) t.channels = uint(d, ch);
          break;
        }
        default: break;
      }
    }
    tracks.push(t);
  }

  const videoTrack = tracks.find((t) => t.type === 1);
  if (!videoTrack) throw new Error('WebM 里没有视频轨道');

  // 扫 Cluster，收集样本
  const buckets = new Map<number, RawSample[]>();
  for (const t of tracks) buckets.set(t.number, []);

  let lastKeyOffset = -1;

  for (const cluster of children(d, segment.dataStart, segment.end)) {
    if (cluster.id !== ID.Cluster) continue;
    const ctsEl = findEl(d, cluster.dataStart, cluster.end, ID.Timestamp);
    const clusterTs = ctsEl ? uint(d, ctsEl) : 0;

    for (const block of children(d, cluster.dataStart, cluster.end)) {
      let target: Elem | null = null;
      let forcedKey: boolean | null = null;
      if (block.id === ID.SimpleBlock) target = block;
      else if (block.id === ID.BlockGroup) {
        target = findEl(d, block.dataStart, block.end, ID.Block);
        // BlockGroup 没有 keyframe 标志，没有 ReferenceBlock 就是关键帧
        forcedKey = !findEl(d, block.dataStart, block.end, 0xfb);
      }
      if (!target) continue;

      const parsed = splitBlock(d, target);
      if (!parsed) continue;
      const list = buckets.get(parsed.trackNumber);
      if (!list) continue;

      const isKey = forcedKey ?? parsed.keyframe;
      const tsMs = clusterTs + parsed.relTs;
      const tsNs = tsMs * tsScale;

      parsed.offsets.forEach((off, i) => {
        const size = parsed.sizes[i];
        if (size <= 0) return;
        list.push({
          offset: off,
          size,
          cts: Math.round(tsNs / 1000), // 用微秒做统一时间刻度
          dts: Math.round(tsNs / 1000),
          duration: 0,
          isKey: isKey && i === 0,
        });
        if (isKey && i === 0 && parsed.trackNumber === videoTrack.number && lastKeyOffset < 0) {
          lastKeyOffset = off;
        }
      });
    }
  }

  const toTrack = (t: RawTrack): TrackInfo => {
    const samples = (buckets.get(t.number) ?? []).sort((a, b) => a.cts - b.cts);
    // 用相邻时间差补 duration，最后一帧用默认帧时长
    const fallback = t.defaultDurationNs ? Math.round(t.defaultDurationNs / 1000) : 33333;
    for (let i = 0; i < samples.length; i++) {
      const next = samples[i + 1];
      samples[i].duration = next ? Math.max(1, next.cts - samples[i].cts) : fallback;
    }
    const isVideo = t.type === 1;
    const durs = samples.map((x) => x.duration).filter((d) => d > 0).sort((a, b) => a - b);
    const medianUs = durs.length ? durs[durs.length >> 1] : 33333;
    return {
      id: t.number,
      codec: isVideo ? codecOf(t.codecId, d, lastKeyOffset < 0 ? 0 : lastKeyOffset) : t.codecId === 'A_OPUS' ? 'opus' : t.codecId === 'A_VORBIS' ? 'vorbis' : '',
      // WebM 的时间刻度直接用微秒，后面统一按 1e6 处理
      timescale: 1_000_000,
      width: t.width,
      height: t.height,
      rotation: 0,
      description: t.codecPrivate,
      samples,
      sampleRate: t.sampleRate,
      channels: t.channels,
      priming: 0,
      editStart: 0,
      frameRate: Math.round((1_000_000 / medianUs) * 100) / 100,
      matrix: [],
      sampleCheck: 'WebM 不走 stbl',
    };
  };

  const audioTrack = tracks.find((t) => t.type === 2);
  const video = toTrack(videoTrack);
  if (!video.samples.length) throw new Error(`这个 WebM（${name}）里没有可用的视频帧`);

  return {
    data,
    video,
    audio: audioTrack ? toTrack(audioTrack) : null,
    duration: duration || video.samples[video.samples.length - 1].cts / 1e6,
  };
}
