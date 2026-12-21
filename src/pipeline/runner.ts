import fs from 'node:fs';
import path from 'node:path';
import { ensureDirectories, getEnv, loadConfig, OUTPUT_DIR, TEMP_DIR } from '../config.js';
import { AudioPeak, PipelineOptions, RenderedClip, TranscriptResult } from '../types.js';
import {
  computeJumpCutSegments,
  detectAudioPeaks,
  extractAudioMp3,
  probeVideo,
  remapTimeAfterJumpCut,
  TimeSegment,
} from '../utils/ffmpeg.js';
import { markSourceProcessed, recordClip } from '../utils/state.js';
import {
  downloadAudioOnly,
  downloadFullLightAudio,
  downloadVideoSection,
  fetchRemoteMetadata,
  fetchRemoteSubtitles,
} from '../utils/ytdlp.js';
import { runProcess } from '../utils/ffmpeg.js';
import { YoutubeUploader } from '../uploaders/youtube.js';
import { InstagramUploader } from '../uploaders/instagram.js';
import { renderVerticalClip } from './editor.js';
import { selectHighlightsHybrid } from './highlights.js';
import { generateKaraokeAss } from './subtitles.js';
import { transcribeAudio } from './transcribe.js';
import { detectSmartCrop } from './visionCrop.js';

function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/ğ/g, 'g')
      .replace(/ü/g, 'u')
      .replace(/ş/g, 's')
      .replace(/ı/g, 'i')
      .replace(/ö/g, 'o')
      .replace(/ç/g, 'c')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'clip'
  );
}

/**
 * Computes smart staggered YouTube Shorts publishAt ISO slots (Turkey peak hours: 14:00, 18:30, 21:30 UTC+3)
 * so multiple clips from one video are spaced out cleanly instead of dumped at the same minute.
 */
function computeStaggeredPublishSlots(count: number): string[] {
  const peakHoursUtc = [
    { h: 11, m: 0 },  // 14:00 TR
    { h: 15, m: 30 }, // 18:30 TR
    { h: 18, m: 30 }, // 21:30 TR
  ];
  const minTime = Date.now() + 60 * 60 * 1000; // at least 1 hour from now
  const slots: string[] = [];
  const dayCursor = new Date();
  dayCursor.setUTCHours(0, 0, 0, 0);

  while (slots.length < count) {
    for (const slot of peakHoursUtc) {
      const d = new Date(dayCursor.getTime());
      d.setUTCHours(slot.h, slot.m, 0, 0);
      if (d.getTime() >= minTime) {
        slots.push(d.toISOString());
        if (slots.length >= count) break;
      }
    }
    dayCursor.setUTCDate(dayCursor.getUTCDate() + 1);
  }
  return slots;
}

/**
 * Zero-Full-Download Cloud/Stream Pipeline:
 * Never downloads the full VOD! Fetches metadata + heatmap + subtitles (0 MB),
 * falls back to audio-only (~20 MB) if no subtitles exist, selects viral timestamps
 * with Gemini 4 Hydrogen, and downloads ONLY the exact 15-58s segments in 1080p!
 */
