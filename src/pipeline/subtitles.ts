import fs from 'node:fs';
import path from 'node:path';
import { SubtitleConfig, WordTimestamp } from '../types.js';

function formatAssTime(sec: number): string {
  const clamped = Math.max(0, sec);
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = Math.floor(clamped % 60);
  const cs = Math.floor((clamped - Math.floor(clamped)) * 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

function escapeAssText(text: string): string {
  return text.replace(/\\/g, '\\\\').replace(/\{/g, '\\{').replace(/\}/g, '\\}');
}

interface RawEvent {
  start: number;
  end: number;
  text: string;
}

const EMOTION_WORD_REGEX = /^(OLAMAZ|PATLADI|ÇILDIRDI|HAYIR|YAKALANDIK|PARA|DOLAR|ŞAKA|YUH|OHA|DELİ|KAÇ|DUR|ÖLDÜM|BİTTİ|İMKANSIZ|EFSANE|REKOR|YANLIŞ|TROL|POLİS|KORKUNÇ|SAÇMA|BİR|SIFIR|MİLYON|BİN|WHAT|WAIT|INSANE|COOKED|ACTUALLY|CRAZY|IMPOSSIBLE|DEAD|SCAM|BANNED|EXPOSED|RIGGED|CLUTCH|MILLION|THOUSAND|NOOO|STOP|BRO)$/i;

/**
 * Generates an ASS subtitle file with word-by-word karaoke highlighting,
 * emotion/shock keyword red-gold pop, spring pop-up scale animation,
 * closing 2.2s comment-trigger CTA banner, and strict NON-OVERLAPPING timestamps.
 */
export function generateKaraokeAss(params: {
  words: WordTimestamp[];
  clipStartSec: number;
  clipEndSec: number;
  hookText?: string;
  outroCta?: string;
  config: SubtitleConfig;
  outputPath: string;
}): string {
  const { words, clipStartSec, clipEndSec, hookText, outroCta, config, outputPath } = params;
  const clipDur = Math.max(1, clipEndSec - clipStartSec);

  // Filter, shift relative to clip start, sort chronologically, and clamp overlapping word bounds
  const relWords = words
    .map((w) => ({
      ...w,
      text: w.text
        .replace(/\[\s*(?:__|music|applause|laughter|gasp|cheering|müzik|alkış|kahkaha)\s*\]/gi, '')
        .replace(/^[\[\]_]+$/, '')
        .trim(),
    }))
    .filter((w) => w.endSec > clipStartSec && w.startSec < clipEndSec && w.text.length > 0)
    .map((w) => ({
      text: w.text,
      startSec: Math.max(0, w.startSec - clipStartSec),
      endSec: Math.min(clipDur, Math.max(w.startSec - clipStartSec + 0.08, w.endSec - clipStartSec)),
    }))
    .sort((a, b) => a.startSec - b.startSec);

  // Ensure individual word timestamps never overlap each other
  for (let i = 0; i < relWords.length - 1; i++) {
    if (relWords[i].endSec > relWords[i + 1].startSec) {
      relWords[i].endSec = Math.max(relWords[i].startSec + 0.05, relWords[i + 1].startSec);
    }
  }

  // On Linux cloud runners, Windows fonts like "Arial Black" are unavailable; use installed bold-capable DejaVu Sans
  const effectiveFont =
    process.platform !== 'win32' && /arial|impact|segoe/i.test(config.fontName)
      ? 'DejaVu Sans'
      : config.fontName;

  const header = `[Script Info]
Title: ClipForge Auto Subtitles
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,${effectiveFont},${config.fontSize},${config.primaryColor},${config.highlightColor},${config.outlineColor},&H80000000,-1,0,0,0,100,100,1,0,1,${config.outlineWidth},3,2,60,60,${config.marginV},1
Style: Hook,${effectiveFont},58,&H00FFFFFF,&H0000E5FF,&H00000000,&HAA000000,-1,0,0,0,100,100,1,0,3,14,0,8,80,80,220,1
Style: OutroCta,${effectiveFont},48,&H0000E5FF,&H00FFFFFF,&H00000000,&HCC000000,-1,0,0,0,100,100,1,0,3,12,0,8,70,70,235,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const linesOut: string[] = [];

  // Optional pop-up Hook Title banner in the first 2.4 seconds (separate top layer)
  if (config.showHookTitle && hookText && hookText.trim().length > 0) {
    const cleanHook = escapeAssText(hookText.trim().toUpperCase());
    const hookEnd = Math.min(2.4, Math.max(1.4, clipDur));
    linesOut.push(
      `Dialogue: 2,${formatAssTime(0.05)},${formatAssTime(hookEnd)},Hook,,0,0,0,,{\\fscx60\\fscy60\\t(0,140,\\fscx108\\fscy108)\\t(140,240,\\fscx100\\fscy100)\\fad(120,250)}${cleanHook}`
    );
  }

  // Closing 2.2s comment-trigger CTA banner (drives comments/likes to unlock 10K+ wave!)
  if (outroCta && outroCta.trim().length > 0 && clipDur >= 8) {
    const cleanOutro = escapeAssText(outroCta.trim().toUpperCase());
    const outroStart = Math.max(3.0, clipDur - 2.3);
    linesOut.push(
      `Dialogue: 2,${formatAssTime(outroStart)},${formatAssTime(clipDur - 0.05)},OutroCta,,0,0,0,,{\\fscx75\\fscy75\\t(0,140,\\fscx106\\fscy106)\\t(140,220,\\fscx100\\fscy100)\\fad(120,180)}${cleanOutro}`
    );
  }

  // Group words into punchy lines (default 3 words per line)
  const chunkSize = Math.max(1, config.wordsPerLine);
  const chunks: WordTimestamp[][] = [];
  let current: WordTimestamp[] = [];

  for (const w of relWords) {
    const prev = current[current.length - 1];
    const hasLongPause = prev && w.startSec - prev.endSec > 0.55;
    if (current.length >= chunkSize || hasLongPause) {
      if (current.length > 0) chunks.push(current);
      current = [];
    }
    current.push(w);
  }
  if (current.length > 0) chunks.push(current);

  // Build flat karaoke events list
  const rawEvents: RawEvent[] = [];
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.length; i++) {
      const active = chunk[i];
      const next = chunk[i + 1];
      const start = active.startSec;
      const end = next ? next.startSec : active.endSec + 0.04;

      const lineParts = chunk.map((w, idx) => {
        const upper = w.text.toUpperCase();
        const txt = escapeAssText(upper);
        const stripped = upper.replace(/[^A-ZÇĞİÖŞÜ0-9]/gi, '');
        const isEmotion = EMOTION_WORD_REGEX.test(stripped) || /\d{2,}/.test(stripped);
        if (idx === i) {
          const activeColor = isEmotion ? '&H003848FF' : config.highlightColor; // Vivid crimson-orange for shock words, gold for normal
          const peakScale = isEmotion ? 122 : 112;
          return `{\\c${activeColor}\\fscx${peakScale}\\fscy${peakScale}\\t(0,90,\\fscx104\\fscy104)}${txt}{\\r}`;
        }
        return txt;
      });

      rawEvents.push({
        start,
        end: Math.min(clipDur, Math.max(start + 0.04, end)),
        text: lineParts.join(' '),
      });
    }
  }

  // STRICT MONOTONIC NON-OVERLAPPING PASS:
  // Guarantees zero overlap between any two consecutive karaoke subtitle frames!
  rawEvents.sort((a, b) => a.start - b.start);
  for (let i = 0; i < rawEvents.length - 1; i++) {
    const cur = rawEvents[i];
    const nxt = rawEvents[i + 1];
    if (cur.end > nxt.start) {
      cur.end = nxt.start;
    }
  }

  for (const ev of rawEvents) {
    if (ev.end - ev.start < 0.03) continue;
    linesOut.push(
      `Dialogue: 1,${formatAssTime(ev.start)},${formatAssTime(ev.end)},Default,,0,0,0,,${ev.text}`
    );
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, header + linesOut.join('\n') + '\n', 'utf-8');
  return outputPath;
}
