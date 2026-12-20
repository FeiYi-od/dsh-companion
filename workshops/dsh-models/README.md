# 生图模型助手

已有 ComfyUI 可以直接在陪伴插件里诊断。只有希望从面板一键把模型下载到**运行 ComfyUI 的算力机**时，才需要主动安装这个助手。安装脚本只复制本地文件，不下载模型，不启动服务。

## 安装

1. 在陪伴插件的「本地生图便捷配置」中点「获取算力机助手」，将 `dsh-models.zip` 完整解压到算力机。如果已有「生图模型助手」文件夹，可以直接使用。请保留 `install.py` 与 `dsh_models/` 的同级关系，在 `install.py` 所在目录打开终端。
2. 先预演，核对输出的目标目录。预演不会创建目录、写文件或生成密钥。
3. 确认目标无误后，退出正在使用这套目录的 ComfyUI，再去掉 `--dry-run` 运行。完成后手动启动或重启 ComfyUI，助手才会生效。

```sh
python install.py --dry-run
python install.py
```

也可以直接指定根目录。路径有空格时请保留引号。Linux 和 macOS 如果使用 `python3`，可将命令中的 `python` 换为 `python3`。安装脚本只用 Python 3 标准库。

| 系统 | 指定路径预演 |
| --- | --- |
| Windows 便携版 | `python install.py "D:\AI\ComfyUI_windows_portable\ComfyUI" --dry-run` |
| Linux 源码版 | `python3 install.py "$HOME/ComfyUI" --dry-run` |
| macOS 桌面版 | `python3 install.py "$HOME/Documents/ComfyUI" --dry-run` |

**选择目录时请核对实际运行的那一套。** 源码版与便携版通常有 `main.py`，并有 `folder_paths.py` 或 `custom_nodes/`。便携版也可指定包含 `ComfyUI/` 的外层目录。桌面版请选同时含有 `custom_nodes/`、`models/`、`input/` 和 `output/` 的数据根目录。

不指定路径时，向导会检查 `COMFYUI_ROOT`、`COMFYUI_HOME`、`COMFYUI_PATH`、`COMFYUI_DIR`、`COMFYUI_BASE_DIR`，以及当前目录、脚本附近、用户主目录、文档、桌面、下载目录和常见安装位置。多个候选会列出完整路径，需要输入编号。回车取消。指定路径无效时会停止，避免误装到其他实例。

## 配置访问

- **密钥**可在启动 ComfyUI 的进程环境中设置 `DSH_MODEL_KEY`，使用 24 至 1024 个可见、无空格的 ASCII 字符组成的随机密钥。未设置时，助手在首次启动时生成并保存，后续沿用。文件位于运行 ComfyUI 的系统用户主目录下，Windows 通常为 `%USERPROFILE%\.dsh-models\key`，Linux 和 macOS 为 `~/.dsh-models/key`。安装脚本不会读取或打印密钥。
- **已有 MOSS 模型**可通过 `DSH_MOSS_DIR` 指向已有 SFT 模型目录的绝对路径。该目录应包含 `config.json`、分词器文件和 `model.safetensors` 或完整的权重分片与索引。修改环境变量后请重启 ComfyUI。
- **连接验证**请在陪伴插件的本地图像模型设置中填入算力机的 ComfyUI 服务地址和同一密钥，保存后点「检测显卡和模型」，确认显示「助手已连接」。不同机器之间请使用受信任的内网地址。不要把密钥写进 URL、聊天消息或公开日志。

助手复用 ComfyUI 服务端口。三个接口都需要请求头 `Authorization: Bearer <助手密钥>`，由插件服务端调用。两个 POST 接口使用 `application/json`，请求体只接受模型目录清单中的一个 ID，格式为 `{"id":"<模型 ID>"}`。

| 接口 | 用途 |
| --- | --- |
| `GET /dsh-models/status` | 检查助手及任务状态 |
| `POST /dsh-models/install` | 按用户选择发起模型安装 |
| `POST /dsh-models/cancel` | 请求取消安装任务 |

## 升级与恢复

向导只管理 `custom_nodes/dsh_models/` 中的 `__init__.py`、`helper.py` 和 `catalog.json`。相同版本重复运行不会产生备份。升级前，旧版三个文件会备份到 ComfyUI 根目录下独立的 `dsh_models-backup-日期-时间-随机后缀/`，其他文件原地保留。

如果同名目录无法确认属于助手、文件不完整，或受管理的路径是链接，向导会停止。请先核对路径和原有内容，避免删除其他节点。需要恢复时，退出 ComfyUI，从本次打印的备份路径取回三个旧文件，放回原安装目录后重新启动。
