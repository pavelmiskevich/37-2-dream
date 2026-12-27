import { describe, expect, it } from 'vitest';
import { deepFreeze } from '../freeze';
import { DREAM_LENGTH_MINUTES, PROFILE_INTENSITY_KEYS, generateProfile } from '../profile';
import { AWAKENING_REASONS, DREAM_MOTIFS, MOTIF_SOURCES } from '../awakening';
import { normalizeSeed, type DreamSeed } from '../seed';
import { profileRng } from '../streams';
import { testSeeds } from '../test-utils';
import { ENGINE_VERSION } from '../version';
import { BEAT_MS, BEAT_ROLES, SCARE_COUNT } from './beats';
import { COMPATIBILITY, LOCATION_LEANINGS, MAX_LOCATION_RUN, MOTIF_LEANINGS, assetCooldown, castFrames, createCaster } from './cast';
import { FALL_ENDING } from './ending';
import { DREAM_LENGTH_SECONDS, FILM_SOUNDS, type DreamFilm, type DreamLength, type Shot } from './film';
import { CLIP_HOLD_MS, MIN_SHOT_MS, generateFilm } from './generate';
import { OBJECT_LOCATIONS } from './journal';
import {
  LOCATION_TAGS, MOOD_TAGS, MOTIF_TAGS, PEOPLE_TAGS, TIME_TAGS,
  isWakingFrame, validateLibraryManifest, type LibraryAsset, type LibraryManifest, type LocationTag,
} from './library';
import { MIN_FLASH_GAP_MS } from './look';
import { DREAM_PLACES, planPlaces } from './places';
import { DREAM_BEDS } from './sound';
import { filmRng } from './streams';
import { TEST_LIBRARY, TEST_LIBRARY_NO_SCARES } from './test-library';

/**
 * Fixed seeds whose films on the test library are pinned as JSON files. If a
 * change alters them, explain it in the PR and update the files with
 * `vitest run -u` (AGENTS.md, "Детерминизм").
 */
const SNAPSHOT_SEEDS = ['DREAM-8F72-A19C-37B2', 'DREAM-0000-0000-0000', 'DREAM-C0DE-BEEF-0451'].map(normalizeSeed);
const LENGTHS: readonly DreamLength[] = ['short', 'long'];

const assets = new Map(TEST_LIBRARY.assets.map((asset) => [asset.id, asset]));
const assetOf = (shot: Shot): LibraryAsset => assets.get(shot.assetId)!;
const ms = (seconds: number): number => Math.round(seconds * 1000);

const seeds = testSeeds(1000, 'test/film-seeds');
const films: Record<DreamLength, DreamFilm[]> = {
  short: seeds.map((seed) => generateFilm(seed, 'short', TEST_LIBRARY)),
  long: seeds.map((seed) => generateFilm(seed, 'long', TEST_LIBRARY)),
};

// A thousand films of each length are checked; give the slow CI machine room.
const SLOW = 60_000;

const MODULE_CONSTANTS = {
  DREAM_LENGTH_MINUTES,
  PROFILE_INTENSITY_KEYS,
  MOTIF_SOURCES,
  DREAM_MOTIFS,
  AWAKENING_REASONS,
  DREAM_LENGTH_SECONDS,
  FILM_SOUNDS,
  LOCATION_TAGS,
  MOTIF_TAGS,
  PEOPLE_TAGS,
  MOOD_TAGS,
  TIME_TAGS,
  BEAT_ROLES,
  BEAT_MS,
  SCARE_COUNT,
  LOCATION_LEANINGS,
  MOTIF_LEANINGS,
  COMPATIBILITY,
  FALL_ENDING,
  CLIP_HOLD_MS,
  OBJECT_LOCATIONS,
  DREAM_PLACES,
  DREAM_BEDS,
};

