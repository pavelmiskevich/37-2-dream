import { describe, expect, it } from 'vitest';
import { normalizeSeed } from './seed';
import { profileRng, profileSeed, streamKey } from './streams';

const seed = normalizeSeed('DREAM-8F72-A19C-37B2');

describe('stream keys', () => {
  it('builds keys under the dream seed', () => {
    expect(profileSeed(seed)).toBe('DREAM-8F72-A19C-37B2/profile');
    expect(streamKey('root')).toBe('root');
    expect(streamKey('root', 'a', 2)).toBe('root/a/2');
  });
});

describe('profileRng', () => {
  const first = (rng: { nextUint32(): number }): number => rng.nextUint32();

  it('is reproducible', () => {
    expect(first(profileRng(seed))).toBe(first(profileRng(seed)));
  });

  it('gives distinct streams for different seeds', () => {
    const other = normalizeSeed('DREAM-8F72-A19C-37B3');
    expect(first(profileRng(seed))).not.toBe(first(profileRng(other)));
  });
});
