import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ensureDirectories, OUTPUT_DIR, TEMP_DIR } from './config.js';
import { YoutubeUploader } from './uploaders/youtube.js';
import { probeVideo, runProcess } from './utils/ffmpeg.js';
import { loadState, saveState } from './utils/state.js';
import { downloadVideoSection, ensureYtDlp } from './utils/ytdlp.js';

interface CompilationCandidate {
  clipId: string;
  youtubeShortId: string;
  sourceUrl: string;
  title: string;
  startSec: number;
  endSec: number;
  viralityScore: number;
  realViews: number;
  realLikes: number;
  createdAt: string;
}

function formatChapterTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function escapeDrawtext(text: string): string {
  return text
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/:/g, '\\:')
    .replace(/%/g, '\\%')
    .replace(/[\r\n]+/g, ' ')
    .trim();
}

function resolveLinuxFont(): string {
  const candidates = [
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return '';
}

function fetchShortLiveStats(ytdlpBin: string, videoId: string): { views: number; likes: number } {
  try {
    const out = execFileSync(
      ytdlpBin,
      ['--dump-json', '--no-warnings', '--ignore-no-formats-error', `https://www.youtube.com/shorts/${videoId}`],
      { encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 }
    );
    const d = JSON.parse(out.trim().split('\n').pop() || '{}') as Record<string, unknown>;
    return {
      views: Number(d.view_count || 0),
      likes: Number(d.like_count || 0),
    };
  } catch {
    return { views: 0, likes: 0 };
  }
}

/**
 * Clean, zero-bumper horizontal segment:
 * - Crisp 1920x1080 30fps with ultra-snappy 0.12s visual/audio micro-fade (no jarring clicks, no ugly black screens!)
 * - Minimal top-left streamer pill that shows ONLY for the first 3.5 seconds so it never blocks game HUD
 */
async function normalizeCleanHorizontalSegment(
  inputPath: string,
  badgeText: string,
  outPath: string
): Promise<number> {
  const rawProbe = await probeVideo(inputPath);
  const dur = Math.max(2, rawProbe.durationSec || 25);
  const fadeOutStart = Math.max(0.5, dur - 0.14).toFixed(2);
  const fontFile = resolveLinuxFont();
  const fontArg = fontFile ? `:fontfile='${fontFile}'` : '';
  const cleanBadge = escapeDrawtext(badgeText.slice(0, 22).toUpperCase());

  const vf = [
    'scale=1920:1080:force_original_aspect_ratio=decrease',
    'pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=black',
    'fps=30',
    'setsar=1',
    `drawbox=x=36:y=32:w=300:h=50:color=black@0.58:t=fill:enable='between(t,0.15,3.5)'`,
    `drawtext=text='${cleanBadge}'${fontArg}:fontsize=25:fontcolor=#FFD600:x=54:y=45:enable='between(t,0.15,3.5)'`,
    'fade=t=in:st=0:d=0.12',
    `fade=t=out:st=${fadeOutStart}:d=0.12`,
  ].join(',');

  const af = [
    'aresample=48000:async=1,aformat=sample_fmts=fltp:channel_layouts=stereo,acompressor=threshold=-18dB:ratio=2.5:attack=10:release=120:makeup=2dB,alimiter=limit=0.95',
    'afade=t=in:st=0:d=0.08',
    `afade=t=out:st=${fadeOutStart}:d=0.10`,
  ].join(',');

  await runProcess('ffmpeg', [
    '-y',
    '-i', inputPath,
    '-vf', vf,
    '-af', af,
    '-c:v', 'libx264',
    '-preset', 'fast',
    '-crf', '20',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ar', '48000',
    '-ac', '2',
    outPath,
  ]);
  const probe = await probeVideo(outPath);
  return probe.durationSec || dur;
}

async function main() {
  ensureDirectories();
  const args = process.argv.slice(2);
  const getArg = (name: string, def: string) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : def;
  };
  const days = Number(getArg('--days', '14'));
  const maxClips = Number(getArg('--max-clips', '12'));
  const minViews = Number(getArg('--min-views', '1000'));
  const minLikes = Number(getArg('--min-likes', '4'));
  const autoUpload = args.includes('--upload');
  const privacy = (getArg('--privacy', 'unlisted') as 'public' | 'unlisted' | 'private');

  const ytdlpBin = await ensureYtDlp();
  const state = loadState();
  const clipIdToUrl = new Map<string, string>();
  for (const [key, val] of Object.entries(state.processedSources || {})) {
    if (key.startsWith('http')) {
      for (const cid of val.clipIds || []) {
        clipIdToUrl.set(cid, key);
      }
    }
  }

  const cutoffMs = Date.now() - days * 24 * 3600 * 1000;
  const usedInComp = new Set<string>(
    Object.keys(state.processedSources || {})
      .filter((k) => k.startsWith('weekly_clip_'))
      .map((k) => k.replace(/^weekly_clip_/, ''))
  );

  const candidates: CompilationCandidate[] = [];
  for (const item of state.clips || []) {
    const c = item.clip;
    const ytId = item.uploaded?.youtube?.videoId;
    if (!c || !c.id || !ytId) continue;
    const createdMs = Date.parse(item.createdAt || '') || 0;
    if (createdMs < cutoffMs) continue;
    if (usedInComp.has(c.id)) continue;
    const sourceUrl = clipIdToUrl.get(c.id);
    if (!sourceUrl || !sourceUrl.includes('youtube.com')) continue;
    const dur = (c.endSec || 0) - (c.startSec || 0);
    if (dur < 15 || dur > 55) continue;

    // REAL AUDIENCE PROOF: only promote Shorts that real viewers actually watched & liked!
    const live = fetchShortLiveStats(ytdlpBin, ytId);
    console.log(`[Weekly 16:9] Aday kontrol: ${c.title} -> ${live.views} izlenme, ${live.likes} beğeni`);
    if (live.views < minViews || live.likes < minLikes) continue;

    candidates.push({
      clipId: c.id,
      youtubeShortId: ytId,
      sourceUrl,
      title: c.title || 'Komik Yayın Anı',
      startSec: c.startSec,
      endSec: c.endSec,
      viralityScore: Number(c.viralityScore || 80),
      realViews: live.views,
      realLikes: live.likes,
      createdAt: item.createdAt,
    });
  }

  // Rank strictly by REAL audience engagement (likes * 150 + views)
  candidates.sort((a, b) => (b.realLikes * 150 + b.realViews) - (a.realLikes * 150 + a.realViews));
  const selected = candidates.slice(0, maxClips);

  console.log(`[Weekly 16:9] Gerçek izlenme/beğeni filtresini geçen ${selected.length} klip seçildi (min ${minViews} izlenme, ${minLikes} beğeni).`);
  if (selected.length < 4) {
    console.log('[Weekly 16:9] Yeterli kanıtlanmış viral klip yok (en az 4 gerekli). Atlandı.');
    return;
  }

  const stamp = Date.now();
  const concatParts: string[] = [];
  const tempFiles: string[] = [];
  const chapters: Array<{ time: string; title: string }> = [];
  let timelineSec = 0;
  const usedClipIds: string[] = [];

  try {
    for (let i = 0; i < selected.length; i++) {
      const item = selected[i];
      const num = i + 1;
      const rawSeg = path.join(TEMP_DIR, `wraw_${stamp}_${num}.mp4`);
      const normSeg = path.join(TEMP_DIR, `wnorm_${stamp}_${num}.mp4`);

      console.log(`[Weekly 16:9] (${num}/${selected.length}) İndiriliyor: ${item.title} (${item.realViews}v / ${item.realLikes}L)`);
      try {
        await downloadVideoSection({
          url: item.sourceUrl,
          startSec: item.startSec,
          endSec: item.endSec,
          outPath: rawSeg,
        });
        tempFiles.push(rawSeg);

        const streamerBadge = item.title.split(':')[0] || `KLİP ${num}`;
        const segDur = await normalizeCleanHorizontalSegment(rawSeg, streamerBadge, normSeg);
        tempFiles.push(normSeg);

        chapters.push({
          time: formatChapterTime(timelineSec),
          title: `#${num} ${item.title.replace(/#shorts/gi, '').trim()}`,
        });

        concatParts.push(normSeg);
        timelineSec += segDur;
        usedClipIds.push(item.clipId);

        if (fs.existsSync(rawSeg)) fs.unlinkSync(rawSeg);
      } catch (err) {
        console.warn(`[Weekly 16:9] Klip ${num} atlandı:`, err instanceof Error ? err.message.slice(0, 120) : err);
      }
    }

    if (usedClipIds.length < 3) {
      throw new Error('Yeterli klip indirilemedi.');
    }

    const listPath = path.join(TEMP_DIR, `wconcat_${stamp}.txt`);
    fs.writeFileSync(
      listPath,
      concatParts.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'),
      'utf-8'
    );
    tempFiles.push(listPath);

    const outVideo = path.join(OUTPUT_DIR, `weekly_compilation_${stamp}.mp4`);
    await runProcess('ffmpeg', [
      '-y',
      '-f', 'concat',
      '-safe', '0',
      '-i', listPath,
      '-c', 'copy',
      '-movflags', '+faststart',
      outVideo,
    ]);

    const dateLabel = new Date().toLocaleDateString('tr-TR', { day: 'numeric', month: 'long' });
    const title = `HAFTANIN EN ÇOK İZLENEN YAYINCI ANLARI! 😂 (${dateLabel})`;
    const chapterLines = chapters.map((c) => `${c.time} ${c.title}`).join('\n');
    const description = [
      `Bu haftanın en çok izlenen ve en çok beğenilen Elraenn, Rraenee, Eray, wtcN, Hype, Ebonivon, Holmes ve Cordiseps kesitleri tek videoda!`,
      `En çok hangisine güldünüz? Yorumlarda yazın 👇`,
      '',
      'BÖLÜMLER:',
      chapterLines,
      '',
      '#elraenn #rraenee #eray #wtcn #komikanlar #oyun',
    ].join('\n');

    if (autoUpload) {
      const uploader = new YoutubeUploader();
      const res = await uploader.uploadLongForm({
        videoPath: outVideo,
        title,
        description,
        tags: ['elraenn', 'rraenee', 'eray', 'wtcn', 'hype', 'ebonivon', 'cordiseps', 'komik anlar', 'yayın kesitleri', 'gaming'],
        privacy,
        categoryId: '20',
      });
      console.log(`[Weekly 16:9] YATAY VİDEO YÜKLENDİ (${privacy}): ${res.url}`);

      const freshState = loadState();
      for (const cid of usedClipIds) {
        freshState.processedSources[`weekly_clip_${cid}`] = {
          processedAt: new Date().toISOString(),
          clipIds: [res.videoId],
        };
      }
      saveState(freshState);
    }
  } finally {
    for (const f of tempFiles) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
  }
}

main().catch((err) => {
  console.error('[Weekly 16:9] Hata:', err instanceof Error ? err.message : err);
  process.exit(1);
});
