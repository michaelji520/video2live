/**
 * 最小 QuickTime (.mov) 封装器，专为实况照片的伴生视频设计。
 *
 * 输出结构（和 iPhone 相机写出的文件同一套）：
 *   ftyp(qt) / wide / mdat / moov
 *     mvhd
 *     trak(vide)  ← H.264/H.265 视频
 *     trak(soun)  ← AAC 音频（可选）
 *     udta/meta   ← com.apple.quicktime.content.identifier
 *
 * 其中 content.identifier 必须与照片 EXIF 里的 tag 0x0011 一致，
 * 这是 Photos 把两个文件认成一张实况照片的唯一依据。
 *
 * 注意：mdat 放在 moov 之前，所以后面追加 udta 不影响任何样本偏移。
 */

import {
  IDENTITY_MATRIX,
  ascii,
  box,
  concat,
  fixed16,
  fullBox,
  u16,
  u32,
  zeros,
} from './bytes';

export interface EncodedVideoSample {
  data: Uint8Array;
  /** 解码时长，单位为视频时间刻度 */
  duration: number;
  /** 解码时间 */
  dts: number;
  /** 显示时间 */
  cts: number;
  isKey: boolean;
}

export interface EncodedAudioPacket {
  data: Uint8Array;
  /** 通常 1024（AAC 每帧采样数） */
  duration: number;
}

export interface LivePhotoMovieInput {
  width: number;
  height: number;
  videoTimescale: number;
  codec: 'avc1' | 'hvc1';
  /** avcC / hvcC 的 box payload */
  description: Uint8Array;
  samples: EncodedVideoSample[];
  audio?: {
    sampleRate: number;
    channels: number;
    /** AudioSpecificConfig */
    description: Uint8Array;
    packets: EncodedAudioPacket[];
    /** 编码器前导静音（采样点），写进 edit list 让播放时跳过 */
    priming?: number;
  };
  identifier: string;
  /** 照片对应视频时刻（秒），写入 still-image-time */
  stillTime: number;
  createdAt: Date;
  /** 源的 display matrix：直通时原样写回，让旋转跟着码流走 */
  matrix?: number[];
  /**
   * 视频轨的 edit list：直通时若从非关键帧开始，前面必须带上参考帧，
   * 靠这条把「只解码不显示」的帧跳过去。单位都是 videoTimescale。
   */
  videoEdit?: { mediaTime: number; duration: number };
}

const MAC_EPOCH_OFFSET = 2082844800; // 1904-01-01 到 1970-01-01 的秒数
const toMacTime = (d: Date) => Math.max(0, Math.floor(d.getTime() / 1000) + MAC_EPOCH_OFFSET);

/* ---------- 时间表 ---------- */

function runLength(values: number[]): [number, number][] {
  const runs: [number, number][] = [];
  for (const v of values) {
    const last = runs[runs.length - 1];
    if (last && last[1] === v) last[0] += 1;
    else runs.push([1, v]);
  }
  return runs;
}

function sttsBox(durations: number[]) {
  const runs = runLength(durations.map((d) => Math.max(1, d)));
  return fullBox('stts', 0, 0, u32(runs.length), ...runs.map(([c, d]) => concat(u32(c), u32(d))));
}

function cttsBox(offsets: number[]) {
  if (offsets.every((o) => o === 0)) return null;
  const runs = runLength(offsets);
  return fullBox('ctts', 0, 0, u32(runs.length), ...runs.map(([c, o]) => concat(u32(c), u32(o >>> 0))));
}

function stssBox(sampleNumbers: number[]) {
  return fullBox('stss', 0, 0, u32(sampleNumbers.length), ...sampleNumbers.map(u32));
}

function stscBox(samplesPerChunk = 1) {
  // 所有样本放在同一个 chunk 里（和 iPhone 相机写出的文件一致）
  return fullBox('stsc', 0, 0, u32(1), u32(1), u32(Math.max(1, samplesPerChunk)), u32(1));
}

function stszBox(sizes: number[]) {
  return fullBox('stsz', 0, 0, u32(0), u32(sizes.length), ...sizes.map(u32));
}

function stcoBox(offsets: number[]) {
  return fullBox('stco', 0, 0, u32(offsets.length), ...offsets.map(u32));
}

/* ---------- 样本描述 ---------- */

function visualSampleEntry(type: string, width: number, height: number, extra: Uint8Array) {
  const name = ascii(type === 'hvc1' ? 'HEVC' : 'AVC Coding');
  const compressor = new Uint8Array(32);
  compressor[0] = name.length;
  compressor.set(name, 1);
  return box(
    type,
    zeros(6),
    u16(1), // data_reference_index
    u16(0),
    u16(0),
    zeros(12),
    u16(width),
    u16(height),
    u32(0x00480000), // 72 dpi
    u32(0x00480000),
    u32(0),
    u16(1), // frame_count
    compressor,
    u16(24), // depth
    u16(0xffff), // pre_defined = -1
    extra,
  );
}

