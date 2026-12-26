"""Synthetic tarballs only. Never contact GitHub or restart a service."""
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import tarfile
import tempfile
import time
import unittest
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("update", Path(__file__).with_name("companion-update.py"))
update = importlib.util.module_from_spec(spec)
spec.loader.exec_module(update)
NEIGHBORHOOD = "assets/maps/neighborhood.webp"


class UpdateTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.plugin = self.home / "plugin"
        self.folder = self.home / "data/updates"
        self.folder.mkdir(parents=True)
        self.files = {key: b"public" for key in update.MODERN}
        items = []
        for n in range(1, 101):
            key = f"{n:03d}"
            data = b"GIF89a" + key.encode()
            self.files[f"assets/dafeiyu/{key}.gif"] = data
            items.append(dict(id=key, title=key, category="example", meaning="sample",
                              sha256=hashlib.sha256(data).hexdigest()))
        self.files["assets/dafeiyu/catalog.json"] = json.dumps(dict(
            source="https://github.com/diwer/ai-biaoqingbao",
            revision="f8419bba91dbb5e40a6dcb9416ffa7d25f15243c", items=items)).encode()

    def archive(self, entries, revision=182, link=None):
        version = f"0.1.0-m{revision}" if isinstance(revision, int) else revision
        name = f"dsh-companion-{version}.tgz"
        url = f"https://github.com/{update.REPO}/releases/download/v{version}/{name}"
        path = self.folder / "release.tgz"
        with tarfile.open(path, "w:gz") as tar:
            for key in entries:
                entry = tarfile.TarInfo("package/" + key)
                data = self.files.get(key, b"legacy")
                if key == "package.json":
                    data = json.dumps(dict(name="dsh-companion", version=version)).encode()
                if key == link:
                    entry.type = tarfile.SYMTYPE
                    entry.linkname = "../outside"
                    data = b""
                entry.size = len(data)
                tar.addfile(entry, io.BytesIO(data))
        digest = "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest()
        asset = dict(name=name, browser_download_url=url, size=path.stat().st_size, digest=digest)
        release = dict(tag_name="v" + version, draft=False, prerelease=False, assets=[asset])
        ticket = {"from": f"0.1.0-m{revision-1}" if isinstance(revision, int) else '1.1.0', "timestamp": int(time.time()*1000),
                  "version": version, "size": asset["size"], "digest": digest}
        return ticket, release

    def test_exact_release(self):
        self.assertEqual(len(update.MODERN), 152)
        self.assertIn(NEIGHBORHOOD, update.RUNTIME)
        ticket, release = self.archive(self.files)
        result = update.verified_files(self.folder, ticket, release)
        self.assertEqual(set(result), update.MODERN)
        self.assertFalse(any(key.startswith("persona/packs/original/") for key in result))
        with self.assertRaises(ValueError):
            update.verified_files(self.folder, {**ticket, "digest": "invalid"}, release)

    def test_stable_upgrade_keeps_private_assets_and_checks_guide(self):
        for key in update.LIB:
            path = self.plugin / key
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(b'previous')
        update.save(self.plugin / 'package.json', {'name': 'dsh-companion', 'version': '1.1.0'})
        with self.assertRaises(ValueError):
            update.verified_files(self.folder, *self.archive(self.files, '1.1.3'))
        images = self.plugin / 'assets/identity'
        images.mkdir(parents=True)
        (images / 'classic.jpg').write_bytes(b'old image')
        (images / 'profile.jpg').write_bytes(b'portrait')
        persistent = self.home / 'data/identity'
        persistent.mkdir()
        (persistent / 'classic.jpg').write_bytes(b'new image')
        ticket, release = self.archive([*self.files, update.GUIDE], '1.1.3')
        with patch.object(update, 'latest', return_value=release):
            update.prepare(self.home, self.folder, ticket)
        swap = update.load(self.folder / 'swap.json')
        self.assertEqual(swap['portraits'], update.portrait_inventory(self.home))
        self.assertEqual((persistent / 'classic.jpg').read_bytes(), b'new image')
        self.assertEqual((persistent / 'profile.jpg').read_bytes(), b'portrait')
        update.verify_stage(self.plugin, swap['inventory'])
        (self.plugin / update.GUIDE).write_bytes(b'corrupt')
        with self.assertRaises(ValueError):
            update.verify_stage(self.plugin, swap['inventory'])
        update.undo(self.home, self.folder)
        self.assertEqual((persistent / 'profile.jpg').read_bytes(), b'portrait')

    def test_reject_extra_partial_duplicate_link_and_bad_catalog(self):
        paths = set(self.files)
        for extra in ("assets/maps/unknown.webp", "assets/maps/../neighborhood.webp", NEIGHBORHOOD,
                      "assets/dafeiyu/000.gif", "assets/dafeiyu/101.gif", "scripts/extra.zip",
                      "persona/packs/original/character.json", "../outside", "assets/dafeiyu/001.gif"):
            with self.subTest(extra=extra), self.assertRaises(ValueError):
                update.verified_files(self.folder, *self.archive([*paths, extra]))
        for missing in (NEIGHBORHOOD, "assets/dafeiyu/100.gif", "assets/dafeiyu/NOTICE.txt",
                        "persona/packs/whale-default/materials/start.md", "scripts/voice-lab.zip",
                        "lib/silk.wasm", "assets/resident/seat.webp"):
            with self.subTest(missing=missing), self.assertRaises(ValueError):
                update.verified_files(self.folder, *self.archive(paths - {missing}))
        for link in (NEIGHBORHOOD, "scripts/voice-lab.zip"):
            with self.subTest(link=link), self.assertRaises(ValueError):
                update.verified_files(self.folder, *self.archive(paths, link=link))
        self.files["assets/dafeiyu/001.gif"] = b"GIF89achanged"
        with self.assertRaises(ValueError):
            update.verified_files(self.folder, *self.archive(paths))

    def test_old_installations(self):
        for revision, files in [(159, update.REQUIRED | (update.MAPS - {"assets/maps/desktop.webp"})),
                                (175, update.REQUIRED | update.DISTRIBUTION | update.MAPS | update.RESIDENT)]:
            self.assertEqual(set(update.verified_files(self.folder, *self.archive(files, revision))), files)
        with self.assertRaises(ValueError):
            update.verified_files(self.folder, *self.archive(update.REQUIRED | {"assets/resident/a.png"}, 175))

    def test_neighborhood_release_boundary(self):
        previous = set(self.files) - {NEIGHBORHOOD}
        for revision in (176, 181):
            ticket, release = self.archive(previous, revision)
            self.assertEqual(set(update.verified_files(self.folder, ticket, release)), previous)
            with self.assertRaises(ValueError):
                update.verified_files(self.folder, *self.archive(self.files, revision))
        self.files[NEIGHBORHOOD] = b""
        with self.assertRaises(ValueError):
            update.verified_files(self.folder, *self.archive(self.files))

        # A pre-m182 upgrade must only stage files present in that release.
        (self.plugin / "lib").mkdir(parents=True)
        for name in update.LIB:
            (self.plugin / name).write_bytes(b"old")
        ticket, release = self.archive(previous, 181)
        update.save(self.plugin / "package.json", dict(name="dsh-companion", version=ticket["from"]))
        with patch.object(update, "latest", return_value=release):
            update.prepare(self.home, self.folder, ticket)
        self.assertFalse((self.plugin / NEIGHBORHOOD).exists())

    def test_swap_and_undo(self):
        ticket, release = self.archive(self.files)
        saved = ["persona/character.json", "config/settings", "plugin/cordis.patch.yml",
                 "plugin/persona/packs/original/character.json", "plugin/assets/extra.txt"]
        for relative in saved + ["plugin/" + name for name in update.LIB]:
            dest = self.home / relative
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_text("preserved")
        update.save(self.plugin / "package.json", dict(name="dsh-companion", version=ticket["from"], local=True))
        with patch.object(update, "latest", return_value=release):
            update.prepare(self.home, self.folder, ticket)
            for relative in saved:
                self.assertEqual((self.home / relative).read_text(), "preserved")
            for name in update.RUNTIME | update.WHALE | set(update.LIB):
                self.assertEqual((self.plugin / name).read_bytes(), self.files[name])
            self.assertTrue(update.load(self.plugin / "package.json")["local"])
            update.undo(self.home, self.folder)
            self.assertEqual(update.load(self.plugin / "package.json")["version"], ticket["from"])
            self.assertFalse((self.plugin / "scripts/voice-lab.zip").exists())
            self.assertFalse((self.plugin / NEIGHBORHOOD).exists())
            # An edited template is not merged with the incoming pack.
            existing = self.plugin / update.DEFAULT_PACK
            existing.mkdir(parents=True)
            (existing / "character.json").write_text("local")
            update.prepare(self.home, self.folder, ticket)
            self.assertEqual((existing / "character.json").read_text(), "local")
            self.assertFalse((existing / "materials/start.md").exists())

    def test_block_linked_destinations(self):
        self.plugin.mkdir()
        outside = self.home / "outside"
        outside.mkdir()
        try:
            (self.plugin / "scripts").symlink_to(outside, target_is_directory=True)
        except OSError:
            # Windows without symlink privilege still exercises the non-directory parent check.
            (self.plugin / "scripts").write_text("file")
        with self.assertRaises(ValueError):
            update.stage_assets(self.plugin, ["scripts/voice-lab.zip"], self.files)
        self.assertEqual(list(outside.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
