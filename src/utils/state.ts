import fs from 'node:fs';
import { STATE_PATH } from '../config.js';
import { RenderedClip } from '../types.js';

export interface AppState {
  processedSources: Record<string, { processedAt: string; clipIds: string[] }>;
  clips: RenderedClip[];
}

const DEFAULT_STATE: AppState = {
  processedSources: {},
  clips: [],
};

export function loadState(): AppState {
  if (!fs.existsSync(STATE_PATH)) {
    return structuredClone(DEFAULT_STATE);
  }
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, 'utf-8')) as AppState;
  } catch {
    return structuredClone(DEFAULT_STATE);
  }
}

export function saveState(state: AppState): void {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), 'utf-8');
}

export function recordClip(rendered: RenderedClip): void {
  const state = loadState();
  const idx = state.clips.findIndex((c) => c.clip.id === rendered.clip.id);
  if (idx >= 0) {
    state.clips[idx] = rendered;
  } else {
    state.clips.unshift(rendered);
  }
  if (state.clips.length > 200) {
    state.clips = state.clips.slice(0, 200);
  }
  saveState(state);
}

export function markSourceProcessed(sourceKey: string, clipIds: string[]): void {
  const state = loadState();
  state.processedSources[sourceKey] = {
    processedAt: new Date().toISOString(),
    clipIds,
  };
  saveState(state);
}
