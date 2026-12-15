import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import { AppConfig } from './types.js';

dotenv.config();

export const ROOT_DIR = process.cwd();
export const INPUT_DIR = path.join(ROOT_DIR, 'input');
export const OUTPUT_DIR = path.join(ROOT_DIR, 'output');
export const PROCESSED_DIR = path.join(ROOT_DIR, 'processed');
export const TEMP_DIR = path.join(ROOT_DIR, 'temp');
export const BIN_DIR = path.join(ROOT_DIR, 'bin');
export const PROFILE = (process.env.CLIPFORGE_PROFILE || 'tr').toLowerCase().trim();
export const CONFIG_PATH = path.join(ROOT_DIR, 'config', PROFILE === 'en' ? 'config-en.json' : 'config.json');
export const SOURCES_PATH = path.join(ROOT_DIR, PROFILE === 'en' ? 'sources-en.json' : 'sources.json');
export const WEIGHTS_PATH = path.join(ROOT_DIR, PROFILE === 'en' ? 'channel-weights-en.json' : 'channel-weights.json');
export const STATE_PATH = path.join(ROOT_DIR, PROFILE === 'en' ? 'state-en.json' : 'state.json');
export const YOUTUBE_TOKENS_PATH = path.join(ROOT_DIR, 'tokens.json');

export function ensureDirectories(): void {
  for (const dir of [INPUT_DIR, OUTPUT_DIR, PROCESSED_DIR, TEMP_DIR, BIN_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function loadConfig(): AppConfig {
  ensureDirectories();
  const raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
  return JSON.parse(raw) as AppConfig;
}

export function saveConfig(config: AppConfig): void {
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf-8');
}

export function getEnv() {
  return {
    geminiApiKey: process.env.GEMINI_API_KEY?.trim() || '',
    youtubeClientId: process.env.YOUTUBE_CLIENT_ID?.trim() || '',
    youtubeClientSecret: process.env.YOUTUBE_CLIENT_SECRET?.trim() || '',
    youtubeRedirectUri:
      process.env.YOUTUBE_REDIRECT_URI?.trim() || 'http://localhost:3457/oauth2callback',
    uiPort: Number(process.env.UI_PORT || 3456),
  };
}
