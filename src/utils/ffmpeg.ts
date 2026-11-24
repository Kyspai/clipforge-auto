import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { AudioAnalysisConfig, AudioPeak, VideoProbeInfo } from '../types.js';

export function runProcess(
  command: string,
  args: string[],
  onStderr?: (chunk: string) => void
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      const text = d.toString();
      stderr += text;
      if (onStderr) onStderr(text);
    });
    child.on('error', (err) => reject(err));
    child.on('close', (code) => {
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`${command} exited with code ${code}:\n${stderr.slice(-1500)}`));
      }
    });
  });
}

export async function probeVideo(videoPath: string): Promise<VideoProbeInfo> {
  const { stdout } = await runProcess('ffprobe', [
    '-v',
    'error',
    '-print_format',
    'json',
    '-show_streams',
    '-show_format',
    videoPath,
  ]);
  const parsed = JSON.parse(stdout);
  const streams: Array<Record<string, unknown>> = parsed.streams || [];
  const videoStream = streams.find((s) => s.codec_type === 'video');
  const audioStream = streams.find((s) => s.codec_type === 'audio');

  if (!videoStream) {
    throw new Error(`No video stream found in ${videoPath}`);
  }

  let fps = 30;
  const rFrameRate = String(videoStream.r_frame_rate || '30/1');
  const [num, den] = rFrameRate.split('/').map(Number);
  if (num && den) {
    fps = Math.round((num / den) * 100) / 100;
  }

  const durationSec = Number(parsed.format?.duration || videoStream.duration || 0);

  return {
    width: Number(videoStream.width),
    height: Number(videoStream.height),
    durationSec,
    fps,
    hasAudio: Boolean(audioStream),
  };
}

export async function extractAudioMp3(videoPath: string, outputMp3Path: string): Promise<string> {
  fs.mkdirSync(path.dirname(outputMp3Path), { recursive: true });
  await runProcess('ffmpeg', [
    '-y',
    '-i',
    videoPath,
    '-vn',
    '-ac',
    '1',
    '-ar',
    '16000',
    '-b:a',
    '64k',
    outputMp3Path,
  ]);
  return outputMp3Path;
}

/**
 * Analyzes audio RMS energy in fixed windows using FFmpeg astats filter
 * to detect yelling, laughing, hype reactions, and loud gaming moments.
 */
export async function detectAudioPeaks(
  videoPath: string,
  config: AudioAnalysisConfig
): Promise<AudioPeak[]> {
  const win = Math.max(1, config.windowSeconds);
  // Output per-second-ish RMS and Peak levels via astats metadata
  const { stderr } = await runProcess('ffmpeg', [
    '-i',
    videoPath,
    '-vn',
    '-af',
    `asetnsamples=n=48000,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-`,
    '-f',
    'null',
    '-',
  ]).catch(async () => {
    // Fallback if ametadata to stdout fails on some builds: parse stderr via metadata print
    return runProcess('ffmpeg', [
      '-i',
      videoPath,
      '-vn',
      '-af',
      'astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level',
      '-f',
      'null',
      '-',
    ]);
  });

  // Also run a reliable cross-platform PCM RMS analyzer directly via FFmpeg pipe!
  // Reading 16-bit mono 8kHz PCM samples gives exact RMS & Peak dB per window with zero regex fragility.
  return analyzePcmPeaks(videoPath, win, config.peakThresholdDb, config.topPeaksCount);
}

