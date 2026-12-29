"""Black-box checks against the assembled site. Run from the repo root.
BROWSER_CHANNEL=msedge is optional. Only uses public/samples and generated files.
"""
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from zipfile import ZipFile

from playwright.sync_api import expect, sync_playwright

ROOT = Path('.test-artifacts/acceptance')
ROOT.mkdir(parents=True, exist_ok=True)
SAMPLES = Path('public/samples')
BASE = os.getenv('STUDIO_BASE', 'http://127.0.0.1:5179')
URL = BASE + '/tools/pdf-studio/'
NOTE = dict(name='note.txt', mimeType='text/plain', buffer=b'Audit note 2026')


def choose(selector, files):
    with page.expect_file_chooser() as picker:
        g(selector).first.click()
    picker.value.set_files(files)


def ready():
    expect(g('#desk')).to_be_hidden(timeout=25000)
    expect(g('#page-wrap')).to_be_visible(timeout=25000)
    page.wait_for_function("!document.querySelector('#stage').hasAttribute('aria-busy')")


def start(file='test.pdf', small=False, immediate=False):
    global page, g
    page = context.new_page()
    if small:
        page.set_viewport_size({'width':320,'height':680})
    page.on('pageerror', lambda exc: errors.append(str(exc)))
    g = page.locator
    # Repeat visits can show a saved draft. Decline it when opening the next file.
    page.add_locator_handler(g('#dialog-title').filter(has_text='恢复上次的草稿'),
                             lambda: g('#dialog-cancel').click())
    page.goto(URL, wait_until='domcontentloaded')
    if file:
        choose('[data-welcome=btn-open]', SAMPLES / file if isinstance(file, str) else file)
        if immediate:
            expect(g('#page-wrap')).to_be_visible(timeout=25000)
        else:
            ready()


def tab(name):
    g('#tab-' + name).click()


def cmd(name):
    g('[data-command="' + name + '"]:visible').first.click()


def panel(name):
    close()
    tab(name)
    g('#ribbon-' + name + ' .office-details').first.click()


def close():
    if g('#btn-panel-close').is_visible():
        g('#btn-panel-close').click()


def screen(name):
    page.screenshot(path=ROOT / (name + '.png'))


def accept(value=None):
    if value is not None:
        g('#dialog-input').fill(value)
    g('#dialog-ok').click()


def drag(y):
    box = g('#pdf-canvas').bounding_box()
    mouse = page.mouse
    mouse.move(box['x'] + .13 * box['width'], box['y'] + y * box['height'])
    mouse.down()
    mouse.move(box['x'] + .46 * box['width'], box['y'] + (y + .06) * box['height'], steps=10)
    mouse.up()


def save(stem, button='#btn-quick-export', ext='pdf'):
    if button == '#btn-quick-export':
        close()
    with page.expect_download(timeout=35000) as dl:
        g(button).click()
        if button in ['#btn-quick-export','#output-save']:
            page.wait_for_function("""() => !document.querySelector('#dialog').hidden ||
                 !document.querySelector('#btn-export').disabled""")
            if g('#dialog:visible').count():
                expect(g('#dialog-title')).to_contain_text('导出前体检')
                accept()
    dl.value.save_as(ROOT / (stem + '.' + ext))
    return dl.value.suggested_filename


def read(stem):
    return json.loads(subprocess.check_output(
        ['node', 'tools/inspect-output.mjs', str(ROOT / (stem + '.pdf'))],
        encoding='utf8'))


def stamp():
    panel('insert')
    g('#wm-text').fill('FIRST-ONLY')
    g('#wm-tile').uncheck()
    g('#opt-wm').check()
    g('#pn-format').fill('QA-{n}')
    g('#opt-pn').check()
    close()


def isolation():
    start()
    stamp()
    choose('[data-command=btn-imgwm]', SAMPLES / 'demo-scan.png')
    expect(g('#imgwm-state')).to_contain_text('demo-scan.png')
    panel('export')
    g('#opt-bates').check()
    g('#bates-prefix').fill('CASE-A')
    g('#export-name-tpl').fill('First-contract-{pages}')
    assert save('first') == 'First-contract-3.pdf'
    first = read('first')
    assert first['marks'].count('FIRST-ONLY') == 3 and 'CASE-A000001' in first['marks']
    assert all(p['images'] > 0 for p in first['pages'])
    g('#desk-back').click()
    choose('[data-welcome=btn-open]', SAMPLES / 'form.pdf')
    ready()
    assert save('other') == 'form.pdf'
    expect(g('#imgwm-state')).to_have_text('')
    doc = read('other')
    assert not doc['marks'] and not any(p['images'] for p in doc['pages'])
    stamp()
    choose('[data-command=btn-imgwm]', SAMPLES / 'demo-scan.png')
    expect(g('#imgwm-state')).to_contain_text('demo-scan.png')
    panel('export')
    g('#export-name-tpl').fill('Private-{pages}')
    g('#btn-export-reset').click()
    expect(g('#export-name-tpl')).to_have_value('')
    expect(g('#imgwm-state')).to_have_text('')
    assert save('reset') == 'form.pdf'
    doc = read('reset')
    assert not doc['marks'] and not any(p['images'] for p in doc['pages'])
    screen('reset')


