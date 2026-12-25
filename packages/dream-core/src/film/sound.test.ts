import { describe, expect, it } from 'vitest';
import { lerp } from '../math';
import { generateProfile, type DreamProfile } from '../profile';
import type { Rng } from '../rng';
import { profileRng } from '../streams';
import { testSeeds } from '../test-utils';
import { filmLengthMs, planBeats, scareCount, type Beat } from './beats';
import type { DreamFilm, DreamLength } from './film';
import { generateFilm } from './generate';
import type { LibraryAsset } from './library';
import { planSound } from './sound';
import { filmRng } from './streams';
import { TEST_LIBRARY } from './test-library';

const BEDS = ['monitor', 'ventilator', 'vacuum'] as const;
const byId = new Map(TEST_LIBRARY.assets.map((asset) => [asset.id, asset]));
const assetOf = (id: string): LibraryAsset => byId.get(id) as LibraryAsset;
const seeds = testSeeds(200, 'test/sound');
const films: Record<DreamLength, DreamFilm[]> = {
  short: seeds.map((seed) => generateFilm(seed, 'short', TEST_LIBRARY)),
  long: seeds.map((seed) => generateFilm(seed, 'long', TEST_LIBRARY)),
};
const bedsOf = (film: DreamFilm) => BEDS.filter((bed) => film.sounds.some((cue) => cue.sound === bed && cue.action === 'start'));

describe('a sound of its own (#78)', () => {
  it('gives every dream one bed or two, never all three', () => {
    for (const film of [...films.short, ...films.long]) {
      const beds = bedsOf(film);
      expect(beds.length).toBeGreaterThanOrEqual(1);
      expect(beds.length).toBeLessThanOrEqual(2);
    }
  });

  it('gives a long dream a second bed more often than a short one', () => {
    const two = (list: DreamFilm[]) => list.filter((film) => bedsOf(film).length === 2).length / list.length;
    expect(two(films.long)).toBeGreaterThan(two(films.short) + 0.2);
  });

  it('leans to the beds whose source the dream shows', () => {
    const tally = { shown: [0, 0], unseen: [0, 0] };
    for (const film of [...films.short, ...films.long]) {
      const motifs = new Set(film.shots.filter((shot) => !shot.scare).flatMap((shot) => assetOf(shot.assetId).tags.motifs));
      for (const bed of BEDS) {
        const row = motifs.has(bed === 'vacuum' ? 'vacuum_woman' : bed) ? tally.shown : tally.unseen;
        row[0]! += 1;
        if (bedsOf(film).includes(bed)) row[1]! += 1;
      }
    }
    const rate = ([all, sounded]: number[]) => sounded! / all!;
    expect(rate(tally.shown)).toBeGreaterThan(1.5 * rate(tally.unseen));
  });

  it('does not take a hospital corridor for a monitor', () => {
    // Before #78 a corridor in view started the monitor in every such dream.
    const noMonitors = { version: 1 as const, assets: TEST_LIBRARY.assets.filter((asset) => !asset.tags.motifs.includes('monitor')) };
    const corridor = seeds
      .map((seed) => generateFilm(seed, 'short', noMonitors))
      .filter((film) => film.shots.some((shot) => !shot.scare && assetOf(shot.assetId).tags.location === 'hospital_corridor'));
    expect(corridor.length).toBeGreaterThan(30);
    expect(corridor.filter((film) => bedsOf(film).includes('monitor')).length).toBeLessThan(corridor.length * 0.6);
  });

  it('makes the journals of two dreams differ', () => {
    const heard = films.short.map((film) => [...new Set(film.intrusions.map((x) => x.motif))].sort().join('+'));
    const sets = new Map<string, number>();
    for (const key of heard) sets.set(key, (sets.get(key) ?? 0) + 1);
    expect(sets.size).toBeGreaterThanOrEqual(6);
    expect(Math.max(...sets.values())).toBeLessThan(heard.length * 0.35);
  });

  it('sounds a false alarm with something the dream has', () => {
    for (const film of [...films.short, ...films.long]) {
      const swing = film.shots.some((shot) => !shot.scare && assetOf(shot.assetId).tags.motifs.includes('swing'));
      for (const cue of film.sounds) {
        // The creak of a false alarm comes at full strength; only a dream with the swing has it.
        if (cue.sound === 'swing_creak' && cue.params?.strength === 1 && (cue.params.pitch ?? 1) < 0.4) expect(swing).toBe(true);
        // A roar of the vacuum is the dream's own vacuum.
        if (cue.sound === 'vacuum' && cue.params?.turbine === 1) expect(bedsOf(film)).toContain('vacuum');
        // A lone beep is always in the journal.
        if (cue.sound === 'monitor' && cue.action === 'hit') {
          expect(film.intrusions.some((x) => x.motif === 'monitor' && x.at <= cue.at)).toBe(true);
        }
      }
    }
  });
});