function audioSampleEntry(channels: number, sampleRate: number, esds: Uint8Array) {
  // QuickTime 的 version 1 声音描述：fixed 28 字节 + 16 字节扩展，
  // 编码配置包在 wave 容器里，末尾再跟一个空 box 收尾。
  // 写成 version 0 + 裸 esds，iOS 会认不出这条音轨（能解析但不发声）。
  return box(
    'mp4a',
    zeros(6),
    u16(1), // data_reference_index
    u16(1), // version = 1
    u16(0), // revision
    u32(0), // vendor
    u16(channels),
    u16(16), // sample size
    u16(0xfffe), // compression id = -2
    u16(0), // packet size
    u32(sampleRate * 65536),
    u32(1024), // samples per packet
    u32(0), // bytes per packet
    u32(2), // bytes per frame
    u32(2), // bytes per sample
    box('wave', box('frma', ascii('mp4a')), box('mp4a', u32(0)), esds),
    u32(8),
    u32(0),
  );
}

/** MPEG-4 描述符长度（可变长，7 位一组） */
function descriptor(tag: number, payload: Uint8Array | number[]): Uint8Array {
  const len = payload.length;
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0x7f);
    n >>= 7;
  }
  for (let i = 0; i < bytes.length - 1; i++) bytes[i] |= 0x80;
  if (bytes.length === 0) bytes.push(0);
  return concat(new Uint8Array([tag]), new Uint8Array(bytes), payload instanceof Uint8Array ? payload : new Uint8Array(payload));
}

function esdsBox(asc: Uint8Array) {
  const avgBitrate = 128000;
  const dcd = descriptor(
    0x04,
    concat(
      [0x40], // AAC
      [0x15], // audio stream
      new Uint8Array([0x00, 0x18, 0x00]), // bufferSizeDB = 6144
      u32(avgBitrate),
      u32(avgBitrate),
      descriptor(0x05, asc),
    ),
  );
  const es = descriptor(0x03, concat(u16(0), [0x00], dcd, descriptor(0x06, [0x02])));
  return fullBox('esds', 0, 0, es);
}

/* ---------- 轨 metadata（still image time） ---------- */

/**
 * 实况照片的第三条轨道：一个只有 1 个样本的元数据轨，
 * 用 edit list 把这一帧定位到"照片对应的时刻"。
 * sample entry 类型是 'mebx'，里面声明 key 名。
 */
function mebxSampleEntry(): Uint8Array {
  const entries = concat(
    box('keyd', ascii('mdta'), ascii('com.apple.quicktime.still-image-time')),
    box('dtyp', u32(0), u32(65)),
  );
  // keys 的内容是「一个匿名子 box」：长度 + 索引 1，然后才是 keyd/dtyp。
  // 少了这个 4 字节的长度字段，AVFoundation 会整条轨道不认。
  const keys = box('keys', u32(entries.length + 8), u32(1), entries);
  // 只有 6 字节 reserved + data_reference_index，然后直接挂 keys
  return box('mebx', zeros(6), u16(1), keys);
}

/** 元数据样本固定 9 字节：长度(9) + 1 + 0 */
const STILL_IMAGE_SAMPLE = concat(u32(9), u32(1), new Uint8Array(1));

/** edit list：mediaTime 为 -1 表示这一段是空白 */
function elstBox(entries: [number, number][]): Uint8Array {
  return fullBox(
    'elst',
    0,
    0,
    u32(entries.length),
    ...entries.map(([duration, mediaTime]) =>
      concat(u32(duration), u32(mediaTime >>> 0), u32(0x00010000)),
    ),
  );
}

/* ---------- 轨道 ---------- */

function tkhd(
  trackId: number,
  duration: number,
  width: number,
  height: number,
  volume: number,
  created: number,
  /** 源轨道的 display matrix（9 个 16.16 定点整数），不传就用单位矩阵 */
  matrix?: number[],
) {
  const m =
    matrix && matrix.length >= 9
      ? concat(...matrix.slice(0, 9).map((v) => u32(v >>> 0)))
      : new Uint8Array(IDENTITY_MATRIX);
  return fullBox(
    'tkhd',
    0,
    3, // enabled | in movie
    u32(created),
    u32(created),
    u32(trackId),
    u32(0),
    u32(duration),
    zeros(8),
    u16(0), // layer
    u16(0), // alternate_group
    u16(volume),
    u16(0),
    m,
    fixed16(width),
    fixed16(height),
  );
}

