"""Build offline helpers after installing the documented development dependencies."""
from pathlib import Path
from tempfile import TemporaryDirectory
import subprocess
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parents[1]


def bundle(name, root, files):
    with TemporaryDirectory(dir=ROOT / "scripts") as temp:
        target = Path(temp) / (name + ".zip")
        with ZipFile(target, "w") as archive:
            for rel in sorted(files):
                path = root / rel
                if not path.is_file() or path.is_symlink() or not path.resolve().is_relative_to(root.resolve()):
                    raise ValueError("Unexpected helper input")
                entry = ZipInfo(rel)
                entry.create_system = 3
                entry.external_attr = 0o100644 << 16
                archive.writestr(entry, path.read_bytes(), compress_type=ZIP_DEFLATED)
        target.replace(ROOT / "scripts" / target.name)


if __name__ == "__main__":
    bundle("voice-lab", ROOT / "workshops/voice-lab", ['README.md', 'audio_io.py', 'engines.py', 'server.py', 'worker.py', 'hardware.py', 'owned_cuda.py', 'model_setup.py', 'start.py', 'install_fishy.py', 'fishy_singing.py', 'test_offline.py', 'test_hardware.py', 'test_model_setup.py'])
    bundle("dsh-models", ROOT / "workshops/dsh-models", ['install.py', 'README.md', '模型来源.md', 'dsh_models/__init__.py', 'dsh_models/helper.py', 'dsh_models/catalog.json'])
    with TemporaryDirectory(dir=ROOT / "scripts") as tmp:
        folder = Path(tmp)
        subprocess.run(["node", "scripts/web-art-pack.mjs", "--out-dir", tmp], cwd=ROOT, check=True)
        bundle("web-art-desktop", folder, [p.relative_to(folder).as_posix()
                                           for p in folder.rglob("*") if p.is_file()])