function beatsOf(film: DreamFilm): Beat[] {
  const profile = generateProfile(profileRng(film.seed));
  const totalMs = filmLengthMs(film.length, profile);
  const beatRng = filmRng(film.seed, film.length, 'beats');
  const scares = scareCount(film.length, profile, true, beatRng);
  return planBeats(film.length, totalMs, scares, profile, beatRng);
}

const msOf = (seconds: number): number => Math.round(seconds * 1000);

describe('mix around sharp beats and vacuum roars (#185, #178)', () => {
  it('never leads recovery or release mix cues across a preceding scare or false alarm', () => {
    let scares = 0;
    let falseAlarms = 0;
    for (const film of [...films.short, ...films.long]) {
      const beats = beatsOf(film);
      const bedStarts = new Map<(typeof BEDS)[number], number>();
      for (const bed of BEDS) {
        const startCue = film.sounds.find((cue) => cue.sound === bed && cue.action === 'start');
        if (startCue) bedStarts.set(bed, msOf(startCue.at));
      }

      for (const cue of film.sounds) {
        if (cue.sound !== 'hum' || cue.action !== 'set') continue;
        const ms = msOf(cue.at);
        const beat = beats.find((b) => ms >= b.start && ms < b.start + b.duration);
        if (cue.params?.muffle === 0.6) expect(beat?.role).toBe('recovery');
        if (cue.params?.muffle === 0.3) expect(beat?.role).toBe('release');
      }

      for (let i = 1; i < beats.length; i++) {
        const prev = beats[i - 1]!;
        const curr = beats[i]!;
        if (prev.role === 'scare' && curr.role === 'recovery') {
          scares += 1;
          const insideScare = film.sounds.filter((cue) => {
            const ms = msOf(cue.at);
            return cue.action === 'set' && ms >= prev.start && ms < curr.start && (cue.sound === 'hum' || BEDS.includes(cue.sound as (typeof BEDS)[number]));
          });
          expect(insideScare).toEqual([]);
          expect(film.sounds).toContainEqual({
            at: curr.start / 1000,
            sound: 'hum',
            action: 'set',
            params: expect.objectContaining({ muffle: 0.6 }),
          });
          for (const [bed, startMs] of bedStarts) {
            if (startMs < curr.start) {
              expect(film.sounds.some((cue) => cue.sound === bed && cue.action === 'set' && msOf(cue.at) === curr.start)).toBe(true);
            }
          }
        }
        if (prev.role === 'false_alarm' && curr.role === 'release') {
          falseAlarms += 1;
          const insideAlarm = film.sounds.filter((cue) => {
            const ms = msOf(cue.at);
            return (
              cue.action === 'set' &&
              ms >= prev.start &&
              ms < curr.start &&
              (cue.sound === 'hum' || cue.sound === 'monitor' || cue.sound === 'ventilator')
            );
          });
          expect(insideAlarm).toEqual([]);
          expect(film.sounds).toContainEqual({
            at: curr.start / 1000,
            sound: 'hum',
            action: 'set',
            params: expect.objectContaining({ muffle: 0.3 }),
          });
          for (const bed of ['monitor', 'ventilator'] as const) {
            const startMs = bedStarts.get(bed);
            if (startMs !== undefined && startMs < curr.start) {
              expect(film.sounds.some((cue) => cue.sound === bed && cue.action === 'set' && msOf(cue.at) === curr.start)).toBe(true);
            }
          }
        }
      }
    }
    expect(scares).toBeGreaterThan(200);
    expect(falseAlarms).toBeGreaterThan(500);
  });

  it('holds vacuum roars until they settle back to the active mix', () => {
    let roars = 0;
    let spanning = 0;
    for (const film of [...films.short, ...films.long]) {
      const beats = beatsOf(film);
      const totalMs = msOf(film.duration);
      const vacuumCues = film.sounds.filter((cue) => cue.sound === 'vacuum');
      const startCue = vacuumCues.find((cue) => cue.action === 'start');
      const startMs = startCue ? msOf(startCue.at) : 0;
      const vacuumPeak = lerp(0.8, 1, film.profile.domesticIntensity);

      for (let i = 0; i < vacuumCues.length; i++) {
        const cue = vacuumCues[i]!;
        if (cue.action !== 'set' || cue.params?.volume !== 1 || cue.params?.turbine !== 1) continue;
        roars += 1;
        const fromMs = msOf(cue.at);
        const alarmIndex = beats.findIndex((beat) => beat.role === 'false_alarm' && beat.start === fromMs);
        expect(alarmIndex).toBeGreaterThanOrEqual(0);
        const release = beats[alarmIndex + 1];

        const next = vacuumCues[i + 1];
        expect(next).toBeDefined();
        const toMs = msOf(next!.at);
        if (toMs < totalMs) {
          expect(toMs - fromMs).toBeGreaterThanOrEqual(400);
          expect(toMs - fromMs).toBeLessThanOrEqual(800);
          expect(next!.action).toBe('set');
          expect(next!.params?.volume === 1 && next!.params?.turbine === 1).toBe(false);
          const p = Math.min(1, Math.max(0, (toMs - startMs) / Math.max(1, totalMs - startMs)));
          expect(next!.params?.volume).toBeCloseTo(lerp(0.3, 0.9, p), 2);
          expect(next!.params?.turbine).toBeCloseTo(vacuumPeak * p ** 1.6, 2);
          expect(vacuumCues.filter((c) => c.action === 'set' && msOf(c.at) === toMs)).toHaveLength(1);
        } else {
          expect(toMs).toBe(totalMs);
          expect(next!.action).toBe('stop');
        }

        if (release?.role === 'release' && toMs > release.start) {
          spanning += 1;
          expect(film.sounds).toContainEqual({
            at: release.start / 1000,
            sound: 'hum',
            action: 'set',
            params: expect.objectContaining({ muffle: 0.3 }),
          });
        }
      }
    }
    expect(roars).toBeGreaterThan(100);
    expect(spanning).toBeGreaterThan(0);
  });

  it('deduplicates vacuum set when a false-alarm roar ends exactly on release.start', () => {
    const vacuumAsset = TEST_LIBRARY.assets.find((asset) => asset.tags.motifs.includes('vacuum_woman'))!;
    const totalMs = 10_000;
    const beats: Beat[] = [
      { role: 'opening', start: 0, duration: 2000, tensionFrom: 0.1, tensionTo: 0.2 },
      { role: 'build', start: 2000, duration: 2000, tensionFrom: 0.2, tensionTo: 0.5 },
      { role: 'false_alarm', start: 4000, duration: 600, tensionFrom: 0.8, tensionTo: 0.8 },
      { role: 'release', start: 4600, duration: 5400, tensionFrom: 0.2, tensionTo: 0.1 },
    ];
    const profile: DreamProfile = {
      ...generateProfile(profileRng(seeds[0]!)),
      domesticIntensity: 1,
      medicalIntensity: 0,
    };
    const values = [
      0.5, // hum volume
      0.5, // false_alarm hush
      0.9, // ownBeds count -> 1 bed
      0.99, // monitor key (very negative -> skipped)
      0.99, // ventilator key (very negative -> skipped)
      0.01, // vacuum key (closest to 0 -> selected)
      0, // monitor lead
      0, // monitor beatRoll
      0, // ventilator lead
      0, // ventilator beatRoll
      0, // vacuum lead (300 ms before shot)
      0, // vacuum beatRoll
      0.5, // opening calmLead
      0.5, // build calmLead
      0.5, // release calmLead
      0.5, // false_alarm roll -> vacuum
      0.5, // false_alarm pitch
      0.5, // false_alarm roar -> 600 ms (ends exactly at release.start = 4600)
      0.5, // kitchenLead
    ];
    let cursor = 0;
    const next = (): number => values[cursor++ % values.length]!;
    const rng: Rng = {
      next,
      nextUint32: () => Math.floor(next() * 0x1_0000_0000),
      range: (min, max) => min + next() * (max - min),
      int: (min, max) => min + Math.floor(next() * (max - min + 1)),
      chance: (p) => next() < p,
      pick: <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T,
      state: () => [0, 0, 0, 0],
    };

    const plan = planSound(
      beats,
      [{ start: 1000, duration: totalMs - 1000, asset: vacuumAsset, scare: false }],
      totalMs,
      profile,
      'unknown',
      'short',
      rng,
    );
    expect(plan.sounds).toContainEqual({ at: 4, sound: 'vacuum', action: 'set', params: { volume: 1, turbine: 1 } });
    const atReleaseVacuum = plan.sounds.filter((cue) => cue.sound === 'vacuum' && cue.action === 'set' && msOf(cue.at) === 4600);
    expect(atReleaseVacuum).toHaveLength(1);
    expect(atReleaseVacuum[0]!.params?.volume).not.toBe(1);
    expect(atReleaseVacuum[0]!.params?.turbine).not.toBe(1);
    expect(plan.sounds).toContainEqual({
      at: 4.6,
      sound: 'hum',
      action: 'set',
      params: expect.objectContaining({ muffle: 0.3 }),
    });
  });
});