def ranges():
    start()
    panel('page')
    downloads = []
    page.on('download', lambda d: downloads.append(d.suggested_filename))
    for text in (':Cover,2:Body','1:Cover,99:Missing','2-99:End'):
        g('#split-ranges').fill(text)
        g('#btn-split-ranges').click()
        expect(g('#toast')).to_contain_text(re.compile('缺少|超出'))
    screen('invalid-group')
    assert not downloads
    g('#split-ranges').fill('1:Cover,2-3:Body')
    save('groups', '#btn-split-ranges', 'zip')
    with ZipFile(ROOT/'groups.zip') as z:
        assert len(z.namelist()) == 2
        for label, n in [('Cover',1),('Body',2)]:
            (ROOT/(label+'.pdf')).write_bytes(z.read('test-'+label+'.pdf'))
            assert len(read(label)['pages']) == n
    for side in ('r','l'):
        g('#range-input').fill('1,99')
        g('#btn-rot-range-' + side).click()
        expect(g('#toast')).to_contain_text('超出')
    g('#btn-extract').click()
    expect(g('#toast')).to_contain_text('超出')
    close()
    cmd('btn-print')
    accept('1,99')
    expect(g('#toast')).to_contain_text('打印范围')
    assert len(downloads) == 1, downloads
    save('not-rotated')
    assert [p['rotate'] for p in read('not-rotated')['pages']] == [0,0,0]
    panel('page')
    g('#range-input').fill('1,3')
    g('#btn-rot-range-r').click()
    expect(g('#toast')).to_contain_text('已旋转 2 页')
    save('rotated')
    assert [p['rotate'] for p in read('rotated')['pages']] == [90,0,90]


def forms():
    start()
    cmd('tool:pen')
    drag(.45)
    tab('form')
    cmd('btn-field')
    drag(.56)
    accept('contact')
    expect(g('#form-count')).to_have_text('1')
    page.keyboard.press('Control+z')
    expect(g('#form-count')).to_have_text('0')
    expect(g('#anno-count')).to_contain_text('1/1')
    page.keyboard.press('Control+y')
    expect(g('#form-count')).to_have_text('1')
    cmd('btn-field')
    drag(.70)
    accept('contact')
    expect(g('#dialog-sub')).to_contain_text('已存在')
    expect(g('#dialog-input')).to_have_value('contact')
    screen('duplicate-blocked')
    accept('office')
    expect(g('#form-count')).to_have_text('2')
    panel('form')
    g('#form-fields input').first.fill('FIONA')
    save('fields', '#btn-form-csv', 'csv')
    csv = (ROOT/'fields.csv').read_text(encoding='utf-8-sig')
    assert 'FIONA' in csv and 'office' in csv
    screen('fillable')
    save('fields')
    widgets = read('fields')['fields']
    assert len(widgets) == 2 and ['contact','FIONA'] in widgets
    panel('home')
    g('#tool-panel [data-tool=link]').click()
    close()
    drag(.81)
    for target in ('#0','#99'):
        accept(target)
        expect(g('#dialog-sub')).to_contain_text('超出')
        expect(g('#dialog-input')).to_have_value(target)
    screen('invalid-link')
    accept('#3')
    expect(g('#anno-count')).to_contain_text('4/4')
    page.keyboard.press('Control+z')
    expect(g('#anno-count')).to_contain_text('3/3')
    save('link-undo')
    assert not read('link-undo')['links']
    page.keyboard.press('Control+y')
    save('link-redo')
    assert read('link-redo')['links'] == [3]
    tab('insert')
    cmd('btn-hf')
    accept('Invoice')
    expect(g('#toast')).to_contain_text('页眉页脚已应用')
    panel('form')
    expect(g('#form-fields input').first).to_have_value('FIONA')
    save('fields-header')
    doc = read('fields-header')
    assert ['contact','FIONA'] in doc['fields'] and doc['links'] == [3]


