import { fabric } from 'fabric';
import { canvasPixelRatio } from './reader-geometry.js';

export { fabric };

const INK_TYPES = new Set(['pen', 'highlight', 'line', 'arrow', 'measure']);

/* 标注身份签名：用来在「从画布重建模型」时把 resolved 这类非图形状态带回去。
   严格签名含宽高；宽松签名不含——文字标注的 w/h 是外框尺寸，从 fabric 反推时会变成
   实测文本宽度（120 → 68 之类），只靠严格签名会让「已解决」在文字批注上悄悄丢掉。 */
const annotSig = (m) =>
  [
    m.type,
    Math.round(m.x || 0),
    Math.round(m.y || 0),
    Math.round(m.w || 0),
    Math.round(m.h || 0),
    (m.text || '').slice(0, 40),
    m.points && m.points.length ? `${Math.round(m.points[0].x)},${Math.round(m.points[0].y)}` : ''
  ].join('|');
const annotSigLoose = (m) =>
  [
    m.type,
    Math.round(m.x || 0),
    Math.round(m.y || 0),
    (m.text || '').slice(0, 40),
    m.points && m.points.length ? `${Math.round(m.points[0].x)},${Math.round(m.points[0].y)}` : ''
  ].join('|');
const SHAPE_TYPES = new Set(['rect', 'ellipse', 'text', 'image', 'whiteout']);
const DRAG_TYPES = new Set(['rect', 'ellipse', 'whiteout', 'field', 'link']);
const FONT_STACK = '"Microsoft YaHei","PingFang SC","Noto Sans SC",sans-serif';

