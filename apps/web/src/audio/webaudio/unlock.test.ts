import { afterEach, describe, expect, it, vi } from 'vitest';
import { closeAudioContext, unlockAudio } from './unlock';

function createFakeAudioContext(options: { resume?: () => Promise<void>; state?: AudioContextState } = {}) {
  const close = vi.fn(() => Promise.resolve());
  const resume = vi.fn(options.resume ?? (() => Promise.resolve()));
  const ctx = {
    state: options.state ?? 'suspended',
    sampleRate: 48_000,
    destination: {},
    createBuffer: vi.fn(() => ({})),
    createBufferSource: vi.fn(() => ({
      buffer: null,
      connect: vi.fn(),
      start: vi.fn(),
    })),
    resume,
    close,
  } as unknown as AudioContext;
  return { ctx, close, resume };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('unlockAudio and closeAudioContext', () => {
  it('reports the created context synchronously and closes it when resume() rejects', async () => {
    const fake = createFakeAudioContext({
      resume: () => Promise.reject(new Error('unlock blocked')),
    });
    vi.stubGlobal(
      'AudioContext',
      function MockAudioContext() {
        return fake.ctx;
      },
    );

    let seen: AudioContext | null = null;
    await expect(
      unlockAudio(undefined, {
        onContext: (ctx) => {
          seen = ctx;
        },
      }),
    ).rejects.toThrow('unlock blocked');

    expect(seen).toBe(fake.ctx);
    expect(fake.close).toHaveBeenCalledTimes(1);
    // Repeated close calls stay idempotent even while state has not flipped to 'closed'.
    closeAudioContext(fake.ctx);
    expect(fake.close).toHaveBeenCalledTimes(1);
  });

  it('does not close an existing context passed by the caller when resume() fails', async () => {
    const fake = createFakeAudioContext({
      resume: () => Promise.reject(new Error('resume failed')),
    });

    await expect(unlockAudio(fake.ctx)).rejects.toThrow('resume failed');
    expect(fake.close).not.toHaveBeenCalled();
  });
});
