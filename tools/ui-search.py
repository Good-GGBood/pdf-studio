"""Search, permanent markup and scoped replacement. Run against the packaged site."""
import csv
import os
import subprocess
from pathlib import Path
from playwright.sync_api import expect, sync_playwright

BASE = os.getenv("STUDIO_BASE", "http://127.0.0.1:5179")
OUT = Path(".test-artifacts")
OUT.mkdir(exist_ok=True)


def idle(p):
    p.wait_for_function("!document.getElementById('stage').hasAttribute('aria-busy')")


def op(p, path="public/samples/test.pdf"):
    with p.expect_file_chooser() as picker:
        p.locator("[data-welcome=btn-open]").click()
    picker.value.set_files(path)
    expect(p.locator("#page-wrap")).to_be_visible()
    idle(p)


def query(p, text, key="Enter"):
    field = p.locator("#search-input")
    field.fill(text)
    field.press(key)


def navigation(p):
    g = p.locator
    op(p)
    p.keyboard.press("Control+f")
    expect(g("#search-input")).to_be_focused()
    query(p, "PDF Studio", "Shift+Enter")
    expect(g("#page-input")).to_have_value("3")
    p.wait_for_timeout(550)  # old debounce fired a second time after Enter
    expect(g("#search-info")).to_have_text("3 / 3 处 · 3 页")
    expect(g(".find-mark.current")).to_have_count(1)
    p.keyboard.press("F3")
    expect(g("#page-input")).to_have_value("1")
    p.keyboard.press("Shift+F3")
    expect(g("#page-input")).to_have_value("3")
    idle(p)
    query(p, "/PDF/ii")
    expect(g("#search-results")).to_contain_text("只能写一次")
    expect(g("#btn-hi-all")).to_be_hidden()
    expect(g(".find-mark")).to_have_count(0)
    expect(g(".tb.hit")).to_have_count(0)
    query(p, "/(?=PDF)/u")
    expect(g("#search-info")).to_have_text("未找到匹配")
    query(p, "/(.)/g")
    expect(g("#search-info")).to_have_text("1 / 1314 处 · 3 页")
    expect(g(".find-result")).to_have_count(50)
    g("#search-later").click()
    expect(g(".find-result").first).to_have_attribute("data-k", "50")
    g("#search-view").click()
    expect(g(".find-result")).to_have_count(3)
    g(".find-result").last.click()
    expect(g("#page-input")).to_have_value("3")
    g("#search-view").click()
    expect(g(".find-result[aria-current]")).to_have_attribute("data-page", "2")
    with p.expect_download() as dl:
        g("#sr-csv").click()
    name = OUT / "results.csv"
    dl.value.save_as(name)
    with name.open(encoding="utf-8-sig", newline="") as fh:
        rows = list(csv.reader(fh))
    assert len(rows) == 1315 and rows[-1][1] == "3" and rows[1][4] == "$1=P"
    query(p, "pdf")
    expect(g("#search-info")).to_have_text("1 / 27 处 · 3 页")
    g("#hi-mode").select_option("case")
    expect(g("#search-info")).to_have_text("未找到匹配")
    query(p, "PDF")
    expect(g(".find-mark")).to_have_count(9)
    g(".tb.hit").last.click()
    expect(g("#page-input")).to_have_value("3")
    expect(g("#search-info")).to_have_text("19 / 27 处 · 3 页")
    idle(p)
    g("#zoom-level").select_option("100")
    idle(p)
    expect(g(".find-mark.current")).to_have_count(1)
    assert g(".find-mark.current").evaluate("m => m.offsetWidth < m.parentElement.offsetWidth/4")
    g("#search-scope").select_option("page")
    expect(g("#search-info")).to_have_text("1 / 9 处 · 1 页")
    g("#reader-prev").click()
    expect(g(".find-result").first).to_have_attribute("data-page", "1")
    g("#search-scope").select_option("all")
    g("#btn-fit-page").click()
    query(p, "PDF")
    expect(g("#search-info")).to_have_text("1 / 27 处 · 3 页")
    g("#sr-select").click()
    expect(g(".thumb.sel")).to_have_count(3)
    idle(p)
    g("#search-clear").click()
    expect(g(".find-recent").first).to_be_visible()
    g(".find-forget").click()
    expect(g(".find-recent")).to_have_count(0)
    g("#search-input").press("Escape")
    expect(g("#find-panel")).to_be_hidden()
    expect(g(".thumb.sel")).to_have_count(3)


