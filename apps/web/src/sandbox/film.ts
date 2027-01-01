import { generateFilm, parseSeed, type DreamFilm, type DreamLength, type DreamSeed, type LibraryManifest } from '@dream/core';
// The core's test library: real ids and tags for `&library=fixture` (or when `/library/` is unavailable).
import { TEST_LIBRARY } from '../../../../packages/dream-core/src/film/test-library';
import { createAudioEngine, unlockAudio, type AudioEngine } from '../audio';
import { FLASH_WARNING, NO_FLASH_LABEL } from '../dream/lines';
import { fetchLibrary, FilmPlayer, type FrameState } from '../film';
import { devLibrary } from '../film/dev-library';
import { fixtureFilm } from '../film/fixture';
import { showSandboxError } from './error';
import './film.css';

/**
 * `?sandbox=film&seed=…&length=short|long` — the dream-film player on its
 * own, without the falling-asleep screen. «Уснуть» unlocks sound (D-010) and
 * plays the film cut by `generateFilm` over the project library
 * (`/library/library.json`), falling back to the core's test library pointed
 * at the lightweight frames in `/film-fixture/` if loading fails.
 *
 * Bench parameters: `&t=12.5` starts there; `&hold=1` freezes that moment
 * silently (screenshots); `&autoplay=1` plays at once without sound;
 * `&noflash=1` ticks «без вспышек»; `&hud=1` shows time, shot and FPS;
 * `&library=fixture` ignores `/library/`; `&film=fixture` plays the hand-cut
 * debug film (`film/fixture.ts`: every kind of cut on a fixed schedule, a scare at 26.8 s).
 */

const DEFAULT_SEED = 'DREAM-8F72-A19C-37B2';
const LIBRARY_ROOT = `${import.meta.env.BASE_URL}library/`;
const FIXTURE_ROOT = `${import.meta.env.BASE_URL}film-fixture/`;

interface BenchParams {
  seed: DreamSeed;
  length: DreamLength;
  from: number;
  hold: boolean;
  autoplay: boolean;
  noFlash: boolean;
  hud: boolean;
  fixtureLibrary: boolean;
  fixtureFilm: boolean;
}

function benchParams(search: string): BenchParams {
  const params = new URLSearchParams(search);
  const flag = (name: string) => ['1', 'true', 'yes'].includes(params.get(name) ?? '');
  const from = Number(params.get('t'));
  return {
    seed: parseSeed(params.get('seed') ?? '') ?? (DEFAULT_SEED as DreamSeed),
    length: params.get('length') === 'long' ? 'long' : 'short',
    from: Number.isFinite(from) && from > 0 ? from : 0,
    hold: flag('hold'),
    autoplay: flag('autoplay'),
    noFlash: flag('noflash'),
    hud: flag('hud'),
    fixtureLibrary: params.get('library') === 'fixture',
    fixtureFilm: params.get('film') === 'fixture',
  };
}

