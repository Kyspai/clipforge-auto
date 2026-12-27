import { GoogleGenAI } from '@google/genai';
import crypto from 'node:crypto';
import { getEnv } from '../config.js';
import { AudioPeak, HighlightClip, TranscriptResult } from '../types.js';

function formatTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function buildTimestampedTranscript(transcript: TranscriptResult): string {
  if (transcript.words.length === 0) {
    return transcript.fullText || '(Konuşma tespit edilmedi)';
  }
  // Group words into ~5 second chunks for compact, readable LLM context
  const lines: string[] = [];
  let bucketStart = transcript.words[0].startSec;
  let bucketWords: string[] = [];

  for (const w of transcript.words) {
    if (w.startSec - bucketStart >= 5 && bucketWords.length > 0) {
      lines.push(`[${formatTime(bucketStart)} - ${formatTime(w.startSec)}] ${bucketWords.join(' ')}`);
      bucketStart = w.startSec;
      bucketWords = [];
    }
    bucketWords.push(w.text);
  }
  if (bucketWords.length > 0) {
    const lastEnd = transcript.words[transcript.words.length - 1].endSec;
    lines.push(`[${formatTime(bucketStart)} - ${formatTime(lastEnd)}] ${bucketWords.join(' ')}`);
  }
  return lines.join('\n');
}

const HIGHLIGHTS_SCHEMA = {
  type: 'object',
  properties: {
    clips: {
      type: 'array',
      description: 'Seçilen en iyi, en komik veya en heyecanlı Shorts klip adayları',
      items: {
        type: 'object',
        properties: {
          startSec: { type: 'number', description: 'Klibin başlangıç saniyesi' },
          endSec: { type: 'number', description: 'Klibin bitiş saniyesi' },
          title: {
            type: 'string',
            description: 'YouTube Shorts için dikkat çekici Türkçe başlık (maks 75 karakter)',
          },
          hookText: {
            type: 'string',
            description: 'Videonun ilk 2.4 saniyesinde ekranda görünecek, başlığı tekrar etmeyen 2-4 kelimelik vurucu kanca',
          },
          outroCta: {
            type: 'string',
            description: 'Videonun son 2.2 saniyesinde ekranda görünecek, izleyiciyi yoruma çeken 2-5 kelimelik kısa soru (örn: SEN OLSAN NE YAPARDIN? 👇)',
          },
          description: {
            type: 'string',
            description: 'Kısa ve etkileşim odaklı Türkçe açıklama',
          },
          hashtags: {
            type: 'array',
            items: { type: 'string' },
            description: 'Hashtag listesi (# işareti olmadan, örn: shorts, gaming, valorant)',
          },
          reason: {
            type: 'string',
            description: 'Bu anın neden komik veya önemli olduğuna dair 1 cümlelik gerekçe',
          },
          hookStrength: {
            type: 'number',
            description: '0-25 arası: İlk 2 saniyede izleyiciyi kaydırmaktan alıkoyma gücü',
          },
          humorOrShock: {
            type: 'number',
            description: '0-25 arası: Kahkaha, rage, şok veya beklenmedik kırılma puanı',
          },
          standaloneClarity: {
            type: 'number',
            description: '0-25 arası: Yayının öncesini bilmeden tek başına anlaşılıp izlenebilirlik',
          },
          retentionPacing: {
            type: 'number',
            description: '0-25 arası: Akıcılık, tempo ve sonuna kadar / tekrar izlenme potansiyeli',
          },
          viralityScore: {
            type: 'number',
            description: 'Yukarıdaki 4 puanın toplamı (0-100 arası viral potansiyel puanı)',
          },
        },
        required: [
          'startSec',
          'endSec',
          'title',
          'hookText',
          'outroCta',
          'description',
          'hashtags',
          'reason',
          'hookStrength',
          'humorOrShock',
          'standaloneClarity',
          'retentionPacing',
          'viralityScore',
        ],
      },
    },
  },
  required: ['clips'],
};

