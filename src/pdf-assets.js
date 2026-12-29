export function pdfAssetOptions(base, version) {
  const prefix = `${base.endsWith('/') ? base : base + '/'}pdfjs/${version}/`;
  return { cMapUrl: prefix + 'cmaps/', cMapPacked: true, standardFontDataUrl: prefix + 'standard_fonts/', wasmUrl: prefix + 'wasm/', iccUrl: prefix + 'iccs/' };
}
