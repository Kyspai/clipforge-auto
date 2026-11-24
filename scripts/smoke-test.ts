import fs from 'node:fs';
import path from 'node:path';
import { ensureDirectories, loadConfig, OUTPUT_DIR, TEMP_DIR } from '../src/config.js';
import { renderVerticalClip } from '../src/pipeline/editor.js';
import { fallbackHighlightsFromPeaks } from '../src/pipeline/highlights.js';
import { generateKaraokeAss } from '../src/pipeline/subtitles.js';
import { WordTimestamp } from '../src/types.js';
import { detectAudioPeaks, probeVideo, runProcess } from '../src/utils/ffmpeg.js';

async function main() {
  ensureDirectories();
  const config = loadConfig();
  const sampleVideo = path.join(TEMP_DIR, 'smoke_source_1080p.mp4');

  console.log('1) Sentetik 1920x1080 test oyun+webcam videosu üretiliyor (12 saniye)...');
  // Quiet background tone + loud spike between 4s and 7s to verify PCM peak detection
  await runProcess('ffmpeg', [
    '-y',
    '-f',
    'lavfi',
    '-i',
    'testsrc2=size=1920x1080:rate=30:duration=12',
    '-f',
    'lavfi',
    '-i',
    "aevalsrc='if(between(t,4,7),0.85*sin(2*PI*520*t),0.05*sin(2*PI*220*t))':s=48000:d=12",
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-shortest',
    sampleVideo,
  ]);

  console.log('2) Video probe ve PCM ses piki analizi çalıştırılıyor...');
  const probe = await probeVideo(sampleVideo);
  console.log('   Probe:', probe);
  const peaks = await detectAudioPeaks(sampleVideo, config.audioAnalysis);
  console.log('   Tespit edilen en yüksek ses pikleri:', peaks.slice(0, 3));

  const hasPeakAround4to7 = peaks.some((p) => p.startSec >= 2 && p.startSec <= 8 && p.rmsDb > -10);
  if (!hasPeakAround4to7) {
    throw new Error('Ses piki tespiti beklenen 4-7s aralığını yakalayamadı!');
  }

  const highlights = fallbackHighlightsFromPeaks(peaks, probe.durationSec, 1, 6, 8);
  const clip = highlights[0];
  console.log('3) Seçilen klip:', `${clip.startSec}s - ${clip.endSec}s`, clip.title);

  const mockWords: WordTimestamp[] = [
    { text: 'Oha', startSec: clip.startSec + 0.5, endSec: clip.startSec + 1.0 },
    { text: 'bu', startSec: clip.startSec + 1.0, endSec: clip.startSec + 1.3 },
    { text: 'nasıl', startSec: clip.startSec + 1.3, endSec: clip.startSec + 1.8 },
    { text: 'vuruş', startSec: clip.startSec + 1.8, endSec: clip.startSec + 2.4 },
    { text: 'abi', startSec: clip.startSec + 2.4, endSec: clip.startSec + 2.9 },
    { text: 'inanamıyorum!', startSec: clip.startSec + 3.0, endSec: clip.startSec + 4.1 },
  ];

  const assPath = generateKaraokeAss({
    words: mockWords,
    clipStartSec: clip.startSec,
    clipEndSec: clip.endSec,
    hookText: 'EFSANE CLUTCH AN!',
    config: config.subtitles,
    outputPath: path.join(TEMP_DIR, 'smoke_karaoke.ass'),
  });
  console.log('4) Karaoke ASS altyazı üretildi:', assPath);

  const outSplit = path.join(OUTPUT_DIR, 'smoke_test_split.mp4');
  const outBlur = path.join(OUTPUT_DIR, 'smoke_test_blur.mp4');

  console.log('5) 9:16 SPLIT (Webcam + Oyun) + Altyazı render ediliyor...');
  await renderVerticalClip({
    sourcePath: sampleVideo,
    outputPath: outSplit,
    startSec: clip.startSec,
    endSec: clip.endSec,
    probe,
    cropMode: 'split',
    webcamRegion: config.webcamRegion,
    assSubtitlePath: assPath,
  });

  console.log('6) 9:16 BLUR (Tam Oyun + Bulanık Arka Plan) + Altyazı render ediliyor...');
  await renderVerticalClip({
    sourcePath: sampleVideo,
    outputPath: outBlur,
    startSec: clip.startSec,
    endSec: clip.endSec,
    probe,
    cropMode: 'blur',
    webcamRegion: config.webcamRegion,
    assSubtitlePath: assPath,
  });

  const pSplit = await probeVideo(outSplit);
  const pBlur = await probeVideo(outBlur);
  console.log('   SPLIT çıktı:', pSplit);
  console.log('   BLUR çıktı:', pBlur);

  if (pSplit.width !== 1080 || pSplit.height !== 1920 || pBlur.width !== 1080 || pBlur.height !== 1920) {
    throw new Error('Çıktı çözünürlüğü 1080x1920 değil!');
  }

  // Cleanup temp smoke artifacts
  for (const f of [sampleVideo, assPath, outSplit, outBlur]) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }

  console.log('\n✅ SMOKE TEST BAŞARILI! Ses piki tespiti, karaoke ASS altyazı ve 9:16 SPLIT/BLUR render doğrulandı.');
}

main().catch((err) => {
  console.error('❌ Smoke test başarısız:', err);
  process.exit(1);
});
