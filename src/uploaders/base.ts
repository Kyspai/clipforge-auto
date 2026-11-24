import { HighlightClip, YoutubePrivacy } from '../types.js';

export interface UploadResult {
  platform: 'youtube' | 'tiktok' | 'instagram';
  videoId: string;
  url: string;
  privacy: string;
  uploadedAt: string;
}

export interface SocialUploader {
  readonly platform: UploadResult['platform'];
  isConfigured(): boolean;
  isAuthenticated(): boolean;
  upload(params: {
    videoPath: string;
    clip: HighlightClip;
    privacy?: YoutubePrivacy;
    categoryId?: string;
    extraTags?: string[];
  }): Promise<UploadResult>;
}
