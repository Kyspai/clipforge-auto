import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { BIN_DIR, TEMP_DIR } from '../config.js';
import { TranscriptResult, WordTimestamp } from '../types.js';
import { runProcess } from './ffmpeg.js';

const IS_WIN = process.platform === 'win32';
const YTDLP_LOCAL_PATH = path.join(BIN_DIR, IS_WIN ? 'yt-dlp.exe' : 'yt-dlp');
const YTDLP_RELEASE_URL = IS_WIN
  ? 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe'
  : 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp';

const IS_CI = Boolean(process.env.CI || process.env.GITHUB_ACTIONS);
const CLOUD_EJS_ARGS = IS_CI ? ['--js-runtimes', 'deno', '--remote-components', 'ejs:github'] : [];
const BASE_YTDLP_ARGS = ['--no-playlist', '--no-warnings', ...CLOUD_EJS_ARGS];
const DIRECT_URL_ARGS = ['--no-playlist', '--no-warnings', ...CLOUD_EJS_ARGS];

/**
 * If YOUTUBE_COOKIES (raw Netscape cookies.txt or base64) or cookies.txt exists,
 * returns ['--cookies', path] so yt-dlp authenticates cleanly on cloud runners.
 */
export function getCookieArgs(): string[] {
  const localCookies = path.join(process.cwd(), 'cookies.txt');
  if (fs.existsSync(localCookies)) {
    return ['--cookies', localCookies];
  }
  const envCookies = process.env.YOUTUBE_COOKIES?.trim();
  if (!envCookies) return [];

  fs.mkdirSync(TEMP_DIR, { recursive: true });
  const tempCookies = path.join(TEMP_DIR, 'yt_cookies.txt');
  if (!fs.existsSync(tempCookies)) {
    const content = envCookies.includes('# Netscape') || envCookies.includes('\t')
      ? envCookies
      : Buffer.from(envCookies, 'base64').toString('utf-8');
    fs.writeFileSync(tempCookies, content, 'utf-8');
  }
  return ['--cookies', tempCookies];
}

export interface HeatmapPoint {
  start_time: number;
  end_time: number;
  value: number;
}

export interface RemoteVideoMetadata {
  id: string;
  title: string;
  uploader: string;
  durationSec: number;
  heatmap: HeatmapPoint[];
  webpageUrl: string;
}

export function findYtDlpBinary(): string | null {
  if (fs.existsSync(YTDLP_LOCAL_PATH)) {
    return YTDLP_LOCAL_PATH;
  }
  try {
    execFileSync('yt-dlp', ['--version'], { stdio: 'ignore', windowsHide: true });
    return 'yt-dlp';
  } catch {
    return null;
  }
}

export async function ensureYtDlp(onLog?: (msg: string) => void): Promise<string> {
  const existing = findYtDlpBinary();
  if (existing) return existing;
  return installYtDlp(onLog);
}

export async function installYtDlp(onLog?: (msg: string) => void): Promise<string> {
  fs.mkdirSync(BIN_DIR, { recursive: true });
  onLog?.(`yt-dlp indiriliyor: ${YTDLP_RELEASE_URL}`);
  const res = await fetch(YTDLP_RELEASE_URL, { redirect: 'follow' });
  if (!res.ok) {
    throw new Error(`yt-dlp indirilemedi (HTTP ${res.status})`);
  }
  const arrayBuf = await res.arrayBuffer();
  fs.writeFileSync(YTDLP_LOCAL_PATH, Buffer.from(arrayBuf));
  if (!IS_WIN) {
    fs.chmodSync(YTDLP_LOCAL_PATH, 0o755);
  }
  onLog?.(`yt-dlp kuruldu: ${YTDLP_LOCAL_PATH}`);
  return YTDLP_LOCAL_PATH;
}

/**
 * Fetches video metadata + YouTube "Most Replayed" heatmap with ZERO video download.
 */
