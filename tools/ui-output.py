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
    # A download may start before post-export statistics have finished.
    # DOM click() does not wait for the next action to become enabled.
    expect(p.locator(selector)).to_be_enabled(timeout=30000)
    with p.expect_download(timeout=45000) as dl:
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
    # Trigger both downloads in the same browser task as a real fit redraw.
    # The document is unchanged; the export must wait instead of dropping the click.
    def during_fit(fit, button, name):
        with p.expect_download(timeout=45000) as dl:
            assert p.evaluate("""([fit,button])=>{
                document.querySelector(fit).click();
                const busy=document.querySelector('#stage').hasAttribute('aria-busy');
                document.querySelector(button).click();
                return busy;
            }""", [fit,button])
        dl.value.save_as(OUT / name)
        return OUT / name
    with ZipFile(during_fit("#btn-fit", "#btn-2img", "turned.zip")) as z:
        images = [n for n in z.namelist() if n.endswith(".png")]
        assert len(images) == 1 and unpack(">II", z.read(images[0])[16:24]) == (1684,1190)
    strip = during_fit("#btn-fit-page", "#btn-longimg", "strip.png")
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


def bookmarks(p):
    load(p)
    g = p.locator
    g("#btn-outline").click()
    tools = g(".bm-tools")
    open_import = tools.get_by_text("导入", exact=True)
    open_import.click()
    g("#bm-text").fill("绪论 1\n错误 99")
    expect(g("#bm-status")).to_contain_text("第 2 行")
    expect(g("#bm-status")).to_contain_text("超出")
    expect(g("#bm-apply")).to_be_disabled()
    g("#bm-text").fill("第一章 2\n  1.1 基本操作 3\n  1.2 常见问题 3\n第二章 4")
    expect(g("#bm-apply")).to_be_disabled()
    g("#bm-offset").fill("-1")
    expect(g(".bm-preview b")).to_have_text(["1", "2", "2", "3"])
    g("#bm-apply").click()
    titles = ["第一章", "1.1 基本操作", "1.2 常见问题", "第二章"]
    expect(g(".bm-title")).to_have_text(titles)
    g(".ol-item").last.drag_to(g(".ol-item").first)
    assert g(".ol-item").last.evaluate("el => el.style.getPropertyValue('--level')") == "1"
    g(".bm-undo").click()
    assert g(".ol-item").last.evaluate("el => el.style.getPropertyValue('--level')") == "0"
    g(".bm-fold").click()
    expect(g(".bm-title")).to_have_text(["第一章", "第二章"])
    g(".ol-q").fill("基本")
    expect(g(".bm-title")).to_have_text(["1.1 基本操作"])
    g(".ol-q").press("Enter")
    expect(g("#page-input")).to_have_value("2")
    g(".ol-q").press("Escape")
    expect(g(".bm-title")).to_have_text(["第一章", "第二章"])
    g(".ol-curonly input").check()
    expect(g(".bm-title")).to_have_text(titles[1:3])
    g(".ol-curonly input").uncheck()
    g(".bm-fold").click()
    expect(g(".bm-title")).to_have_text(titles)
    g(".bm-fold").click()
    g(".bm-jump").first.press("Delete")
    expect(g(".bm-title")).to_have_text(titles[1:])
    p.keyboard.press("Control+z")
    expect(g(".bm-title")).to_have_text(titles)

    def action(index, name):
        g(".bm-more").nth(index).click()
        g("#thumb-menu").get_by_text(name, exact=True).click()

    action(0, "下移")
    expect(g(".bm-title")).to_have_text([titles[3]] + titles[:3])
    p.keyboard.press("Control+z")
    expect(g(".bm-title")).to_have_text(titles)
    g(".bm-redo").click()
    g(".bm-undo").click()
    g(".bm-jump").first.press("ArrowDown")
    expect(g(".bm-jump").nth(1)).to_be_focused()
    p.keyboard.press("F2")
    g("#dialog-input").fill("长标题" * 25)
    g("#dialog-ok").click()
    expect(g(".bm-title").nth(1)).to_have_text("长标题" * 25)
    assert g("#outline-list").evaluate("el => el.scrollWidth <= el.clientWidth")
    action(1, "修改目标页")
    g("#dialog-input").fill("3")
    g("#dialog-ok").click()
    expect(g(".bm-page")).to_have_text(["1", "3", "2", "3"])
    g(".bm-undo").click()
    g(".bm-undo").click()
    expect(g(".bm-title")).to_have_text(titles)

    for fmt, ext in (("CSV", "csv"), ("Markdown", "md")):
        tools.get_by_text("导出", exact=True).click()
        with p.expect_download() as dl:
            g("#thumb-menu").get_by_text("导出 " + fmt).click()
        file = OUT / ("bookmarks." + ext)
        dl.value.save_as(file)
        action(0, "删除书签")
        expect(g(".bm-title")).to_have_text(titles[1:])
        open_import.click()
        g(".bm-import input[type=file]").set_input_files(file)
        expect(g("#bm-status")).to_contain_text("共 7 条书签")
        g("#bm-mode").select_option("replace")
        expect(g("#bm-status")).to_contain_text("替换原有 3 条")
        g("#bm-apply").click()
        expect(g(".bm-title")).to_have_text(titles)
        expect(g(".bm-fold")).to_have_count(1)

    # Omit the parent page and check the two orphans in an actual export.
    set_option(p, "#opt-precheck", False)
    set_option(p, "#output-range", "2")
    subset = save(p, "#output-save", "bookmark-subset.pdf")
    file = save(p, "#btn-quick-export", "bookmark-roundtrip.pdf")
    g("#desk-back").click()
    expect(g("#desk")).to_be_visible()
    load(p, subset)
    g("#btn-outline").click()
    expect(g(".bm-title")).to_have_text(titles[1:3])
    expect(g(".bm-page")).to_have_text(["1", "1"])
    expect(g(".bm-fold")).to_have_count(0)
    g("#desk-back").click()
    expect(g("#desk")).to_be_visible()
    load(p, file)
    g("#btn-outline").click()
    expect(g(".bm-title")).to_have_text(titles)
    expect(g(".bm-page")).to_have_text(["1", "2", "2", "3"])
    expect(g(".bm-undo")).to_be_disabled()
    run(p, "#btn-theme")
    p.set_viewport_size({"width":320, "height":720})
    g("#btn-mobile-side").click()
    expect(g("#outline-list")).to_be_visible()
    g(".bm-fold").click()
    expect(g("#btn-mobile-side")).to_have_attribute("aria-expanded", "true")
    expect(g(".bm-title")).to_have_text(["第一章", "第二章"])
    g(".bm-more").first.click()
    menu = g("#thumb-menu")
    expect(menu).to_be_visible()
    assert menu.locator(".ctx-item").nth(1).evaluate('''el => {
        const color = getComputedStyle(el).color;
        return color === getComputedStyle(el.parentElement).color;
    }''')
    p.keyboard.press("Escape")
    expect(menu).to_be_hidden()
    expect(g(".bm-more").first).to_be_focused()
    g(".bm-fold").click()
    open_import.click()
    g("#bm-text").fill("附录 3")
    expect(g("#bm-apply")).to_be_enabled()
    assert g(".bm-import").evaluate("el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= 320")
    g("#bm-text").press("Escape")
    expect(g(".bm-import")).to_have_count(0)
    expect(g("#outline-list")).to_be_visible()
    expect(g(".bm-title")).to_have_text(titles)
    p.set_viewport_size({"width":600, "height":340})
    g(".bm-more").first.click()
    expect(menu).to_be_visible()
    p.keyboard.press("End")
    p.wait_for_function("document.getElementById('thumb-menu').scrollTop > 0")
    expect(menu.locator(".ctx-item").last).to_be_focused()
    p.keyboard.press("Escape")
    expect(g(".bm-more").first).to_be_focused()


