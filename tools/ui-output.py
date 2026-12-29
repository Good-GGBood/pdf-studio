"""Read back exported files and verify the preview, redaction and rotated bitmaps."""
import json
import os
import subprocess
from pathlib import Path
from base64 import b64encode
from struct import unpack
from zipfile import ZipFile
from playwright.sync_api import expect, sync_playwright

BASE = os.getenv("STUDIO_BASE", "http://127.0.0.1:5179")
OUT = Path(".test-artifacts")
OUT.mkdir(exist_ok=True)


def read_pdf(path):
    code = """
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { readFileSync } from 'node:fs';
const task = getDocument({data:new Uint8Array(readFileSync(process.argv[1])), disableFontFace:true});
try {
  const pdf = await task.promise, pages = [];
  for (let i=1; i<=pdf.numPages; i++) {
    const page = await pdf.getPage(i), vp = page.getViewport({scale:1});
    const text = (await page.getTextContent()).items.map(it => it.str).join('');
    const links = (await page.getAnnotations()).filter(a => Array.isArray(a.dest));
    const targets = await Promise.all(links.map(a => pdf.getPageIndex(a.dest[0])));
    pages.push({width:vp.width,height:vp.height,text,targets});
  }
  console.log(JSON.stringify(pages));
} finally { await task.destroy(); }
"""
    out = subprocess.check_output(["node", "--input-type=module", "-e", code, str(path)], encoding="utf-8")
    return json.loads(out.splitlines()[-1])


def load(p, path="public/samples/test.pdf"):
    with p.expect_file_chooser() as picker:
        p.locator("[data-welcome=btn-open]").click()
    picker.value.set_files(path)
    expect(p.locator("#desk")).to_be_hidden()
    expect(p.locator("#page-wrap")).to_be_visible()
    p.wait_for_function("!document.getElementById('stage').hasAttribute('aria-busy')")


def set_option(p, selector, value):
    p.eval_on_selector(selector, """(el,v)=>{
        el[typeof v === 'boolean' ? 'checked':'value'] = v;
        el.dispatchEvent(new Event('change',{bubbles:true}));
    }""", value)


def run(p, selector):
    p.eval_on_selector(selector, "el => el.click()")


def save(p, selector, name):
    with p.expect_download() as dl:
        run(p, selector)
    dest = OUT / name
    dl.value.save_as(dest)
    return dest


def ranges(p):
    load(p)
    g = p.locator
    set_option(p, "#opt-precheck", False)
    set_option(p, "#wm-range", "2")
    set_option(p, "#opt-wm", True)
    set_option(p, "#wm-text", "ONLY-SECOND")
    set_option(p, "#opt-bates", True)
    set_option(p, "#bates-prefix", "TEST-")
    set_option(p, "#opt-gutter", True)
    set_option(p, "#gutter-mm", "10")
    set_option(p, "#gutter-range", "2")
    set_option(p, "#gutter-parity", "odd")
    g("#tab-export").click()
    with p.expect_popup() as window:
        g('[data-command="btn-preview"]').click()
    proof = window.value
    expect(proof.locator("main canvas").first).to_be_visible()
    expect(proof.locator("#total")).to_have_text("/ 3")
    proof.locator("#next").click()
    expect(proof.locator("#number")).to_have_value("2")
    proof.locator("button[data-mode=two]").click()
    proof.evaluate("window.print = () => window.printed = document.querySelectorAll('main canvas').length")
    proof.locator("#proof-print").click()
    proof.wait_for_function("window.printed === 3")
    pages = read_pdf(save(proof, "#proof-save", "proof-full.pdf"))
    proof.close()
    assert len(pages) == 3
    for i, pg in enumerate(pages, 1):
        assert "TEST-%06d" % i in pg["text"]
        assert ("ONLY-SECOND" in pg["text"]) == (i == 2)
        assert pg["width"] == 595

    run(p, "#btn-theme")
    g("#ribbon-export .office-details").first.click()
    field = g("#output-range")
    field.fill("1,4")
    expect(field).to_have_attribute("aria-invalid", "true")
    expect(g("#output-save")).to_be_disabled()
    expect(g("#output-preview")).to_be_disabled()
    g("#output-current").click()
    expect(field).to_have_value("1")
    field.fill("1,3")
    expect(g("#output-count")).to_contain_text("2 / 3")
    with p.expect_popup() as window:
        g("#output-preview").click()
    proof = window.value
    proof.set_viewport_size({"width":320, "height":680})
    expect(proof.locator("body")).to_have_class("dark")
    expect(proof.locator(".pg")).to_have_count(2)
    expect(proof.locator(".pg").last).to_contain_text("原第 3 页")
    expect(proof.locator("main canvas").first).to_be_visible()
    assert proof.evaluate("document.documentElement.scrollWidth <= innerWidth")
    proof.screenshot(path=OUT / "proof-mobile.png")
    with proof.expect_download() as dl:
        proof.keyboard.press("Control+s")
    selected = read_pdf(dl.value.path())
    proof.close()
    assert len(selected) == 2 and "第 3 页" in selected[-1]["text"]
    assert not any("ONLY-SECOND" in row["text"] for row in selected)
    whole = read_pdf(save(p, "#btn-quick-export", "proof-global.pdf"))
    assert len(whole) == 3 and "ONLY-SECOND" in whole[1]["text"]