async function runRemoteStreamPipeline(options: PipelineOptions): Promise<RenderedClip[]> {
  const url = options.sourceUrl!;
  const config = loadConfig();
  const env = getEnv();
  const log = (stage: string, message: string, percent?: number) => {
    options.onProgress?.(stage, message, percent);
  };

  const cropMode = options.cropMode || config.cropMode;
  const webcamRegion = {
    ...config.webcamRegion,
    preset: options.webcamPreset || config.webcamRegion.preset,
  };
  const maxClips = options.maxClips ?? config.maxClipsPerVideo;
  const autoUpload = options.autoUpload ?? config.upload.autoUploadYoutube;
  const privacy = options.privacy || config.upload.youtubePrivacy;

  // 1. Metadata + YouTube Heatmap (0 MB video downloaded!)
  log('metadata', `Uzaktan analiz başlıyor (tam video indirilmeyecek): ${url}`, 8);
  const meta = await fetchRemoteMetadata(url, (m) => log('metadata', m, 12));
  const durationSec = meta.durationSec || 600;
  log(
    'metadata',
    `"${meta.title}" — ${(durationSec / 60).toFixed(1)} dk, ${meta.heatmap.length} ısı haritası noktası.`,
    18
  );

  // Extract top heatmap peaks if available
  const heatmapPeaks = [...meta.heatmap]
    .sort((a, b) => b.value - a.value)
    .slice(0, 12)
    .map((h) => ({
      startSec: Math.round(h.start_time),
      endSec: Math.round(h.end_time),
      score: h.value,
    }))
    .sort((a, b) => a.startSec - b.startSec);

  // 2. Try instant platform subtitles (0 MB!) before falling back to Multi-Window Audio Scan
  const langShort = config.language.split('-')[0] || 'tr';
  let transcript: TranscriptResult | null = await fetchRemoteSubtitles(url, langShort, (m) =>
    log('subtitles', m, 28)
  );
  let audioPeaks: AudioPeak[] = [];
  const tempAudioFiles: string[] = [];

  if (transcript) {
    log('subtitles', `Altyazı video indirilmeden alındı — TÜM VİDEO tarandı (${transcript.words.length} kelime).`, 42);
    // CRITICAL: Even when subtitles exist, scan light audio for real dB scream/laugh/chaos peaks!
    // Without audioPeaks, horror screams & explosive reactions are invisible in plain text subtitles.
    if (durationSec <= 14400) {
      try {
        const fullAudioPath = await downloadFullLightAudio(url, (m) => log('audio', m, 46));
        tempAudioFiles.push(fullAudioPath);
        const minIntroSec = durationSec > 600 ? 120 : 0;
        const scannedPeaks = await detectAudioPeaks(fullAudioPath, {
          windowSeconds: 3,
          peakThresholdDb: -16,
          topPeaksCount: 24,
        });
        audioPeaks = scannedPeaks
          .filter((p) => p.startSec >= minIntroSec)
          .sort((a, b) => b.rmsDb - a.rmsDb)
          .slice(0, 18)
          .sort((a, b) => a.startSec - b.startSec);
        log('audio', `Tüm videodan ${audioPeaks.length} gerçek çığlık/kahkaha ses piki (dB) çıkarıldı.`, 54);
      } catch (peakErr) {
        log(
          'audio',
          `Hafif ses piki taraması atlandı (${peakErr instanceof Error ? peakErr.message.slice(0, 60) : ''}), altyazı+heatmap ile devam ediliyor.`,
          50
        );
      }
    }
  } else {
    // FULL-VIDEO 100% ULTRA-LIGHT AUDIO SCAN (scans 0:00 -> end of 2-3h streams in ~15s!)
    const combinedWords: TranscriptResult['words'] = [];
    const combinedTexts: string[] = [];
    let fullAudioScanned = false;

    if (durationSec <= 14400) {
      try {
        const fullAudioPath = await downloadFullLightAudio(url, (m) => log('audio', m, 30));
        tempAudioFiles.push(fullAudioPath);

        log('audio', `Tüm videonun ses enerjisi taranıyor (0. dk – ${Math.round(durationSec / 60)}. dk)...`, 36);
        const allPeaks = await detectAudioPeaks(fullAudioPath, {
          windowSeconds: 3,
          peakThresholdDb: -16,
          topPeaksCount: 24,
        });

        // Skip boring 0-2 min intro on long videos, then pick top 2 distinct hype zones across the ENTIRE video!
        const minIntroSec = durationSec > 600 ? 120 : 0;
        const filteredPeaks = allPeaks
          .filter((p) => p.startSec >= minIntroSec)
          .sort((a, b) => b.rmsDb - a.rmsDb);
        const topZones: Array<{ startSec: number; endSec: number }> = [];
        for (const p of filteredPeaks) {
          if (topZones.length >= 2) break;
          const center = (p.startSec + p.endSec) / 2;
          const s = Math.max(minIntroSec, Math.floor(center - 65));
          const e = Math.min(durationSec, Math.ceil(center + 85));
          const overlaps = topZones.some((z) => !(e <= z.startSec || s >= z.endSec));
          if (!overlaps && e - s >= 45) {
            topZones.push({ startSec: s, endSec: e });
          }
        }
        if (topZones.length === 0) {
          topZones.push({
            startSec: Math.min(300, Math.floor(durationSec * 0.25)),
            endSec: Math.min(durationSec, Math.min(300, Math.floor(durationSec * 0.25)) + 150),
          });
        }

        audioPeaks = allPeaks;
        for (let zIdx = 0; zIdx < topZones.length; zIdx++) {
          const z = topZones[zIdx];
          log(
            'transcribe',
            `Tüm videodan seçilen en yüksek tepki bölgesi ${zIdx + 1}/${topZones.length} çözümleniyor (${Math.floor(z.startSec / 60)}. dk – ${Math.floor(z.endSec / 60)}. dk)...`,
            42 + zIdx * 8
          );
          const sliceMp3 = path.join(TEMP_DIR, `peak_slice_${Date.now()}_${zIdx}.mp3`);
          await runProcess('ffmpeg', [
            '-y',
            '-ss',
            String(z.startSec),
            '-t',
            String(z.endSec - z.startSec),
            '-i',
            fullAudioPath,
            '-vn',
            '-ac',
            '1',
            '-ar',
            '16000',
            '-b:a',
            '48k',
            sliceMp3,
          ]);
          tempAudioFiles.push(sliceMp3);

          if (env.geminiApiKey) {
            const segTr = await transcribeAudio(sliceMp3, config.language);
            if (segTr.fullText) combinedTexts.push(segTr.fullText);
            for (const wd of segTr.words) {
              combinedWords.push({
                ...wd,
                startSec: wd.startSec + z.startSec,
                endSec: wd.endSec + z.startSec,
              });
            }
          }
        }
        fullAudioScanned = true;
      } catch (fullErr) {
        log(
          'audio',
          `Tam hafif ses taraması atlandı (${fullErr instanceof Error ? fullErr.message.slice(0, 80) : ''}), hızlı kesit yedeğine geçiliyor...`,
          32
        );
      }
    }

    if (!fullAudioScanned) {
      const scanWindows: Array<{ startSec: number; endSec: number }> = [];
      if (durationSec <= 420) {
        scanWindows.push({ startSec: 0, endSec: durationSec });
      } else if (heatmapPeaks.length >= 3) {
        const top3 = [...heatmapPeaks].sort((a, b) => b.score - a.score).slice(0, 3);
        for (const hp of top3) {
          scanWindows.push({
            startSec: Math.max(0, hp.startSec - 45),
            endSec: Math.min(durationSec, hp.endSec + 75),
          });
        }
      } else {
        const winLen = 180;
        const s = Math.min(300, Math.max(120, Math.floor(durationSec * 0.15)));
        const e = Math.min(durationSec, s + winLen);
        if (e - s >= 60) scanWindows.push({ startSec: s, endSec: e });
      }

      for (let wIdx = 0; wIdx < scanWindows.length; wIdx++) {
        const win = scanWindows[wIdx];
        const wavOrMp3 = await downloadAudioOnly(url, { startSec: win.startSec, endSec: win.endSec });
        tempAudioFiles.push(wavOrMp3);
        const localPeaks = await detectAudioPeaks(wavOrMp3, { ...config.audioAnalysis, topPeaksCount: 6 });
        for (const p of localPeaks) {
          audioPeaks.push({ ...p, startSec: Math.round(p.startSec + win.startSec), endSec: Math.round(p.endSec + win.startSec) });
        }
        if (env.geminiApiKey) {
          const segTr = await transcribeAudio(wavOrMp3, config.language);
          if (segTr.fullText) combinedTexts.push(segTr.fullText);
          for (const wd of segTr.words) {
            combinedWords.push({ ...wd, startSec: wd.startSec + win.startSec, endSec: wd.endSec + win.startSec });
          }
        }
      }
    }

    transcript = {
      fullText: combinedTexts.join(' '),
      words: combinedWords.sort((a, b) => a.startSec - b.startSec),
    };
    log(
      'transcribe',
      `${fullAudioScanned ? 'TÜM VİDEO (%100)' : 'Bölgesel'} taramadan ${audioPeaks.length} ses piki ve ${transcript.words.length} kelime analiz edildi.`,
      58
    );
  }

  try {
    // 3. Hybrid AI Highlight Selection (Heatmap + Audio Peaks + Transcript)
    const streamerName = (options.streamerName || meta.uploader || '').trim();
    log('highlights', 'En komik / viral kesitler seçiliyor (Hibrit AI)...', 62);
    const highlights = await selectHighlightsHybrid({
      transcript: transcript || { fullText: '', words: [] },
      audioPeaks,
      heatmapPeaks,
      durationSec,
      maxClips,
      minClipSeconds: config.minClipSeconds,
      maxClipSeconds: config.maxClipSeconds,
      streamerName,
      sourceTitle: meta.title,
      language: config.language,
    });
    log('highlights', `${highlights.length} adet yüksek potansiyelli klip seçildi.`, 68);

    // 4. Download ONLY each chosen 15-58s segment in 1080p, render 9:16, upload, delete temp!
    const youtubeUploader = new YoutubeUploader();
    const instagramUploader = new InstagramUploader();
    const publishSlots = options.scheduleUploads ? computeStaggeredPublishSlots(highlights.length) : [];
    const renderedClips: RenderedClip[] = [];

    for (let i = 0; i < highlights.length; i++) {
      const clip = highlights[i];
      const baseName = `${Date.now()}_${i + 1}_${slugify(clip.title)}`;
      const tempSegPath = path.join(TEMP_DIR, `seg_${baseName}.mp4`);
      const tempSegMp3 = path.join(TEMP_DIR, `seg_${baseName}.mp3`);
      const videoOut = path.join(OUTPUT_DIR, `${baseName}.mp4`);
      const assOut = path.join(OUTPUT_DIR, `${baseName}.ass`);
      const metaOut = path.join(OUTPUT_DIR, `${baseName}.json`);

      const pctBase = 68 + Math.round((i / Math.max(1, highlights.length)) * 28);
      log(
        'section',
        `Klip ${i + 1}/${highlights.length} kesiti indiriliyor (${clip.startSec}s–${clip.endSec}s): ${clip.title}`,
        pctBase
      );

      try {
        await downloadVideoSection({
          url,
          startSec: clip.startSec,
          endSec: clip.endSec,
          outPath: tempSegPath,
          onProgress: (m) => log('section', m, pctBase + 2),
        });

        const segProbe = await probeVideo(tempSegPath);
        const segDur = segProbe.durationSec || clip.endSec - clip.startSec;

        // Build word-level timings relative to segment 0s
        let segWords = (transcript?.words || [])
          .filter((w) => w.endSec > clip.startSec && w.startSec < clip.endSec)
          .map((w) => ({
            ...w,
            startSec: Math.max(0, w.startSec - clip.startSec),
            endSec: Math.min(segDur, Math.max(0.1, w.endSec - clip.startSec)),
          }));

        // If we have Gemini API and segment has audio but sparse words, get millisecond-accurate word sync!
        if (env.geminiApiKey && segProbe.hasAudio && segWords.length < 5) {
          await extractAudioMp3(tempSegPath, tempSegMp3);
          const fine = await transcribeAudio(tempSegMp3, config.language);
          if (fine.words.length > 0) segWords = fine.words;
        }

        // 1) Compute automatic Jump-Cut segments (removes dead silences > 0.7s)
        const jumpCutSegments = segProbe.hasAudio
          ? await computeJumpCutSegments(tempSegPath, segDur, -34, 0.7)
          : [{ start: 0, end: segDur }];

        // First Half-Second Rule (0.18s median): trim leading dead air if first spoken word starts > 0.45s in
        const firstWordStart = segWords.length > 0 ? segWords[0].startSec : 0;
        if (
          jumpCutSegments.length > 0 &&
          jumpCutSegments[0].start === 0 &&
          firstWordStart > 0.45 &&
          firstWordStart < Math.min(3.5, segDur * 0.25) &&
          jumpCutSegments[0].end > firstWordStart + 0.5
        ) {
          jumpCutSegments[0] = {
            start: Math.max(0, firstWordStart - 0.15),
            end: jumpCutSegments[0].end,
          };
        }

        // Hard-Loop Ending Trim (#3): cut dead silence after the last spoken word so the Short snaps cleanly back to 0:00
        const lastWordEnd = segWords.length > 0 ? segWords[segWords.length - 1].endSec : segDur;
        const lastSegIdx = jumpCutSegments.length - 1;
        if (
          lastSegIdx >= 0 &&
          lastWordEnd > 12 &&
          jumpCutSegments[lastSegIdx].end - lastWordEnd > 0.45 &&
          lastWordEnd + 0.18 > jumpCutSegments[lastSegIdx].start + 1.0
        ) {
          jumpCutSegments[lastSegIdx] = {
            start: jumpCutSegments[lastSegIdx].start,
            end: Math.min(segDur, lastWordEnd + 0.18),
          };
        }

        const didJumpCut =
          jumpCutSegments.length > 1 ||
          (jumpCutSegments[0]?.start ?? 0) > 0.05 ||
          (jumpCutSegments[lastSegIdx]?.end ?? segDur) < segDur - 0.15;
        const finalDur = jumpCutSegments.reduce((s, seg) => s + (seg.end - seg.start), 0);

        // Remap karaoke subtitle word timings onto the new jump-cut timeline!
        if (didJumpCut) {
          segWords = segWords
            .map((w) => {
              const ns = remapTimeAfterJumpCut(w.startSec, jumpCutSegments);
              const ne = remapTimeAfterJumpCut(w.endSec, jumpCutSegments);
              if (ns === null || ne === null || ne <= ns) return null;
              return { ...w, startSec: ns, endSec: Math.min(finalDur, ne) };
            })
            .filter((w): w is NonNullable<typeof w> => w !== null);
        }

        // 2) Compute top 2-3 hype/laugh peak windows for dynamic 1.12x punch-in zoom!
        const clipPeaks = segProbe.hasAudio
          ? await detectAudioPeaks(tempSegPath, { windowSeconds: 2, peakThresholdDb: -16, topPeaksCount: 3 })
          : [];
        const punchWindows: TimeSegment[] = clipPeaks
          .slice(0, 3)
          .map((p) => {
            const s = didJumpCut ? remapTimeAfterJumpCut(p.startSec, jumpCutSegments) : p.startSec;
            const e = didJumpCut ? remapTimeAfterJumpCut(p.endSec, jumpCutSegments) : p.endSec;
            if (s === null || e === null || e - s < 0.4) return null;
            return { start: s, end: Math.min(finalDur, e) };
          })
          .filter((x): x is TimeSegment => x !== null);

        let subtitlePath: string | undefined;
        const shouldSub = config.subtitles.enabled && !options.skipSubtitles;
        if (shouldSub && (segWords.length > 0 || (config.subtitles.showHookTitle && clip.hookText))) {
          subtitlePath = generateKaraokeAss({
            words: segWords,
            clipStartSec: 0,
            clipEndSec: finalDur,
            hookText: clip.hookText,
            outroCta: clip.outroCta,
            config: config.subtitles,
            outputPath: assOut,
          });
        }

        // 3) Auto-detect exact webcam box or switch cleanly to center/blur if no corner webcam!
        const smart = await detectSmartCrop({
          videoPath: tempSegPath,
          requestedMode: cropMode,
          fallbackWebcam: webcamRegion,
        });
        if (smart.isUnusableFrame) {
          log(
            'render',
            `Klip ${i + 1}/${highlights.length} REDDEDİLDİ (siyah ekran / jenerik / kullanılamaz kare tespit edildi): ${smart.reason}`,
            pctBase + 4
          );
          continue;
        }
        log(
          'render',
          `Klip ${i + 1}/${highlights.length} | Viral Skor: ${clip.viralityScore}/100 | Jump-Cut: ${didJumpCut ? `${jumpCutSegments.length} parça` : 'yok'} | Zoom-Punch: ${punchWindows.length} an | ${smart.reason}`,
          pctBase + 4
        );
        await renderVerticalClip({
          sourcePath: tempSegPath,
          outputPath: videoOut,
          startSec: 0,
          endSec: segDur,
          probe: segProbe,
          cropMode: smart.cropMode,
          webcamRegion: smart.webcamRegion,
          assSubtitlePath: subtitlePath,
          jumpCutSegments: didJumpCut ? jumpCutSegments : undefined,
          punchWindows,
          subjectCenterX: smart.subjectCenterX,
        });

        const rendered: RenderedClip = {
          clip,
          videoPath: videoOut,
          subtitlePath,
          metadataPath: metaOut,
          durationSec: Math.round(finalDur * 100) / 100,
          cropMode: smart.cropMode,
          createdAt: new Date().toISOString(),
        };

        if (autoUpload) {
          if (youtubeUploader.isAuthenticated()) {
            const publishAtIso = publishSlots[i];
            log(
              'upload',
              `YouTube Shorts'a yükleniyor${publishAtIso ? ` (Zamanlandı: ${publishAtIso})` : ''}: ${clip.title}`,
              pctBase + 7
            );
            // Ensure streamer name is in title & tags for strong Turkish Shorts audience matching
            const streamerTag = streamerName
              .toLowerCase()
              .replace(/ğ/g, 'g')
              .replace(/ü/g, 'u')
              .replace(/ş/g, 's')
              .replace(/ı/g, 'i')
              .replace(/ö/g, 'o')
              .replace(/ç/g, 'c')
              .replace(/[^a-z0-9]+/g, '');
            if (
              streamerName &&
              !clip.title.toLowerCase().includes(streamerName.toLowerCase()) &&
              clip.title.length + streamerName.length + 3 <= 82
            ) {
              clip.title = `${streamerName}: ${clip.title}`;
            }
            const mergedExtraTags = [
              ...(streamerTag ? (config.language.toLowerCase().startsWith('en') ? [streamerTag, `${streamerTag}clips`, `${streamerTag}funny`] : [streamerTag, `${streamerTag}komik`, `${streamerTag}klip`]) : []),
              ...config.upload.defaultTags,
            ];
            try {
              const upRes = await youtubeUploader.upload({
                videoPath: videoOut,
                clip,
                privacy,
                publishAtIso,
                categoryId: config.upload.youtubeCategoryId,
                extraTags: mergedExtraTags,
              });
              rendered.uploaded = {
                youtube: {
                  videoId: upRes.videoId,
                  url: upRes.url,
                  privacy,
                  uploadedAt: upRes.uploadedAt,
                },
              };
              log('upload', `YouTube Shorts yüklendi: ${upRes.url}`, pctBase + 9);
            } catch (upErr) {
              const upMsg = upErr instanceof Error ? upErr.message : String(upErr);
              if (/exceeded the number of videos|uploadLimitExceeded|quotaExceeded/i.test(upMsg)) {
                log(
                  'upload',
                  `YouTube günlük yükleme/kota limiti dolu (${upMsg}). Klip output/ klasörüne yedeklendi; limit açılınca sonraki döngüde tekrar denenecek.`,
                  pctBase + 9
                );
              } else {
                throw upErr;
              }
            }
          } else {
            log('upload', 'YouTube OAuth bağlı değil — yükleme atlandı.', pctBase + 7);
          }

          if (instagramUploader.isAuthenticated()) {
            try {
              log('upload', `Instagram Reels'e yükleniyor: ${clip.title}`, pctBase + 9);
              const igRes = await instagramUploader.upload({
                videoPath: videoOut,
                clip,
                extraTags: streamerName ? [streamerName] : [],
              });
              rendered.uploaded = {
                ...(rendered.uploaded || {}),
                instagram: {
                  mediaId: igRes.videoId,
                  url: igRes.url,
                  uploadedAt: igRes.uploadedAt,
                },
              };
              log('upload', `Instagram Reels yüklendi: ${igRes.url}`, pctBase + 10);
            } catch (igErr) {
              log(
                'upload',
                `Instagram Reels yükleme hatası (YouTube akışı etkilenmedi): ${igErr instanceof Error ? igErr.message : String(igErr)}`,
                pctBase + 10
              );
            }
          }
        }

        fs.writeFileSync(metaOut, JSON.stringify(rendered, null, 2), 'utf-8');
        recordClip(rendered);
        renderedClips.push(rendered);
      } finally {
        // Immediately clean up temporary segment so cloud disk stays empty!
        if (fs.existsSync(tempSegPath)) fs.unlinkSync(tempSegPath);
        if (fs.existsSync(tempSegMp3)) fs.unlinkSync(tempSegMp3);
      }
    }

    const anyUploadedOrLocal = !autoUpload || renderedClips.some((r) => Boolean(r.uploaded?.youtube));
    if (anyUploadedOrLocal) {
      markSourceProcessed(
        url,
        renderedClips.map((r) => r.clip.id)
      );
      if (meta.id) {
        markSourceProcessed(
          meta.id,
          renderedClips.map((r) => r.clip.id)
        );
      }
    } else {
      log('done', 'Yükleme limit nedeniyle ertelendiği için video işlendi olarak işaretlenmedi (sonraki turda tekrar denenecek).', 98);
    }
    log('done', `Tamamlandı! Tam video indirilmeden ${renderedClips.length} dikey klip üretildi.`, 100);
    return renderedClips;
  } finally {
    for (const f of tempAudioFiles) {
      if (fs.existsSync(f)) fs.unlinkSync(f);
    }
  }
}