const HIGHLIGHTS_SCHEMA_EN = {
  type: 'object',
  properties: {
    clips: {
      type: 'array',
      description: 'Top viral, funniest, or most chaotic English YouTube Shorts clip candidates',
      items: {
        type: 'object',
        properties: {
          startSec: { type: 'number', description: 'Clip start time in seconds' },
          endSec: { type: 'number', description: 'Clip end time in seconds' },
          title: {
            type: 'string',
            description: 'Punchy YouTube Shorts title strictly in ENGLISH (max 52 chars). NEVER output Turkish.',
          },
          hookText: {
            type: 'string',
            description: '2-4 word high-tension ENGLISH hook shown in the first 2.4s (must not repeat title)',
          },
          outroCta: {
            type: 'string',
            description: '2-5 word ENGLISH comment-trigger question shown in final 2.2s (e.g. WHAT WOULD YOU DO? 👇)',
          },
          description: {
            type: 'string',
            description: 'Short engaging ENGLISH description ending with a comment question. NEVER output Turkish.',
          },
          hashtags: {
            type: 'array',
            items: { type: 'string' },
            description: 'English hashtags without # (e.g. shorts, gaming, caseoh)',
          },
          reason: {
            type: 'string',
            description: '1-sentence English explanation of why this moment is viral',
          },
          hookStrength: { type: 'number', description: '0-25: First 2-second scroll-stopping hook power' },
          humorOrShock: { type: 'number', description: '0-25: Laugh, rage, scream, panic, or shock payoff score' },
          standaloneClarity: { type: 'number', description: '0-25: Full setup+payoff clarity for a stranger' },
          retentionPacing: { type: 'number', description: '0-25: Fast pacing and rewatch/loop potential' },
          viralityScore: { type: 'number', description: 'Sum of the 4 scores above (0-100)' },
        },
        required: [
          'startSec',
          'endSec',
          'title',
          'hookText',
          'outroCta',
          'description',
          'hashtags',
          'reason',
          'hookStrength',
          'humorOrShock',
          'standaloneClarity',
          'retentionPacing',
          'viralityScore',
        ],
      },
    },
  },
  required: ['clips'],
};

export interface SelectHighlightsParams {
  transcript: TranscriptResult;
  audioPeaks: AudioPeak[];
  heatmapPeaks?: Array<{ startSec: number; endSec: number; score: number }>;
  durationSec: number;
  maxClips: number;
  minClipSeconds: number;
  maxClipSeconds: number;
  streamerName?: string;
  sourceTitle?: string;
  language?: string;
}

const PROFANITY_REGEX = /\b(amk|aq|amına|amina|sikeyim|sikerim|siktir|siktiğimin|orospu|piç|pic|yarrak|göt|gotunu|taşşak|pandik\w*|ananı|anani|fuck\w*|shit\w*|bitch\w*|cunt\w*|nigg\w*|fagg\w*|retar\w*|banged|murder\w*|suicide|naked|nude|porn\w*)\b/gi;

function sanitizeTitleText(text: string): string {
  return text
    .replace(/\[\s*(?:__|music|applause|laughter|gasp|cheering|müzik|alkış|kahkaha)\s*\]/gi, '')
    .replace(PROFANITY_REGEX, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([!?,.:;])/g, '$1')
    .trim();
}

/**
 * Hybrid AI highlight detection: combines YouTube Most-Replayed Heatmap + FFmpeg audio energy peaks
 * + word-level transcript and uses Gemini 4 Hydrogen with structured JSON output to select the best moments.
 */
