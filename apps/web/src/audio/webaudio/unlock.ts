export interface UnlockAudioOptions {
  /** Called synchronously right after creating or reusing the context, before `resume()`. */
  onContext?: (ctx: AudioContext) => void;
}

const closingContexts = new WeakSet<AudioContext>();

/** Closes an AudioContext at most once, ignoring contexts already closing or closed. */
export function closeAudioContext(ctx: AudioContext | null): void {
  if (!ctx || ctx.state === 'closed' || closingContexts.has(ctx)) return;
  closingContexts.add(ctx);
  void ctx.close().catch(() => {});
}

/**
 * Creates (or reuses) an AudioContext and unlocks it. Must be called
 * synchronously from a user gesture handler (click, tap, key): browsers only
 * allow audio to start from one. The "Нажмите, чтобы уснуть" screen (D-010)
 * is that gesture.
 *
 * When a newly created context fails to unlock, it is closed before rejecting
 * so callers never leak an open AudioContext.
 */
export async function unlockAudio(existing?: AudioContext, options?: UnlockAudioOptions): Promise<AudioContext> {
  const ownsContext = existing === undefined;
  const ctx = existing ?? new AudioContext({ latencyHint: 'interactive' });
  options?.onContext?.(ctx);
  try {
    // iOS Safari unlocks only once something has actually been played in the gesture.
    const silent = ctx.createBufferSource();
    silent.buffer = ctx.createBuffer(1, 1, ctx.sampleRate);
    silent.connect(ctx.destination);
    silent.start();
    if (ctx.state !== 'running') await ctx.resume();
    return ctx;
  } catch (error) {
    if (ownsContext) closeAudioContext(ctx);
    throw error;
  }
}