export async function runPipeline(options: PipelineOptions): Promise<RenderedClip[]> {
  ensureDirectories();

  // Remote URLs automatically use the Zero-Full-Download Stream Pipeline!
  if (options.sourceUrl) {
    return runRemoteStreamPipeline(options);
  }

  const config = loadConfig();
  const env = getEnv();
  const log = (stage: string, message: string, percent?: number) => {
    options.onProgress?.(stage, message, percent);
  };

  const workingSourcePath = options.sourcePath || '';
  if (!workingSourcePath || !fs.existsSync(workingSourcePath)) {
    throw new Error(`Kaynak video bulunamadı: ${workingSourcePath}`);
  }

  const sourceKey = path.basename(workingSourcePath);
  const cropMode = options.cropMode || config.cropMode;
  const webcamRegion = {
    ...config.webcamRegion,
    preset: options.webcamPreset || config.webcamRegion.preset,
  };
  const maxClips = options.maxClips ?? config.maxClipsPerVideo;
  const autoUpload = options.autoUpload ?? config.upload.autoUploadYoutube;
  const privacy = options.privacy || config.upload.youtubePrivacy;

  const tempAudioPath = path.join(TEMP_DIR, `audio_${Date.now()}.mp3`);
  const renderedClips: RenderedClip[] = [];

  try {
    log('probe', 'Video bilgileri okunuyor...', 18);
    const probe = await probeVideo(workingSourcePath);
    log(
      'probe',
      `Video: ${probe.width}x${probe.height}, ${probe.durationSec.toFixed(1)}s, ${probe.fps} fps`,
      22
    );

    log('audio', 'Ses enerjisi pikleri (kahkaha/bağırma/aksiyon) taranıyor...', 30);
    const audioPeaks = probe.hasAudio
      ? await detectAudioPeaks(workingSourcePath, config.audioAnalysis)
      : [];
    log('audio', `${audioPeaks.length} yüksek enerjili ses piki bulundu.`, 38);

    let transcript: TranscriptResult = { fullText: '', words: [] };
    if (probe.hasAudio && env.geminiApiKey) {
      log('transcribe', 'Ses ayrıştırılıyor ve Gemini 3.5 Transcribe ile kelime bazlı transkript çıkarılıyor...', 45);
      await extractAudioMp3(workingSourcePath, tempAudioPath);
      transcript = await transcribeAudio(tempAudioPath, config.language);
      log('transcribe', `${transcript.words.length} kelime zaman damgasıyla çözümlendi.`, 58);
    }

    const streamerName = (options.streamerName || '').trim();
    log('highlights', 'En komik ve kritik anlar seçiliyor (Hibrit AI)...', 65);
    const highlights = await selectHighlightsHybrid({
      transcript,
      audioPeaks,
      durationSec: probe.durationSec,
      maxClips,
      minClipSeconds: Math.min(config.minClipSeconds, Math.max(10, Math.floor(probe.durationSec - 1))),
      maxClipSeconds: config.maxClipSeconds,
      streamerName,
      language: config.language,
    });
    log('highlights', `${highlights.length} adet klip adayı belirlendi.`, 72);

    const youtubeUploader = new YoutubeUploader();
    const instagramUploader = new InstagramUploader();
    for (let i = 0; i < highlights.length; i++) {
      const clip = highlights[i];
      const baseName = `${Date.now()}_${i + 1}_${slugify(clip.title)}`;
      const videoOut = path.join(OUTPUT_DIR, `${baseName}.mp4`);
      const assOut = path.join(OUTPUT_DIR, `${baseName}.ass`);
      const metaOut = path.join(OUTPUT_DIR, `${baseName}.json`);

      const pctBase = 72 + Math.round((i / Math.max(1, highlights.length)) * 22);
      const smart = await detectSmartCrop({
        videoPath: workingSourcePath,
        requestedMode: cropMode,
        fallbackWebcam: webcamRegion,
      });
      log(
        'render',
        `Klip ${i + 1}/${highlights.length} (${clip.startSec}s–${clip.endSec}s) | ${smart.reason}`,
        pctBase
      );

      let subtitlePath: string | undefined;
      const shouldSub = config.subtitles.enabled && !options.skipSubtitles;
      if (shouldSub && (transcript.words.length > 0 || (config.subtitles.showHookTitle && clip.hookText))) {
        subtitlePath = generateKaraokeAss({
          words: transcript.words,
          clipStartSec: clip.startSec,
          clipEndSec: clip.endSec,
          hookText: clip.hookText,
          outroCta: clip.outroCta,
          config: config.subtitles,
          outputPath: assOut,
        });
      }

      await renderVerticalClip({
        sourcePath: workingSourcePath,
        outputPath: videoOut,
        startSec: clip.startSec,
        endSec: clip.endSec,
        probe,
        cropMode: smart.cropMode,
        webcamRegion: smart.webcamRegion,
        assSubtitlePath: subtitlePath,
        subjectCenterX: smart.subjectCenterX,
      });

      const rendered: RenderedClip = {
        clip,
        videoPath: videoOut,
        subtitlePath,
        metadataPath: metaOut,
        durationSec: Math.round((clip.endSec - clip.startSec) * 100) / 100,
        cropMode: smart.cropMode,
        createdAt: new Date().toISOString(),
      };

      if (autoUpload && youtubeUploader.isAuthenticated()) {
        const streamerTag = streamerName
          .toLowerCase()
          .replace(/ğ/g, 'g')
          .replace(/ü/g, 'u')
          .replace(/ş/g, 's')
          .replace(/ı/g, 'i')
          .replace(/ö/g, 'o')
          .replace(/ç/g, 'c')
          .replace(/[^a-z0-9]+/g, '');
        if (
          streamerName &&
          !clip.title.toLowerCase().includes(streamerName.toLowerCase()) &&
          clip.title.length + streamerName.length + 3 <= 82
        ) {
          clip.title = `${streamerName}: ${clip.title}`;
        }
        log('upload', `YouTube Shorts'a yükleniyor: ${clip.title}`, pctBase + 4);
        const upRes = await youtubeUploader.upload({
          videoPath: videoOut,
          clip,
          privacy,
          categoryId: config.upload.youtubeCategoryId,
          extraTags: [
            ...(streamerTag ? (config.language.toLowerCase().startsWith('en') ? [streamerTag, `${streamerTag}clips`, `${streamerTag}funny`] : [streamerTag, `${streamerTag}komik`, `${streamerTag}klip`]) : []),
            ...config.upload.defaultTags,
          ],
        });
        rendered.uploaded = {
          youtube: {
            videoId: upRes.videoId,
            url: upRes.url,
            privacy,
            uploadedAt: upRes.uploadedAt,
          },
        };
        log('upload', `YouTube Shorts yüklendi: ${upRes.url}`, pctBase + 7);
      }
      if (autoUpload && instagramUploader.isAuthenticated()) {
        try {
          log('upload', `Instagram Reels'e yükleniyor: ${clip.title}`, pctBase + 8);
          const igRes = await instagramUploader.upload({
            videoPath: videoOut,
            clip,
            extraTags: streamerName ? [streamerName] : [],
          });
          rendered.uploaded = {
            ...(rendered.uploaded || {}),
            instagram: {
              mediaId: igRes.videoId,
              url: igRes.url,
              uploadedAt: igRes.uploadedAt,
            },
          };
          log('upload', `Instagram Reels yüklendi: ${igRes.url}`, pctBase + 9);
        } catch (igErr) {
          log(
            'upload',
            `Instagram Reels yükleme hatası (YouTube akışı etkilenmedi): ${igErr instanceof Error ? igErr.message : String(igErr)}`,
            pctBase + 9
          );
        }
      }

      fs.writeFileSync(metaOut, JSON.stringify(rendered, null, 2), 'utf-8');
      recordClip(rendered);
      renderedClips.push(rendered);
    }

    markSourceProcessed(
      sourceKey,
      renderedClips.map((r) => r.clip.id)
    );
    log('done', `Tamamlandı! ${renderedClips.length} dikey klip üretildi.`, 100);
    return renderedClips;
  } finally {
    if (fs.existsSync(tempAudioPath)) fs.unlinkSync(tempAudioPath);
  }
}