def summary(p):
    load(p)
    g = p.locator
    set_option(p, "#opt-precheck", False)
    g("#btn-find").click()
    g("#search-input").fill("PDF Studio")
    g("#search-input").press("Enter")
    expect(g("#search-info")).to_contain_text("3 处")
    g("#btn-hi-all").click()
    g("#dialog-ok").click()
    expect(g(".tb.an")).to_have_count(3)
    set_option(p, "#opt-summary", True)
    set_option(p, "#range-input", "2")
    path = save(p, "#btn-extract", "proof-summary.pdf")
    expect(g("#toast")).to_contain_text("已导出 2 页")
    pages = read_pdf(path)
    assert len(pages) == 2 and "第 2 页" in pages[0]["text"]
    assert "共 1 条" in pages[1]["text"] and pages[1]["targets"] == [0]
    assert "PDF Studio" in pages[1]["text"]
    g("#tab-export").click()
    g("#ribbon-export .office-details").first.click()
    g("#output-range").fill("2")
    assert read_pdf(save(p, "#output-save", "proof-scope.pdf"))[1]["targets"] == [0]


def review(p):
    load(p)
    g = p.locator
    rail = g("#annots-list")

    def action(label):
        return rail.get_by_text(label, exact=True)

    g("#btn-find").click()
    g("#search-input").fill("PDF Studio")
    g("#search-input").press("Enter")
    expect(g("#search-info")).to_contain_text("3 处")
    g("#btn-hi-all").click()
    g("#dialog-ok").click()
    expect(g(".tb.an")).to_have_count(3)
    p.keyboard.press("Escape")
    g("#btn-annots").click()
    expect(g(".annot-item")).to_have_count(3)
    for group in ["筛选", "批量", "导出"]:
        action(group).click()
        assert rail.evaluate("el => el.scrollWidth <= el.clientWidth")
    action("批量").click()
    action("全选").click()
    expect(g(".annot-check:checked")).to_have_count(3)
    g(".af-pageonly input").check()
    expect(g(".annot-check:checked")).to_have_count(1)
    action("标为已解决").click()
    expect(g(".ai-done-btn.on")).to_have_count(1)
    action("导出").click()
    with p.expect_download() as dl:
        action("MD").click()
    md = dl.value.path().read_text(encoding="utf-8")
    assert "第 1 页" in md and "第 2 页" not in md and "第 3 页" not in md
    assert md.count("data:image/") == 1 and "已解决" in md and "PDF Studio" in md
    action("清除筛选").click()
    expect(g(".ai-done-btn.on")).to_have_count(1)
    g("#annots-range").fill("2,99")
    action("分页 CSV").click()
    expect(g("#toast")).to_contain_text("超出")
    g("#annots-range").fill("2")
    with p.expect_download() as dl:
        action("分页 CSV").click()
    with ZipFile(dl.value.path()) as z:
        assert set(z.namelist()) == {"P2.csv","索引.csv"}
    action("筛选").click()
    g(".af-qtype input").check()
    g(".af-q").fill("高亮")
    expect(g(".annot-item")).to_have_count(3)
    g(".af-q").fill("无匹配")
    expect(g(".annot-item")).to_have_count(0)
    action("清除筛选").click()
    action("未解决 2").click()
    expect(g(".annot-item")).to_have_count(2)
    action("导出").click()
    run(p, "#btn-theme")
    assert rail.evaluate("el => el.scrollWidth <= el.clientWidth")
    g(".panel.left").screenshot(path=OUT / "review-rail.png")


