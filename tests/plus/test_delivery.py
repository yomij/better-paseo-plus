"""在临时目录模拟发布、失败重载和回滚，不接触真实的 Paseo。"""
import json
import sys
import tempfile
import unittest
import zipfile
from unittest.mock import patch
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts/plus"))
from delivery import status, activate, digest, rollback_source, validate_current
from package_plus import PLUGIN, dependency_paths, make_zip


class DeliveryTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.state = self.root / "current.json"
        self.live, self.stage = self.root / "live", self.root / "stage"
        for index, folder in enumerate((self.live, self.stage)):
            folder.mkdir()
            (folder / "paseo-plugin.json").write_text(json.dumps({"id": PLUGIN}))
            (folder / "code").write_text(str(index))
        self.before, self.after = digest(self.live), digest(self.stage)

    def switch(self, reload=lambda: None):
        activate(self.live, self.stage, self.state, self.before, reload)

    @patch("delivery.subprocess.check_output")
    def test_recovery_only_accepts_failure_on_the_same_enabled_install(self, ls):
        info = {"id": PLUGIN, "status": "failed", "enabled": True, "error": "load failed",
                "path": str(self.live), "installation": {"identity": {"kind": "directory", "path": str(self.live)}}}
        ls.return_value = json.dumps([info])
        with self.assertRaises(ValueError):
            status(self.root, self.live)
        status(self.root, self.live, recovering=True)
        for change in [{"id": "better-paseo"}, {"path": "elsewhere"}, {"enabled": False}]:
            ls.return_value = json.dumps([{**info, **change}])
            with self.assertRaises(ValueError):
                status(self.root, self.live, recovering=True)

    def test_deploy_then_rollback(self):
        self.assertEqual(validate_current(self.live, self.state, self.before), self.before)
        self.switch()
        self.assertEqual(digest(self.live), self.after)
        rollback_source(self.state, self.stage)
        activate(self.live, self.stage, self.state, self.after, lambda: None)
        self.assertEqual(digest(self.live), self.before)

    def test_reload_failure_restores_original_and_reloads_it(self):
        seen = []

        def reload():
            seen.append(digest(self.live))
            if len(seen) == 1:
                raise RuntimeError("fake reload error")
        with self.assertRaises(RuntimeError):
            self.switch(reload)
        self.assertEqual(seen, [self.after, self.before])
        self.assertFalse(self.state.exists())

    def test_protect_untracked_and_changed_install(self):
        with self.assertRaises(ValueError):
            validate_current(self.live, self.state)
        self.switch()
        (self.live / "extra").write_text("DIY")
        with self.assertRaises(ValueError):
            validate_current(self.live, self.state)
        self.assertEqual((self.live / "extra").read_text(), "DIY")

    def test_reject_invalid_plugin_and_changed_backup(self):
        (self.stage / "paseo-plugin.json").write_text('{"id":"better-paseo"}')
        with self.assertRaises(ValueError):
            self.switch()
        self.assertEqual(digest(self.live), self.before)
        (self.stage / "paseo-plugin.json").write_text(json.dumps({"id": PLUGIN}))
        self.switch()
        old = self.root / json.loads(self.state.read_text())["backup"] / "before"
        (old / "code").write_text("changed")
        with self.assertRaises(ValueError):
            rollback_source(self.state, self.stage)

    def test_repeat_does_not_replace_rollback_point(self):
        self.switch()
        before = self.state.read_bytes()
        rollback_source(self.state, self.stage)
        (self.stage / "code").write_text("1")
        activate(self.live, self.stage, self.state, self.after, lambda: self.fail("unnecessary reload"))
        self.assertEqual(self.state.read_bytes(), before)

    def test_zip_does_not_include_sibling_files(self):
        a, b = self.root / "a.zip", self.root / "b.zip"
        self.assertEqual(make_zip(self.stage, a), make_zip(self.stage, b))
        with zipfile.ZipFile(a) as z:
            self.assertEqual(z.read(PLUGIN + "/code"), b"1")
            self.assertEqual(len(z.namelist()), 2)

    def test_locked_nested_dependencies_and_no_dev_tree(self):
        packages = {"node_modules/a": {"dependencies": {"b": "1"}},
                    "node_modules/a/node_modules/b": {}, "node_modules/b": {}, "node_modules/dev": {}}
        self.assertEqual(dependency_paths({"packages": packages}, ["a"]),
                         ["node_modules/a", "node_modules/a/node_modules/b"])
