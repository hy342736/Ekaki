"""Run only against an isolated local ComfyUI with the five documented extensions."""
import json
import os
import sys
from pathlib import Path
from urllib.parse import urlparse

from playwright.sync_api import sync_playwright

base = sys.argv[1].rstrip("/")
assert urlparse(base).hostname in ("127.0.0.1", "localhost", "::1")
graph = json.loads((Path(__file__).parents[1] / "workflows/anima_txt2img.json").read_text(encoding="utf8"))
graph["10"] = {"class_type": "AnimaCharacterTagSelector", "inputs": {
    "character_tags": "watercolor, scenery", "mode": "append", "opt_prompt": ["11", 0]}}
graph["11"] = {"class_type": "WeiLinPromptUIWithoutLora", "inputs": {
    "positive": "blue lake, snowy mountains, pine trees, no humans", "auto_random": False}}
graph["12"] = {"class_type": "ImpactWildcardProcessor", "inputs": {
    "wildcard_text": "text", "populated_text": "text", "mode": "fixed", "seed": 3}}
graph["13"] = {"class_type": "Power Lora Loader (rgthree)", "inputs": {
    "model": ["1", 0], "clip": ["2", 0]}}
graph["4"]["inputs"].update(text=["10", 0], clip=["13", 1])
graph["5"]["inputs"].update(text=["12", 0], clip=["13", 1])
graph["7"]["inputs"].update(model=["13", 0], steps=10, seed=9007199254740991)
graph["6"]["inputs"].update(width=512, height=384)
if "--large" in sys.argv:
    for n in range(14, 114):
        graph[str(n)] = {"class_type": "ImageSharpen", "inputs": {
            "image": ["8" if n == 14 else str(n - 1), 0],
            "sharpen_radius": 1, "sigma": 1.0, "alpha": 0.1}}
    graph["9"]["inputs"]["images"] = ["113", 0]

with sync_playwright() as p:
    browser = p.chromium.launch(channel=os.getenv("PLAYWRIGHT_CHANNEL"), headless=True)
    page = browser.new_page()
    page.route("**/*", lambda r: r.continue_() if r.request.url.startswith(base + "/") else r.abort())
    page.goto(base, wait_until="domcontentloaded", timeout=60000)
    page.wait_for_function("window.app?.graph && window.app?.extensions?.some(e => e.name === 'Ekaki.Bridge')")
    api = page.request
    before = [api.get(base + path).json() for path in ("/queue", "/history")]
    page.evaluate("async graph => await app.loadApiJson(graph)", graph)
    canvas = page.evaluate("() => app.graph.serialize()")
    if "--large" in sys.argv:
        loader = next(node for node in canvas["nodes"] if node["id"] == 13)
        loader["widgets_values"][2:2] = [
            {"on": True, "lora": "demo-a.safetensors", "strength": 0.65},
            {"on": False, "lora": "demo-b.safetensors", "strength": 0.35},
        ]
    page.evaluate("async canvas => await app.loadGraphData(canvas)", canvas)
    original = page.evaluate("() => app.graph.serialize()")
    reference = page.evaluate("async () => JSON.parse(JSON.stringify(await app.graphToPrompt()))")
    with page.expect_response(base + "/api/ekaki/bridge/send", timeout=12000) as sent:
        page.evaluate("async () => await app.extensionManager.command.execute('Ekaki.SendWorkflow')")
    assert sent.value.status == 204
    route = base + "/ekaki/bridge/receive"
    received = api.post(route)
    assert received.status == 200, received.status
    pair = received.json()
    assert api.post(route).status == 204
    assert pair["workflow"] == reference["workflow"]
    assert pair["output"] == reference["output"]
    assert page.evaluate("() => app.graph.serialize()") == original
    assert len(pair["workflow"]["nodes"]) == len(graph)
    for node, field in [("10","character_tags"), ("11","positive"), ("12","mode"), ("13","model"), ("7","seed")]:
        assert pair["output"][node]["inputs"][field] == graph[node]["inputs"][field], (node, field)
    if "--large" in sys.argv:
        inputs = pair["output"]["13"]["inputs"]
        assert [(v["lora"], v["on"], v["strength"]) for k, v in inputs.items() if k.startswith("lora_")] == [
            ("demo-a.safetensors", True, 0.65), ("demo-b.safetensors", False, 0.35)]
    page.evaluate("() => app.graph.clear()")
    page.evaluate("async () => await app.extensionManager.command.execute('Ekaki.SendWorkflow')")
    assert api.post(route).status == 204
    assert before == [api.get(base + path).json() for path in ("/queue", "/history")]
    print("PASS", len(graph), "nodes, four plugins, one-time handoff, unchanged canvas and queue/history")
    if len(sys.argv) > 2 and sys.argv[2] != "--large":
        Path(sys.argv[2]).write_bytes(received.body())
    browser.close()
