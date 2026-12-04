/**
 * HEIC 照片封装。
 *
 * iPhone 相机存实况照片用的是 HEIC（HEVC 帧内编码 + HEIF 容器）。
 * 浏览器只能给出 HEVC 码流，容器要自己拼：
 *
 *   ftyp(heic) / meta / mdat[ 图像数据 | Exif ]
 *
 * meta 里两个 item：
 *   1 = 主图像（hvc1），2 = Exif（通过 cdsc 关联到 1）
 * iloc 记录两者在文件里的绝对位置。
 */

import { ascii, box, concat, fullBox, u32, u8, u16, zeros } from './bytes';

export interface HeicInput {
  /** HEVC 码流（长度前缀的 NAL 单元） */
  imageData: Uint8Array;
  /** hvcC 配置 */
  hvcC: Uint8Array;
  width: number;
  height: number;
  /** TIFF 格式的 EXIF（以 MM 开头） */
  exif: Uint8Array;
}

function buildMeta(input: HeicInput, imageAt: number, exifAt: number, exifLength: number) {
  // HEIF 的 meta 是 full box（和 MOV 里那个无 version/flags 的不一样）
  return fullBox(
    'meta',
    0,
    0,
    fullBox('hdlr', 0, 0, u32(0), ascii('pict'), zeros(12), new Uint8Array(1)),
    fullBox('pitm', 0, 0, u16(1)),
    fullBox(
      'iinf',
      0,
      0,
      u16(2),
      fullBox('infe', 2, 0, u16(1), u16(0), ascii('hvc1'), new Uint8Array(1)),
      fullBox('infe', 2, 0, u16(2), u16(0), ascii('Exif'), new Uint8Array(1)),
    ),
    // iref 是 full box，里面的 cdsc 反而是普通 box；写反了总长度一样，但解析会错位
    fullBox('iref', 0, 0, box('cdsc', u16(2), u16(1), u16(1))),
    box(
      'iprp',
      box(
        'ipco',
        box('hvcC', input.hvcC),
        fullBox('ispe', 0, 0, u32(input.width), u32(input.height)),
      ),
      // 主图像关联 ipco 的 #1(hvcC, essential) 和 #2(ispe)
      fullBox('ipma', 0, 0, u32(1), u16(1), u8(2), u8(0x81), u8(0x02)),
    ),
    // offset_size=4 / length_size=4 / base_offset_size=0
    fullBox(
      'iloc',
      0,
      0,
      u8(0x44),
      u8(0x00),
      u16(2),
      u16(1),
      u16(0),
      u16(1),
      u32(imageAt),
      u32(input.imageData.length),
      u16(2),
      u16(0),
      u16(1),
      u32(exifAt),
      u32(exifLength),
    ),
  );
}

export function buildHeic(input: HeicInput): Blob {
  // Exif item：4 字节偏移(6) + "Exif\0\0" + TIFF
  const exifItem = concat(u32(6), ascii('Exif'), new Uint8Array(2), input.exif);

  const ftyp = box('ftyp', ascii('heic'), u32(0), ascii('mif1'), ascii('heic'));

  // meta 长度与偏移无关，先算一次
  const metaLength = buildMeta(input, 0, 0, exifItem.length).length;
  const imageAt = ftyp.length + metaLength + 8; // mdat header 之后
  const exifAt = imageAt + input.imageData.length;
  const meta = buildMeta(input, imageAt, exifAt, exifItem.length);

  const mdat = concat(
    u32(8 + input.imageData.length + exifItem.length),
    ascii('mdat'),
    input.imageData,
    exifItem,
  );

  return new Blob([ftyp as BlobPart, meta as BlobPart, mdat as BlobPart], { type: 'image/heic' });
}

/** 把一帧画面编码成 HEVC，返回码流和 hvcC */
export async function encodeHevcFrame(
  canvas: OffscreenCanvas,
  width: number,
  height: number,
): Promise<{ imageData: Uint8Array; hvcC: Uint8Array }> {
  let data: Uint8Array | null = null;
  let hvcC: Uint8Array | null = null;
  let failure: Error | null = null;

  const encoder = new VideoEncoder({
    output: (chunk, meta) => {
      const bytes = new Uint8Array(chunk.byteLength);
      chunk.copyTo(bytes);
      data = bytes;
      const desc = (meta as { decoderConfig?: { description?: BufferSource } } | undefined)
        ?.decoderConfig?.description;
      if (desc) {
        hvcC =
          desc instanceof ArrayBuffer
            ? new Uint8Array(desc)
            : new Uint8Array(desc.buffer as ArrayBuffer, desc.byteOffset, desc.byteLength);
      }
    },
    error: (e) => {
      failure = e instanceof Error ? e : new Error(String(e));
    },
  });

  const config = {
    codec: 'hvc1.1.6.L120.B0',
    width,
    height,
    bitrate: Math.min(160_000_000, Math.max(30_000_000, Math.round(width * height * 44))),
    framerate: 30,
    hevc: { format: 'hevc' },
  } as VideoEncoderConfig;

  const support = await VideoEncoder.isConfigSupported(config as any).catch(() => null);
  if (!support?.supported) throw new Error('浏览器不支持 HEVC 编码，无法生成 HEIC');

  encoder.configure(config as any);
  const frame = new VideoFrame(canvas, { timestamp: 0, duration: 1000 });
  encoder.encode(frame, { keyFrame: true });
  frame.close();
  await encoder.flush();
  encoder.close();

  if (failure) throw failure;
  if (!data || !hvcC) throw new Error('HEVC 单帧编码未产出数据');
  return { imageData: data, hvcC };
}
