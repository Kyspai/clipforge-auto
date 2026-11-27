import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from './config.js';
import { runPipeline } from './pipeline/runner.js';
import { CropMode, WebcamPreset, YoutubePrivacy } from './types.js';
import { runProcess } from './utils/ffmpeg.js';
import { loadState } from './utils/state.js';
import { ensureYtDlp, getCookieArgs } from './utils/ytdlp.js';

export interface ChannelSource {
  label: string;
  channelUrl: string;
  mode?: CropMode;
  webcam?: WebcamPreset;
  maxClips?: number;
  autoUpload?: boolean;
  privacy?: YoutubePrivacy;
  scheduleUploads?: boolean;
  checkLatestCount?: number;
}

export interface DirectUrlSource {
  label: string;
  url: string;
  mode?: CropMode;
  webcam?: WebcamPreset;
  maxClips?: number;
  autoUpload?: boolean;
  privacy?: YoutubePrivacy;
  scheduleUploads?: boolean;
}

export interface SourcesConfig {
  channels?: ChannelSource[];
  urls?: DirectUrlSource[];
}

export interface DiscoveredVideo {
  id: string;
  url: string;
  title: string;
}

/**
 * Fetches the latest N videos from a YouTube/Twitch/Kick channel with ZERO video download.
 */
export async function fetchLatestChannelVideos(
  channelUrl: string,
  limit = 3
): Promise<DiscoveredVideo[]> {
  const bin = await ensureYtDlp();
  const { stdout } = await runProcess(bin, [
    ...getCookieArgs(),
    '--flat-playlist',
    '--no-warnings',
    '--playlist-end',
    String(limit),
    '--print',
    '%(id)s|||%(url)s|||%(title)s',
    channelUrl,
  ]);

  const videos: DiscoveredVideo[] = [];
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line || !line.includes('|||')) continue;
    const [id, rawUrl, title] = line.split('|||');
    if (!id) continue;
    const url = rawUrl.startsWith('http')
      ? rawUrl
      : `https://www.youtube.com/watch?v=${id}`;
    videos.push({ id: id.trim(), url: url.trim(), title: (title || id).trim() });
  }
  return videos;
}

/**
 * 7/24 Channel Radar: checks all configured channels and URLs in sources.json,
 * skips already-processed videos via state.json, and runs the zero-download clip pipeline
 * on every newly discovered video!
 */
export async function runChannelRadar(maxNewVideosPerRun = 2): Promise<void> {
  const sourcesPath = path.join(ROOT_DIR, 'sources.json');
  if (!fs.existsSync(sourcesPath)) {
    throw new Error('sources.json bulunamadı.');
  }

  const sources = JSON.parse(fs.readFileSync(sourcesPath, 'utf-8')) as SourcesConfig;
  const state = loadState();
  let processedThisRun = 0;

  // 1) Check monitored channels (rotate starting channel by 6-hour slot so all 6 streamers get equal airtime!)
  const channels = sources.channels || [];
  const rotationOffset = channels.length > 0 ? Math.floor(Date.now() / (6 * 3600 * 1000)) % channels.length : 0;
  const orderedChannels =
    channels.length > 0
      ? [...channels.slice(rotationOffset), ...channels.slice(0, rotationOffset)]
      : [];

  for (const ch of orderedChannels) {
    if (!ch.channelUrl?.trim()) continue;
    if (processedThisRun >= maxNewVideosPerRun) break;

    const cleanStreamerName = ch.label.replace(/\s*\(.*?\)\s*/g, '').trim();
    console.log(`\n[Radar] Kanal taranıyor: ${ch.label} (${ch.channelUrl})`);
    let latest: DiscoveredVideo[] = [];
    try {
      latest = await fetchLatestChannelVideos(ch.channelUrl, ch.checkLatestCount || 3);
    } catch (err) {
      console.error(`[Radar] Kanal taranamadı (${ch.label}):`, err instanceof Error ? err.message : err);
      continue;
    }

    for (const vid of latest) {
      if (processedThisRun >= maxNewVideosPerRun) break;
      if (state.processedSources[vid.url] || state.processedSources[vid.id]) {
        console.log(`  [Atlandı - zaten işlendi] ${vid.title}`);
        continue;
      }

      console.log(`  [Yeni Video Bulundu!] ${vid.title} (${vid.url})`);
      await runPipeline({
        sourceUrl: vid.url,
        streamerName: cleanStreamerName,
        cropMode: ch.mode || 'split',
        webcamPreset: ch.webcam || 'bottom-left',
        maxClips: ch.maxClips ?? 1,
        autoUpload: ch.autoUpload ?? false,
        privacy: ch.privacy || 'public',
        scheduleUploads: ch.scheduleUploads ?? false,
        onProgress: (stage, msg, pct) => {
          console.log(`    [${stage}]${typeof pct === 'number' ? ` (${pct}%)` : ''} ${msg}`);
        },
      });
      processedThisRun++;
    }
  }

  // 2) Check direct URLs list
  for (const item of sources.urls || []) {
    if (!item.url?.trim()) continue;
    if (processedThisRun >= maxNewVideosPerRun) break;
    if (state.processedSources[item.url]) {
      console.log(`[Radar] [Atlandı - zaten işlendi] ${item.url}`);
      continue;
    }

    console.log(`\n[Radar] Doğrudan URL işleniyor: ${item.label || item.url}`);
    await runPipeline({
      sourceUrl: item.url,
      cropMode: item.mode || 'split',
      webcamPreset: item.webcam || 'bottom-left',
      maxClips: item.maxClips ?? 3,
      autoUpload: item.autoUpload ?? false,
      privacy: item.privacy || 'public',
      scheduleUploads: item.scheduleUploads ?? false,
      onProgress: (stage, msg, pct) => {
        console.log(`  [${stage}]${typeof pct === 'number' ? ` (${pct}%)` : ''} ${msg}`);
      },
    });
    processedThisRun++;
  }

  console.log(`\n[Radar] Tarama tamamlandı. Bu turda işlenen yeni video: ${processedThisRun}`);
}
