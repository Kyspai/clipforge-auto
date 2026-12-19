import fs from 'node:fs';
import path from 'node:path';
import { CropMode, VideoProbeInfo, WebcamRegion } from '../types.js';
import { escapeFfmpegFilterPath, runProcess, TimeSegment } from '../utils/ffmpeg.js';

function resolveWebcamRect(
  probe: VideoProbeInfo,
  webcam: WebcamRegion
): { x: number; y: number; w: number; h: number } {
  const { width, height } = probe;

  const presets: Record<string, { x: number; y: number; width: number; height: number }> = {
    'bottom-left': { x: 0.0, y: 0.65, width: 0.28, height: 0.35 },
    'bottom-right': { x: 0.72, y: 0.65, width: 0.28, height: 0.35 },
    'top-left': { x: 0.0, y: 0.0, width: 0.28, height: 0.35 },
    'top-right': { x: 0.72, y: 0.0, width: 0.28, height: 0.35 },
  };

  const norm =
    webcam.preset === 'custom'
      ? webcam
      : presets[webcam.preset] || presets['bottom-left'];

  const w = Math.max(64, Math.min(width, Math.round(width * norm.width)));
  const h = Math.max(64, Math.min(height, Math.round(height * norm.height)));
  const x = Math.max(0, Math.min(width - w, Math.round(width * norm.x)));
  const y = Math.max(0, Math.min(height - h, Math.round(height * norm.y)));

  return {
    x: x - (x % 2),
    y: y - (y % 2),
    w: w - (w % 2),
    h: h - (h % 2),
  };
}

/**
 * Builds an FFmpeg dynamic punch-in (1.12x zoom) filter expression triggered
 * during the clip's top hype/laugh audio peak windows.
 */
function buildPunchInFilter(punchWindows: TimeSegment[]): string {
  if (!punchWindows || punchWindows.length === 0) return '';
  const cond = punchWindows
    .slice(0, 3)
    .map((w) => `between(t,${w.start.toFixed(2)},${w.end.toFixed(2)})`)
    .join('+');
  // Scale to 112% (1210x2150), then dynamically crop 1080x1920 centered when peak hits, or scale back cleanly
  // Using crop with dynamic w/h + scale=1080:1920 works smoothly at 30fps without zoompan jitter!
  return `,crop=w='if(gt(${cond},0),iw/1.12,iw)':h='if(gt(${cond},0),ih/1.12,ih)':x='(iw-ow)/2':y='(ih-oh)/2',scale=1080:1920`;
}

export interface RenderClipParams {
  sourcePath: string;
  outputPath: string;
  startSec: number;
  endSec: number;
  probe: VideoProbeInfo;
  cropMode: CropMode;
  webcamRegion: WebcamRegion;
  assSubtitlePath?: string;
  /** Optional active speech segments for automatic jump-cut silence removal */
  jumpCutSegments?: TimeSegment[];
  /** Optional hype/laugh peak windows (on the final timeline) for 1.12x punch-in zoom */
  punchWindows?: TimeSegment[];
  /** Optional normalized 0..1 horizontal center X for center-mode face framing */
  subjectCenterX?: number;
}

/**
 * Renders a vertical 1080x1920 (9:16) gaming clip using FFmpeg with:
 * - Smart 9:16 framing (split / blur / center)
 * - Automatic Jump-Cut silence trimming (optional)
 * - Dynamic 1.12x Punch-In zoom on hype/laugh peaks (optional)
 * - Word-by-word non-overlapping karaoke ASS subtitles
 */
