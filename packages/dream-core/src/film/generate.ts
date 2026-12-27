/**
 * Edit decision list of the dream film (#37, D-023): seed + length + library
 * → `DreamFilm`. Pure: the same three inputs always give a deeply equal film,
 * and nothing outside them (history, clock, storage) reaches it (D-004, D-005).
 *
 *   profile        — the `generateProfile` draw of the seed (fresh-seed.ts reads the same)
 *   beats          — dramaturgy (beats.ts): opening, waves, climax
 *   shots          — every beat cut into shots by its rhythm
 *   places         — the few locations the dream keeps to (places.ts)
 *   cast           — an asset per shot from them (cast.ts)
 *   camera, look   — per shot (look.ts)
 *   cuts           — per shot, by rhythm; flashes kept apart (D-009)
 *   sound          — cues and intrusions (sound.ts)
 *   awakening      — the planned reason and temperature (D-020)
 *
 * Every step draws from its own stream (streams.ts), so changing how one
 * step draws does not reshuffle the others.
 */
import { deepFreeze } from '../freeze';
import { lerp, round } from '../math';
import { generateProfile, type DreamProfile } from '../profile';
import type { Rng } from '../rng';
import { generateAwakeningParams } from '../awakening';
import type { DreamSeed } from '../seed';
import { profileRng } from '../streams';
import { ENGINE_VERSION } from '../version';
import { filmLengthMs, planBeats, scareCount, tensionAt, type Beat, type BeatRole } from './beats';
import { createCaster } from './cast';
import { FALL_ENDING, fallCamera, planEnding } from './ending';
import type { DreamFilm, DreamLength, GenerateFilm, Shot, SoundCue } from './film';
import { validateLibraryManifest, type LibraryAsset, type LibraryManifest } from './library';
import { cameraFor, cutFor, lookFor, parallaxFor } from './look';
import { planPlaces } from './places';
import { planSound, type TimedShot } from './sound';
import { filmRng, filmSharedRng } from './streams';

type Range = readonly [number, number];

/** Shot lengths by beat, ms, at the start and at the end of the beat (the rhythm accelerates). */
const SHOT_MS: Readonly<Record<BeatRole, { from: Range; to: Range } | 'whole'>> = deepFreeze({
  opening: { from: [3000, 6000], to: [2500, 5000] },
  build: { from: [2500, 4500], to: [1000, 2000] },
  anticipation: 'whole',
  false_alarm: 'whole',
  release: 'whole',
  scare: 'whole',
  recovery: { from: [1500, 3500], to: [1500, 3500] },
  climax: { from: [1500, 2500], to: [350, 800] },
});

/** A shot of the edit before it is cast: its beat, start and length, ms. */
type TimedSlot = { beat: Beat; start: number; ms: number };

/**
 * How long a clip is held (#141), ms: long enough for its movement to be
 * seen — a Wan clip moves mostly in its middle seconds. The climax keeps its
 * fast rhythm and holds a clip only briefly.
 */
export const CLIP_HOLD_MS = deepFreeze({ default: 3000, climax: 1500 } as const);

function clipHoldMs(role: BeatRole, clipSeconds: number): number {
  return Math.min(role === 'climax' ? CLIP_HOLD_MS.climax : CLIP_HOLD_MS.default, clipSeconds * 1000);
}

/** Where in its clip a shot starts, seconds: the middle of the clip, where it moves (#141). */
function clipStart(asset: LibraryAsset, ms: number): number | undefined {
  if (asset.kind !== 'clip' || asset.duration === undefined) return undefined;
  return round(Math.max(0, asset.duration * 1000 - ms) / 2000, 3);
}

/** Shots of a short film are cut faster. */
const LENGTH_PACE: Readonly<Record<DreamLength, number>> = deepFreeze({ short: 0.75, long: 1 });

/** Shortest ordinary shot, ms; scares and false alarms are their whole beat. */
export const MIN_SHOT_MS = 300;

/** Waiting and letting go are held in one long shot unless the beat is longer than this. */
const LONGEST_HELD_MS = 7000;

