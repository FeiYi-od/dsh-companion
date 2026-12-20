"""Optional ComfyUI extension. Register routes on the existing server only."""

import asyncio
import json
import logging
import os
from pathlib import Path

from .helper import ID, ModelHelper, Problem, authorize, local_key

NODE_CLASS_MAPPINGS = {}
NODE_DISPLAY_NAME_MAPPINGS = {}


async def _model_id(request):
    if request.content_type != "application/json":
        raise Problem("仅接受 JSON 请求", 415)
    body = bytearray()
    async for chunk in request.content.iter_chunked(1024):
        if len(body) + len(chunk) > 1024:
            raise Problem("请求过大", 413)
        body.extend(chunk)
    try:
        value = json.loads(body.decode("utf-8"), object_pairs_hook=list)
    except (ValueError, RecursionError):
        raise Problem("无效 JSON") from None
    if (not isinstance(value, list) or len(value) != 1 or not isinstance(value[0], tuple)
            or value[0][0] != "id" or not isinstance(value[0][1], str) or not ID.fullmatch(value[0][1])):
        raise Problem("请求只能包含一个模型 id")
    return value[0][1]


def register(routes, web, manager, key):
    async def dispatch(request, action):
        status = 200
        try:
            authorize(request.headers, key)
            if action == "status":
                result = await asyncio.to_thread(manager.status)
            else:
                name = await _model_id(request)
                result = {"job": manager.install(name) if action == "install" else manager.cancel(name)}
        except Problem as exc:
            status, result = exc.status, {"reason": str(exc)}
        except Exception:
            status, result = 500, {"reason": "助手请求失败，请检查本地配置"}
        return web.json_response(result, status=status, headers={"Cache-Control": "no-store"})

    @routes.get("/dsh-models/status")
    async def status(request):
        return await dispatch(request, "status")

    @routes.post("/dsh-models/install")
    async def install(request):
        return await dispatch(request, "install")

    @routes.post("/dsh-models/cancel")
    async def cancel(request):
        return await dispatch(request, "cancel")


def _setup():
    try:
        import folder_paths
        from aiohttp import web
        from server import PromptServer
    except ImportError:
        return
    try:
        manager = ModelHelper(folder_paths.models_dir, os.environ.get("DSH_MOSS_DIR"))
        configured = os.environ.get("DSH_MODEL_KEY")
        key = local_key(configured, Path.home() / ".dsh-models" / "key")
        register(PromptServer.instance.routes, web, manager, key)
    except (Problem, OSError, UnicodeError, RuntimeError):
        logging.error("[dsh_models] 模型助手未启用，请检查清单、DSH_MODEL_KEY 和本地密钥文件权限。")
        return
    if configured is None:
        logging.info("[dsh_models] 助手密钥保存在当前用户的 ~/.dsh-models/key，请勿公开。")


_setup()
