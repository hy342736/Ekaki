"""Local, manual handoff from ComfyUI's native frontend to Ekaki."""
import asyncio
from ipaddress import ip_address

from aiohttp import web
from server import PromptServer

WEB_DIRECTORY = "./web"
NODE_CLASS_MAPPINGS = {}

_pending = None
_expiry = None


def _clear():
    global _pending, _expiry
    _pending = None
    if _expiry:
        _expiry.cancel()
        _expiry = None


@PromptServer.instance.routes.post("/ekaki/bridge/send")
async def send(request):
    global _pending, _expiry
    if not ip_address(request.remote).is_loopback or request.content_type != "application/json":
        raise web.HTTPForbidden()
    data = await request.clone(client_max_size=16 * 1024 * 1024).read()
    _clear()
    _pending = data
    _expiry = asyncio.get_running_loop().call_later(300, _clear)
    return web.Response(status=204)


@PromptServer.instance.routes.post("/ekaki/bridge/receive")
async def receive(request):
    if not ip_address(request.remote).is_loopback or "Origin" in request.headers:
        raise web.HTTPForbidden()
    if _pending is None:
        return web.Response(status=204)
    data = _pending
    _clear()
    return web.Response(body=data, content_type="application/json", headers={"Cache-Control": "no-store"})