def edits(p):
    g = p.locator
    op(p)
    g("#tab-protect").click()
    g("[data-command=btn-replace]").click()
    expect(g("#find-replace")).to_be_visible()
    query(p, "pdf studio")
    expect(g("#search-info")).to_have_text("未找到匹配")
    query(p, "PDF Studio")
    g("#search-scope").select_option("sel")
    expect(g("#search-results")).to_contain_text("先在左侧选择页面")
    expect(g("#btn-replace-all")).to_be_disabled()
    for i in [0, 2]:
        g("#thumb-list .thumb").nth(i).click(modifiers=["Control"])
    expect(g("#search-info")).to_have_text("1 / 2 处 · 2 页")
    g("#replace-text").fill("Studio 2")
    g("#btn-replace-all").click()
    expect(g("#dialog-title")).to_contain_text("2 页的 2 处")
    g("#dialog-cancel").click()
    expect(g(".tb.an")).to_have_count(0)
    g("#btn-replace-one").click()
    g("#dialog-ok").click()
    expect(g("#page-input")).to_have_value("3")
    idle(p)
    g("#btn-replace-all").click()
    g("#dialog-ok").click()
    expect(g(".tb.an")).to_have_count(2)
    expect(g(".thumb.sel")).to_have_count(2)
    expect(g(".thumb").nth(1).locator(".tb.an")).to_have_count(0)
    g("[data-command=btn-undo]").click()
    expect(g(".tb.an")).to_have_count(1)
    g("[data-command=btn-redo]").click()
    expect(g(".tb.an")).to_have_count(2)
    g("#find-tab").click()
    g("#search-scope").select_option("all")
    query(p, "测试文件")
    expect(g("#search-info")).to_have_text("1 / 3 处 · 3 页")
    idle(p)
    g("#btn-hi-all").click()
    g("#dialog-ok").click()
    expect(g(".tb.an")).to_have_count(3)
    g("#btn-hi-all").click()
    g("#dialog-ok").click()
    expect(g("#toast")).to_contain_text("已经标记")
    g("#reader-next").click()
    expect(g("#page-input")).to_have_value("2")
    idle(p)
    g("[data-command=btn-undo]").click()
    expect(g(".tb.an")).to_have_count(2)
    g("[data-command=btn-redo]").click()
    expect(g(".tb.an")).to_have_count(3)
    with p.expect_download(timeout=35000) as dl:
        g("#btn-quick-export").click()
        p.wait_for_function("""() => !document.querySelector('#dialog').hidden ||
            !document.querySelector('#btn-export').disabled""", timeout=30000)
        if g("#dialog").is_visible():
            g("#dialog-ok").click()
    output = OUT / "search-edited.pdf"
    dl.value.save_as(output)
    assert output.read_bytes().startswith(b"%PDF")
    subprocess.run(["node", "--input-type=module", "-e", """import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import {readFileSync} from 'node:fs';
import {strict as assert} from 'node:assert';
const doc=await getDocument({data:new Uint8Array(readFileSync('.test-artifacts/search-edited.pdf')),useSystemFonts:true, disableFontFace:true}).promise;
assert.equal(doc.numPages,3);
for(let i=1;i<=doc.numPages;i++){
  const page=await doc.getPage(i);
  const text=(await page.getTextContent()).items.map(t=>t.str).join('');
  console.log('Page',i,'original:',text.includes('PDF Studio'),'replacement:',text.includes('Studio 2'));
  assert.equal(text.includes('Studio 2'),i!==2);
  assert.ok(text.includes('PDF Studio'));
}
await doc.loadingTask.destroy();"""], check=True)
    g("#search-close").click()
    expect(g(".find-mark")).to_have_count(0)
    expect(g(".tb.an")).to_have_count(3)