def review_pagination(p):
    load(p)
    g = p.locator
    g("#btn-find").click()
    g("#search-input").fill("/[123]/g")
    g("#search-input").press("Enter")
    expect(g("#search-info")).to_contain_text("105 处")
    g("#btn-hi-all").click()
    g("#dialog-ok").click()
    expect(g(".tb.an")).to_have_count(3)
    p.keyboard.press("Escape")
    set_option(p, "#opt-precheck", False)
    set_option(p, "#opt-summary", True)
    set_option(p, "#export-name-tpl", "notes-{pages}")
    g("#tab-export").click()
    with p.expect_popup() as window:
        g('[data-command="btn-preview"]').click()
    q = window.value
    expect(q.locator("#total")).to_have_text("/ 6")
    expect(q.locator(".pg").last).to_contain_text("批注清单 3/3")
    q.locator("#number").fill("4")
    q.locator("#number").press("Enter")
    expect(q.locator(".pg").nth(3).locator("canvas")).to_be_visible()
    q.locator(".pg").nth(3).screenshot(path=OUT / "review-summary.png")
    with q.expect_download() as dl:
        q.locator("#proof-save").click()
    assert dl.value.suggested_filename == "notes-6.pdf"
    pages = read_pdf(dl.value.path())
    q.close()
    assert len(pages) == 6
    assert [len(pg["targets"]) for pg in pages[3:]] == [39,39,27]
    assert all("共 105 条" in pg["text"] for pg in pages[3:])
    assert {target for pg in pages[3:] for target in pg["targets"]} == {0,1,2}


def raster(p):
    load(p)
    g = p.locator
    run(p, "#btn-rot-r")
    p.wait_for_function("""() => {
      const cv = document.querySelector('#pdf-canvas');
      return cv.width > cv.height && !document.querySelector('#stage').hasAttribute('aria-busy')
    }""")
    set_option(p, "#img2zip-range", "1")
    with ZipFile(save(p, "#btn-2img", "turned.zip")) as z:
        images = [n for n in z.namelist() if n.endswith(".png")]
        assert len(images) == 1 and unpack(">II", z.read(images[0])[16:24]) == (1684,1190)
    strip = save(p, "#btn-longimg", "strip.png")
    assert unpack(">II", strip.read_bytes()[16:24]) == (1684,4582)
    g("#tab-protect").click()
    g("#ribbon-protect .office-details").filter(has_text="关键词遮盖").click()
    expect(g("#mask-word")).to_be_focused()
    g("#mask-word").fill("PDF Studio")
    g("#mask-word").press("Enter")
    expect(g("#toast")).to_contain_text("3 页遮盖")
    g("#btn-panel-close").click()
    set_option(p, "#opt-annots", False)
    # Capture the PNG handed to the browser, without writing the OS clipboard.
    p.evaluate("""() => Object.defineProperty(navigator.clipboard,'write',{value:async items=>{
        const bm = await createImageBitmap(await items[0].getType('image/png'));
        const canvas = document.createElement('canvas');
        canvas.width=bm.width; canvas.height=bm.height;
        const ctx=canvas.getContext('2d'); ctx.drawImage(bm,0,0);
        window.sample = [.12,.2,.3,.45,.55].map(f =>
          [...ctx.getImageData(Math.round(bm.width*.927),Math.round(bm.height*f),1,1).data]);
        window.captured = canvas.toDataURL();
    }})""")
    run(p, "#btn-copyimg")
    p.wait_for_function("!!window.sample")
    assert p.evaluate("window.sample") == [[17,24,39,255]] * 5
    png = save(p, "#btn-png", "proof-turned.png")
    # PNG compression can differ between toBlob() and toDataURL(); compare
    # the two decoded images after using the same encoder for both.
    assert p.evaluate("""async encoded => {
        const img = new Image();
        img.src = "data:image/png;base64," + encoded;
        await img.decode();
        const cv = document.createElement("canvas");
        cv.width = img.width; cv.height = img.height;
        cv.getContext("2d").drawImage(img,0,0);
        return cv.toDataURL() === window.captured;
    }""", b64encode(png.read_bytes()).decode("ascii"))
    path = save(p, "#btn-redact", "proof-redacted.pdf")
    pages = read_pdf(path)
    assert len(pages) == 3 and not any(pg["text"] for pg in pages)
    assert [pg["width"] for pg in pages] == [842,595,595]
    g("#desk-back").click()
    expect(g("#desk")).to_be_visible()
    load(p, path)
    expect(g("#mask-word")).to_have_value("")
    g("#pdf-canvas").screenshot(path=OUT / "proof-redacted.png")
    # The black bar must be present over the actual text, not just in the editor.
    pixels = g("#pdf-canvas").evaluate("""c => [.12,.2,.3,.45,.55].map(f =>
      [...c.getContext('2d').getImageData(Math.round(c.width*.927),Math.round(c.height*f),1,1).data])""")
    assert pixels == [[17,24,39,255]] * 5, pixels


