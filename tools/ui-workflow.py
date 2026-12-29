"""Playwright checks for local library, form editing, download and draft recovery."""
import os
from pathlib import Path
from playwright.sync_api import expect, sync_playwright

BASE = os.getenv("STUDIO_BASE", "http://127.0.0.1:5179")
OUT = Path(".test-artifacts")
OUT.mkdir(exist_ok=True)


def choose(page, selector, files):
    with page.expect_file_chooser() as picker:
        page.locator(selector).click()
    picker.value.set_files(files)


def ready(page, count):
    expect(page.locator("#desk")).to_be_hidden(timeout=15000)
    expect(page.locator("#page-count")).to_have_text(str(count), timeout=15000)
    page.wait_for_function("!document.getElementById('desk').hasAttribute('aria-busy')")
    expect(page.locator("#page-wrap")).to_be_visible()


def home(page):
    page.locator("#desk-back").click()
    expect(page.locator("#desk-resume button")).to_be_visible()


def export(page, filename):
    with page.expect_download(timeout=35000) as download:
        page.locator("#btn-quick-export").click()
        page.wait_for_function("""() => !document.querySelector('#dialog').hidden ||
            !document.querySelector('#btn-export').disabled""", timeout=30000)
        if page.locator("#dialog:visible").count():
            expect(page.locator("#dialog-title")).to_have_text("导出前体检")
            page.locator("#dialog-ok").click()
    result = OUT / filename
    download.value.save_as(result)
    assert result.read_bytes().startswith(b"%PDF")
    return result


def library_checks(page):
    g = page.locator
    choose(page, '[data-start="merge"]', ["public/samples/test.pdf", "public/samples/form.pdf"])
    ready(page, 4)
    # Start a redraw and go home within one event loop turn, before PDF.js finishes.
    page.evaluate("() => {document.getElementById('reader-next').click(); document.getElementById('desk-back').click();}")
    expect(g("#desk-resume button")).to_be_visible()
    rows = g("#eh-recent .desk-row")
    expect(rows).to_have_count(2)
    for width in (320, 390, 701, 820, 1380):
        page.set_viewport_size({"width": width, "height": 860})
        assert g("#desk").evaluate("d => d.scrollWidth <= d.clientWidth")
        if width in (390, 1380):
            g(".desk-files").screenshot(path=OUT / f"library-{width}.png")
    g('[data-welcome="btn-theme"]').click()
    page.wait_for_selector("#toast.show", state="detached")
    g(".desk-files").screenshot(path=OUT / "library-dark.png")
    g('[data-welcome="btn-theme"]').click()
    g("#library-clear").click()
    expect(g("#dialog-cancel")).to_be_focused()
    page.keyboard.press("Tab")
    expect(g("#dialog-ok")).to_be_focused()
    page.keyboard.press("Escape")
    expect(rows).to_have_count(2)
    g("#library-select").click()
    g("#library-search").fill("TEST")
    expect(rows).to_have_count(1)
    rows.first.click()
    expect(g("#library-merge")).to_be_disabled()
    page.keyboard.press("Escape")
    expect(rows).to_have_count(2)
    g("#library-order").select_option("name")
    expect(rows.first).to_contain_text("form.pdf")
    rows.first.click()
    expect(rows.first).to_contain_text("第 2 份")
    page.wait_for_selector("#toast.show", state="detached")
    g(".desk-files").screenshot(path=OUT / "selection.png")
    g("#library-merge").click()
    ready(page, 4)
    expect(g("#doc-name")).to_contain_text("test.pdf")
    home(page)
    g(".library-delete").first.click()
    g("#dialog-ok").click()
    expect(rows).to_have_count(1)
    g("#library-clear").click()
    g("#dialog-ok").click()
    expect(rows).to_have_count(0)
    expect(g("#library-controls")).to_be_hidden()
    expect(g("#desk-resume button")).to_be_visible()
    good = dict(name="part.pdf", mimeType="application/pdf", buffer=Path("public/samples/form.pdf").read_bytes())
    bad = dict(name="invalid.pdf", mimeType="application/pdf", buffer=b"invalid")
    choose(page, '[data-start="merge"]', [good, bad])
    expect(g("#toast")).to_contain_text("取消整批合并")
    expect(g("#desk-resume button")).to_be_visible()
    page.keyboard.press("Escape")
    ready(page, 4)


