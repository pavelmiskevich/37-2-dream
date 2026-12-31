import { describe, expect, it, vi } from 'vitest';
import * as random from '../rng';
import { testSeeds } from '../test-utils';
import { generateFilm } from './generate';
import { summarizeFilm } from './journal';
import { TEST_LIBRARY } from './test-library';

describe('random streams of the edit and journal', () => {
  it('keeps consumer keys and their sampled prefixes separate across lengths', () => {
    const seeds = testSeeds(12, 'test/stream-separation');
    const create = vi.spyOn(random, 'createSeededRng');
    try {
      for (const seed of seeds) {
        const keys = new Set<string>();
        for (const length of ['short', 'long'] as const) {
          create.mockClear();
          const film = generateFilm(seed, length, TEST_LIBRARY);
          summarizeFilm(film, TEST_LIBRARY);
          const actual = create.mock.calls.map(([key]) => key);
          const prefix = `${seed}/film/${length}`;
          const shared = [`${seed}/profile`, `${seed}/film/awakening`];
          const expected = [
            ...shared,
            ...['beats', 'ending', 'rhythm', 'places', 'cast', 'sound', 'journal/strangest'].map((c) => `${prefix}/${c}`),
            ...film.shots.map((_, i) => `${prefix}/shot/${i}`),
          ];
          // Include multiplicity: accidentally reusing a channel must fail.
          expect(actual.sort()).toEqual(expected.sort());
          for (const key of actual) keys.add(key);
        }

        // A regression sample, not a guarantee of unique 32-bit values for all seeds.
        const owners = new Map<number, string>();
        for (const key of keys) {
          const stream = random.createSeededRng(key);
          for (let i = 0; i < 16; i++) {
            const value = stream.nextUint32();
            const previous = owners.get(value);
            if (previous !== undefined && previous !== key) {
              throw new Error(`Overlapping streams: ${previous} and ${key} at ${value}`);
            }
            owners.set(value, key);
          }
        }
      }
    } finally {
      create.mockRestore();
    }
  });
});