def sizes(p):
    g = p.locator
    op(p)
    g("#btn-find").click()
    query(p, "测试文件")
    expect(g("#search-info")).to_have_text("1 / 3 处 · 3 页")
    idle(p)
    p.wait_for_timeout(350)
    p.screenshot(path=OUT / "search-1380.png")
    g("#search-close").click()
    p.keyboard.press("Control+Shift+d")
    for w, h in [(320,640), (390,844), (701,840), (820,768), (1024,768)]:
        p.set_viewport_size({"width": w, "height": h})
        g("#btn-find").click()
        for mode in ["#find-tab", "#replace-tab"]:
            g(mode).click()
            expect(g("#search-info")).to_contain_text("3 处")
            p.wait_for_timeout(260)
            idle(p)
            assert g("#find-panel").evaluate("el=>el.scrollWidth<=el.clientWidth"), (w,mode)
            assert g("#search-results").bounding_box()["height"] >= 60
            assert g("#viewport").bounding_box()["height"] >= 55
            assert g("#btn-hi-all").bounding_box()["x"] + g("#btn-hi-all").bounding_box()["width"] <= w
            if w <= 390:
                p.screenshot(path=OUT / ("search-" + str(w) + mode[1:] + ".png"))
        g("#search-close").click()
    p.set_viewport_size({"width":1380, "height":860})
    g("#btn-find").click()
    query(p, "测试文件")
    g("#desk-back").click()
    expect(g("#desk")).to_be_visible()
    op(p, "public/samples/form.pdf")
    expect(g("#find-panel")).to_be_hidden()
    expect(g("#search-input")).to_have_value("")
    expect(g("#replace-text")).to_have_value("")
    expect(g(".tb.hit")).to_have_count(0)



def text_tools(p):
    g = p.locator
    op(p)
    # Intercept clipboard and speech so the test never touches OS data or plays sound.
    p.evaluate("""() => {
        Object.defineProperty(navigator, 'clipboard', {value:{writeText:async t=>window.copied=t}});
        window.spoken = [];
        window.stops = 0;
        Object.defineProperty(window,'speechSynthesis',{value:{
          getVoices:()=>[{localService:false,lang:'zh-CN'},{localService:true,lang:'zh-CN'}],
          speak:u=>spoken.push(u), cancel:()=>window.stops++
        }});
        window.SpeechSynthesisUtterance = class { constructor(text){this.text=text} };
    }""")
    g("#tab-tools").click()
    g("#ribbon-tools .office-details").last.click()
    g("#txt-range").fill("2")
    g("#btn-copytext").click()
    p.wait_for_function("window.copied?.includes('测试文件')")
    copied = p.evaluate("window.copied")
    assert "第 2 页" in copied and "第 1 页" not in copied and "第 3 页" not in copied
    with p.expect_download() as dl:
        g("#btn-txt").click()
    dl.value.save_as(OUT / "one-page.txt")
    assert (OUT / "one-page.txt").read_text(encoding="utf-8-sig") == copied
    g("#txt-range").fill("2,abc")
    p.evaluate("window.copied = ''")
    g("#btn-copytext").click()
    expect(g("#toast")).to_contain_text("修正提取范围")
    assert p.evaluate("window.copied") == ""
    g("#btn-panel-close").click()
    tts = g("[data-command=btn-tts]")
    tts.click()
    p.wait_for_function("spoken.length===1")
    expect(tts).to_have_text("停止朗读")
    assert p.evaluate("spoken[0].voice.localService && spoken[0].text.length<=160")
    p.evaluate("spoken[0].onend()")
    assert p.evaluate("spoken.length") == 2
    g("#reader-next").click()
    expect(tts).to_have_text("朗读")
    assert p.evaluate("stops") == 1
    idle(p)
    tts.click()
    p.wait_for_function("spoken.length===3")
    p.evaluate("spoken[1].onend()")
    expect(tts).to_have_text("停止朗读")
    p.evaluate("spoken[2].onerror()")
    expect(tts).to_have_text("朗读")
    tts.click()
    p.wait_for_function("spoken.length===4")
    g("#desk-back").click()
    expect(g("#desk")).to_be_visible()
    p.wait_for_function("stops===3")


def main():
    with sync_playwright() as pw:
        browser = pw.chromium.launch(channel=os.getenv("BROWSER_CHANNEL") or None)
        for test in (navigation, edits, sizes, text_tools):
            errors = []
            page = browser.new_page(viewport={"width":1380, "height":860}, reduced_motion="reduce")
            page.set_default_timeout(12000)
            page.on("pageerror", lambda e: errors.append(str(e)))
            page.on("request", lambda r: errors.append(r.method + " " + r.url.split("?")[0])
                    if r.url.startswith("http") and (r.method != "GET" or not r.url.startswith(BASE + "/")) else None)
            page.goto(BASE + "/tools/pdf-studio/", wait_until="networkidle")
            try:
                test(page)
                assert not errors, errors
                print("Passed:", test.__name__)
            except Exception:
                print(errors)
                page.screenshot(path=OUT / "search-failure.png")
                raise
            finally:
                page.close()
        browser.close()


if __name__ == "__main__":
    main()
