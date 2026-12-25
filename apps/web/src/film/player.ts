import type { DreamFilm, LibraryManifest, Shot, SoundCue } from '@dream/core';
import type { AudioEngine } from '../audio';
import { AssetCache, type LoadedAsset } from './assets';
import { audioClock, performanceClock, type PlayerClock } from './clock';
import { frameAt, type FrameState } from './frame';
import { assetWindow, clipPlayback, clipStart, clipTime } from './preload';
import { FilmRenderer } from './renderer';
import { cueEvents, dueCues, expandCues } from './sound';
import { planFilm, shotAt, type FilmPlan, type PlayerSettings } from './timeline';

/**
 * Plays a `DreamFilm` (D-022, D-024): pictures from the library through the
 * film look, cuts and scares on the canvas, sound cues into the audio engine,
 * all on one clock. It has no controls: load, play, and it ends by itself.
 *
 *   const player = new FilmPlayer({ canvas, library, root: '/library/' });
 *   await player.load(film);
 *   await player.play({ audio });   // resolves when the film is over
 *   player.dispose();
 */

export interface FilmPlayerOptions {
  canvas: HTMLCanvasElement;
  library: LibraryManifest;
  /** URL of the library directory (where `library.json` lives). */
  root: string;
  /** Defaults to flashes allowed. */
  settings?: PlayerSettings;
}

export interface PlayOptions {
  /**
   * The engine sound cues go to; its (already unlocked) context also becomes
   * the player clock. Without one the film plays silent on `performance.now`.
   */
  audio?: AudioEngine | null;
  /** Start this many seconds into the film (sound state is caught up, past one-shots are skipped). */
  from?: number;
}

export interface PlayerStats {
  /** Frames per second, smoothed. */
  fps: number;
  /** Shot on screen, or -1. */
  shot: number;
  /** Film time, seconds. */
  time: number;
  /** The shot's asset was not ready in time (a black frame was shown). */
  misses: number;
}

/** Shots preloaded before playback starts. */
const START_READY = 2;

/** The first shot's asset did not load, so the film cannot start (#81). */
export class FilmAssetError extends Error {
  constructor(readonly assetId: string) {
    super(`The first shot's asset "${assetId}" did not load`);
    this.name = 'FilmAssetError';
  }
}

export class FilmPlayer {
  readonly renderer: FilmRenderer;
  /** "Без вспышек" and friends; takes effect on the next `play` or `hold`. */
  settings: PlayerSettings;
  readonly stats: PlayerStats = { fps: 0, shot: -1, time: 0, misses: 0 };
  /** Called after every drawn frame (bench overlays). */
  onFrame: ((frame: FrameState | null) => void) | null = null;

  private readonly assets: AssetCache;
  private film: DreamFilm | null = null;
  private plan: FilmPlan = { cuts: [], scareFlash: [] };
  private cues: SoundCue[] = [];
  private audio: AudioEngine | null = null;
  private clock: PlayerClock = performanceClock();
  private origin = 0;
  /** Film time sound cues have been fired up to. */
  private cueTime = 0;
  private heldAt: number | null = null;
  /** Film time the playback is paused at, or null. */
  private pausedAt: number | null = null;
  private windowShot = -1;
  /** The last shot that waited for its file, so it counts as one miss. */
  private missedShot = -1;
  private activeVideo: HTMLVideoElement | null = null;
  /** Clips already sought to the start of an upcoming shot, by that shot's index. */
  private readonly cued = new WeakMap<HTMLVideoElement, number>();
  private lastFrameMs = 0;
  private finish: (() => void) | null = null;
  private fail: ((error: unknown) => void) | null = null;

  constructor(options: FilmPlayerOptions) {
    this.settings = options.settings ?? { noFlash: false };
    this.renderer = new FilmRenderer(options.canvas);
    this.assets = new AssetCache(options.library, options.root, (texture) => this.renderer.prepare(texture));
  }

  get duration(): number {
    return this.film?.duration ?? 0;
  }

  /** Film time now, seconds. */
  get time(): number {
    if (this.heldAt !== null) return this.heldAt;
    if (this.pausedAt !== null) return this.pausedAt;
    return this.clock.now() - this.origin;
  }

