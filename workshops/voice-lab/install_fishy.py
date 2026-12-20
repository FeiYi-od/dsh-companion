"""Install the optional personal-use voice outside the HTTP service."""
import argparse
from pathlib import Path
import threading

import engines
import model_setup


def main(argv=None):
    parser = argparse.ArgumentParser(description="安装鱼鱼酱（187），仅限个人非商业使用。", allow_abbrev=False)
    parser.add_argument("--personal-use", action="store_true", required=True, help="我已了解并确认仅供个人非商业使用")
    parser.add_argument("--from-dir", type=Path, help=f"仅读取该目录下的 {model_setup.FISHY.filename}，不联网")
    options = parser.parse_args(argv)
    source = options.from_dir.absolute() if options.from_dir is not None else None
    print("正在检查鱼鱼酱模型包。", flush=True)
    try:
        model_setup.install_fishy(engines.FISHY_ROOT.parent, source, threading.Event(),
                                  lambda amount: None, lambda: None, offline_only=source is not None)
    except model_setup._Failure as error:
        parser.exit(1, f"安装失败。{error}\n")
    except Exception:
        parser.exit(1, "安装失败。请检查模型包、网络与目录权限。\n")
    print("鱼鱼酱已安装。启用中文 VITS 后重新检测，可手动选择 187 鱼鱼酱。")


if __name__ == "__main__":
    main()
