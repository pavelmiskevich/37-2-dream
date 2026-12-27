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
