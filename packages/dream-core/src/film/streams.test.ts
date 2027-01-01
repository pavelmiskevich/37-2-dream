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

        // A single 32-bit draw can coincide by chance. Compare adjacent pairs.
        const owners = new Map<string, string>();
        for (const key of keys) {
          const stream = random.createSeededRng(key);
          let first = stream.nextUint32();
          for (let i = 1; i < 16; i++) {
            const second = stream.nextUint32();
            const value = `${first}:${second}`;
            first = second;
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
