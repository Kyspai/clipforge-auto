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
      '--ignore-no-formats-error',
      '--skip-download',
      '--write-sub',
      '--write-auto-sub',
      '--sub-langs',
      langPref,
      '--sub-format',
      'json3',
      '-o',
      outTemplate,
      url,
    ]);
  } catch (err) {
    onProgress?.(`Altyazı çekilemedi, ses taramasına geçiliyor: ${err instanceof Error ? err.message.slice(0, 120) : ''}`);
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

interface ResolvedStream {
  url: string;
  headers: Record<string, string>;
}

async function resolveDirectStreams(
  bin: string,
  url: string,
  formatExpr: string
): Promise<ResolvedStream[]> {
  const { stdout } = await runProcess(bin, [
    ...DIRECT_URL_ARGS,
    ...getCookieArgs(),
    '-J',
    '-f',
    formatExpr,
    url,
  ]);
  const info = JSON.parse(stdout.trim()) as {
    url?: string;
    http_headers?: Record<string, string>;
    requested_formats?: Array<{ url?: string; http_headers?: Record<string, string> }>;
  };

  if (Array.isArray(info.requested_formats) && info.requested_formats.length > 0) {
    return info.requested_formats
      .filter((f) => Boolean(f.url))
      .map((f) => ({
        url: f.url as string,
        headers: f.http_headers || info.http_headers || {},
      }));
  }

  if (info.url) {
    return [{ url: info.url, headers: info.http_headers || {} }];
  }

  return [];
}

function buildFfmpegHeaderArgs(headers: Record<string, string>): string[] {
  const args: string[] = [];
  const ua = headers['User-Agent'] || headers['user-agent'];
  if (ua) {
    args.push('-user_agent', ua);
  }
  const headerLines = Object.entries(headers)
    .filter(([k]) => k.toLowerCase() !== 'user-agent')
    .map(([k, v]) => `${k}: ${v}`)
    .join('\r\n');
  if (headerLines) {
    args.push('-headers', `${headerLines}\r\n`);
  }
  return args;
}

/**
 * Downloads the ENTIRE video's ultra-light lowest-bitrate audio track (~25-40 MB for a 2h stream, ~10s on cloud)
 * so we can scan 100% of a 2-3 hour VOD for the #1 loudest/funniest peak without missing minute 60 or 120!
 */
export async function downloadFullLightAudio(
  url: string,
  onProgress?: (msg: string) => void
): Promise<string> {
  const bin = await ensureYtDlp(onProgress);
  fs.mkdirSync(TEMP_DIR, { recursive: true });
  const stamp = `fullaud_${Date.now()}`;
  const outTpl = path.join(TEMP_DIR, `${stamp}.%(ext)s`);

  onProgress?.('Tüm videonun ultra-hafif ses izi indiriliyor (0. dk -> son dakika tam tarama)...');
  await runProcess(bin, [
    ...DIRECT_URL_ARGS,
    ...getCookieArgs(),
    '-f',
    'worstaudio[abr>=24]/worstaudio/bestaudio',
    '-o',
    outTpl,
    url,
  ]);

  const files = fs
    .readdirSync(TEMP_DIR)
    .filter((f) => f.startsWith(`${stamp}.`) && !f.endsWith('.part'));
  if (files.length === 0) {
    throw new Error('Tam hafif ses dosyası indirilemedi.');
  }
  return path.join(TEMP_DIR, files[0]);
}

/**
 * Fast HTTP-range audio slice extractor: gets direct stream URL + headers via yt-dlp
 * and extracts ONLY the target window directly with FFmpeg (~1-2 MB instead of gigabytes!).
 * Falls back to yt-dlp --download-sections if FFmpeg encounters HTTP 403.
 */
export async function downloadAudioOnly(
  url: string,
  options?: { startSec?: number; endSec?: number; onProgress?: (msg: string) => void }
): Promise<string> {
  const bin = await ensureYtDlp(options?.onProgress);
  fs.mkdirSync(TEMP_DIR, { recursive: true });
  const outMp3 = path.join(TEMP_DIR, `aud_${Date.now()}.mp3`);

  const startSec = options?.startSec ?? 0;
  const endSec = options?.endSec ?? startSec + 300;
  const durationSec = Math.max(30, endSec - startSec);

  options?.onProgress?.('Doğrudan ses akışı adresi alınıyor...');
  try {
    const streams = await resolveDirectStreams(bin, url, 'bestaudio[ext=m4a]/bestaudio/best');
    if (streams.length === 0) throw new Error('Doğrudan ses akışı URL alınamadı.');

    options?.onProgress?.(`Sadece ${Math.round(durationSec / 60)} dk hafif ses kesiti çekiliyor (video indirilmeden)...`);
    await runProcess('ffmpeg', [
      '-y',
      ...buildFfmpegHeaderArgs(streams[0].headers),
      '-ss',
      String(startSec),
      '-t',
      String(durationSec),
      '-i',
      streams[0].url,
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
  } catch {
    options?.onProgress?.('Doğrudan ses kesiti 403/zaman aşımı verdi, yt-dlp --download-sections yedeği kullanılıyor...');
    const outTpl = outMp3.replace(/\.mp3$/i, '.%(ext)s');
    const dlArgs = [
      ...DIRECT_URL_ARGS,
      ...getCookieArgs(),
      '-f',
      'bestaudio[ext=m4a]/bestaudio/best',
      '--download-sections',
      `*${startSec.toFixed(2)}-${endSec.toFixed(2)}`,
      '-x',
      '--audio-format',
      'mp3',
      '-o',
      outTpl,
      url,
    ];
    try {
      await runProcess(bin, dlArgs);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/timed out|ECONNRESET|code 146|403/i.test(msg)) {
        options?.onProgress?.('Anlık ağ zaman aşımı — 5 sn sonra tekrar deneniyor...');
        await new Promise((r) => setTimeout(r, 5000));
        await runProcess(bin, dlArgs);
      } else {
        throw err;
      }
    }
    if (!fs.existsSync(outMp3)) {
      throw new Error(`Ses kesiti indirilemedi: ${outMp3}`);
    }
    return outMp3;
  }
}

/**
 * Downloads ONLY the exact selected 15-60s video clip segment in 1080p MP4
 * via direct stream URL + headers + FFmpeg HTTP range seeking (~5-15 seconds, ~10-20 MB!).
 * Automatically falls back to yt-dlp --download-sections on HTTP 403.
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
  const safeEnd = Math.max(safeStart + 5, params.endSec);
  const duration = Math.max(5, safeEnd - safeStart);
  const fmt = 'bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=1080]+bestaudio/best[height<=1080]/best';

  params.onProgress?.(`Doğrudan 1080p kesit indiriliyor (${safeStart.toFixed(0)}s, ${duration.toFixed(0)} sn)...`);

  try {
    const streams = await resolveDirectStreams(bin, params.url, fmt);
    if (streams.length === 0) {
      throw new Error('Doğrudan video akışı URL alınamadı.');
    }

    if (streams.length >= 2) {
      await runProcess('ffmpeg', [
        '-y',
        ...buildFfmpegHeaderArgs(streams[0].headers),
        '-ss',
        safeStart.toFixed(2),
        '-t',
        duration.toFixed(2),
        '-i',
        streams[0].url,
        ...buildFfmpegHeaderArgs(streams[1].headers),
        '-ss',
        safeStart.toFixed(2),
        '-t',
        duration.toFixed(2),
        '-i',
        streams[1].url,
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
      await runProcess('ffmpeg', [
        '-y',
        ...buildFfmpegHeaderArgs(streams[0].headers),
        '-ss',
        safeStart.toFixed(2),
        '-t',
        duration.toFixed(2),
        '-i',
        streams[0].url,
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
  } catch {
    params.onProgress?.('Doğrudan FFmpeg akışı engellendi, yt-dlp --download-sections ile indiriliyor...');
    const dlArgs = [
      ...DIRECT_URL_ARGS,
      ...getCookieArgs(),
      '-f',
      fmt,
      '--download-sections',
      `*${safeStart.toFixed(2)}-${safeEnd.toFixed(2)}`,
      '--merge-output-format',
      'mp4',
      '-o',
      params.outPath,
      params.url,
    ];
    try {
      await runProcess(bin, dlArgs);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/timed out|ECONNRESET|code 146|403/i.test(msg)) {
        params.onProgress?.('Kesit indirmede anlık ağ zaman aşımı — 5 sn sonra tekrar deneniyor...');
        await new Promise((r) => setTimeout(r, 5000));
        await runProcess(bin, dlArgs);
      } else {
        throw err;
      }
    }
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
