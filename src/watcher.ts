import fs from 'node:fs';
import path from 'node:path';
import chokidar from 'chokidar';
import { ensureDirectories, INPUT_DIR, PROCESSED_DIR } from './config.js';
import { runPipeline } from './pipeline/runner.js';

const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.mov', '.webm']);

export function startFolderWatcher(): void {
  ensureDirectories();
  const queue: string[] = [];
  let processing = false;

  const processNext = async () => {
    if (processing || queue.length === 0) return;
    processing = true;
    const filePath = queue.shift()!;

    try {
      if (!fs.existsSync(filePath)) return;
      console.log(`\n[Watcher] Yeni video işleniyor: ${path.basename(filePath)}`);
      const clips = await runPipeline({
        sourcePath: filePath,
        onProgress: (stage, message) => {
          console.log(`  [${stage}] ${message}`);
        },
      });
      console.log(`[Watcher] Tamamlandı (${clips.length} klip). Kaynak processed/ klasörüne taşınıyor.`);

      const destPath = path.join(PROCESSED_DIR, `${Date.now()}_${path.basename(filePath)}`);
      fs.renameSync(filePath, destPath);
    } catch (err) {
      console.error(`[Watcher] Hata (${path.basename(filePath)}):`, err);
    } finally {
      processing = false;
      void processNext();
    }
  };

  console.log(`[Watcher] İzlenen klasör: ${INPUT_DIR}`);
  console.log('[Watcher] MP4, MKV, MOV veya WEBM dosyalarını bu klasöre bırakın...\n');

  const watcher = chokidar.watch(INPUT_DIR, {
    ignoreInitial: false,
    depth: 0,
    awaitWriteFinish: {
      stabilityThreshold: 2500,
      pollInterval: 500,
    },
  });

  watcher.on('add', (filePath) => {
    const ext = path.extname(filePath).toLowerCase();
    if (!VIDEO_EXTS.has(ext)) return;
    console.log(`[Watcher] Kuyruğa eklendi: ${path.basename(filePath)}`);
    queue.push(filePath);
    void processNext();
  });
}