describe('generateFilm: purity', () => {
  it('gives deeply equal films for the same seed and length, regardless of what ran in between', () => {
    for (const length of LENGTHS) {
      const first = generateFilm(SNAPSHOT_SEEDS[0]!, length, TEST_LIBRARY);
      for (const other of SNAPSHOT_SEEDS.slice(1)) generateFilm(other, length, TEST_LIBRARY);
      expect(generateFilm(SNAPSHOT_SEEDS[0]!, length, TEST_LIBRARY)).toEqual(first);
    }
  });

  it('reads the library without changing it', () => {
    const frozen = deepFreeze(JSON.parse(JSON.stringify(TEST_LIBRARY)) as LibraryManifest);
    expect(generateFilm(SNAPSHOT_SEEDS[1]!, 'long', frozen)).toEqual(generateFilm(SNAPSHOT_SEEDS[1]!, 'long', TEST_LIBRARY));
  });

  it('keeps exported module constants frozen and unchanged across consecutive calls', () => {
    const before = JSON.stringify(MODULE_CONSTANTS);
    generateFilm(SNAPSHOT_SEEDS[0]!, 'short', TEST_LIBRARY);
    generateFilm(SNAPSHOT_SEEDS[1]!, 'long', TEST_LIBRARY);
    expect(JSON.stringify(MODULE_CONSTANTS)).toBe(before);
    for (const value of Object.values(MODULE_CONSTANTS)) {
      expect(Object.isFrozen(value)).toBe(true);
    }
  });

  it('survives a JSON round trip unchanged', () => {
    const film = generateFilm(SNAPSHOT_SEEDS[2]!, 'long', TEST_LIBRARY);
    expect(JSON.parse(JSON.stringify(film))).toEqual(film);
  });

  for (const length of LENGTHS) {
    it.each(SNAPSHOT_SEEDS)(`matches the pinned ${length} film for %s`, async (seed) => {
      const json = `${JSON.stringify(generateFilm(seed, length, TEST_LIBRARY), null, 2)}\n`;
      await expect(json).toMatchFileSnapshot(`../__snapshots__/films/${seed}-${length}.json`);
    });
  }
});

