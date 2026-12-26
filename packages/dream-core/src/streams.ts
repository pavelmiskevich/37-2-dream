/**
 * Derived random streams (spec §18.1). Every consumer of randomness gets its
 * own stream, keyed by a path under the dream seed, so adding draws to one
 * consumer never shifts the numbers another consumer sees:
 *
 *   DREAM-8F72-A19C-37B2/profile
 *
 * The dream film's own streams live in `film/streams.ts`. Keys depend only on
 * the seed and indices — never on history or time (D-004).
 */
import { createSeededRng, type Rng } from './rng';
import type { DreamSeed } from './seed';

export type StreamSegment = string | number;

/** Joins a root key and path segments into a stream key. */
export function streamKey(root: string, ...path: readonly StreamSegment[]): string {
  return path.length === 0 ? root : `${root}/${path.join('/')}`;
}

/** Key of the stream the dream profile is drawn from. */
export function profileSeed(seed: DreamSeed): string {
  return streamKey(seed, 'profile');
}

export function profileRng(seed: DreamSeed): Rng {
  return createSeededRng(profileSeed(seed));
}
