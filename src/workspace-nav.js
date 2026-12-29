/** Office-style ribbon. Existing controls retain all document operations. */
export function initWorkspaceNavigation() {
  const ribbon = document.getElementById('ribbon');
  const band = document.getElementById('ribbon-band');
  const panel = document.getElementById('tool-panel');
  const tabs = [...document.querySelectorAll('.rb-tab')];
  const tablist = document.querySelector('.office-tabs');
  const fileMenu = document.querySelector('.workspace-menu');
  const collapse = document.getElementById('btn-office-collapse');
  const legacyToggle = document.getElementById('btn-ribbon');
  const originalToProxy = new Map();
  const labels = { home:'开始', insert:'插入', page:'页面', form:'表单', tools:'工具', protect:'保护', convert:'转换', export:'导出' };
  const groups = {
    home: [ ['文件',['btn-open','btn-new','btn-append']], ['内容编辑',['tool:select','tool:text','tool:retext','tool:whiteout']], ['批注',['tool:pen','tool:highlight','tool:rect','tool:arrow']], ['样式','live-style'], ['更多',['settings:全部工具与设置']] ],
    insert: [ ['图片',['btn-insert-img','btn-img2pdf','btn-svg']], ['签名与印章',['btn-sign','btn-stamp']], ['页面内容',['btn-insert2','btn-hf','btn-imgpage']], ['水印与页码',['btn-imgwm','settings:文字水印与页码']], ['附件',['btn-attach','btn-attach-get']] ],
    page: [ ['页面操作',['btn-organize','btn-rot-l','btn-rot-r','btn-copypage','btn-del-page']], ['版面调整',['btn-crop','btn-resize','btn-nup','btn-booklet']], ['扫描整理',['btn-scan','btn-clean','btn-deskew']], ['拆分与提取',['settings:拆分与提取','btn-split-bm','btn-reverse','btn-autooutline']], ['更多',['settings:页面详细设置']] ],
    form: [ ['填写表单',['settings:填写表单','btn-form-next','btn-form-clear']], ['制作表单',['btn-field','settings:字段类型与选项']], ['表单数据',['btn-form-load','btn-form-csv']] ],
    tools: [ ['文字识别',['btn-ocr','btn-ocrpdf','btn-ocrall']], ['文档优化',['btn-compress','btn-shrink','btn-compare']], ['提取与转换',['btn-2img','btn-longimg','btn-txt','btn-copytext']], ['阅读与属性',['btn-tts','btn-night','btn-meta']], ['更多',['settings:工具详细设置']] ],
    protect: [ ['文档密码',['btn-encrypt','btn-decrypt']], ['内容脱敏',['settings:关键词遮盖','btn-redact']], ['文档检查',['btn-audit']], ['查找与替换',['btn-replace']] ],
    convert: [ ['Office 文档',['btn-docx','btn-xlsx','btn-table']], ['其他格式',['btn-tohtml','btn-pdfa','btn-extractimg']], ['转换设置',['btn-scan-preset','settings:转换详细设置']] ],
    export: [ ['PDF 输出',['btn-export','settings:选页导出','btn-preview','btn-print','btn-diagnose']], ['图片输出',['btn-png','btn-copyimg']], ['快捷预设',['preset-print','preset-submit','preset-archive']], ['输出设置',['settings:导出详细设置']] ],
  };
  const settingsIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M4 12h16M4 18h16"/><circle cx="9" cy="6" r="2"/><circle cx="15" cy="12" r="2"/><circle cx="8" cy="18" r="2"/></svg>';
  let drawerReturn = null;
  const resolve = name => name.startsWith('tool:') ? document.querySelector('[data-tool="'+name.slice(5)+'"]') : document.getElementById(name);
  function closeSettings(restore = false) {
    document.body.classList.remove('office-settings-open');
    document.querySelectorAll('.office-details').forEach(b => b.setAttribute('aria-expanded','false'));
    if (restore) drawerReturn?.focus();
  }
  function openSettings(button, source) {
    drawerReturn = button;
    fileMenu.open = false;
    document.body.classList.add('office-settings-open');
    document.getElementById('tool-panel-title').textContent = labels[activeTab()]+' · 详细设置';
    document.getElementById('tool-panel-description').textContent = '调整当前功能的参数，或使用更多工具。';
    document.querySelectorAll('.office-details').forEach(b => b.setAttribute('aria-expanded',String(b===button)));
    panel.scrollTop = 0;
    if (source) { source.scrollIntoView({block:'start'}); source.focus?.({preventScroll:true}); }
    else document.getElementById('btn-panel-close').focus({preventScroll:true});
  }
  function makeCommand(name) {
    const button = document.createElement('button');
    button.className = 'tool big office-command';
    if (name.startsWith('settings:')) {
      button.classList.add('office-details');
      button.innerHTML = settingsIcon;
      const text = document.createElement('span'); text.textContent=name.slice(9); button.append(text);
      button.setAttribute('aria-expanded','false'); button.setAttribute('aria-controls','tool-panel');
      button.addEventListener('click',()=>{
        const anchors={'关键词遮盖':'mask-word','选页导出':'output-range','文字水印与页码':'wm-text','填写表单':'form-fields','字段类型与选项':'field-kind','拆分与提取':'range-input'};
        const target = document.getElementById(anchors[name.slice(9)]);
        openSettings(button,target);
        if (target?.id === 'output-range') panel.scrollTop = 0;
      });
      return button;
    }
    const source = resolve(name);
    if (!source) return null;
    button.dataset.command = name;
    button.title = source.title;
    const icon = source.querySelector('svg');
    if (icon) { const svg=icon.cloneNode(true); svg.setAttribute('aria-hidden','true'); button.append(svg); }
    else button.innerHTML=settingsIcon;
    const text=document.createElement('span');text.textContent=source.querySelector('span')?.textContent || source.textContent.trim();button.append(text);
    originalToProxy.set(source,button);
    return button;
  }
  for (const [tab, sections] of Object.entries(groups)) {
    const strip=document.createElement('div');strip.className='office-groups';strip.dataset.ribbonTab=tab;
    strip.id='ribbon-'+tab;strip.setAttribute('role','tabpanel');strip.setAttribute('aria-labelledby','tab-'+tab);
    for (const [label,names] of sections) {
      const group=document.createElement('div');group.className='office-group';group.setAttribute('role','group');group.setAttribute('aria-label',label);
      const controls=document.createElement('div');controls.className='office-group-tools';
      if (names==='live-style') {
        controls.classList.add('office-live-style');
        const style=document.querySelector('[data-panel="home"] .g-body.style-stack');
        if(style) { style.closest('.group').hidden=true; controls.append(style); }
      } else for (const name of names) { const button=makeCommand(name); if(button) controls.append(button); }
      const caption=document.createElement('div');caption.className='office-group-name';caption.textContent=label;
      group.append(controls,caption);strip.append(group);
    }
    band.append(strip);
  }
  function activeTab() { return tabs.find(t=>t.classList.contains('active'))?.dataset.tab || 'home'; }
  function sync() {
    const current=activeTab(), collapsed=document.body.classList.contains('ribbon-collapsed');
    for(const tab of tabs) { tab.setAttribute('aria-selected',String(tab.dataset.tab===current));tab.tabIndex=tab.dataset.tab===current?0:-1; }
    for(const strip of band.children) strip.hidden=strip.dataset.ribbonTab!==current;
    collapse.setAttribute('aria-expanded',String(!collapsed));collapse.setAttribute('aria-label',collapsed?'展开功能区':'收起功能区');collapse.title=collapsed?'展开功能区':'收起功能区（也可双击标签）';
    ribbon.dataset.collapsed=String(collapsed);
    requestAnimationFrame(syncScroll);
  }
  function syncScroll() {
    const overflow=band.scrollWidth>band.clientWidth+2;
    const left=document.querySelector('.office-scroll.prev'),right=document.querySelector('.office-scroll.next');
    left.hidden=!overflow;right.hidden=!overflow;left.disabled=band.scrollLeft<2;right.disabled=band.scrollLeft+band.clientWidth>=band.scrollWidth-2;
  }
  fileMenu.classList.add('office-file');
  fileMenu.querySelector('summary').innerHTML='文件 <span aria-hidden="true">⌄</span>';
  document.querySelector('.rb-tabs').insertBefore(fileMenu,document.querySelector('.office-quick'));
  document.querySelector('.rb-tabs').append(document.getElementById('recent-drop'));
  const fileActions=document.createElement('div');fileActions.className='office-file-actions';
  for(const [command,label] of [['btn-open','打开 PDF'],['btn-new','新建空白文档'],['btn-quick-export','下载 PDF']]){
    const button=document.createElement('button');button.className='mini tb-btn';button.dataset.command=command;button.textContent=label;fileActions.append(button);
  }
  fileMenu.querySelector('.menu-document').after(fileActions);
  for(const [id,label] of Object.entries({stroke:'线条粗细',fsize:'文字字号',alpha:'标注透明度'}))document.getElementById(id).setAttribute('aria-label',label);
  document.querySelectorAll('#swatches button').forEach(button=>button.setAttribute('aria-label',button.title || '标注颜色 '+button.style.backgroundColor));
  for(const tab of tabs) {
    tab.id='tab-'+tab.dataset.tab;tab.setAttribute('role','tab');tab.setAttribute('aria-controls','ribbon-'+tab.dataset.tab);
    tab.removeAttribute('aria-expanded');
    tab.addEventListener('click',()=>{closeSettings();fileMenu.open=false;band.scrollLeft=0;sync();});
    tab.addEventListener('keydown',event=>{
      const index=tabs.indexOf(tab);let next=null;
      if(event.key==='ArrowRight')next=(index+1)%tabs.length;
      if(event.key==='ArrowLeft')next=(index-1+tabs.length)%tabs.length;
      if(event.key==='Home')next=0;if(event.key==='End')next=tabs.length-1;
      if(next!==null){event.preventDefault();tabs[next].click();tabs[next].focus();tabs[next].scrollIntoView({block:'nearest',inline:'nearest'});}
    });
  }
  collapse.addEventListener('click',()=>{closeSettings();legacyToggle.click();});
  new MutationObserver(sync).observe(document.body,{attributes:true,attributeFilter:['class']});
  fileMenu.addEventListener('toggle',()=>{if(fileMenu.open)closeSettings();});
  document.getElementById('btn-panel-close').addEventListener('click',()=>closeSettings(true));
  document.addEventListener('click',event=>{if(!event.target.closest('#tool-panel,.office-details,.rb-find,#dialog,dialog,a[download]'))closeSettings();});
  document.addEventListener('keydown',event=>{
    if (event.target.closest?.('dialog[open]') || !document.getElementById('dialog').hidden) return;
    if(event.key==='Escape'&&document.body.classList.contains('office-settings-open')){event.preventDefault();event.stopPropagation();closeSettings(true);}
  },{capture:true});
  document.addEventListener('ribbon-reveal',event=>{
    const source=event.detail.source,proxy=originalToProxy.get(source);
    if(proxy&&!proxy.closest('[hidden]'))event.detail.target=proxy;
    else openSettings(null,source);
  });
  for(const button of document.querySelectorAll('[data-command]')) {
    const source=resolve(button.dataset.command);if(!source)continue;
    if(!button.querySelector('svg')){const icon=source.querySelector('svg');if(icon){const svg=icon.cloneNode(true);svg.setAttribute('aria-hidden','true');button.prepend(svg);}}
    const update=()=>{button.disabled=source.disabled || (source.id.startsWith('btn-form-') && source.hidden);if(button.dataset.command.startsWith('tool:')){const active=source.classList.contains('active');button.classList.toggle('active',active);button.setAttribute('aria-pressed',String(active));}};
    new MutationObserver(update).observe(source,{attributes:true,attributeFilter:['class','disabled','hidden']});update();
    button.addEventListener('click', event => {
      if (source.id === 'btn-ocr' || source.id === 'btn-audit' || source.id === 'btn-form-next' || source.id === 'btn-form-clear') {
        // These actions need the drawer to display their result or take focus.
        event.stopPropagation();
        openSettings(button, source);
      }
      source.click();
    });
  }
  document.querySelector('.office-scroll.prev').addEventListener('click',()=>band.scrollBy({left:-330,behavior:'smooth'}));
  document.querySelector('.office-scroll.next').addEventListener('click',()=>band.scrollBy({left:330,behavior:'smooth'}));
  band.addEventListener('scroll',syncScroll,{passive:true});new ResizeObserver(syncScroll).observe(band);
  sync();
}
