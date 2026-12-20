# SPDX-License-Identifier: AGPL-3.0-only
import sys
import tempfile
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]/"scripts"))
from build_public import safe_name, copy, replace_once, PKG

class PublicBuildTests(unittest.TestCase):
    def test_only_static_safe_paths(self):
        for path in ("ui/vendor/frameflow/models/sr_lite/model.bin","pkg/vitaslop_web_bg.wasm","LICENSE",".nojekyll","CNAME","ui/public/playback.js"):
            with self.subTest(path=path): self.assertEqual(safe_name(path).as_posix(),path)
        for path in ("../index.html","/index.html","foo/../x.js","a\\b.js","a//b.js","a/.env.local","__input/firmware.zip","__bench/probe.js","__local/open-edge.js","resources/x.bin","inputs/secret.bin","vs0/sys/x.bin","sa0/x.bin","ux0/x.bin","os0/x.bin","game.vpk","libsas.suprx","private.pem","x.js.map","src.rs"):
            with self.subTest(path=path),self.assertRaises(ValueError):safe_name(path)
    def test_no_symlink_or_duplicate(self):
        with tempfile.TemporaryDirectory() as td:
            p=Path(td);src=p/"original";src.write_text("ok");site=p/"site";site.mkdir()
            copy(src,site,"index.html")
            with self.assertRaises(ValueError):copy(src,site,"index.html")
            link=p/"link";link.symlink_to(src)
            with self.assertRaises(ValueError):copy(link,site,"ui/linked.js")
    def test_exact_source_transform(self):
        self.assertEqual(replace_once("abc","b","x"),"axc")
        for text in ("none","old old"):
            with self.assertRaises(ValueError):replace_once(text,"old","new")
    def test_compiled_core_members(self):
        for name in ("pkg/vitaslop_web_bg.wasm","pkg-threads/vitaslop_web.js","pkg/snippets/vitaslop-web-abcd/inline0.js","pkg-threads/build-stamp.txt"):
            self.assertIsNotNone(PKG.fullmatch(name))
        for name in ("pkg-threads/firmware.bin","pkg/raw.js","pkg/../secret.wasm","pkg/snippets/a/../../../key.js"):
            self.assertIsNone(PKG.fullmatch(name))
if __name__=="__main__":unittest.main()
