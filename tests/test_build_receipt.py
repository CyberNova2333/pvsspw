# SPDX-License-Identifier: AGPL-3.0-only
"""Exercise source/compiled-output provenance with a real temporary Git checkout."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import build_public as public
import build_vitaslop as core


BUILDER = '''from pathlib import Path
import os
root = Path.cwd().parents[1]
for kind in ("pkg", "pkg-threads"):
    if kind == "pkg-threads" and os.environ.get("FAIL_MT"):
        raise RuntimeError("multithread compilation failed")
    folder = Path("web") / kind
    folder.mkdir(parents=True, exist_ok=True)
    source = (root / "source.rs").read_bytes()
    (folder / "vitaslop_web_bg.wasm").write_bytes(source + kind.encode())
    (folder / "vitaslop_web.js").write_bytes(source + b"glue")
    (folder / "build-stamp.txt").write_bytes(source + b"stamp")
    snippet = folder / "snippets/vitaslop-web-test/inline0.js"
    snippet.parent.mkdir(parents=True, exist_ok=True)
    snippet.write_bytes(source + b"snippet")
if os.environ.get("DRIFT_SOURCE"):
    (root / "source.rs").write_text("unexpected concurrent edit\\n")
'''


class BuildReceiptTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.source = self.root / "source"
        self.source.mkdir()
        self.web = self.source / "projects/vitaslop-web/web"
        self.web.mkdir(parents=True)
        self.run_git("init", "-q")
        (self.source / ".gitignore").write_text("pkg/\npkg-threads/\n")
        (self.source / "source.rs").write_text("old core\n")
        (self.web.parent / "build.mjs").write_text(BUILDER)
        (self.web / "worker.js").write_text("export {};\n")
        shader = self.source / core.GXP_PROBE_SOURCE
        shader.parent.mkdir(parents=True)
        shader.write_text("old shader\n")
        self.run_git("add", ".")
        self.run_git("-c", "user.name=Receipt Test", "-c", "user.email=receipt@example.invalid",
                     "-c", "commit.gpgsign=false", "commit", "-qm", "fixture")
        self.commit = self.run_git("rev-parse", "HEAD").strip()
        (self.source / "source.rs").write_text("new core\n")
        shader.write_text("new shader\n")
        self.patch = self.root / "portable.patch"
        self.patch.write_text(self.run_git("diff"))
        self.run_git("checkout", "--", ".")
        self.patches = [self.patch]
        for patcher in (mock.patch.dict(core.UPSTREAM, {"deploymentCommit": self.commit}),
                        mock.patch.object(core, "PORTABLE_INTEGER_SHADERS", self.patch),
                        mock.patch.object(public, "PUBLIC_PATCHES", self.patches)):
            patcher.start()
            self.addCleanup(patcher.stop)

    def run_git(self, *args):
        return subprocess.check_output(["git", "-C", str(self.source), *args], text=True)

    def compile(self, patches=None, **env):
        if patches is None:
            patches = self.patches
        core.apply_stack(["git", "-C", str(self.source)], patches)
        core.run_core_build(self.source, patches, env=dict(os.environ, **env), node=sys.executable)

    def preview(self):
        public.assemble(self.source, self.root / "output", test_build=True)

    def test_receipt_binds_both_bundles_nested_glue_and_shader(self):
        self.compile()
        receipt = core.validate_build_receipt(self.source, self.patches)
        self.assertEqual(receipt["inputs"]["upstream"], self.commit)
        self.assertEqual(receipt["inputs"]["patches"][0]["sha256"], core.sha(self.patch))
        self.assertEqual(len(receipt["outputs"]), 9)
        self.assertIn(core.GXP_PROBE_SOURCE, receipt["outputs"])
        self.assertEqual(json.loads(core.receipt_path(self.source).read_text()), receipt)

    def test_preview_does_not_patch_source_or_relabel_old_wasm(self):
        self.compile([])
        old_wasm = (self.web / "pkg/vitaslop_web_bg.wasm").read_bytes()
        with self.assertRaisesRegex(ValueError, "exactly match"):
            self.preview()
        self.assertEqual((self.source / "source.rs").read_text(), "old core\n")
        self.assertEqual((self.web / "pkg/vitaslop_web_bg.wasm").read_bytes(), old_wasm)
        self.assertFalse((self.root / "output").exists())

    def test_new_source_with_old_compiled_bundles_is_rejected(self):
        self.compile([])
        core.apply_stack(["git", "-C", str(self.source)], self.patches)
        with self.assertRaisesRegex(ValueError, "receipt does not match"):
            self.preview()
        self.assertFalse((self.root / "output").exists())

    def test_complete_source_without_receipt_is_rejected(self):
        core.apply_stack(["git", "-C", str(self.source)], self.patches)
        with self.assertRaisesRegex(ValueError, "Missing or invalid"):
            self.preview()

    def test_each_published_core_output_is_checked(self):
        self.compile()
        for folder in ("pkg", "pkg-threads"):
            for name in ("vitaslop_web_bg.wasm", "vitaslop_web.js", "build-stamp.txt",
                         "snippets/vitaslop-web-test/inline0.js"):
                path = self.web / folder / name
                original = path.read_bytes()
                with self.subTest(folder=folder, name=name):
                    path.write_bytes(b"stale or modified output")
                    with self.assertRaisesRegex(ValueError, "receipt does not match"):
                        core.validate_build_receipt(self.source, self.patches)
                path.write_bytes(original)

    def test_source_and_shader_drift_are_rejected(self):
        self.compile()
        for name in ("source.rs", core.GXP_PROBE_SOURCE):
            path = self.source / name
            original = path.read_bytes()
            with self.subTest(name=name):
                path.write_text("uncompiled source change\n")
                with self.assertRaisesRegex(ValueError, "exactly match"):
                    core.validate_build_receipt(self.source, self.patches)
            path.write_bytes(original)

    def test_patch_digest_change_with_same_tree_is_rejected(self):
        self.compile()
        self.patch.write_text(self.patch.read_text() + "\n")
        with self.assertRaisesRegex(ValueError, "receipt does not match"):
            core.validate_build_receipt(self.source, self.patches)

    def test_failed_second_bundle_invalidates_prior_receipt(self):
        self.compile()
        with self.assertRaises(subprocess.CalledProcessError):
            self.compile(FAIL_MT="1")
        self.assertFalse(core.receipt_path(self.source).exists())
        with self.assertRaisesRegex(ValueError, "Missing or invalid"):
            core.validate_build_receipt(self.source, self.patches)

    def test_source_change_during_compilation_does_not_get_a_receipt(self):
        with self.assertRaisesRegex(ValueError, "exactly match"):
            self.compile(DRIFT_SOURCE="1")
        self.assertFalse(core.receipt_path(self.source).exists())

    def test_historical_patch_stack_does_not_require_new_shader(self):
        self.compile([])
        receipt = core.validate_build_receipt(self.source, [])
        self.assertNotIn(core.GXP_PROBE_SOURCE, receipt["outputs"])

    def test_untracked_source_and_extra_output_invalidate_receipt(self):
        self.compile()
        added = self.source / "unexpected.rs"
        added.write_text("unexpected build input\n")
        with self.assertRaisesRegex(ValueError, "exactly match"):
            core.validate_build_receipt(self.source, self.patches)
        added.unlink()
        (self.web / "pkg/extra.js").write_text("unexpected build output\n")
        with self.assertRaisesRegex(ValueError, "receipt does not match"):
            core.validate_build_receipt(self.source, self.patches)

    def test_packaged_bytes_must_match_even_if_source_is_restored(self):
        self.compile()
        receipt = core.validate_build_receipt(self.source, self.patches)
        # Small, independent product files exercise the real assembly routine
        # without requiring cached players, commercial inputs or Rust tooling.
        root, cache = self.root / "product", self.root / "cache"
        product_files = {
            "web/index.html": '<html lang="zh-CN"><head></head><script type="module" src="/ui/shell.js"></script>'
                              '<iframe src="/engine.html"></iframe>本地工作台沿用 PPSSPW<div class="about-links"></div>',
            "web/engine.html": '<html lang="zh-CN"><script src="/__bench/probe.js"></script>',
            "bench/capture-game.js": "(softwarePresent || readbackQuery.has('captureGame'))\n"
                                     "      const surface = new OffscreenCanvas\n    } catch (error) {}",
            "bench/worker-probe.js": "export {};",
            "web/vitaslop-license.txt": "fixture license",
        }
        for name in ("public/anti-claude.js", "public/bootstrap.js", "public/playback.js", "public/coi.js", "save-dialog.js",
                     "library-lock.js", "library-lock-worker.js"):
            product_files["web/" + name] = "export {};"
        for name in public.NOTICE:
            product_files[name] = "fixture notice"
        for name, content in product_files.items():
            path = root / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content)
        public.git(root, "init", "-q")
        public.git(root, "add", ".")
        public.git(root, "-c", "user.name=Receipt Test", "-c", "user.email=receipt@example.invalid",
                   "-c", "commit.gpgsign=false", "commit", "-qm", "product fixture")
        baseline = cache / "players/vitaslop"
        baseline.mkdir(parents=True)
        (baseline / "player.js").write_text('import audio from "./audio.js";import touch from "./touchpad.js";')
        (baseline / "audio.js").write_text("await context.resume().catch(() => {});")
        baseline_files = {path.name: core.sha(path) for path in baseline.iterdir()}
        with (mock.patch.object(public, "ROOT", root), mock.patch.object(public, "CACHE", cache),
              mock.patch.dict(core.UPSTREAM, {"files": baseline_files})):
            # A complete undisturbed build remains publishable.
            public.assemble(self.source, self.root / "accepted", test_build=True)
            targets = [name.removeprefix("projects/vitaslop-web/web/") for name in receipt["outputs"]
                       if name.startswith("projects/vitaslop-web/web/")]
            targets.append("probe-gxp-f16.wgsl")
            original_copy = public.copy
            for index, target in enumerate(targets):
                copied = []
                def copy_then_restore(source, site, name):
                    if name != target:
                        return original_copy(source, site, name)
                    before = source.read_bytes()
                    try:
                        source.write_bytes(b"transient different compiled output")
                        original_copy(source, site, name)
                    finally:
                        source.write_bytes(before)
                    copied.append(name)
                    # The old source-only check passes after restoration, even
                    # though the staged destination contains different bytes.
                    self.assertEqual(core.validate_build_receipt(self.source, self.patches), receipt)
                out = self.root / ("rejected-" + str(index))
                with self.subTest(target=target), mock.patch.object(public, "copy", side_effect=copy_then_restore):
                    with self.assertRaisesRegex(ValueError, "packaged core output does not match build receipt"):
                        public.assemble(self.source, out, test_build=True)
                    self.assertEqual(copied, [target])
                    self.assertFalse(out.exists())
                    self.assertEqual(core.validate_build_receipt(self.source, self.patches), receipt)


if __name__ == "__main__":
    unittest.main()
