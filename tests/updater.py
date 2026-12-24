"""Offline auto-updater UI regression. Run against Vite dev server with Python Playwright."""
import json
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

APP_VERSION = json.loads((Path(__file__).resolve().parent.parent / "package.json").read_text(encoding="utf-8"))["version"]


def open_about_settings(page):
    page.get_by_role("button", name="设置", exact=True).click()
    page.get_by_role("button", name="关于与日志").click()
    expect(page.get_by_role("heading", name="软件更新")).to_be_visible()


def verify(page):
    base_url = sys.argv[1].rstrip("/")

    # 1. Default launch: no popup, Settings shows live version & update controls.
    page.goto(base_url, wait_until="networkidle")
    page.evaluate("() => localStorage.removeItem('ekaki.mockUpdateSettings')")
    page.goto(base_url, wait_until="networkidle")
    page.wait_for_timeout(500)
    expect(page.get_by_role("region", name="软件更新提示")).to_have_count(0)

    open_about_settings(page)
    expect(page.locator("#settings-about")).to_contain_text(f"v{APP_VERSION}")
    expect(page.get_by_role("switch", name="启动时自动检查更新")).to_be_checked()
    expect(page.get_by_role("button", name="检查更新")).to_be_visible()
    expect(page.locator("#settings-about")).to_contain_text("升级不丢失任何创作数据")

    # 2. Simulated newer release: Orca-style bottom-right popup appears once.
    page.goto(f"{base_url}/?mockUpdate=0.2.0", wait_until="networkidle")
    popup = page.get_by_role("region", name="软件更新提示")
    expect(popup).to_be_visible(timeout=4000)
    expect(popup).to_contain_text("发现新版本")
    expect(popup).to_contain_text(f"v{APP_VERSION}")
    expect(popup).to_contain_text("v0.2.0")
    expect(popup).to_contain_text("完整保留记忆、卡片与本地设置")

    # 3. Dismiss persists per version so reload does not pop up again.
    popup.get_by_role("button", name="忽略此版本", exact=True).click()
    expect(popup).to_have_count(0)

    page.goto(f"{base_url}/?mockUpdate=0.2.0", wait_until="networkidle")
    page.wait_for_timeout(700)
    expect(page.get_by_role("region", name="软件更新提示")).to_have_count(0)

    # 4. Settings manual check still finds v0.2.0 and downloads to ready state.
    open_about_settings(page)
    page.get_by_role("button", name="检查更新").click()
    expect(page.locator("#settings-about")).to_contain_text(f"v{APP_VERSION} → v0.2.0")
    expect(page.locator("#settings-about")).to_contain_text("已忽略弹窗提醒")
    page.get_by_role("button", name="立即下载更新").click()
    expect(page.get_by_role("button", name="安装并重启")).to_be_visible(timeout=5000)
    expect(page.locator("#settings-about")).to_contain_text("SHA-256")


def main():
    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page(viewport={"width": 1440, "height": 900})
        errors = []
        page.on("pageerror", lambda err: errors.append(str(err)))
        try:
            verify(page)
            assert not errors, f"Page errors: {errors}"
            print("UPDATER_PLAYWRIGHT_OK")
        finally:
            browser.close()


if __name__ == "__main__":
    main()
