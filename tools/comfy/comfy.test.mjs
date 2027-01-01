import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ComfyClient, ComfyError, OrderDeadlineError, entryState, outputFiles } from './api.mjs';
import { importResults } from './comfy.mjs';
import { clipJobs, defaultStillSeed, parseImportTarget, parseTarget, readJson, stillJobs, stillPrompt, stillSeed, variantId, withVariants } from './jobs.mjs';
import { addCatalogVariant, checkClipDuration, clipAsset, crop169, setCatalogSeed, stillAsset, updateStillCatalog, upsertAsset } from './library.mjs';
import { buildClip, buildStill, modelFiles, only, readWorkflow } from './workflows.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../..');
const still = readWorkflow(join(HERE, 'workflows/still.json'));
const clip = readWorkflow(join(HERE, 'workflows/clip.json'));
const catalog = readJson(join(REPO, 'tools/generation/prompts.json'));
const clips = readJson(join(HERE, 'clips.json'));
const library = readJson(join(REPO, 'apps/web/public/library/library.json'));
const libraryIds = new Set(library.assets.map((asset) => asset.id));

// Small catalog independent of which real scenes have been regenerated.
// Scene('seedless-yard', 1, {}, 'A yard').generation_seed() in generate.py.
const yardSeed = 40120964;
const seedCatalog = {
  model: 'test',
  license: 'Apache-2.0',
  style: 'Film.',
  scenes: [
    { id: 'seedless-yard', scene: 'A yard' },
    { id: 'styled-seedless', style: 'Custom style.', scene: 'A stairwell' },
    { id: 'explicit-seed', seed: 7, scene: 'A room' },
  ],
};

describe('graphs', () => {
  it('fills a still: prompt, seed, 1280×720, file name; the template stays as it was', () => {
    const before = JSON.stringify(still);
    const graph = buildStill(still, { prompt: 'a yard', seed: 42, prefix: 'dream/yard_42' });
    assert.equal(JSON.stringify(still), before);
    assert.equal(only(graph, 'CLIPTextEncode').inputs.text, 'a yard');
    assert.equal(only(graph, 'KSampler').inputs.seed, 42);
    assert.deepEqual(only(graph, 'EmptySD3LatentImage').inputs, { width: 1280, height: 720, batch_size: 1 });
    assert.equal(only(graph, 'SaveImage').inputs.filename_prefix, 'dream/yard_42');
    // The template's own settings stay: 8 steps, cfg 1, as on Hugging Face.
    assert.equal(only(graph, 'KSampler').inputs.steps, 8);
    assert.equal(only(graph, 'KSampler').inputs.cfg, 1);
  });

  it('fills a clip: the positive prompt only, the uploaded still, 121 frames', () => {
    const graph = buildClip(clip, { prompt: 'the swing moves', seed: 391001, prefix: 'dream/clip_391001', image: 'dream/yard.webp' });
    const texts = Object.values(graph).filter((n) => n.class_type === 'CLIPTextEncode').map((n) => n.inputs.text);
    assert.ok(texts.includes('the swing moves'));
    // The negative prompt is the template's.
    assert.ok(texts.some((t) => t.startsWith('色调艳丽')));
    assert.equal(only(graph, 'LoadImage').inputs.image, 'dream/yard.webp');
    assert.equal(only(graph, 'KSampler').inputs.seed, 391001);
    assert.equal(only(graph, 'Wan22ImageToVideoLatent').inputs.length, 121);
    assert.equal(only(graph, 'Wan22ImageToVideoLatent').inputs.height, 704);
    assert.equal(only(graph, 'SaveVideo').inputs.filename_prefix, 'dream/clip_391001');
  });

  it('rejects a bad seed', () => {
    assert.throws(() => buildStill(still, { prompt: 'x', seed: -1, prefix: 'p' }));
    assert.throws(() => buildStill(still, { prompt: 'x', seed: 1.5, prefix: 'p' }));
  });

  it('lists the model files each graph loads', () => {
    assert.deepEqual(modelFiles(still).map((m) => m.file).sort(), ['ae.safetensors', 'qwen_3_4b.safetensors', 'z_image_turbo_bf16.safetensors']);
    assert.deepEqual(modelFiles(clip).map((m) => m.file).sort(), [
      'umt5_xxl_fp8_e4m3fn_scaled.safetensors',
      'wan2.2_ti2v_5B_fp16.safetensors',
      'wan2.2_vae.safetensors',
    ]);
  });
});