def office(p):
    """Synthetic inventory: two grids on page 1, one on page 2, none on page 3."""
    from xml.etree import ElementTree as xml
    sample = """import { PDFDocument,StandardFonts } from '@cantoo/pdf-lib';
import { writeFileSync } from 'node:fs';
const pdf=await PDFDocument.create();
const font=await pdf.embedFont(StandardFonts.Helvetica);
for (let n=1;n<=3;n++){
 const page=pdf.addPage([595,842]);
 page.drawText('Inventory 2026  /  '+n,{x:42,y:786,font,size:18});
 if(n===3) continue;
 for(const i of n===1?[0,1]:[0]){
   const rows=[['Product','Reference','Amount','Depot'],['Monitor','123456789012345678','2299.50','South'],['Charger','000712','-30.25','West'],['Cable','P'+n+'T'+(i+1),'15','=1+2']];
   rows.forEach((row,r)=>row.forEach((v,c)=>page.drawText(v,{x:[42,172,365,480][c],y:730-26*r-235*i,size:12,font})));
 }
}
writeFileSync('.test-artifacts/table-inventory.pdf',await pdf.save());"""
    subprocess.run(["node", "--input-type=module", "-e", sample], check=True)
    load(p, OUT / "table-inventory.pdf")
    g = p.locator
    p.evaluate("""Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
        writeText:async text=>{window.tableClipboard=text}
    }})""")
    g("#tab-convert").click()
    g('[data-command="btn-xlsx"]').click()
    expect(g("#tx-scan")).to_have_text("3 页 · 3 张表")
    expect(g("#tx-data tbody tr")).to_have_count(3)
    expect(g("#tx-list button")).to_have_count(3)
    g("#tx-pages").fill("1,99")
    expect(g("#tx-save")).to_be_disabled()
    expect(g("#tx-status")).to_contain_text("超出")
    g("#tx-rows").fill("2,bad")
    expect(g("#tx-status")).to_contain_text("超出")
    g("#tx-pages").fill("3")
    expect(g("#tx-data")).to_contain_text("未找到")
    g("#tx-pages").fill("2")
    g("#tx-pages").fill("1-2")
    expect(g("#tx-status")).to_contain_text("行号")
    expect(g("#tx-save")).to_be_disabled()
    g("#tx-rows").fill("2-3")
    expect(g("#tx-header")).to_be_disabled()
    expect(g("#tx-data th")).to_have_count(0)
    g("#tx-rows").fill("1,3-4")
    g("#tx-cols").fill("2,7")
    expect(g("#tx-save")).to_be_disabled()
    expect(g("#tx-status")).to_contain_text("列号")
    g("#tx-cols").fill("2,1")
    expect(g("#tx-data th")).to_have_text(["Reference", "Product"])
    g("#tx-list button").last.click()
    g("#tx-copy").click()
    assert p.evaluate("window.tableClipboard") == "Reference\tProduct\r\n000712\tCharger\r\nP2T1\tCable"
    g("#tx-reset").click()
    g("#tx-merge").check()
    expect(g("#tx-data tbody tr")).to_have_count(9)
    expect(g("#tx-size")).to_have_text("10 行 × 6 列")
    path = save(p, "#tx-save", "inventory.xlsx")
    with ZipFile(path) as z:
        for entry in z.namelist():
            if entry.endswith(".xml"):
                xml.fromstring(z.read(entry))
        sheet = xml.fromstring(z.read("xl/worksheets/sheet1.xml"))
        cells = {el.get("r"): el for el in sheet.findall(".//{*}c")}
        assert cells["D2"].get("t") == "inlineStr" and "".join(cells["D2"].itertext()) == "123456789012345678"
        assert "".join(cells["D3"].itertext()) == "000712"
        assert cells["E3"].find("{*}v").text == "-30.25"
        assert "".join(cells["A10"].itertext()) == "2"
        assert "".join(cells["D10"].itertext()) == "P2T1"
        assert not sheet.findall(".//{*}f")
    g('[data-command="btn-table"]').click()
    expect(g("#tx-save")).to_be_enabled()
    g("#tx-list input").first.uncheck()
    g("#tx-format").select_option("zip")
    g("#tx-sep").select_option(";")
    g("#tx-source").uncheck()
    path = save(p, "#tx-save", "inventory.zip")
    with ZipFile(path) as z:
        assert set(z.namelist()) == {"P1-表2.csv", "P2-表1.csv"}
        csv = z.read("P1-表2.csv").decode("utf-8-sig")
        assert csv.startswith("Product;Reference;Amount;Depot\r\n") and "Cable;P1T2;15;'=1+2" in csv
    g('[data-command="btn-table"]').click()
    g('.table-dialog [data-pick="current"]').click()
    expect(g("#tx-save")).to_be_enabled()
    g("#tx-all").uncheck()
    expect(g("#tx-save")).to_be_disabled()
    g("#tx-list input").last.check()
    csv = save(p, "#tx-save", "inventory.csv").read_text(encoding="utf-8-sig")
    assert "第 1 页 · 表格 2" in csv and "P1T2" in csv and "P1T1" not in csv and "P2T1" not in csv

    g('#ribbon-convert .office-details[aria-controls="tool-panel"]').click()
    g("#btn-table").click()
    expect(g(".table-dialog")).to_be_visible()
    g("#tx-pages").press("Escape")
    expect(g(".table-dialog")).to_have_count(0)
    expect(g("#docx-range")).to_be_visible()
    g("#docx-range").fill("2,99")
    expect(g("#word-count")).to_contain_text("超出")
    g("#docx-range").fill("2")
    expect(g("#word-count")).to_contain_text("1 / 3")
    path = save(p, "#btn-docx", "inventory.docx")
    with ZipFile(path) as z:
        doc = xml.fromstring(z.read("word/document.xml"))
        content = "".join(doc.itertext())
        assert len(doc.findall(".//{*}tbl")) == 1 and "P2T1" in content and "P1T1" not in content
    run(p, "#btn-theme")
    p.set_viewport_size({"width":320,"height":720})
    run(p, '[data-command="btn-table"]')
    expect(g("#tx-save")).to_be_enabled()
    assert g(".tx-body").evaluate("el=>el.scrollWidth<=el.clientWidth")
    g("#tx-pages").press("Escape")
    expect(g(".table-dialog")).to_have_count(0)
    run(p, '#ribbon-convert .office-details[aria-controls="tool-panel"]')
    expect(g("#word-settings")).to_be_visible()
    for details in g("#word-settings details").all():
        details.locator("summary").click()
    assert g("#tool-panel").evaluate("el=>el.scrollWidth<=el.clientWidth")
    for field in ("#docx-scan-q", "#docx-clean-str", "#docx-thead-color", "#docx-pn-fmt"):
        assert g(field).bounding_box()["width"] >= 60, field
    g("#opt-docx-img").uncheck()
    g("#btn-scan-preset").click()
    expect(g("#opt-docx-img")).to_be_checked()


