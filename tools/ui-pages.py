"""End-to-end tests for structural edits. Run with a local preview and Playwright."""
import os
import zipfile
from pathlib import Path
from playwright.sync_api import expect, sync_playwright

BASE = os.getenv("STUDIO_BASE", "http://127.0.0.1:5179")
OUT = Path(".test-artifacts")
OUT.mkdir(exist_ok=True)


def ready(page, n):
    g = page.locator
    expect(g("#desk")).to_be_hidden()
    expect(g("#page-count")).to_have_text(str(n))
    expect(g("#page-wrap")).to_be_visible()
    page.wait_for_function("!document.getElementById('stage').hasAttribute('aria-busy')")


def open_pdf(page, paths, count):
    with page.expect_file_chooser() as picker:
        page.locator("[data-welcome=btn-open]").click()
    picker.value.set_files(paths)
    ready(page, count)


def editor(page):
    g = page.locator
    open_pdf(page, "public/samples/test.pdf", 3)
    thumb = g("#thumb-list .thumb")
    expect(thumb.first.locator("canvas")).to_be_visible()
    thumb.first.drag_to(thumb.nth(1), target_position={"x": 30, "y": int(thumb.nth(1).bounding_box()["height"] * .8)})
    expect(g("#page-input")).to_have_value("2")
    expect(g("#text-layer")).to_contain_text("第 1 页")
    thumb.first.click(modifiers=["Control"])
    thumb.nth(2).click(modifiers=["Control"])
    expect(g("#thumb-list .thumb.sel")).to_have_count(2)
    page.keyboard.press("Delete")
    g("#dialog-cancel").click()
    expect(g("#thumb-list .thumb.sel")).to_have_count(2)
    page.keyboard.press("Escape")
    expect(g("#thumb-list .thumb.sel")).to_have_count(0)
    thumb.first.focus()
    page.keyboard.press("Space")
    expect(g("#thumb-list .thumb.sel")).to_have_count(1)
    thumb.nth(1).click()
    expect(g("#thumb-list .thumb.sel")).to_have_count(0)
    ready(page, 3)
    g("#btn-insert").click()
    ready(page, 4)
    expect(g("#page-input")).to_have_value("3")
    g("#side-organize").click()
    g("[data-pm=blank]").click()
    expect(g("#pm-message")).to_contain_text("1 个疑似空白页", timeout=20000)
    expect(g(".pm-card[aria-pressed=true]")).to_have_attribute("data-index", "2")
    g("[data-pm=delete]").click()
    g("[data-pm=apply]").click()
    expect(g("#page-manager")).to_be_hidden()
    ready(page, 3)
    expect(g("#page-input")).to_have_value("3")
    expect(g("#text-layer")).to_contain_text("第 3 页")


def organizer(page):
    g = page.locator

    def hit(action):
        g("[data-pm=" + action + "]").click()

    def selected():
        return g(".pm-card[aria-pressed=true]").evaluate_all("nodes=>nodes.map(n=>Number(n.dataset.index)+1)")

    open_pdf(page, ["public/samples/test.pdf", "public/samples/form.pdf", "public/samples/demo.pdf"], 6)
    g("#tab-page").click()
    g("[data-command=btn-organize]").click()
    expect(g("#pm-grid canvas")).to_have_count(6, timeout=20000)
    expect(g("#pm-source")).to_be_visible()
    g("#pm-source").select_option(index=3)
    assert selected() == [5, 6]
    hit("inverse")
    assert selected() == [1, 2, 3, 4]
    hit("odd")
    assert selected() == [1, 3, 5]
    for width in [320, 390, 768, 920, 1380]:
        page.set_viewport_size({"width": width, "height": 860})
        assert g("#page-manager").evaluate("d => d.scrollWidth <= d.clientWidth && d.scrollHeight <= d.clientHeight")
        if width in (390, 1380):
            g("#page-manager").screenshot(path=OUT / f"manager-{width}.png")
    g("#pm-grid .pm-card").first.focus()
    page.keyboard.press("ArrowRight")
    expect(g(".pm-card").nth(1)).to_be_focused()
    g("#pm-range").fill("1-999")
    hit("select")
    expect(g("#pm-message")).to_contain_text("1 到 6")
    assert selected() == [1, 3, 5]
    hit("right")
    hit("copy")
    expect(g("#pm-grid .pm-card")).to_have_count(9)
    page.keyboard.press("Control+z")
    expect(g("#pm-grid .pm-card")).to_have_count(6)
    page.keyboard.press("Control+y")
    expect(g("#pm-grid .pm-card")).to_have_count(9)
    hit("undo")
    hit("reverse")
    assert selected() == [1, 3, 5]
    with page.expect_download(timeout=30000) as target:
        hit("download")
    saved = OUT / "organized.pdf"
    target.value.save_as(saved)
    assert saved.read_bytes().startswith(b"%PDF")
    expect(g("#page-count")).to_have_text("6")
    hit("apply")
    expect(g("#page-manager")).to_be_hidden()
    ready(page, 6)
    expect(g("#page-input")).to_have_value("5")
    expect(g("#text-layer")).to_contain_text("第 1 页")
    g("#side-organize").click()
    hit("all")
    expect(g("[data-pm=delete]")).to_be_disabled()
    hit("even")
    hit("delete")
    expect(g(".pm-card")).to_have_count(3)
    page.keyboard.press("Escape")
    expect(g("#pm-discard")).to_be_visible()
    hit("discard")
    ready(page, 6)
    g("#desk-back").click()
    expect(g("#desk-resume button")).to_be_visible()
    open_pdf(page, str(saved), 3)
    expect(g("#text-layer")).to_contain_text("综合工作台")
    assert g("#page-wrap").evaluate("d=>d.offsetWidth>d.offsetHeight")
    g("#page-input").fill("3")
    g("#page-input").press("Enter")
    expect(g("#text-layer")).to_contain_text("第 1 页")


