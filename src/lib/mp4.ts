/**
 * 视频解复用：把 mp4 / mov 拆成「编码块 + 解码器配置」，交给 WebCodecs 解码。
 * 基于 mp4box.js。
 */

import MP4Box from 'mp4box';
import { demuxWebm, isWebm } from './ebml';

const { createFile, DataStream } = MP4Box;

export interface RawSample {
  offset: number;
  size: number;
  cts: number;
  dts: number;
  duration: number;
  isKey: boolean;
}

export interface TrackInfo {
  id: number;
  codec: string;
  timescale: number;
  width: number;
  height: number;
  /** 元数据里的画面旋转角（0/90/180/270） */
  rotation: number;
  description: Uint8Array;
  samples: RawSample[];
  sampleRate: number;
  channels: number;
  /** 源文件 edit list 里的起始偏移（AAC 编码器前导静音，单位=采样点） */
  priming: number;
  /** 视频轨 edit list 的起始偏移（单位=轨道时间刻度），用于把样本时间归一化 */
  editStart: number;
  /** 源帧率（按样本时长的中位数算，取整到 0.01） */
  frameRate: number;
  /** 源 tkhd 的 display matrix（9 个 16.16 定点整数），直通时原样写回 */
  matrix: number[];
  /** 样本表校验结果（排查用） */
  sampleCheck: string;
}

export interface DemuxedFile {
  data: ArrayBuffer;
  video: TrackInfo;
  audio: TrackInfo | null;
  duration: number;
}

function serializeBox(box: any): Uint8Array {
  const stream = new DataStream(undefined, 0, DataStream.BIG_ENDIAN);
  box.write(stream);
  const buf = new Uint8Array(stream.buffer);
  return buf.slice(8, box.size || buf.length); // 去掉 box header
}

/* ---------- 直接解析 box 树（mp4box 对 esds 的序列化不完整，只能自己来） ---------- */

interface BoxRef {
  type: string;
  start: number;
  size: number;
  bodyStart: number;
}

function readU64(b: Uint8Array, at: number) {
  return b[at] * 2 ** 56 + b[at + 1] * 2 ** 48 + b[at + 2] * 2 ** 40 + b[at + 3] * 2 ** 32 +
    (b[at + 4] << 24 >>> 0) + (b[at + 5] << 16) + (b[at + 6] << 8) + b[at + 7];
}

function* eachBox(data: Uint8Array, start: number, end: number): Generator<BoxRef> {
  let i = start;
  while (i + 8 <= end) {
    let size = ((data[i] << 24) | (data[i + 1] << 16) | (data[i + 2] << 8) | data[i + 3]) >>> 0;
    const type = String.fromCharCode(data[i + 4], data[i + 5], data[i + 6], data[i + 7]);
    let header = 8;
    if (size === 1) {
      size = readU64(data, i + 8);
      header = 16;
    } else if (size === 0) {
      size = end - i;
    }
    if (size < header || i + size > end) return;
    yield { type, start: i, size, bodyStart: i + header };
    i += size;
  }
}

function child(data: Uint8Array, parent: BoxRef, type: string): BoxRef | null {
  for (const b of eachBox(data, parent.bodyStart, parent.start + parent.size)) {
    if (b.type === type) return b;
  }
  return null;
}

const readU32At = (d: Uint8Array, at: number) =>
  ((d[at] << 24) | (d[at + 1] << 16) | (d[at + 2] << 8) | d[at + 3]) >>> 0;

/** 按 track_id 找 trak box */
function findTrak(data: Uint8Array, trackId: number): BoxRef | null {
  let moov: BoxRef | null = null;
  for (const b of eachBox(data, 0, data.length)) if (b.type === 'moov') { moov = b; break; }
  if (!moov) return null;
  for (const trak of eachBox(data, moov.bodyStart, moov.start + moov.size)) {
    if (trak.type !== 'trak') continue;
    const tkhd = child(data, trak, 'tkhd');
    if (tkhd && readU32At(data, tkhd.bodyStart + 12) === trackId) return trak;
  }
  return null;
}

