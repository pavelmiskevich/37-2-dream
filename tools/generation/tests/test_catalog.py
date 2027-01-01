"""Catalog and manifest logic of generate.py (no torch needed)."""

from __future__ import annotations

import json
import re
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import generate  # noqa: E402
from generate import CatalogError, load_catalog, parse_catalog, select_scenes  # noqa: E402

LIBRARY_TS = generate.REPO / "packages" / "dream-core" / "src" / "film" / "library.ts"

def ts_tuple(name: str) -> tuple[str, ...]:
    text = LIBRARY_TS.read_text(encoding="utf-8")
    match = re.search(
        rf"export const {name} = (?:(?:deepFreeze|Object\.freeze)\(\s*)?\[(.*?)\] as const\s*\)?;",
        text,
        re.S,
    )
    assert match, name
    return tuple(re.findall(r"'([a-z_]+)'", match.group(1)))


def scene(id_: str, priority: int = 1, **tags: object) -> dict:
    base = {"location": "yard", "motifs": [], "people": "none", "mood": "calm", "time": "day"}
    base.update(tags)
    return {"id": id_, "priority": priority, "tags": base, "scene": f"scene {id_}"}


def catalog_of(*scenes: dict) -> generate.Catalog:
    return parse_catalog(
        {"version": 1, "model": "m", "license": "Apache-2.0", "style": "style.", "scenes": list(scenes)}
    )


class VocabularyTest(unittest.TestCase):
    def test_tags_match_library_ts(self) -> None:
        self.assertEqual(generate.LOCATION_TAGS, ts_tuple("LOCATION_TAGS"))
        self.assertEqual(generate.MOTIF_TAGS, ts_tuple("MOTIF_TAGS"))
        self.assertEqual(generate.PEOPLE_TAGS, ts_tuple("PEOPLE_TAGS"))
        self.assertEqual(generate.MOOD_TAGS, ts_tuple("MOOD_TAGS"))
        self.assertEqual(generate.TIME_TAGS, ts_tuple("TIME_TAGS"))


