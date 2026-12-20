"""将随附的 DSH 模型助手安装到指定的 ComfyUI。仅使用 Python 标准库。"""

import argparse
import os
import stat
import sys
import tempfile
from datetime import datetime
from pathlib import Path

HERE = Path(__file__).resolve().parent
FILES = ("helper.py", "catalog.json", "__init__.py")


class InstallError(Exception):
    pass


def regular(path, directory=False):
    """区分缺失项和链接（包括 Windows 目录联接、悬空链接）。"""
    try:
        info = path.lstat()
    except FileNotFoundError:
        return False
    reparse = getattr(info, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
    correct_type = stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)
    if reparse or not correct_type or (not directory and info.st_nlink != 1):
        raise InstallError(f"拒绝操作链接或类型不符的路径 {path}")
    return True


def locations():
    for key in ("COMFYUI_ROOT", "COMFYUI_HOME", "COMFYUI_PATH", "COMFYUI_DIR", "COMFYUI_BASE_DIR"):
        value = os.environ.get(key, "").strip().strip('"')
        if value:
            yield Path(value)
    cwd, home = Path.cwd(), Path.home()
    for base in (cwd, cwd.parent, HERE, HERE.parent, home, home / "AI", home / "Documents",
                 home / "Desktop", home / "Downloads", home / "Applications"):
        yield base
        yield base / "ComfyUI_windows_portable"
    if sys.platform == "win32":
        for drive in {cwd.anchor, home.anchor}:
            yield Path(drive)
            yield Path(drive) / "AI"
            yield Path(drive) / "ComfyUI_windows_portable"
    else:
        yield Path("/opt")
        yield Path("/usr/local")


def candidates(bases):
    """只探测明确路径及其 ComfyUI 子目录，不递归扫描硬盘。"""
    found = []
    checked = set()
    for base in bases:
        for candidate in (base, base / "ComfyUI"):
            try:
                root = candidate.expanduser().resolve(strict=True)
                if root in checked or not root.is_dir():
                    continue
                checked.add(root)
                nodes = (root / "custom_nodes").is_dir()
                # 源码版 / 便携版，以及程序与模型目录分离的桌面版。
                source = (root / "main.py").is_file() and (nodes or (root / "folder_paths.py").is_file())
                desktop = nodes and all((root / sub).is_dir() for sub in ("models", "input", "output"))
                if source or desktop:
                    found.append(root)
            except (OSError, RuntimeError, ValueError):
                continue
    return found


def choose(explicit):
    roots = candidates([explicit] if explicit else locations())
    if not roots and explicit is None and sys.stdin.isatty():
        value = input("未找到 ComfyUI，请输入根目录（回车退出） ").strip().strip('"')
        if value:
            roots = candidates([Path(value)])
    if not roots:
        raise InstallError("未识别到 ComfyUI。请指定包含 main.py 的根目录，或桌面版的模型数据根目录。")
    if len(roots) == 1:
        return roots[0]
    print("找到多个 ComfyUI，请确认要安装到哪一个。")
    for number, root in enumerate(roots, 1):
        print(f"  {number}. {root}")
    answer = input("输入编号（回车退出） ").strip()
    if not answer.isdecimal() or len(answer) > 5 or not 1 <= int(answer) <= len(roots):
        raise InstallError("未选择有效编号，已取消。")
    return roots[int(answer) - 1]


def read_files(folder):
    if not regular(folder, directory=True) or not all(regular(folder / name) for name in FILES):
        raise InstallError(f"缺少助手文件，请核对目录 {folder}，不会覆盖不完整的目录。")
    return {name: (folder / name).read_bytes() for name in FILES}


def install(root, dry_run):
    source = read_files(HERE / "dsh_models")
    if not all(source.values()):
        raise InstallError("助手文件为空，请重新取得完整的助手目录。")
    nodes = root / "custom_nodes"
    target = nodes / "dsh_models"
    regular(nodes, directory=True)
    previous = read_files(target) if regular(target, directory=True) else None
    print(f"目标目录  {target}")
    print("发布文件  " + "、".join(FILES))
    if previous == source:
        print("已是相同版本，无需变更。")
        return
    if previous is not None:
        code = previous["__init__.py"] + previous["helper.py"]
        if b"/dsh-models" not in code or b"DSH_MODEL_KEY" not in code:
            raise InstallError("同名目录无法确认属于 DSH 模型助手，已停止。请自行核对，不要直接删除。")
        print(f"升级前将备份旧版三个文件到 {root / 'dsh_models-backup-<时间>-<随机后缀>'}")
    if dry_run:
        print("预演结束，未写入任何文件。")
        return

    nodes.mkdir(exist_ok=True)
    regular(nodes, directory=True)
    with tempfile.TemporaryDirectory(dir=nodes, prefix=".dsh-stage-") as temp:
        stage = Path(temp) / "dsh_models"
        stage.mkdir()
        for name in FILES:
            (stage / name).write_bytes(source[name])
        if previous is None:
            if regular(target, directory=True):
                raise InstallError("目标目录已变化，已停止。")
            stage.rename(target)
        else:
            stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
            backup = Path(tempfile.mkdtemp(dir=root, prefix=f"dsh_models-backup-{stamp}-"))
            for name in FILES:
                (backup / name).write_bytes(previous[name])
            print(f"旧版备份  {backup}")
            if read_files(target) != previous:
                raise InstallError("备份期间目标已变化，未覆盖现有文件。")
            # 保留安装目录中的其他文件。失败时只还原本次已替换且未被再次修改的文件。
            changed = []
            try:
                for name in FILES:
                    destination = target / name
                    if not regular(destination) or destination.read_bytes() != previous[name]:
                        raise InstallError(f"升级期间文件已变化，已停止 {destination}")
                    (stage / name).replace(destination)
                    changed.append(name)
            except (OSError, InstallError, KeyboardInterrupt):
                for name in reversed(changed):
                    destination = target / name
                    if regular(destination) and destination.read_bytes() == source[name]:
                        (stage / name).write_bytes(previous[name])
                        (stage / name).replace(destination)
                raise
    print("助手安装完成。请手动重启 ComfyUI 使其生效。")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", nargs="?", type=Path, help="ComfyUI 根目录，可省略以自动查找")
    parser.add_argument("--dry-run", action="store_true", help="只检查位置和文件，不写入")
    args = parser.parse_args()
    try:
        install(choose(args.root), args.dry_run)
    except (InstallError, OSError, RuntimeError) as exc:
        print(f"安装未完成。{exc}", file=sys.stderr)
        return 1
    except (KeyboardInterrupt, EOFError):
        print("已取消。", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