function mdhd(timescale: number, duration: number, created: number) {
  // 0x55c4 = 'und'
  return fullBox('mdhd', 0, 0, u32(created), u32(created), u32(timescale), u32(duration), u16(0x55c4), u16(0));
}

function hdlr(type: string, name: string) {
  // QuickTime 的 handler name 是 Pascal 字符串：1 字节长度 + 内容
  const n = ascii(name);
  return fullBox('hdlr', 0, 0, u32(0), ascii(type), zeros(12), new Uint8Array([n.length]), n);
}

function dinf() {
  return box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('alis', 0, 1)));
}

export function buildLivePhotoMovie(input: LivePhotoMovieInput): Blob {
  const created = toMacTime(input.createdAt);
  const { samples } = input;
  if (!samples.length) throw new Error('没有可写入的视频帧');

  /* --- 样本排布：视频在前，音频在后，每个样本一个 chunk --- */
  const videoChunks = samples.map((s) => s.data);
  const audioPackets = input.audio?.packets ?? [];
  const audioChunks = audioPackets.map((p) => p.data);

  const ftyp = box('ftyp', ascii('qt  '), u32(0), ascii('qt  '));
  const wide = box('wide');
  const payloadStart = ftyp.length + wide.length + 8; // mdat header 之后

  let cursor = payloadStart;
  const videoOffsets: number[] = [];
  for (const c of videoChunks) {
    videoOffsets.push(cursor);
    cursor += c.length;
  }
  const audioOffsets: number[] = [];
  for (const c of audioChunks) {
    audioOffsets.push(cursor);
    cursor += c.length;
  }
  // 元数据轨的样本固定 9 字节，放在所有音视频样本之后
  const stillOffset = cursor;
  cursor += STILL_IMAGE_SAMPLE.length;
  const movieData = concat(...videoChunks, ...audioChunks, STILL_IMAGE_SAMPLE);

  const videoDuration = samples.reduce((sum, s) => sum + s.duration, 0);
  const videoTicksForMovie = Math.round((videoDuration / input.videoTimescale) * 600);
  // 有 edit list 时，movie 时间轴上的视频长度只是「播放」那一段
  const videoPlayTicks = input.videoEdit
    ? Math.round((input.videoEdit.duration / input.videoTimescale) * 600)
    : videoTicksForMovie;
  let movieTicks = videoPlayTicks;

  /* --- 视频轨 --- */
  const ctts = cttsBox(samples.map((s) => s.cts - s.dts));
  const vStbl = box(
    'stbl',
    fullBox(
      'stsd',
      0,
      0,
      u32(1),
      visualSampleEntry(
        input.codec,
        input.width,
        input.height,
        box(input.codec === 'hvc1' ? 'hvcC' : 'avcC', input.description),
      ),
    ),
    sttsBox(samples.map((s) => s.duration)),
    ...(ctts ? [ctts] : []),
    stssBox(samples.map((s, i) => (s.isKey ? i + 1 : 0)).filter(Boolean)),
    stscBox(samples.length),
    stszBox(samples.map((s) => s.data.length)),
    stcoBox([videoOffsets[0]]),
  );

  const videoTrak = box(
    'trak',
    tkhd(1, videoPlayTicks, input.width, input.height, 0, created, input.matrix),
    ...(input.videoEdit
      ? [box('edts', elstBox([[input.videoEdit.duration, input.videoEdit.mediaTime]]))]
      : []),
    box(
      'mdia',
      mdhd(input.videoTimescale, videoDuration, created),
      hdlr('vide', 'Core Media Video'),
      box(
        'minf',
        fullBox('vmhd', 0, 1, u16(0), u16(0), u16(0), u16(0)),
        hdlr('alis', 'Core Media Data Handler'),
        dinf(),
        vStbl,
      ),
    ),
  );

  /* --- 音频轨（可选） --- */
  let audioTrak: Uint8Array | null = null;
  if (input.audio && audioPackets.length) {
    const a = input.audio;
    const audioDuration = audioPackets.reduce((sum, p) => sum + p.duration, 0);
    const audioTicksForMovie = Math.round((audioDuration / a.sampleRate) * 600);
    movieTicks = Math.max(movieTicks, audioTicksForMovie);
    const aStbl = box(
      'stbl',
      fullBox('stsd', 0, 0, u32(1), audioSampleEntry(a.channels, a.sampleRate, esdsBox(a.description))),
      sttsBox(audioPackets.map((p) => p.duration)),
      stscBox(audioPackets.length),
      stszBox(audioPackets.map((p) => p.data.length)),
      stcoBox([audioOffsets[0]]),
    );
    audioTrak = box(
      'trak',
      tkhd(3, audioTicksForMovie, 0, 0, 0x0100, created),
      ...(a.priming && a.priming > 0
        ? [box('edts', elstBox([[audioTicksForMovie, a.priming]]))]
        : []),
      box(
        'mdia',
        mdhd(a.sampleRate, audioDuration, created),
        hdlr('soun', 'Core Media Audio'),
        box(
          'minf',
          fullBox('smhd', 0, 0, u16(0), u16(0)),
          hdlr('alis', 'Core Media Data Handler'),
          dinf(),
          aStbl,
        ),
      ),
    );
  }

  /* --- 元数据轨：still image time --- */
  const firstFrameDur = Math.max(1, samples[0].duration);
  const stillTicks = Math.max(
    0,
    Math.min(
      Math.max(0, videoDuration - firstFrameDur),
      Math.round(input.stillTime * input.videoTimescale),
    ),
  );
  // 前 stillTicks 是空白，之后播放这一帧 —— 照片就落在那个时刻
  const editEntries: [number, number][] = [];
  if (stillTicks > 0) editEntries.push([stillTicks, -1]);
  editEntries.push([firstFrameDur, 0]);

  const metaTrak = box(
    'trak',
    tkhd(2, stillTicks + firstFrameDur, 0, 0, 0, created),
    box('edts', elstBox(editEntries)),
    box(
      'mdia',
      mdhd(input.videoTimescale, firstFrameDur, created),
      hdlr('meta', 'Core Media Metadata'),
      box(
        'minf',
        fullBox('nmhd', 0, 0),
        hdlr('alis', 'Core Media Data Handler'),
        dinf(),
        box(
          'stbl',
          fullBox('stsd', 0, 0, u32(1), mebxSampleEntry()),
          sttsBox([firstFrameDur]),
          stscBox(),
          stszBox([STILL_IMAGE_SAMPLE.length]),
          stcoBox([stillOffset]),
        ),
      ),
    ),
  );

  /* --- 元数据：content identifier（Photos 靠它配对） --- */
  const isoDate = (() => {
    const d = input.createdAt;
    const p = (n: number) => String(n).padStart(2, '0');
    const off = -d.getTimezoneOffset();
    const sign = off >= 0 ? '+' : '-';
    const abs = Math.abs(off);
    return (
      `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T` +
      `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}` +
      `${sign}${p(Math.floor(abs / 60))}${p(abs % 60)}`
    );
  })();

  const keys: [string, string][] = [
    ['com.apple.quicktime.content.identifier', input.identifier],
    ['com.apple.quicktime.creationdate', isoDate],
  ];

  const keysBox = fullBox(
    'keys',
    0,
    0,
    u32(keys.length),
    ...keys.map(([k]) => {
      const kBytes = ascii(k);
      return concat(u32(kBytes.length + 8), ascii('mdta'), kBytes);
    }),
  );

  const dataItem = (text: string) => {
    const b = ascii(text);
    return fullBox('data', 0, 1, u32(0), b); // type 1 = UTF-8
  };

  const ilstBox = box(
    'ilst',
    ...keys.map(([, v], i) => {
      const item = dataItem(v);
      return concat(u32(item.length + 8), u32(i + 1), item);
    }),
  );

  // QuickTime 的 metadata box：没有 version/flags，直接以 hdlr 开头
  const metaBox = box(
    'meta',
    fullBox('hdlr', 0, 0, u32(0), ascii('mdta'), zeros(12), new Uint8Array(1)),
    keysBox,
    ilstBox,
  );

  const moov = box(
    'moov',
    fullBox(
      'mvhd',
      0,
      0,
      u32(created),
      u32(created),
      u32(600),
      u32(Math.max(movieTicks, 1)),
      u32(0x00010000),
      u16(0x0100),
      u16(0),
      zeros(8),
      IDENTITY_MATRIX,
      zeros(24),
      u32(audioTrak ? 4 : 3),
    ),
    videoTrak,
    metaTrak,
    ...(audioTrak ? [audioTrak] : []),
    metaBox, // iOS 就是从这里读 content identifier，不能套 udta
  );

  const mdat = concat(u32(movieData.length + 8), ascii('mdat'), movieData);
  return new Blob([ftyp as BlobPart, wide as BlobPart, mdat as BlobPart, moov as BlobPart], {
    type: 'video/quicktime',
  });
}

/** 供调试：把 Blob 转回字节 */
export async function blobToBytes(b: Blob): Promise<Uint8Array> {
  return new Uint8Array(await b.arrayBuffer());
}
