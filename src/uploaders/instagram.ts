import fs from 'node:fs';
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

    const apiBase = accessToken.startsWith('IG')
      ? 'https://graph.instagram.com/v21.0'
      : 'https://graph.facebook.com/v21.0';

    const videoBuf = fs.readFileSync(params.videoPath);
    const caption = buildReelsCaption(params.clip, params.extraTags || []);

    // Step 1 & 2: Create a fresh resumable container per attempt so retries never hit a locked/stale container!
    let creationId = '';
    let upOk = false;
    let lastUpErr = '';
    for (let tryIdx = 0; tryIdx < 2; tryIdx++) {
      const createParams = new URLSearchParams({
        media_type: 'REELS',
        upload_type: 'resumable',
        caption,
        share_to_feed: 'true',
        access_token: accessToken,
      });
      const createRes = await fetch(`${apiBase}/${userId}/media`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: createParams.toString(),
      });
      const createJson = (await createRes.json()) as {
        id?: string;
        uri?: string;
        error?: { message?: string };
      };
      if (!createRes.ok || !createJson.id) {
        lastUpErr = `Container HTTP ${createRes.status}: ${createJson?.error?.message || 'unknown'}`;
        if (tryIdx === 0) await sleep(5000);
        continue;
      }
      creationId = createJson.id;
      const uploadUri = createJson.uri || `https://rupload.facebook.com/ig-api-upload/v21.0/${creationId}`;
      await sleep(1000);
      const upRes = await fetch(uploadUri, {
        method: 'POST',
        headers: {
          Authorization: `OAuth ${accessToken}`,
          offset: '0',
          file_size: String(videoBuf.length),
          'Content-Type': 'application/octet-stream',
        },
        body: videoBuf,
      });
      const upText = await upRes.text();
      if (upRes.ok) {
        upOk = true;
        break;
      }
      lastUpErr = `HTTP ${upRes.status}: ${upText.slice(0, 200)}`;
      if (tryIdx === 0) await sleep(5000);
    }
    if (!upOk || !creationId) {
      throw new Error(`Meta rupload hatası (${lastUpErr})`);
    }

    // Step 3: Poll container processing status (up to 150s)
    let ready = false;
    let lastStatus = 'UNKNOWN';
    for (let attempt = 0; attempt < 30; attempt++) {
      await sleep(5000);
      const stRes = await fetch(
        `${apiBase}/${creationId}?fields=status_code,status&access_token=${encodeURIComponent(accessToken)}`
      );
      const stJson = (await stRes.json()) as { status_code?: string; status?: string; error?: { message?: string } };
      const code = (stJson.status_code || '').toUpperCase();
      lastStatus = `${code} (${stJson.status || ''})`;
      if (code === 'FINISHED' || code === 'PUBLISHED') {
        ready = true;
        break;
      }
      if (code === 'ERROR' || code === 'EXPIRED') {
        throw new Error(`Instagram video işleme hatası: ${lastStatus}`);
      }
    }
    if (!ready) {
      throw new Error(`Instagram Reels video işleme zaman aşımına uğradı (150s, son durum: ${lastStatus}).`);
    }

    // Step 4: Publish Reel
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

    // Step 5: Fetch permalink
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
