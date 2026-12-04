/**
 * WebM 的音轨是 Opus / Vorbis，塞不进 MOV（iOS 不认）。
 * 这里用 WebCodecs 解成 PCM，再编成 AAC-LC 交给封装器。
 */

import type { TrackInfo } from './mp4';
import type { EncodedAudioPacket } from './mov';

export interface AacPayload {
  sampleRate: number;
  channels: number;
  description: Uint8Array;
  packets: EncodedAudioPacket[];
  priming: number;
}

export async function transcodeAudioToAac(
  data: ArrayBuffer,
  track: TrackInfo,
  startUs: number,
  endUs: number,
): Promise<AacPayload | null> {
  const codec = track.codec === 'opus' ? 'opus' : track.codec === 'vorbis' ? 'vorbis' : '';
  if (!codec) return null;

  const sampleRate = Math.round(track.sampleRate) || 48000;
  const channels = track.channels || 2;

  const config = {
    codec,
    sampleRate,
    numberOfChannels: channels,
    ...(track.description.length ? { description: track.description.slice() } : {}),
  };

  const support = await AudioDecoder.isConfigSupported(config).catch(() => null);
  if (!support?.supported) return null;

  const packets: EncodedAudioPacket[] = [];
  let asc: Uint8Array | null = null;
  let failure: Error | null = null;

  const encoder = new AudioEncoder({
    output: (chunk: any, meta: any) => {
      const desc = (meta as { decoderConfig?: { description?: BufferSource } } | undefined)
        ?.decoderConfig?.description;
      if (desc && !asc) {
        asc =
          desc instanceof ArrayBuffer
            ? new Uint8Array(desc)
            : new Uint8Array(desc.buffer as ArrayBuffer, desc.byteOffset, desc.byteLength);
      }
      const bytes = new Uint8Array(chunk.byteLength);
      chunk.copyTo(bytes);
      // AAC-LC 每帧固定 1024 采样
      packets.push({ data: bytes, duration: 1024 });
    },
    error: (e: any) => {
      failure = e instanceof Error ? e : new Error(String(e));
    },
  });
  encoder.configure({
    codec: 'mp4a.40.2',
    sampleRate,
    numberOfChannels: channels,
    bitrate: channels > 1 ? 160_000 : 96_000,
  });

  const decoder = new AudioDecoder({
    output: (audio: any) => {
      try {
        const frames = audio.numberOfFrames;
        const ch = audio.numberOfChannels;
        if (!frames || !ch) {
          audio.close();
          return;
        }
        const buf = new ArrayBuffer(frames * ch * 4);
        audio.copyTo(buf, { planeIndex: 0, format: 'f32' });
        const shifted = new AudioData({
          format: 'f32',
          sampleRate: audio.sampleRate,
          numberOfFrames: frames,
          numberOfChannels: ch,
          timestamp: Math.max(0, audio.timestamp - startUs),
          data: buf,
        });
        audio.close();
        encoder.encode(shifted);
        shifted.close();
      } catch (e) {
        failure = e instanceof Error ? e : new Error(String(e));
        audio.close();
      }
    },
    error: (e: any) => {
      failure = e instanceof Error ? e : new Error(String(e));
    },
  });
  decoder.configure(config);

  const { samples } = track;
  for (const s of samples) {
    if (failure) break;
    const t = (s.cts / track.timescale) * 1e6;
    if (t < startUs - 40000 || t > endUs) continue;
    if (decoder.decodeQueueSize > 24) {
      await new Promise((r) => setTimeout(r, 4));
    }
    decoder.decode(
      new EncodedAudioChunk({
        type: 'key',
        timestamp: Math.round(t),
        duration: Math.round((s.duration / track.timescale) * 1e6),
        data: new Uint8Array(data, s.offset, s.size),
      }),
    );
  }

  await decoder.flush().catch(() => undefined);
  decoder.close();
  await encoder.flush().catch(() => undefined);
  encoder.close();

  if (failure || !packets.length || !asc) return null;

  return {
    sampleRate,
    channels,
    description: asc,
    packets,
    // AAC 编码器有前导延迟，交给 edit list 跳过
    priming: 2112,
  };
}
