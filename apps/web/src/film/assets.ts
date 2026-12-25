import type { LibraryAsset, LibraryManifest } from '@dream/core';
import * as THREE from 'three';
import { RetryingLoads } from './loads';
import { assetIndex, assetUrl } from './preload';

/**
 * Library assets on the GPU: stills with their depth maps and clips as video
 * textures. Loads are deduplicated; the player asks for a window of upcoming
 * shots (`assetWindow`) and releases the rest, so cuts never wait for a file.
 *
 * Two waits, two promises (#176). `IMAGE_WAIT_MS` is how long a caller agrees to
 * stand still for a picture; when it runs out the request answers "not yet" and the
 * download keeps going, so a slow file arrives late instead of never. Only a
 * connection that stopped answering at all is cut off, by the hard cap
 * `IMAGE_TIMEOUT_MS`. A load the window no longer wants, or a cache that is
 * disposed, is aborted too: nothing keeps fetching in the background.
 */

export interface LoadedAsset {
  asset: LibraryAsset;
  texture: THREE.Texture;
  depth: THREE.Texture | null;
  /** Clips only. */
  video: HTMLVideoElement | null;
  /** Width / height. */
  aspect: number;
}

/** A clip is usable once it can show its first frame; give up on it after this long. */
const CLIP_TIMEOUT_MS = 15_000;

/** How long a caller waits for a picture before the film goes on without it; #176. */
export const IMAGE_WAIT_MS = 15_000;

/** How long one download of a picture may take before it is cut off; #176. */
export const IMAGE_TIMEOUT_MS = 60_000;

/** A depth map is optional: one that is slower than this leaves its shot flat. */
export const DEPTH_TIMEOUT_MS = 5_000;

/** Loads and decodes one image from the library; the seam tests replace. */
export type ImageLoader = (url: string, signal?: AbortSignal) => Promise<HTMLImageElement>;

/** Loads one video clip from the library until its first frame is ready; the seam tests replace. */
export type VideoLoader = (url: string, signal?: AbortSignal) => Promise<HTMLVideoElement>;

function abortReason(signal: AbortSignal, message: string): unknown {
  return signal.reason ?? new Error(message);
}

async function loadImage(url: string, signal?: AbortSignal): Promise<HTMLImageElement> {
  if (signal?.aborted) throw abortReason(signal, `Image load aborted: ${url}`);

  const image = new Image();
  image.decoding = 'async';
  image.crossOrigin = 'anonymous';
  image.src = url;

  if (!signal) {
    await image.decode();
    return image;
  }

  const abortSignal = signal;
  return new Promise<HTMLImageElement>((resolve, reject) => {
    let done = false;
    function settle(end: () => void): void {
      if (done) return;
      done = true;
      abortSignal.removeEventListener('abort', onAbort);
      end();
    }
    function onAbort(): void {
      // Resetting src tells the browser to drop the request and the pending decode job.
      image.src = '';
      settle(() => reject(abortReason(abortSignal, `Image load aborted: ${url}`)));
    }
    abortSignal.addEventListener('abort', onAbort, { once: true });
    image.decode().then(
      () => settle(() => resolve(image)),
      (error: unknown) => settle(() => reject(error)),
    );
  });
}

/**
 * `load`, but answered by `ms` at the latest: a request that stays open — no data,
 * no error — must not hold the whole dream behind it (#176). An answer that arrives
 * after the deadline is ignored, and `ms` is only ever a last resort: the deadline
 * timer is cleared as soon as the load settles, including when `load` throws at once.
 * When `parent` aborts first, the loader is told to stop and the attempt fails with
 * the reason the caller gave it.
 */
function withTimeout<T>(
  load: (signal: AbortSignal) => Promise<T>,
  ms: number,
  message: string,
  parent?: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const controller = new AbortController();
    let settled = false;

    function finish(end: () => void): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      parent?.removeEventListener('abort', onParentAbort);
      controller.signal.removeEventListener('abort', onAbort);
      end();
    }
    function onAbort(): void {
      finish(() => reject(abortReason(controller.signal, message)));
    }
    function onParentAbort(): void {
      controller.abort(parent?.reason);
    }

    if (parent?.aborted) {
      reject(abortReason(parent, message));
      return;
    }

    const timer = setTimeout(() => controller.abort(new Error(message)), ms);
    parent?.addEventListener('abort', onParentAbort, { once: true });
    controller.signal.addEventListener('abort', onAbort, { once: true });

    try {
      load(controller.signal).then(
        (value) => finish(() => resolve(value)),
        (error: unknown) => finish(() => reject(error)),
      );
    } catch (error) {
      // A loader that throws before it can be told anything still has no deadline to wait out.
      finish(() => reject(error));
    }
  });
}

/** Answers `WAITED_OUT` when `ms` passes first; the awaited load is left running. */
const WAITED_OUT = Symbol('waited out');

