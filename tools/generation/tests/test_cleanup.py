"""Tests for rollback and orphan/temp cleanup in generate.py (no torch or PIL needed)."""

from __future__ import annotations

import contextlib
import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import generate  # noqa: E402
import thermal  # noqa: E402


def make_scene_dict(id_: str, priority: int = 1) -> dict:
    return {
        "id": id_,
        "priority": priority,
        "tags": {"location": "yard", "motifs": [], "people": "none", "mood": "calm", "time": "day"},
        "scene": f"scene {id_}",
    }


def make_catalog(*ids: str) -> generate.Catalog:
    return generate.parse_catalog(
        {
            "version": 1,
            "model": "m",
            "license": "Apache-2.0",
            "style": "style.",
            "scenes": [make_scene_dict(i) for i in ids],
        }
    )


class FakeImage:
    def __init__(self, *, error: BaseException | None = None, payload: bytes = b"webp") -> None:
        self.error = error
        self.payload = payload

    def save(self, path: Path, **_kwargs: object) -> None:
        Path(path).write_bytes(self.payload)
        if self.error is not None:
            raise self.error


class SaveWebpTest(unittest.TestCase):
    def test_removes_tmp_when_image_save_raises_error(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "stills" / "a.webp"
            tmp_file = target.with_suffix(".webp.tmp")
            with self.assertRaisesRegex(RuntimeError, "encode failed"):
                generate.save_webp(FakeImage(error=RuntimeError("encode failed")), target, 82)
            self.assertFalse(tmp_file.exists())
            self.assertFalse(target.exists())

    def test_removes_tmp_on_keyboard_interrupt(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "stills" / "a.webp"
            tmp_file = target.with_suffix(".webp.tmp")
            with self.assertRaises(KeyboardInterrupt):
                generate.save_webp(FakeImage(error=KeyboardInterrupt()), target, 82)
            self.assertFalse(tmp_file.exists())
            self.assertFalse(target.exists())

    def test_removes_tmp_when_replace_fails(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "stills" / "a.webp"
            tmp_file = target.with_suffix(".webp.tmp")
            with mock.patch("generate.os.replace", side_effect=OSError("locked")):
                with self.assertRaisesRegex(OSError, "locked"):
                    generate.save_webp(FakeImage(), target, 82)
            self.assertFalse(tmp_file.exists())
            self.assertFalse(target.exists())


class CommitStillTest(unittest.TestCase):
    def _run_failing_commit(self, error: BaseException) -> None:
        catalog = make_catalog("a")
        scene = catalog.scenes[0]
        with tempfile.TemporaryDirectory() as tmp:
            library = Path(tmp)
            manifest_path = library / generate.MANIFEST_NAME
            webp_path = library / generate.STILLS_DIR / "a.webp"

            def fake_writer(_path: Path, _data: object) -> None:
                raise error

            with self.assertRaises(type(error)):
                generate.commit_still(
                    FakeImage(),
                    scene,
                    catalog,
                    library,
                    manifest_path,
                    width=1280,
                    height=720,
                    quality=82,
                    source="local-laptop",
                    writer=fake_writer,
                )
            self.assertFalse(webp_path.exists())
            self.assertFalse(manifest_path.exists())

    def test_commits_webp_and_manifest(self) -> None:
        catalog = make_catalog("a")
        scene = catalog.scenes[0]
        with tempfile.TemporaryDirectory() as tmp:
            library = Path(tmp)
            manifest_path = library / generate.MANIFEST_NAME
            webp_path = library / generate.STILLS_DIR / "a.webp"
            generate.commit_still(
                FakeImage(payload=b"ok-webp"),
                scene,
                catalog,
                library,
                manifest_path,
                width=1280,
                height=720,
                quality=82,
                source="local-laptop",
            )
            self.assertEqual(webp_path.read_bytes(), b"ok-webp")
            manifest = generate.load_manifest(manifest_path)
            self.assertEqual([a["id"] for a in manifest["assets"]], ["a"])

    def test_rolls_back_new_webp_on_runtime_error(self) -> None:
        self._run_failing_commit(RuntimeError("disk full"))

    def test_rolls_back_new_webp_on_thermal_abort(self) -> None:
        self._run_failing_commit(thermal.ThermalAbort("91 C"))

    def test_rolls_back_new_webp_on_keyboard_interrupt(self) -> None:
        self._run_failing_commit(KeyboardInterrupt())

    def test_preserves_preexisting_webp_on_manifest_error(self) -> None:
        catalog = make_catalog("a")
        scene = catalog.scenes[0]
        with tempfile.TemporaryDirectory() as tmp:
            library = Path(tmp)
            manifest_path = library / generate.MANIFEST_NAME
            webp_path = library / generate.STILLS_DIR / "a.webp"
            webp_path.parent.mkdir(parents=True)
            webp_path.write_bytes(b"existing-webp")

            def fake_writer(_path: Path, _data: object) -> None:
                raise RuntimeError("manifest write failed")

            with self.assertRaisesRegex(RuntimeError, "manifest write failed"):
                generate.commit_still(
                    FakeImage(payload=b"updated-webp"),
                    scene,
                    catalog,
                    library,
                    manifest_path,
                    width=1280,
                    height=720,
                    quality=82,
                    source="local-laptop",
                    writer=fake_writer,
                )
            self.assertTrue(webp_path.exists())
            self.assertEqual(webp_path.read_bytes(), b"updated-webp")

    def test_preserves_webp_when_rollback_cannot_verify_the_commit(self) -> None:
        catalog = make_catalog("a")
        with tempfile.TemporaryDirectory() as tmp:
            library = Path(tmp)
            manifest = library / generate.MANIFEST_NAME

            def interrupted_writer(path: Path, data: object) -> None:
                generate.write_json_atomic(path, data)
                raise KeyboardInterrupt

            with mock.patch.object(
                generate, "load_manifest", side_effect=[generate.empty_manifest(), PermissionError("manifest busy")]
            ):
                with self.assertRaises(KeyboardInterrupt):
                    generate.commit_still(
                        FakeImage(), catalog.scenes[0], catalog, library, manifest,
                        width=1280, height=720, quality=82, source="local-laptop",
                        writer=interrupted_writer,
                    )

            asset = generate.load_manifest(manifest)["assets"][0]
            self.assertEqual((library / asset["file"]).read_bytes(), b"webp")

    def test_keeps_registered_webp_on_interrupt_right_after_manifest_write(self) -> None:
        catalog = make_catalog("a")
        scene = catalog.scenes[0]
        with tempfile.TemporaryDirectory() as tmp:
            library = Path(tmp)
            manifest_path = library / generate.MANIFEST_NAME
            webp_path = library / generate.STILLS_DIR / "a.webp"

            def committed_then_interrupt(path: Path, data: object) -> None:
                generate.write_json_atomic(path, data)  # manifest lands on disk
                raise KeyboardInterrupt  # Ctrl+C right after the write

            with self.assertRaises(KeyboardInterrupt):
                generate.commit_still(
                    FakeImage(payload=b"new-webp"),
                    scene,
                    catalog,
                    library,
                    manifest_path,
                    width=1280,
                    height=720,
                    quality=82,
                    source="local-laptop",
                    writer=committed_then_interrupt,
                )
            self.assertTrue(webp_path.exists())
            self.assertEqual(webp_path.read_bytes(), b"new-webp")
            manifest = generate.load_manifest(manifest_path)
            self.assertEqual([a["id"] for a in manifest["assets"]], ["a"])
            # A registered frame must not be wiped by the cleanup of the next run.
            self.assertEqual(generate.cleanup_orphan_stills(library, manifest), [])


class CleanupOrphanStillsTest(unittest.TestCase):
    def test_cleanup_leaves_an_unfinished_comfy_import_intact(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            library = Path(tmp)
            manifest_path = library / generate.MANIFEST_NAME
            generate.write_json_atomic(manifest_path, generate.empty_manifest())
            imported = library / "stills/importing.webp"
            imported.parent.mkdir()
            imported.write_bytes(b"imported")
            other = imported.with_name("other.WEBP")
            other.write_bytes(b"other")
            pending = library / "library.json.tmp"
            pending.write_text(json.dumps({"version": 1, "assets": [
                {"id": "importing", "file": "stills/importing.webp", "kind": "still"},
            ]}), encoding="utf-8")

            generate.cleanup_orphan_stills(library, generate.load_manifest(manifest_path))
            self.assertTrue(imported.exists())
            self.assertTrue(other.exists())
            self.assertTrue(pending.exists())
            pending.replace(manifest_path)
            asset = generate.load_manifest(manifest_path)["assets"][0]
            self.assertEqual((library / asset["file"]).read_bytes(), b"imported")

    def test_cleanup_preserves_import_that_replaced_an_abandoned_frame(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            library = Path(tmp)
            manifest = generate.empty_manifest()
            generate.write_json_atomic(library / generate.MANIFEST_NAME, manifest)
            frame = library / "stills/a.webp"
            generate.save_webp(FakeImage(), frame, 82)
            frame.write_bytes(b"replaced by import")
            generate.cleanup_orphan_stills(library, manifest)
            self.assertTrue(frame.exists())
            self.assertEqual(frame.read_bytes(), b"replaced by import")

    def test_removes_orphan_webp_and_tmp_keeps_registered_and_unblocks_existing_ids(self) -> None:
        catalog = make_catalog("a", "custom", "orphan")
        manifest = {
            "version": 1,
            "assets": [
                {"id": "a", "kind": "still", "file": "stills/a.webp"},
                {"id": "custom", "kind": "still", "file": "stills/custom-name.webp"},
                {"id": "c", "kind": "clip", "file": "clips/c.mp4"},
            ],
        }
        with tempfile.TemporaryDirectory() as tmp:
            library = Path(tmp)
            stills = library / generate.STILLS_DIR
            stills.mkdir(parents=True)
            for name in ("a.webp", "custom-name.webp", "orphan.webp", "c.webp"):
                generate.save_webp(FakeImage(), stills / name, 82)
            for name in ("orphan.webp.tmp", "extra.tmp"):
                (stills / name).write_bytes(b"data")
            (library / "library.json123.tmp").write_bytes(b"data")

            self.assertIn("orphan", generate.existing_ids(library, manifest))
            removed = generate.cleanup_orphan_stills(library, manifest)
            self.assertEqual(
                removed,
                [
                    "library.json123.tmp",
                    "stills/a.webp.pending.tmp",
                    "stills/c.webp",
                    "stills/c.webp.pending.tmp",
                    "stills/custom-name.webp.pending.tmp",
                    "stills/orphan.webp",
                    "stills/orphan.webp.pending.tmp",
                    "stills/orphan.webp.tmp",
                ],
            )
            self.assertTrue((stills / "a.webp").exists())
            self.assertTrue((stills / "custom-name.webp").exists())
            self.assertTrue((stills / "extra.tmp").exists())
            for rel in removed:
                self.assertFalse((library / rel).exists(), rel)
            self.assertNotIn("orphan", generate.existing_ids(library, manifest))
            todo = generate.select_scenes(catalog, generate.existing_ids(library, manifest))
            self.assertEqual([s.id for s in todo], ["orphan"])

    def test_dry_run_lists_orphans_without_deleting(self) -> None:
        manifest = generate.empty_manifest()
        with tempfile.TemporaryDirectory() as tmp:
            library = Path(tmp)
            stills = library / generate.STILLS_DIR
            stills.mkdir(parents=True)
            (library / generate.MANIFEST_NAME).write_text(json.dumps(manifest), encoding="utf-8")
            orphan = stills / "orphan.webp"
            tmp_file = library / "library.json999.tmp"
            generate.save_webp(FakeImage(), orphan, 82)
            tmp_file.write_bytes(b"data")

            removed = generate.cleanup_orphan_stills(library, manifest, dry_run=True)
            self.assertEqual(removed, ["library.json999.tmp", "stills/orphan.webp", "stills/orphan.webp.pending.tmp"])
            self.assertTrue(orphan.exists())
            self.assertTrue(tmp_file.exists())

    def test_missing_manifest_with_existing_stills_preserves_files_and_refuses(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            catalog_path = root / "prompts.json"
            catalog_path.write_text(
                json.dumps(
                    {
                        "version": 1,
                        "model": "m",
                        "license": "Apache-2.0",
                        "style": "style.",
                        "scenes": [make_scene_dict("a"), make_scene_dict("existing")],
                    }
                ),
                encoding="utf-8",
            )
            library = root / "library"
            stills = library / generate.STILLS_DIR
            stills.mkdir(parents=True)
            existing = stills / "existing.webp"
            existing.write_bytes(b"keep-me")
            lock_path = root / "gen.lock"

            # Direct cleanup without manifest must not delete existing stills.
            removed = generate.cleanup_orphan_stills(library, generate.empty_manifest())
            self.assertEqual(removed, [])
            self.assertTrue(existing.exists())

            # Working run refuses and preserves existing stills.
            err_buf = io.StringIO()
            with contextlib.redirect_stderr(err_buf):
                rc = generate.main(
                    [
                        "--catalog",
                        str(catalog_path),
                        "--library",
                        str(library),
                        "--ids",
                        "a",
                        "--lock",
                        str(lock_path),
                    ]
                )
            self.assertEqual(rc, 1)
            self.assertIn("library.json is missing", err_buf.getvalue())
            self.assertIn("Restore library.json", err_buf.getvalue())
            self.assertTrue(existing.exists())

            # Dry-run also refuses and preserves existing stills.
            dry_err = io.StringIO()
            with contextlib.redirect_stderr(dry_err):
                rc_dry = generate.main(
                    [
                        "--catalog",
                        str(catalog_path),
                        "--library",
                        str(library),
                        "--ids",
                        "a",
                        "--dry-run",
                    ]
                )
            self.assertEqual(rc_dry, 1)
            self.assertTrue(existing.exists())

    def test_busy_lock_prevents_cleanup_of_active_generator_files(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            catalog_path = root / "prompts.json"
            catalog_path.write_text(
                json.dumps(
                    {
                        "version": 1,
                        "model": "m",
                        "license": "Apache-2.0",
                        "style": "style.",
                        "scenes": [make_scene_dict("in-progress")],
                    }
                ),
                encoding="utf-8",
            )
            library = root / "library"
            stills = library / generate.STILLS_DIR
            stills.mkdir(parents=True)
            (library / generate.MANIFEST_NAME).write_text(
                json.dumps(generate.empty_manifest()), encoding="utf-8"
            )
            in_progress = stills / "in-progress.webp"
            still_tmp = stills / "in-progress.webp.tmp"
            manifest_tmp = library / "library.json.tmp"
            in_progress.write_bytes(b"new-still")
            still_tmp.write_bytes(b"partial")
            manifest_tmp.write_bytes(b"manifest-partial")
            lock_path = root / "gen.lock"

            err_buf = io.StringIO()
            with thermal.FileLock(lock_path):
                with contextlib.redirect_stderr(err_buf):
                    rc = generate.main(
                        [
                            "--catalog",
                            str(catalog_path),
                            "--library",
                            str(library),
                            "--lock",
                            str(lock_path),
                        ]
                    )
            self.assertEqual(rc, thermal.EXIT_REFUSED)
            self.assertTrue(in_progress.exists())
            self.assertTrue(still_tmp.exists())
            self.assertTrue(manifest_tmp.exists())

    def test_missing_library_dir_returns_empty(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            missing = Path(tmp) / "does-not-exist"
            self.assertEqual(generate.cleanup_orphan_stills(missing, generate.empty_manifest()), [])

    def test_main_dry_run_plans_orphan_scene_without_deleting(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            catalog_path = root / "prompts.json"
            catalog_path.write_text(
                json.dumps(
                    {
                        "version": 1,
                        "model": "m",
                        "license": "Apache-2.0",
                        "style": "style.",
                        "scenes": [make_scene_dict("orphan")],
                    }
                ),
                encoding="utf-8",
            )
            library = root / "library"
            stills = library / generate.STILLS_DIR
            stills.mkdir(parents=True)
            orphan = stills / "orphan.webp"
            generate.save_webp(FakeImage(), orphan, 82)
            (library / generate.MANIFEST_NAME).write_text(
                json.dumps(generate.empty_manifest()), encoding="utf-8"
            )

            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = generate.main(
                    ["--catalog", str(catalog_path), "--library", str(library), "--dry-run"]
                )
            output = buf.getvalue()
            self.assertEqual(rc, 0)
            self.assertIn("would clean 2 orphan/temp file(s): stills/orphan.webp, stills/orphan.webp.pending.tmp", output)
            self.assertIn("orphan", output)
            self.assertTrue(orphan.exists())

    def test_gitignore_covers_tool_and_library_tmp(self) -> None:
        ignore = (generate.REPO / ".gitignore").read_text(encoding="utf-8").splitlines()
        self.assertIn("tools/**/*.tmp", ignore)
        self.assertIn("apps/web/public/library/**/*.tmp", ignore)


if __name__ == "__main__":
    unittest.main()