export async function renderVerticalClip(params: RenderClipParams): Promise<string> {
  const {
    sourcePath,
    outputPath,
    startSec,
    endSec,
    probe,
    cropMode,
    webcamRegion,
    assSubtitlePath,
    jumpCutSegments,
    punchWindows,
    subjectCenterX,
  } = params;

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const duration = Math.max(1, endSec - startSec);
  const useJumpCut = Boolean(
    jumpCutSegments &&
      (jumpCutSegments.length > 1 ||
        (jumpCutSegments.length === 1 && (jumpCutSegments[0].start > 0.05 || jumpCutSegments[0].end < duration - 0.15)))
  );

  const subSuffix = assSubtitlePath
    ? `,ass='${escapeFfmpegFilterPath(assSubtitlePath)}'`
    : '';
  const punchSuffix = buildPunchInFilter(punchWindows || []);

  const filters: string[] = [];
  let videoInLabel = '0:v';
  let audioOutLabel = probe.hasAudio ? '0:a:0?' : '';

  // 1) Optional Jump-Cut Silence Trimming pass (keeps video & audio 100% locked!)
  if (useJumpCut && jumpCutSegments) {
    const vSegLabels: string[] = [];
    const aSegLabels: string[] = [];
    jumpCutSegments.forEach((seg, idx) => {
      const s = seg.start.toFixed(3);
      const e = seg.end.toFixed(3);
      filters.push(`[0:v]trim=start=${s}:end=${e},setpts=PTS-STARTPTS[vj${idx}]`);
      vSegLabels.push(`[vj${idx}]`);
      if (probe.hasAudio) {
        filters.push(`[0:a]atrim=start=${s}:end=${e},asetpts=PTS-STARTPTS[aj${idx}]`);
        aSegLabels.push(`[aj${idx}]`);
      }
    });
    if (probe.hasAudio) {
      const pairs = vSegLabels.map((vl, i) => `${vl}${aSegLabels[i]}`).join('');
      filters.push(`${pairs}concat=n=${jumpCutSegments.length}:v=1:a=1[vcut][acut]`);
      videoInLabel = 'vcut';
      audioOutLabel = '[acut]';
    } else {
      filters.push(`${vSegLabels.join('')}concat=n=${jumpCutSegments.length}:v=1:a=0[vcut]`);
      videoInLabel = 'vcut';
    }
  }

  // 2) 9:16 Framing (split / blur / center) + Dynamic Punch-In Zoom + Karaoke ASS Subtitles
  if (cropMode === 'split') {
    const cam = resolveWebcamRect(probe, webcamRegion);
    filters.push(
      `[${videoInLabel}]split=2[vcam][vgame]`,
      `[vcam]crop=${cam.w}:${cam.h}:${cam.x}:${cam.y},scale=1080:672:force_original_aspect_ratio=increase,crop=1080:672,setsar=1[top]`,
      `[vgame]scale=1080:1248:force_original_aspect_ratio=increase,crop=1080:1248,setsar=1[bottom]`,
      `[top][bottom]vstack=inputs=2${punchSuffix}${subSuffix}[vout]`
    );
  } else if (cropMode === 'blur') {
    filters.push(
      `[${videoInLabel}]split=2[vbg][vfg]`,
      `[vbg]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,gblur=sigma=28,eq=brightness=-0.12,setsar=1[bg]`,
      `[vfg]scale=1080:-2,setsar=1[fg]`,
      `[bg][fg]overlay=(W-w)/2:(H-h)/2${punchSuffix}${subSuffix}[vout]`
    );
  } else {
    const cx = typeof subjectCenterX === 'number' ? Math.max(0.18, Math.min(0.82, subjectCenterX)) : 0.5;
    const safeCx = Math.max(0.285, Math.min(0.715, cx));
    const cropXExpr = `iw*${safeCx.toFixed(3)}-540`;
    filters.push(
      `[${videoInLabel}]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920:${cropXExpr}:(ih-1920)/2,setsar=1${punchSuffix}${subSuffix}[vout]`
    );
  }

  // 3) Clean Zero-Latency Broadcast Audio Mastering (48kHz stereo, zero 3s loudnorm pumping/amix distortion)
  let finalAudioMap = audioOutLabel;
  if (probe.hasAudio) {
    const rawAudioRef = audioOutLabel === '[acut]' ? 'acut' : '0:a:0';
    filters.push(
      `[${rawAudioRef}]aresample=48000:async=1,aformat=sample_fmts=fltp:channel_layouts=stereo,acompressor=threshold=-18dB:ratio=2.5:attack=10:release=120:makeup=2dB,alimiter=limit=0.95[aout]`
    );
    finalAudioMap = '[aout]';
  }

  const args = [
    '-y',
    '-ss',
    startSec.toFixed(3),
    '-i',
    sourcePath,
    '-t',
    duration.toFixed(3),
    '-filter_complex',
    filters.join(';'),
    '-map',
    '[vout]',
  ];

  if (probe.hasAudio) {
    args.push('-map', finalAudioMap, '-c:a', 'aac', '-b:a', '192k', '-ar', '48000');
  } else {
    args.push('-an');
  }

  args.push(
    '-c:v',
    'libx264',
    '-preset',
    'fast',
    '-crf',
    '20',
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    outputPath
  );

  await runProcess('ffmpeg', args);
  return outputPath;
}
