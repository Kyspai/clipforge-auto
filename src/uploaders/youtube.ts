import fs from 'node:fs';
import http from 'node:http';
import { URL } from 'node:url';
import { google } from 'googleapis';
import { getEnv, PROFILE, YOUTUBE_TOKENS_PATH } from '../config.js';
import { HighlightClip, YoutubePrivacy } from '../types.js';
import { SocialUploader, UploadResult } from './base.js';

const YOUTUBE_SCOPES = ['https://www.googleapis.com/auth/youtube.upload'];

function createOAuthClient() {
  const { youtubeClientId, youtubeClientSecret, youtubeRedirectUri } = getEnv();
  if (!youtubeClientId || !youtubeClientSecret) {
    throw new Error(
      'YOUTUBE_CLIENT_ID ve YOUTUBE_CLIENT_SECRET .env dosyasında tanımlı değil.'
    );
  }
  return new google.auth.OAuth2(youtubeClientId, youtubeClientSecret, youtubeRedirectUri);
}

export class YoutubeUploader implements SocialUploader {
  readonly platform = 'youtube' as const;

  isConfigured(): boolean {
    const { youtubeClientId, youtubeClientSecret } = getEnv();
    return Boolean(youtubeClientId && youtubeClientSecret);
  }

  private loadSavedTokens(): Record<string, unknown> | null {
    const envRaw = process.env.YOUTUBE_TOKENS_JSON?.trim();
    if (envRaw) {
      try {
        return JSON.parse(envRaw);
      } catch {
        // Also support base64-encoded JSON in GitHub Secrets
        return JSON.parse(Buffer.from(envRaw, 'base64').toString('utf-8'));
      }
    }
    if (fs.existsSync(YOUTUBE_TOKENS_PATH)) {
      return JSON.parse(fs.readFileSync(YOUTUBE_TOKENS_PATH, 'utf-8'));
    }
    return null;
  }

  isAuthenticated(): boolean {
    return this.isConfigured() && Boolean(this.loadSavedTokens());
  }

