/**
 * Element catalogs and weighted selection (spec §18.5).
 *
 * The effective weight of an item is
 *
 *   baseWeight × (1 − rarity) × bias(item)      — or 0 while on cooldown.
 *
 * Cooldown is counted in shots of the same dream only (D-023): history of
 * previous dreams never reaches the generator (D-004).
 */
import type { Rng } from './rng';

export type CatalogId = string | number;

export interface CatalogItem<Id extends CatalogId = string> {
  readonly id: Id;
  /** Relative selection weight before rarity and bias; must be >= 0. */
  readonly baseWeight: number;
  /** 0..1: 0 is common; the effective weight is scaled by `1 − rarity`. */
  readonly rarity: number;
  /**
   * Number of following shots in which the item cannot be picked again after
   * being used. 0 means no cooldown.
   */
  readonly cooldownShots: number;
}

export type Catalog<Id extends CatalogId = string> = readonly CatalogItem<Id>[];

export interface PickContext<Id extends CatalogId> {
  /** Index of the shot the pick happens in. */
  readonly shotIndex: number;
  /** Shot index where each item was last used in this dream. */
  readonly lastUsed?: ReadonlyMap<Id, number>;
  /** Extra multiplier, usually derived from the dream profile; must be >= 0. */
  readonly bias?: (item: CatalogItem<Id>) => number;
}

/** True while `item` may not be picked in `shotIndex`. */
export function isOnCooldown<Id extends CatalogId>(
  item: CatalogItem<Id>,
  shotIndex: number,
  lastUsed?: ReadonlyMap<Id, number>,
): boolean {
  if (item.cooldownShots <= 0) return false;
  const last = lastUsed?.get(item.id);
  return last !== undefined && shotIndex - last <= item.cooldownShots;
}

/** Effective weight of `item` in the given context (0 = cannot be picked). */
export function itemWeight<Id extends CatalogId>(item: CatalogItem<Id>, context: PickContext<Id>): number {
  if (isOnCooldown(item, context.shotIndex, context.lastUsed)) return 0;
  const bias = context.bias ? context.bias(item) : 1;
  return item.baseWeight * (1 - item.rarity) * bias;
}

/**
 * Evaluates and validates `weightOf` once per item in order, accumulating the
 * total weight left-to-right. Throws if any weight is negative or not finite.
 */
function collectWeights<T>(items: readonly T[], weightOf: (item: T) => number): { weights: number[]; total: number } {
  const weights: number[] = new Array<number>(items.length);
  let total = 0;
  for (let i = 0; i < items.length; i++) {
    const weight = weightOf(items[i] as T);
    if (!Number.isFinite(weight) || weight < 0) {
      throw new RangeError(`weightedPick: weight of item ${i} is ${weight}.`);
    }
    weights[i] = weight;
    total += weight;
  }
  return { weights, total };
}

/**
 * Picks one item using precomputed non-negative weights whose sum `total > 0`.
 * Consumes exactly one `rng.next()` call.
 */
function pickByWeights<T>(items: readonly T[], weights: readonly number[], total: number, rng: Rng): T {
  const target = rng.next() * total;
  let cumulative = 0;
  let lastPickable = -1;
  for (let i = 0; i < items.length; i++) {
    const weight = weights[i] as number;
    if (weight === 0) continue;
    cumulative += weight;
    lastPickable = i;
    if (target < cumulative) return items[i] as T;
  }
  // Only reachable through floating-point rounding of the cumulative sum.
  return items[lastPickable] as T;
}

/**
 * Picks one item with probability proportional to `weightOf(item)`. Items with
 * weight 0 are never picked. Throws if the list is empty, a weight is negative
 * or not finite, or all weights are 0.
 */
export function weightedPick<T>(items: readonly T[], weightOf: (item: T) => number, rng: Rng): T {
  const { weights, total } = collectWeights(items, weightOf);
  if (total <= 0) throw new RangeError('weightedPick: nothing to pick (total weight is 0).');
  return pickByWeights(items, weights, total, rng);
}

/**
 * Picks one catalog item honouring rarity, bias and cooldown. Returns
 * `undefined` when every item has weight 0 (e.g. all are on cooldown).
 */
export function pickFromCatalog<Id extends CatalogId>(
  catalog: Catalog<Id>,
  rng: Rng,
  context: PickContext<Id>,
): CatalogItem<Id> | undefined {
  const { weights, total } = collectWeights(catalog, (item) => itemWeight(item, context));
  if (total <= 0) return undefined;
  return pickByWeights(catalog, weights, total, rng);
}