def standalone():
    # With no earlier pen stroke, the first field/link must still have history.
    for kind in ('field','link'):
        start()
        if kind == 'field':
            tab('form')
            cmd('btn-field')
        else:
            panel('home')
            g('#tool-panel [data-tool=link]').click()
            close()
        drag(.54)
        accept('full_name' if kind=='field' else '#2')
        expect(g('#anno-count')).to_contain_text('1/1')
        page.keyboard.press('Control+z')
        expect(g('#anno-count')).to_have_text('')
        name = 'only-' + kind
        save(name+'-undo')
        doc = read(name+'-undo')
        assert not doc['fields'] and not doc['links']
        page.keyboard.press('Control+y')
        expect(g('#anno-count')).to_contain_text('1/1')
        save(name+'-redo')
        doc = read(name+'-redo')
        if kind == 'field':
            assert len(doc['fields']) == 1 and doc['fields'][0][0] == 'full_name'
        else:
            assert doc['links'] == [2]
        page.close()


def field_types():
    start()
    for kind, name, y in [('text','employee',.48),('check','approved',.60),('select','city',.73)]:
        tab('form')
        g('#ribbon-form .office-details').last.click()
        g('#field-kind').select_option(kind)
        close()
        cmd('btn-field')
        drag(y)
        accept(name)
    panel('form')
    g('#form-fields input[type=text]').fill('Alice')
    g('#form-fields input[type=checkbox]').check()
    g('#form-fields select').select_option('选项二')
    save('field-types','#btn-form-csv','csv')
    data = (ROOT/'field-types.csv').read_text(encoding='utf-8-sig')
    assert all(key in data for key in ['Alice','approved','选项二'])
    save('field-types')
    page.close()
    start(ROOT/'field-types.pdf')
    panel('form')
    expect(g('#form-count')).to_have_text('3')
    expect(g('#form-fields input[type=text]')).to_have_value('Alice')
    expect(g('#form-fields input[type=checkbox]')).to_be_checked()
    expect(g('#form-fields select')).to_have_value('选项二')
    screen('reopened-types')


def metadata():
    start()
    cmd('tool:pen')
    drag(.55)
    tab('tools')
    cmd('btn-meta')
    g('#meta-title').fill('Studio QA title')
    g('#meta-author').fill('Example Author')
    g('#meta-subject').fill('中文核验')
    g('#meta-ok').click()
    expect(g('#anno-count')).to_contain_text('1/1')
    expect(g('#btn-undo')).to_be_enabled()
    page.keyboard.press('Control+z')
    expect(g('#anno-count')).to_have_text('')
    page.keyboard.press('Control+y')
    expect(g('#anno-count')).to_contain_text('1/1')
    save('metadata')
    page.close()
    start(ROOT / 'metadata.pdf')
    tab('tools')
    cmd('btn-meta')
    expect(g('#meta-author')).to_have_value('Example Author')
    expect(g('#meta-title')).to_have_value('Studio QA title')
    screen('metadata-reopen')
    g('#meta-cancel').click()
    save('resaved')
    panel('export')
    g('#opt-flatten').uncheck()
    save('resaved-interactive')
    for name in ['resaved','resaved-interactive']:
        doc = read(name)
        assert [doc['title'],doc['author'],doc['subject']] == ['Studio QA title','Example Author','中文核验']


def signature():
    start()
    cmd('tool:pen')
    drag(.52)
    expect(g('#anno-count')).to_contain_text('1/1')
    tab('insert')
    cmd('btn-sign')
    page.keyboard.press('Control+z')
    expect(g('#anno-count')).to_contain_text('1/1')
    box = g('.sig-cv').bounding_box()
    page.mouse.move(box['x']+25,box['y']+20)
    page.mouse.down()
    page.mouse.move(box['x']+160,box['y']+60,steps=12)
    page.mouse.up()
    ink = "() => document.querySelector('.sig-cv').getContext('2d').getImageData(0,0,1040,380).data.some(n=>n)"
    assert page.evaluate(ink)
    page.keyboard.press('Control+z')
    assert not page.evaluate(ink)
    page.keyboard.press('Escape')
    expect(g('.sig-mask')).to_have_count(0)
    expect(g('#anno-count')).to_contain_text('1/1')
    page.keyboard.press('Control+z')
    expect(g('#anno-count')).to_have_text('')
    tab('home')
    cmd('tool:rect')
    drag(.42)
    expect(g('#anno-count')).to_contain_text('1/1')
    tab('insert')
    cmd('btn-sign')
    page.keyboard.press('Control+z')
    page.keyboard.press('Escape')
    expect(g('#anno-count')).to_contain_text('1/1')
    page.keyboard.press('Control+z')
    expect(g('#anno-count')).to_have_text('')
    page.keyboard.press('Control+y')
    expect(g('#anno-count')).to_contain_text('1/1')