describe.each(LENGTHS)('generateFilm: structure of %s films', { timeout: SLOW }, (length) => {
  const list = films[length];

  it('records the seed, length, engine version and the profile of the seed', () => {
    list.slice(0, 50).forEach((film, i) => {
      expect(film.seed).toBe(seeds[i]);
      expect(film.length).toBe(length);
      expect(film.engineVersion).toBe(ENGINE_VERSION);
      expect(film.profile).toEqual(generateProfile(profileRng(seeds[i] as DreamSeed)));
    });
  });

  it('lasts exactly 37 s (short) or 120–180 s (long), and the shots tile it', () => {
    for (const film of list) {
      const { min, max } = DREAM_LENGTH_SECONDS[length];
      expect(film.duration).toBeGreaterThanOrEqual(min);
      expect(film.duration).toBeLessThanOrEqual(max);
      let at = 0;
      film.shots.forEach((shot, index) => {
        expect(shot.index).toBe(index);
        expect(ms(shot.start)).toBe(at);
        at += ms(shot.duration);
      });
      expect(at).toBe(ms(film.duration));
    }
  });

  it('casts scare frames only as scares, 100–300 ms long, and keeps their count in bounds', () => {
    for (const film of list) {
      const scares = film.shots.filter((shot) => shot.scare);
      expect(scares.length).toBeGreaterThanOrEqual(SCARE_COUNT[length].min);
      expect(scares.length).toBeLessThanOrEqual(SCARE_COUNT[length].max);
      for (const shot of film.shots) {
        expect(assetOf(shot).tags.mood === 'scare').toBe(shot.scare);
        if (shot.scare) {
          expect(ms(shot.duration)).toBeGreaterThanOrEqual(100);
          expect(ms(shot.duration)).toBeLessThanOrEqual(300);
        } else {
          expect(ms(shot.duration)).toBeGreaterThanOrEqual(MIN_SHOT_MS);
        }
      }
    }
  });

  it('never shows the same scare twice in a dream while others are left (#75)', () => {
    const library = TEST_LIBRARY.assets.filter((asset) => asset.tags.mood === 'scare').length;
    let twice = 0;
    for (const film of list) {
      const scares = film.shots.filter((shot) => shot.scare).map((shot) => shot.assetId);
      if (scares.length > 1) twice++;
      expect(new Set(scares).size).toBe(Math.min(scares.length, library));
    }
    if (length === 'long') expect(twice).toBeGreaterThan(0);
  });

  it('precedes every scare with waiting: a held shot, a misdirection, a short relief and silence', () => {
    let scares = 0;
    for (const film of list) {
      film.shots.forEach((shot, i) => {
        if (!shot.scare) return;
        scares++;
        const [held, misdirection, relief] = film.shots.slice(i - 3, i);
        expect(held!.duration).toBeGreaterThanOrEqual(2);
        expect(misdirection!.duration).toBeLessThanOrEqual(1);
        expect(relief!.duration).toBeGreaterThanOrEqual(1.5);
        expect(relief!.cutOut).toBe('hard');
        const hush = film.sounds.find((c) => c.sound === 'silence' && c.action === 'start' && c.at < shot.start && c.at >= relief!.start);
        expect(hush).toBeDefined();
        expect(film.sounds).toContainEqual({ at: shot.start, sound: 'stinger', action: 'hit', params: { volume: 1 } });
      });
    }
    expect(scares).toBeGreaterThan(0);
  });

  it('hits the stinger only on scares', () => {
    for (const film of list) {
      const starts = film.shots.filter((shot) => shot.scare).map((shot) => shot.start);
      const stingers = film.sounds.filter((c) => c.sound === 'stinger').map((c) => c.at);
      expect(stingers).toEqual(starts);
    }
  });

  it('cuts sensibly: hard cuts take no time, transitions fit both neighbours, the film ends on a blink or fade', () => {
    for (const film of list) {
      film.shots.forEach((shot, i) => {
        const next = film.shots[i + 1];
        if (shot.cutOut === 'hard') expect(shot.cutDuration).toBe(0);
        else {
          expect(shot.cutDuration).toBeGreaterThan(0);
          expect(ms(shot.cutDuration)).toBeLessThanOrEqual(0.4 * Math.min(ms(shot.duration), ms(next?.duration ?? shot.duration)) + 1);
        }
        if (next?.scare || shot.scare) expect(shot.cutOut).toBe('hard');
      });
      expect(['blink', 'fade', 'hard']).toContain(film.shots[film.shots.length - 1]!.cutOut);
    }
  });

  it('keeps flashes and scares at least a second apart (D-009)', () => {
    for (const film of list) {
      const flashes = film.shots
        .flatMap((shot) => [
          ...(shot.cutOut === 'flash' ? [ms(shot.start + shot.duration)] : []),
          ...(shot.scare ? [ms(shot.start)] : []),
        ])
        .sort((a, b) => a - b);
      for (let k = 1; k < flashes.length; k++) {
        expect(flashes[k]! - flashes[k - 1]!).toBeGreaterThanOrEqual(MIN_FLASH_GAP_MS);
      }
    }
  });

  it('moves the camera inside the frame and keeps the look in 0…1', () => {
    for (const film of list.slice(0, 200)) {
      for (const shot of film.shots) {
        const { zoomFrom, zoomTo, panFrom, panTo, sway } = shot.camera;
        expect(Math.min(zoomFrom, zoomTo)).toBeGreaterThanOrEqual(1);
        const limit = 1 - 1 / Math.min(zoomFrom, zoomTo);
        for (const v of [...panFrom, ...panTo]) expect(Math.abs(v)).toBeLessThanOrEqual(limit + 1e-9);
        for (const v of [sway, shot.parallax, ...Object.values(shot.look)]) {
          expect(v).toBeGreaterThanOrEqual(0);
          expect(v).toBeLessThanOrEqual(1);
        }
        if (assetOf(shot).depth === undefined) expect(shot.parallax).toBe(0);
      }
    }
  });

  it('burns hotter towards the end: fever follows the tension', () => {
    let hotter = 0;
    for (const film of list) {
      const quarter = film.duration / 4;
      const fever = (from: number, to: number): number => {
        const shots = film.shots.filter((s) => !s.scare && s.start >= from && s.start < to);
        return shots.reduce((sum, s) => sum + s.look.fever, 0) / shots.length;
      };
      if (fever(quarter * 3, film.duration) > fever(0, quarter)) hotter++;
    }
    expect(hotter / list.length).toBeGreaterThan(0.95);
  });

  it('orders sound cues in time, inside the film, with parameters in 0…1', () => {
    for (const film of list) {
      const bad = film.sounds.filter(
        (cue, i) =>
          !FILM_SOUNDS.includes(cue.sound) ||
          cue.at < 0 ||
          cue.at > film.duration ||
          (i > 0 && cue.at < film.sounds[i - 1]!.at) ||
          Object.values(cue.params ?? {}).some((v) => !(v >= 0 && v <= 1)),
      );
      expect(bad).toEqual([]);
      expect(film.sounds[0]).toEqual({ at: 0, sound: 'hum', action: 'start', params: expect.any(Object) });
    }
  });

  it('often starts a sound before the cut to the shot that shows its source', () => {
    let early = 0;
    let total = 0;
    for (const film of list) {
      for (const cue of film.sounds) {
        if (cue.action !== 'start' || !['monitor', 'ventilator', 'vacuum'].includes(cue.sound)) continue;
        total++;
        const cut = film.shots.some((s) => s.start > cue.at && s.start - cue.at <= 2);
        if (cut) early++;
      }
    }
    expect(early / total).toBeGreaterThan(0.6);
  });

  it('records every intrusion where its motif sounds, in time order (D-020)', () => {
    for (const film of list) {
      film.intrusions.forEach((intrusion, i) => {
        expect(DREAM_MOTIFS).toContain(intrusion.motif);
        if (i > 0) expect(intrusion.at).toBeGreaterThanOrEqual(film.intrusions[i - 1]!.at);
        const sounding = film.sounds.some(
          (c) => c.sound === intrusion.motif && c.at === intrusion.at && (c.action === 'start' || c.action === 'hit'),
        );
        expect(sounding).toBe(true);
      });
      for (const bed of ['monitor', 'ventilator', 'vacuum'] as const) {
        const started = film.sounds.some((c) => c.sound === bed && c.action === 'start');
        // A lone beep of a false alarm is the monitor too, bed or not (#78).
        const beeped = bed === 'monitor' && film.sounds.some((c) => c.sound === 'monitor' && c.action === 'hit');
        expect(film.intrusions.some((x) => x.motif === bed)).toBe(started || beeped);
      }
    }
  });

  it('wakes up as planned: the tea or nothing known (D-020)', () => {
    for (const film of list) {
      expect(['tea_brought', 'unknown']).toContain(film.awakening.reason);
      expect(film.awakening.temperature).toBe(36.9);
      const kitchen = film.sounds.some((c) => c.sound === 'kitchen');
      expect(kitchen).toBe(film.awakening.reason === 'tea_brought');
    }
    expect(new Set(list.map((film) => film.awakening.reason)).size).toBe(2);
  });
});

