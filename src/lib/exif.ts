/**
 * 给 JPEG 写入 Apple 的 Live Photo 元数据。
 *
 * 实况照片的静态图必须在 EXIF MakerNote 里带 tag 0x0011（Asset Identifier），
 * 且与 MOV 里的 com.apple.quicktime.content.identifier 完全一致，
 * Photos 才会把两个文件合成一张实况照片。
 *
 * Apple 自己写的 MakerNote 结构：
 *   "Apple iOS\0" | 00 00 01 | "MM" | IFD(2 entries)
 * 其中 IFD 内的偏移是相对 MakerNote 起点计算的（Apple 的特殊约定）。
 */

import { ascii, concat, u16, u32 } from './bytes';

const TIFF_ASCII = 2;
const TIFF_LONG = 4;
const TIFF_UNDEFINED = 7;
const TIFF_SLONG = 9;

interface IfdEntry {
  tag: number;
  type: number;
  count: number;
  /** 内联值（<= 4 字节）或数据区内容 */
  value: Uint8Array;
}

/** 序列化 IFD；start 为该 IFD 在基准坐标系中的位置，数据区紧随其后 */
function serializeIfd(entries: IfdEntry[], start: number): Uint8Array {
  const headLen = 2 + entries.length * 12 + 4;
  const head = new Uint8Array(headLen);
  const view = new DataView(head.buffer);
  view.setUint16(0, entries.length);

  const chunks: Uint8Array[] = [];
  let dataCursor = start + headLen;

  entries.forEach((e, i) => {
    const at = 2 + i * 12;
    view.setUint16(at, e.tag);
    view.setUint16(at + 2, e.type);
    view.setUint32(at + 4, e.count);
    if (e.value.length <= 4) {
      head.set(e.value, at + 8);
    } else {
      view.setUint32(at + 8, dataCursor);
      chunks.push(e.value);
      dataCursor += e.value.length;
      if (dataCursor % 2 === 1) {
        chunks.push(new Uint8Array(1));
        dataCursor += 1;
      }
    }
  });
  view.setUint32(headLen - 4, 0); // next IFD
  return concat(head, ...chunks);
}

/** Apple MakerNote：tag 0x0011 里放 content identifier */
export function buildAppleMakerNote(identifier: string): Uint8Array {
  const idBytes = concat(ascii(identifier), new Uint8Array(1));
  // 头固定 14 字节："Apple iOS" + 00 00 01 + "MM"。
  // "Apple iOS" 后面不能再补 \0：多一个字节会让后面所有 IFD 偏移错位，
  // Apple 的解析器会直接放弃整段 MakerNote。
  const header = concat(ascii('Apple iOS'), [0, 0, 1], ascii('MM'));
  const ifd = serializeIfd(
    [
      { tag: 0x0001, type: TIFF_SLONG, count: 1, value: u32(14) },
      { tag: 0x0011, type: TIFF_ASCII, count: idBytes.length, value: idBytes },
    ],
    header.length,
  );
  return concat(header, ifd);
}

export function buildExifTiff(identifier: string, date: Date): Uint8Array {
  const pad = (n: number) => String(n).padStart(2, '0');
  const make = concat(ascii('Apple'), new Uint8Array(1));
  const software = concat(ascii('Video to Live Photo'), new Uint8Array(1));
  const dateStr = concat(
    ascii(
      `${date.getFullYear()}:${pad(date.getMonth() + 1)}:${pad(date.getDate())} ` +
        `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`,
    ),
    new Uint8Array(1),
  );
  const makerNote = buildAppleMakerNote(identifier);

  // IFD0 放在 TIFF 头之后（偏移 8），先占位 ExifIFD 指针
  const ifd0 = serializeIfd(
    [
      { tag: 0x010f, type: TIFF_ASCII, count: make.length, value: make },
      { tag: 0x0131, type: TIFF_ASCII, count: software.length, value: software },
      { tag: 0x0132, type: TIFF_ASCII, count: dateStr.length, value: dateStr },
      { tag: 0x8769, type: TIFF_LONG, count: 1, value: u32(0) },
    ],
    8,
  );

  const exifIfdAt = 8 + ifd0.length;
  new DataView(ifd0.buffer, ifd0.byteOffset, ifd0.byteLength).setUint32(2 + 3 * 12 + 8, exifIfdAt);

  const exifIfd = serializeIfd(
    [{ tag: 0x927c, type: TIFF_UNDEFINED, count: makerNote.length, value: makerNote }],
    exifIfdAt,
  );

  return concat(ascii('MM'), u16(0x002a), u32(8), ifd0, exifIfd);
}

/** 把 EXIF 作为 APP1 插到 SOI 之后 */
export function embedExifIntoJpeg(
  jpeg: Uint8Array,
  identifier: string,
  date = new Date(),
): Uint8Array {
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw new Error('不是有效的 JPEG');
  const payload = concat(ascii('Exif'), new Uint8Array(2), buildExifTiff(identifier, date));
  const segLen = payload.length + 2;
  if (segLen > 0xffff) throw new Error('EXIF 数据过大');
  const app1 = concat(new Uint8Array([0xff, 0xe1]), u16(segLen), payload);

  let rest: Uint8Array = jpeg.subarray(2);
  if (rest[0] === 0xff && rest[1] === 0xe1) {
    const len = (rest[2] << 8) | rest[3];
    if (String.fromCharCode(...rest.subarray(4, 8)) === 'Exif') rest = rest.subarray(2 + len);
  }
  return concat(jpeg.subarray(0, 2), app1, rest);
}