/** 读 tkhd 里的 display matrix（9 个 16.16 定点整数） */
function readMatrix(data: Uint8Array, trackId: number): number[] {
  const trak = findTrak(data, trackId);
  if (!trak) return [];
  const tkhd = child(data, trak, 'tkhd');
  if (!tkhd) return [];
  const version = data[tkhd.bodyStart];
  // version 0: creation/modification 各 4 字节；version 1: 各 8 字节
  const at = tkhd.bodyStart + (version === 1 ? 4 + 8 + 8 : 4 + 4 + 4) + 4 + 4 + 4 + 8 + 2 + 2 + 2 + 2;
  if (at + 36 > tkhd.start + tkhd.size) return [];
  return Array.from({ length: 9 }, (_, i) => readU32At(data, at + i * 4));
}

/** 读源轨道的 edit list 起始偏移（AAC 前导静音的采样点数） */
function readEditList(data: Uint8Array, trackId: number): number {
  const trak = findTrak(data, trackId);
  if (!trak) return 0;
  const edts = child(data, trak, 'edts');
  if (!edts) return 0;
  const elst = child(data, edts, 'elst');
  if (!elst) return 0;
  const count = readU32At(data, elst.bodyStart + 4);
  if (!count) return 0;
  const mediaTime = (data[elst.bodyStart + 12] << 24) |
    (data[elst.bodyStart + 13] << 16) |
    (data[elst.bodyStart + 14] << 8) |
    data[elst.bodyStart + 15];
  return mediaTime > 0 ? mediaTime : 0;
}

/**
 * 自己从 stbl 里算样本偏移，用来校验 mp4box 给的 offset/size。
 *
 * mp4box 在个别容器上会算出越界或空样本，Safari 的解码器会直接报
 * "buffer has no frame"。这条路径不依赖它。
 */
export function inspectSamples(data: Uint8Array, trackId: number): { offset: number; size: number; isKey: boolean }[] {
  const trak = findTrak(data, trackId);
  if (!trak) return [];
  const mdia = child(data, trak, 'mdia');
  if (!mdia) return [];
  const minf = child(data, mdia, 'minf');
  if (!minf) return [];
  const stbl = child(data, minf, 'stbl');
  if (!stbl) return [];

  const stsz = child(data, stbl, 'stsz');
  const stsc = child(data, stbl, 'stsc');
  const stco = child(data, stbl, 'stco');
  const co64 = child(data, stbl, 'co64');
  const stss = child(data, stbl, 'stss');
  if (!stsz || !stsc || (!stco && !co64)) return [];

  // 样本大小
  const fixedSize = readU32At(data, stsz.bodyStart + 4);
  const count = readU32At(data, stsz.bodyStart + 8);
  const sizes: number[] = [];
  for (let i = 0; i < count; i++) {
    sizes.push(fixedSize !== 0 ? fixedSize : readU32At(data, stsz.bodyStart + 12 + i * 4));
  }

  // chunk -> 每 chunk 样本数
  const stscCount = readU32At(data, stsc.bodyStart + 4);
  const runs: { firstChunk: number; perChunk: number }[] = [];
  for (let i = 0; i < stscCount; i++) {
    const at = stsc.bodyStart + 8 + i * 12;
    runs.push({
      firstChunk: readU32At(data, at),
      perChunk: readU32At(data, at + 4),
    });
  }

  // chunk 偏移
  const chunkCount = readU32At(data, (stco ?? co64)!.bodyStart + 4);
  const chunkOffsets: number[] = [];
  for (let i = 0; i < chunkCount; i++) {
    const at = (stco ?? co64)!.bodyStart + 8 + i * (stco ? 4 : 8);
    chunkOffsets.push(stco ? readU32At(data, at) : readU32At(data, at) * 2 ** 32 + readU32At(data, at + 4));
  }

  // 关键帧表
  const keySet = new Set<number>();
  if (stss) {
    const n = readU32At(data, stss.bodyStart + 4);
    for (let i = 0; i < n; i++) keySet.add(readU32At(data, stss.bodyStart + 8 + i * 4));
  }

  // 逐 chunk 摊开
  const out: { offset: number; size: number; isKey: boolean }[] = [];
  let sampleIdx = 0;
  for (let c = 1; c <= chunkOffsets.length && sampleIdx < count; c++) {
    let per = 0;
    for (const r of runs) if (r.firstChunk <= c) per = r.perChunk;
    if (!per) continue;
    let off = chunkOffsets[c - 1];
    for (let k = 0; k < per && sampleIdx < count; k++, sampleIdx++) {
      const size = sizes[sampleIdx];
      out.push({ offset: off, size, isKey: keySet.has(sampleIdx + 1) });
      off += size;
    }
  }
  return out;
}

