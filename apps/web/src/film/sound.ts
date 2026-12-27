import type { SoundCue } from '@dream/core';
import { SOUNDS, type SoundEvent, type SoundId } from '../audio';
import { clamp01, lerp } from './math';
import type { PlayerSettings } from './timeline';

/**
 * The film's sound cues (`SoundCue`) mapped onto the audio engine
 * (`SoundEvent`, D-011). The engine applies events "now", so the player fires
 * each cue on the frame its time is reached on the player clock.
 *
 * Parameters (each 0…1) as `generateFilm` writes them (D-023, header of
 * `packages/dream-core/src/film/sound.ts`): `tempo` — monitor urgency;
 * `rate` — ventilator and breathing; `turbine` — the vacuum; `volume` of a
 * start or set — the sound's loudness (`sound.volume`; the vacuum's own
 * `vacuum.volume`); `muffle` — the whole mix, on any cue; `strength` and
 * `pitch` (0.5 nominal) — the swing creak; `volume` — the stinger; `depth` —
 * how deep `silence` ducks the mix. `volume` of the monitor's lone hit is
 * not applied: the beep has a level of its own.
 */

/** Breathing rates `rate` 0…1 spans, breaths a minute. */
export const VENTILATOR_RATE = { min: 8, max: 28 } as const;
export const BREATH_RATE = { min: 8, max: 24 } as const;
/** A one-shot sound reached this late (a hidden tab, a seek) is skipped, not played. */
export const STALE_HIT = 0.25;

const isSoundId = (sound: string): sound is SoundId => (SOUNDS as readonly string[]).includes(sound);

function paramEvents(sound: SoundId, params: Readonly<Record<string, number>>): SoundEvent[] {
  const events: SoundEvent[] = [];
  const { tempo, rate } = params;
  if (sound === 'monitor' && tempo !== undefined) events.push({ type: 'monitor.intensity', value: clamp01(tempo) });
  if (sound === 'ventilator' && rate !== undefined)
    events.push({ type: 'ventilator.rate', breathsPerMinute: lerp(VENTILATOR_RATE.min, VENTILATOR_RATE.max, clamp01(rate)) });
  if (sound === 'breath' && rate !== undefined)
    events.push({ type: 'breath.rate', breathsPerMinute: lerp(BREATH_RATE.min, BREATH_RATE.max, clamp01(rate)) });
  if (sound === 'vacuum') {
    if (params.turbine !== undefined) events.push({ type: 'vacuum.turbine', value: clamp01(params.turbine) });
    if (params.volume !== undefined) events.push({ type: 'vacuum.volume', value: clamp01(params.volume) });
  }
  return events;
}

/** Engine events for one cue. */
export function cueEvents(cue: SoundCue, settings: PlayerSettings): SoundEvent[] {
  const params = cue.params ?? {};
  const events: SoundEvent[] = [];
  const { sound, action } = cue;

  if (isSoundId(sound)) {
    // Parameters first, so a sound starts already in its new state.
    if (action !== 'stop') events.push(...paramEvents(sound, params));
    if ((action === 'start' || action === 'set') && sound !== 'vacuum' && params.volume !== undefined)
      events.push({ type: 'sound.volume', sound, value: clamp01(params.volume) });
    if (action === 'start') events.push({ type: 'sound.start', sound });
    else if (action === 'stop') events.push({ type: 'sound.stop', sound });
    else if (action === 'hit' && sound === 'monitor') events.push({ type: 'monitor.beep' });
  } else if (sound === 'swing_creak') {
    if (action === 'hit')
      events.push({
        type: 'swing.creak',
        strength: clamp01(params.strength ?? params.volume ?? 0.7),
        // 0.5 is the nominal pitch; the ends are half an octave down and up.
        pitch: 2 ** (clamp01(params.pitch ?? 0.5) - 0.5),
      });
  } else if (sound === 'stinger') {
    // D-045: "без вспышек" drops the scare's sound hits entirely.
    if (!settings.noFlash && (action === 'hit' || action === 'start'))
      events.push({ type: 'stinger.hit', strength: clamp01(params.strength ?? params.volume ?? 1) });
  } else if (sound === 'fall_wind') {
    // The wind of a fall (#137): rises from the start, stops dead at the cut.
    if (action === 'start') events.push({ type: 'wind.start' });
    else if (action === 'stop') events.push({ type: 'wind.stop' });
  } else if (sound === 'silence') {
    // Silence is the mix falling away (a dread before the scare); stopping it brings the mix back.
    events.push({ type: 'master.volume', value: action === 'stop' ? 1 : 1 - clamp01(params.depth ?? 1) });
  }

  if (params.muffle !== undefined) events.push({ type: 'master.muffle', value: clamp01(params.muffle) });
  return events;
}

/** True for cues that only make sense at their moment (played late they would be wrong). */
export function isHit(cue: SoundCue): boolean {
  return cue.action === 'hit' || (cue.sound === 'stinger' && cue.action === 'start');
}

/** Cues sorted stably by time. */
export function sortCues(cues: readonly SoundCue[]): SoundCue[] {
  return cues
    .map((cue, order) => ({ cue, order }))
    .sort((a, b) => a.cue.at - b.cue.at || a.order - b.order)
    .map(({ cue }) => cue);
}

/**
 * Cues to fire when the clock moves from `from` to `to` (`[from, to)`, or
 * `[from, to]` when `includeEnd` is true; cues sorted by time). Hits reached
 * more than `STALE_HIT` late are dropped; state cues (start, stop, set) always
 * apply, so after a stall or a seek the mix is what the film expects.
 */
export function dueCues(cues: readonly SoundCue[], from: number, to: number, includeEnd = false): SoundCue[] {
  const due: SoundCue[] = [];
  for (const cue of cues) {
    if (includeEnd ? cue.at > to : cue.at >= to) break;
    if (cue.at < from) continue;
    if (isHit(cue) && to - cue.at > STALE_HIT) continue;
    due.push(cue);
  }
  return due;
}
