import fs from 'node:fs';
import path from 'node:path';
import { TEMP_DIR } from './config.js';
import { runProcess } from './utils/ffmpeg.js';

export interface LiveClipCandidate {
  platform: 'kick' | 'twitch';
  id: string;
  streamerName: string;
  title: string;
  views: number;
  durationSec: number;
  mediaUrl: string;
  createdAtIso: string;
}

/**
 * Fetches top-viewed Kick clips from the last 24h (or week) using Kick's public v2 clips endpoint.
 * Zero API key required. Completely fail-safe: returns [] on any network/Cloudflare error.
 */
export async function fetchKickTopClips(
  slug: string,
  streamerName: string,
  minViews = 150
): Promise<LiveClipCandidate[]> {
  try {
    const out: LiveClipCandidate[] = [];
    const seenIds = new Set<string>();
    for (const windowKey of ['day', 'week']) {
      const url = `https://kick.com/api/v2/channels/${encodeURIComponent(slug)}/clips?sort=view&time=${windowKey}`;
      const res = await fetch(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        },
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) continue;
      const data = (await res.json()) as {
        clips?: Array<{
          id?: string;
          title?: string;
          views?: number;
          duration?: number;
          clip_url?: string;
          video_url?: string;
          created_at?: string;
        }>;
      };
      for (const c of data.clips || []) {
        const id = String(c.id || '').trim();
        const mediaUrl = String(c.video_url || c.clip_url || '').trim();
        const views = Number(c.views || 0);
        const durationSec = Number(c.duration || 0);
        if (!id || !mediaUrl || seenIds.has(id)) continue;
        if (views < minViews) continue;
        if (durationSec < 15 || durationSec > 55) continue;
        seenIds.add(id);
        out.push({
          platform: 'kick',
          id: `kick_${id}`,
          streamerName,
          title: String(c.title || `${streamerName} Kick Clip`).trim(),
          views,
          durationSec,
          mediaUrl,
          createdAtIso: String(c.created_at || new Date().toISOString()),
        });
      }
      if (out.length >= 3) break;
    }
    return out.sort((a, b) => b.views - a.views);
  } catch {
    return [];
  }
}

/**
 * Optional Twitch Helix API clip fetcher — automatically activates if TWITCH_CLIENT_ID and
 * TWITCH_CLIENT_SECRET are present in env/GitHub Secrets. Completely fail-safe otherwise.
 */
export async function fetchTwitchTopClips(
  login: string,
  streamerName: string,
  minViews = 200
): Promise<LiveClipCandidate[]> {
  const clientId = process.env.TWITCH_CLIENT_ID?.trim();
  const clientSecret = process.env.TWITCH_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) return [];

  try {
    const tokenRes = await fetch(
      `https://id.twitch.tv/oauth2/token?client_id=${encodeURIComponent(clientId)}&client_secret=${encodeURIComponent(clientSecret)}&grant_type=client_credentials`,
      { method: 'POST', signal: AbortSignal.timeout(10000) }
    );
    if (!tokenRes.ok) return [];
    const { access_token: token } = (await tokenRes.json()) as { access_token?: string };
    if (!token) return [];

    const headers = { 'Client-ID': clientId, Authorization: `Bearer ${token}` };
    const userRes = await fetch(`https://api.twitch.tv/helix/users?login=${encodeURIComponent(login)}`, {
      headers,
      signal: AbortSignal.timeout(10000),
    });
    if (!userRes.ok) return [];
    const userData = (await userRes.json()) as { data?: Array<{ id: string }> };
    const broadcasterId = userData.data?.[0]?.id;
    if (!broadcasterId) return [];

    const startedAt = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const clipsRes = await fetch(
      `https://api.twitch.tv/helix/clips?broadcaster_id=${broadcasterId}&started_at=${encodeURIComponent(startedAt)}&first=10`,
      { headers, signal: AbortSignal.timeout(10000) }
    );
    if (!clipsRes.ok) return [];
    const clipsData = (await clipsRes.json()) as {
      data?: Array<{
        id: string;
        url: string;
        title: string;
        view_count: number;
        duration: number;
        created_at: string;
      }>;
    };

    return (clipsData.data || [])
      .filter((c) => c.view_count >= minViews && c.duration >= 15 && c.duration <= 55)
      .map((c) => ({
        platform: 'twitch' as const,
        id: `twitch_${c.id}`,
        streamerName,
        title: c.title,
        views: c.view_count,
        durationSec: c.duration,
        mediaUrl: c.url,
        createdAtIso: c.created_at,
      }));
  } catch {
    return [];
  }
}

/**
 * Downloads a Kick HLS (.m3u8) or direct MP4 live clip cleanly to a local temp MP4 file (~2-4 seconds).
 */
export async function downloadKickClipToMp4(clip: LiveClipCandidate): Promise<string> {
  fs.mkdirSync(TEMP_DIR, { recursive: true });
  const outPath = path.join(TEMP_DIR, `live_${clip.id}_${Date.now()}.mp4`);
  await runProcess('ffmpeg', [
    '-y',
    '-i',
    clip.mediaUrl,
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
    outPath,
  ]);
  if (!fs.existsSync(outPath)) {
    throw new Error(`Canlı klip indirilemedi: ${clip.id}`);
  }
  return outPath;
}