function hexA(hex, alpha) {
  const h = String(hex || '#000000').replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const n = parseInt(full, 16) || 0;
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${alpha})`;
}

/**
 * 标注层。
 * 模型坐标为「视图空间 pt，左上原点，y 向下，未缩放」，与 pdf.js viewport(scale=1) 一致。
 *  - pen / highlight / line / arrow / retext 预览：画在 ink canvas 上（模型驱动，缩放时重绘）
 *  - rect / ellipse / text / image / whiteout：fabric 对象（可选中、拖动、缩放）
 */
export class Annotator {
  constructor({ inkCanvas, fabricCanvas, pageWrap, onChange }) {
    this.ink = inkCanvas;
    this.ctx = inkCanvas.getContext('2d');
    this.wrap = pageWrap;
    this.onChange = onChange || (() => {});
    this.onNeedImage = null;
    this.onNeedRetext = null;
    this.onNeedMark = null;
    this.onNeedField = null;
    this.onNeedLink = null;
    this.onLinkEdit = null;
    this.onMeasure = null;
    this.mmPerPt = 25.4 / 72;   // 1pt 等于多少毫米，测量标定后可改

    this.scale = 1;
    this.previewPixelRatio = 1;
    this.w = 0;
    this.h = 0;
    this.model = [];
    this.tool = 'select';
    this.style = { color: '#e11d48', width: 3, opacity: 1, fontSize: 14 };

    this._undo = [];
    this._redo = [];
    this._draw = null;
    this._shape = null;
    this._shapeStart = null;
    this.onFieldEdit = null;

    this.canvas = new fabric.Canvas(fabricCanvas, {
      selection: true,
      preserveObjectStacking: true,
      backgroundColor: null,
      stopContextMenu: true,
      fireRightClick: false
    });

    // Fabric 5.3 reads a global DPR in its retina initializer. Keep this canvas's
    // preview allocation bounded without changing other/export canvases.
    this.canvas.getRetinaScaling = () => this.previewPixelRatio;
    this.canvas._isRetinaScaling = () => this.previewPixelRatio !== 1;
    this.canvas._initRetinaScaling = () => {
      if (this.previewPixelRatio === 1) return;
      this.canvas.__initRetinaScaling(this.previewPixelRatio, this.canvas.lowerCanvasEl, this.canvas.contextContainer);
      if (this.canvas.upperCanvasEl) this.canvas.__initRetinaScaling(this.previewPixelRatio, this.canvas.upperCanvasEl, this.canvas.contextTop);
    };

    this.canvas.on('object:modified', ({ target }) => {
      if (target?.__skipTextModified) { delete target.__skipTextModified; this.onChange(); return; }
      this._snapshot(); this.onChange();
    });
    this.canvas.on('object:added', () => this.onChange());
    this.canvas.on('object:removed', () => this.onChange());
    this.canvas.on('mouse:dblclick', (opt) => {
      const o = opt.target;
      if (o && o.__kind === 'field') this.onFieldEdit?.(o.__meta?.name);
      else if (o && o.__kind === 'link') {
        const sc = this.scale || 1;
        this.onLinkEdit?.(
          { x: o.left / sc, y: o.top / sc, w: (o.width * o.scaleX) / sc, h: (o.height * o.scaleY) / sc },
          o.__meta || {}
        );
      }
      else if (!o && this.tool === 'select' && !this.wrap.classList.contains('textsel-mode')) {
        this.onNeedRetext?.(opt.e, this._pt(opt.e));
      }
    });
    this.canvas.on('text:editing:entered', ({target}) => { target.__editInitialText=target.text;this._textBefore=target.__newText?null:JSON.stringify(this.serialize()); });
    this.canvas.on('text:editing:exited', ({target}) => {
      if(target)target.__skipTextModified=target.text!==target.__editInitialText;
      if(target?.__kind==='text'&&!(target.text||'').trim())this.canvas.remove(target);
      if(this._textBefore&&this._textBefore!==JSON.stringify(this.serialize())){
        this._undo.push(this._textBefore);if(this._undo.length>80)this._undo.shift();this._redo.length=0;
      }
      if(target)delete target.__newText;this._textBefore=null;this.onChange();this.onTextEditEnd?.();
    });

    this.canvas.on('text:changed', () => this.onChange());
    this._bindPointer();
  }

  /* 正在画笔画/拖形状时不要被外部切页打断 */
  get busy() { return !!(this._draw || this._shape); }
  get editingText() { return !!this.canvas.getActiveObject()?.isEditing; }

  /* ================= 视口 ================= */
  setViewport(w, h, scale) {
    const keep = this.serialize();
    this.w = w;
    this.h = h;
    this.scale = scale;

    this.previewPixelRatio = canvasPixelRatio(Math.round(w * scale), Math.round(h * scale), window.devicePixelRatio || 1);
    this.canvas.setDimensions({ width: Math.round(w * scale), height: Math.round(h * scale) });
    this.canvas.calcOffset();

    const dpr = this.previewPixelRatio;
    this.ink.width = Math.max(1, Math.floor(w * scale * dpr));
    this.ink.height = Math.max(1, Math.floor(h * scale * dpr));
    this.ink.style.width = `${w * scale}px`;
    this.ink.style.height = `${h * scale}px`;

    this.load(keep);
  }

  load(model) {
    this.model = (model || []).map((m) => ({ ...m }));
    this.canvas.clear();
    this.canvas.backgroundColor = null;
    for (const m of this.model) {
      if (SHAPE_TYPES.has(m.type) || m.type === 'field' || m.type === 'link') {
        const obj = this._toFabric(m);
        if (obj) {
          if (m.locked) obj.__locked = true;
          this.canvas.add(obj);
        }
      }
    }
    this.canvas.discardActiveObject();
    this.setTool(this.tool);
    this.canvas.renderAll();
    this.paintInk();
    this.onChange();
  }

  serialize() {
    const s = this.scale || 1;
    // 「已解决」是复核状态，不是图形属性；图形对象从画布重建时会丢，
    // 所以按「类型 + 位置 + 尺寸 + 文字」的签名把它带回去
    const done = new Set(this.model.filter((m) => m.resolved).map(annotSig));
    const doneLoose = new Set(this.model.filter((m) => m.resolved).map(annotSigLoose));
    const out = this.model
      .filter((m) => INK_TYPES.has(m.type) || m.type === 'retext' || m.type === 'mark')
      .map((m) => ({ ...m }));
    for (const obj of this.canvas.getObjects()) {
      const m = this._fromFabric(obj, s);
      if (m) {
        if (obj.__locked) m.locked = true;
        out.push(m);
      }
    }
    for (const m of out) {
      if (m.resolved) continue;
      if (done.has(annotSig(m)) || doneLoose.has(annotSigLoose(m))) m.resolved = true;
    }
    return out;
  }

  /** 把某一页的模型渲染成整页透明 PNG（供导出叠加），k 为清晰度倍数 */
  exportInk(model, w, h, k) {
    const cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.round(w * k));
    cv.height = Math.max(1, Math.round(h * k));
    const ctx = cv.getContext('2d');
    ctx.setTransform(k, 0, 0, k, 0, 0);
    for (const m of model || []) {
      if (INK_TYPES.has(m.type) && m.type !== 'measure') this._paintStroke(m, ctx);
    }
    return cv.toDataURL('image/png');
  }

  /* ================= 模型 <-> fabric ================= */
  _base(m) {
    const s = this.scale;
    return {
      left: m.x * s,
      top: m.y * s,
      originX: 'left',
      originY: 'top',
      lockRotation: true,
      strokeUniform: true,
      cornerColor: '#4c8dff',
      cornerStyle: 'circle',
      transparentCorners: false,
      cornerSize: 8,
      borderColor: '#4c8dff'
    };
  }

  _toFabric(m) {
    const s = this.scale;
    if (m.type === 'field') {
      const o = new fabric.Rect({
        ...this._base(m),
        width: Math.max(m.w * s, 1),
        height: Math.max(m.h * s, 1),
        fill: 'rgba(26,115,232,0.08)',
        stroke: '#1a73e8',
        strokeWidth: 1.5,
        strokeDashArray: [5, 4],
        opacity: 1,
        selectable: false,
        evented: true,
        lockRotation: true,
        strokeUniform: true,
        hoverCursor: 'pointer',
        __kind: 'field'
      });
      o.__meta = { name: m.name, kind: m.kind, options: m.options, value: m.value };
      return o;
    }
    if (m.type === 'link') {
      const o = new fabric.Rect({
        ...this._base(m),
        width: Math.max(m.w * s, 1),
        height: Math.max(m.h * s, 1),
        fill: 'rgba(15,157,88,0.10)',
        stroke: '#0f9d58',
        strokeWidth: 1.2,
        strokeDashArray: [4, 3],
        opacity: 1,
        selectable: false,
        evented: true,
        lockRotation: true,
        strokeUniform: true,
        hoverCursor: 'pointer',
        __kind: 'link'
      });
      o.__meta = { url: m.url || '', page: m.page || 0 };
      return o;
    }
    if (m.type === 'rect' || m.type === 'whiteout') {
      return new fabric.Rect({
        ...this._base(m),
        width: Math.max(m.w * s, 1),
        height: Math.max(m.h * s, 1),
        fill: m.type === 'whiteout' ? m.color : m.fill ? hexA(m.color, m.fill) : 'transparent',
        stroke: m.type === 'whiteout' ? null : m.color,
        strokeWidth: m.type === 'whiteout' ? 0 : m.width * s,
        opacity: m.opacity ?? 1,
        __kind: m.type
      });
    }
    if (m.type === 'ellipse') {
      return new fabric.Ellipse({
        ...this._base(m),
        rx: Math.max((m.w * s) / 2, 0.5),
        ry: Math.max((m.h * s) / 2, 0.5),
        fill: m.fill ? hexA(m.color, m.fill) : 'transparent',
        stroke: m.color,
        strokeWidth: m.width * s,
        opacity: m.opacity ?? 1,
        __kind: 'ellipse'
      });
    }
    if (m.type === 'text') {
      return new fabric.Textbox(m.text || '', {
        ...this._base(m),
        width: Math.max(m.w * s, 20),
        fontSize: Math.max(m.size * s, 4),
        fontFamily: FONT_STACK,
        fill: m.color,
        opacity: m.opacity ?? 1,
        splitByGrapheme: true,
        editable: true,
        __kind: 'text'
      });
    }
    if (m.type === 'image' && m.src) {
      const img = new Image();
      const o = new fabric.Image(img, {
        ...this._base(m), width: m.w * s, height: m.h * s,
        opacity: m.opacity ?? 1, __kind: 'image'
      });
      o.__src = m.src;
      o.__imageReady = new Promise((resolve) => {
        img.onload = () => {
          o.setElement(img);
          o.set({ scaleX: m.w * s / img.naturalWidth, scaleY: m.h * s / img.naturalHeight });
          o.setCoords();
          this.canvas.requestRenderAll();
          resolve();
        };
        img.onerror = () => { console.warn('图片批注解码失败'); resolve(); };
      });
      img.src = m.src;
      return o;
    }
    return null;
  }

  _alpha(c) {
    if (typeof c !== 'string') return 0;
    const mm = c.match(/rgba?\([^)]*,\s*([\d.]+)\s*\)$/);
    return mm ? Number(mm[1]) : c.startsWith('#') ? 1 : 0;
  }

  _fromFabric(obj, s) {
    const kind = obj.__kind;
    // 多选时对象挂在 ActiveSelection 里，left/top 是组内坐标；用矩阵把局部左上角
    // 映射到画布坐标再除以缩放，否则批量改色/对齐之后模型里的 x/y 会整体偏移。
    // 非分组对象：矩阵平移就是 left/top，结果与直接读 obj.left 完全一致。
    const box = fabric.util.transformPoint(
      new fabric.Point(-obj.width / 2, -obj.height / 2),
      obj.calcTransformMatrix()
    );
    // fabric 的 left/top 是「含描边的外框」左上角，而模型里的 x/y 是描边中线（和 PDF 里
    // drawRectangle 的口径一致）。不减掉半个线宽的话，每 load→serialize 一次就偏移半个线宽，
    // 反复切页会让图形一点点爬走。
    const sw = obj.strokeWidth || 0;
    const offX = sw ? (obj.strokeUniform ? sw : sw * (obj.scaleX || 1)) / 2 : 0;
    const offY = sw ? (obj.strokeUniform ? sw : sw * (obj.scaleY || 1)) / 2 : 0;
    const x = (box.x - offX) / s;
    const y = (box.y - offY) / s;
    if (kind === 'field') {
      const meta = obj.__meta || {};
      return {
        type: 'field', x, y,
        w: (obj.width * obj.scaleX) / s,
        h: (obj.height * obj.scaleY) / s,
        name: meta.name, kind: meta.kind, options: meta.options, value: meta.value
      };
    }
    if (kind === 'link') {
      const meta = obj.__meta || {};
      return {
        type: 'link', x, y,
        w: (obj.width * obj.scaleX) / s,
        h: (obj.height * obj.scaleY) / s,
        url: meta.url || '', page: meta.page || 0
      };
    }
    if (kind === 'rect' || kind === 'whiteout') {
      const w = (obj.width * obj.scaleX) / s;
      const h = (obj.height * obj.scaleY) / s;
      if (kind === 'whiteout') return { type: 'whiteout', x, y, w, h, color: obj.fill };
      return {
        type: 'rect', x, y, w, h,
        color: obj.stroke,
        width: (obj.strokeWidth * (obj.strokeUniform ? 1 : obj.scaleX)) / s,
        fill: this._alpha(obj.fill),
        opacity: obj.opacity ?? 1
      };
    }
    if (kind === 'ellipse') {
      return {
        type: 'ellipse', x, y,
        w: (obj.width * obj.scaleX) / s,
        h: (obj.height * obj.scaleY) / s,
        color: obj.stroke,
        width: (obj.strokeWidth * (obj.strokeUniform ? 1 : obj.scaleX)) / s,
        fill: this._alpha(obj.fill),
        opacity: obj.opacity ?? 1
      };
    }
    if (kind === 'text') {
      return {
        type: 'text', x, y,
        w: (obj.width * obj.scaleX) / s,
        text: obj.text || '',
        h: (obj.height * (obj.scaleY || 1)) / s,
        size: (obj.fontSize * obj.scaleY) / s,
        color: obj.fill,
        opacity: obj.opacity ?? 1
      };
    }
    if (kind === 'image') {
      return {
        type: 'image', x, y,
        w: (obj.width * obj.scaleX) / s,
        h: (obj.height * obj.scaleY) / s,
        src: obj.__src,
        opacity: obj.opacity ?? 1
      };
    }
    return null;
  }

  /* ================= ink 绘制 ================= */
  paintInk() {
    const s = this.scale || 1;
    const dpr = this.previewPixelRatio;
    const ctx = this.ctx;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.ink.width, this.ink.height);
    ctx.setTransform(s * dpr, 0, 0, s * dpr, 0, 0);
    for (const m of this.model) {
      if (m.type === 'retext') this._paintRetext(m, ctx);
      else if (m.type === 'mark') this._paintMark(m, ctx);
      else if (INK_TYPES.has(m.type)) this._paintStroke(m, ctx);
    }
  }

  _paintMark(m, ctx) {
    const y = m.kind === 'strike' ? m.y + m.h * 0.55 : m.y + m.h * 0.92;
    ctx.save();
    ctx.globalAlpha = m.opacity ?? 1;
    ctx.strokeStyle = m.color || '#e02424';
    ctx.lineWidth = Math.max(m.width || 1.2, 0.6);
    ctx.beginPath();
    ctx.moveTo(m.x, y);
    ctx.lineTo(m.x + m.w, y);
    ctx.stroke();
    ctx.restore();
  }

  _paintStroke(m, ctx) {
    const pts = m.points || [];
    if (pts.length < 2) return;
    ctx.save();
    ctx.globalAlpha = m.type === 'highlight' ? (m.opacity ?? 0.35) : (m.opacity ?? 1);
    ctx.strokeStyle = m.color;
    ctx.lineWidth = m.width;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    if (m.type === 'measure') ctx.setLineDash([6, 4]);
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < pts.length; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.stroke();
    if (m.type === 'arrow') {
      const a = pts[pts.length - 2];
      const b = pts[pts.length - 1];
      const ang = Math.atan2(b.y - a.y, b.x - a.x);
      const len = Math.max(m.width * 3.4, 9);
      ctx.beginPath();
      ctx.moveTo(b.x, b.y);
      ctx.lineTo(b.x - len * Math.cos(ang - 0.42), b.y - len * Math.sin(ang - 0.42));
      ctx.lineTo(b.x - len * Math.cos(ang + 0.42), b.y - len * Math.sin(ang + 0.42));
      ctx.closePath();
      ctx.fillStyle = m.color;
      ctx.fill();
    }
    if (m.type === 'measure') {
      const a = pts[0];
      const b = pts[pts.length - 1];
      const mm = Math.hypot(b.x - a.x, b.y - a.y) * (this.mmPerPt || 25.4 / 72);
      const ang = Math.atan2(b.y - a.y, b.x - a.x);
      const tick = Math.max(4, m.width * 2.2);
      ctx.setLineDash([]);
      ctx.beginPath();
      for (const q of [a, b]) {
        ctx.moveTo(q.x - tick * Math.sin(ang), q.y + tick * Math.cos(ang));
        ctx.lineTo(q.x + tick * Math.sin(ang), q.y - tick * Math.cos(ang));
      }
      ctx.stroke();
      const txt = `${mm.toFixed(1)} mm`;
      const fs = Math.max(10, m.width * 3);
      ctx.font = `600 ${fs}px ${FONT_STACK}`;
      const tw = ctx.measureText(txt).width;
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      ctx.globalAlpha = 0.9;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(mx - tw / 2 - 4, my - fs * 0.8, tw + 8, fs * 1.5);
      ctx.globalAlpha = 1;
      ctx.fillStyle = m.color;
      ctx.fillText(txt, mx - tw / 2, my + fs * 0.36);
    }
    ctx.restore();
  }

  _paintRetext(m, ctx) {
    ctx.save();
    ctx.fillStyle = m.mask || '#ffffff';
    ctx.fillRect(m.x, m.y, m.w, m.h);
    // Export draws every wrapped line; do not hide overflow only in the preview.
    ctx.fillStyle = m.color;
    ctx.font = `${m.size}px ${FONT_STACK}`;
    ctx.textBaseline = 'alphabetic';
    const lines = wrapText(m.text, m.w, (t) => ctx.measureText(t).width);
    lines.forEach((line, i) => ctx.fillText(line, m.x, m.y + m.size * (0.82 + i * 1.28)));
    ctx.restore();
  }

  /* ================= 指针 ================= */
  _bindPointer() {
    const wrap = this.wrap;

    const down = (e) => {
      if (e.button !== 0 || !this.w || !this.h) return;
      const p = this._pt(e);
      if (this.tool === 'erase') { this.eraseAtEvent(e); return; }
      if (this.tool === 'text') { e.preventDefault(); this._addText(p); return; }
      if (this.tool === 'image') { this.onNeedImage?.(p); return; }
      if (this.tool === 'retext') { this.onNeedRetext?.(e, p); return; }
      if (this.tool === 'underline' || this.tool === 'strike') { this.onNeedMark?.(e, p, this.tool); return; }
      if (INK_TYPES.has(this.tool)) {
        this._draw = { type: this.tool, points: [p] };
        this._paintLive();
        e.preventDefault();
        return;
      }
      if (DRAG_TYPES.has(this.tool)) { this._startShape(p); e.preventDefault(); }
    };

    const move = (e) => {
      if (!this._draw && !this._shape) return;
      const p = this._pt(e);
      if (this._draw) {
        const d0 = this._draw;
        if (d0.type === 'line' || d0.type === 'arrow' || d0.type === 'measure') {
          d0.points.length = 1;
          d0.points.push(p);
          this._paintLive();
          return;
        }
        const last = this._draw.points[this._draw.points.length - 1];
        if (Math.hypot(p.x - last.x, p.y - last.y) < 0.8 / this.scale) return;
        this._draw.points.push(p);
        this._paintLive();
      } else if (this._shape) {
        this._updateShape(p);
      }
    };

    const up = () => {
      if (this._draw) {
        const d = this._draw;
        this._draw = null;
        if (d.points.length > 1) {
          this._snapshot();
          this.model.push({
            type: d.type,
            points: d.points,
            color: this.style.color,
            width: d.type === 'highlight' ? this.style.width * 3 : this.style.width,
            opacity: d.type === 'highlight' ? 0.35 : this.style.opacity
          });
          this.paintInk();
          this.onChange();
          if (d.type === 'measure' && this.onMeasure) this.onMeasure(this.model[this.model.length - 1]);
        } else {
          this.paintInk();
        }
      }
      if (this._shape) this._finishShape();
    };

    wrap.addEventListener('pointerdown', down);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }

  _pt(e) {
    const r = this.wrap.getBoundingClientRect();
    return {
      x: (e.clientX - r.left) / (this.scale || 1),
      y: (e.clientY - r.top) / (this.scale || 1)
    };
  }

  ptFromEvent(e) { return this._pt(e); }

  _paintLive() {
    this.paintInk();
    if (!this._draw) return;
    const d = this._draw;
    this._paintStroke({
      type: d.type,
      points: d.points,
      color: this.style.color,
      width: d.type === 'highlight' ? this.style.width * 3 : this.style.width,
      opacity: d.type === 'highlight' ? 0.35 : this.style.opacity
    }, this.ctx);
  }

  _startShape(p) {
    this._shapeStart = p;
    const s = this.scale;
    const isW = this.tool === 'whiteout';
    const isF = this.tool === 'field';
    const isL = this.tool === 'link';
    const common = {
      left: p.x * s,
      top: p.y * s,
      originX: 'left',
      originY: 'top',
      stroke: isW ? null : isL ? '#0f9d58' : isF ? '#1a73e8' : this.style.color,
      strokeWidth: isW ? 0 : isL ? 1.2 : isF ? 1.5 : this.style.width * s,
      strokeDashArray: isL ? [4, 3] : isF ? [5, 4] : null,
      fill: isW ? this.style.color : isL ? 'rgba(15,157,88,0.10)' : isF ? 'rgba(26,115,232,0.08)' : 'transparent',
      strokeUniform: true,
      lockRotation: true,
      cornerColor: '#4c8dff',
      cornerStyle: 'circle',
      transparentCorners: false,
      cornerSize: 8,
      borderColor: '#4c8dff',
      opacity: isW ? 1 : this.style.opacity,
      __kind: isL ? 'link-preview' : isF ? 'field-preview' : this.tool
    };
    this._shape = this.tool === 'ellipse'
      ? new fabric.Ellipse({ ...common, rx: 1, ry: 1 })
      : new fabric.Rect({ ...common, width: 1, height: 1 });
    this.canvas.add(this._shape);
  }

  _updateShape(p) {
    const s = this.scale;
    const a = this._shapeStart;
    const x = Math.min(a.x, p.x) * s;
    const y = Math.min(a.y, p.y) * s;
    const w = Math.max(Math.abs(p.x - a.x) * s, 1);
    const h = Math.max(Math.abs(p.y - a.y) * s, 1);
    if (this._shape.type === 'ellipse') this._shape.set({ left: x, top: y, rx: w / 2, ry: h / 2 });
    else this._shape.set({ left: x, top: y, width: w, height: h });
    this._shape.setCoords();
    this.canvas.renderAll();
  }

  _finishShape() {
    const obj = this._shape;
    const start = this._shapeStart;
    this._shape = null;
    this._shapeStart = null;
    if (!obj || !start) return;
    const w = obj.width * obj.scaleX || 0;
    const h = obj.height * obj.scaleY || 0;
    if (w < 3 || h < 3) { this.canvas.remove(obj); return; }
    if (this.tool === 'field') {
      const rect = { x: obj.left / this.scale, y: obj.top / this.scale, w: w / this.scale, h: h / this.scale };
      this.canvas.remove(obj);
      this.canvas.renderAll();
      this.onNeedField?.(rect);
      return;
    }
    if (this.tool === 'link') {
      const rect = { x: obj.left / this.scale, y: obj.top / this.scale, w: w / this.scale, h: h / this.scale };
      this.canvas.remove(obj);
      this.canvas.renderAll();
      this.onNeedLink?.(rect);
      return;
    }
    this._snapshot();
    if (this.tool === 'select') this.canvas.setActiveObject(obj);
    this.onChange();
  }

  _addText(p) {
    this._snapshot();
    const s = this.scale;
    const t = new fabric.Textbox('输入文字', {
      left: p.x * s,
      top: p.y * s,
      originX: 'left',
      originY: 'top',
      width: 180 * s,
      fontSize: this.style.fontSize * s,
      fontFamily: FONT_STACK,
      fill: this.style.color,
      opacity: this.style.opacity,
      splitByGrapheme: true,
      editable: true,
      lockRotation: true,
      cornerColor: '#4c8dff',
      transparentCorners: false,
      cornerSize: 8,
      __kind: 'text'
    });
    t.__newText=true;
    this.canvas.add(t);
    this.canvas.setActiveObject(t);
    this.setTool('select');
    t.enterEditing();
    t.selectAll();
    t.hiddenTextarea?.focus({ preventScroll: true });
    this.onToolChange?.('select');
  }

  async addImage(src, placement) {
    const img = new Image();
    await new Promise((resolve, reject) => { img.onload=resolve;img.onerror=()=>reject(new Error('图片解码失败，请换一张图片重试。'));img.src=src; });
    if(placement?.valid&&!placement.valid())throw new Error('页面已切换，请重新插入图片。');
    this._snapshot();
    const s=this.scale;
    const k=Math.min(1,this.w*.6/img.naturalWidth,this.h*.6/img.naturalHeight);
    const w=placement?.w ?? img.naturalWidth*k, h=placement?.h ?? img.naturalHeight*k;
    const x=Math.max(0,Math.min(this.w-w,placement?.x ?? (this.w-w)/2));
    const y=Math.max(0,Math.min(this.h-h,placement?.y ?? (this.h-h)/2));
    const o=new fabric.Image(img,{left:x*s,top:y*s,originX:'left',originY:'top',lockRotation:true,cornerColor:'#4c8dff',transparentCorners:false,cornerSize:8,__kind:'image'});
    o.set({scaleX:w*s/img.naturalWidth,scaleY:h*s/img.naturalHeight});o.__src=src;
    this.canvas.add(o);this.setTool('select');this.onToolChange?.('select');this.canvas.setActiveObject(o);this.canvas.renderAll();this.onChange();
    return o;
  }

  /** Render model overlays in a detached StaticCanvas; never mutate the editor. */
  async paintPreview(target, model, width, height) {
    if (!model?.length) return;
    const bitmap=document.createElement('canvas');
    const layer=new fabric.StaticCanvas(bitmap,{enableRetinaScaling:false,renderOnAddRemove:false,width:target.width,height:target.height});
    const preview=Object.create(this);preview.canvas=layer;preview.scale=1;preview.onChange=()=>{};
    try {
      const ready=[];
      for(const m of model)if(SHAPE_TYPES.has(m.type)||m.type==='field'||m.type==='link'){
        const object=preview._toFabric(m);if(object){layer.add(object);if(object.__imageReady)ready.push(object.__imageReady);}
      }
      await Promise.all(ready);
      const k=target.width/width;
      layer.setViewportTransform([k,0,0,k,0,0]);layer.renderAll();
      const ctx=target.getContext('2d');ctx.save();ctx.scale(k,k);
      for(const m of model){if(INK_TYPES.has(m.type))this._paintStroke(m,ctx);else if(m.type==='retext')this._paintRetext(m,ctx);else if(m.type==='mark')this._paintMark(m,ctx);}
      ctx.restore();ctx.drawImage(bitmap,0,0);
    } finally { layer.dispose(); }
  }

  addWhiteoutAt(p) {
    this._snapshot();
    const s = this.scale;
    const r = new fabric.Rect({
      left: p.x * s,
      top: p.y * s,
      originX: 'left',
      originY: 'top',
      width: 140 * s,
      height: 22 * s,
      fill: this.style.color,
      strokeWidth: 0,
      lockRotation: true,
      cornerColor: '#4c8dff',
      transparentCorners: false,
      cornerSize: 8,
      __kind: 'whiteout'
    });
    this.canvas.add(r);
    this.canvas.setActiveObject(r);
    this.onChange();
  }

  addMark(rect, kind) {
    this._snapshot();
    this.model.push({
      type: 'mark', kind,
      x: rect.x, y: rect.y, w: rect.w, h: rect.h,
      color: this.style.color, width: 1.2, opacity: 1
    });
    this.paintInk();
    this.onChange();
  }

  addRetext(rect, text, size, maskColor, color = this.style.color) {
    this._snapshot();
    this.model.push({
      type: 'retext',
      x: rect.x, y: rect.y, w: rect.w, h: rect.h,
      text, size, color, mask: maskColor || '#ffffff'
    });
    this.paintInk();
    this.onChange();
  }

  eraseAtEvent(e) {
    const p = this._pt(e);
    const tol = 7 / this.scale;
    for (let i = this.model.length - 1; i >= 0; i--) {
      const m = this.model[i];
      if (m.type === 'retext' || m.type === 'mark') {
        if (p.x >= m.x && p.x <= m.x + m.w && p.y >= m.y && p.y <= m.y + m.h) {
          this._snapshot();
          this.model.splice(i, 1);
          this.paintInk();
          this.onChange();
          return true;
        }
      } else if (INK_TYPES.has(m.type) && hitPolyline(p, m.points, m.width / 2 + tol)) {
        this._snapshot();
        this.model.splice(i, 1);
        this.paintInk();
        this.onChange();
        return true;
      }
    }
    const obj = this.canvas.findTarget(e);
    if (obj) {
      this._snapshot();
      this.canvas.remove(obj);
      this.onChange();
      return true;
    }
    return false;
  }

  /* ================= 工具 / 样式 ================= */
  /**
   * 多选对齐：先退出多选（ActiveSelection 里对象存的是组内坐标，直接改 left 只会让
   * 画布视图与模型同时错位），按画布绝对坐标移动后再重新成组。
   * mode: 'l' 左对齐 / 'c' 水平居中 / 'r' 右对齐。返回参与对齐的对象数。
   */
  alignSelected(mode) {
    const objs = this.canvas.getActiveObjects().filter(Boolean);
    if (objs.length < 2) return 0;
    this.canvas.discardActiveObject();
    const boxes = objs.map((o) => o.getBoundingRect(true));
    const minL = Math.min(...boxes.map((b) => b.left));
    const maxR = Math.max(...boxes.map((b) => b.left + b.width));
    const midH = (minL + maxR) / 2;
    const minT = Math.min(...boxes.map((b) => b.top));
    const maxB = Math.max(...boxes.map((b) => b.top + b.height));
    const midV = (minT + maxB) / 2;
    objs.forEach((o, i) => {
      const b = boxes[i];
      if (mode === 'l' || mode === 'c' || mode === 'r') {
        const dx = mode === 'l' ? minL - b.left : mode === 'r' ? maxR - (b.left + b.width) : midH - (b.left + b.width / 2);
        o.set('left', o.left + dx);
      } else {
        const dy = mode === 't' ? minT - b.top : mode === 'b' ? maxB - (b.top + b.height) : midV - (b.top + b.height / 2);
        o.set('top', o.top + dy);
      }
      o.setCoords();
    });
    this.canvas.requestRenderAll();
    this._snapshot();
    this.onChange();
    return objs.length;
  }

  /* 复制选中对象：模型层复制后整块重载，副本右下偏移 12pt，历史/脏标记都走现成链路 */
  duplicateSelected() {
    const objs = this.canvas.getActiveObjects().filter(Boolean);
    if (!objs.length) return 0;
    const s = this.scale;
    const copies = [];
    for (const o of objs) {
      const m = this._fromFabric(o, s);
      if (!m) continue;
      const c = { ...m, x: (m.x || 0) + 12, y: (m.y || 0) + 12 };
      if (m.points) c.points = m.points.map((p) => ({ x: p.x + 12, y: p.y + 12 }));
      delete c.locked;
      copies.push(c);
    }
    if (!copies.length) return 0;
    this.load([...this.serialize(), ...copies]);
    return copies.length;
  }

  /* 等间距分布：至少 3 个对象，首尾不动，中间按「间隙均分」排开 */
  distributeSelected(axis) {
    const objs = this.canvas.getActiveObjects().filter(Boolean);
    if (objs.length < 3) return 0;
    this.canvas.discardActiveObject();
    const boxes = objs.map((o) => o.getBoundingRect(true));
    const h = axis === 'h';
    const order = objs.map((_, i) => i).sort((x, y) => (h ? boxes[x].left - boxes[y].left : boxes[x].top - boxes[y].top));
    const first = boxes[order[0]];
    const last = boxes[order[order.length - 1]];
    const span = h ? last.left + last.width - first.left : last.top + last.height - first.top;
    const sum = order.reduce((s, i) => s + (h ? boxes[i].width : boxes[i].height), 0);
    const gap = (span - sum) / (order.length - 1);
    let cursor = h ? first.left : first.top;
    order.forEach((i) => {
      const o = objs[i];
      const b = boxes[i];
      if (h) { o.set('left', o.left + (cursor - b.left)); cursor += b.width + gap; }
      else { o.set('top', o.top + (cursor - b.top)); cursor += b.height + gap; }
      o.setCoords();
    });
    this.canvas.requestRenderAll();
    this._snapshot();
    this.onChange();
    return objs.length;
  }

  /* 选中对象顺时针旋转 90°：矩形/涂白/椭圆/图片直接换几何，文字与表单域跳过 */
  rotateSelected() {
    const objs = this.canvas.getActiveObjects().filter(Boolean);
    let n = 0;
    for (const o of objs) {
      const kind = o.__kind;
      if (kind !== 'rect' && kind !== 'whiteout' && kind !== 'ellipse' && kind !== 'image') continue;
      const box = o.getBoundingRect(true);
      const cx = box.left + box.width / 2;
      const cy = box.top + box.height / 2;
      if (kind === 'ellipse') {
        const rx = o.rx, ry = o.ry;
        const sx = o.scaleX, sy = o.scaleY;
        o.set({ rx: ry, ry: rx, scaleX: sy, scaleY: sx });
      } else {
        const w = o.width * o.scaleX;
        const h = o.height * o.scaleY;
        o.set({ width: h, height: w, scaleX: 1, scaleY: 1 });
      }
      o.setPositionByOrigin(new fabric.Point(cx, cy), 'center', 'center');
      o.setCoords();
      n++;
    }
    if (!n) return 0;
    this.canvas.requestRenderAll();
    this._snapshot();
    this.onChange();
    return n;
  }

  /* 方向键微调：dx/dy 单位 pt（负值向左/上），多选时整体平移 */
  nudgeSelected(dxPt, dyPt) {
    const objs = this.canvas.getActiveObjects().filter(Boolean);
    if (!objs.length) return 0;
    const act = this.canvas.getActiveObject();
    const s = this.scale || 1;
    const dx = dxPt * s;
    const dy = dyPt * s;
    if (act && act.type === 'activeSelection') {
      act.set({ left: act.left + dx, top: act.top + dy });
      act.setCoords();
    } else {
      for (const o of objs) {
        o.set({ left: o.left + dx, top: o.top + dy });
        o.setCoords();
      }
    }
    this.canvas.requestRenderAll();
    // 连按方向键时只在开头落一次快照，别把撤销栈塞满
    const now = Date.now();
    if (!this._nudgeAt || now - this._nudgeAt > 600) this._snapshot();
    this._nudgeAt = now;
    this.onChange();
    return objs.length;
  }

  /* 相对整页居中：mode = 'h' 水平 / 'v' 垂直（单对象或多选都可） */
  alignToPage(mode) {
    const objs = this.canvas.getActiveObjects().filter(Boolean);
    if (!objs.length) return 0;
    const act = this.canvas.getActiveObject();
    const grouped = act && act.type === 'activeSelection';
    if (!grouped && objs.length > 1) return 0;
    const target = grouped ? act : objs[0];
    // 用模型口径（描边中线）而不是 getBoundingRect（含描边的外框），否则粗描边的对象
    // 会偏离页面中心半个线宽
    const s = this.scale || 1;
    const boxes = objs.map((o) => this.getBox(o)).filter(Boolean);
    if (!boxes.length) return 0;
    const left = Math.min(...boxes.map((b) => b.x));
    const right = Math.max(...boxes.map((b) => b.x + b.w));
    const top = Math.min(...boxes.map((b) => b.y));
    const bottom = Math.max(...boxes.map((b) => b.y + b.h));
    const W = this.canvas.getWidth() / s;
    const H = this.canvas.getHeight() / s;
    const dx = mode === 'h' ? ((W - (right - left)) / 2 - left) * s : 0;
    const dy = mode === 'v' ? ((H - (bottom - top)) / 2 - top) * s : 0;
    target.set({ left: target.left + dx, top: target.top + dy });
    target.setCoords();
    this.canvas.requestRenderAll();
    this._snapshot();
    this.onChange();
    return objs.length;
  }

  /* 对象外框（pt），与导出坐标口径一致：描边宽度会把 fabric 的 left 推小半个线宽 */
  getBox(o) {
    const m = this._fromFabric(o, this.scale || 1);
    return m ? { x: m.x, y: m.y, w: m.w, h: Number.isFinite(m.h) ? m.h : (o.height * (o.scaleY || 1)) / (this.scale || 1) } : null;
  }

  /* 精确设置选中对象的坐标与尺寸（单位 pt）；只对单个对象生效 */
  setBox(rect) {
    const o = this.canvas.getActiveObject();
    if (!o || o.type === 'activeSelection') return 0;
    const s = this.scale || 1;
    if (Number.isFinite(rect.x)) o.set('left', rect.x * s);
    if (Number.isFinite(rect.y)) o.set('top', rect.y * s);
    if (Number.isFinite(rect.w) && rect.w > 0) o.set('scaleX', (rect.w * s) / (o.width || 1));
    if (Number.isFinite(rect.h) && rect.h > 0) o.set('scaleY', (rect.h * s) / (o.height || 1));
    o.setCoords();
    // 用回读值校正一次，保证输入框里填的数字就是导出后 PDF 里的坐标
    const m = this._fromFabric(o, s);
    if (m) {
      if (Number.isFinite(rect.x)) o.set('left', o.left + (rect.x - m.x) * s);
      if (Number.isFinite(rect.y)) o.set('top', o.top + (rect.y - m.y) * s);
      if (Number.isFinite(rect.w) && rect.w > 0 && m.w > 0) o.set('scaleX', (o.scaleX || 1) * (rect.w / m.w));
      if (Number.isFinite(rect.h) && rect.h > 0 && m.h > 0) o.set('scaleY', (o.scaleY || 1) * (rect.h / m.h));
      o.setCoords();
    }
    this.canvas.requestRenderAll();
    this._snapshot();
    this.onChange();
    return 1;
  }

  setTool(tool) {
    this.tool = tool;
    const passthrough = tool !== 'select' && tool !== 'erase';
    this.canvas.selection = tool === 'select';
    this.canvas.skipTargetFind = passthrough;
    this.canvas.forEachObject((o) => {
      // 锁定的对象既不可选中也不可命中（擦除工具也擦不掉），避免误拖误删
      const lk = !!o.__locked;
      o.selectable = tool === 'select' && !lk;
      o.evented = !lk && tool === 'select';
    });
    if (tool !== 'select') this.canvas.discardActiveObject();
    if (this.canvas.upperCanvasEl) {
      this.canvas.upperCanvasEl.style.pointerEvents = passthrough ? 'none' : 'auto';
    }
    this.canvas.defaultCursor = tool === 'select' ? 'default' : 'crosshair';
    this.canvas.renderAll();
    this.wrap.classList.toggle('ink-mode', passthrough);
    return passthrough;
  }

  setStyle(patch) {
    Object.assign(this.style, patch);
    const act = this.canvas.getActiveObject();
    if (!act) return;
    if (act.__kind === 'text') act.set({ fill: this.style.color, fontSize: this.style.fontSize * this.scale });
    else if (act.__kind === 'whiteout') act.set({ fill: this.style.color });
    else act.set({ stroke: this.style.color, strokeWidth: this.style.width * this.scale, opacity: this.style.opacity });
    act.setCoords();
    this.canvas.renderAll();
  }

  deleteSelected() {
    const act = this.canvas.getActiveObject();
    if (!act) return false;
    this._snapshot();
    if (act.type === 'activeSelection') act.getObjects().forEach((o) => this.canvas.remove(o));
    else this.canvas.remove(act);
    this.canvas.discardActiveObject();
    this.onChange();
    return true;
  }

  clearPage() {
    this._snapshot();
    this.model = [];
    this.canvas.clear();
    this.canvas.backgroundColor = null;
    this.paintInk();
    this.onChange();
  }

  /* ================= 撤销 ================= */
  _snapshot() {
    this._undo.push(JSON.stringify(this.serialize()));
    if (this._undo.length > 80) this._undo.shift();
    this._redo.length = 0;
    this.onChange();
  }

  undo() {
    if (!this._undo.length) return false;
    this._redo.push(JSON.stringify(this.serialize()));
    this.load(JSON.parse(this._undo.pop()));
    return true;
  }

  redo() {
    if (!this._redo.length) return false;
    this._undo.push(JSON.stringify(this.serialize()));
    this.load(JSON.parse(this._redo.pop()));
    return true;
  }

  isEmpty() {
    return this.model.length === 0 && this.canvas.getObjects().length === 0;
  }
}

export function wrapText(text, maxWidth, measure) {
  const out = [];
  for (const para of String(text).split('\n')) {
    let line = '';
    for (const ch of para) {
      const t = line + ch;
      if (line && measure(t) > maxWidth) { out.push(line); line = ch; }
      else line = t;
    }
    out.push(line);
  }
  return out;
}

function hitPolyline(p, pts, tol) {
  if (!pts || pts.length < 2) return false;
  for (let i = 1; i < pts.length; i++) {
    if (distToSeg(p, pts[i - 1], pts[i]) <= tol) return true;
  }
  return false;
}

function distToSeg(p, a, b) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  if (!len2) return Math.hypot(p.x - a.x, p.y - a.y);
  let t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}