/** 找出某个轨道的 esds 原始 payload（含 version/flags） */
export function rawEsds(data: Uint8Array, trackId: number): Uint8Array | null {
  const trak = findTrak(data, trackId);
  if (!trak) return null;

  const mdia = child(data, trak, 'mdia');
  if (!mdia) return null;
  const minf = child(data, mdia, 'minf');
  if (!minf) return null;
  const stbl = child(data, minf, 'stbl');
  if (!stbl) return null;
  const stsd = child(data, stbl, 'stsd');
  if (!stsd) return null;

  for (const entry of eachBox(data, stsd.bodyStart + 8, stsd.start + stsd.size)) {
    if (entry.type !== 'mp4a' && entry.type !== 'enca') continue;
    // AudioSampleEntry 的基础字段 28 字节；QuickTime 的 version 1 会多出 16 字节，
    // version 2 再多 20 字节，子 box 的位置要跟着挪。
    const version = (data[entry.bodyStart + 8] << 8) | data[entry.bodyStart + 9];
    const fixed = version === 2 ? 64 : version === 1 ? 44 : 28;
    const found = findEsds(data, entry.bodyStart + fixed, entry.start + entry.size);
    if (found) return found;
  }
  return null;
}

/** esds 有时被 QuickTime 塞进 wave 容器里 */
function findEsds(data: Uint8Array, start: number, end: number): Uint8Array | null {
  for (const b of eachBox(data, start, end)) {
    if (b.type === 'esds') return data.slice(b.bodyStart, b.start + b.size);
    if (b.type === 'wave') {
      const inner = findEsds(data, b.bodyStart, b.start + b.size);
      if (inner) return inner;
    }
  }
  return null;
}

/**
 * 在 MPEG-4 描述符里找指定 tag（这里只要 DecoderSpecificInfo = 0x05）。
 * 注意 ES_Descriptor 和 DecoderConfigDescriptor 的 body 开头还有固定字段，
 * 必须先跳过去，否则会把字段当成描述符解析。
 */
function findDescriptor(data: Uint8Array, tag: number, start = 0, end = data.length): Uint8Array | null {
  let i = start;
  while (i + 2 <= end) {
    const t = data[i];
    let len = 0;
    let j = i + 1;
    for (let k = 0; k < 4 && j < end; k++) {
      const b = data[j++];
      len = (len << 7) | (b & 0x7f);
      if (!(b & 0x80)) break;
    }
    const bodyStart = j;
    const bodyEnd = Math.min(bodyStart + len, end);
    if (t === tag) return data.slice(bodyStart, bodyEnd);

    if (t === 0x03) {
      // ES_Descriptor: ES_ID(2) + flags(1) + 可选字段
      if (bodyStart + 3 > bodyEnd) return null;
      const flags = data[bodyStart + 2];
      let p = bodyStart + 3;
      if (flags & 0x80) p += 2;
      if (flags & 0x40) p += 1 + (data[p] ?? 0);
      if (flags & 0x20) p += 2;
      const inner = findDescriptor(data, tag, p, bodyEnd);
      if (inner) return inner;
    } else if (t === 0x04) {
      // DecoderConfigDescriptor: objectType(1) + streamType(1) + bufferSize(3) + max/avg bitrate(8)
      const inner = findDescriptor(data, tag, bodyStart + 13, bodyEnd);
      if (inner) return inner;
    }
    i = bodyEnd;
  }
  return null;
}

function rotationOf(trak: any): number {
  const m = trak?.tkhd?.matrix;
  if (!m || m.length < 5) return 0;
  const a = m[0] / 65536;
  const b = m[1] / 65536;
  // Display Matrix 的旋转是逆时针语义，canvas.rotate 是顺时针，所以整体取反
  const deg = Math.round((Math.atan2(b, a) * 180) / Math.PI);
  return ((deg % 360) + 360) % 360;
}