describe('jobs', () => {
  it('builds the same still prompts as generate.py did for the library', () => {
    let compared = 0;
    for (const asset of library.assets) {
      const scene = catalog.scenes.find((s) => s.id === asset.id);
      if (asset.kind !== 'still' || !scene) continue;
      assert.equal(stillPrompt(scene, catalog.style), asset.generation.prompt, asset.id);
      compared++;
    }
    assert.ok(compared > 50);
  });

  it('matches the generation seed of each catalog still in the library (#169)', () => {
    let compared = 0;
    for (const asset of library.assets) {
      const scene = catalog.scenes.find((s) => s.id === asset.id);
      if (asset.kind !== 'still' || !scene) continue;
      assert.equal(stillSeed(scene), asset.generation.seed, asset.id);
      compared++;
    }
    assert.ok(compared > 50);
  });

  it('queues computed, explicit and overridden seeds (#169)', () => {
    const have = new Set(['styled-seedless']);
    const [job] = stillJobs(seedCatalog, [parseTarget('seedless-yard')], have);
    assert.equal(defaultStillSeed('seedless-yard'), yardSeed);
    assert.equal(job.seed, yardSeed);
    assert.equal(stillJobs(seedCatalog, [parseTarget('seedless-yard@42')], have)[0].seed, 42);
    assert.deepEqual(withVariants([job], 2).map((j) => j.seed), [yardSeed, yardSeed + 1]);
    assert.deepEqual(stillJobs(seedCatalog, [], have).map((j) => [j.id, j.seed]), [
      ['seedless-yard', yardSeed],
      ['explicit-seed', 7],
    ]);
  });

  it('queues every still the library lacks, with its catalog seed', () => {
    const lacking = new Set([...libraryIds].filter((id) => id !== 'yard-day-dandelions' && id !== 'fall-bed-over-drop-2'));
    const jobs = stillJobs(catalog, [], lacking);
    assert.deepEqual(jobs.map((job) => job.id).sort(), ['fall-bed-over-drop-2', 'yard-day-dandelions']);
    for (const job of jobs) {
      assert.ok(!lacking.has(job.id));
      assert.ok(Number.isSafeInteger(job.seed), job.id);
      assert.equal(job.model, 'Tongyi-MAI/Z-Image-Turbo');
    }
    assert.equal(stillJobs(catalog, [parseTarget('yard-day-dandelions@7')], libraryIds)[0].seed, 7);
    assert.throws(() => stillJobs(catalog, [parseTarget('no-such-still')], libraryIds));
  });

  it('has a clip catalog made from stills of the library', () => {
    const ids = new Set(clips.clips.map((c) => c.id));
    assert.equal(ids.size, clips.clips.length);
    assert.equal(new Set(clips.clips.map((c) => c.seed)).size, clips.clips.length);
    for (const c of clips.clips) {
      assert.match(c.id, /^clip-[a-z0-9-]+$/);
      assert.equal(library.assets.find((a) => a.id === c.from)?.kind, 'still', `${c.id} from ${c.from}`);
      assert.ok(c.prompt.length > 100, c.id);
    }
    const jobs = clipJobs(clips, [], new Set([...libraryIds].filter((id) => !id.startsWith('clip-'))));
    assert.equal(jobs.length, clips.clips.length);
    assert.equal(jobs[0].id, 'clip-fall-roof-plunge');
    assert.equal(jobs[0].from, 'fall-roof-edge-yard');
    assert.equal(jobs[0].model, 'Wan-AI/Wan2.2-TI2V-5B');
  });

  it('keeps the clip catalog in step with docs/desktop.md (the manual way)', () => {
    const text = readFileSync(join(REPO, 'docs/desktop.md'), 'utf8');
    const section = text.slice(text.indexOf('## 6.'), text.indexOf('## 7.'));
    const pattern = /\*\*\d+\. `(clip-[a-z0-9-]+)`\*\* — [^\n]+\n\n- Кадр: `([a-z0-9-]+)`[\s\S]*?- Seed: `(\d+)`[\s\S]*?```text\n {2}([^\n]+)\n/g;
    const documented = [...section.matchAll(pattern)].map((m) => ({ id: m[1], from: m[2], seed: Number(m[3]), prompt: m[4] }));
    assert.deepEqual(
      clips.clips.map(({ id, from, seed, prompt }) => ({ id, from, seed, prompt })),
      documented,
    );
  });

  it('spreads variants: +1 for stills, +10 for clips', () => {
    const [s] = stillJobs(catalog, [parseTarget('yard-day-dandelions@100')], libraryIds);
    assert.deepEqual(withVariants([s], 3).map((j) => j.seed), [100, 101, 102]);
    const [c] = clipJobs(clips, [parseTarget('clip-fall-roof-plunge')], libraryIds);
    assert.deepEqual(withVariants([c], 3).map((j) => j.seed), [391001, 391011, 391021]);
  });

  it('parses id and id@seed', () => {
    assert.deepEqual(parseTarget('a-b'), { id: 'a-b', seed: undefined });
    assert.deepEqual(parseTarget('a-b@12'), { id: 'a-b', seed: 12 });
    assert.throws(() => parseTarget('A B'));
  });
});

describe('server answers', () => {
  it('finds the files of SaveImage and SaveVideo, not the temporary previews', () => {
    const entry = {
      outputs: {
        9: { images: [{ filename: 'yard_42_00001_.png', subfolder: 'dream', type: 'output' }] },
        58: { images: [{ filename: 'clip_00001_.mp4', subfolder: 'dream', type: 'output' }], animated: [true] },
        70: { images: [{ filename: 'preview.png', subfolder: '', type: 'temp' }] },
      },
      status: { status_str: 'success', completed: true, messages: [] },
    };
    assert.deepEqual(outputFiles(entry).map((f) => f.filename), ['yard_42_00001_.png', 'clip_00001_.mp4']);
    assert.deepEqual(entryState(entry), { state: 'done' });
    assert.deepEqual(entryState(null), { state: 'pending' });
  });

  it('reports an execution error', () => {
    const entry = {
      outputs: {},
      status: {
        status_str: 'error',
        completed: false,
        messages: [['execution_error', { node_type: 'KSampler', exception_message: 'CUDA out of memory' }]],
      },
    };
    assert.deepEqual(entryState(entry), { state: 'error', message: 'KSampler: CUDA out of memory' });
  });

  it('queues a graph and explains a rejected one', async () => {
    const calls = [];
    const client = new ComfyClient('http://pc:8000/', {
      fetch: async (url, init) => {
        calls.push({ url, body: init.body });
        if (calls.length === 1) return new Response(JSON.stringify({ prompt_id: 'abc', number: 1 }));
        return new Response(
          JSON.stringify({
            error: { message: 'Prompt outputs failed validation' },
            node_errors: { 57: { class_type: 'UNETLoader', errors: [{ message: 'Value not in list', details: 'unet_name' }] } },
          }),
          { status: 400 },
        );
      },
    });
    assert.equal(await client.submit({ 1: {} }, 'me'), 'abc');
    assert.equal(calls[0].url, 'http://pc:8000/prompt');
    assert.deepEqual(JSON.parse(calls[0].body), { prompt: { 1: {} }, client_id: 'me' });
    await assert.rejects(client.submit({}, 'me'), /UNETLoader\): Value not in list unet_name/);
  });

  it('limits even the pending download body to the remaining order time', async () => {
    const client = new ComfyClient('http://pc', {
      deadline: Date.now() + 100,
      fetch: async (_url, { signal }) => ({
        ok: true,
        arrayBuffer: () => new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 2000);
          signal.addEventListener('abort', () => {
            clearTimeout(timer);
            reject(signal.reason);
          }, { once: true });
        }),
      }),
    });
    await assert.rejects(client.view({ filename: 'clip.mp4' }),
      (error) => error instanceof OrderDeadlineError && error.name === 'OrderDeadlineError');
    const standalone = new ComfyClient('http://pc', { timeoutMs: 40, fetch: client.fetch });
    await assert.rejects(standalone.view({ filename: 'clip.mp4' }),
      (error) => error instanceof ComfyError && /timed out after 40 ms/.test(error.message));
  });

  it('says plainly when the PC does not answer', async () => {
    const client = new ComfyClient('http://pc:8000', {
      fetch: async () => {
        throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
      },
    });
    await assert.rejects(client.systemStats(), (error) => error instanceof ComfyError && /ECONNREFUSED/.test(error.message));
  });
});

describe('into the library', () => {
  it('crops Wan frames to 16:9 from the centre (D-036)', () => {
    assert.deepEqual(crop169(1280, 704), { width: 1252, height: 704 });
    assert.deepEqual(crop169(1280, 720), { width: 1280, height: 720 });
    assert.deepEqual(crop169(1024, 1024), { width: 1024, height: 576 });
  });

  it('writes clip entries like the first batch', () => {
    const job = clipJobs(clips, [parseTarget('clip-fall-roof-plunge@391011')], libraryIds)[0];
    const from = library.assets.find((a) => a.id === job.from);
    const asset = clipAsset(job, from, { width: 1280, height: 720, duration: 5.041667 });
    assert.equal(asset.duration, 5.042);
    assert.equal(asset.file, 'clips/clip-fall-roof-plunge.mp4');
    assert.deepEqual(asset.tags, from.tags);
    assert.equal(asset.generation.seed, 391011);
    assert.equal(asset.generation.source, 'local-desktop, from still fall-roof-edge-yard');
    const swing = library.assets.find((a) => a.id === 'clip-yard-swing-alone');
    assert.deepEqual(Object.keys(asset), Object.keys(swing));
    assert.deepEqual(Object.keys(asset.generation), Object.keys(swing.generation));
  });

  it('requires at least 2.5 seconds before and after encoding a clip', () => {
    checkClipDuration(2.5);
    checkClipDuration(4, 1.5);
    assert.throws(() => checkClipDuration(4 - 1 / 24, 1.5), /at least 2.5/);
    assert.throws(() => checkClipDuration(2.5 - 1 / 24), /at least 2.5/);
    for (const duration of [0, NaN, Infinity]) assert.throws(() => checkClipDuration(duration));
    assert.throws(() => checkClipDuration(3, -1));
  });

  it('names variants of one id and reads the cut of a clip (#155)', () => {
    assert.equal(variantId('clip-drop-window-ledge', 1), 'clip-drop-window-ledge');
    assert.equal(variantId('clip-drop-window-ledge', 3), 'clip-drop-window-ledge-3');
    assert.deepEqual(parseImportTarget('clip-drop-window-ledge_392015:2.25'), { path: 'clip-drop-window-ledge_392015', from: 2.25 });
    assert.deepEqual(parseImportTarget('C:\\out\\batch2-main\\yard-chalk-swing-asphalt_1380101'), {
      path: 'C:\\out\\batch2-main\\yard-chalk-swing-asphalt_1380101',
      from: 0,
    });
    const job = clipJobs(clips, [parseTarget('clip-drop-window-ledge@392015')], libraryIds)[0];
    const from = library.assets.find((a) => a.id === job.from);
    const asset = clipAsset({ ...job, id: 'clip-drop-window-ledge-2' }, from, { width: 1280, height: 720, duration: 2.6 }, 2.4);
    assert.equal(asset.file, 'clips/clip-drop-window-ledge-2.mp4');
    assert.equal(asset.generation.source, 'local-desktop, from still fall-yard-window-straight-down, from 2.4 s');
  });

  it('adds a still variant to the catalog as a scene of its own (#155)', () => {
    const text = readFileSync(join(REPO, 'tools/generation/prompts.json'), 'utf8');
    const next = addCatalogVariant(text, 'yard-chalk-swing-asphalt', 'yard-chalk-swing-asphalt-9', 1380111);
    const before = JSON.parse(text).scenes;
    const after = JSON.parse(next).scenes;
    const at = after.findIndex((s) => s.id === 'yard-chalk-swing-asphalt');
    assert.equal(after.length, before.length + 1);
    assert.deepEqual(after[at + 1], { ...after[at], id: 'yard-chalk-swing-asphalt-9', seed: 1380111 });
    assert.equal(stillPrompt(after[at + 1], catalog.style), stillPrompt(after[at], catalog.style));
    assert.throws(() => addCatalogVariant(next, 'yard-chalk-swing-asphalt', 'yard-chalk-swing-asphalt-9', 1));
    const last = before.at(-1).id;
    assert.equal(JSON.parse(addCatalogVariant(text, last, `${last}-2`, 5)).scenes.at(-1).id, `${last}-2`);
  });

  it('gives a drop clip its own tags over those of the still (#151)', () => {
    const job = clipJobs(clips, [parseTarget('clip-drop-bed-gives-way')], libraryIds)[0];
    const from = library.assets.find((a) => a.id === job.from);
    const asset = clipAsset(job, from, { width: 1280, height: 720, duration: 5 });
    assert.deepEqual(asset.tags, { ...from.tags, motifs: ['fall'], mood: 'dread' });
    assert.deepEqual(from.tags.motifs, []);
  });

  it('uses only tags of the dictionary in clip overrides', () => {
    const dictionary = readFileSync(join(REPO, 'packages/dream-core/src/film/library.ts'), 'utf8');
    const list = (name) =>
      new Set(
        [
          ...dictionary
            .match(new RegExp(`${name} = (?:(?:deepFreeze|Object\\.freeze)\\(\\s*)?\\[([^\\]]*)\\]`))[1]
            .matchAll(/'([a-z_]+)'/g),
        ].map((m) => m[1]),
      );
    const allowed = { location: list('LOCATION_TAGS'), people: list('PEOPLE_TAGS'), mood: list('MOOD_TAGS'), time: list('TIME_TAGS') };
    const motifs = list('MOTIF_TAGS');
    for (const clip of clips.clips.filter((c) => c.tags)) {
      for (const [key, value] of Object.entries(clip.tags)) {
        if (key === 'motifs') for (const motif of value) assert.ok(motifs.has(motif), `${clip.id}: ${motif}`);
        else assert.ok(allowed[key]?.has(value), `${clip.id}: ${key}=${value}`);
      }
    }
  });

  it('writes still entries like generate.py', () => {
    const job = stillJobs(catalog, [parseTarget('yard-day-dandelions@1320105')], libraryIds)[0];
    const scene = catalog.scenes.find((s) => s.id === job.id);
    const asset = stillAsset(job, scene, { width: 1280, height: 720 });
    const known = library.assets.find((a) => a.kind === 'still' && a.generation.source === 'local-desktop');
    assert.deepEqual(Object.keys(asset).sort(), Object.keys(known).filter((k) => !['depth', 'depthModel', 'depthLicense'].includes(k)).sort());
    assert.equal(asset.generation.seed, 1320105);
    const manifest = upsertAsset({ version: 1, assets: [{ id: 'a' }, { id: job.id, old: true }] }, asset);
    assert.deepEqual(manifest.assets.map((a) => a.id), ['a', job.id]);
    assert.equal(manifest.assets[1], asset);
  });

  it('changes the seed of one scene in the catalog text and nothing else', () => {
    const text = readFileSync(join(REPO, 'tools/generation/prompts.json'), 'utf8');
    const changed = setCatalogSeed(text, 'yard-day-dandelions', 1320199);
    const before = readJson(join(REPO, 'tools/generation/prompts.json'));
    const after = JSON.parse(changed);
    assert.equal(after.scenes.find((s) => s.id === 'yard-day-dandelions').seed, 1320199);
    const others = (data) => data.scenes.filter((s) => s.id !== 'yard-day-dandelions');
    assert.deepEqual(others(after), others(before));
    assert.equal(changed.replace('1320199', '1320104'), text);
  });

  it('inserts a replacement seed before the scene or its custom style (#169)', () => {
    const text = JSON.stringify(seedCatalog, null, 2);
    assert.equal(setCatalogSeed(text, 'seedless-yard', yardSeed), text);
    for (const [id, field] of [['seedless-yard', 'scene'], ['styled-seedless', 'style']]) {
      const changed = setCatalogSeed(text, id, 1390101);
      assert.equal(JSON.parse(changed).scenes.find((scene) => scene.id === id).seed, 1390101);
      assert.ok(changed.includes(`      "seed": 1390101,\n      "${field}":`));
      assert.equal(changed.replace('      "seed": 1390101,\n', ''), text);
    }
  });

  it('imports a second variant after either a computed or an overridden base seed (#169)', () => {
    const text = JSON.stringify(seedCatalog, null, 2);
    const [base, ...others] = seedCatalog.scenes;
    const baseId = base.id;
    const id = variantId(baseId, 2);
    const variant = { ...base, id, seed: 1390102 };
    for (const seed of [yardSeed, 1390101]) {
      const first = updateStillCatalog(text, seedCatalog, { baseId, id: baseId, seed });
      if (seed === yardSeed) assert.equal(first, text);
      const both = updateStillCatalog(first, seedCatalog, { baseId, id, seed: variant.seed });
      const expectedBase = seed === yardSeed ? base : { ...base, seed };
      assert.deepEqual(JSON.parse(both).scenes, [expectedBase, variant, ...others]);
    }
  });
});

describe('importResults consistency (#163)', () => {
  function makeFixture() {
    const root = mkdtempSync(join(tmpdir(), 'comfy-import-'));
    const lib = join(root, 'library');
    const out = join(root, 'out');
    mkdirSync(join(lib, 'stills'), { recursive: true });
    mkdirSync(join(lib, 'clips'), { recursive: true });
    mkdirSync(out, { recursive: true });
    const baseStill = {
      id: 'yard-base',
      kind: 'still',
      file: 'stills/yard-base.webp',
      width: 1280,
      height: 720,
      tags: { location: 'yard', motifs: [], people: 'none', mood: 'calm', time: 'day' },
      generation: { model: 'Tongyi-MAI/Z-Image-Turbo', license: 'Apache-2.0', prompt: 'yard', seed: 100, source: 'local-desktop' },
    };
    const manifest = { version: 1, assets: [baseStill] };
    const manifestPath = join(lib, 'library.json');
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(join(lib, 'stills/yard-base.webp'), 'orig-still');
    const catalogPath = join(root, 'prompts.json');
    const catalogData = {
      model: 'Tongyi-MAI/Z-Image-Turbo',
      license: 'Apache-2.0',
      style: '35mm film',
      scenes: [
        {
          id: 'yard-base',
          scene: 'An empty yard.',
          seed: 100,
          tags: { location: 'yard', motifs: [], people: 'none', mood: 'calm', time: 'day' },
        },
        {
          id: 'hall-new',
          scene: 'An empty hall.',
          seed: 200,
          tags: { location: 'stairwell', motifs: [], people: 'none', mood: 'dread', time: 'night' },
        },
      ],
    };
    writeFileSync(catalogPath, `${JSON.stringify(catalogData, null, 2)}\n`);
    const writeResult = (name, job, content) => {
      writeFileSync(join(out, job.files[0]), content);
      writeFileSync(join(out, `${name}.json`), `${JSON.stringify(job, null, 2)}\n`);
    };
    const fakeDeps = (overrides = {}) => ({
      catalogPath,
      convertStill: (src, dst) => {
        writeFileSync(dst, `converted:${readFileSync(src, 'utf8')}`);
        return { width: 1280, height: 720 };
      },
      convertClip: (src, dst) => {
        writeFileSync(dst, `converted:${readFileSync(src, 'utf8')}`);
        return { width: 1280, height: 720, duration: 5 };
      },
      ...overrides,
    });
    const noStageDirs = () => readdirSync(lib).filter((entry) => entry.startsWith('.comfy-import-'));
    return {
      root,
      lib,
      out,
      manifestPath,
      catalogPath,
      writeResult,
      fakeDeps,
      noStageDirs,
      cleanup: () => rmSync(root, { recursive: true, force: true }),
    };
  }

  const clipJob = (id, seed, from = 'yard-base') => ({
    kind: 'clip',
    id,
    seed,
    prompt: 'slow drift',
    from,
    model: 'Wan-AI/Wan2.2-TI2V-5B',
    license: 'Apache-2.0',
    files: [`${id}_${seed}.mp4`],
  });

  const stillJob = (id, seed) => ({
    kind: 'still',
    id,
    seed,
    prompt: 'empty scene',
    model: 'Tongyi-MAI/Z-Image-Turbo',
    license: 'Apache-2.0',
    files: [`${id}_${seed}.png`],
  });

  it('requires a listed file for multiple outputs and cuts the selected clip', () => {
    const f = makeFixture();
    try {
      const files = ['clip-one_1001-1.mp4', 'clip-one_1001-2.mp4'];
      f.writeResult('clip-one_1001', { ...clipJob('clip-one', 1001), files }, 'first');
      const second = join(f.out, files[1]);
      writeFileSync(second, 'second');
      const opts = { library: f.lib, out: f.out };
      const before = readFileSync(f.manifestPath, 'utf8');
      for (const target of ['clip-one_1001', 'clip-one_1001.json', 'clip-one_1001-3.mp4']) {
        assert.throws(
          () => importResults({ ...opts, positionals: [target] }, f.fakeDeps()),
          /choose one of .*clip-one_1001-2.mp4/i,
        );
        assert.equal(readFileSync(f.manifestPath, 'utf8'), before);
        assert.equal(existsSync(join(f.lib, 'clips/clip-one.mp4')), false);
      }
      const deps = f.fakeDeps();
      importResults({ ...opts, positionals: [second + ':1.5'] }, {
        ...deps,
        convertClip: (src, dst, { from }) => {
          assert.equal(from, 1.5);
          return deps.convertClip(src, dst);
        },
      });
      assert.equal(readFileSync(join(f.lib, 'clips/clip-one.mp4'), 'utf8'), 'converted:second');
    } finally {
      f.cleanup();
    }
  });

  it('rejects an unlisted file even for a single output', () => {
    const f = makeFixture();
    try {
      f.writeResult('yard-base_105', stillJob('yard-base', 105), 'still');
      const accept = (target) => importResults({ library: f.lib, out: f.out, positionals: [target] }, f.fakeDeps());
      assert.throws(() => accept('yard-base_105-2.png'), /choose one of .*yard-base_105.png/i);
      accept('yard-base_105.png');
      assert.equal(readFileSync(join(f.lib, 'stills/yard-base.webp'), 'utf8'), 'converted:still');
    } finally {
      f.cleanup();
    }
  });

  it('leaves no orphan media when a later item is missing, and succeeds on retry', () => {
    const f = makeFixture();
    try {
      const beforeManifest = readFileSync(f.manifestPath, 'utf8');
      f.writeResult('clip-one_1001', clipJob('clip-one', 1001), 'raw-1');
      assert.throws(
        () => importResults({ library: f.lib, out: f.out, positionals: ['clip-one_1001', 'clip-two_1002'] }, f.fakeDeps()),
        /No .*clip-two_1002\.json/,
      );
      assert.equal(existsSync(join(f.lib, 'clips/clip-one.mp4')), false);
      assert.equal(readFileSync(f.manifestPath, 'utf8'), beforeManifest);
      assert.deepEqual(f.noStageDirs(), []);

      f.writeResult('clip-two_1002', clipJob('clip-two', 1002), 'raw-2');
      importResults({ library: f.lib, out: f.out, positionals: ['clip-one_1001', 'clip-two_1002'] }, f.fakeDeps());
      assert.equal(readFileSync(join(f.lib, 'clips/clip-one.mp4'), 'utf8'), 'converted:raw-1');
      assert.equal(readFileSync(join(f.lib, 'clips/clip-two.mp4'), 'utf8'), 'converted:raw-2');
      const after = readJson(f.manifestPath);
      assert.deepEqual(after.assets.map((a) => a.id), ['yard-base', 'clip-one', 'clip-two']);
      assert.deepEqual(f.noStageDirs(), []);
    } finally {
      f.cleanup();
    }
  });

  it('keeps replaced media and manifest untouched when conversion fails midway, then retries cleanly', () => {
    const f = makeFixture();
    try {
      f.writeResult('clip-one_1001', clipJob('clip-one', 1001), 'old-1');
      importResults({ library: f.lib, out: f.out, positionals: ['clip-one_1001'] }, f.fakeDeps());
      const beforeManifest = readFileSync(f.manifestPath, 'utf8');

      f.writeResult('clip-one_1011', clipJob('clip-one', 1011), 'new-1');
      f.writeResult('clip-two_1002', clipJob('clip-two', 1002), 'bad-2');
      const failingDeps = f.fakeDeps({
        convertClip: (src, dst) => {
          if (src.includes('clip-two_1002')) throw new Error('ffmpeg failed');
          writeFileSync(dst, `converted:${readFileSync(src, 'utf8')}`);
          return { width: 1280, height: 720, duration: 5 };
        },
      });
      assert.throws(
        () => importResults({ library: f.lib, out: f.out, positionals: ['clip-one_1011', 'clip-two_1002'] }, failingDeps),
        /ffmpeg failed/,
      );
      assert.equal(readFileSync(join(f.lib, 'clips/clip-one.mp4'), 'utf8'), 'converted:old-1');
      assert.equal(existsSync(join(f.lib, 'clips/clip-two.mp4')), false);
      assert.equal(readFileSync(f.manifestPath, 'utf8'), beforeManifest);
      assert.deepEqual(f.noStageDirs(), []);

      f.writeResult('clip-two_1002', clipJob('clip-two', 1002), 'good-2');
      importResults({ library: f.lib, out: f.out, positionals: ['clip-one_1011', 'clip-two_1002'] }, f.fakeDeps());
      assert.equal(readFileSync(join(f.lib, 'clips/clip-one.mp4'), 'utf8'), 'converted:new-1');
      assert.equal(readFileSync(join(f.lib, 'clips/clip-two.mp4'), 'utf8'), 'converted:good-2');
      assert.equal(readJson(f.manifestPath).assets.find((a) => a.id === 'clip-one').generation.seed, 1011);
      assert.deepEqual(f.noStageDirs(), []);
    } finally {
      f.cleanup();
    }
  });

  it('requires an explicit still catalog for a separate library and updates only that copy', () => {
    const f = makeFixture();
    try {
      const production = resolve(HERE, '../generation/prompts.json');
      const before = readFileSync(production, 'utf8');
      f.writeResult('yard-base_105', stillJob('yard-base', 105), 'new-still');
      const opts = { library: f.lib, out: f.out, positionals: ['yard-base_105'] };
      const deps = { convertStill: f.fakeDeps().convertStill };
      assert.throws(() => importResults(opts, deps), /--catalog/);
      assert.equal(readFileSync(join(f.lib, 'stills/yard-base.webp'), 'utf8'), 'orig-still');
      assert.equal(readJson(f.catalogPath).scenes[0].seed, 100);
      importResults({ ...opts, catalog: f.catalogPath }, deps);
      assert.equal(readJson(f.catalogPath).scenes[0].seed, 105);
      assert.equal(readJson(f.manifestPath).assets[0].generation.seed, 105);
      assert.equal(readFileSync(production, 'utf8'), before);
    } finally {
      f.cleanup();
    }
  });

  it('keeps stills, manifest and catalog consistent on failure and updates them on retry', () => {
    const f = makeFixture();
    try {
      const beforeManifest = readFileSync(f.manifestPath, 'utf8');
      const beforeCatalog = readFileSync(f.catalogPath, 'utf8');
      f.writeResult('yard-base_105', stillJob('yard-base', 105), 'new-still');
      f.writeResult('yard-base_106', stillJob('yard-base', 106), 'bad-variant');
      const failingDeps = f.fakeDeps({
        convertStill: (src, dst) => {
          if (src.includes('yard-base_106')) throw new Error('still convert failed');
          writeFileSync(dst, `converted:${readFileSync(src, 'utf8')}`);
          return { width: 1280, height: 720 };
        },
      });
      assert.throws(
        () => importResults({ library: f.lib, out: f.out, positionals: ['yard-base_105', 'yard-base_106'] }, failingDeps),
        /still convert failed/,
      );
      assert.equal(readFileSync(join(f.lib, 'stills/yard-base.webp'), 'utf8'), 'orig-still');
      assert.equal(existsSync(join(f.lib, 'stills/yard-base-2.webp')), false);
      assert.equal(readFileSync(f.manifestPath, 'utf8'), beforeManifest);
      assert.equal(readFileSync(f.catalogPath, 'utf8'), beforeCatalog);
      assert.deepEqual(f.noStageDirs(), []);

      importResults({ library: f.lib, out: f.out, positionals: ['yard-base_105', 'yard-base_106'] }, f.fakeDeps());
      assert.equal(readFileSync(join(f.lib, 'stills/yard-base.webp'), 'utf8'), 'converted:new-still');
      assert.equal(readFileSync(join(f.lib, 'stills/yard-base-2.webp'), 'utf8'), 'converted:bad-variant');
      const scenes = readJson(f.catalogPath).scenes;
      assert.equal(scenes.find((s) => s.id === 'yard-base').seed, 105);
      assert.equal(scenes.find((s) => s.id === 'yard-base-2').seed, 106);
      assert.deepEqual(f.noStageDirs(), []);
    } finally {
      f.cleanup();
    }
  });

  it('rolls back media and manifest when writing the manifest or catalog fails', () => {
    const f = makeFixture();
    try {
      const beforeManifest = readFileSync(f.manifestPath, 'utf8');
      const beforeCatalog = readFileSync(f.catalogPath, 'utf8');
      f.writeResult('yard-base_109', stillJob('yard-base', 109), 'new-base');
      f.writeResult('clip-new_2001', clipJob('clip-new', 2001), 'new-clip');

      assert.throws(
        () =>
          importResults(
            { library: f.lib, out: f.out, positionals: ['yard-base_109', 'clip-new_2001'] },
            f.fakeDeps({
              writeManifest: () => {
                throw new Error('manifest write failed');
              },
            }),
          ),
        /manifest write failed/,
      );
      assert.equal(readFileSync(join(f.lib, 'stills/yard-base.webp'), 'utf8'), 'orig-still');
      assert.equal(existsSync(join(f.lib, 'clips/clip-new.mp4')), false);
      assert.equal(readFileSync(f.manifestPath, 'utf8'), beforeManifest);
      assert.equal(readFileSync(f.catalogPath, 'utf8'), beforeCatalog);
      assert.deepEqual(f.noStageDirs(), []);

      assert.throws(
        () =>
          importResults(
            { library: f.lib, out: f.out, positionals: ['yard-base_109', 'clip-new_2001'] },
            f.fakeDeps({
              writeCatalog: () => {
                throw new Error('catalog write failed');
              },
            }),
          ),
        /catalog write failed/,
      );
      assert.equal(readFileSync(join(f.lib, 'stills/yard-base.webp'), 'utf8'), 'orig-still');
      assert.equal(existsSync(join(f.lib, 'clips/clip-new.mp4')), false);
      assert.equal(readFileSync(f.manifestPath, 'utf8'), beforeManifest);
      assert.equal(readFileSync(f.catalogPath, 'utf8'), beforeCatalog);
      assert.deepEqual(f.noStageDirs(), []);
    } finally {
      f.cleanup();
    }
  });

  it('preserves backup directory and reports both errors when rollback rename fails', () => {
    const f = makeFixture();
    try {
      const beforeManifest = readFileSync(f.manifestPath, 'utf8');
      f.writeResult('yard-base_111', stillJob('yard-base', 111), 'replacement-still');
      f.writeResult('clip-new_2002', clipJob('clip-new', 2002), 'new-clip');

      let failedBackupPath = null;
      assert.throws(
        () =>
          importResults(
            { library: f.lib, out: f.out, positionals: ['yard-base_111', 'clip-new_2002'] },
            f.fakeDeps({
              writeCatalog: () => {
                throw new Error('catalog write failed');
              },
              rename: (src, dst) => {
                if (src.includes('.comfy-import-') && src.includes('backup') && dst.endsWith('yard-base.webp')) {
                  failedBackupPath = src;
                  throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
                }
                renameSync(src, dst);
              },
            }),
          ),
        (error) => {
          assert.match(error.message, /catalog write failed/);
          assert.match(error.message, /EBUSY/);
          assert.ok(failedBackupPath && error.message.includes(failedBackupPath), error.message);
          return true;
        },
      );

      assert.equal(readFileSync(f.manifestPath, 'utf8'), beforeManifest);
      const stageDirs = f.noStageDirs();
      assert.equal(stageDirs.length, 1);
      const keptStage = join(f.lib, stageDirs[0]);
      assert.equal(existsSync(join(keptStage, 'staged')), false);
      assert.equal(readFileSync(join(keptStage, 'backup/stills/yard-base.webp'), 'utf8'), 'orig-still');
    } finally {
      f.cleanup();
    }
  });

  it('allows importing a new still and a clip made from it in the same batch', () => {
    const f = makeFixture();
    try {
      f.writeResult('hall-new_200', stillJob('hall-new', 200), 'hall-raw');
      f.writeResult('clip-hall_3001', clipJob('clip-hall', 3001, 'hall-new'), 'clip-hall-raw');
      importResults({ library: f.lib, out: f.out, positionals: ['hall-new_200', 'clip-hall_3001'] }, f.fakeDeps());
      assert.equal(readFileSync(join(f.lib, 'stills/hall-new.webp'), 'utf8'), 'converted:hall-raw');
      assert.equal(readFileSync(join(f.lib, 'clips/clip-hall.mp4'), 'utf8'), 'converted:clip-hall-raw');
      assert.deepEqual(readJson(f.manifestPath).assets.map((a) => a.id), ['yard-base', 'hall-new', 'clip-hall']);
      assert.deepEqual(f.noStageDirs(), []);
    } finally {
      f.cleanup();
    }
  });
});