  /**
   * Sets the film and waits for the asset of its first shot (from `from`).
   * Rejects with `FilmAssetError` when the first shot's asset cannot be
   * loaded: a film that would open on a black screen does not start (#81).
   * The rest of the opening window keeps warming in the background — the film
   * does not stand on the loading screen for a second picture (#176); a shot
   * whose file is still on its way plays black until it arrives.
   */
  async load(film: DreamFilm, from = 0): Promise<void> {
    this.stop();
    this.film = film;
    this.cues = expandCues(film.sounds, film.duration);
    const first = shotAt(film.shots, from)?.index ?? 0;
    this.windowShot = first;
    const ids = assetWindow(film.shots, first);
    this.assets.keep(ids);
    const ready = assetWindow(film.shots, first, START_READY - 1, 0);
    const firstId = ready[0];
    if (firstId === undefined) return;
    if ((await this.assets.request(firstId)) === null) throw new FilmAssetError(firstId);
    for (const id of ready.slice(1)) void this.assets.request(id);
  }

  /** Plays the loaded film; resolves when it is over (or stopped). */
  play(options: PlayOptions = {}): Promise<void> {
    const film = this.film;
    if (!film) return Promise.reject(new Error('FilmPlayer.play: no film loaded'));
    this.stop();
    this.plan = planFilm(film.shots, this.settings);
    this.audio = options.audio ?? null;
    const context = this.audio?.context;
    this.clock = typeof AudioContext !== 'undefined' && context instanceof AudioContext ? audioClock(context) : performanceClock();
    const from = Math.max(0, Math.min(options.from ?? 0, film.duration));
    this.origin = this.clock.now() - from;
    this.heldAt = null;
    // Catch the sound up to `from`: state cues apply, stale one-shots are skipped.
    this.cueTime = from > 0 ? -Infinity : 0;
    const ended = new Promise<void>((resolve, reject) => {
      this.finish = resolve;
      this.fail = reject;
    });
    this.renderer.renderer.setAnimationLoop(() => this.tick());
    return ended;
  }

  /** Shows one moment of the film, frozen, without sound (benches, screenshots). */
  hold(time: number): void {
    if (!this.film) return;
    this.stop();
    this.plan = planFilm(this.film.shots, this.settings);
    this.heldAt = Math.max(0, Math.min(time, this.film.duration));
    this.renderer.renderer.setAnimationLoop(() => this.tick());
  }

  /** True between `pause` and `resume`. */
  get paused(): boolean {
    return this.pausedAt !== null;
  }

  /**
   * Freezes a playing film on its frame; `play` stays pending. The sound is
   * the caller's: suspend the audio context alongside (D-027).
   */
  pause(): void {
    if (!this.film || !this.finish || this.pausedAt !== null) return;
    this.pausedAt = Math.max(0, Math.min(this.time, this.film.duration));
    this.renderer.renderer.setAnimationLoop(null);
    this.activeVideo?.pause();
    this.lastFrameMs = 0;
  }

  /** Goes on from where `pause` froze the film. */
  resume(): void {
    if (this.pausedAt === null) return;
    this.origin = this.clock.now() - this.pausedAt;
    this.pausedAt = null;
    this.renderer.renderer.setAnimationLoop(() => this.tick());
  }

  /** Stops the picture (the last frame stays) and resolves `play`. The audio engine is left as it is. */
  stop(): void {
    this.pausedAt = null;
    this.renderer.renderer.setAnimationLoop(null);
    this.activeVideo?.pause();
    this.activeVideo = null;
    this.finish?.();
    this.finish = null;
    this.fail = null;
  }

  dispose(): void {
    this.stop();
    this.assets.dispose();
    this.renderer.dispose();
  }

  /**
   * One frame. An error thrown in it would otherwise leave the animation loop
   * to throw on every frame while `play` never settles: it stops the picture
   * and rejects `play` instead (#81).
   */
  private tick(): void {
    try {
      this.frame();
    } catch (error) {
      const fail = this.fail;
      this.finish = null;
      this.stop();
      if (fail) fail(error);
      else throw error;
    }
  }