def header_footer(p):
    load(p)
    g = p.locator
    set_option(p, "#opt-precheck", False)
    set_option(p, "#hf-pos", "both")
    set_option(p, "#hf-range", "1,99")
    run(p, "#btn-hf")
    expect(g("#toast")).to_contain_text("超出")
    expect(g("#dialog")).to_be_hidden()
    set_option(p, "#hf-range", "2")
    set_option(p, "#hf-parity", "odd")
    run(p, "#btn-hf")
    expect(g("#toast")).to_contain_text("没有交集")
    set_option(p, "#hf-parity", "all")
    run(p, "#btn-hf")
    g("#dialog-input").fill("MUSTNOTAPPLY")
    g("#dialog-ok").click()
    expect(g("#dialog-title")).to_have_text("页脚文字")
    g("#dialog-cancel").click()
    result = read_pdf(save(p, "#btn-quick-export", "headers-cancel.pdf"))
    assert all("MUSTNOTAPPLY" not in page["text"] for page in result)
    expect(g("#btn-quick-export")).to_be_enabled()
    run(p, "#btn-hf")
    g("#dialog-input").fill("HEAD-{n}")
    g("#dialog-ok").click()
    g("#dialog-input").fill("END-{total}")
    g("#dialog-ok").click()
    expect(g("#toast")).to_contain_text("页眉页脚已应用", timeout=20000)
    result = read_pdf(save(p, "#btn-quick-export", "headers-only-second.pdf"))
    assert ["HEAD-2" in page["text"] for page in result] == [False, True, False]
    assert ["END-3" in page["text"] for page in result] == [False, True, False]


if __name__ == "__main__":
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel=os.getenv("BROWSER_CHANNEL") or None)
        for case in (review, review_pagination, ranges, summary, raster, scan_and_ocr, bookmarks, office, header_footer):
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
