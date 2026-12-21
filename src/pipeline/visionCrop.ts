import { GoogleGenAI } from '@google/genai';
import fs from 'node:fs';
import path from 'node:path';
import { getEnv, TEMP_DIR } from '../config.js';
import { CropMode, WebcamRegion } from '../types.js';
import { runProcess } from '../utils/ffmpeg.js';

export interface SmartCropResult {
  cropMode: CropMode;
  webcamRegion: WebcamRegion;
  /** Horizontal center (0..1) of the main face/subject for center-mode 9:16 cropping */
  subjectCenterX?: number;
  /** True when the frame is a black screen, scrolling end credits, or unusable static outro card */
  isUnusableFrame?: boolean;
  reason: string;
}

const VISION_SCHEMA = {
  type: 'object',
  properties: {
    hasCornerWebcamOverlay: {
      type: 'boolean',
      description:
        'True ONLY if a real human streamer (or streamers) is clearly visible inside a small corner/edge webcam overlay box on top of gameplay. False if no real human facecam overlay is visible, or if the whole screen is gameplay/cutscene/full-screen camera.',
    },
    webcamBox: {
      type: 'object',
      description:
        'Normalized 0..1 tight bounding box of the real human webcam overlay if hasCornerWebcamOverlay is true (x=left, y=top, width, height).',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number' },
        height: { type: 'number' },
      },
      required: ['x', 'y', 'width', 'height'],
    },
    subjectCenterX: {
      type: 'number',
      description: 'Normalized 0..1 horizontal center X coordinate of the main human face or focal action in the 16:9 frame (0.5 = exact center). Always return the face center when a person is on screen.',
    },
    isUnusableFrame: {
      type: 'boolean',
      description:
        'True ONLY if this frame is a solid black screen, scrolling end credits, loading screen, BRB/Stream Starting Soon card, or static outro card with no real gameplay or human face. False for normal dark horror gameplay where environment/characters/UI are visible.',
    },
    reason: { type: 'string' },
  },
  required: ['hasCornerWebcamOverlay', 'webcamBox', 'subjectCenterX', 'isUnusableFrame', 'reason'],
};

/**
 * Strict rule:
 * - If real human streamer(s) are clearly visible in a corner/edge webcam overlay -> `split` with exact AI-detected box.
 * - Otherwise (no webcam, cutscene, full-screen gameplay, or any error) -> `center` (full 9:16 stream content, NEVER empty gameplay in a top box!).
 */