function analyzePcmPeaks(
  videoPath: string,
  windowSeconds: number,
  thresholdDb: number,
  topPeaksCount: number
): Promise<AudioPeak[]> {
  return new Promise((resolve, reject) => {
    const sampleRate = 8000;
    const bytesPerSample = 2; // s16le
    const samplesPerWindow = sampleRate * windowSeconds;
    const bytesPerWindow = samplesPerWindow * bytesPerSample;

    const child = spawn(
      'ffmpeg',
      [
        '-v',
        'error',
        '-i',
        videoPath,
        '-vn',
        '-ac',
        '1',
        '-ar',
        String(sampleRate),
        '-f',
        's16le',
        'pipe:1',
      ],
      { windowsHide: true }
    );

    const windows: AudioPeak[] = [];
    let buffer = Buffer.alloc(0);
    let windowIdx = 0;

    const processChunk = (buf: Buffer) => {
      let sumSq = 0;
      let maxAbs = 0;
      const count = Math.floor(buf.length / 2);
      for (let i = 0; i < count; i++) {
        const sample = buf.readInt16LE(i * 2) / 32768;
        const abs = Math.abs(sample);
        if (abs > maxAbs) maxAbs = abs;
        sumSq += sample * sample;
      }
      const rms = Math.sqrt(sumSq / Math.max(1, count));
      const rmsDb = rms > 1e-9 ? 20 * Math.log10(rms) : -90;
      const peakDb = maxAbs > 1e-9 ? 20 * Math.log10(maxAbs) : -90;

      windows.push({
        startSec: windowIdx * windowSeconds,
        endSec: (windowIdx + 1) * windowSeconds,
        rmsDb: Math.round(rmsDb * 10) / 10,
        peakDb: Math.round(peakDb * 10) / 10,
      });
      windowIdx++;
    };

    child.stdout.on('data', (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= bytesPerWindow) {
        processChunk(buffer.subarray(0, bytesPerWindow));
        buffer = buffer.subarray(bytesPerWindow);
      }
    });

    let errOut = '';
    child.stderr.on('data', (d) => {
      errOut += d.toString();
    });

    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        return reject(new Error(`FFmpeg PCM peak analysis failed: ${errOut}`));
      }
      if (buffer.length >= bytesPerSample * sampleRate * 0.5) {
        processChunk(buffer);
      }

      if (windows.length === 0) {
        return resolve([]);
      }

      // Compute baseline median RMS so both quiet and loud streams work well
      const sortedRms = [...windows].map((w) => w.rmsDb).sort((a, b) => a - b);
      const medianRms = sortedRms[Math.floor(sortedRms.length / 2)];
      const dynamicThreshold = Math.max(thresholdDb, medianRms + 4.5);

      // Prefer windows above dynamic threshold, otherwise take top windows by RMS
      const above = windows.filter((w) => w.rmsDb >= dynamicThreshold || w.peakDb >= -3);
      const candidates = above.length >= 3 ? above : windows;

      const top = [...candidates]
        .sort((a, b) => b.rmsDb - a.rmsDb)
        .slice(0, topPeaksCount)
        .sort((a, b) => a.startSec - b.startSec);

      resolve(top);
    });
  });
}

/**
 * Escapes a Windows/POSIX file path for FFmpeg libass filter argument: ass='...'
 */
export function escapeFfmpegFilterPath(filePath: string): string {
  return filePath
    .replace(/\\/g, '/')
    .replace(/:/g, '\\:')
    .replace(/'/g, "\\'");
}

export interface TimeSegment {
  start: number;
  end: number;
}

/**
 * Detects dead-air silences (> minSilenceSec) using FFmpeg silencedetect and returns
 * the active speech/action segments to keep for snappy jump-cut pacing.
 */
export async function computeJumpCutSegments(
  mediaPath: string,
  totalDurationSec: number,
  noiseDb = -34,
  minSilenceSec = 0.7
): Promise<TimeSegment[]> {
  const { stderr } = await runProcess('ffmpeg', [
    '-i',
    mediaPath,
    '-vn',
    '-af',
    `silencedetect=noise=${noiseDb}dB:d=${minSilenceSec}`,
    '-f',
    'null',
    '-',
  ]);

  const silences: TimeSegment[] = [];
  let curStart: number | null = null;

  for (const line of stderr.split('\n')) {
    const startMatch = line.match(/silence_start:\s*([\d.]+)/);
    if (startMatch) {
      curStart = Number.parseFloat(startMatch[1]);
      continue;
    }
    const endMatch = line.match(/silence_end:\s*([\d.]+)/);
    if (endMatch && curStart !== null) {
      const end = Number.parseFloat(endMatch[1]);
      if (end - curStart >= minSilenceSec) {
        // Keep tiny 0.14s natural breath padding so cuts never sound robotic
        const trimStart = curStart + 0.12;
        const trimEnd = end - 0.12;
        if (trimEnd - trimStart >= 0.35) {
          silences.push({ start: trimStart, end: trimEnd });
        }
      }
      curStart = null;
    }
  }

  if (silences.length === 0) {
    return [{ start: 0, end: totalDurationSec }];
  }

  const keep: TimeSegment[] = [];
  let cursor = 0;
  for (const sil of silences) {
    if (sil.start > cursor + 0.1) {
      keep.push({ start: cursor, end: sil.start });
    }
    cursor = Math.max(cursor, sil.end);
  }
  if (totalDurationSec > cursor + 0.1) {
    keep.push({ start: cursor, end: totalDurationSec });
  }

  // Safety guard: never trim away more than 45% of the clip or create > 18 tiny fragments
  const keptDur = keep.reduce((sum, s) => sum + (s.end - s.start), 0);
  if (keep.length === 0 || keptDur < totalDurationSec * 0.55 || keep.length > 18) {
    return [{ start: 0, end: totalDurationSec }];
  }
  return keep;
}

/**
 * Remaps an original timestamp (seconds) onto the new jump-cut timeline so karaoke subtitles
 * stay 100% locked to the voice after silences are removed.
 */
export function remapTimeAfterJumpCut(origSec: number, keepSegments: TimeSegment[]): number | null {
  let acc = 0;
  for (const seg of keepSegments) {
    if (origSec < seg.start) {
      // Fell inside a cut silence -> snap to the boundary
      return acc;
    }
    if (origSec <= seg.end) {
      return acc + (origSec - seg.start);
    }
    acc += seg.end - seg.start;
  }
  return acc;
}
