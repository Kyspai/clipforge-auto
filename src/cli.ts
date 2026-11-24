import path from 'node:path';
import { ensureDirectories } from './config.js';
import { runPipeline } from './pipeline/runner.js';
import { runChannelRadar } from './radar.js';
import { startWebServer } from './server.js';
import { CropMode, WebcamPreset, YoutubePrivacy } from './types.js';
import { YoutubeUploader } from './uploaders/youtube.js';
import { installYtDlp } from './utils/ytdlp.js';
import { startFolderWatcher } from './watcher.js';

function getFlag(args: string[], name: string): string | undefined {
  const idx = args.indexOf(name);
  if (idx >= 0 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
}

function hasFlag(args: string[], name: string): boolean {
  return args.includes(name);
}

async function main() {
  ensureDirectories();
  const [command, ...rest] = process.argv.slice(2);

  if (!command || command === 'help' || command === '--help') {
    console.log(`
ClipForge Auto - Oyun & Yayın Klip Otomasyonu

Kullanım:
  npm run clip -- --file <video.mp4> [--mode split|blur|center] [--webcam bottom-left|bottom-right|top-left|top-right] [--max 3] [--upload] [--privacy private|unlisted|public]
  npm run clip -- --url <twitch/kick/youtube-url> [--mode split|blur|center] [--upload]
  npm run watch           -> input/ klasörünü sürekli izler ve yeni videoları otomatik işler
  npm run ui              -> Tarayıcı tabanlı kontrol panelini açar (http://localhost:3456)
  npm run auth:youtube    -> YouTube Shorts yüklemesi için OAuth2 bağlantısı yapar
  npm run setup:ytdlp     -> Windows için yt-dlp.exe aracını bin/ klasörüne indirir
`);
    return;
  }

  if (command === 'clip') {
    const file = getFlag(rest, '--file');
    const url = getFlag(rest, '--url');
    if (!file && !url) {
      throw new Error('--file <dosya> veya --url <link> parametresi gerekli.');
    }

    const mode = getFlag(rest, '--mode') as CropMode | undefined;
    const webcam = getFlag(rest, '--webcam') as WebcamPreset | undefined;
    const maxStr = getFlag(rest, '--max');
    const privacy = getFlag(rest, '--privacy') as YoutubePrivacy | undefined;
    const autoUpload = hasFlag(rest, '--upload');
    const scheduleUploads = hasFlag(rest, '--schedule');

    const results = await runPipeline({
      sourcePath: file ? path.resolve(file) : undefined,
      sourceUrl: url,
      cropMode: mode,
      webcamPreset: webcam,
      maxClips: maxStr ? Number(maxStr) : undefined,
      autoUpload,
      privacy,
      scheduleUploads,
      onProgress: (stage, message, percent) => {
        const pct = typeof percent === 'number' ? ` (${percent}%)` : '';
        console.log(`[${stage}]${pct} ${message}`);
      },
    });

    console.log('\n=== ÜRETİLEN KLİPLER ===');
    for (const r of results) {
      console.log(`- ${r.clip.title} (${r.durationSec}s) -> ${r.videoPath}`);
      if (r.uploaded?.youtube) {
        console.log(`  YouTube Shorts: ${r.uploaded.youtube.url}`);
      }
    }
    return;
  }

  if (command === 'radar') {
    const maxVids = Number(getFlag(rest, '--max-videos') || 2);
    await runChannelRadar(maxVids);
    return;
  }

  if (command === 'watch') {
    startFolderWatcher();
    return;
  }

  if (command === 'ui') {
    startWebServer();
    return;
  }

  if (command === 'auth:youtube') {
    const yt = new YoutubeUploader();
    await yt.authenticate();
    console.log('YouTube OAuth2 kimlik doğrulaması başarıyla kaydedildi (tokens.json).');
    return;
  }

  if (command === 'setup:ytdlp') {
    await installYtDlp((msg) => console.log(msg));
    return;
  }

  throw new Error(`Bilinmeyen komut: ${command}`);
}

main().catch((err) => {
  console.error('\nHata:', err instanceof Error ? err.message : err);
  process.exit(1);
});
