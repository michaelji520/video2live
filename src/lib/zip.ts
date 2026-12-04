/**
 * 打包成 .pvt.zip —— iPhone 通过 AirDrop 发送实况照片时的容器格式。
 * 解压后是一个 .pvt 目录，里面是照片、视频和 metadata.plist。
 */

import { zipSync } from 'fflate';

const PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>PFVideoComplementMetadataVersionKey</key>
	<string>1</string>
</dict>
</plist>
`;

const encoder = new TextEncoder();

export async function buildPvtZip(
  stem: string,
  photo: Blob,
  movie: Blob,
  photoExt: 'HEIC' | 'JPG' = 'JPG',
): Promise<Blob> {
  const dir = `${stem}.pvt/`;
  const files: Record<string, [Uint8Array, { level: 0 }]> = {
    [dir]: [new Uint8Array(0), { level: 0 }],
    [`${dir}${stem}.${photoExt}`]: [new Uint8Array(await photo.arrayBuffer()), { level: 0 }],
    [`${dir}${stem}.MOV`]: [new Uint8Array(await movie.arrayBuffer()), { level: 0 }],
    [`${dir}metadata.plist`]: [encoder.encode(PLIST), { level: 0 }],
  };
  const zipped = zipSync(files as any, { mtime: new Date() });
  return new Blob([zipped as BlobPart], { type: 'application/zip' });
}