/** The project library when it exists; otherwise the dev frames, as is or behind the core's test library. */
async function openLibrary(bench: BenchParams): Promise<{ manifest: LibraryManifest; root: string }> {
  if (!bench.fixtureLibrary) {
    try {
      return { manifest: await fetchLibrary(LIBRARY_ROOT), root: LIBRARY_ROOT };
    } catch {
      // Project library unavailable: fall back to the lightweight fixture frames.
    }
  }
  const frames = await fetchLibrary(FIXTURE_ROOT);
  return { manifest: bench.fixtureFilm ? frames : devLibrary(TEST_LIBRARY, frames), root: FIXTURE_ROOT };
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function hudLine(film: DreamFilm, frame: FrameState | null, player: FilmPlayer, root: string): string {
  if (!frame) return '';
  const { shot } = frame;
  return [
    `${frame.time.toFixed(2)} / ${film.duration.toFixed(1)} с`,
    `шот ${shot.index + 1}/${film.shots.length} ${shot.assetId}`,
    `${shot.camera.kind}${shot.scare ? ' · СКРИМЕР' : ''} → ${shot.cutOut}`,
    `${player.stats.fps.toFixed(0)} fps · промахов ${player.stats.misses}`,
    root,
  ].join('\n');
}

export async function startFilmSandbox(canvas: HTMLCanvasElement): Promise<void> {
  const bench = benchParams(window.location.search);
  const { manifest, root } = await openLibrary(bench);
  const film = bench.fixtureFilm
    ? fixtureFilm(bench.seed, bench.length, manifest)
    : generateFilm(bench.seed, bench.length, manifest);
  const player = new FilmPlayer({ canvas, library: manifest, root, settings: { noFlash: bench.noFlash } });
  (window as unknown as { __film?: unknown }).__film = { player, film };

  if (bench.hud) {
    const hud = el('pre', 'film-hud');
    document.body.append(hud);
    player.onFrame = (frame) => (hud.textContent = hudLine(film, frame, player, root));
  }

  let audio: AudioEngine | null = null;
  let context: AudioContext | null = null;
  // Pause the picture synchronously, even if the audio clock takes time to stop.
  const play = async () => {
    let transition = 0;
    let resumeFailure: { error: unknown } | undefined;
    const visibility = () => {
      const current = ++transition;
      if (document.hidden) {
        player.pause();
        void context?.suspend().catch((error: unknown) => console.warn('Audio pause failed', error));
        return;
      }
      void (context?.resume() ?? Promise.resolve())
        .then(() => {
          if (current === transition && !document.hidden) player.resume();
        })
        .catch((error: unknown) => {
          if (current !== transition) return;
          // stop() resolves playback even on failure. Keep watch() on its error path.
          resumeFailure = { error };
          player.stop();
        });
    };
    const ended = player.play({ audio, from: bench.from });
    document.addEventListener('visibilitychange', visibility);
    if (document.hidden) visibility();
    try {
      await ended;
      if (resumeFailure) throw resumeFailure.error;
    } finally {
      transition++;
      document.removeEventListener('visibilitychange', visibility);
    }
  };

  await player.load(film, bench.from);
  if (bench.hold) {
    player.hold(bench.from);
    return;
  }
  if (bench.autoplay) {
    void play().catch((error: unknown) => showSandboxError(error));
    return;
  }

  // The gate: warning (D-009, D-045), «без вспышек», and the click that unlocks sound (D-010).
  // The warning and the switch text are the main app's (dream/lines), so both say the same thing.
  const gate = el('div', 'film-gate');
  const title = el('h1', '', '37,2 °C');
  const warning = el('p', 'film-gate-warning', FLASH_WARNING);
  const noFlash = document.createElement('input');
  noFlash.type = 'checkbox';
  noFlash.checked = bench.noFlash;
  const noFlashLabel = el('label', 'film-gate-option');
  noFlashLabel.append(noFlash, el('span', '', NO_FLASH_LABEL));
  const sleep = el('button', 'film-gate-sleep', 'Уснуть');
  sleep.type = 'button';
  let replay = false;
  const meta = el('p', 'film-gate-meta', `${film.seed} · ${film.length === 'short' ? '37 с' : `${Math.round(film.duration)} с`}`);
  gate.append(title, warning, noFlashLabel, sleep, meta);
  document.body.append(gate);

  const watch = async () => {
    // The previous run left the cache at the end of the film.
    if (replay) await player.load(film, bench.from);
    gate.hidden = true;
    player.settings = { noFlash: noFlash.checked };
    audio?.dispose();
    audio = context ? createAudioEngine(context, { seed: film.seed }) : null;
    let finished = false;
    try {
      await play();
      finished = true;
    } finally {
      audio?.dispose(finished ? 2 : 0.5);
      audio = null;
    }
    // Awake: the bench offers the same dream again.
    replay = true;
    sleep.disabled = false;
    sleep.textContent = 'Уснуть снова';
    title.textContent = 'Ничего страшного. Просто приснилось.';
    gate.hidden = false;
  };
  sleep.addEventListener('click', () => {
    if (sleep.disabled) return;
    sleep.disabled = true;
    // Unlocked right inside the click: browsers start audio only from a gesture.
    void unlockAudio(context ?? undefined)
      .then((ctx) => (context = ctx))
      .catch((error: unknown) => console.warn('Sound is not available; the film plays silent', error))
      .finally(() => {
        void watch().catch((error: unknown) => {
          gate.hidden = true;
          showSandboxError(error);
        });
      });
  });
}