describe('generateFilm: the edit', { timeout: SLOW }, () => {
  it.each(LENGTHS)('rests every asset for a while before reusing it (%s)', (length) => {
    for (const film of films[length]) {
      // The rest grows with the frames of the dream's own places (#77).
      const places = planPlaces(film.profile, TEST_LIBRARY.assets, length, filmRng(film.seed, length, 'places'));
      const local = castFrames(TEST_LIBRARY.assets).filter((asset) => !places || places.includes(asset.tags.location));
      const cooldown = assetCooldown(local.length);
      const lastSeen = new Map<string, number>();
      film.shots.forEach((shot, i) => {
        if (shot.scare) return;
        const last = lastSeen.get(shot.assetId);
        if (last !== undefined) expect(i - last).toBeGreaterThan(cooldown);
        lastSeen.set(shot.assetId, i);
      });
    }
  });

  it.each(LENGTHS)('stays in a location for at most a few shots (%s)', (length) => {
    for (const film of films[length]) {
      let run = 0;
      let location: LocationTag | undefined;
      for (const shot of film.shots) {
        if (shot.scare) continue;
        const here = assetOf(shot).tags.location;
        run = here === location ? run + 1 : 1;
        location = here;
        expect(run).toBeLessThanOrEqual(MAX_LOCATION_RUN);
      }
    }
  });

  it.each(LENGTHS)('gives 1000 seeds noticeably different films (%s)', (length) => {
    const list = films[length];
    const order = new Set(list.map((film) => film.shots.map((s) => s.assetId).join(' ')));
    const opening = new Set(list.map((film) => film.shots.slice(0, 5).map((s) => s.assetId).join(' ')));
    const route = new Set(
      list.map((film) =>
        film.shots
          .map((s) => assetOf(s).tags.location)
          .filter((loc, i, all) => loc !== all[i - 1])
          .join(' '),
      ),
    );
    expect(order.size).toBe(list.length);
    expect(opening.size).toBeGreaterThan(list.length * 0.95);
    expect(route.size).toBeGreaterThan(list.length * 0.98);

    // No location dominates the first shot; most of them open some film.
    const first = new Map<LocationTag, number>();
    for (const film of list) {
      const loc = assetOf(film.shots[0]!).tags.location;
      first.set(loc, (first.get(loc) ?? 0) + 1);
    }
    expect(first.size).toBeGreaterThanOrEqual(7);
    expect(Math.max(...first.values())).toBeLessThan(list.length * 0.35);
  });

  it('leans on the profile: medicine, Soviet yards, anxiety (spec §4)', () => {
    const all = [...films.short, ...films.long];
    const share = (film: DreamFilm, locations: readonly LocationTag[]): number =>
      film.shots.filter((s) => locations.includes(assetOf(s).tags.location)).length / film.shots.length;
    const mean = (list: readonly DreamFilm[], f: (film: DreamFilm) => number): number =>
      list.reduce((sum, film) => sum + f(film), 0) / list.length;
    const high = (key: 'medicalIntensity' | 'sovietIntensity' | 'anxiety') => all.filter((f) => f.profile[key] > 0.7);
    const low = (key: 'medicalIntensity' | 'sovietIntensity' | 'anxiety') => all.filter((f) => f.profile[key] < 0.3);

    const medical = (film: DreamFilm): number => share(film, ['hospital_corridor', 'thermometer_corridor']);
    expect(mean(high('medicalIntensity'), medical)).toBeGreaterThan(1.4 * mean(low('medicalIntensity'), medical));

    const soviet = (film: DreamFilm): number => share(film, ['yard', 'stairwell']);
    expect(mean(high('sovietIntensity'), soviet)).toBeGreaterThan(1.4 * mean(low('sovietIntensity'), soviet));

    // Anxious dreams cut faster.
    const shotLength = (film: DreamFilm): number => film.duration / film.shots.length;
    const short = (list: DreamFilm[]): DreamFilm[] => list.filter((f) => f.length === 'short');
    expect(mean(short(high('anxiety')), shotLength)).toBeLessThan(0.85 * mean(short(low('anxiety')), shotLength));
  });

  it('shows clips no longer than they last', () => {
    for (const film of [...films.short, ...films.long]) {
      for (const shot of film.shots) {
        const asset = assetOf(shot);
        if (asset.kind === 'clip') expect(shot.duration).toBeLessThanOrEqual(asset.duration!);
      }
    }
  });
});