  /**
   * Starts a one-time local OAuth2 callback server so the user can authorize
   * their YouTube channel in the browser and save tokens.json locally.
   */
  async authenticate(onAuthUrl?: (url: string) => void): Promise<void> {
    const oauth2Client = createOAuthClient();
    const { youtubeRedirectUri } = getEnv();
    const parsedRedirect = new URL(youtubeRedirectUri);
    const port = Number(parsedRedirect.port || 3457);
    const callbackPath = parsedRedirect.pathname || '/oauth2callback';

    const authUrl = oauth2Client.generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: YOUTUBE_SCOPES,
    });

    onAuthUrl?.(authUrl);

    await new Promise<void>((resolve, reject) => {
      const server = http.createServer(async (req, res) => {
        try {
          if (!req.url) return;
          const reqUrl = new URL(req.url, `http://localhost:${port}`);
          if (reqUrl.pathname !== callbackPath) {
            res.writeHead(404);
            res.end('Not found');
            return;
          }

          const code = reqUrl.searchParams.get('code');
          const error = reqUrl.searchParams.get('error');
          if (error) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<h2>YouTube yetkilendirme reddedildi: ${error}</h2>`);
            server.close();
            reject(new Error(`OAuth error: ${error}`));
            return;
          }
          if (!code) {
            res.writeHead(400);
            res.end('Missing code');
            return;
          }

          const { tokens } = await oauth2Client.getToken(code);
          fs.writeFileSync(YOUTUBE_TOKENS_PATH, JSON.stringify(tokens, null, 2), 'utf-8');

          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          res.end(
            '<h2>YouTube bağlantısı başarılı!</h2><p>Bu sekmeyi kapatıp otomasyona dönebilirsiniz.</p>'
          );
          server.close();
          resolve();
        } catch (err) {
          server.close();
          reject(err);
        }
      });

      server.listen(port, () => {
        console.log(`\nOAuth dinleyici başlatıldı: http://localhost:${port}${callbackPath}`);
        console.log(`Tarayıcıda şu adresi açıp YouTube hesabınızı bağlayın:\n${authUrl}\n`);
      });
    });
  }

  async upload(params: {
    videoPath: string;
    clip: HighlightClip;
    privacy?: YoutubePrivacy;
    publishAtIso?: string;
    categoryId?: string;
    extraTags?: string[];
  }): Promise<UploadResult> {
    const savedTokens = this.loadSavedTokens();
    if (!savedTokens) {
      throw new Error(
        'YouTube hesabı bağlı değil. Yerelde `npm run auth:youtube` çalıştırın veya GitHub Secrets içine YOUTUBE_TOKENS_JSON ekleyin.'
      );
    }

    const oauth2Client = createOAuthClient();
    oauth2Client.setCredentials(savedTokens);

    oauth2Client.on('tokens', (newTokens) => {
      if (!process.env.YOUTUBE_TOKENS_JSON) {
        const merged = { ...savedTokens, ...newTokens };
        fs.writeFileSync(YOUTUBE_TOKENS_PATH, JSON.stringify(merged, null, 2), 'utf-8');
      }
    });

    const youtube = google.youtube({ version: 'v3', auth: oauth2Client });

    const isScheduled = Boolean(params.publishAtIso);
    const privacy = isScheduled ? 'private' : params.privacy || 'public';
    const rawTags = [...(params.clip.hashtags || []), ...(params.extraTags || []), 'shorts'];
    const uniqueTags = Array.from(new Set(rawTags.map((t) => t.replace(/^#/, '').trim()).filter(Boolean)));

    // Ensure #Shorts appears in title or description for Shorts feed indexing
    const baseTitle = params.clip.title.slice(0, 88).trim();
    const title = baseTitle.toLowerCase().includes('#shorts') ? baseTitle : `${baseTitle} #Shorts`;

    const hashtagLine = uniqueTags
      .slice(0, 4)
      .map((t) => `#${t.replace(/\s+/g, '')}`)
      .join(' ');
    const description = `${params.clip.description}\n\n${hashtagLine}`.trim();

    const statusBody: Record<string, unknown> = {
      privacyStatus: privacy,
      selfDeclaredMadeForKids: false,
    };
    if (params.publishAtIso) {
      statusBody.publishAt = params.publishAtIso;
    }

    const response = await youtube.videos.insert({
      part: ['snippet', 'status'],
      requestBody: {
        snippet: {
          title,
          description,
          tags: uniqueTags.slice(0, 15),
          defaultLanguage: PROFILE === 'en' ? 'en' : 'tr',
          defaultAudioLanguage: PROFILE === 'en' ? 'en' : 'tr',
          categoryId: params.categoryId || '20', // 20 = Gaming
        },
        status: statusBody,
      },
      media: {
        body: fs.createReadStream(params.videoPath),
      },
    });

    const videoId = response.data.id || '';
    if (!videoId) {
      throw new Error('YouTube API video ID döndürmedi.');
    }

    // Optional unique creator first comment to spark early Shorts engagement (100% fail-safe)
    const commentText = (params.clip.outroCta || '').trim();
    if (privacy === 'public' && commentText.length >= 6) {
      try {
        await youtube.commentThreads.insert({
          part: ['snippet'],
          requestBody: {
            snippet: {
              videoId,
              topLevelComment: {
                snippet: {
                  textOriginal: commentText,
                },
              },
            },
          },
        });
        console.log(`[YouTube] İlk yorum eklendi: ${commentText}`);
      } catch (cmtErr) {
        console.warn(
          `[YouTube] İlk yorum atlandı (izin/kota): ${cmtErr instanceof Error ? cmtErr.message.slice(0, 120) : cmtErr}`
        );
      }
    }

    return {
      platform: 'youtube',
      videoId,
      url: `https://youtube.com/shorts/${videoId}`,
      privacy,
      uploadedAt: new Date().toISOString(),
    };
  }

  async uploadLongForm(params: {
    videoPath: string;
    title: string;
    description: string;
    tags: string[];
    privacy?: YoutubePrivacy;
    categoryId?: string;
  }): Promise<UploadResult> {
    const savedTokens = this.loadSavedTokens();
    if (!savedTokens) {
      throw new Error('YouTube hesabı bağlı değil (YOUTUBE_TOKENS_JSON eksik).');
    }
    const oauth2Client = createOAuthClient();
    oauth2Client.setCredentials(savedTokens);
    const youtube = google.youtube({ version: 'v3', auth: oauth2Client });
    const privacy = params.privacy || 'public';

    const response = await youtube.videos.insert({
      part: ['snippet', 'status'],
      requestBody: {
        snippet: {
          title: params.title.slice(0, 98).trim(),
          description: params.description.slice(0, 4900).trim(),
          tags: params.tags.slice(0, 15),
          categoryId: params.categoryId || '20',
        },
        status: {
          privacyStatus: privacy,
          selfDeclaredMadeForKids: false,
        },
      },
      media: {
        body: fs.createReadStream(params.videoPath),
      },
    });

    const videoId = response.data.id || '';
    if (!videoId) throw new Error('YouTube API video ID döndürmedi.');

    return {
      platform: 'youtube',
      videoId,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      privacy,
      uploadedAt: new Date().toISOString(),
    };
  }
}