/** Cuts a beat into shot lengths that add up to the beat exactly. */
function shotLengths(beat: Beat, length: DreamLength, profile: DreamProfile, rng: Rng): number[] {
  const rhythm = SHOT_MS[beat.role];
  if (rhythm === 'whole') {
    if (beat.duration <= LONGEST_HELD_MS || beat.role === 'scare' || beat.role === 'false_alarm') return [beat.duration];
    const first = Math.round(beat.duration * rng.range(0.4, 0.6));
    return [first, beat.duration - first];
  }
  // Anxious dreams cut faster, calm ones hold longer.
  const pace = LENGTH_PACE[length] * lerp(1.3, 0.75, profile.anxiety);
  const lengths: number[] = [];
  let used = 0;
  while (used < beat.duration) {
    const progress = used / beat.duration;
    const min = lerp(rhythm.from[0], rhythm.to[0], progress) * pace;
    const max = lerp(rhythm.from[1], rhythm.to[1], progress) * pace;
    let ms = Math.max(MIN_SHOT_MS, Math.round(rng.range(min, max)));
    const left = beat.duration - used - ms;
    if (left < MIN_SHOT_MS) ms = beat.duration - used;
    lengths.push(ms);
    used += ms;
  }
  return lengths;
}

export const generateFilm: GenerateFilm = (seed: DreamSeed, length: DreamLength, library: LibraryManifest): DreamFilm => {
  validateLibraryManifest(library);
  const profile = generateProfile(profileRng(seed));
  const totalMs = filmLengthMs(length, profile);

  const hasScares = library.assets.some((asset) => asset.tags.mood === 'scare');
  const beatRng = filmRng(seed, length, 'beats');
  const scares = scareCount(length, profile, hasScares, beatRng);
  const beats = planBeats(length, totalMs, scares, profile, beatRng);

  // How it ends (#134): a fall takes the last shots of the climax.
  const ending = planEnding(profile, library.assets, filmRng(seed, length, 'ending'));

  // Shots: lengths by beat rhythm, then an asset for each.
  const rhythmRng = filmRng(seed, length, 'rhythm');
  const timed: TimedSlot[] = [];
  for (const beat of beats) {
    let start = beat.start;
    for (const ms of shotLengths(beat, length, profile, rhythmRng)) {
      timed.push({ beat, start, ms });
      start += ms;
    }
  }
  let firstHeight = ending === 'fall' ? fallShotsFrom(timed.map((shot) => shot.beat.role)) : timed.length;
  if (ending === 'fall') holdLastHeight(timed);
  // Where it happens (#77): a few of the library's locations.
  const places = planPlaces(profile, library.assets, length, filmRng(seed, length, 'places'));
  const caster = createCaster(library.assets, profile, filmRng(seed, length, 'cast'), places);
  const planned: (TimedShot & { beat: Beat })[] = [];
  for (let shotIndex = 0; shotIndex < timed.length; shotIndex++) {
    const motif = shotIndex >= firstHeight ? ('fall' as const) : undefined;
    const shot = timed[shotIndex] as TimedSlot;
    const asset = caster.pick({ shotIndex, role: shot.beat.role, ms: shot.ms, ...(motif ? { motif } : {}) });
    // A clip is held long enough for its movement to be seen (#141); the heights keep their own timing.
    if (asset.kind === 'clip' && asset.duration !== undefined && shotIndex < firstHeight) {
      firstHeight -= holdClip(timed, shotIndex, clipHoldMs(shot.beat.role, asset.duration), asset.duration * 1000, firstHeight);
    }
    // A scare beat with no scare asset to fit it (all scare clips too short) is
    // filled by an ordinary frame — and stays ordinary: a scare is never faked
    // with an ordinary frame, in the montage and in the sound alike.
    const scare = shot.beat.role === 'scare' && asset.tags.mood === 'scare';
    planned.push({ start: shot.start, duration: shot.ms, asset, scare, beat: shot.beat });
  }

  // Camera, look and cuts: each shot from its own stream.
  let lastFlash = -Infinity;
  const shots: Shot[] = planned.map((shot, index) => {
    const rng = filmRng(seed, length, 'shot', index);
    const { beat, asset, start, duration } = shot;
    const tension = tensionAt(beat, start + duration / 2);
    const next = planned[index + 1];
    const end = start + duration;
    const cut = cutFor(
      { role: beat.role, nextRole: next?.beat.role, ms: duration, nextMs: next?.duration ?? 0, end, lastFlash },
      length,
      rng,
    );
    if (cut.kind === 'flash' || shot.scare) lastFlash = shot.scare ? start : end;
    const camera = cameraFor(beat.role, tension, duration, rng);
    const parallax = parallaxFor(beat.role, duration, asset.depth !== undefined, profile, rng);
    const look = lookFor(beat.role, tension, profile, rng);
    const height = index >= firstHeight;
    const clipFrom = clipStart(asset, duration);
    // The fall breaks off: no fade out of the last height, the awakening comes at once.
    const last = index === planned.length - 1;
    return {
      index,
      assetId: asset.id,
      start: start / 1000,
      duration: duration / 1000,
      camera: height ? fallCamera(index - firstHeight, planned.length - firstHeight) : camera,
      parallax,
      look,
      cutOut: height && last ? 'hard' : cut.kind,
      cutDuration: height && last ? 0 : cut.ms / 1000,
      scare: shot.scare,
      ...(clipFrom === undefined ? {} : { clipFrom }),
    };
  });

  // How the dream ends: the planned reason and temperature (D-020).
  const awakening = generateAwakeningParams([], filmSharedRng(seed, 'awakening'));
  const soundPlan = planSound(beats, planned, totalMs, profile, awakening.reason, length, filmRng(seed, length, 'sound'));
  const { intrusions } = soundPlan;
  const sounds = ending === 'fall' ? withFallWind(soundPlan.sounds, (planned[planned.length - 1] as TimedShot).start, totalMs) : soundPlan.sounds;

  return {
    engineVersion: ENGINE_VERSION,
    seed,
    length,
    duration: totalMs / 1000,
    profile,
    shots,
    sounds,
    intrusions,
    awakening: { reason: awakening.reason, temperature: awakening.temperature },
    ending,
  };
};

