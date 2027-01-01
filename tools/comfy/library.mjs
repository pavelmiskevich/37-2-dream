/**
 * Accepted results into the library: a still becomes `stills/<id>.webp`
 * (WebP, quality 82, as generate.py), a clip `clips/<id>.mp4` (D-036: H.264
 * CRF 25, faststart, no sound, 1280×720 from the centre of Wan's 1280×704),
 * each with its `library.json` entry. Depth maps of new stills are computed
 * afterwards by `tools/depth`.
 */

import { execFileSync } from 'node:child_process';
import { defaultStillSeed, stillSeed } from './jobs.mjs';

const FFMPEG = process.env.FFMPEG ?? 'ffmpeg';
const FFPROBE = process.env.FFPROBE ?? 'ffprobe';

/** Every library frame is 16:9 at this size (library-manifest.test.ts). */
export const LIBRARY_SIZE = { width: 1280, height: 720 };
const STILL_QUALITY = 82;
const CLIP_CRF = 25;

/** Width, height and duration (seconds; 0 for an image) of a picture or video. */
export function probe(file) {
  const out = execFileSync(FFPROBE, [
    '-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=width,height:format=duration',
    '-of', 'json', file,
  ], { encoding: 'utf8' });
  const info = JSON.parse(out);
  const stream = info.streams?.[0];
  if (!stream) throw new Error(`${file}: no picture in it`);
  const duration = Number(info.format?.duration);
  return { width: stream.width, height: stream.height, duration: Number.isFinite(duration) ? duration : 0 };
}

/** The largest centred 16:9 area of a `width`×`height` frame, even-sized (1280×704 → 1252×704). */
export function crop169(width, height) {
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  if (width * 9 >= height * 16) return { width: even((height * 16) / 9), height: even(height) };
  return { width: even(width), height: even((width * 9) / 16) };
}

function scaleFilter({ width, height }) {
  const area = crop169(width, height);
  return `crop=${area.width}:${area.height},scale=${LIBRARY_SIZE.width}:${LIBRARY_SIZE.height}:flags=lanczos`;
}

/** PNG from ComfyUI → library WebP, 1280×720. */
export function convertStill(src, dst) {
  const size = probe(src);
  execFileSync(FFMPEG, [
    '-v', 'error', '-y', '-i', src,
    ...(size.width === LIBRARY_SIZE.width && size.height === LIBRARY_SIZE.height ? [] : ['-vf', scaleFilter(size)]),
    '-map_metadata', '-1', '-c:v', 'libwebp', '-quality', String(STILL_QUALITY), '-compression_level', '6',
    dst,
  ]);
  return probe(dst);
}

/** Minimum retained footage for a newly accepted clip, in seconds. */
export function checkClipDuration(duration, from = 0) {
  if (!Number.isFinite(duration) || !Number.isFinite(from) || from < 0 || duration < from + 2.5) {
    throw new Error(`A clip must retain at least 2.5 s (duration ${duration} s, cut ${from} s)`);
  }
}

/**
 * MP4 from ComfyUI → library MP4 (D-036). `from` (seconds) cuts the start off:
 * a sudden fall whose jolt comes late begins just before it (#155).
 */
export function convertClip(src, dst, { from = 0 } = {}) {
  const size = probe(src);
  checkClipDuration(size.duration, from);
  execFileSync(FFMPEG, [
    '-v', 'error', '-y', '-i', src,
    ...(from > 0 ? ['-ss', String(from)] : []),
    '-vf', scaleFilter(size),
    '-an', '-map_metadata', '-1', '-c:v', 'libx264', '-crf', String(CLIP_CRF), '-preset', 'slow',
    '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
    dst,
  ]);
  // Seeking and frame rounding can shorten the encoded result.
  const output = probe(dst);
  checkClipDuration(output.duration);
  return output;
}

/** The library entry of an accepted still; tags from the catalog scene. */
export function stillAsset(job, scene, { width, height }) {
  return {
    id: job.id,
    kind: 'still',
    file: `stills/${job.id}.webp`,
    width,
    height,
    tags: {
      location: scene.tags.location,
      motifs: [...scene.tags.motifs],
      people: scene.tags.people,
      mood: scene.tags.mood,
      time: scene.tags.time,
    },
    generation: { model: job.model, license: job.license, prompt: job.prompt, seed: job.seed, source: 'local-desktop' },
  };
}

/**
 * The library entry of an accepted clip; tags from the still it was made from
 * (D-036), with the clip's own tags from the catalog over them (#151).
 */