describe('generateFilm: libraries', { timeout: SLOW }, () => {
  it('makes a film without scares from a library without scare frames', () => {
    for (const seed of seeds.slice(0, 100)) {
      for (const length of LENGTHS) {
        const film = generateFilm(seed, length, TEST_LIBRARY_NO_SCARES);
        expect(film.shots.some((s) => s.scare)).toBe(false);
        expect(film.sounds.some((c) => c.sound === 'stinger')).toBe(false);
        expect(ms(film.shots.reduce((sum, s) => sum + s.duration, 0))).toBe(ms(film.duration));
      }
    }
  });

  it('copes with a tiny library without showing the same frame twice in a row', () => {
    const tiny: LibraryManifest = { version: 1, assets: TEST_LIBRARY.assets.filter((a) => a.id.startsWith('yard-')) };
    for (const seed of seeds.slice(0, 50)) {
      const film = generateFilm(seed, 'long', tiny);
      film.shots.forEach((shot, i) => {
        if (i > 0) expect(shot.assetId).not.toBe(film.shots[i - 1]!.assetId);
      });
    }
  });

  it('refuses a library with nothing to show', () => {
    expect(() => generateFilm(SNAPSHOT_SEEDS[0]!, 'short', { version: 1, assets: [] })).toThrow(RangeError);
    const onlyScares = { version: 1 as const, assets: TEST_LIBRARY.assets.filter((a) => a.tags.mood === 'scare') };
    expect(() => generateFilm(SNAPSHOT_SEEDS[0]!, 'short', onlyScares)).toThrow(RangeError);
    // The frame of the awakening is not something to show inside the dream (D-030).
    const onlyWaking = { version: 1 as const, assets: [...onlyScares.assets, wakingAsset('bedroom-day-waking')] };
    expect(() => generateFilm(SNAPSHOT_SEEDS[0]!, 'short', onlyWaking)).toThrow(RangeError);
  });
});