/**
 * The wind of the fall (#137): from the start of the last height the mix
 * ducks and the wind rises; at the cut it stops dead with the film.
 */
function withFallWind(sounds: readonly SoundCue[], fromMs: number, totalMs: number): SoundCue[] {
  const at = (ms: number) => Math.round(ms) / 1000;
  const cues: SoundCue[] = [
    ...sounds,
    { at: at(fromMs), sound: 'silence', action: 'start', params: { depth: FALL_ENDING.duck } },
    { at: at(fromMs), sound: 'fall_wind', action: 'start' },
    { at: at(totalMs), sound: 'fall_wind', action: 'stop' },
  ];
  // Stable: cues of one moment keep their order.
  return cues.map((cue, i) => [cue, i] as const).sort(([a, i], [b, j]) => a.at - b.at || i - j).map(([cue]) => cue);
}

/**
 * Lengthens the last shot of a fall ending to `FALL_ENDING.lastMs` with time
 * taken from the climax shots before it (none below `MIN_SHOT_MS`); the
 * climax and the film keep their length.
 */
function holdLastHeight(timed: TimedSlot[]): void {
  const last = timed[timed.length - 1];
  if (!last) return;
  let need = FALL_ENDING.lastMs - last.ms;
  for (let i = timed.length - 2; i >= 0 && need > 0; i--) {
    const shot = timed[i] as TimedSlot;
    if (shot.beat.role !== 'climax') break;
    const take = Math.min(need, shot.ms - MIN_SHOT_MS);
    if (take <= 0) continue;
    shot.ms -= take;
    last.ms += take;
    need -= take;
    // Everything after the shortened shot starts that much earlier.
    for (let j = i + 1; j < timed.length; j++) (timed[j] as { start: number }).start -= take;
  }
}

/**
 * Lengthens the clip shot `index` towards `wantMs` (#141) with time from the
 * shots after it in its beat, before `until`: each gives what it can above
 * `MIN_SHOT_MS`, and one that cannot give enough without dropping below it
 * is taken whole when the clip lasts long enough. The beat keeps its length.
 * Returns how many shots were taken whole (and removed from `timed`).
 */
export function holdClip(timed: TimedSlot[], index: number, wantMs: number, maxMs: number, until: number): number {
  const shot = timed[index];
  if (!shot) return 0;
  let removed = 0;
  while (shot.ms < wantMs && index + 1 < until - removed) {
    const next = timed[index + 1] as TimedSlot;
    if (next.beat !== shot.beat) break;
    const need = wantMs - shot.ms;
    if (next.ms - need >= MIN_SHOT_MS) {
      shot.ms += need;
      next.ms -= need;
      next.start += need;
    } else if (shot.ms + next.ms <= maxMs) {
      shot.ms += next.ms;
      timed.splice(index + 1, 1);
      removed += 1;
    } else {
      const take = Math.max(0, next.ms - MIN_SHOT_MS);
      shot.ms += take;
      next.ms -= take;
      next.start += take;
      break;
    }
  }
  return removed;
}

/**
 * Index of the first shot of a fall ending: the last `FALL_ENDING.shots`
 * shots, but only those of the closing climax — the heights never reach back
 * into a scare or a wave.
 */
function fallShotsFrom(roles: readonly BeatRole[]): number {
  let first = roles.length;
  while (first > 0 && roles.length - first < FALL_ENDING.shots && roles[first - 1] === 'climax') first -= 1;
  return first;
}