def bookmarks(page):
    g = page.locator
    open_pdf(page, "public/samples/test.pdf", 3)
    g("#page-input").fill("3")
    g("#page-input").press("Enter")
    expect(g("#text-layer")).to_contain_text("第 3 页")
    g(".side-actions summary").click()
    g("#btn-bm-add").click()
    g("#dialog-input").fill("自定义章节")
    g("#dialog-ok").click()
    expect(g("#outline-list")).to_be_visible()
    g("#btn-thumbs").click()
    g("#reader-prev").click()
    expect(g("#page-input")).to_have_value("2")
    g("#tab-page").click()
    g("[data-command=btn-del-page]").click()
    g("#dialog-ok").click()
    ready(page, 2)
    expect(g("#text-layer")).to_contain_text("第 3 页")
    g("#tab-protect").click()
    g("[data-command=btn-audit]").click()
    expect(g("#audit-out .au-row").first).to_be_visible()
    expect(g("#audit-out .au-row").first).to_contain_text("2 页")
    page.keyboard.press("Escape")
    g("#tab-page").click()
    with page.expect_download(timeout=30000) as target:
        g("[data-command=btn-split-bm]").click()
    archive = OUT / "bookmarks.zip"
    target.value.save_as(archive)
    with zipfile.ZipFile(archive) as z:
        assert z.testzip() is None
        assert z.namelist() == ["01-首页与前言.pdf", "02-自定义章节.pdf"], z.namelist()
        second = z.read(z.namelist()[1])
    g("#desk-back").click()
    expect(g("#desk-resume button")).to_be_visible()
    open_pdf(page, dict(name="chapter.pdf", mimeType="application/pdf", buffer=second), 1)
    expect(g("#text-layer")).to_contain_text("第 3 页")


def history(page):
    g = page.locator
    open_pdf(page, "public/samples/test.pdf", 3)
    # Wait for the fit-to-page redraw before locating the title in canvas coordinates.
    expect(g("#thumb-list .thumb").first.locator("canvas")).to_be_visible()
    ready(page, 3)
    # A resize can replace the text layer between the idle check and the
    # coordinate read. Query visibility and the hit point in the same frame.
    point = page.wait_for_function("""() => {
        if (document.getElementById('stage').hasAttribute('aria-busy')) return false;
        const r = document.querySelector('#text-layer span')?.getBoundingClientRect();
        return r?.width && r.height ? [r.x + r.width/2, r.y + r.height/2] : false;
    }""").json_value()
    page.mouse.dblclick(*point)
    g("#dialog-input").fill("PAGE ONE EDIT")
    g("#dialog-ok").click()
    expect(g("#btn-undo")).to_be_enabled()
    g("#reader-next").click()
    expect(g("#page-input")).to_have_value("2")
    expect(g("#btn-undo")).to_be_disabled()
    g("#reader-prev").click()
    expect(g("#page-input")).to_have_value("1")
    expect(g("#btn-undo")).to_be_enabled()
    g("#desk-back").click()
    expect(g("#desk-resume button")).to_be_visible()
    open_pdf(page, "public/samples/form.pdf", 1)
    expect(g("#btn-undo")).to_be_disabled()
    expect(g("#btn-redo")).to_be_disabled()


def main():
    errors = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel=os.getenv("BROWSER_CHANNEL") or None)
        for test in [editor, organizer, history, bookmarks]:
            page = browser.new_page(viewport=dict(width=1380, height=860), reduced_motion="reduce")
            page.set_default_timeout(12000)
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.on("request", lambda r: errors.append(r.method + " " + r.url.split("?")[0])
                    if r.url.startswith("http") and (not r.url.startswith(BASE+"/") or r.method != "GET") else None)
            page.goto(BASE + "/tools/pdf-studio/", wait_until="networkidle")
            try:
                test(page)
                assert not errors, errors
                print("Passed:", test.__name__)
            except Exception:
                print(errors)
                page.screenshot(path=OUT / "pages-failure.png")
                raise
            finally:
                page.close()
        browser.close()


if __name__ == "__main__":
    main()