function raceWithWait<T>(loading: Promise<T>, ms: number): Promise<T | typeof WAITED_OUT> {
  return new Promise<T | typeof WAITED_OUT>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(
      () => {
        settled = true;
        resolve(WAITED_OUT);
      },
      ms,
    );
    loading.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function imageTexture(image: HTMLImageElement): THREE.Texture {
  const texture = new THREE.Texture(image);
  texture.minFilter = THREE.LinearFilter;
  texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.wrapS = texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.needsUpdate = true;
  return texture;
}

export async function loadVideo(url: string, signal?: AbortSignal): Promise<HTMLVideoElement> {
  if (signal?.aborted) throw abortReason(signal, `Clip load aborted: ${url}`);

  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.setAttribute('playsinline', '');
  video.crossOrigin = 'anonymous';
  video.preload = 'auto';
  video.src = url;
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      video.removeEventListener('loadeddata', ok);
      video.removeEventListener('error', fail);
      signal?.removeEventListener('abort', onAbort);
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const failWith = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      // A clip that failed or was aborted stops loading too: no element is left fetching in the background.
      unloadVideo(video);
      reject(error);
    };
    const ok = () => succeed();
    const fail = () => failWith(new Error(`Clip failed to load: ${url}`));
    const onAbort = () => failWith(abortReason(signal!, `Clip load aborted: ${url}`));
    const timer = setTimeout(() => failWith(new Error(`Clip timed out: ${url}`)), CLIP_TIMEOUT_MS);
    if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA) succeed();
    else {
      signal?.addEventListener('abort', onAbort, { once: true });
      video.addEventListener('loadeddata', ok);
      video.addEventListener('error', fail);
      video.load();
    }
  });
  return video;
}

export class AssetCache {
  private readonly index: Map<string, LibraryAsset>;
  private readonly loading: RetryingLoads<LoadedAsset>;
  private readonly ready = new Map<string, LoadedAsset>();
  /** One controller per load on its way, so the window can call it back. */
  private readonly active = new Map<string, AbortController>();
  private disposed = false;

  /**
   * `root` is the URL of the library directory; `prepare` uploads a fresh
   * texture to the GPU ahead of its cut.
   */
  constructor(
    manifest: LibraryManifest,
    private readonly root: string,
    private readonly prepare: (texture: THREE.Texture) => void = () => {},
    private readonly imageLoader: ImageLoader = loadImage,
    private readonly videoLoader: VideoLoader = loadVideo,
  ) {
    this.index = assetIndex(manifest);
    this.loading = new RetryingLoads((id) => this.load(id), {
      onError: (id, error) => {
        // An asset the window called back is not a failure and is not worth a warning.
        if (!this.disposed && !(error instanceof ReleasedWhileLoading)) {
          console.warn(`Film asset "${id}" is not available (yet)`, error);
        }
      },
    });
  }

  /** The asset if it is loaded; never waits. */
  get(id: string): LoadedAsset | undefined {
    return this.ready.get(id);
  }

  /**
   * Loads an asset (once); resolves to null when it cannot be loaded. A failed
   * asset is tried again when it is asked for after `LOAD_RETRY_MS` (#81).
   *
   * The answer comes by `IMAGE_WAIT_MS` at the latest, which is what keeps the start
   * of the film from standing behind an open request (#176). Waiting is not giving
   * up: a picture that is merely slow keeps downloading and shows up in `get` when
   * it lands.
   */
  async request(id: string): Promise<LoadedAsset | null> {
    if (this.disposed) return null;
    const cached = this.ready.get(id);
    if (cached) return cached;
    const outcome = await raceWithWait(this.loading.request(id), IMAGE_WAIT_MS);
    return outcome === WAITED_OUT ? null : outcome;
  }

  /**
   * Ensures `id` is loading in the background without waiting for it and
   * without creating a wait timer (used on every frame while a shot is
   * missing and by `keep`).
   */
  warm(id: string): void {
    if (this.disposed || this.ready.has(id)) return;
    void this.loading.request(id);
  }

  /**
   * Keeps `ids` loaded, warming the missing ones in the background, and releases
   * everything else; a load the window no longer wants is called back at once —
   * its request stops, its download is aborted, its textures are freed.
   */
  keep(ids: readonly string[]): void {
    if (this.disposed) return;
    // Warming never waits: the window is filled ahead of the cuts, and a picture
    // that arrives late is simply there when the next scene asks for it.
    for (const id of ids) this.warm(id);
    for (const [id, loaded] of this.ready) {
      if (ids.includes(id)) continue;
      this.release(loaded);
      this.ready.delete(id);
    }
    for (const id of this.loading.ids()) {
      if (ids.includes(id)) continue;
      this.cancel(id);
      this.loading.forget(id);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const [id, controller] of this.active) controller.abort(new ReleasedWhileLoading(id));
    this.active.clear();
    for (const loaded of this.ready.values()) this.release(loaded);
    this.ready.clear();
    this.loading.clear();
  }