def form_checks(page):
    g = page.locator

    def drawer():
        g("#tab-form").click()
        g("#ribbon-form .office-details").first.click()

    choose(page, '[data-start="merge"]', ["public/samples/form.pdf"] * 2)
    ready(page, 2)
    drawer()
    expect(g("#form-source option")).to_have_count(2)
    name = g("#form-fields input[type=text]").first
    expect(name).to_have_value("张三")
    page.wait_for_selector("#toast.show", state="detached")
    g("#tool-panel").screenshot(path=OUT / "form-panel.png")
    page.set_viewport_size({"width": 390, "height": 844})
    assert g("#tool-panel").evaluate("d => d.scrollWidth <= d.clientWidth")
    g("#tool-panel").screenshot(path=OUT / "form-mobile.png")
    page.set_viewport_size({"width": 1380, "height": 860})
    g("#form-filter").fill("not-a-field")
    expect(g("#form-empty")).to_be_visible()
    g("#btn-form-next").click()
    expect(g("#form-filter")).to_have_value("")
    expect(g("#form-fields input[type=text]").nth(1)).to_be_focused()
    name.fill("First")
    g("#form-source").select_option(index=1)
    expect(name).to_have_value("张三")
    g("#btn-form-clear").click()
    g("#dialog-ok").click()
    expect(name).to_have_value("")
    expect(g("#form-progress")).to_contain_text("0 / 4")
    g("#btn-form-reset").click()
    g("#dialog-ok").click()
    expect(name).to_have_value("张三")
    page.keyboard.press("Escape")
    csv = dict(name="fields.csv", mimeType="text/csv", buffer=b"name,value\r\nname,Other\r\nagree,true\r\nmissing,1")
    choose(page, '[data-command="btn-form-load"]', csv)
    expect(g("#toast")).to_contain_text("跳过 1 行")
    drawer()
    expect(name).to_have_value("Other")
    expect(g("#form-fields input[type=checkbox]")).to_be_checked()
    home(page)
    page.reload(wait_until="networkidle")
    g("#dialog-cancel").click()
    expect(g("#desk-saved")).to_be_visible()
    g("#saved-restore").click()
    ready(page, 2)
    drawer()
    expect(name).to_have_value("Other")
    expect(g("#form-fields input[type=checkbox]")).to_be_checked()
    g("#form-source").select_option(index=0)
    expect(name).to_have_value("First")
    name.fill("Smith")
    page.wait_for_function("""() => new Promise((resolve) => {
        const req = indexedDB.open('pdf-studio');
        req.onsuccess = () => {
            const db = req.result;
            const draft = db.transaction('kv').objectStore('kv').get('draft');
            draft.onsuccess = () => {db.close(); resolve(draft.result?.formValues.name === 'Smith');};
        };
    })""", polling=300)
    page.keyboard.press("Escape")
    g("#tab-export").click()
    g("#ribbon-export .office-details").last.click()
    g("#opt-flatten").uncheck()
    page.keyboard.press("Escape")
    saved = export(page, "editable-forms.pdf")
    home(page)
    choose(page, '[data-welcome="btn-open"]', str(saved))
    ready(page, 2)
    drawer()
    expect(g("#form-source")).to_be_hidden()
    values = g("#form-fields input[type=text]").evaluate_all("inputs => inputs.map(i=>i.value)")
    assert "Smith" in values and "Other" in values, values
    page.keyboard.press("Escape")
    home(page)
    choose(page, '[data-welcome="btn-open"]', "public/samples/test.pdf")
    ready(page, 3)
    expect(g("#form-count")).to_have_text("0")
    expect(g("#form-fields input")).to_have_count(0)
    g("#tab-home").click()
    g("#ribbon-home .office-details").last.click()
    g("#btn-draft-clear").click()
    g("#dialog-ok").click()
    expect(g("#draft-state")).to_contain_text("已清除")
    page.reload(wait_until="networkidle")
    expect(g("#dialog")).to_be_hidden()
    expect(g("#desk-saved")).to_be_hidden()


def main():
    errors = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel=os.getenv("BROWSER_CHANNEL") or None)
        for test in [library_checks, form_checks]:
            page = browser.new_page(viewport={"width": 1380, "height": 860}, reduced_motion="reduce")
            page.set_default_timeout(12000)
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.on("request", lambda req: errors.append(req.method + " " + req.url.split("?")[0])
                    if req.url.startswith("http") and (req.method != "GET" or not req.url.startswith(BASE + "/")) else None)
            page.goto(BASE + "/tools/pdf-studio/", wait_until="networkidle")
            try:
                test(page)
                assert not errors, errors
                print("Passed:", test.__name__)
            except Exception:
                print(errors)
                page.screenshot(path=OUT / "workflow-failure.png")
                raise
            finally:
                page.close()
        browser.close()


if __name__ == "__main__":
    main()
