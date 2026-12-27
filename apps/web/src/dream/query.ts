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
  /** True only when the address explicitly asks for `noflash=1|true|yes` (D-009). */
  noFlash: boolean;
}

const FLAG_ON: readonly string[] = ['1', 'true', 'yes'];

export function lengthFromParam(value: string | null): DreamLength | null {
  const length = value?.trim().toLowerCase();
  return length === 'short' || length === 'long' ? length : null;
}

export function noFlashFromParam(value: string | null): boolean {
  const flag = value?.trim().toLowerCase() ?? '';
  return FLAG_ON.includes(flag);
}

export function parseDreamQuery(search: string): DreamQuery {
  const params = new URLSearchParams(search);
  return {
    seed: parseSeed(params.get('seed') ?? '') ?? null,
    length: lengthFromParam(params.get('length')),
    noFlash: noFlashFromParam(params.get('noflash')),
  };
}

/**
 * Initial "без вспышек" state:
 * - external `?noflash=1` can enable protection (D-009);
 * - external `?noflash=0` never disables saved protection or `prefers-reduced-motion`;
 * - within the same tab, an explicit session choice (from toggling or "Уснуть снова")
 *   overrides the remembered/system fallback even when storage is blocked.
 */
export function initialNoFlash(
  queryNoFlash: boolean,
  rememberedNoFlash: boolean,
  sessionNoFlash: boolean | null = null,
): boolean {
  if (queryNoFlash) return true;
  if (sessionNoFlash !== null) return sessionNoFlash;
  return rememberedNoFlash;
}

/** Removes `noflash` from a query string while keeping all other parameters. */
export function queryWithoutNoFlash(search: string): string {
  const params = new URLSearchParams(search);
  params.delete('noflash');
  const next = params.toString();
  return next ? `?${next}` : '';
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
 * clean unless protection needs to be carried on via `noflash=1` (e.g. when
 * storage is unavailable). Never emits `noflash=0` so shared URLs cannot
 * disable a viewer's saved safety preference.
 */
export function nextDreamUrl(
  seed: DreamSeed,
  length: DreamLength,
  location: Pick<Location, 'origin' | 'pathname'>,
  choiceNoFlash: boolean,
  rememberedNoFlash: boolean,
): string {
  const params = new URLSearchParams({ seed, length });
  if (choiceNoFlash && !rememberedNoFlash) {
    params.set('noflash', '1');
  }
  return `${location.origin}${location.pathname}?${params.toString()}`;
}
