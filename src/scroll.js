/* 连续滚动预览列表
   职责只有三件：把每页排成一列、只渲染看得见的页、点哪页就通知外面切过去。
   编辑仍然由 main.js 的单页编辑器（#page-wrap）负责，它会被搬进当前页的槽位。 */
export class ScrollList {
  constructor({ list, onPick, renderPage, onCenterPage = null }) {
    this.list = list;
    this.onPick = onPick;
    this.onCenterPage = onCenterPage;
    this.centerI = -1;
    this.centerTimer = 0;
    this.renderPage = renderPage;
    this.items = [];
    this.active = -1;
    this.scaleOf = () => 1;
    this.io = new IntersectionObserver(
      (es) => { for (const e of es) if (e.isIntersecting) this.draw(e.target.__i); },
      { root: list, rootMargin: '800px 0px' }
    );
    this.onClick = (e) => {
      const slot = e.target.closest('.pv-slot');
      if (!slot) return;
      const i = +slot.dataset.i;
      if (i !== this.active) this.onPick(i);
    };
    this.raf = 0;
    this.onScroll = () => {
      cancelAnimationFrame(this.raf);
      this.raf = requestAnimationFrame(() => this.drawVisible());
      clearTimeout(this.centerTimer);
      this.centerTimer = setTimeout(() => this.reportCenter(), 300);
    };
    list.addEventListener('click', this.onClick);
    list.addEventListener('scroll', this.onScroll, { passive: true });
  }

  /* specs: [{ page, rotation, width, height }] */
  build(specs) {
    this.io.disconnect();
    this.list.innerHTML = '';
    this.items = [];
    specs.forEach((spec, i) => {
      const el = document.createElement('div');
      el.className = 'pv-slot';
      el.dataset.i = i;
      el.__i = i;
      el.__spec = spec;
      el.__drawn = false;
      el.innerHTML = `<span class="pv-no">${i + 1}</span><canvas class="pv-canvas"></canvas>`;
      if (i === this.active) el.classList.add('active');
      this.list.appendChild(el);
      this.items.push(el);
      this.io.observe(el);
    });
  }

  /* scaleOf(width) 由外面给（与单页编辑器同一套缩放规则） */
  layout(scaleOf) {
    this.scaleOf = scaleOf;
    for (const el of this.items) {
      const s = this.scaleOf(el.__spec.width, el.__spec.height);
      el.style.width = `${Math.round(el.__spec.width * s)}px`;
      el.style.height = `${Math.round(el.__spec.height * s)}px`;
      el.__drawn = false;
      el.querySelector('.pv-canvas').width = 0;
    }
    this.drawVisible();
  }

  draw(i) {
    const el = this.items[i];
    if (!el || el.__drawn || i === this.active) return;
    el.__drawn = true;
    const cv = el.querySelector('.pv-canvas');
    const s = el.__spec;
    Promise.resolve()
      .then(() => this.renderPage(s.page, cv, this.scaleOf(s.width, s.height), s.rotation, 1))
      .catch(() => { el.__drawn = false; });
  }

  drawVisible() {
    const lr = this.list.getBoundingClientRect();
    for (const el of this.items) {
      const r = el.getBoundingClientRect();
      if (r.bottom > lr.top - 800 && r.top < lr.bottom + 800) this.draw(el.__i);
      else this.release(el);
    }
  }

  /* 离屏太远的画布直接释放：一张 1304px 宽的 A4 约 9MB，百页文档不释放会吃满内存 */
  release(el) {
    if (el.__i === this.active || !el.__drawn) return;
    el.__drawn = false;
    el.querySelector('.pv-canvas').width = 0;
  }

  setActive(i, editorEl) {
    const prev = this.items[this.active];
    if (prev && this.active !== i) {
      prev.__drawn = false;
      prev.querySelector('.pv-canvas').width = 0;
    }
    this.active = i;
    this.items.forEach((el, k) => el.classList.toggle('active', k === i));
    const slot = this.items[i];
    if (slot && editorEl) {
      slot.appendChild(editorEl);
      editorEl.style.margin = '0';
    }
    if (prev && this.active !== -1) this.draw(this.items.indexOf(prev));
  }

  /* 滚动停下后，把「最靠近视口中线」的那页报给外面（用于自动同步当前页） */
  reportCenter() {
    if (!this.items.length) return;
    const lr = this.list.getBoundingClientRect();
    const mid = lr.top + lr.height / 2;
    let best = 0;
    let bestD = Infinity;
    this.items.forEach((el, i) => {
      const r = el.getBoundingClientRect();
      const d = Math.abs(r.top + r.height / 2 - mid);
      if (d < bestD) { bestD = d; best = i; }
    });
    if (best !== this.centerI) {
      this.centerI = best;
      this.onCenterPage?.(best);
    }
  }

  scrollTo(i) {
    const el = this.items[i];
    if (el) this.list.scrollTop = el.offsetTop - 24;
  }

  destroy() {
    clearTimeout(this.centerTimer);
    cancelAnimationFrame(this.raf);
    this.io.disconnect();
    this.list.removeEventListener('scroll', this.onScroll);
    this.list.removeEventListener('click', this.onClick);
    this.list.innerHTML = '';
    this.items = [];
  }
}
