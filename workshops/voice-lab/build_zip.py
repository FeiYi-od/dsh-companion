"""Build the model-free helper only from reviewed source files."""
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

ROOT = Path(__file__).resolve().parent
DEST = ROOT.parents[1] / "scripts" / "voice-lab.zip"
FILES = ("README.md", "audio_io.py", "engines.py", "server.py", "worker.py", "hardware.py",
         "model_setup.py", "start.py", "install_fishy.py", "fishy_singing.py",
         "test_offline.py", "test_hardware.py", "test_model_setup.py")

if __name__ == "__main__":
    with ZipFile(DEST, "w") as archive:
        for name in FILES:
            source = ROOT / name
            if source.is_symlink() or not source.is_file():
                raise ValueError(name)
            info = ZipInfo(name)
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            archive.writestr(info, source.read_bytes(), compress_type=ZIP_DEFLATED)
    with ZipFile(DEST) as archive:
        assert tuple(archive.namelist()) == FILES and archive.testzip() is None
    print(f"Voice helper ready, {len(FILES)} files, {DEST.stat().st_size} bytes")
