import {
  AWAKENING_TEMPERATURE,
  DREAM_LENGTH_SECONDS,
  FILM_SOUNDS,
  isWakingFrame,
  normalizeSeed,
  type LibraryManifest,
} from '@dream/core';
import { describe, expect, it } from 'vitest';
import manifestJson from '../../public/film-fixture/library.json?raw';
import realManifestJson from '../../public/library/library.json?raw';
import { fixtureFilm } from './fixture';

const manifest = JSON.parse(manifestJson) as LibraryManifest;
const realManifest = JSON.parse(realManifestJson) as LibraryManifest;
const SEED = normalizeSeed('DREAM-8F72-A19C-37B2');

describe('fixtureFilm', () => {
  it('cuts a 37-second film with every kind of cut and one scare', () => {
    const film = fixtureFilm(SEED, 'short', manifest);
    expect(film.duration).toBeCloseTo(DREAM_LENGTH_SECONDS.short.max, 9);
    expect(new Set(film.shots.map((shot) => shot.cutOut))).toEqual(new Set(['hard', 'fade', 'flash', 'blink']));
    expect(film.shots.filter((shot) => shot.scare)).toHaveLength(1);
    expect(film.sounds.some((cue) => cue.sound === 'stinger')).toBe(true);
  });

  it('lays shots end to end and only uses library assets and known sounds', () => {
    for (const length of ['short', 'long'] as const) {
      const film = fixtureFilm(SEED, length, manifest);
      let start = 0;
      for (const shot of film.shots) {
        expect(shot.start).toBeCloseTo(start, 9);
        start += shot.duration;
        expect(manifest.assets.some((asset) => asset.id === shot.assetId)).toBe(true);
      }
      expect(film.duration).toBeCloseTo(start, 9);
      for (const cue of film.sounds) expect(FILM_SOUNDS).toContain(cue.sound);
    }
  });

  it('runs 2–3 minutes long with two scares', () => {
    const film = fixtureFilm(SEED, 'long', manifest);
    expect(film.duration).toBeGreaterThanOrEqual(DREAM_LENGTH_SECONDS.long.min);
    expect(film.duration).toBeLessThanOrEqual(DREAM_LENGTH_SECONDS.long.max);
    expect(film.shots.filter((shot) => shot.scare)).toHaveLength(2);
    expect(film.sounds.filter((cue) => cue.sound === 'stinger')).toHaveLength(2);
  });

  it('is the same for the same seed and differs for another', () => {
    expect(fixtureFilm(SEED, 'short', manifest)).toEqual(fixtureFilm(SEED, 'short', manifest));
    const other = fixtureFilm(normalizeSeed('DREAM-0000-0000-0001'), 'short', manifest);
    expect(other.shots.map((shot) => shot.camera)).not.toEqual(fixtureFilm(SEED, 'short', manifest).shots.map((s) => s.camera));
  });

  it('never casts waking frames on the real library (#93)', () => {
    expect(realManifest.assets.some(isWakingFrame)).toBe(true);
    expect(realManifest.assets.some((asset) => asset.id === 'bedroom-day-waking')).toBe(true);
    const byId = new Map(realManifest.assets.map((asset) => [asset.id, asset]));
    const seeds = [
      SEED,
      normalizeSeed('DREAM-0000-0000-0001'),
      normalizeSeed('DREAM-4C21-9E07-B5D3'),
      normalizeSeed('DREAM-FFFF-FFFF-FFFF'),
      ...Array.from({ length: 20 }, (_, i) =>
        normalizeSeed(`DREAM-${i.toString(16).toUpperCase().padStart(4, '0')}-A19C-37B2`),
      ),
    ];
    for (const seed of seeds) {
      for (const length of ['short', 'long'] as const) {
        const film = fixtureFilm(seed, length, realManifest);
        for (const shot of film.shots) {
          const asset = byId.get(shot.assetId);
          expect(asset).toBeDefined();
          expect(isWakingFrame(asset!)).toBe(false);
          expect(shot.assetId).not.toBe('bedroom-day-waking');
        }
      }
    }
  });

  it('throws when the library contains only waking frames', () => {
    const wakingOnly: LibraryManifest = {
      version: 1,
      assets: realManifest.assets.filter(isWakingFrame),
    };
    expect(wakingOnly.assets.length).toBeGreaterThan(0);
    expect(() => fixtureFilm(SEED, 'short', wakingOnly)).toThrow('The library has no stills to cut a film from');
  });

  it('sets awakening temperature to AWAKENING_TEMPERATURE (36.9)', () => {
    expect(AWAKENING_TEMPERATURE).toBe(36.9);
    for (const lib of [manifest, realManifest]) {
      for (const length of ['short', 'long'] as const) {
        expect(fixtureFilm(SEED, length, lib).awakening.temperature).toBe(AWAKENING_TEMPERATURE);
      }
    }
  });
});
