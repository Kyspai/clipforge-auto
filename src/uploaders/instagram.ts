import fs from 'node:fs';
import path from 'node:path';
import { PROFILE } from '../config.js';
import { HighlightClip } from '../types.js';
import { SocialUploader, UploadResult } from './base.js';

function cleanReelsTitle(raw: string): string {
  return raw
    .replace(/#(?:shorts|short|youtubeshorts|ytshorts)\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function buildReelsCaption(clip: HighlightClip, extraTags: string[] = []): string {
  const isEn = PROFILE === 'en';
  const title = cleanReelsTitle(clip.title || clip.hookText || 'ClipVex');
  const cta = (clip.outroCta || '').trim() ||
    (isEn ? 'Who was right here? Drop a comment 👇' : 'Sence kim haklı? Yorumlara yaz 👇');

  const banned = new Set(['shorts', 'short', 'youtubeshorts', 'ytshorts']);
  const baseTags = isEn
    ? ['reels', 'instagramreels', 'explore', 'streamhighlights', 'twitch', 'kick']
    : ['reels', 'instagramreels', 'kesfet', 'yayinkesitleri', 'twitchtr', 'kicktr'];

  const merged: string[] = [];
  const seen = new Set<string>();
  const addTag = (t: string) => {
    const clean = t
      .replace(/^#+/, '')
      .toLowerCase()
      .replace(/ğ/g, 'g')
      .replace(/ü/g, 'u')
      .replace(/ş/g, 's')
      .replace(/ı/g, 'i')
      .replace(/ö/g, 'o')
      .replace(/ç/g, 'c')
      .replace(/[^a-z0-9_]/g, '');
    if (!clean || banned.has(clean) || seen.has(clean)) return;
    seen.add(clean);
    merged.push(`#${clean}`);
  };

  for (const t of baseTags) addTag(t);
  for (const t of extraTags) addTag(t);
  for (const t of clip.hashtags || []) addTag(t);

  const finalTags = merged.slice(0, 10).join(' ');
  return `${title}\n\n${cta}\n\n${finalTags}`.slice(0, 2100);
}

async function uploadToTempPublicHost(videoPath: string): Promise<string> {
  const buf = fs.readFileSync(videoPath);
  const fileName = path.basename(videoPath) || 'reel.mp4';

  // Primary: Litterbox (1h temporary direct HTTPS MP4 host)
  try {
    const form = new FormData();
    form.append('reqtype', 'fileupload');
    form.append('time', '1h');
    form.append('fileToUpload', new Blob([buf], { type: 'video/mp4' }), fileName);

    const res = await fetch('https://litterbox.catbox.moe/resources/internals/api.php', {
      method: 'POST',
      body: form,
    });
    const url = (await res.text()).trim();
    if (res.ok && /^https:\/\//.test(url)) {
      return url;
    }
    throw new Error(`Litterbox HTTP ${res.status}: ${url.slice(0, 120)}`);
  } catch (err) {
    console.warn('[InstagramUploader] Litterbox failed, trying tmpfiles.org:', err instanceof Error ? err.message : err);
  }

  // Fallback: tmpfiles.org
  const form2 = new FormData();
  form2.append('file', new Blob([buf], { type: 'video/mp4' }), fileName);
  const res2 = await fetch('https://tmpfiles.org/api/v1/upload', {
    method: 'POST',
    body: form2,
  });
  const json2 = (await res2.json()) as { status?: string; data?: { url?: string } };
  const rawUrl = json2?.data?.url || '';
  if (!res2.ok || !rawUrl) {
    throw new Error(`Temp host upload failed (tmpfiles HTTP ${res2.status})`);
  }
  return rawUrl.replace(/^http:\/\//, 'https://').replace('tmpfiles.org/', 'tmpfiles.org/dl/');
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class InstagramUploader implements SocialUploader {
  readonly platform = 'instagram' as const;

  private getCredentials() {
    const accessToken = (process.env.IG_ACCESS_TOKEN || '').trim();
    const userId = (process.env.IG_USER_ID || '').trim();
    return { accessToken, userId };
  }

  isConfigured(): boolean {
    const { accessToken, userId } = this.getCredentials();
    return Boolean(accessToken && userId);
  }

  isAuthenticated(): boolean {
    return this.isConfigured();
  }

  async upload(params: {
    videoPath: string;
    clip: HighlightClip;
    extraTags?: string[];
  }): Promise<UploadResult> {
    const { accessToken, userId } = this.getCredentials();
    if (!accessToken || !userId) {
      throw new Error('IG_ACCESS_TOKEN veya IG_USER_ID eksik.');
    }

    // Automatically route Instagram Login tokens (IGAA...) vs Meta Graph tokens (EAA...)
    const apiBase = accessToken.startsWith('IG')
      ? 'https://graph.instagram.com/v21.0'
      : 'https://graph.facebook.com/v21.0';

    const videoUrl = await uploadToTempPublicHost(params.videoPath);
    const caption = buildReelsCaption(params.clip, params.extraTags || []);

    // Step 1: Create Reels media container
    const createParams = new URLSearchParams({
      media_type: 'REELS',
      video_url: videoUrl,
      caption,
      share_to_feed: 'true',
      access_token: accessToken,
    });
    const createRes = await fetch(`${apiBase}/${userId}/media`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: createParams.toString(),
    });
    const createJson = (await createRes.json()) as { id?: string; error?: { message?: string } };
    if (!createRes.ok || !createJson.id) {
      throw new Error(`Instagram container hatası: ${createJson?.error?.message || createRes.status}`);
    }
    const creationId = createJson.id;

    // Step 2: Poll container processing status (up to 120s)
    let ready = false;
    for (let attempt = 0; attempt < 24; attempt++) {
      await sleep(5000);
      const stRes = await fetch(
        `${apiBase}/${creationId}?fields=status_code,status&access_token=${encodeURIComponent(accessToken)}`
      );
      const stJson = (await stRes.json()) as { status_code?: string; status?: string; error?: { message?: string } };
      const code = (stJson.status_code || '').toUpperCase();
      if (code === 'FINISHED' || code === 'PUBLISHED') {
        ready = true;
        break;
      }
      if (code === 'ERROR' || code === 'EXPIRED') {
        throw new Error(`Instagram video işleme hatası: ${stJson.status || code}`);
      }
    }
    if (!ready) {
      throw new Error('Instagram Reels video işleme zaman aşımına uğradı (120s).');
    }

    // Step 3: Publish Reel
    const pubParams = new URLSearchParams({
      creation_id: creationId,
      access_token: accessToken,
    });
    const pubRes = await fetch(`${apiBase}/${userId}/media_publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: pubParams.toString(),
    });
    const pubJson = (await pubRes.json()) as { id?: string; error?: { message?: string } };
    if (!pubRes.ok || !pubJson.id) {
      throw new Error(`Instagram yayınlama hatası: ${pubJson?.error?.message || pubRes.status}`);
    }
    const mediaId = pubJson.id;

    // Step 4: Try to fetch permalink
    let url = `https://www.instagram.com/reel/${mediaId}/`;
    try {
      const linkRes = await fetch(
        `${apiBase}/${mediaId}?fields=permalink&access_token=${encodeURIComponent(accessToken)}`
      );
      const linkJson = (await linkRes.json()) as { permalink?: string };
      if (linkJson?.permalink) url = linkJson.permalink;
    } catch {
      // Fallback URL is fine
    }

    return {
      platform: 'instagram',
      videoId: mediaId,
      url,
      privacy: 'public',
      uploadedAt: new Date().toISOString(),
    };
  }
}
