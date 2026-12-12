"""CPU regression tests for the transactional TE policy installer.

Builds a throw-away ComfyUI tree from the pristine pre-images, then exercises install,
idempotence, --check, partial repair, stale backups, revert verification and the
transactional rollback.

    python3 local/test-te-installer.py -v
"""
from __future__ import annotations

import hashlib
import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
INSTALLER = ROOT / "local/patch-te-quantized-prefill.py"
COMFY = Path("/home/zardoz/comfyui-vanilla-gfx1151/ComfyUI")
PRISTINE = {
    "comfy/sd1_clip.py": COMFY / "comfy/sd1_clip.py.orig-riverfield-te",
    "custom_nodes/comfyui-h3-text-encoders/nodes.py":
        COMFY / "custom_nodes/comfyui-h3-text-encoders/nodes.py.orig-riverfield-te",
}
STATE = ".riverfield-te-state.json"


def load_installer():
    spec = importlib.util.spec_from_file_location("te_installer", INSTALLER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


class InstallerTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        for rel, source in PRISTINE.items():
            target = self.root / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(source.read_bytes())

    def tearDown(self):
        self.tmp.cleanup()

    def run_installer(self, *args) -> subprocess.CompletedProcess:
        return subprocess.run([sys.executable, str(INSTALLER), str(self.root), *args],
                              capture_output=True, text=True)

    def target(self, rel: str) -> Path:
        return self.root / rel

    def snapshot(self) -> dict[str, str]:
        return {str(p.relative_to(self.root)): digest(p)
                for p in self.root.rglob("*") if p.is_file()}

    def test_install_writes_state_and_backups(self):
        result = self.run_installer()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        for rel in PRISTINE:
            patched = self.target(rel).read_text()
            self.assertIn("_rf_te" if "sd1_clip" in rel else "_rf_selective_donor", patched)
            backup = self.target(rel).with_name(self.target(rel).name + ".orig-riverfield-te")
            self.assertTrue(backup.is_file())
            self.assertEqual(backup.read_bytes(), PRISTINE[rel].read_bytes())
            sidecar = backup.with_name(backup.name + ".json")
            meta = json.loads(sidecar.read_text())
            self.assertEqual(meta["sourceSha256"], digest(PRISTINE[rel]))
        state = json.loads((self.root / STATE).read_text())
        self.assertEqual(len(state["entries"]), 2)
        for entry in state["entries"]:
            self.assertEqual(entry["patchedSha256"], digest(self.root / entry["target"]))
            self.assertEqual(entry["backupSha256"], entry["sourceSha256"])

    def test_second_install_is_idempotent(self):
        self.run_installer()
        before = self.snapshot()
        result = self.run_installer()
        self.assertEqual(result.returncode, 0)
        self.assertEqual(before, self.snapshot())

    def test_check_never_writes(self):
        before = self.snapshot()
        result = self.run_installer("--check")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(before, self.snapshot())
        self.assertFalse((self.root / STATE).exists())

    def test_partial_install_is_reported_and_repaired(self):
        # patch only the second target, as a half-finished install would
        subprocess.run(["patch", "-p1", "--silent", "-i",
                        str(ROOT / "patches/production/te-selective-donor.patch")],
                       cwd=self.root, check=True)
        check = self.run_installer("--check")
        self.assertEqual(check.returncode, 0, check.stdout)
        self.assertIn("PARTIEL", check.stdout)
        result = self.run_installer()
        self.assertEqual(result.returncode, 0, result.stdout)
        self.assertIn("_rf_te_full_precision_mm", self.target("comfy/sd1_clip.py").read_text())
        self.assertIn("_rf_selective_donor",
                      self.target("custom_nodes/comfyui-h3-text-encoders/nodes.py").read_text())

    def test_preflight_failure_leaves_everything_untouched(self):
        target = self.target("custom_nodes/comfyui-h3-text-encoders/nodes.py")
        target.write_text("this is no longer the file the patch expects\n")
        before = self.snapshot()
        result = self.run_installer()
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(before, self.snapshot(), "a failed preflight must not touch either file")
        self.assertFalse((self.root / STATE).exists())

    def test_rollback_restores_both_targets(self):
        module = load_installer()
        pre = {rel: (self.root / rel).read_bytes() for rel in PRISTINE}
        survey = [{"target": self.root / rel, "rel": rel} for rel in PRISTINE]
        for rel in PRISTINE:
            (self.root / rel).write_text("half applied\n")
        backup = self.target("comfy/sd1_clip.py").with_name(
            "sd1_clip.py.orig-riverfield-te")
        backup.write_text("backup\n")
        module.rollback(self.root, survey, pre, [backup], "injected failure")
        for rel in PRISTINE:
            self.assertEqual((self.root / rel).read_bytes(), pre[rel])
        self.assertFalse(backup.exists())
        self.assertFalse((self.root / STATE).exists())

    def test_revert_refuses_when_the_patched_file_changed(self):
        self.run_installer()
        target = self.target("comfy/sd1_clip.py")
        backup = target.with_name("sd1_clip.py.orig-riverfield-te")
        target.write_text(target.read_text() + "\n# local edit after install\n")
        edited = digest(target)
        result = self.run_installer("--revert")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("MODIFIED", result.stdout + result.stderr)
        self.assertEqual(digest(target), edited)
        self.assertTrue(backup.is_file(), "the backup must survive a refused revert")

    def test_revert_refuses_without_provenance(self):
        self.run_installer()
        (self.root / STATE).unlink()
        result = self.run_installer("--revert")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("provenance", result.stdout)
        for rel in PRISTINE:
            self.assertNotEqual((self.root / rel).read_bytes(), PRISTINE[rel].read_bytes())

    def test_revert_refuses_a_tampered_backup(self):
        self.run_installer()
        backup = self.target("comfy/sd1_clip.py").with_name("sd1_clip.py.orig-riverfield-te")
        backup.write_bytes(backup.read_bytes() + b"\n# tampered\n")
        result = self.run_installer("--revert")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("empreinte", result.stdout)
        self.assertIn("_rf_te", self.target("comfy/sd1_clip.py").read_text())

    def test_rollback_preserves_a_pre_existing_state(self):
        self.run_installer()
        prior = (self.root / STATE).read_bytes()
        module = load_installer()
        pre = {rel: (self.root / rel).read_bytes() for rel in PRISTINE}
        survey = [{"target": self.root / rel, "rel": rel} for rel in PRISTINE]
        for rel in PRISTINE:
            (self.root / rel).write_text("half applied\n")
        module.rollback(self.root, survey, pre, [], "injected", prior)
        self.assertEqual((self.root / STATE).read_bytes(), prior)

    def test_check_reports_a_modified_patched_file(self):
        self.run_installer()
        target = self.target("comfy/sd1_clip.py")
        target.write_text(target.read_text() + "\n# edited after install\n")
        result = self.run_installer("--check")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("MODIFIED", result.stdout)

    def test_revert_restores_pristine_and_archives_state(self):
        self.run_installer()
        result = self.run_installer("--revert")
        self.assertEqual(result.returncode, 0, result.stdout)
        for rel in PRISTINE:
            self.assertEqual((self.root / rel).read_bytes(), PRISTINE[rel].read_bytes())
        self.assertFalse((self.root / STATE).exists())
        self.assertTrue(list(self.root.glob(STATE + ".reverted-*")),
                        "provenance must be archived, not discarded")

    def test_stale_backup_never_overwrites_a_newer_upstream(self):
        self.run_installer()
        updated = PRISTINE["comfy/sd1_clip.py"].read_bytes() + b"# upstream update\n"
        self.target("comfy/sd1_clip.py").write_bytes(updated)
        result = self.run_installer()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("stale", result.stdout)
        stale = list(self.root.glob("comfy/sd1_clip.py.orig-riverfield-te.stale-*"))
        self.assertTrue(stale, "the superseded backup must be archived, not reused")
        backup = self.target("comfy/sd1_clip.py").with_name(
            "sd1_clip.py.orig-riverfield-te")
        self.assertEqual(backup.read_bytes(), updated)
        revert = self.run_installer("--revert")
        self.assertEqual(revert.returncode, 0, revert.stdout)
        self.assertEqual(self.target("comfy/sd1_clip.py").read_bytes(), updated)

    def test_damaged_marker_set_is_detected(self):
        target = self.target("comfy/sd1_clip.py")
        text = target.read_text()
        # keep exactly one of the two markers
        target.write_text("_rf_te_full_precision_mm\n" + text)
        result = self.run_installer("--check")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("DAMAGED", result.stdout)


if __name__ == "__main__":
    unittest.main()