export async function detectSmartCrop(params: {
  videoPath: string;
  requestedMode: CropMode;
  fallbackWebcam: WebcamRegion;
}): Promise<SmartCropResult> {
  const { geminiApiKey } = getEnv();
  if (params.requestedMode !== 'split') {
    return {
      cropMode: params.requestedMode,
      webcamRegion: params.fallbackWebcam,
      reason: `Manuel mod kullanıldı (${params.requestedMode}).`,
    };
  }

  if (!geminiApiKey) {
    return {
      cropMode: 'center',
      webcamRegion: params.fallbackWebcam,
      reason: 'API key yok — boş üst kamera kutusu önlendi, tam ekran (center) kullanıldı.',
    };
  }

  fs.mkdirSync(TEMP_DIR, { recursive: true });
  const framePath = path.join(TEMP_DIR, `vision_${Date.now()}.jpg`);

  try {
    await runProcess('ffmpeg', [
      '-y',
      '-ss',
      '4',
      '-i',
      params.videoPath,
      '-frames:v',
      '1',
      '-vf',
      'scale=768:-2',
      '-q:v',
      '4',
      framePath,
    ]).catch(() =>
      runProcess('ffmpeg', [
        '-y',
        '-ss',
        '0.5',
        '-i',
        params.videoPath,
        '-frames:v',
        '1',
        '-vf',
        'scale=768:-2',
        '-q:v',
        '4',
        framePath,
      ])
    );

    if (!fs.existsSync(framePath)) {
      return {
        cropMode: 'center',
        webcamRegion: params.fallbackWebcam,
        reason: 'Önizleme karesi alınamadı — tam ekran (center) kullanıldı.',
      };
    }

    const b64 = fs.readFileSync(framePath).toString('base64');
    const ai = new GoogleGenAI({ apiKey: geminiApiKey });

    const prompt = `Look carefully at this 16:9 gaming/stream video frame.
- Set isUnusableFrame=true if this frame is a plain black screen, scrolling end credits, BRB card, or static outro screen with no real gameplay/person.
RULE:
- Set hasCornerWebcamOverlay=true ONLY if you clearly see a REAL HUMAN streamer (face/person on camera, NOT a game character!) inside a corner/edge webcam box overlaid on top of the game/screen.
- If hasCornerWebcamOverlay=true, return the EXACT tight normalized bounding box (0..1) of that webcam box: x (left), y (top), width, height.
- If there is NO real human corner webcam overlay (pure gameplay, cutscene, game HUD, or full-screen camera), set hasCornerWebcamOverlay=false.
- Always set subjectCenterX (0.0 to 1.0) to the exact horizontal center of the main speaker's face (or main gameplay action if no person is visible) so 9:16 vertical crop keeps the face perfectly centered!`;

    const models = ['gemini-4-hydrogen', 'gemini-3.5-flash-lite'];
    let rawJson = '';
    for (let i = 0; i < models.length; i++) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const res: any = await ai.interactions.create({
          model: models[i],
          input: [
            {
              type: 'user_input',
              content: [
                { type: 'text', text: prompt },
                { type: 'image', data: b64, mime_type: 'image/jpeg' },
              ],
            },
          ],
          response_format: {
            type: 'text',
            mime_type: 'application/json',
            schema: VISION_SCHEMA,
          },
        } as never);
        rawJson = res.output_text || '';
        break;
      } catch (err) {
        if (i === models.length - 1) throw err;
      }
    }

    const parsed = JSON.parse(rawJson) as {
      hasCornerWebcamOverlay: boolean;
      webcamBox: { x: number; y: number; width: number; height: number };
      subjectCenterX?: number;
      isUnusableFrame?: boolean;
      reason: string;
    };

    if (
      parsed.hasCornerWebcamOverlay &&
      parsed.webcamBox &&
      parsed.webcamBox.width >= 0.08 &&
      parsed.webcamBox.height >= 0.08 &&
      parsed.webcamBox.width <= 0.55 &&
      parsed.webcamBox.height <= 0.55
    ) {
      const b = parsed.webcamBox;
      const w = Math.max(0.1, Math.min(0.55, b.width));
      const h = Math.max(0.1, Math.min(0.55, b.height));
      const x = Math.max(0, Math.min(1 - w, b.x));
      const y = Math.max(0, Math.min(1 - h, b.y));
      return {
        cropMode: 'split',
        webcamRegion: { preset: 'custom', x, y, width: w, height: h },
        reason: `Yayıncı kamerası tespit edildi (${Math.round(x * 100)}%,${Math.round(y * 100)}% ${Math.round(w * 100)}x${Math.round(h * 100)}%): ${parsed.reason}`,
      };
    }

    const cx = typeof parsed.subjectCenterX === 'number' && Number.isFinite(parsed.subjectCenterX)
      ? Math.max(0.18, Math.min(0.82, parsed.subjectCenterX))
      : 0.5;
    return {
      cropMode: 'center',
      webcamRegion: params.fallbackWebcam,
      subjectCenterX: cx,
      isUnusableFrame: Boolean(parsed.isUnusableFrame || /scrolling credits|black background|black screen|solid black|end credits|starting soon|be right back|outro card/i.test(parsed.reason || '')),
      reason: `Tam ekran 9:16 (yüz/odak merkezi X=${Math.round(cx * 100)}%): ${parsed.reason}`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      cropMode: 'center',
      webcamRegion: params.fallbackWebcam,
      reason: `Vision uyarısı (${msg.slice(0, 80)}) — boş üst kutu önlendi, tam ekran (center) kullanıldı.`,
    };
  } finally {
    if (fs.existsSync(framePath)) fs.unlinkSync(framePath);
  }
}
