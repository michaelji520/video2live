/**
 * 最小二进制工具集：ISO-BMFF (MP4/MOV) 与 EXIF 都只需要这些。
 */

export const u8 = (n: number) => new Uint8Array([n & 0xff]);
export const u16 = (n: number) => new Uint8Array([(n >>> 8) & 0xff, n & 0xff]);
export const u32 = (n: number) =>
  new Uint8Array([(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff]);
export const u64 = (n: number) =>
  new Uint8Array([...u32(Math.floor(n / 2 ** 32)), ...u32(n >>> 0)]);
export const i16 = (n: number) => u16(n < 0 ? n + 0x10000 : n);

/** ASCII -> bytes，非 ASCII 字符按 latin1 截断（box 类型、handler 名等场景够用） */
export const ascii = (s: string) => {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
  return out;
};

export const zeros = (n: number) => new Uint8Array(n);

export function concat(...parts: (Uint8Array | number[])[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let at = 0;
  for (const p of parts) {
    out.set(p instanceof Uint8Array ? p : new Uint8Array(p), at);
    at += p.length;
  }
  return out;
}

/** 普通 box: size + type + payload */
export function box(type: string, ...payload: (Uint8Array | number[])[]): Uint8Array {
  const body = concat(...payload);
  return concat(u32(body.length + 8), ascii(type), body);
}

/** full box: size + type + version(1) + flags(3) + payload */
export function fullBox(
  type: string,
  version: number,
  flags: number,
  ...payload: (Uint8Array | number[])[]
): Uint8Array {
  return box(type, u8(version), u32(flags).subarray(1), ...payload);
}

export const boxSize = (b: Uint8Array) => b.length;

/** 16.16 定点数 */
export const fixed16 = (n: number) => u32(Math.round(n * 65536) >>> 0);
/** 8.8 定点数 */
export const fixed8 = (n: number) => u16(Math.round(n * 256));

export const IDENTITY_MATRIX = [
  ...u32(0x00010000), ...u32(0), ...u32(0),
  ...u32(0), ...u32(0x00010000), ...u32(0),
  ...u32(0), ...u32(0), ...u32(0x40000000),
];

/** 读取大端整数（解析用） */
export function readU32(b: Uint8Array, at: number) {
  return ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;
}
export function readType(b: Uint8Array, at: number) {
  return String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);
}