export function clipAsset(job, still, { width, height, duration }, from = 0) {
  return {
    id: job.id,
    kind: 'clip',
    file: `clips/${job.id}.mp4`,
    width,
    height,
    duration: Math.round(duration * 1000) / 1000,
    tags: { ...structuredClone(still.tags), ...structuredClone(job.tags ?? {}) },
    generation: {
      model: job.model,
      license: job.license,
      prompt: job.prompt,
      seed: job.seed,
      source: `local-desktop, from still ${job.from}${from > 0 ? `, from ${from} s` : ''}`,
    },
  };
}

/** The manifest with `asset` in place of the entry of the same id, or added at the end. */
export function upsertAsset(manifest, asset) {
  const at = manifest.assets.findIndex((a) => a.id === asset.id);
  const assets = [...manifest.assets];
  if (at >= 0) assets[at] = asset;
  else assets.push(asset);
  return { ...manifest, assets };
}

const SEED_FIELD = /"seed":\s*\d+/;

function checkSeed(seed) {
  if (!Number.isSafeInteger(seed) || seed < 0) throw new Error(`Bad seed: ${seed}`);
}

/** Locate the JSON object block `[start, end)` of scene `id` in the catalog text. */
function findSceneBlock(text, id) {
  const at = text.indexOf(`"id": "${id}"`);
  if (at < 0) throw new Error(`No scene "${id}" in the catalog`);
  const start = text.lastIndexOf('{', at);
  if (start < 0) throw new Error(`Malformed catalog around scene "${id}"`);
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return { start, end: i + 1 };
  }
  throw new Error(`Malformed catalog around scene "${id}"`);
}

/** Return scene object text with `"seed": <seed>`, inserting it without re-serializing. */
function withSeedField(block, seed) {
  checkSeed(seed);
  if (SEED_FIELD.test(block)) return block.replace(SEED_FIELD, `"seed": ${seed}`);
  const eol = block.includes('\r\n') ? '\r\n' : '\n';
  if (/^([ \t]*)"(?:style|scene)":/m.test(block)) {
    return block.replace(/^([ \t]*)(?="(?:style|scene)":)/m, `$1"seed": ${seed},${eol}$1`);
  }
  if (/^([ \t]*)"id":\s*"[^"]*",(\r?\n)/m.test(block)) {
    return block.replace(/^([ \t]*)("id":\s*"[^"]*",)(\r?\n)/m, `$1$2$3$1"seed": ${seed},$3`);
  }
  return block.replace(/("id":\s*"[^"]*")/, `$1, "seed": ${seed}`);
}

/**
 * The catalog text with the scene's `"seed"` set to `seed`, everything else
 * untouched (the catalog is hand-formatted, not re-serialized). When a scene
 * omits `"seed"` and `seed` is its computed default, the text is unchanged.
 */
export function setCatalogSeed(text, id, seed) {
  checkSeed(seed);
  const { start, end } = findSceneBlock(text, id);
  const block = text.slice(start, end);
  if (!SEED_FIELD.test(block) && seed === defaultStillSeed(id)) return text;
  return text.slice(0, start) + withSeedField(block, seed) + text.slice(end);
}

/**
 * The catalog text with a variant of scene `id`: the same scene under `variantId`
 * with its own seed, right after it (#155). A library still must match a
 * catalog scene, so a second accepted seed of one scene needs a scene of its own.
 */
export function addCatalogVariant(text, id, variantId, seed) {
  checkSeed(seed);
  if (text.includes(`"id": "${variantId}"`)) throw new Error(`Scene "${variantId}" is already in the catalog`);
  const { start, end } = findSceneBlock(text, id);
  const indent = text.slice(text.lastIndexOf('\n', start) + 1, start);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const variant = text.slice(start, end).replace(`"id": "${id}"`, `"id": "${variantId}"`);
  const copy = withSeedField(variant, seed);
  return `${text.slice(0, end)},${eol}${indent}${copy}${text.slice(end)}`;
}

/** Update the catalog text for an imported still (default seed, override, or new variant). */
export function updateStillCatalog(catalogText, catalog, { baseId, id, seed }) {
  const own = catalog.scenes.find((s) => s.id === id);
  if (!own) return addCatalogVariant(catalogText, baseId, id, seed);
  if (stillSeed(own) !== seed) return setCatalogSeed(catalogText, id, seed);
  return catalogText;
}
