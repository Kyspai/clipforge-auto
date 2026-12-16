export type CropMode = 'split' | 'blur' | 'center';
export type WebcamPreset = 'bottom-left' | 'bottom-right' | 'top-left' | 'top-right' | 'custom';
export type YoutubePrivacy = 'private' | 'unlisted' | 'public';

export interface WebcamRegion {
  preset: WebcamPreset;
  /** Normalized 0..1 coordinates used when preset === 'custom' */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SubtitleConfig {
  enabled: boolean;
  fontName: string;
  fontSize: number;
  /** ASS color format &HAABBGGRR */
  primaryColor: string;
  highlightColor: string;
  outlineColor: string;
  outlineWidth: number;
  wordsPerLine: number;
  marginV: number;
  showHookTitle: boolean;
}

export interface AudioAnalysisConfig {
  windowSeconds: number;
  peakThresholdDb: number;
  topPeaksCount: number;
}

export interface UploadConfig {
  autoUploadYoutube: boolean;
  youtubePrivacy: YoutubePrivacy;
  youtubeCategoryId: string;
  defaultTags: string[];
}

export interface AppConfig {
  language: string;
  maxClipsPerVideo: number;
  minClipSeconds: number;
  maxClipSeconds: number;
  cropMode: CropMode;
  webcamRegion: WebcamRegion;
  subtitles: SubtitleConfig;
  audioAnalysis: AudioAnalysisConfig;
  upload: UploadConfig;
}

export interface WordTimestamp {
  text: string;
  startSec: number;
  endSec: number;
  speaker?: string;
}

export interface TranscriptResult {
  fullText: string;
  words: WordTimestamp[];
}

export interface AudioPeak {
  startSec: number;
  endSec: number;
  peakDb: number;
  rmsDb: number;
}

export interface HighlightClip {
  id: string;
  startSec: number;
  endSec: number;
  title: string;
  hookText: string;
  outroCta?: string;
  description: string;
  hashtags: string[];
  reason: string;
  viralityScore: number;
  scoreBreakdown?: {
    hookStrength: number;
    humorOrShock: number;
    standaloneClarity: number;
    retentionPacing: number;
  };
}

export interface RenderedClip {
  clip: HighlightClip;
  videoPath: string;
  subtitlePath?: string;
  metadataPath: string;
  durationSec: number;
  cropMode: CropMode;
  createdAt: string;
  uploaded?: {
    youtube?: {
      videoId: string;
      url: string;
      privacy: YoutubePrivacy;
      uploadedAt: string;
    };
    instagram?: {
      mediaId: string;
      url: string;
      uploadedAt: string;
    };
  };
}

export interface VideoProbeInfo {
  width: number;
  height: number;
  durationSec: number;
  fps: number;
  hasAudio: boolean;
}

export interface PipelineOptions {
  sourcePath?: string;
  sourceUrl?: string;
  streamerName?: string;
  cropMode?: CropMode;
  webcamPreset?: WebcamPreset;
  maxClips?: number;
  autoUpload?: boolean;
  privacy?: YoutubePrivacy;
  scheduleUploads?: boolean;
  skipSubtitles?: boolean;
  onProgress?: (stage: string, message: string, percent?: number) => void;
}
