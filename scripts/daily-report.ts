import { execFileSync } from 'node:child_process';
import { ensureYtDlp } from '../src/utils/ytdlp.js';

const CHANNEL_HANDLE = process.env.CLIPFORGE_CHANNEL || '@Clipexe-40';
const GH_REPO = process.env.CLIPFORGE_REPO || 'Kyspai/clipforge-auto';

interface ShortStats {
  id: string;
  title: string;
  views: number;
  likes: number;
  comments: number;
  duration: number;
  uploadDate: string;
}

async function main() {
  const bin = await ensureYtDlp();
  console.log(`\n=== CLIPFORGE AUTO — GÜNLÜK YÖNETİCİ RAPORU (${new Date().toLocaleString('tr-TR')}) ===\n`);

  // 1) Fetch channel Shorts list
  let entries: Array<{ id: string }> = [];
  try {
    const raw = execFileSync(
      bin,
      ['--flat-playlist', '--dump-single-json', '--no-warnings', `https://www.youtube.com/${CHANNEL_HANDLE}/shorts`],
      { encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 }
    );
    const parsed = JSON.parse(raw) as { entries?: Array<{ id: string }> };
    entries = (parsed.entries || []).slice(0, 20);
  } catch (err) {
    console.log('Kanal Shorts listesi okunamadı (henüz video olmayabilir):', err instanceof Error ? err.message.slice(0, 120) : err);
  }

  const stats: ShortStats[] = [];
  for (const item of entries) {
    try {
      const out = execFileSync(
        bin,
        ['--dump-json', '--no-warnings', '--ignore-no-formats-error', `https://www.youtube.com/shorts/${item.id}`],
        { encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024 }
      );
      const d = JSON.parse(out.trim().split('\n').pop() || '{}') as Record<string, unknown>;
      stats.push({
        id: item.id,
        title: String(d.title || item.id),
        views: Number(d.view_count || 0),
        likes: Number(d.like_count || 0),
        comments: Number(d.comment_count || 0),
        duration: Number(d.duration || 0),
        uploadDate: String(d.upload_date || ''),
      });
    } catch {
      // skip transient lookup error
    }
  }

  const totalViews = stats.reduce((s, x) => s + x.views, 0);
  const totalLikes = stats.reduce((s, x) => s + x.likes, 0);
  const avgViews = stats.length ? Math.round(totalViews / stats.length) : 0;

  console.log(`Kanal: ${CHANNEL_HANDLE} | Toplam Shorts: ${stats.length} | Toplam İzlenme: ${totalViews} | Ort. İzlenme: ${avgViews} | Beğeni: ${totalLikes}`);
  for (const s of stats) {
    console.log(`  - [${s.uploadDate}] (${s.duration}s) ${s.views} izlenme, ${s.likes} beğeni | ${s.title} -> https://youtube.com/shorts/${s.id}`);
  }

  // 2) Fetch recent GitHub Actions runs
  try {
    console.log('\n--- Son 6 Bulut Koşusu (GitHub Actions) ---');
    const runs = execFileSync('gh', ['run', 'list', '--repo', GH_REPO, '--limit', '6'], { encoding: 'utf-8' });
    console.log(runs.trim());
  } catch {
    console.log('GitHub Actions özeti alınamadı (gh CLI oturumu gerekli).');
  }
}

main().catch((err) => {
  console.error('Rapor hatası:', err);
  process.exit(1);
});
