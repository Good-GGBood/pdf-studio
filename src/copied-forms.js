import { PDFArray, PDFDict, PDFHexString, PDFName, PDFObjectCopier, PDFRef, PDFString } from '@cantoo/pdf-lib';

const N = (name) => PDFName.of(name);
const ATTRIBUTES = ['FT', 'Ff', 'V', 'DV', 'DA', 'Q', 'MaxLen', 'Opt', 'I', 'TI', 'TU', 'TM', 'RV', 'DS'];
const text = (value) => value instanceof PDFString || value instanceof PDFHexString ? value.decodeText() : '';

/** copyPages copies widgets but not the catalog AcroForm. Reattach only visible widgets. */
export function restoreCopiedForms(document, pageSources, sourceDocuments) {
  const ctx = document.context;
  const roots = [];
  const groups = new Map(), fields = new Map(), fullNames = new Set();
  const resolve = (value) => ctx.lookup(value);
  const copiers = new Map();
  const attrsOf = (dictionary, lookup = resolve) => {
    const attributes = new Map(), names = [], seen = new Set();
    let node = dictionary;
    for (let depth = 0; node instanceof PDFDict && depth < 64 && !seen.has(node); depth++) {
      seen.add(node);
      const part = text(lookup(node.get(N('T'))));
      if (part) names.unshift(part);
      for (const key of ATTRIBUTES) if (!attributes.has(key) && node.has(N(key))) attributes.set(key, node.get(N(key)));
      node = lookup(node.get(N('Parent')));
    }
    return { attributes, names };
  };
  const createField = (source, parts, attributes) => {
    if (!parts.length || !attributes.has('FT')) return null;
    const key = `${source}\0${JSON.stringify(parts)}`;
    if (fields.has(key)) return fields.get(key);
    let names = parts.slice(), suffix = 1;
    while (fullNames.has(names.join('.')) || groups.has(names.join('.'))) names = [...parts.slice(0, -1), `${parts.at(-1)}__${++suffix}`];
    // An imported field must not become the parent of another source's field.
    if (names.slice(0, -1).some((_, i) => fullNames.has(names.slice(0, i + 1).join('.')))) names = [`source_${groups.size + 1}`, ...names];
    let parent = null;
    for (let i = 0; i < names.length - 1; i++) {
      const path = names.slice(0, i + 1).join('.');
      let group = groups.get(path);
      if (!group) {
        const dictionary = ctx.obj({ T: PDFHexString.fromText(names[i]), Kids: [] });
        if (parent) dictionary.set(N('Parent'), parent.ref);
        group = { dictionary, ref: ctx.register(dictionary) };
        if (parent) parent.dictionary.lookup(N('Kids'), PDFArray).push(group.ref); else roots.push(group.ref);
        groups.set(path, group);
      }
      parent = group;
    }
    const dictionary = ctx.obj({ T: PDFHexString.fromText(names.at(-1)), Kids: [] });
    for (const [key, value] of attributes) dictionary.set(N(key), value);
    if (parent) dictionary.set(N('Parent'), parent.ref);
    const field = { dictionary, ref: ctx.register(dictionary) };
    if (parent) parent.dictionary.lookup(N('Kids'), PDFArray).push(field.ref); else roots.push(field.ref);
    fields.set(key, field); fullNames.add(names.join('.'));
    return field;
  };

  for (const { page, source } of pageSources) {
    const annots = page.node.lookupMaybe(N('Annots'), PDFArray);
    if (!annots) continue;
    for (let i = 0; i < annots.size(); i++) {
      const original = annots.get(i), widget = resolve(original);
      if (!(widget instanceof PDFDict) || widget.get(N('Subtype'))?.toString() !== '/Widget') continue;
      const { attributes, names } = attrsOf(widget);
      const field = createField(source, names, attributes);
      if (!field) continue;
      const ref = original instanceof PDFRef ? original : ctx.register(widget);
      if (!(original instanceof PDFRef)) annots.set(i, ref);
      // Canonical values belong to the field. The page dictionary is only its widget.
      for (const key of [...ATTRIBUTES, 'T', 'Kids']) widget.delete(N(key));
      widget.set(N('Parent'), field.ref); widget.set(N('P'), page.ref);
      field.dictionary.lookup(N('Kids'), PDFArray).push(ref);
    }
  }

  // Preserve genuinely hidden fields, but exclude fields whose only widgets were on deleted pages.
  for (const source of new Set(pageSources.map((item) => item.source))) {
    const input = sourceDocuments.get(source);
    const acro = input?.catalog.lookupMaybe(N('AcroForm'), PDFDict);
    if (!acro) continue;
    if (acro.has(N('XFA'))) throw new Error('文档含 XFA 动态表单，请先另存为普通 PDF 后再处理。');
    const attached = new Set();
    for (const page of input.getPages()) {
      const annots = page.node.lookupMaybe(N('Annots'), PDFArray);
      if (annots) for (let i = 0; i < annots.size(); i++) attached.add(annots.get(i).toString());
    }
    for (const original of input.getForm().getFields()) {
      const widgets = original.acroField.getWidgets();
      if (widgets.some((widget) => attached.has(input.context.getObjectRef(widget.dict)?.toString()) || widget.dict.has(N('P')))) continue;
      const originalAttributes = attrsOf(original.acroField.dict, (value) => input.context.lookup(value));
      let copier = copiers.get(source);
      if (!copier) { copier = PDFObjectCopier.for(input.context, ctx); copiers.set(source, copier); }
      const attributes = new Map([...originalAttributes.attributes].map(([key, value]) => [key, copier.copy(value)]));
      createField(source, originalAttributes.names, attributes);
    }
  }
  if (!roots.length) return 0;
  document.getForm();
  const acro = document.catalog.lookup(N('AcroForm'), PDFDict);
  acro.set(N('Fields'), ctx.obj(roots));
  acro.set(N('NeedAppearances'), ctx.obj(false));
  return fields.size;
}
