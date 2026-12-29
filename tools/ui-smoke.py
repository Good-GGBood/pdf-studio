"""Optional end-to-end checks for the assembled site. See CONTRIBUTING.md."""
import os
from pathlib import Path
from playwright.sync_api import expect, sync_playwright

BASE = "http://127.0.0.1:5179"
STUDIO = BASE + "/tools/pdf-studio/"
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
    expect(page.locator("#desk")).to_be_visible()
    expect(page.locator("#desk-resume button")).to_be_visible()


def main():
    problems = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel=os.getenv("BROWSER_CHANNEL") or None)

        def fresh():
            page = browser.new_page(viewport={"width": 1380, "height": 860}, reduced_motion="reduce")
            page.set_default_timeout(12000)
            page.on("pageerror", lambda error: problems.append(str(error)))

            def check(request):
                if request.url.startswith("http") and (
                    request.method != "GET" or not request.url.startswith(BASE + "/")
                ):
                    problems.append("Unexpected request: " + request.method + " " + request.url.split("?")[0])

            page.on("request", check)
            page.goto(STUDIO, wait_until="networkidle")
            return page

        page = fresh()
        assert page.evaluate("Array.from(document.images).every(i=>i.naturalWidth>0)")
        for width in [320, 390, 701, 991, 1380]:
            page.set_viewport_size({"width": width, "height": 860})
            assert page.locator("#desk").evaluate("d => d.scrollWidth <= d.clientWidth")
        page.locator('[data-welcome="btn-theme"]').click()
        assert page.locator("body").evaluate("b=>b.classList.contains('theme-dark')")
        page.locator('[data-welcome="btn-theme"]').click()
        choose(page, '[data-start="merge"]', ["public/samples/test.pdf", "public/samples/form.pdf"])
        ready(page, 4)
        with page.expect_download(timeout=35000) as download:
            page.locator("#btn-quick-export").click()
            # Preflight may require confirmation for a mixed-size test set.
            page.wait_for_function("""() => !document.querySelector('#dialog').hidden ||
                !document.querySelector('#btn-export').disabled""", timeout=30000)
            if page.locator("#dialog:visible").count():
                expect(page.locator("#dialog-title")).to_have_text("导出前体检")
                page.locator("#dialog-ok").click()
        result = OUT / "merged.pdf"
        download.value.save_as(result)
        assert result.read_bytes().startswith(b"%PDF")
        home(page)
        expect(page.locator("#eh-recent .desk-row")).to_have_count(2)
        page.keyboard.press("Escape")
        ready(page, 4)
        home(page)
        for target in ("btn-split", "btn-docx", "btn-ocr", "btn-compress"):
            choose(page, f'[data-start="{target}"]', ["public/samples/test.pdf"])
            ready(page, 3)
            expect(page.locator(f'#{target}.rb-flash:visible, [data-command="{target}"].rb-flash:visible')).to_have_count(1)
            page.keyboard.press("Escape")
            home(page)
        choose(page, '[data-welcome="btn-img2pdf"]', ["public/samples/demo-scan.png"] * 2)
        ready(page, 2)
        home(page)
        choose(page, '[data-welcome="btn-open"]', dict(name="invalid.pdf", mimeType="application/pdf", buffer=b"invalid"))
        expect(page.locator("#toast")).to_contain_text("无法打开")
        page.locator("#desk-resume button").click()
        ready(page, 2)
        page.close()

        page = fresh()
        page.locator('[data-welcome="btn-demo"]').click()
        ready(page, 2)
        page.locator("#reader-next").click()
        expect(page.locator("#page-input")).to_have_value("2")
        page.locator("#tab-tools").click()
        page.locator('[data-command="btn-ocr"]').click()
        expect(page.locator("#ocr-out textarea")).to_be_visible(timeout=60000)
        result = page.locator("#ocr-out textarea")
        assert "128" in result.input_value()
        expect(page.locator("#ocr-out .ocr-actions")).to_contain_text("第 2 页")
        result.fill("")
        expect(page.locator("#ocr-download")).to_be_disabled()
        result.fill("校对后的 OCR 结果 128")
        with page.expect_download() as download:
            page.locator("#ocr-download").click()
        download.value.save_as(OUT / "ocr-corrected.txt")
        assert (OUT / "ocr-corrected.txt").read_text(encoding="utf-8-sig") == result.input_value()
        page.keyboard.press("Escape")
        page.locator("#btn-original-editor").click()
        page.wait_for_url("**/tools/edit-my-pdf/edit/**", timeout=30000)
        page.reload(wait_until="networkidle")
        page.get_by_role("button", name="在 PDF Studio 中继续").click()
        page.wait_for_url("**/tools/pdf-studio/**", timeout=30000)
        ready(page, 2)
        browser.close()
    assert not problems, problems
    print("Passed: desk, multi-file import, export, shortcuts, recovery, OCR and round trip.")


if __name__ == "__main__":
    main()
