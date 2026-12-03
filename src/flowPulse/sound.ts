import type { ResonanceTier } from '../../shared/flowPulse/index.ts';

let sharedAudioCtx: AudioContext | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctor) return null;
  if (!sharedAudioCtx) {
    sharedAudioCtx = new Ctor();
  }
  if (sharedAudioCtx.state === 'suspended') {
    void sharedAudioCtx.resume().catch(() => undefined);
  }
  return sharedAudioCtx;
}

function playTone(ctx: AudioContext, freqHz: number, startOffsetSec: number, durationSec: number): void {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  const now = ctx.currentTime + startOffsetSec;
  osc.type = 'sine';
  osc.frequency.setValueAtTime(freqHz, now);
  gain.gain.setValueAtTime(0.0001, now);
  gain.gain.exponentialRampToValueAtTime(0.08, now + 0.015);
  gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);
  osc.connect(gain);
  gain.connect(ctx.destination);
  osc.start(now);
  osc.stop(now + durationSec + 0.02);
}

/**
 * 分级提示音：
 * - REV_MICRO_CONFIRMED: 双音提示
 * - STANDARD: 单音提示
 * - CAUTION_CONFLICT / null: 静音
 */
export function playFlowPulseChime(tier: ResonanceTier | null | undefined): void {
  if (!tier || tier === 'CAUTION_CONFLICT') return;
  const ctx = getAudioContext();
  if (!ctx) return;

  if (tier === 'REV_MICRO_CONFIRMED') {
    playTone(ctx, 659.25, 0, 0.14);
    playTone(ctx, 880.0, 0.16, 0.18);
  } else {
    playTone(ctx, 587.33, 0, 0.14);
  }
}