export async function selectHighlightsHybrid(
  params: SelectHighlightsParams
): Promise<HighlightClip[]> {
  const { geminiApiKey } = getEnv();
  const {
    transcript,
    audioPeaks,
    heatmapPeaks = [],
    durationSec,
    maxClips,
    minClipSeconds,
    maxClipSeconds,
    streamerName,
    sourceTitle,
    language = 'tr-TR',
  } = params;
  const isEn = language.toLowerCase().startsWith('en');

  if (!geminiApiKey) {
    return fallbackHighlightsFromPeaks(audioPeaks, durationSec, maxClips, minClipSeconds, maxClipSeconds);
  }

  const ai = new GoogleGenAI({ apiKey: geminiApiKey });

  const heatmapSummary =
    heatmapPeaks.length > 0
      ? heatmapPeaks
          .map(
            (h) =>
              isEn
                ? `- ${h.startSec}s–${h.endSec}s (${formatTime(h.startSec)}): Most-Replayed Intensity ${Math.round(h.score * 100)}%`
                : `- ${h.startSec}s–${h.endSec}s (${formatTime(h.startSec)}): İzleyici Tekrar İzleme Yoğunluğu %${Math.round(h.score * 100)}`
          )
          .join('\n')
      : isEn
        ? '(No heatmap data)'
        : '(Heatmap verisi yok)';

  const peaksSummary =
    audioPeaks.length > 0
      ? audioPeaks
          .map(
            (p) =>
              `- ${p.startSec}s–${p.endSec}s (${formatTime(p.startSec)}): RMS ${p.rmsDb} dB, Peak ${p.peakDb} dB`
          )
          .join('\n')
      : isEn
        ? '(No major audio peaks)'
        : '(Belirgin ses piki yok)';

  // Full-video chunking: if a 2-3h VOD transcript exceeds 34,000 chars, split into up to 3 balanced chunks
  // (beginning / middle / end) so ZERO minutes of a 3-hour stream are ever truncated!
  const rawTranscriptText = buildTimestampedTranscript(transcript);
  const MAX_CHUNK_CHARS = 34000;
  const transcriptChunks: string[] = [];
  if (rawTranscriptText.length <= MAX_CHUNK_CHARS) {
    transcriptChunks.push(rawTranscriptText);
  } else {
    const numChunks = Math.min(3, Math.ceil(rawTranscriptText.length / MAX_CHUNK_CHARS));
    const sliceLen = Math.ceil(rawTranscriptText.length / numChunks);
    for (let c = 0; c < numChunks; c++) {
      const startIdx = c * sliceLen;
      const chunk = rawTranscriptText.slice(startIdx, startIdx + Math.min(sliceLen, MAX_CHUNK_CHARS));
      if (chunk.trim().length > 100) transcriptChunks.push(chunk);
    }
  }

  const perChunkMax = transcriptChunks.length > 1 ? Math.max(1, maxClips) : maxClips;
  const countInstruction =
    perChunkMax > 0
      ? `en fazla ${perChunkMax} adet EN KOMİK, EN KRİTİK veya EN VİRAL anı seçmek (sadece gerçekten kaliteli olanları seç, sayıyı doldurmak için zayıf an ekleme).`
      : `videodan çıkarılabilecek TÜM gerçekten komik, heyecanlı, izlenme/retention potansiyeli yüksek kaliteli anları seçmek (sabit bir sayı sınırı yok: 10 dakikalık videoda 6 harika an varsa 6'sını da seç, sadece 2 tane varsa 2'sini seç; sıkıcı veya sıradan anları kesinlikle alma, yalnızca viralityScore >= 72 olan güçlü anları döndür).`;

  const streamerContext = streamerName
    ? `Yayıncı / Kanal Adı: ${streamerName}${sourceTitle ? ` | Video Başlığı: ${sourceTitle}` : ''}`
    : sourceTitle
      ? `Video Başlığı: ${sourceTitle}`
      : '';

  const buildPromptForChunk = (chunkText: string, chunkIndex: number, totalChunks: number) => isEn ? `You are an elite viral YouTube Shorts / TikTok gaming clip editor. Analyze the heatmap, audio peaks, and timestamped transcript below to select at most ${perChunkMax || 1} HIGHEST-VIRALITY moment(s) from this stream.

${streamerName ? `Streamer: ${streamerName}` : ''}${sourceTitle ? ` | Source Title: ${sourceTitle}` : ''}
Total Video Duration: ${durationSec.toFixed(1)}s${totalChunks > 1 ? ` (Part ${chunkIndex + 1}/${totalChunks})` : ''}

HIGH-ENERGY CHAOS STANDARD (MANDATORY):
ONLY pick explosive, loud, high-stakes moments with a real vocal/emotional/action spike:
(1) Sudden panic, disaster, explosion, or jumpscare freakout,
(2) Intense rage, screaming, or heated squad argument/betrayal,
(3) Huge gaming fail / losing progress in 2 seconds,
(4) Uncontrollable contagious laughter or brutal roast with an immediate payoff.
HARD REJECT (give humorOrShock <= 8, viralityScore <= 45, NEVER select): calm chatting, dry trivia/wordplay, random Q&A, slow stories, normal walking/looting, mild chuckles, or any flat-audio segment without an obvious climax! Prefer clips overlapping HEATMAP or AUDIO PEAKS.

STRICT RULES (100% ENGLISH OUTPUT ONLY — NEVER OUTPUT TURKISH IN TITLE, HOOK, DESCRIPTION, OR TAGS):
1. Clip duration MUST be strictly between ${minClipSeconds} and ${maxClipSeconds} seconds.
2. COMPLETE MINI-STORY (CLEAR SETUP + PAYOFF, ZERO DEAD AIR): NEVER drop viewers into a random mid-sentence scream without context! Always start cleanly on the exact 1-3 second trigger/setup line (e.g., the dare, question, or moment right before disaster) so a stranger who didn't watch the stream understands 100% of the clip from start to finish — only trim slow rambling/dead air before that trigger, and end cleanly right after the punchline/reaction.
3. CLEAN TITLE & ZERO PROFANITY (MANDATORY): NEVER put profanity, slurs, or gambling terms in title, hookText, outroCta, or description.
4. CONCRETE SHORT TITLE (<= 52 chars) + NO AI SLOP: Put streamer name + concrete quote/number/event first (e.g. "${streamerName || 'CaseOh'}: \\"Bro Lost 4 Hours In 2 Seconds!\\" 💀"). Ban generic clichés like "Unexpected Moment!" or "You Won't Believe!".
5. DUAL-LAYER HOOK: hookText (2-4 words shown first 2.4s) MUST NOT repeat the title — add a complementary tension line (e.g. "WAIT FOR THE END" or "3 SECONDS LATER...").
6. outroCta (2-5 words shown final 2.2s): Short comment-trigger question in English (e.g. "WHAT WOULD YOU DO? 👇" or "WAS HE COOKED? 👇").
7. Hashtags: Only top 3-4 tags (streamer name, game name, shorts). End description with a short English comment question.

--- HEATMAP ---
${heatmapSummary}
--- AUDIO PEAKS ---
${peaksSummary}
--- TRANSCRIPT ---
${chunkText}
` : `Sen dünyanın en iyi YouTube Shorts / TikTok viral içerik analisti ve oyun editörüsün. Görevin, aşağıdaki izleyici ısı haritası (en çok tekrar izlenen anlar), ses pikleri ve zaman damgalı konuşma metnini birlikte analiz ederek EN YÜKSEK İZLENME POTANSİYELİNE SAHİP ${countInstruction}

${streamerContext ? `${streamerContext}\n` : ''}Video Toplam Süresi: ${durationSec.toFixed(1)} saniye${totalChunks > 1 ? ` (Bölüm ${chunkIndex + 1}/${totalChunks})` : ''}
VİRAL PUANLAMA KRİTERLERİ (Toplam 100 Puan):
- hookStrength (0-25): İlk 2 saniyede şok/merak/kahkaha ile kaydırmayı durduruyor mu?
- humorOrShock (0-25): ÖNCELİK SIRASI: (1) Ekip içi sert tartışma/kavga/troll, (2) Büyük oyun faili veya 1 saatlik emeğin çöp olması, (3) Gerçek sinir krizi (rage) veya kahkaha patlaması, (4) Şok edici beklenmedik olay. Sakin, düz sohbet ve düşük enerjili anlara DÜŞÜK puan ver ve ele!
- standaloneClarity (0-25): Yayının öncesini bilmeyen biri tek başına izleyip keyif alabilir mi?
- retentionPacing (0-25): Sıkıcı boşluk olmadan sonuna kadar ve tekrar izletir mi?

KESİN ELEME & YOUTUBE ALGORİTMA KURALLARI:
1. YAYIN AÇILIŞI, KAMERA/MİKROFON TESTİ, "HOŞ GELDİNİZ / SESİM GELİYOR MU" GİBİ GİRİŞ ANLARINI KESİNLİKLE SEÇME!
2. Her klip mutlaka ${minClipSeconds} ile ${maxClipSeconds} saniye arasında olmalı (video kısaysa mevcut süreyi aşma).
3. Klipler birbirleriyle çakışmamalı.
4. İLK YARIM SANİYE KURALI (0.18 sn MEDYAN): Klibi sakin boşluktan veya nefesten başlatma — konuşmanın/tepkilerin tam ilk hecesinden başlat; tepki/kahkaha biter bitmez kes (ideal süre 22-35 saniye).
5. ELRAENN KAOS & ENERJİ STANDARDI (ZORUNLU — KURU SOHBET YASAĞI):
   - SADECE gerçek ses/tepki patlaması olan yüksek enerjili anları seç: ani panik/patlama/felaket ("Dur elinde patlayacak!" tarzı), büyük oyun fail'i, kontrolden çıkan kahkaha/çığlık, ekip içi hararetli kavga/ihanet veya ani jumpscare/şok anı.
   - KESİN RED (ASLA SEÇME — humorOrShock <= 8, viralityScore <= 45 ver): sakin muhabbet, kuru kelime şakası/genel kültür tartışması ("patates bitki mi sebze mi?" tarzı boş sohbet), yavaş hikâye anlatımı, düz soru-cevap, sıradan yürüyüş/envanter düzenleme veya sadece hafif gülümseten anlar!
   - İzleyici ısı haritası (Heatmap) veya yüksek SES PİKİ (dB) ile çakışan kaotik anları mutlaka öne al; ses piki olmayan düz konuşmaları seçme.
6. TEMİZ BAŞLIK & KÜFÜR YASAĞI (ZORUNLU): Başlık (title), ekrandaki kanca (hookText), outroCta ve açıklama (description) içinde ASLA ağır küfür, argo veya müstehcen ifade kullanma (YouTube Keşfet algoritması başlıkta küfür olan Shorts'ları 0 izlenmede bırakır). Küfürlü bir an seçtiysen bile başlığı tamamen temiz, yüksek merak uyandıran viral bir ifadeyle yaz!
7. SOMUT & KISA BAŞLIK + "AI YAZMIŞ" İŞARETİ YASAĞI (<= 52 KARAKTER):
   - Başlık EN FAZLA 52 karakter olsun, yayıncı adı ve en vurucu/somut kelime EN BAŞTA gelsin.
   - "Beklenmedik Olay!", "Bunu Hiç Beklemiyordu!", "Sınırları Zorluyor!", uzun tire (—) gibi jenerik AI klişelerini YASAKLA! Onun yerine klibin içindeki SOMUT nesneyi, sayıyı veya gerçek repliği yaz (ör: "${streamerName || 'Cordiseps'}: \\"1000$ Yatırıp 700$ Kazandık\\" 😂" veya "${streamerName || 'Elraenn'}: \\"Ne Açık Bıraktınız?!\\" 😱").
   - VAAT TESTİ: Başlığın ve hookText'in verdiği söz klibin içinde gerçekten gerçekleşmeli (boş tıklama yemi yasak).
   - ÇİFT KATMAN KURALI: Ekrandaki hookText (2-4 kelime) ASLA başlığı tekrar etmesin; başlığı tamamlayan ikinci bir merak/gerilim cümlesi söylesin (ör: Başlık replikse, hookText "SON SANİYEYE DİKKAT" veya "3 SANİYE SONRA FARK ETTİ" gibi olsun).
   - outroCta: Videonun son 2.2 saniyesinde ekranda çıkacak 2-5 kelimelik yorum sorusu (ör: "SEN OLSAN NE YAPARDIN? 👇" veya "SENCE HAKLI MI? 👇").
   - Hashtags listesine sadece en güçlü 3-4 etiketi koy (yayıncı adı + oyun adı + shorts).
8. ETKİLEŞİM & YORUM TETİKLEYİCİ (10K+ DALGA KURALI): Açıklama (description) sonuna mutlaka izleyiciyi yorum yapmaya iten kısa, samimi bir soru ekle (ör: "Siz olsanız ne tepki verirdiniz? Yorumlara yazın 👇" veya "Bu anı canlı izleyenler var mı? 😂").

--- İZLEYİCİ ISI HARİTASI (EN ÇOK TEKRAR İZLENEN ANLAR) ---
${heatmapSummary}

--- SES PİKLERİ (Yüksek Tepki / Kahkaha / Aksiyon Anları) ---
${peaksSummary}

--- ZAMAN DAMGALI TRANSKRİPT ---
${chunkText}
`;

  interface RawClip extends Omit<HighlightClip, 'id' | 'scoreBreakdown'> {
    hookStrength?: number;
    humorOrShock?: number;
    standaloneClarity?: number;
    retentionPacing?: number;
  }

  const models = ['gemini-4-hydrogen', 'gemini-4-hydrogen', 'gemini-3.5-flash', 'gemini-3.5-flash-lite'];
  const allRawClips: RawClip[] = [];

  for (let cIdx = 0; cIdx < transcriptChunks.length; cIdx++) {
    const prompt = buildPromptForChunk(transcriptChunks[cIdx], cIdx, transcriptChunks.length);
    let rawJson = '';
    for (let attempt = 0; attempt < models.length; attempt++) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const interaction: any = await ai.interactions.create({
          model: models[attempt],
          input: prompt,
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: isEn ? HIGHLIGHTS_SCHEMA_EN : HIGHLIGHTS_SCHEMA,
          },
        } as never);
        rawJson = interaction.output_text || '';
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if ((msg.includes('503') || msg.includes('429')) && attempt < models.length - 1) {
          await new Promise((r) => setTimeout(r, 4000));
          continue;
        }
        if (transcriptChunks.length > 1) break; // keep candidates from other chunks if one chunk fails
        throw err;
      }
    }
    if (rawJson) {
      try {
        const parsed = JSON.parse(rawJson) as { clips?: RawClip[] };
        if (Array.isArray(parsed.clips)) {
          allRawClips.push(...parsed.clips);
        }
      } catch {
        // ignore malformed chunk JSON
      }
    }
  }

  if (allRawClips.length === 0) {
    console.warn('[Highlights] Gemini boş/geçersiz sonuç döndürdü — kör yedek başlık ("Efsane Yayın Anı #1") yerine video atlanıyor.');
    return [];
  }

  const rawClips = allRawClips;

  const sanitized: HighlightClip[] = rawClips
    .map((c) => {
      const targetMin = Math.min(durationSec, Math.max(12, minClipSeconds));
      const targetMax = Math.min(durationSec, Math.max(targetMin, maxClipSeconds));
      let startSec = Math.max(0, Math.min(c.startSec, Math.max(0, durationSec - targetMin)));
      let endSec = Math.min(durationSec, c.endSec);
      if (endSec - startSec < targetMin) {
        endSec = Math.min(durationSec, startSec + targetMin);
        startSec = Math.max(0, endSec - targetMin);
      }
      if (endSec - startSec > targetMax) {
        endSec = startSec + targetMax;
      }
      const hookStrength = c.hookStrength ?? 18;
      const humorOrShock = c.humorOrShock ?? 18;
      const standaloneClarity = c.standaloneClarity ?? 18;
      const retentionPacing = c.retentionPacing ?? 18;
      const computedScore = Math.min(
        100,
        Math.max(0, c.viralityScore || hookStrength + humorOrShock + standaloneClarity + retentionPacing)
      );
      const cleanTitle = sanitizeTitleText(c.title) || (isEn ? 'Wild Stream Moment!' : 'Efsane Yayın Anı!');
      const cleanHook = sanitizeTitleText(c.hookText) || (isEn ? 'WAIT FOR THIS!' : 'BU AN KAÇMAZ!');
      const cleanOutro = sanitizeTitleText(c.outroCta || '') || (isEn ? 'WHAT WOULD YOU DO? 👇' : 'SEN OLSAN NE YAPARDIN? 👇');
      const cleanDesc = sanitizeTitleText(c.description);
      return {
        id: crypto.randomBytes(5).toString('hex'),
        startSec: Math.round(startSec * 100) / 100,
        endSec: Math.round(endSec * 100) / 100,
        title: cleanTitle,
        hookText: cleanHook,
        outroCta: cleanOutro,
        description: cleanDesc,
        hashtags: (c.hashtags || []).map((t) => t.replace(/^#/, '').trim()).filter(Boolean),
        reason: c.reason,
        viralityScore: computedScore,
        scoreBreakdown: {
          hookStrength,
          humorOrShock,
          standaloneClarity,
          retentionPacing,
        },
      };
    })
    .map((c) => {
      // Real acoustic & replay energy verification: reward explosive/replayed moments, penalize flat calm talking!
      const hasHeatmap = heatmapPeaks.some((h) => h.endSec >= c.startSec && h.startSec <= c.endSec && h.score >= 0.45);
      const hasAudioPeak = audioPeaks.some((p) => p.endSec >= c.startSec && p.startSec <= c.endSec);
      let adjusted = c.viralityScore;
      if (hasHeatmap) adjusted += 8;
      if (hasAudioPeak) adjusted += 6;
      if (!hasHeatmap && !hasAudioPeak && audioPeaks.length > 0) {
        adjusted -= 14; // Hard penalty for flat, quiet chat clips
      }
      if ((c.scoreBreakdown?.humorOrShock ?? 18) < 17) {
        adjusted -= 12; // Penalize low-comedy / dry moments
      }
      return {
        ...c,
        viralityScore: Math.max(0, Math.min(100, Math.round(adjusted))),
      };
    })
    .filter((c) => c.endSec - c.startSec >= 5 && c.viralityScore >= 80 && (c.scoreBreakdown?.humorOrShock ?? 18) >= 18 && (durationSec <= 600 || c.startSec < durationSec - 120))
    .sort((a, b) => b.viralityScore - a.viralityScore);

  const finalClips = maxClips > 0 ? sanitized.slice(0, maxClips) : sanitized;

  // STRICT QUALITY GATE: If Gemini analyzed the VOD and ZERO clips passed the 80+ / high-energy bar,
  // return [] so Radar skips this boring VOD and picks a better streamer instead of uploading filler!
  if (finalClips.length === 0) {
    console.warn('[Highlights] Kalite barajını (80+ viral, 18+ komedi/kaos) geçen klip yok — sıkıcı VOD atlanıyor.');
    return [];
  }

  return finalClips;
}

/**
 * Purely local audio-peak fallback when Gemini API key is not configured.
 */
export function fallbackHighlightsFromPeaks(
  audioPeaks: AudioPeak[],
  durationSec: number,
  maxClips: number,
  minClipSeconds: number,
  maxClipSeconds: number
): HighlightClip[] {
  const targetLen = Math.min(durationSec, Math.max(minClipSeconds, Math.min(30, maxClipSeconds)));
  const sortedPeaks = [...audioPeaks].sort((a, b) => b.rmsDb - a.rmsDb);
  const chosen: HighlightClip[] = [];

  for (const peak of sortedPeaks) {
    if (chosen.length >= maxClips) break;
    const center = (peak.startSec + peak.endSec) / 2;
    let startSec = Math.max(0, center - targetLen * 0.4);
    let endSec = Math.min(durationSec, startSec + targetLen);
    startSec = Math.max(0, endSec - targetLen);

    const overlaps = chosen.some((c) => !(endSec <= c.startSec || startSec >= c.endSec));
    if (overlaps) continue;

    chosen.push({
      id: crypto.randomBytes(5).toString('hex'),
      startSec: Math.round(startSec * 100) / 100,
      endSec: Math.round(endSec * 100) / 100,
      title: `Wild Stream Moment #${chosen.length + 1}`,
      hookText: 'BU AN KAÇMAZ!',
      description: 'Yayındaki en yüksek tepkili anlardan biri otomatik olarak kırpıldı.',
      hashtags: ['shorts', 'gaming', 'oyun', 'yayın'],
      reason: `Ses enerjisi piki tespit edildi (${peak.rmsDb} dB RMS).`,
      viralityScore: 75,
    });
  }

  if (chosen.length === 0 && durationSec > 0) {
    chosen.push({
      id: crypto.randomBytes(5).toString('hex'),
      startSec: 0,
      endSec: Math.min(durationSec, targetLen),
      title: 'Oyun Klibi #1',
      hookText: 'İZLE VE GÖR!',
      description: 'Otomatik olarak dikey formata dönüştürüldü.',
      hashtags: ['shorts', 'gaming', 'oyun'],
      reason: 'Varsayılan klip seçimi.',
      viralityScore: 65,
    });
  }

  return chosen;
}
