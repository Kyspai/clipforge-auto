import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensureDirectories, getEnv, INPUT_DIR, loadConfig, OUTPUT_DIR, ROOT_DIR } from './config.js';
import { runPipeline } from './pipeline/runner.js';
import { CropMode, RenderedClip, WebcamPreset, YoutubePrivacy } from './types.js';
import { YoutubeUploader } from './uploaders/youtube.js';
import { loadState, recordClip } from './utils/state.js';
import { findYtDlpBinary } from './utils/ytdlp.js';

interface JobState {
  id: string;
  status: 'running' | 'completed' | 'failed';
  stage: string;
  percent: number;
  logs: string[];
  clips: RenderedClip[];
  error?: string;
}

export function startWebServer(): void {
  ensureDirectories();
  const app = express();
  const env = getEnv();
  const jobs = new Map<string, JobState>();
  const yt = new YoutubeUploader();

  app.use(express.json());
  app.use(express.static(path.join(ROOT_DIR, 'public')));
  app.use('/media/output', express.static(OUTPUT_DIR));

  app.get('/api/status', (_req, res) => {
    res.json({
      geminiConfigured: Boolean(env.geminiApiKey),
      youtubeConfigured: yt.isConfigured(),
      youtubeAuthenticated: yt.isAuthenticated(),
      ytDlpInstalled: Boolean(findYtDlpBinary()),
      config: loadConfig(),
    });
  });

  app.get('/api/input-files', (_req, res) => {
    const files = fs
      .readdirSync(INPUT_DIR)
      .filter((f) => /\.(mp4|mkv|mov|webm)$/i.test(f))
      .map((name) => ({
        name,
        fullPath: path.join(INPUT_DIR, name),
        sizeMb: Math.round((fs.statSync(path.join(INPUT_DIR, name)).size / (1024 * 1024)) * 10) / 10,
      }));
    res.json({ files });
  });

  app.get('/api/clips', (_req, res) => {
    const state = loadState();
    const clips = state.clips
      .filter((c) => fs.existsSync(c.videoPath))
      .map((c) => ({
        ...c,
        videoUrl: `/media/output/${encodeURIComponent(path.basename(c.videoPath))}`,
      }));
    res.json({ clips });
  });

  app.post('/api/process', (req, res) => {
    const {
      sourceUrl,
      localFileName,
      cropMode,
      webcamPreset,
      maxClips,
      autoUpload,
      privacy,
    } = req.body as {
      sourceUrl?: string;
      localFileName?: string;
      cropMode?: CropMode;
      webcamPreset?: WebcamPreset;
      maxClips?: number;
      autoUpload?: boolean;
      privacy?: YoutubePrivacy;
    };

    if (!sourceUrl && !localFileName) {
      res.status(400).json({ error: 'Bir URL veya input/ klasöründen bir video dosyası seçin.' });
      return;
    }

    const sourcePath = localFileName ? path.join(INPUT_DIR, path.basename(localFileName)) : undefined;
    const jobId = crypto.randomBytes(6).toString('hex');
    const job: JobState = {
      id: jobId,
      status: 'running',
      stage: 'init',
      percent: 0,
      logs: ['İşlem başlatıldı...'],
      clips: [],
    };
    jobs.set(jobId, job);

    void runPipeline({
      sourceUrl: sourceUrl?.trim() || undefined,
      sourcePath,
      cropMode,
      webcamPreset,
      maxClips: maxClips ? Number(maxClips) : undefined,
      autoUpload: Boolean(autoUpload),
      privacy,
      onProgress: (stage, message, percent) => {
        job.stage = stage;
        if (typeof percent === 'number') job.percent = percent;
        job.logs.push(`[${stage}] ${message}`);
      },
    })
      .then((clips) => {
        job.status = 'completed';
        job.percent = 100;
        job.clips = clips;
      })
      .catch((err) => {
        job.status = 'failed';
        job.error = err instanceof Error ? err.message : String(err);
        job.logs.push(`[ERROR] ${job.error}`);
      });

    res.json({ jobId });
  });

  app.get('/api/jobs/:id', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'İşlem bulunamadı.' });
      return;
    }
    res.json(job);
  });

  app.post('/api/clips/:id/upload-youtube', async (req, res) => {
    try {
      const state = loadState();
      const target = state.clips.find((c) => c.clip.id === req.params.id);
      if (!target) {
        res.status(404).json({ error: 'Klip bulunamadı.' });
        return;
      }
      if (!yt.isAuthenticated()) {
        res.status(400).json({
          error: 'YouTube hesabı bağlı değil. Terminalde `npm run auth:youtube` çalıştırın.',
        });
        return;
      }

      const config = loadConfig();
      const privacy = (req.body?.privacy as YoutubePrivacy) || config.upload.youtubePrivacy;
      const up = await yt.upload({
        videoPath: target.videoPath,
        clip: target.clip,
        privacy,
        categoryId: config.upload.youtubeCategoryId,
        extraTags: config.upload.defaultTags,
      });

      target.uploaded = {
        ...target.uploaded,
        youtube: {
          videoId: up.videoId,
          url: up.url,
          privacy,
          uploadedAt: up.uploadedAt,
        },
      };
      recordClip(target);
      fs.writeFileSync(target.metadataPath, JSON.stringify(target, null, 2), 'utf-8');

      res.json({ uploaded: target.uploaded.youtube });
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.listen(env.uiPort, () => {
    console.log(`\nClipForge Auto Kontrol Paneli hazır: http://localhost:${env.uiPort}\n`);
  });
}