  private frame(): void {
    const film = this.film;
    if (!film) return;
    const nowMs = performance.now();
    if (this.lastFrameMs > 0) {
      const dt = Math.max(1, nowMs - this.lastFrameMs);
      this.stats.fps = this.stats.fps === 0 ? 1000 / dt : this.stats.fps * 0.95 + (1000 / dt) * 0.05;
    }
    this.lastFrameMs = nowMs;

    const held = this.heldAt !== null;
    const time = Math.min(this.time, film.duration);
    if (!held) this.fireCues(time);

    const at = shotAt(film.shots, time);
    if (at && at.index !== this.windowShot) {
      this.windowShot = at.index;
      this.assets.keep(assetWindow(film.shots, at.index));
    }
    const loaded = at ? this.assets.get(at.shot.assetId) : undefined;
    if (at && !loaded && time < film.duration) {
      // One miss per shot that had to wait, not one per frame of waiting (#81).
      if (this.missedShot !== at.index) this.stats.misses++;
      this.missedShot = at.index;
      // The shot is black while its file is missing; ask again (the cache paces the retries).
      void this.assets.request(at.shot.assetId);
    }
    this.syncVideo(loaded, at?.local ?? 0, at?.shot, held);
    if (at) this.cueNextClip(film.shots[at.index + 1]);

    const frame = frameAt(
      film,
      this.plan,
      time,
      this.renderer.aspect,
      loaded ? { aspect: loaded.aspect, depth: loaded.depth !== null } : null,
      this.settings,
    );
    this.renderer.render(frame, loaded?.texture ?? null, loaded?.depth ?? null);
    this.stats.shot = at?.index ?? -1;
    this.stats.time = time;
    this.onFrame?.(frame);

    if (!held && time >= film.duration) this.stop();
  }

  private fireCues(time: number): void {
    const audio = this.audio;
    // Cues go out early by the output latency, so they are heard on their frame.
    const lead = this.clock.latency();
    const to = time + lead;
    if (audio) {
      for (const cue of dueCues(this.cues, this.cueTime, to)) {
        for (const event of cueEvents(cue, this.settings)) audio.handle(event);
      }
    }
    this.cueTime = Math.max(this.cueTime, to);
  }

  /** Plays the clip of the shot on screen in step with the film clock; pauses any other. */
  private syncVideo(loaded: LoadedAsset | undefined, local: number, shot: Shot | undefined, held: boolean): void {
    const video = loaded?.video ?? null;
    if (video !== this.activeVideo) {
      this.activeVideo?.pause();
      this.activeVideo = video;
    }
    if (!video || !loaded || !shot) return;
    const clipDuration = videoDuration(video, loaded);
    const from = clipStart(shot.clipFrom, shot.duration, clipDuration);
    const playback = clipPlayback(shot.duration, clipDuration - from);
    const expected = clipTime(local, clipDuration, playback, from);
    video.loop = playback.loop;
    if (video.playbackRate !== playback.rate) video.playbackRate = playback.rate;
    if (held) {
      if (!video.paused) video.pause();
      if (Math.abs(video.currentTime - expected) > 0.05 && !video.seeking) video.currentTime = expected;
      return;
    }
    let drift = video.currentTime - expected;
    if (playback.loop && clipDuration > 0) drift = ((drift + clipDuration * 1.5) % clipDuration) - clipDuration / 2;
    if (Math.abs(drift) > 0.3 && !video.seeking) video.currentTime = expected;
    if (video.paused) void video.play().catch(() => {});
  }

  /** Seeks the clip of the next shot to where that shot starts in it, so the cut lands on the right frame (#141). */
  private cueNextClip(next: Shot | undefined): void {
    if (!next) return;
    const loaded = this.assets.get(next.assetId);
    const video = loaded?.video ?? null;
    if (!video || !loaded || video === this.activeVideo || video.seeking) return;
    const from = clipStart(next.clipFrom, next.duration, videoDuration(video, loaded));
    // Once per shot: a browser that lands the seek a little off is not asked again every frame.
    if (this.cued.get(video) === next.index) return;
    this.cued.set(video, next.index);
    if (Math.abs(video.currentTime - from) > 0.05) video.currentTime = from;
  }
}

function videoDuration(video: HTMLVideoElement, loaded: LoadedAsset): number {
  return Number.isFinite(video.duration) && video.duration > 0 ? video.duration : (loaded.asset.duration ?? 0);
}