  private async load(id: string): Promise<LoadedAsset> {
    if (this.disposed) throw new ReleasedWhileLoading(id);
    const asset = this.index.get(id);
    if (!asset) throw new Error(`No asset "${id}" in the library`);

    const controller = new AbortController();
    this.active.set(id, controller);

    try {
      let loaded: LoadedAsset;
      if (asset.kind === 'clip') {
        const video = await this.videoLoader(assetUrl(this.root, asset.file), controller.signal);
        if (this.isStale(id, controller)) {
          unloadVideo(video);
          throw new ReleasedWhileLoading(id);
        }
        const texture = new THREE.VideoTexture(video);
        texture.minFilter = THREE.LinearFilter;
        texture.magFilter = THREE.LinearFilter;
        texture.generateMipmaps = false;
        const aspect = video.videoWidth > 0 ? video.videoWidth / video.videoHeight : asset.width / asset.height;
        // A moving picture has no single depth map: clips play flat.
        loaded = { asset, texture, depth: null, video, aspect };
      } else {
        const file = assetUrl(this.root, asset.file);
        const depthFile = asset.depth ? assetUrl(this.root, asset.depth) : undefined;
        const [image, depthImage] = await Promise.all([
          withTimeout((signal) => this.imageLoader(file, signal), IMAGE_TIMEOUT_MS, `Image timed out: ${file}`, controller.signal),
          depthFile === undefined
            ? Promise.resolve(null)
            : withTimeout(
                (signal) => this.imageLoader(depthFile, signal),
                DEPTH_TIMEOUT_MS,
                `Depth map timed out: ${depthFile}`,
                controller.signal,
              ).catch((error: unknown) => {
                // A called-back attempt is not a missing depth map; a dropped shot plays flat quietly.
                if (!(error instanceof ReleasedWhileLoading)) {
                  console.warn(`Depth map of "${id}" is not available; the shot plays flat`, error);
                }
                return null;
              }),
        ]).catch((error: unknown) => {
          // When one half of a still fails, the other is not left waiting out its deadline.
          controller.abort(error instanceof ReleasedWhileLoading ? error : new ReleasedWhileLoading(id));
          throw error;
        });
        if (this.isStale(id, controller)) {
          throw new ReleasedWhileLoading(id);
        }
        const texture = imageTexture(image);
        const depth = depthImage ? imageTexture(depthImage) : null;
        // A decoded image that reports no size still has the size the manifest promised.
        const aspect =
          image.naturalWidth > 0 && image.naturalHeight > 0 ? image.naturalWidth / image.naturalHeight : asset.width / asset.height;
        loaded = { asset, texture, depth, video: null, aspect };
      }

      if (this.isStale(id, controller)) {
        this.release(loaded);
        throw new ReleasedWhileLoading(id);
      }
      try {
        this.prepare(loaded.texture);
        if (loaded.depth) this.prepare(loaded.depth);
      } catch (error) {
        this.release(loaded);
        throw error;
      }
      const previous = this.ready.get(id);
      if (previous && previous !== loaded) this.release(previous);
      this.ready.set(id, loaded);
      return loaded;
    } catch (error: unknown) {
      if (this.isStale(id, controller)) {
        throw error instanceof ReleasedWhileLoading ? error : new ReleasedWhileLoading(id);
      }
      throw error;
    } finally {
      if (this.active.get(id) === controller) this.active.delete(id);
    }
  }

  private isStale(id: string, controller: AbortController): boolean {
    return this.disposed || this.active.get(id) !== controller || !this.loading.has(id);
  }

  private cancel(id: string): void {
    const controller = this.active.get(id);
    if (!controller) return;
    this.active.delete(id);
    controller.abort(new ReleasedWhileLoading(id));
  }

  private release(loaded: LoadedAsset): void {
    loaded.texture.dispose();
    loaded.depth?.dispose();
    if (loaded.video) unloadVideo(loaded.video);
  }
}

/** Thrown when the window dropped the asset (or the cache went away) while it was loading. */
class ReleasedWhileLoading extends Error {
  constructor(id: string) {
    super(`Asset "${id}" was released while loading`);
    this.name = 'ReleasedWhileLoading';
  }
}

function unloadVideo(video: HTMLVideoElement): void {
  video.pause();
  video.removeAttribute('src');
  video.load();
}

/** Fetches `library.json` from a library root. */
export async function fetchLibrary(root: string): Promise<LibraryManifest> {
  const response = await fetch(assetUrl(root, 'library.json'));
  if (!response.ok) throw new Error(`No library at ${root} (${response.status})`);
  const manifest = (await response.json()) as LibraryManifest;
  if (manifest.version !== 1 || !Array.isArray(manifest.assets)) throw new Error(`Unknown library format at ${root}`);
  return manifest;
}