def presets():
    start()
    panel('insert')
    g('#wm-text').fill('EXPORTQA')
    g('#opt-wm').check()
    panel('export')
    g('#btn-preset-save').click()
    accept('audit')
    save('settings','#btn-preset-export','json')
    g('#btn-preset-del').click()
    g('#btn-export-reset').click()
    expect(g('#preset-list')).to_have_value('')
    choose('#btn-preset-import', ROOT/'settings.json')
    expect(g('#preset-list')).to_be_visible()
    expect(g('#preset-list option:checked')).to_have_text('audit')
    g('#btn-preset-apply').click()
    expect(g('#wm-text')).to_have_value('EXPORTQA')
    screen('imported')


def filenames():
    start()
    panel('export')
    for index, (scope, name) in enumerate([('1,3','test-p1,3.pdf'),('2,3','test-p2-3.pdf'),('2','test-p2.pdf')]):
        g('#output-range').fill(scope)
        path = 'subset-' + str(index)
        assert save(path, '#output-save') == name
        assert [p['source'] for p in read(path)['pages']] == scope.split(',')

def scans():
    # A white, sparse, upright sheet used to be darkened and turned sideways.
    for action in ['btn-scan', 'btn-clean', 'btn-deskew']:
        start(None)
        choose('[data-welcome=btn-img2pdf]', [SAMPLES / 'demo-scan.png'] * 2)
        ready()
        tab('page')
        cmd(action)
        accept()
        expect(g('#toast')).to_contain_text(re.compile('完成|摆正|挺正'),timeout=30000)
        ready()
        save(action)
        pages = read(action)['pages']
        assert len(pages) == 2 and all(p['width'] < p['height'] for p in pages)
        screen(action)
        if action == 'btn-clean':
            panel('export')
            with page.expect_download(timeout=20000) as dl:
                g('#btn-png').click()
            dl.value.save_as(ROOT/'clean.png')
            # Decode using the same browser, without a native image library.
            import base64
            data = base64.b64encode((ROOT/'clean.png').read_bytes()).decode()
            rgb = page.evaluate("""async src => {
                const img = new Image();
                img.src = 'data:image/png;base64,'+src;
                await img.decode();
                const canvas = document.createElement('canvas');
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img,0,0);
                return Array.from(ctx.getImageData(15,15,1,1).data).slice(0,3);
            }""",data)
            assert min(rgb) >= 245, rgb
        page.close()


def compare():
    for attempt in range(2):
        start(small=True, immediate=True)
        if attempt:
            page.wait_for_timeout(3000)  # delayed control for the immediate selection
        tab('tools')
        choose('[data-command=btn-compare]',SAMPLES/'demo.pdf')
        expect(g('#cmp-info')).to_contain_text('差异', timeout=30000)
        screen('compare-' + str(attempt))
        g('#cmp-close').click()
        page.close()


def attachments():
    for attempt in range(3):
        start(immediate=True)
        tab('insert')
        choose('[data-command=btn-attach]',NOTE)
        expect(g('#toast')).to_contain_text('已嵌入',timeout=15000)
        if attempt == 0:
            screen('immediate-attachment')
        page.close()
    start('form.pdf')
    tab('insert')
    choose('[data-command=btn-attach]',NOTE)
    expect(g('#toast')).to_contain_text('已嵌入',timeout=15000)
    expect(g('#form-count')).to_have_text('4')
    panel('form')
    g('#form-fields input[type=text]').first.fill('CONFIRM')
    close()
    tab('home')
    cmd('tool:pen')
    drag(.55)
    stamp()
    tab('insert')
    choose('[data-command=btn-attach]', dict(NOTE,name='another.txt'))
    expect(g('#toast')).to_contain_text('已嵌入')
    expect(g('#anno-count')).to_contain_text('1/1')
    expect(g('#btn-undo')).to_be_enabled()
    panel('form')
    expect(g('#form-fields input[type=text]').first).to_have_value('CONFIRM')
    screen('form-with-attachments')
    close()
    page.keyboard.press('Control+z')
    expect(g('#anno-count')).to_have_text('')
    page.keyboard.press('Control+y')
    expect(g('#anno-count')).to_contain_text('1/1')
    panel('export')
    g('#opt-flatten').uncheck()
    save('attached')
    doc = read('attached')
    assert sorted(doc['attachments']) == ['another.txt','note.txt']
    assert len(doc['fields']) == 4 and ['name','CONFIRM'] in doc['fields']
    assert sorted(doc['marks']) == ['FIRST-ONLY','QA-1']
    panel('insert')
    g('#btn-attach-del').click()
    accept('another.txt')
    expect(g('#toast')).to_contain_text('已删掉')
    g('#opt-wm').uncheck()
    g('#opt-pn').uncheck()
    save('attachment-left')
    doc = read('attachment-left')
    assert doc['attachments'] == ['note.txt'] and not doc['marks']
    assert ['name','CONFIRM'] in doc['fields']


