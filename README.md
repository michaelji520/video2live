# Video2Live

把 MP4 / MOV / WebM 视频转成 iPhone 的**实况照片**（Live Photo）。全程在浏览器里完成，视频不上传，不依赖 ffmpeg.wasm。

在线试用：<https://video-to-live-photo-97398.app.workbuddy.host/?sharecode=4VMC4LY3IQ>

## 它是怎么工作的

实况照片本质上是一段视频加一张照片，两个文件靠同一个 UUID 配对：

- 照片：JPEG/HEIC 的 EXIF → Apple MakerNote → tag `0x0011`
- 视频：MOV 的 `moov/meta` 里 `com.apple.quicktime.content.identifier`

iOS 的「照片」App 只认这个标识。两边对上了，长按会动；对不上，就是一张静态图加一段视频。

本项目从零实现了下面这几层：

| 层 | 实现 |
|---|---|
| 解复用 | `mp4box` 读 MP4/MOV；WebM 用自写的 EBML 解析器（`src/lib/ebml.ts`） |
| 解码 | WebCodecs `VideoDecoder`，支持 H.264 / HEVC / VP8 / VP9 / AV1 |
| 画面处理 | `OffscreenCanvas` 完成旋转、裁剪、模糊底、黑边 |
| 编码 | WebCodecs `VideoEncoder`，优先 HEVC，回退 H.264 |
| 封装 | 自写 ISO-BMFF / QuickTime muxer（`src/lib/mov.ts`） |
| 照片 | 自写 HEIF 容器（`src/lib/heic.ts`）+ EXIF 注入（`src/lib/exif.ts`） |
| 打包 | `fflate` 生成 `.pvt.zip` |

### 产出的文件长这样

```
名字_A1B2C3D4.pvt/
├── 名字_A1B2C3D4.HEIC    HEVC 帧内编码，带 AssetIdentifier
├── 名字_A1B2C3D4.MOV     H.264/HEVC + AAC，三条轨道
└── metadata.plist
```

MOV 里有三条轨道，和 iPhone 相机写出的一致：

```
video  画面
meta   still-image-time（9 字节样本 + edit list 定位）
soun   声音
```

## 画质策略

**能直通就直通，一帧不重编码。**

当输出尺寸等于源画面尺寸（选「原尺寸」，或竖屏源选 9:16 这类比例本来就对的），且源是 H.264 / HEVC 时，原始编码块直接搬进新容器：

- 码流与源文件**逐字节相同**（4K 进 4K 出，60fps 进 60fps 出）
- 旋转不重编码：把源的 display matrix 抄进 `tkhd`，播放器自己转
- 起点若不在关键帧上，从最近的关键帧开始搬，用视频轨的 edit list 跳过前导帧

真正需要裁切（横屏裁 9:16、任何裁 1:1）或源是 VP9 / AV1 时才会重编码，目标码率以源码率为基准按像素比例换算，留 10% 余量。

## 本地运行

```bash
npm install
npm run dev      # http://localhost:5199
npm run build    # 产物在 dist/
```

浏览器要求：Chrome / Edge 94+ 或 Safari 16.4+（需要 WebCodecs）。必须是安全上下文（HTTPS 或 localhost），`file://` 直接打开不行。

## 已知限制

- **HEIC 编码依赖硬件的 HEVC 编码器**。没有的话照片会退回 JPG，视频退回 H.264——功能可用，但不是相机同款格式。
- **10-bit / HDR 源重编码会降到 8-bit**（canvas 只有 8 位通道）。直通路径不受影响。
- **裁切后必然重编码**，无法做到码流级无损。这是改画面的代价，不接受就无法改比例。
- **不支持 iPhone 未验证的部分**：格式按规范与开源实现写成，但最终能否长按播放只能在真机上确认。

## 目录

```
src/
├── main.ts            UI 与交互
├── style.css
├── lib/
│   ├── mp4.ts         解复用 + 时间轴归一化
│   ├── ebml.ts        WebM / MKV 解析
│   ├── mov.ts         QuickTime muxer
│   ├── heic.ts        HEIF 封装 + HEVC 帧编码
│   ├── exif.ts        EXIF / Apple MakerNote 注入
│   ├── livephoto.ts   主流程：解码 → 变换 → 编码 → 封装
│   ├── audio.ts       Opus / Vorbis 转 AAC
│   ├── zip.ts         .pvt 打包
│   └── bytes.ts       二进制工具
└── types/             缺失的 WebCodecs 类型声明
```

## License

Apache-2.0