/** A frame of the awakening shaped like the real one: the bedroom by day. */
function wakingAsset(id: string, tags: Partial<LibraryAsset['tags']> = {}, kind: LibraryAsset['kind'] = 'still'): LibraryAsset {
  const bed = assets.get('bedroom-bed')!;
  return { ...bed, id, kind, file: `stills/${id}.webp`, tags: { ...bed.tags, time: 'day', mood: 'calm', ...tags } };
}

describe('generateFilm: the frame of the awakening (D-030)', { timeout: SLOW }, () => {
  it('is a still of the bedroom by day that is not a scare', () => {
    expect(isWakingFrame(wakingAsset('a'))).toBe(true);
    expect(isWakingFrame(wakingAsset('b', { mood: 'dread', people: 'face' }))).toBe(true);
    expect(isWakingFrame(wakingAsset('c', { mood: 'scare' }))).toBe(false);
    expect(isWakingFrame(wakingAsset('d', {}, 'clip'))).toBe(false);
    expect(isWakingFrame(wakingAsset('e', { time: 'night' }))).toBe(false);
    expect(isWakingFrame(wakingAsset('f', { location: 'kitchen' }))).toBe(false);
    expect(TEST_LIBRARY.assets.filter(isWakingFrame)).toEqual([]);
  });

  it.each(LENGTHS)('is never cast: a library with it cuts the same film as one without it (%s)', (length) => {
    const first = wakingAsset('bedroom-day-waking');
    const last = wakingAsset('bedroom-day-window', { people: 'distant' });
    const withWaking: LibraryManifest = { version: 1, assets: [first, ...TEST_LIBRARY.assets, last] };
    seeds.slice(0, 300).forEach((seed, i) => {
      const film = generateFilm(seed, length, withWaking);
      expect(film.shots.filter((shot) => shot.assetId === first.id || shot.assetId === last.id)).toEqual([]);
      expect(film).toEqual(films[length][i]);
    });
  });

  it('copes with a location that only had the frame of the awakening', () => {
    const library: LibraryManifest = {
      version: 1,
      assets: [...TEST_LIBRARY.assets.filter((a) => a.tags.location !== 'bedroom'), wakingAsset('bedroom-day-waking')],
    };
    for (const seed of seeds.slice(0, 100)) {
      for (const length of LENGTHS) {
        const film = generateFilm(seed, length, library);
        expect(film.shots.length).toBeGreaterThan(0);
        expect(film.shots.filter((shot) => shot.assetId.startsWith('bedroom'))).toEqual([]);
        expect(ms(film.shots.reduce((sum, s) => sum + s.duration, 0))).toBe(ms(film.duration));
      }
    }
  });
});

function clipAsset(id: string, duration?: number): LibraryAsset {
  const base = assets.get('clip-swing-sways')!;
  const copy: LibraryAsset = { ...base, id, file: `clips/${id}.mp4` };
  if (duration === undefined) delete copy.duration;
  else copy.duration = duration;
  return copy;
}

