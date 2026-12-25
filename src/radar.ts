import fs from 'node:fs';
import path from 'node:path';
import { SOURCES_PATH, WEIGHTS_PATH } from './config.js';
import { runPipeline } from './pipeline/runner.js';
import { CropMode, WebcamPreset, YoutubePrivacy } from './types.js';
import { runProcess } from './utils/ffmpeg.js';
import { loadState, markSourceProcessed } from './utils/state.js';
import { ensureYtDlp, getCookieArgs } from './utils/ytdlp.js';
import {
  downloadKickClipToMp4,
  fetchKickTopClips,
  fetchTwitchTopClips,
  LiveClipCandidate,
} from './liveClips.js';

export interface ChannelSource {
  label: string;
  channelUrl: string;
  kickSlug?: string;
  twitchLogin?: string;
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
  timestampSec: number;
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
    '%(id)s|||%(url)s|||%(title)s|||%(timestamp)s',
    channelUrl,
  ]);

  const videos: DiscoveredVideo[] = [];
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (!line || !line.includes('|||')) continue;
    const [id, rawUrl, title, rawTs] = line.split('|||');
    if (!id) continue;
    const url = rawUrl.startsWith('http')
      ? rawUrl
      : `https://www.youtube.com/watch?v=${id}`;
    const parsedTs = Number.parseInt(rawTs || '0', 10);
    videos.push({
      id: id.trim(),
      url: url.trim(),
      title: (title || id).trim(),
      timestampSec: Number.isFinite(parsedTs) ? parsedTs : 0,
    });
  }
  return videos;
}

/**
 * 7/24 Channel Radar: checks all configured channels and URLs in sources.json,
 * skips already-processed videos via state.json, and runs the zero-download clip pipeline
 * on every newly discovered video!
 */