export async function demux(file: File): Promise<DemuxedFile> {
  const data = await file.arrayBuffer();
  // WebM / Matroska 走自己的 EBML 解析器
  if (isWebm(data)) return demuxWebm(data, file.name);

  const mp4 = createFile();

  const info: any = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('这个文件不是浏览器能解析的 MP4/MOV')), 20000);
    mp4.onReady = (i: any) => {
      clearTimeout(timer);
      resolve(i);
    };
    mp4.onError = (e: any) => {
      clearTimeout(timer);
      reject(new Error(typeof e === 'string' ? e : '视频解析失败'));
    };
    (data as any).fileStart = 0;
    mp4.appendBuffer(data);
    mp4.flush();
  });

  if (!info.videoTracks?.length) throw new Error('这个文件里没有视频轨道');

  let sampleFix = '';

  const buildTrack = (trackInfo: any): TrackInfo => {
    const trak = mp4.getTrackById(trackInfo.id);
    const samples: RawSample[] = (trak.samples ?? []).map((s: any) => ({
      offset: s.offset,
      size: s.size,
      cts: s.cts,
      dts: s.dts,
      duration: s.duration,
      isKey: !!s.is_sync,
    }));

    const entry = trak.mdia?.minf?.stbl?.stsd?.entries?.[0];
    let description = new Uint8Array(0);
    if (entry) {
      const cfg = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
      if (cfg) description = serializeBox(cfg);
      else {
        const esds = rawEsds(new Uint8Array(data), trackInfo.id);
        if (esds) description = findDescriptor(esds, 0x05, 4) ?? new Uint8Array(0);
      }
    }

    // 校验 mp4box 的样本偏移：个别容器上它会算出越界/空样本，
    // Safari 的解码器会直接报 "buffer has no frame"，Chrome 反而容错。
    try {
      const own = inspectSamples(new Uint8Array(data), trackInfo.id);
      if (own.length === samples.length && own.length > 0) {
        const mismatch = samples.findIndex((x, i) => x.offset !== own[i].offset || x.size !== own[i].size);
        if (mismatch >= 0) {
          for (let i = 0; i < samples.length; i++) {
            samples[i].offset = own[i].offset;
            samples[i].size = own[i].size;
          }
          sampleFix = `stbl 校验修正 ${samples.length} 个样本（首个差异 #${mismatch + 1}）`;
        } else {
          sampleFix = 'stbl 校验一致';
        }
      } else if (own.length) {
        sampleFix = `样本数不一致：mp4box ${samples.length} vs stbl ${own.length}，未替换`;
      }
    } catch (e) {
      sampleFix = 'stbl 校验失败: ' + (e as Error).message;
    }

    // 用样本时长中位数算帧率：比总数/总时长准（首尾可能有 edit list 截断）
    const durs = samples.map((x) => x.duration).filter((d) => d > 0).sort((a, b) => a - b);
    const medianDur = durs.length ? durs[durs.length >> 1] : 0;
    const frameRate =
      medianDur > 0 && trackInfo.timescale
        ? Math.round((trackInfo.timescale / medianDur) * 100) / 100
        : 30;

    return {
      id: trackInfo.id,
      codec: trackInfo.codec,
      timescale: trackInfo.timescale,
      width: trackInfo.video?.width ?? trackInfo.track_width ?? 0,
      height: trackInfo.video?.height ?? trackInfo.track_height ?? 0,
      rotation: rotationOf(trak),
      description,
      samples,
      sampleRate: trackInfo.audio?.sample_rate ?? 48000,
      channels: trackInfo.audio?.channel_count ?? 2,
      priming: readEditList(new Uint8Array(data), trackInfo.id),
      editStart: readEditList(new Uint8Array(data), trackInfo.id),
      frameRate,
      matrix: readMatrix(new Uint8Array(data), trackInfo.id),
      sampleCheck: sampleFix,
    };
  };

  return {
    data,
    video: buildTrack(info.videoTracks[0]),
    audio: info.audioTracks?.length ? buildTrack(info.audioTracks[0]) : null,
    duration: info.duration / info.timescale,
  };
}

/** 按样本表从原始文件里切片 */
export function sliceSamples(data: ArrayBuffer, samples: RawSample[]): Uint8Array[] {
  const view = new Uint8Array(data);
  return samples.map((s) => view.subarray(s.offset, s.offset + s.size));
}