class CatalogFileTest(unittest.TestCase):
    def setUp(self) -> None:
        self.catalog = load_catalog(generate.DEFAULT_CATALOG)

    def test_size_and_coverage(self) -> None:
        scenes = self.catalog.scenes
        # From the prototype (25–30 frames) up to the full library (300+, docs/generation-plan.md).
        self.assertTrue(30 <= len(scenes) <= 300, len(scenes))
        scares = [s for s in scenes if s.tags["mood"] == "scare"]
        # Scares stay rare: a dream is mostly dread, not jumps.
        self.assertTrue(4 <= len(scares) <= len(scenes) // 5, (len(scares), len(scenes)))
        self.assertEqual({s.tags["location"] for s in scenes}, set(generate.LOCATION_TAGS))
        self.assertEqual({s.tags["time"] for s in scenes}, set(generate.TIME_TAGS))
        motifs = {m for s in scenes for m in s.tags["motifs"]}
        self.assertEqual(motifs, set(generate.MOTIF_TAGS))

    def test_model_and_license(self) -> None:
        self.assertEqual(self.catalog.model, "Tongyi-MAI/Z-Image-Turbo")
        self.assertEqual(self.catalog.license, "Apache-2.0")

    def test_catalog_describes_every_still_of_the_library(self) -> None:
        # The same check runs in CI as library-manifest.test.ts (vitest).
        manifest = generate.load_manifest(generate.LIBRARY_DIR / generate.MANIFEST_NAME)
        scenes = {s.id: s for s in self.catalog.scenes}
        for asset in manifest["assets"]:
            if asset["kind"] != "still":
                continue
            scene = scenes.get(asset["id"])
            self.assertIsNotNone(scene, f"{asset['id']} is not in the catalog")
            assert scene is not None
            self.assertEqual(asset["generation"]["prompt"], scene.prompt(self.catalog.style), asset["id"])
            self.assertEqual(asset["generation"]["seed"], scene.generation_seed(), asset["id"])

    def test_seeds_are_stable_and_distinct(self) -> None:
        seeds = [s.generation_seed() for s in self.catalog.scenes]
        self.assertTrue(all(0 <= s < 2**31 for s in seeds))
        # Seeds derived from ids must not collide. An explicit seed records the run that was kept
        # (desktop retries, #128), so two scenes with different prompts may share one.
        derived = [s.generation_seed() for s in self.catalog.scenes if s.seed is None]
        self.assertEqual(len(set(derived)), len(derived))
        explicit = [(s.prompt(self.catalog.style), s.seed) for s in self.catalog.scenes if s.seed is not None]
        self.assertEqual(len(set(explicit)), len(explicit))
        first = self.catalog.scenes[0]
        self.assertEqual(first.generation_seed(), load_catalog(generate.DEFAULT_CATALOG).scenes[0].generation_seed())


class ValidationTest(unittest.TestCase):
    def test_rejects_unknown_tags(self) -> None:
        with self.assertRaises(CatalogError):
            catalog_of(scene("a", location="dacha"))
        with self.assertRaises(CatalogError):
            catalog_of(scene("a", motifs=["cat"]))
        with self.assertRaises(CatalogError):
            catalog_of(scene("a", mood="funny"))

    def test_scene_style_overrides_catalog_style(self) -> None:
        catalog = catalog_of(scene("a"), {**scene("b"), "style": "own style."})
        self.assertEqual(catalog.scenes[0].prompt(catalog.style), "scene a. style.")
        self.assertEqual(catalog.scenes[1].prompt(catalog.style), "scene b. own style.")
        with self.assertRaises(CatalogError):
            catalog_of({**scene("c"), "style": " "})

    def test_rejects_duplicates_and_bad_ids(self) -> None:
        with self.assertRaises(CatalogError):
            catalog_of(scene("a"), scene("a"))
        with self.assertRaises(CatalogError):
            catalog_of(scene("Bad Id"))


class SelectTest(unittest.TestCase):
    def setUp(self) -> None:
        self.catalog = catalog_of(scene("c", 3), scene("a1", 1), scene("b", 2), scene("a2", 1))

    def test_priority_then_catalog_order(self) -> None:
        ids = [s.id for s in select_scenes(self.catalog, set())]
        self.assertEqual(ids, ["a1", "a2", "b", "c"])

    def test_skips_existing_and_limits(self) -> None:
        ids = [s.id for s in select_scenes(self.catalog, {"a1"}, limit=2)]
        self.assertEqual(ids, ["a2", "b"])

    def test_max_priority_and_ids(self) -> None:
        self.assertEqual([s.id for s in select_scenes(self.catalog, set(), max_priority=1)], ["a1", "a2"])
        self.assertEqual([s.id for s in select_scenes(self.catalog, {"b"}, ids=["c", "b"])], ["c"])
        with self.assertRaises(CatalogError):
            select_scenes(self.catalog, set(), ids=["zzz"])


class ManifestTest(unittest.TestCase):
    def test_asset_matches_library_asset_shape(self) -> None:
        catalog = catalog_of(scene("a", motifs=["swing"]))
        asset = generate.make_asset(catalog.scenes[0], catalog, width=1280, height=720, source="local-laptop")
        self.assertEqual(set(asset), {"id", "kind", "file", "width", "height", "tags", "generation"})
        self.assertEqual(asset["kind"], "still")
        self.assertEqual(asset["file"], "stills/a.webp")
        self.assertEqual(
            set(asset["generation"]), {"model", "license", "prompt", "seed", "source"}
        )
        self.assertEqual(asset["generation"]["prompt"], "scene a. style.")
        self.assertEqual(asset["generation"]["source"], "local-laptop")

    def test_records_gguf_identifier_without_a_local_directory(self) -> None:
        catalog = catalog_of(scene("a"))

        def weights(spec: str) -> str:
            item = generate.make_asset(catalog.scenes[0], catalog, width=1280, height=720, source="x", gguf=spec)
            return item["generation"]["weights"]

        self.assertEqual(weights(generate.LAPTOP_GGUF), generate.LAPTOP_GGUF)
        with tempfile.TemporaryDirectory() as tmp:
            local = Path(tmp) / "local.gguf"
            local.touch()
            self.assertEqual(weights(str(local)), local.name)

    def test_upsert_and_atomic_write(self) -> None:
        catalog = catalog_of(scene("a"), scene("b"))
        a, b = (generate.make_asset(s, catalog, width=1280, height=720, source="x") for s in catalog.scenes)
        manifest = generate.upsert_asset(generate.upsert_asset(generate.empty_manifest(), a), b)
        manifest = generate.upsert_asset(manifest, {**a, "width": 640})
        self.assertEqual([x["id"] for x in manifest["assets"]], ["b", "a"])
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "library.json"
            generate.write_json_atomic(path, manifest)
            self.assertEqual(generate.load_manifest(path), manifest)
            self.assertEqual(json.loads(path.read_text(encoding="utf-8"))["version"], 1)
            (Path(tmp) / "stills").mkdir()
            (Path(tmp) / "stills" / "c.webp").write_bytes(b"")
            self.assertEqual(generate.existing_ids(Path(tmp), manifest), {"a", "b", "c"})

    def test_missing_manifest_is_empty(self) -> None:
        self.assertEqual(generate.load_manifest(Path("does-not-exist.json")), generate.empty_manifest())


class EmbedCacheTest(unittest.TestCase):
    def test_key_changes_with_each_encoder_dependency_without_deleting_old_files(self) -> None:
        from unittest.mock import patch

        versions = {"torch": "1", "diffusers": "2", "transformers": "3"}
        with tempfile.TemporaryDirectory() as tmp, patch("importlib.metadata.version", side_effect=versions.get):
            def key() -> Path:
                return generate.EmbedCache(Path(tmp)).path("m", "bfloat16", "a yard")

            old = key()
            old.write_bytes(b"existing")
            for package, version in versions.items():
                with self.subTest(package=package):
                    versions[package] = "4"
                    self.assertFalse(key().exists())
                    versions[package] = version
                    self.assertEqual(key().read_bytes(), b"existing")

    def test_torch_build_tags_do_not_share_embeddings(self) -> None:
        from unittest.mock import patch

        versions = {"torch": "2.8.0+cu128", "transformers": "1", "diffusers": "2"}
        with patch("importlib.metadata.version", side_effect=versions.get):
            cuda = generate.EmbedCache(Path("cache"))
            versions["torch"] = "2.8.0+xpu"
            xpu = generate.EmbedCache(Path("cache"))
        self.assertNotEqual(cuda.path("m", "bfloat16", "yard"), xpu.path("m", "bfloat16", "yard"))

    def test_key_depends_on_model_dtype_and_prompt(self) -> None:
        cache = generate.EmbedCache(Path("cache"))
        path = cache.path("m", "bfloat16", "a yard")
        self.assertEqual(path, generate.EmbedCache(Path("cache")).path("m", "bfloat16", "a yard"))
        self.assertEqual(path.parent, Path("cache"))
        self.assertEqual(path.suffix, ".safetensors")
        others = {
            cache.path("m2", "bfloat16", "a yard"),
            cache.path("m", "float16", "a yard"),
            cache.path("m", "bfloat16", "a yard."),
        }
        self.assertEqual(len(others | {path}), 4)

    def test_split_cached(self) -> None:
        prompts = {"a": "scene a", "b": "scene b", "c": "scene c"}
        with tempfile.TemporaryDirectory() as tmp:
            cache = generate.EmbedCache(Path(tmp) / "embeds")
            self.assertEqual(generate.split_cached(prompts, cache, "m", "bfloat16"), ([], ["a", "b", "c"]))
            cache.root.mkdir(parents=True)
            cache.path("m", "bfloat16", "scene b").write_bytes(b"")
            self.assertEqual(generate.split_cached(prompts, cache, "m", "bfloat16"), (["b"], ["a", "c"]))
            # Another dtype is another embedding.
            self.assertEqual(generate.split_cached(prompts, cache, "m", "float16"), ([], ["a", "b", "c"]))
        self.assertEqual(generate.split_cached(prompts, None, "m", "bfloat16"), ([], ["a", "b", "c"]))

    def test_cache_is_outside_git(self) -> None:
        ignore = (generate.REPO / ".gitignore").read_text(encoding="utf-8")
        self.assertIn("tools/generation/cache/", ignore)
        self.assertEqual(generate.DEFAULT_EMBED_CACHE, generate.HERE / "cache" / "embeds")


if __name__ == "__main__":
    unittest.main()
