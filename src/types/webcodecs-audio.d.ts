// TypeScript 5.6 的 lib.dom 里只有 WebCodecs 的视频部分，音频这几个补最小声明。
declare const AudioDecoder: {
  new (init: {
    output: (data: any) => void;
    error: (e: DOMException) => void;
  }): {
    configure(config: any): void;
    decode(chunk: EncodedAudioChunk): void;
    flush(): Promise<void>;
    close(): void;
    readonly decodeQueueSize: number;
  };
  isConfigSupported(config: any): Promise<{ supported?: boolean }>;
};

declare const AudioEncoder: {
  new (init: {
    output: (chunk: any, meta?: any) => void;
    error: (e: DOMException) => void;
  }): {
    configure(config: any): void;
    encode(data: any): void;
    flush(): Promise<void>;
    close(): void;
  };
};

declare const AudioData: {
  new (init: {
    format: string;
    sampleRate: number;
    numberOfFrames: number;
    numberOfChannels: number;
    timestamp: number;
    data: ArrayBuffer;
  }): any;
};

type AudioDecoderConfig = any;

declare const EncodedAudioChunk: {
  new (init: {
    type: 'key' | 'delta';
    timestamp: number;
    duration?: number;
    data: BufferSource;
  }): any;
};