export async function runChannelRadar(maxNewVideosPerRun = 2): Promise<void> {
  const sourcesPath = SOURCES_PATH;
  if (!fs.existsSync(sourcesPath)) {
    throw new Error('sources.json bulunamadı.');
  }

  const sources = JSON.parse(fs.readFileSync(sourcesPath, 'utf-8')) as SourcesConfig;
  const state = loadState();
  let processedThisRun = 0;

  // 0) FAIL-SAFE LIVE CLIP RADAR (Kick public API + optional Twitch Helix API):
  // Grabs proven viral viewer-cut clips from the last 24h BEFORE YouTube VODs even exist!
  // If Kick/Twitch is blocked, has no keys, or has no qualifying clips, silently falls back to YouTube VOD Radar below!
  try {
    const liveCandidates: Array<{ clip: LiveClipCandidate; ch: ChannelSource }> = [];
    for (const ch of sources.channels || []) {
      const cleanName = ch.label.replace(/\s*\(.*?\)\s*/g, '').trim();
      if (ch.kickSlug) {
        const kickClips = await fetchKickTopClips(ch.kickSlug, cleanName, 100);
        for (const c of kickClips) {
          if (!state.processedSources[c.id]) {
            liveCandidates.push({ clip: c, ch });
          }
        }
      }
      if (ch.twitchLogin) {
        const twClips = await fetchTwitchTopClips(ch.twitchLogin, cleanName, 200);
        for (const c of twClips) {
          if (!state.processedSources[c.id]) {
            liveCandidates.push({ clip: c, ch });
          }
        }
      }
    }

    // Pick the single highest-viewed fresh live clip across all monitored streamers!
    liveCandidates.sort((a, b) => b.clip.views - a.clip.views);
    for (const item of liveCandidates) {
      if (processedThisRun >= maxNewVideosPerRun) break;
      const { clip, ch } = item;
      console.log(
        `\n[Canlı Klip Radarı] [${clip.platform.toUpperCase()}] ${clip.streamerName} — "${clip.title}" (${clip.views} izlenme, ${clip.durationSec}s)`
      );
      let tempMp4 = '';
      try {
        if (clip.platform === 'kick') {
          tempMp4 = await downloadKickClipToMp4(clip);
          await runPipeline({
            sourcePath: tempMp4,
            streamerName: clip.streamerName,
            cropMode: ch.mode || 'split',
            webcamPreset: ch.webcam || 'bottom-left',
            maxClips: 1,
            autoUpload: ch.autoUpload ?? false,
            privacy: ch.privacy || 'public',
            scheduleUploads: ch.scheduleUploads ?? false,
            onProgress: (stage, msg, pct) => {
              console.log(`    [${stage}]${typeof pct === 'number' ? ` (${pct}%)` : ''} ${msg}`);
            },
          });
        } else {
          await runPipeline({
            sourceUrl: clip.mediaUrl,
            streamerName: clip.streamerName,
            cropMode: ch.mode || 'split',
            webcamPreset: ch.webcam || 'bottom-left',
            maxClips: 1,
            autoUpload: ch.autoUpload ?? false,
            privacy: ch.privacy || 'public',
            scheduleUploads: ch.scheduleUploads ?? false,
            onProgress: (stage, msg, pct) => {
              console.log(`    [${stage}]${typeof pct === 'number' ? ` (${pct}%)` : ''} ${msg}`);
            },
          });
        }
        markSourceProcessed(clip.id, [clip.id]);
        processedThisRun++;
      } catch (clipErr) {
        console.warn(
          `[Canlı Klip Radarı] ${clip.id} işlenemedi, YouTube VOD yedeğine düşülüyor:`,
          clipErr instanceof Error ? clipErr.message.slice(0, 120) : clipErr
        );
      } finally {
        if (tempMp4 && fs.existsSync(tempMp4)) fs.unlinkSync(tempMp4);
      }
    }
  } catch (liveErr) {
    console.warn(
      '[Canlı Klip Radarı] Kick/Twitch erişilemedi — mevcut YouTube VOD radarı kesintisiz devam ediyor:',
      liveErr instanceof Error ? liveErr.message.slice(0, 120) : liveErr
    );
  }

  // 1) Scan all monitored YouTube channels (fail-safe primary/fallback engine)
  const channels = sources.channels || [];
  const rotationOffset = channels.length > 0 ? Math.floor(Date.now() / (6 * 3600 * 1000)) % channels.length : 0;
  const orderedChannels =
    channels.length > 0
      ? [...channels.slice(rotationOffset), ...channels.slice(0, rotationOffset)]
      : [];

  interface CandidateItem {
    ch: ChannelSource;
    cleanStreamerName: string;
    vid: DiscoveredVideo;
    channelRank: number;
  }

  const candidates: CandidateItem[] = [];
  for (let cIdx = 0; cIdx < orderedChannels.length; cIdx++) {
    const ch = orderedChannels[cIdx];
    if (!ch.channelUrl?.trim()) continue;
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
      if (state.processedSources[vid.url] || state.processedSources[vid.id]) {
        console.log(`  [Atlandı - zaten işlendi] ${vid.title}`);
        continue;
      }
      candidates.push({ ch, cleanStreamerName, vid, channelRank: cIdx });
    }
  }

  // Load optional self-optimizing streamer performance weights (written by `npm run report`)
  const weightsPath = WEIGHTS_PATH;
  let streamerWeights: Record<string, number> = {};
  if (fs.existsSync(weightsPath)) {
    try {
      streamerWeights = JSON.parse(fs.readFileSync(weightsPath, 'utf-8')) as Record<string, number>;
    } catch {
      streamerWeights = {};
    }
  }

  // Freshness + Self-Optimizing Performance Priority:
  // Fresh videos (< 36h) always jump ahead; within similar freshness, higher-performing streamers win!
  candidates.sort((a, b) => {
    const nowSec = Date.now() / 1000;
    const aFresh = a.vid.timestampSec > 0 && nowSec - a.vid.timestampSec < 36 * 3600 ? 1 : 0;
    const bFresh = b.vid.timestampSec > 0 && nowSec - b.vid.timestampSec < 36 * 3600 ? 1 : 0;
    if (bFresh !== aFresh) return bFresh - aFresh;
    const aWeight = streamerWeights[a.cleanStreamerName.toLowerCase()] ?? 1.0;
    const bWeight = streamerWeights[b.cleanStreamerName.toLowerCase()] ?? 1.0;
    if (Math.abs(bWeight - aWeight) >= 0.15) return bWeight - aWeight;
    if (b.vid.timestampSec !== a.vid.timestampSec) return b.vid.timestampSec - a.vid.timestampSec;
    return a.channelRank - b.channelRank;
  });

  for (const item of candidates) {
    if (processedThisRun >= maxNewVideosPerRun) break;
    const { ch, cleanStreamerName, vid } = item;
    const ageHours = vid.timestampSec > 0 ? Math.round((Date.now() / 1000 - vid.timestampSec) / 3600) : null;
    console.log(
      `\n[Radar] [Taze Öncelikli Seçim!] ${cleanStreamerName} — ${vid.title}${ageHours !== null ? ` (${ageHours} saat önce yüklendi)` : ''} (${vid.url})`
    );
    try {
      const produced = await runPipeline({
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
      if (!produced || produced.length === 0) {
        console.log(`[Radar] Kalite barajını geçen klip çıkmadı (${vid.title}) — sıradaki yayıncıya geçiliyor...`);
        markSourceProcessed(vid.id, []);
        continue;
      }
      processedThisRun++;
    } catch (vidErr) {
      const errMsg = vidErr instanceof Error ? vidErr.message : String(vidErr);
      console.warn(`[Radar] Video atlandi (${vid.title}): ${errMsg.slice(0, 160)}`);
      if (/This content isn|Private video|Members-only|Video unavailable|Premieres in|live event will begin/i.test(errMsg)) {
        markSourceProcessed(vid.id, []);
        continue;
      }
      throw vidErr;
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
