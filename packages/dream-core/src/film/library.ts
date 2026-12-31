/**
 * Library of dream footage (D-022): realistic AI stills and a few short
 * clips, generated ahead of time and described by a manifest. The core only
 * reads the manifest as data; files live in the web app.
 */

import { deepFreeze } from '../freeze';

export const LOCATION_TAGS = deepFreeze([
  'yard',
  'stairwell',
  'stairs',
  'hospital_corridor',
  'thermometer_corridor',
  'jam_jar',
  'bedroom',
  'kitchen',
  'elevator',
] as const);
export type LocationTag = (typeof LOCATION_TAGS)[number];

export const MOTIF_TAGS = deepFreeze([
  'swing',
  'vacuum_woman',
  'ventilator',
  'monitor',
  'thermometer',
  'pigeons',
  'will_papers',
  'spider',
  'snake',
  'giant_shapes',
  'fall',
] as const);
export type MotifTag = (typeof MOTIF_TAGS)[number];

export const PEOPLE_TAGS = deepFreeze(['none', 'distant', 'face'] as const);
export type PeopleTag = (typeof PEOPLE_TAGS)[number];

/** How the frame feels; `scare` frames are only used as scares. */
export const MOOD_TAGS = deepFreeze(['calm', 'uneasy', 'dread', 'scare'] as const);
export type MoodTag = (typeof MOOD_TAGS)[number];

export const TIME_TAGS = deepFreeze(['night', 'dusk', 'day', 'interior'] as const);
export type TimeTag = (typeof TIME_TAGS)[number];

export interface AssetTags {
  location: LocationTag;
  motifs: readonly MotifTag[];
  people: PeopleTag;
  mood: MoodTag;
  time: TimeTag;
}

/** Where an asset came from; required so every frame can be published (AGENTS.md). */
export interface AssetGeneration {
  /** Hugging Face model id, e.g. `Tongyi-MAI/Z-Image-Turbo`. */
  model: string;
  /** Transformer weight identifier when a separate GGUF file was used. */
  weights?: string;
  /** SPDX id of the model licence, e.g. `Apache-2.0`. */
  license: string;
  prompt: string;
  /** Seed of the generator, not of a dream. */
  seed: number;
  /** Where it was generated, e.g. the Space id. */
  source: string;
}

export interface LibraryAsset {
  /** Stable id, referenced by dream films; never reused for another file. */
  id: string;
  kind: 'still' | 'clip';
  /** Path relative to the library root. */
  file: string;
  /** Greyscale depth map, path relative to the library root (#36). */
  depth?: string;
  /** Model id and revision as recorded in the depth PNG. */
  depthModel?: string;
  depthLicense?: string;
  width: number;
  height: number;
  /** Clips only, seconds. */
  duration?: number;
  tags: AssetTags;
  generation: AssetGeneration;
}

export interface LibraryManifest {
  version: 1;
  assets: readonly LibraryAsset[];
}

/**
 * Whether `asset` is a frame of the awakening (D-027, D-030): a still of the
 * bedroom by day that is not a scare. Such frames belong to the awakening
 * only — the edit never casts them inside the dream, and the web app wakes
 * up into the first of them.
 */
export function isWakingFrame(asset: LibraryAsset): boolean {
  const { location, time, mood } = asset.tags;
  return asset.kind === 'still' && location === 'bedroom' && time === 'day' && mood !== 'scare';
}

/**
 * The subject of each asset (#158): variants of one subject are `x`, `x-2`,
 * `x-3`… (#155). `x-2` is a variant of `x` only when the library has an asset
 * `x` of the same kind, so `stairs-down-37` stays its own subject. The edit
 * counts a subject once for repeats, cooldown and fresh scares.
 */
export function subjectsOf(assets: readonly LibraryAsset[]): Map<string, string> {
  const kinds = new Map(assets.map((asset) => [asset.id, asset.kind]));
  const subjects = new Map<string, string>();
  for (const asset of assets) {
    const base = /^(.+)-\d+$/.exec(asset.id)?.[1];
    subjects.set(asset.id, base !== undefined && kinds.get(base) === asset.kind ? base : asset.id);
  }
  return subjects;
}

/**
 * Validates a library manifest before generating a film (#89).
 * Throws `RangeError` if the version is unsupported, `assets` is not a
 * non-empty array, any asset has an empty or duplicate `id`, any clip lacks a
 * positive finite `duration`, or the library has no ordinary dream frames.
 */
export function validateLibraryManifest(library: LibraryManifest): void {
  const version: unknown = library?.version;
  if (version !== 1) {
    throw new RangeError(`validateLibraryManifest: unsupported manifest version ${String(version)} (expected 1).`);
  }
  if (!Array.isArray(library.assets) || library.assets.length === 0) {
    throw new RangeError('validateLibraryManifest: manifest assets must be a non-empty array.');
  }

  const seenIds = new Set<string>();
  let hasDreamFrame = false;

  for (let i = 0; i < library.assets.length; i++) {
    const asset = library.assets[i];
    if (!asset || typeof asset.id !== 'string' || asset.id.trim().length === 0) {
      throw new RangeError(`validateLibraryManifest: asset at index ${i} must have a non-empty id.`);
    }
    if (seenIds.has(asset.id)) {
      throw new RangeError(`validateLibraryManifest: duplicate asset id "${asset.id}".`);
    }
    seenIds.add(asset.id);

    if (asset.kind === 'clip') {
      if (typeof asset.duration !== 'number' || !Number.isFinite(asset.duration) || asset.duration <= 0) {
        throw new RangeError(
          `validateLibraryManifest: clip "${asset.id}" must have a positive finite duration, got ${String(asset.duration)}.`,
        );
      }
    }

    if (!isWakingFrame(asset) && asset.tags.mood !== 'scare') {
      hasDreamFrame = true;
    }
  }

  if (!hasDreamFrame) {
    throw new RangeError('validateLibraryManifest: library has no ordinary dream frames (only scares or waking frames).');
  }
}
