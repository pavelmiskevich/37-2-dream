import { describe, expect, it } from 'vitest';
import { generateProfile } from '../profile';
import { createSeededRng } from '../rng';
import { profileRng } from '../streams';
import { testSeeds } from '../test-utils';
import { MIN_ELASTIC_BEAT_MS, SCARE_COUNT, arrangeWaves, filmLengthMs, planBeats, type Beat } from './beats';
import type { DreamLength } from './film';
import { MIN_SHOT_MS } from './generate';

function isFixedBeat(beats: readonly Beat[], index: number): boolean {
  const beat = beats[index]!;
  if (beat.role === 'false_alarm' || beat.role === 'scare') return true;
  // A `release` immediately preceding a `scare` is drawn from `release_short` (fixed).
  return beat.role === 'release' && beats[index + 1]?.role === 'scare';
}

function assertTiled(beats: readonly Beat[], totalMs: number): void {
  let at = 0;
  for (const beat of beats) {
    expect(beat.start).toBe(at);
    expect(Number.isInteger(beat.duration)).toBe(true);
    at += beat.duration;
  }
  expect(at).toBe(totalMs);
}

function assertNoConsecutiveScares(beats: readonly Beat[]): void {
  const scareIndices = beats.flatMap((b, i) => (b.role === 'scare' ? [i] : []));
  for (let k = 1; k < scareIndices.length; k++) {
    const between = beats.slice(scareIndices[k - 1]! + 1, scareIndices[k]!).map((b) => b.role);
    // The next scare's own `false_alarm` plus at least one cooling-down false wave.
    expect(between.filter((role) => role === 'false_alarm').length).toBeGreaterThanOrEqual(2);
  }
}

describe('MIN_ELASTIC_BEAT_MS', () => {
  it('matches MIN_SHOT_MS (300 ms)', () => {
    expect(MIN_ELASTIC_BEAT_MS).toBe(300);
    expect(MIN_ELASTIC_BEAT_MS).toBe(MIN_SHOT_MS);
  });
});

describe('arrangeWaves invariants', () => {
  it('throws RangeError when scares exceed available gaps or counts are negative', () => {
    const rng = createSeededRng('test/arrange-waves/invalid');
    expect(() => arrangeWaves(0, 2, rng)).toThrow(RangeError);
    expect(() => arrangeWaves(1, 3, rng)).toThrow(RangeError);
    expect(() => arrangeWaves(-1, 0, rng)).toThrow(RangeError);
    expect(() => arrangeWaves(0, -1, rng)).toThrow(RangeError);
  });

  it('places exact wave counts without consecutive scares at valid boundaries', () => {
    const cases: readonly (readonly [number, number])[] = [
      [0, 0],
      [0, 1],
      [1, 2],
      [2, 3],
    ];
    for (const [falses, scares] of cases) {
      for (let i = 0; i < 10; i++) {
        const waves = arrangeWaves(falses, scares, createSeededRng(`test/arrange-waves/${falses}/${scares}/${i}`));
        expect(waves.filter((w) => w === 'false').length).toBe(falses);
        expect(waves.filter((w) => w === 'scare').length).toBe(scares);
        for (let w = 1; w < waves.length; w++) {
          expect(waves[w] === 'scare' && waves[w - 1] === 'scare').toBe(false);
        }
      }
    }
  });
});

describe('planBeats scare placement invariants', () => {
  const seeds = testSeeds(30, 'test/beats-invariants/scares');

  it.each([0, 1, 2, 3, 4])('places exactly %i scares with cooldown for short and long films', (scares) => {
    for (const length of ['short', 'long'] as const satisfies readonly DreamLength[]) {
      for (const seed of seeds) {
        const profile = generateProfile(profileRng(seed));
        const totalMs = filmLengthMs(length, profile);
        const rng = createSeededRng(`test/beats-invariants/${length}/${scares}/${seed}`);
        const beats = planBeats(length, totalMs, scares, profile, rng);

        assertTiled(beats, totalMs);
        expect(beats.filter((b) => b.role === 'scare').length).toBe(scares);
        assertNoConsecutiveScares(beats);
      }
    }
  });

  it.each(['short', 'long'] as const satisfies readonly DreamLength[])(
    'always fulfills SCARE_COUNT[%s].max exactly',
    (length) => {
      const couplingSeeds = testSeeds(50, `test/beats-invariants/coupling/${length}`);
      const maxScares = SCARE_COUNT[length].max;
      for (const seed of couplingSeeds) {
        const profile = generateProfile(profileRng(seed));
        const totalMs = filmLengthMs(length, profile);
        const rng = createSeededRng(`test/beats-invariants/coupling/${length}/${seed}`);
        const beats = planBeats(length, totalMs, maxScares, profile, rng);

        assertTiled(beats, totalMs);
        expect(beats.filter((b) => b.role === 'scare').length).toBe(maxScares);
        assertNoConsecutiveScares(beats);
      }
    },
  );
});

describe('planBeats elastic beat duration invariants', () => {
  const cases: readonly { length: DreamLength; scares: number; probeMs: number }[] = [
    { length: 'short', scares: 0, probeMs: 10_000 },
    { length: 'short', scares: 1, probeMs: 20_000 },
    { length: 'long', scares: 2, probeMs: 40_000 },
  ];

  it.each(cases)(
    'keeps every elastic beat >= 300 ms and tiles tight totalMs for $length with $scares scares',
    ({ length, scares, probeMs }) => {
      const minFalses = Math.max(scares === 1 ? 0 : 1, scares - 1);
      const seeds = testSeeds(20, `test/beats-invariants/tight/${length}/${scares}`);

      for (const seed of seeds) {
        const profile = generateProfile(profileRng(seed));
        const rngKey = `test/beats-invariants/tight/${length}/${scares}/${seed}`;

        const probeBeats = planBeats(length, probeMs, scares, profile, createSeededRng(rngKey));
        // Confirm probeMs uses minFalses so wave layout and RNG draws match at minTotalMs.
        expect(probeBeats.filter((b) => b.role === 'false_alarm').length).toBe(minFalses + scares);

        let fixedMs = 0;
        let elasticCount = 0;
        probeBeats.forEach((beat, i) => {
          if (isFixedBeat(probeBeats, i)) fixedMs += beat.duration;
          else elasticCount += 1;
        });

        const minTotalMs = fixedMs + elasticCount * MIN_ELASTIC_BEAT_MS;

        for (const extra of [0, 1, 50, 250]) {
          const totalMs = minTotalMs + extra;
          const beats = planBeats(length, totalMs, scares, profile, createSeededRng(rngKey));
          assertTiled(beats, totalMs);
          beats.forEach((beat, i) => {
            if (!isFixedBeat(beats, i)) {
              expect(beat.duration).toBeGreaterThanOrEqual(MIN_ELASTIC_BEAT_MS);
            }
          });
        }

        expect(() => planBeats(length, minTotalMs - 1, scares, profile, createSeededRng(rngKey))).toThrow(RangeError);
        expect(() => planBeats(length, 0, scares, profile, createSeededRng(rngKey))).toThrow(RangeError);
      }
    },
  );
});