def overlays():
    for command in ('btn-nup','btn-booklet','btn-resize','btn-meta','btn-hf'):
        start()
        stamp()
        tab('tools' if command=='btn-meta' else 'insert' if command=='btn-hf' else 'page')
        cmd(command)
        if command == 'btn-meta':
            g('#meta-author').fill('Author')
            g('#meta-ok').click()
        elif command == 'btn-hf':
            accept('QAHDR')
        expect(g('#toast')).to_contain_text(re.compile('已按|已统一|属性已更新|页眉页脚已应用'), timeout=20000)
        save(command)
        doc = read(command)
        assert len(doc['pages']) == (2 if command in ['btn-nup','btn-booklet'] else 3)
        expected = ['FIRST-ONLY','QA-{}']
        assert sorted(doc['marks']) == sorted(mark.format(i+1)
            for i in range(len(doc['pages'])) for mark in expected)
        panel('insert')
        g('#opt-wm').uncheck()
        g('#opt-pn').uncheck()
        save('off-' + command)
        assert not read('off-' + command)['marks']
        page.close()


def language():
    start()
    g('#btn-original-editor').click()
    page.wait_for_url('**/tools/edit-my-pdf/edit/**', timeout=35000)
    for title, label in [('画笔','下一笔样式'),('图形','双头箭头'),('表情','手势'),('签名','上传签名图片')]:
        page.get_by_role('button',name=title, exact=True).first.click()
        expect(g('body')).to_contain_text(label, timeout=10000)
        if title == '画笔':
            for cap in ['圆头','方头','平头']:
                expect(g('.tool-dock')).to_contain_text(cap)
            expect(g('body')).not_to_contain_text('Square')
        screen('editor-' + title)
        if title == '表情':
            for query in ['点赞','thumbs up']:
                g('[aria-label="搜索表情"]').fill(query)
                expect(g('.emoji-tile[aria-label="点赞"]')).to_be_visible()
            screen('editor-emoji-search')
    page.get_by_role('button',name='在 PDF Studio 中继续').click()
    page.wait_for_url('**/tools/pdf-studio/**', timeout=35000)
    ready()
    expect(g('#page-count')).to_have_text('3')


CASES = {
    'isolation': ('01 02',isolation), 'ranges': ('03 11',ranges),
    'forms': ('04 05 09 10',forms), 'standalone': ('05',standalone), 'types': ('09',field_types), 'metadata': ('06',metadata),
    'scans': ('07 08',scans), 'signature': ('12',signature),
    'attachments': ('13 18 19',attachments), 'compare': ('14',compare),
    'presets': ('15',presets), 'language': ('16',language),
    'overlays': ('17',overlays), 'filenames': ('20',filenames)
}

if __name__ == '__main__':
    failed = []
    with sync_playwright() as driver:
        browser = driver.chromium.launch(channel=os.getenv('BROWSER_CHANNEL') or None)
        for name in sys.argv[1:] or CASES:
            ids, run = CASES[name]
            context = browser.new_context(viewport={'width':1380,'height':860}, reduced_motion='reduce')
            context.set_default_timeout(12000)
            errors = []
            try:
                run()
                assert not errors, errors
                print('Passed:',name,ids,flush=True)
            except Exception:
                import traceback
                traceback.print_exc()
                failed.append(name)
                if context.pages:
                    screen('failed-' + name)
                    print('Toast:',g('#toast').all_text_contents(),errors,flush=True)
            finally:
                context.close()
        browser.close()
    if failed:
        raise SystemExit('Failed: ' + ', '.join(failed))
