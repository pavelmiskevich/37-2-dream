import { parseSeed, type DreamLength, type DreamSeed } from '@dream/core';

/**
 * The address of a dream (D-027): `?seed=DREAM-8F72-A19C-37B2&length=short`.
 * Seed and length are everything a dream film depends on (D-022), so the
 * address always names the dream on screen and opening it plays the same one.
 */

export const DEFAULT_LENGTH: DreamLength = 'short';

export interface DreamQuery {
  /** Null without a valid `seed`: the page draws a fresh one. */
  seed: DreamSeed | null;
  /** Null without a valid `length`: the falling-asleep screen offers the default. */
  length: DreamLength | null;
  /** Explicit `noflash` parameter from the address, or null when missing or invalid (D-009). */
  noFlash: boolean | null;
}

const FLAG_ON: readonly string[] = ['1', 'true', 'yes'];
const FLAG_OFF: readonly string[] = ['0', 'false', 'no'];

export function lengthFromParam(value: string | null): DreamLength | null {
  const length = value?.trim().toLowerCase();
  return length === 'short' || length === 'long' ? length : null;
}

export function noFlashFromParam(value: string | null): boolean | null {
  const flag = value?.trim().toLowerCase() ?? '';
  if (FLAG_ON.includes(flag)) return true;
  if (FLAG_OFF.includes(flag)) return false;
  return null;
}

export function parseDreamQuery(search: string): DreamQuery {
  const params = new URLSearchParams(search);
  return {
    seed: parseSeed(params.get('seed') ?? '') ?? null,
    length: lengthFromParam(params.get('length')),
    noFlash: noFlashFromParam(params.get('noflash')),
  };
}

/** Initial "без вспышек" state: an explicit URL parameter wins over remembered or system settings. */
export function initialNoFlash(queryNoFlash: boolean | null, rememberedNoFlash: boolean): boolean {
  return queryNoFlash ?? rememberedNoFlash;
}

/** The query string with `seed` and `length` set to the dream on screen; other parameters are kept. */
export function queryWithDream(search: string, seed: DreamSeed, length: DreamLength): string {
  const params = new URLSearchParams(search);
  params.set('seed', seed);
  params.set('length', length);
  return `?${params.toString()}`;
}

/**
 * Link to a dream: this page with only `seed` and `length`. It plays the same
 * dream from the falling-asleep screen on any device.
 */
export function dreamUrl(seed: DreamSeed, length: DreamLength, location: Pick<Location, 'origin' | 'pathname'>): string {
  return `${location.origin}${location.pathname}?${new URLSearchParams({ seed, length }).toString()}`;
}

/**
 * Navigation URL for the next dream in the same session: keeps the address
 * clean when the viewer's choice already matches what the device remembers,
 * and carries `noflash=1|0` otherwise (URL override or unavailable storage).
 */
export function nextDreamUrl(
  seed: DreamSeed,
  length: DreamLength,
  location: Pick<Location, 'origin' | 'pathname'>,
  choiceNoFlash: boolean,
  rememberedNoFlash: boolean,
): string {
  const params = new URLSearchParams({ seed, length });
  if (choiceNoFlash !== rememberedNoFlash) {
    params.set('noflash', choiceNoFlash ? '1' : '0');
  }
  return `${location.origin}${location.pathname}?${params.toString()}`;
}
