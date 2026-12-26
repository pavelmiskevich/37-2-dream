"""Integration tests for generate.py ensuring model loading runs through ThermalGuard."""

from __future__ import annotations

import csv
import json
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import generate  # noqa: E402
import thermal  # noqa: E402


def _write_test_catalog(path: Path) -> None:
    catalog = {
        "version": 1,
        "model": generate.MODEL_ID,
        "license": generate.MODEL_LICENSE,
        "style": "Realistic 35mm film photograph.",
        "scenes": [
            {
                "id": "yard-test-frame",
                "priority": 1,
                "tags": {
                    "location": "yard",
                    "motifs": [],
                    "people": "none",
                    "mood": "calm",
                    "time": "night",
                },
                "scene": "An empty courtyard at night.",
            }
        ],
    }
    path.write_text(json.dumps(catalog), encoding="utf-8")


class _FakeImage:
    def save(self, path: Path, **kwargs: object) -> None:
        Path(path).write_bytes(b"RIFFfakeWEBP")


class GenerateThermalGuardTest(unittest.TestCase):
    def test_load_transformer_runs_through_thermal_guard(self) -> None:
        received_watchdogs: list[object] = []

        class FakeGenerator:
            def __init__(self, *args: object, **kwargs: object) -> None:
                self.torch = object()

            def encode(self, prompts: dict[str, str], guard: thermal.ThermalGuard) -> None:
                pass

            def load(self, watchdog: thermal.Watchdog | None = None) -> None:
                received_watchdogs.append(watchdog)
                assert watchdog is not None
                watchdog.check()

            def generate(self, *args: object, watchdog: thermal.Watchdog, **kwargs: object) -> _FakeImage:
                watchdog.check()
                return _FakeImage()

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            catalog_path = root / "prompts.json"
            library_dir = root / "library"
            log_path = root / "thermal.csv"
            lock_path = root / ".generate.lock"
            _write_test_catalog(catalog_path)

            with (
                mock.patch.object(generate, "Generator", FakeGenerator),
                mock.patch.object(generate, "_device_memory", return_value=None),
                mock.patch.object(generate, "_process_peak_gib", return_value=None),
                mock.patch.object(thermal.WindowsThermalZoneSensor, "read", return_value=60.0),
                mock.patch.object(thermal.sys, "platform", "linux"),
                mock.patch.object(thermal, "power_status", return_value=thermal.POWER_AC) as mock_power,
            ):
                rc = generate.main(
                    [
                        "--catalog",
                        str(catalog_path),
                        "--library",
                        str(library_dir),
                        "--log",
                        str(log_path),
                        "--lock",
                        str(lock_path),
                        "--duty",
                        "0",
                        "--poll-interval",
                        "0.05",
                        "--no-embed-cache",
                        "--limit",
                        "1",
                    ]
                )

            self.assertEqual(rc, 0)
            self.assertGreater(mock_power.call_count, 0)
            self.assertEqual(len(received_watchdogs), 1)
            self.assertIsInstance(received_watchdogs[0], thermal.Watchdog)
            with log_path.open(newline="", encoding="utf-8") as fh:
                rows = list(csv.DictReader(fh))
            event_pairs = [(row["event"], row["frame"]) for row in rows]
            self.assertIn(("work", "load-transformer"), event_pairs)
            self.assertIn(("frame", "yard-test-frame"), event_pairs)
            self.assertLess(
                event_pairs.index(("work", "load-transformer")),
                event_pairs.index(("frame", "yard-test-frame")),
            )

    def test_load_transformer_thermal_abort_stops_before_generation(self) -> None:
        generate_called = False
        # start() -> 60, initial wait_until_cool() -> 60, load before_frame() -> 60,
        # watchdog mid-load -> 95.
        readings = iter([60.0, 60.0, 60.0, 95.0])

        def fake_read(self: thermal.WindowsThermalZoneSensor) -> float:
            try:
                return next(readings)
            except StopIteration:
                return 95.0

        class FakeGenerator:
            def __init__(self, *args: object, **kwargs: object) -> None:
                self.torch = object()

            def encode(self, prompts: dict[str, str], guard: thermal.ThermalGuard) -> None:
                pass

            def load(self, watchdog: thermal.Watchdog | None = None) -> None:
                assert watchdog is not None
                deadline = time.monotonic() + 2.0
                while time.monotonic() < deadline:
                    watchdog.check()
                    time.sleep(0.01)

            def generate(self, *args: object, **kwargs: object) -> _FakeImage:
                nonlocal generate_called
                generate_called = True
                return _FakeImage()

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            catalog_path = root / "prompts.json"
            library_dir = root / "library"
            log_path = root / "thermal.csv"
            lock_path = root / ".generate.lock"
            _write_test_catalog(catalog_path)

            with (
                mock.patch.object(generate, "Generator", FakeGenerator),
                mock.patch.object(generate, "_device_memory", return_value=None),
                mock.patch.object(generate, "_process_peak_gib", return_value=None),
                mock.patch.object(thermal.WindowsThermalZoneSensor, "read", fake_read),
                mock.patch.object(thermal.sys, "platform", "linux"),
                mock.patch.object(thermal, "power_status", return_value=thermal.POWER_AC) as mock_power,
            ):
                rc = generate.main(
                    [
                        "--catalog",
                        str(catalog_path),
                        "--library",
                        str(library_dir),
                        "--log",
                        str(log_path),
                        "--lock",
                        str(lock_path),
                        "--duty",
                        "0",
                        "--poll-interval",
                        "0.02",
                        "--no-embed-cache",
                        "--limit",
                        "1",
                    ]
                )

            self.assertEqual(rc, thermal.EXIT_THERMAL_ABORT)
            self.assertGreater(mock_power.call_count, 0)
            self.assertFalse(generate_called)
            with log_path.open(newline="", encoding="utf-8") as fh:
                rows = list(csv.DictReader(fh))
            self.assertTrue(
                any(row["event"] == "abort" and row["frame"] == "load-transformer" for row in rows),
                rows,
            )


if __name__ == "__main__":
    unittest.main()
