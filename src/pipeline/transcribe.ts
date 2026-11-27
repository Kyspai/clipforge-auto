import { GoogleGenAI } from '@google/genai';
import { getEnv } from '../config.js';
import { TranscriptResult, WordTimestamp } from '../types.js';

function parseOffsetSeconds(offset?: string | number): number {
  if (typeof offset === 'number') return offset;
  if (!offset) return 0;
  const cleaned = String(offset).trim().replace(/s$/i, '');
  const val = Number.parseFloat(cleaned);
  return Number.isFinite(val) ? val : 0;
}

interface RawAnnotation {
  type?: string;
  text?: string;
  speaker?: string;
  start_offset?: string | number;
  end_offset?: string | number;
  startOffset?: string | number;
  endOffset?: string | number;
}

/**
 * Transcribes an audio file with word-level timestamps using Gemini 3.5 Transcribe
 * via the Interactions API.
 */
export async function transcribeAudio(
  audioMp3Path: string,
  languageCode = 'tr-TR'
): Promise<TranscriptResult> {
  const { geminiApiKey } = getEnv();
  if (!geminiApiKey) {
    throw new Error('GEMINI_API_KEY tanımlı değil (.env dosyasını kontrol edin).');
  }

  const ai = new GoogleGenAI({ apiKey: geminiApiKey, apiVersion: 'v1beta' });

  const uploaded = await ai.files.upload({
    file: audioMp3Path,
    config: { mimeType: 'audio/mp3' },
  });

  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let response: any = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        response = await ai.interactions.create({
          model: 'gemini-3.5-transcribe',
          input: [
            {
              type: 'audio',
              uri: uploaded.uri,
              mime_type: uploaded.mimeType || 'audio/mp3',
            },
          ],
          generation_config: {
            transcription_config: {
              language_codes: languageCode ? [languageCode] : [],
              mode: {
                type: 'verbatim',
                timestamp_granularities: ['word'],
              },
            },
          },
        } as never);
        break;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (attempt < 2 && /503|429|timeout|fetch failed|ECONNRESET/i.test(msg)) {
          await new Promise((r) => setTimeout(r, (attempt + 1) * 3500));
          continue;
        }
        throw err;
      }
    }

    const fullText: string = response.output_text || '';
    const words: WordTimestamp[] = [];

    for (const step of response.steps ?? []) {
      for (const content of step.content ?? []) {
        for (const annotation of (content.annotations ?? []) as RawAnnotation[]) {
          if (annotation.type === 'word_info' && annotation.text) {
            const startSec = parseOffsetSeconds(annotation.start_offset ?? annotation.startOffset);
            const endSec = parseOffsetSeconds(annotation.end_offset ?? annotation.endOffset);
            words.push({
              text: annotation.text.trim(),
              startSec,
              endSec: endSec > startSec ? endSec : startSec + 0.25,
              speaker: annotation.speaker,
            });
          }
        }
      }
    }

    return { fullText, words };
  } finally {
    if (uploaded.name) {
      await ai.files.delete({ name: uploaded.name }).catch(() => {});
    }
  }
}
