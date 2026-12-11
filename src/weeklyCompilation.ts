import fs from 'node:fs';
import path from 'node:path';
import { ensureDirectories, OUTPUT_DIR, TEMP_DIR } from './config.js';
import { YoutubeUploader } from './uploaders/youtube.js';
import { probeVideo, runProcess } from './utils/ffmpeg.js';
import { loadState, saveState } from './utils/state.js';
import { downloadVideoSection } from './utils/ytdlp.js';

interface CompilationCandidate {
  clipId: string;
  sourceUrl: string;
  title: string;
  startSec: number;
  endSec: number;
  viralityScore: number;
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

async function renderBumperCard(indexNum: number, title: string, outPath: string): Promise<number> {
  const fontFile = resolveLinuxFont();
  const fontArg = fontFile ? `:fontfile='${fontFile}'` : '';
  const cleanTitle = escapeDrawtext(title.replace(/#shorts/gi, '').slice(0, 48));
  const numText = escapeDrawtext(`#${indexNum}`);
  const duration = 1.4;

  await runProcess('ffmpeg', [
    '-y',
    '-f', 'lavfi',
    '-i', `color=c=#0d1117:s=1920x1080:r=30:d=${duration}`,
    '-f', 'lavfi',
    '-i', `aevalsrc='0.18*exp(-16*t)*sin(2*PI*(220+480*t)*t)':s=48000:d=${duration},aformat=channel_layouts=stereo`,
    '-vf',
    `drawbox=x=0:y=490:w=1920:h=140:color=#161b22@0.92:t=fill,drawtext=text='${numText}'${fontArg}:fontsize=96:fontcolor=#FFD600:x=(w-text_w)/2:y=350,drawtext=text='${cleanTitle}'${fontArg}:fontsize=44:fontcolor=white:x=(w-text_w)/2:y=535`,
    '-c:v', 'libx264',
    '-preset', 'fast',
    '-crf', '20',
    '-pix_fmt', 'yuv420p',
    '-c:a', 'aac',
    '-b:a', '192k',
    '-ar', '48000',
    '-ac', '2',
    '-shortest',
    outPath,
  ]);
  return duration;
}

async function normalizeHorizontalSegment(
  inputPath: string,
  indexNum: number,
  badgeText: string,
  outPath: string
): Promise<number> {
  const fontFile = resolveLinuxFont();
  const fontArg = fontFile ? `:fontfile='${fontFile}'` : '';
  const cleanBadge = escapeDrawtext(`#${indexNum}  ${badgeText.slice(0, 26).toUpperCase()}`);

  await runProcess('ffmpeg', [
    '-y',
    '-i', inputPath,
    '-vf',
    `scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:color=black,fps=30,setsar=1,drawbox=x=42:y=38:w=460:h=58:color=black@0.65:t=fill,drawtext=text='${cleanBadge}'${fontArg}:fontsize=28:fontcolor=#FFD600:x=62:y=53`,
    '-af', 'loudnorm=I=-14:TP=-1.5:LRA=11',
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
  return probe.durationSec || 25;
}

async function main() {
  ensureDirectories();
  const args = process.argv.slice(2);
  const getArg = (name: string, def: string) => {
    const i = args.indexOf(name);
    return i >= 0 && args[i + 1] ? args[i + 1] : def;
  };
  const days = Number(getArg('--days', '14'));
  const maxClips = Number(getArg('--max-clips', '16'));
  const autoUpload = args.includes('--upload');
  const privacy = (getArg('--privacy', 'public') as 'public' | 'unlisted' | 'private');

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
    if (!c || !c.id) continue;
    const createdMs = Date.parse(item.createdAt || '') || 0;
    if (createdMs < cutoffMs) continue;
    if (usedInComp.has(c.id)) continue;
    const sourceUrl = clipIdToUrl.get(c.id);
    if (!sourceUrl || !sourceUrl.includes('youtube.com')) continue;
    const dur = (c.endSec || 0) - (c.startSec || 0);
    if (dur < 12 || dur > 55) continue;

    candidates.push({
      clipId: c.id,
      sourceUrl,
      title: c.title || 'Komik Yayın Anı',
      startSec: c.startSec,
      endSec: c.endSec,
      viralityScore: Number(c.viralityScore || 80),
      createdAt: item.createdAt,
    });
  }

  // Sort by highest viralityScore, deduplicate by sourceUrl (at most 2 clips per VOD)
  candidates.sort((a, b) => b.viralityScore - a.viralityScore);
  const selected = candidates.slice(0, maxClips);

  console.log(`[Weekly 16:9] Son ${days} günden ${selected.length} adet en viral klip seçildi.`);
  if (selected.length < 4) {
    console.log('[Weekly 16:9] Yeterli yeni klip yok (en az 4 klip gerekli). Bu hafta atlandı.');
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
      const bumperPath = path.join(TEMP_DIR, `wbump_${stamp}_${num}.mp4`);
      const normSeg = path.join(TEMP_DIR, `wnorm_${stamp}_${num}.mp4`);

      console.log(`[Weekly 16:9] (${num}/${selected.length}) İndiriliyor: ${item.title} (${item.startSec}s–${item.endSec}s)`);
      try {
        await downloadVideoSection({
          url: item.sourceUrl,
          startSec: item.startSec,
          endSec: item.endSec,
          outPath: rawSeg,
        });
        tempFiles.push(rawSeg);

        const streamerBadge = item.title.split(':')[0] || `KLİP ${num}`;
        const bumpDur = await renderBumperCard(num, item.title, bumperPath);
        tempFiles.push(bumperPath);

        const segDur = await normalizeHorizontalSegment(rawSeg, num, streamerBadge, normSeg);
        tempFiles.push(normSeg);

        chapters.push({
          time: formatChapterTime(timelineSec),
          title: `#${num} ${item.title.replace(/#shorts/gi, '').trim()}`,
        });

        concatParts.push(bumperPath, normSeg);
        timelineSec += bumpDur + segDur;
        usedClipIds.push(item.clipId);

        if (fs.existsSync(rawSeg)) fs.unlinkSync(rawSeg);
      } catch (err) {
        console.warn(`[Weekly 16:9] Klip ${num} atlandı:`, err instanceof Error ? err.message.slice(0, 120) : err);
      }
    }

    if (usedClipIds.length < 3) {
      throw new Error('Yeterli klip indirilemedi (en az 3 klip gerekli).');
    }

    const listPath = path.join(TEMP_DIR, `wconcat_${stamp}.txt`);
    fs.writeFileSync(
      listPath,
      concatParts.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join('\n'),
      'utf-8'
    );
    tempFiles.push(listPath);

    const outVideo = path.join(OUTPUT_DIR, `weekly_compilation_${stamp}.mp4`);
    console.log(`[Weekly 16:9] ${usedClipIds.length} klip birleştiriliyor (~${(timelineSec / 60).toFixed(1)} dk)...`);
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
    const title = `HAFTANIN EN KOMİK YAYINCI ANLARI! 😂 (${dateLabel})`;
    const chapterLines = chapters.map((c) => `${c.time} ${c.title}`).join('\n');
    const description = [
      `Bu haftanın en çok güldüren, en şok edici Elraenn, Rraenee, Eray, wtcN, Hype, Ebonivon, Holmes ve Cordiseps yayın kesitlerini tek videoda derledik!`,
      `En çok hangisine güldünüz? Numarasını yorumlara yazın 👇`,
      '',
      'BÖLÜMLER:',
      chapterLines,
      '',
      '#elraenn #rraenee #eray #wtcn #komikanlar #oyun',
    ].join('\n');

    console.log(`[Weekly 16:9] Derleme hazır: ${outVideo} (${(timelineSec / 60).toFixed(1)} dk)`);

    if (autoUpload) {
      const uploader = new YoutubeUploader();
      if (!uploader.isAuthenticated()) {
        throw new Error('YouTube OAuth bağlı değil.');
      }
      console.log(`[Weekly 16:9] YouTube'a yatay 16:9 video olarak yükleniyor (${privacy})...`);
      const res = await uploader.uploadLongForm({
        videoPath: outVideo,
        title,
        description,
        tags: ['elraenn', 'rraenee', 'eray', 'wtcn', 'hype', 'ebonivon', 'cordiseps', 'komik anlar', 'yayın kesitleri', 'gaming'],
        privacy,
        categoryId: '20',
      });
      console.log(`[Weekly 16:9] YATAY VİDEO YÜKLENDİ: ${res.url}`);

      // Mark included clips so next week's compilation uses fresh clips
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