def scan_and_ocr(p):
    g = p.locator
    with p.expect_file_chooser() as picker:
        g('[data-welcome="btn-img2pdf"]').click()
    picker.value.set_files(["public/samples/demo-scan.png"] * 2)
    expect(g("#desk")).to_be_hidden()
    expect(g("#page-wrap")).to_be_visible()
    g("#reader-next").click()
    expect(g("#page-input")).to_have_value("2")
    p.wait_for_function("!document.getElementById('stage').hasAttribute('aria-busy')")
    run(p, "#btn-rot-r")
    p.wait_for_function("""() => {
      const cv = document.querySelector('#pdf-canvas');
      return cv.width > cv.height && !document.querySelector('#stage').hasAttribute('aria-busy')
    }""")
    set_option(p, "#scan-rotate", "0")
    set_option(p, "#opt-precheck", False)
    run(p, "#btn-clean")
    g("#dialog-ok").click()
    expect(g("#toast")).to_contain_text("净化 2 页", timeout=30000)
    pages = read_pdf(save(p, "#btn-quick-export", "proof-scanned.pdf"))
    assert len(pages) == 2 and abs(pages[1]["width"] - pages[0]["height"]) < .01
    assert not any(pg["text"] for pg in pages)
    expect(g("#page-input")).to_have_value("1")
    run(p, "#btn-ocrpdf")
    expect(g("#toast")).to_contain_text("可搜索文字层", timeout=60000)
    pages = read_pdf(save(p, "#btn-quick-export", "proof-ocr.pdf"))
    assert "128" in pages[0]["text"] and not pages[1]["text"]


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel=os.getenv("BROWSER_CHANNEL") or None)
        for case in (review, review_pagination, ranges, summary, raster, scan_and_ocr):
            errors = []
            p = browser.new_page(viewport={"width":1380, "height":860}, reduced_motion="reduce")
            p.set_default_timeout(16000)
            p.on("pageerror", lambda e: errors.append(str(e)))
            p.context.on("request", lambda r: errors.append(r.method + " " + r.url.split("?")[0])
                         if r.url.startswith("http") and (r.method != "GET" or not r.url.startswith(BASE + "/")) else None)
            try:
                p.goto(BASE + "/tools/pdf-studio/", wait_until="networkidle")
                case(p)
                assert not errors, errors
                print("Passed:", case.__name__)
            except Exception:
                print(errors)
                p.screenshot(path=OUT / "output-failure.png")
                raise
            finally:
                p.context.close()
        browser.close()
