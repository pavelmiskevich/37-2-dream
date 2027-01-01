import { generateFilm, normalizeSeed, type LibraryManifest } from '@dream/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import manifestJson from '../../public/library/library.json?raw';
import type { AudioEngine, SoundEvent } from '../audio';

const harness = vi.hoisted(() => ({
  now: 0,
  latency: 0,
  loop: null as (() => void) | null,
}));

vi.mock('./clock', () => ({
  performanceClock: () => ({
    now: () => harness.now,
    latency: () => harness.latency,
  }),
  audioClock: () => ({
    now: () => harness.now,
    latency: () => harness.latency,
  }),
}));

vi.mock('./renderer', () => ({
  FilmRenderer: class MockFilmRenderer {
    readonly aspect = 16 / 9;
    readonly renderer = {
      setAnimationLoop(cb: (() => void) | null) {
        harness.loop = cb;
      },
    };
    prepare(): void {}
    render(): void {}
    dispose(): void {}
  },
}));

vi.mock('./assets', () => ({
  AssetCache: class MockAssetCache {
    keep(): void {}
    warm(): void {}
    get(): undefined {
      return undefined;
    }
    async request(id: string) {
      return { asset: { id }, aspect: 16 / 9, texture: {}, depth: null, video: null };
    }
    dispose(): void {}
  },
}));

import { FilmPlayer } from './player';

describe('FilmPlayer end-boundary sound cues (#164)', () => {
  const manifest = JSON.parse(manifestJson) as LibraryManifest;

  beforeEach(() => {
    harness.now = 0;
    harness.latency = 0;
    harness.loop = null;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([0, 0.05])('delivers all three end-boundary stops exactly once before play() resolves (latency=%s)', async (latency) => {
    harness.latency = latency;
    const film = generateFilm(normalizeSeed('DREAM-0000-0000-0000'), 'short', manifest);
    const endStops = film.sounds.filter((cue) => cue.at === film.duration && cue.action === 'stop');
    expect(endStops.map((cue) => cue.sound).sort()).toEqual(['fall_wind', 'hum', 'vacuum']);

    const events: SoundEvent[] = [];
    let resolved = false;
    const audio = {
      context: undefined,
      handle(event: SoundEvent) {
        expect(resolved).toBe(false);
        events.push(event);
      },
    } as unknown as AudioEngine;

    const player = new FilmPlayer({
      canvas: {} as HTMLCanvasElement,
      library: manifest,
      root: '/library/',
    });
    await player.load(film);

    const played = player.play({ audio }).then(() => {
      resolved = true;
    });

    // Step through the film up to just before its end.
    for (let t = 0; t < film.duration - 1 / 60; t += 1 / 60) {
      harness.now = t;
      harness.loop?.();
    }
    await Promise.resolve();
    expect(resolved).toBe(false);

    // Final frame at exactly film.duration must fire all end stops before settling play().
    harness.now = film.duration;
    harness.loop?.();
    await played;

    expect(resolved).toBe(true);
    expect(events.filter((event) => event.type === 'sound.stop' && event.sound === 'hum')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'sound.stop' && event.sound === 'vacuum')).toHaveLength(1);
    expect(events.filter((event) => event.type === 'wind.stop')).toHaveLength(1);
    player.dispose();
  });
});

describe('FilmPlayer pause over a hidden tab (#219)', () => {
  const manifest = JSON.parse(manifestJson) as LibraryManifest;

  beforeEach(() => {
    harness.now = 0;
    harness.latency = 0;
    harness.loop = null;
  });

  it('after a minute-long pause fires only the cues due after the resume, not the skipped minute', async () => {
    const film = generateFilm(normalizeSeed('DREAM-0000-0000-0000'), 'short', manifest);
    const events: SoundEvent[] = [];
    const audio = {
      handle(event: SoundEvent) {
        events.push(event);
      },
    } as unknown as AudioEngine;

    const player = new FilmPlayer({
      canvas: {} as HTMLCanvasElement,
      library: manifest,
      root: '/library/',
    });
    await player.load({
      ...film,
      sounds: [
        { at: 0, sound: 'hum', action: 'start' },
        { at: 1.05, sound: 'monitor', action: 'hit' },
        { at: 1.15, sound: 'hum', action: 'stop' },
        { at: 1.21, sound: 'fall_wind', action: 'start' },
        { at: 20, sound: 'monitor', action: 'hit' },
      ],
    });
    void player.play({ audio });

    for (let t = 0; t < 1; t += 1 / 60) {
      harness.now = t;
      harness.loop?.();
    }
    harness.now = 1;
    harness.loop?.();
    expect(events).toEqual([{ type: 'sound.start', sound: 'hum' }]);

    player.pause();
    expect(player.paused).toBe(true);

    // The hidden tab: a minute of the audio clock goes by while nothing plays.
    harness.now += 60;
    player.resume();
    events.length = 0;

    // A fifth of a second of frames after the resume.
    const resumed = harness.now;
    for (let t = resumed + 1 / 60; t < resumed + 0.2; t += 1 / 60) {
      harness.now = t;
      harness.loop?.();
    }

    // The film went on from where it stopped, not 60 seconds deep.
    expect(player.stats.time).toBeCloseTo(1.2, 1);
    expect(events).toEqual([
      { type: 'monitor.beep' },
      { type: 'sound.stop', sound: 'hum' },
    ]);
    harness.now = resumed + 0.22;
    harness.loop?.();
    expect(events[2]).toEqual({ type: 'wind.start' });
    player.dispose();
  });
});