export async function fetchRemoteMetadata(
  url: string,
  onProgress?: (msg: string) => void
): Promise<RemoteVideoMetadata> {
  const bin = await ensureYtDlp(onProgress);
  onProgress?.('Video metadatası ve izlenme ısı haritası (heatmap) okunuyor (0 MB indirme)...');

  const { stdout } = await runProcess(bin, [
    ...BASE_YTDLP_ARGS,
    ...getCookieArgs(),
    '--ignore-no-formats-error',
    '--dump-json',
    url,
  ]);
  const jsonLine = stdout.trim().split('\n').pop() || '{}';
  const info = JSON.parse(jsonLine) as Record<string, unknown>;
  const rawHeatmap = Array.isArray(info.heatmap) ? (info.heatmap as HeatmapPoint[]) : [];

  return {
    id: String(info.id || Date.now()),
    title: String(info.title || 'Yayın Videosu'),
    uploader: String(info.uploader || info.channel || ''),
    durationSec: Number(info.duration || 0),
    heatmap: rawHeatmap,
    webpageUrl: String(info.webpage_url || url),
  };
}

/**
 * Fetches timestamped subtitles directly from YouTube/platform with ZERO audio/video download.
 */
export async function fetchRemoteSubtitles(
  url: string,
  langPref = 'tr',
  onProgress?: (msg: string) => void
): Promise<TranscriptResult | null> {
  const bin = await ensureYtDlp(onProgress);
  fs.mkdirSync(TEMP_DIR, { recursive: true });
  const stamp = `sub_${Date.now()}`;
  const outTemplate = path.join(TEMP_DIR, `${stamp}.%(ext)s`);

  onProgress?.('Platform altyazıları kontrol ediliyor (video indirilmeden)...');
  try {
    await runProcess(bin, [
      ...BASE_YTDLP_ARGS,
      ...getCookieArgs(),
      '--skip-download',
      '--write-sub',
      '--write-auto-sub',
      '--sub-langs',
      `${langPref},en`,
      '--sub-format',
      'json3',
      '-o',
      outTemplate,
      url,
    ]);
  } catch {
    return null;
  }

  const subFiles = fs
    .readdirSync(TEMP_DIR)
    .filter((f) => f.startsWith(stamp) && f.endsWith('.json3'));

  if (subFiles.length === 0) return null;
  const chosen = subFiles.find((f) => /\.tr/i.test(f)) || subFiles[0];
  const chosenPath = path.join(TEMP_DIR, chosen);

  try {
    const data = JSON.parse(fs.readFileSync(chosenPath, 'utf-8')) as {
      events?: Array<{
        tStartMs?: number;
        dDurationMs?: number;
        segs?: Array<{ utf8?: string; tOffsetMs?: number }>;
      }>;
    };

    const words: WordTimestamp[] = [];
    for (const ev of data.events || []) {
      if (!ev.segs || typeof ev.tStartMs !== 'number') continue;
      const baseMs = ev.tStartMs;
      const evDurMs = ev.dDurationMs || 2000;

      for (let i = 0; i < ev.segs.length; i++) {
        const seg = ev.segs[i];
        const txt = (seg.utf8 || '').replace(/\s+/g, ' ').trim();
        if (!txt || txt === '\n') continue;

        const startSec = (baseMs + (seg.tOffsetMs || 0)) / 1000;
        const nextSeg = ev.segs[i + 1];
        const endSec =
          nextSeg && typeof nextSeg.tOffsetMs === 'number'
            ? (baseMs + nextSeg.tOffsetMs) / 1000
            : Math.max(startSec + 0.25, (baseMs + evDurMs) / 1000);

        for (const token of txt.split(' ')) {
          if (!token) continue;
          words.push({ text: token, startSec, endSec });
        }
      }
    }

    if (words.length < 10) return null;
    return {
      fullText: words.map((w) => w.text).join(' '),
      words,
    };
  } finally {
    for (const f of subFiles) {
      const p = path.join(TEMP_DIR, f);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
  }
}

/**
 * Fast HTTP-range audio slice extractor: gets direct stream URL via yt-dlp -g
 * and extracts ONLY the target window directly with FFmpeg (~1-2 MB instead of gigabytes!).
 */
export async function downloadAudioOnly(
  url: string,
  options?: { startSec?: number; endSec?: number; onProgress?: (msg: string) => void }
): Promise<string> {
  const bin = await ensureYtDlp(options?.onProgress);
  fs.mkdirSync(TEMP_DIR, { recursive: true });
  const outMp3 = path.join(TEMP_DIR, `aud_${Date.now()}.mp3`);

  options?.onProgress?.('Doğrudan ses akışı adresi alınıyor...');
  const { stdout } = await runProcess(bin, [
    ...DIRECT_URL_ARGS,
    ...getCookieArgs(),
    '-g',
    '-f',
    'bestaudio[ext=m4a]/bestaudio/best',
    url,
  ]);
  const directAudioUrl = stdout.trim().split('\n')[0]?.trim();
  if (!directAudioUrl) throw new Error('Doğrudan ses akışı URL alınamadı.');

  const startSec = options?.startSec ?? 0;
  const durationSec = Math.max(30, (options?.endSec ?? 300) - startSec);

  options?.onProgress?.(`Sadece ${Math.round(durationSec / 60)} dk hafif ses kesiti çekiliyor (video indirilmeden)...`);
  await runProcess('ffmpeg', [
    '-y',
    '-ss',
    String(startSec),
    '-t',
    String(durationSec),
    '-i',
    directAudioUrl,
    '-vn',
    '-ac',
    '1',
    '-ar',
    '16000',
    '-b:a',
    '48k',
    outMp3,
  ]);

  return outMp3;
}

/**
 * Downloads ONLY the exact selected 15-60s video clip segment in 1080p MP4
 * via direct stream URL + FFmpeg HTTP range seeking (~5-15 seconds, ~10-20 MB!).
 */
export async function downloadVideoSection(params: {
  url: string;
  startSec: number;
  endSec: number;
  outPath: string;
  onProgress?: (msg: string) => void;
}): Promise<string> {
  const bin = await ensureYtDlp(params.onProgress);
  fs.mkdirSync(path.dirname(params.outPath), { recursive: true });

  const safeStart = Math.max(0, params.startSec);
  const duration = Math.max(5, params.endSec - safeStart);

  params.onProgress?.(`Doğrudan 1080p kesit indiriliyor (${safeStart.toFixed(0)}s, ${duration.toFixed(0)} sn)...`);

  const { stdout } = await runProcess(bin, [
    ...DIRECT_URL_ARGS,
    ...getCookieArgs(),
    '-g',
    '-f',
    'bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=1080]+bestaudio/best[height<=1080]/best',
    params.url,
  ]);
  const urls = stdout
    .trim()
    .split('\n')
    .map((u) => u.trim())
    .filter(Boolean);

  if (urls.length === 0) {
    throw new Error('Doğrudan video akışı URL alınamadı.');
  }

  if (urls.length >= 2) {
    // Separate 1080p video + m4a audio streams — fast HTTP byte-range seek on both!
    await runProcess('ffmpeg', [
      '-y',
      '-ss',
      safeStart.toFixed(2),
      '-t',
      duration.toFixed(2),
      '-i',
      urls[0],
      '-ss',
      safeStart.toFixed(2),
      '-t',
      duration.toFixed(2),
      '-i',
      urls[1],
      '-map',
      '0:v:0',
      '-map',
      '1:a:0',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '19',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-shortest',
      params.outPath,
    ]);
  } else {
    // Combined muxed stream
    await runProcess('ffmpeg', [
      '-y',
      '-ss',
      safeStart.toFixed(2),
      '-t',
      duration.toFixed(2),
      '-i',
      urls[0],
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-crf',
      '19',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      params.outPath,
    ]);
  }

  if (!fs.existsSync(params.outPath)) {
    throw new Error(`Kesit indirilemedi: ${params.outPath}`);
  }
  return params.outPath;
}

export async function downloadVideoFromUrl(
  url: string,
  onProgress?: (msg: string) => void
): Promise<string> {
  const bin = await ensureYtDlp(onProgress);
  fs.mkdirSync(TEMP_DIR, { recursive: true });
  const stamp = Date.now();
  const outputTemplate = path.join(TEMP_DIR, `dl_${stamp}_%(id)s.%(ext)s`);

  onProgress?.(`Video indiriliyor: ${url}`);
  await runProcess(bin, [
    ...BASE_YTDLP_ARGS,
    '-f',
    'bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/best[height<=1080][ext=mp4]/best',
    '--merge-output-format',
    'mp4',
    '-o',
    outputTemplate,
    url,
  ]);

  const files = fs
    .readdirSync(TEMP_DIR)
    .filter((f) => f.startsWith(`dl_${stamp}_`) && /\.(mp4|mkv|webm|mov)$/i.test(f));

  if (files.length === 0) {
    throw new Error('yt-dlp indirme tamamlandı ancak video dosyası bulunamadı.');
  }
  return path.join(TEMP_DIR, files[0]);
}