describe('generateFilm: manifest validation (#89)', () => {
  it('accepts a valid library', () => {
    expect(() => validateLibraryManifest(TEST_LIBRARY)).not.toThrow();
  });

  it('rejects a clip without duration', () => {
    const library: LibraryManifest = {
      version: 1,
      assets: [...TEST_LIBRARY.assets, clipAsset('clip-no-duration')],
    };
    expect(() => generateFilm(SNAPSHOT_SEEDS[0]!, 'short', library)).toThrow(RangeError);
    expect(() => generateFilm(SNAPSHOT_SEEDS[0]!, 'short', library)).toThrow(/clip-no-duration/);
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    'rejects a clip with invalid duration %s',
    (duration) => {
      const library: LibraryManifest = {
        version: 1,
        assets: [...TEST_LIBRARY.assets, clipAsset('clip-bad-duration', duration)],
      };
      expect(() => generateFilm(SNAPSHOT_SEEDS[0]!, 'short', library)).toThrow(RangeError);
      expect(() => generateFilm(SNAPSHOT_SEEDS[0]!, 'short', library)).toThrow(/clip-bad-duration/);
    },
  );

  it('rejects duplicate asset ids', () => {
    const dup = TEST_LIBRARY.assets[0]!;
    const library: LibraryManifest = { version: 1, assets: [...TEST_LIBRARY.assets, { ...dup }] };
    expect(() => generateFilm(SNAPSHOT_SEEDS[0]!, 'short', library)).toThrow(RangeError);
    expect(() => generateFilm(SNAPSHOT_SEEDS[0]!, 'short', library)).toThrow(dup.id);
  });

  it.each(['', '   '])('rejects empty or blank asset id %j', (id) => {
    const bad: LibraryAsset = { ...TEST_LIBRARY.assets[0]!, id };
    const library: LibraryManifest = { version: 1, assets: [...TEST_LIBRARY.assets, bad] };
    expect(() => generateFilm(SNAPSHOT_SEEDS[0]!, 'short', library)).toThrow(RangeError);
  });

  it('rejects empty or non-array assets', () => {
    expect(() => generateFilm(SNAPSHOT_SEEDS[0]!, 'short', { version: 1, assets: [] })).toThrow(RangeError);
    const bad = { version: 1, assets: null } as unknown as LibraryManifest;
    expect(() => generateFilm(SNAPSHOT_SEEDS[0]!, 'short', bad)).toThrow(RangeError);
  });

  it('rejects a library with only waking frames or scares', () => {
    const waking = wakingAsset('bedroom-day-waking');
    const scares = TEST_LIBRARY.assets.filter((a) => a.tags.mood === 'scare');
    expect(() => generateFilm(SNAPSHOT_SEEDS[0]!, 'short', { version: 1, assets: [waking] })).toThrow(RangeError);
    expect(() => generateFilm(SNAPSHOT_SEEDS[0]!, 'short', { version: 1, assets: scares })).toThrow(RangeError);
    expect(() => generateFilm(SNAPSHOT_SEEDS[0]!, 'short', { version: 1, assets: [...scares, waking] })).toThrow(RangeError);
  });

  it.each([0, 2, '1', undefined])('rejects unsupported manifest version %s', (version) => {
    const bad = { version, assets: TEST_LIBRARY.assets } as unknown as LibraryManifest;
    expect(() => generateFilm(SNAPSHOT_SEEDS[0]!, 'short', bad)).toThrow(RangeError);
  });

  it('never casts a clip without duration directly in createCaster', () => {
    const badClip = clipAsset('clip-missing-duration');
    const seed = SNAPSHOT_SEEDS[0]!;
    const caster = createCaster([badClip], generateProfile(profileRng(seed)), filmRng(seed, 'short', 'cast'));
    expect(() => caster.pick({ shotIndex: 0, role: 'build', ms: 1000 })).toThrow(RangeError);
  });

  it('rejects a library with only a single short clip instead of casting it on a longer shot', () => {
    const shortClip = clipAsset('clip-yard-swing-alone', 0.1);
    const seed = normalizeSeed('DREAM-0000-0000-0000');
    expect(() => generateFilm(seed, 'short', { version: 1, assets: [shortClip] })).toThrow(RangeError);
    expect(() => generateFilm(seed, 'short', { version: 1, assets: [shortClip] })).toThrow(/no library asset fits shot/);
  });

  it('falls back to fitting frames outside the preferred places when local assets are too short', () => {
    const shortClip = {
      ...clipAsset('clip-short-yard', 0.5),
      tags: { location: 'yard', motifs: [], people: 'none', mood: 'calm', time: 'day' },
    } satisfies LibraryAsset;
    const otherStill = {
      ...assets.get('yard-night-swing')!,
      id: 'stairwell-still',
      tags: { location: 'stairwell', motifs: [], people: 'none', mood: 'uneasy', time: 'interior' },
    } satisfies LibraryAsset;
    const seed = SNAPSHOT_SEEDS[0]!;
    const caster = createCaster(
      [shortClip, otherStill],
      generateProfile(profileRng(seed)),
      filmRng(seed, 'short', 'cast'),
      ['yard'],
    );
    expect(caster.pick({ shotIndex: 0, role: 'build', ms: 2000 }).id).toBe('stairwell-still');
  });

  it('never casts a short scare clip', () => {
    const shortScare = {
      ...clipAsset('clip-short-scare', 0.05),
      tags: { location: 'yard', motifs: [], people: 'face', mood: 'scare', time: 'night' },
    } satisfies LibraryAsset;
    const ordinaryStill = assets.get('yard-night-swing')!;
    const scareStill = {
      ...ordinaryStill,
      id: 'scare-still',
      tags: { ...ordinaryStill.tags, mood: 'scare' },
    } satisfies LibraryAsset;
    const seed = SNAPSHOT_SEEDS[0]!;

    const withoutFittingScare = createCaster(
      [shortScare, ordinaryStill],
      generateProfile(profileRng(seed)),
      filmRng(seed, 'short', 'cast'),
    );
    expect(withoutFittingScare.pick({ shotIndex: 0, role: 'scare', ms: 200 }).id).toBe(ordinaryStill.id);

    const withFittingScare = createCaster(
      [shortScare, scareStill, ordinaryStill],
      generateProfile(profileRng(seed)),
      filmRng(seed, 'short', 'cast'),
    );
    expect(withFittingScare.pick({ shotIndex: 0, role: 'scare', ms: 200 }).id).toBe(scareStill.id);
  });

  it('never marks or hits an ordinary frame cast into a scare beat', () => {
    // When every scare is a clip shorter than any scare beat (100–300 ms), the
    // edit has no scare to cast: ordinary frames fill the beats, but none of
    // them becomes a scare and the stinger never fires (beats.ts: a scare is
    // never faked with an ordinary frame).
    const tooShortScares = TEST_LIBRARY.assets
      .filter((asset) => asset.tags.mood === 'scare')
      .map((asset) => ({ ...asset, kind: 'clip' as const, file: `clips/${asset.id}.mp4`, duration: 0.05 }));
    const ordinary = TEST_LIBRARY.assets.filter((asset) => asset.tags.mood !== 'scare');
    const library: LibraryManifest = { version: 1, assets: [...ordinary, ...tooShortScares] };
    // The same seed on the original library does have scares: the beats exist.
    expect(generateFilm(SNAPSHOT_SEEDS[0]!, 'long', TEST_LIBRARY).shots.some((shot) => shot.scare)).toBe(true);
    for (const seed of SNAPSHOT_SEEDS) {
      const film = generateFilm(seed, 'long', library);
      for (const shot of film.shots) expect(shot.scare).toBe(assetOf(shot).tags.mood === 'scare');
      expect(film.sounds.some((cue) => cue.sound === 'stinger')).toBe(false);
      // Beat timing is unchanged by casting. Each anticipation still needs
      // to end at the missing scare, without ducking the mix for it.
      const inserts = generateFilm(seed, 'long', TEST_LIBRARY).shots.filter((shot) => shot.scare);
      const breath = film.sounds.filter((cue) => cue.sound === 'breath');
      expect(breath.map((cue) => cue.action)).toEqual(inserts.flatMap(() => ['start', 'stop']));
      expect(breath.filter((cue) => cue.action === 'stop').map((cue) => cue.at)).toEqual(inserts.map((shot) => shot.start));
      expect(film.sounds.some((cue) => cue.sound === 'silence' && cue.params?.depth === 1)).toBe(false);
    }
  });
});
