import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

const out = path.resolve("dist");
const commit = readFileSync("UPSTREAM-COMMIT.txt", "utf8").trim();
// Only the editor is integrated; the upstream marketing assets have no role on this site.
for (const name of ["CNAME", "blog", "logos", "thumbs", "video"]) {
  const target = path.join(out, name);
  if (!target.startsWith(out + path.sep)) throw new Error("Invalid output path");
  rmSync(target, { recursive: true, force: true });
}
const licenses = path.join(out, "licenses");
mkdirSync(licenses, { recursive: true });
copyFileSync("LICENSE", path.join(licenses, "edit-my-pdf-MIT.txt"));
const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
const notices = [
  "Edit My PDF · PDF Studio",
  "Upstream: https://github.com/vr-patel/editmypdf",
  `Commit: ${commit}`,
  "Copyright (c) 2026 VR Patel. MIT License; see licenses/edit-my-pdf-MIT.txt.",
  "Local changes: Chinese controls, subpath routing, main-site navigation, independent browser storage, self-hosted resources; blank page insertion with atomic annotation/page history; PNG/JPEG/WebP image insertion by file picker or page drop, move/resize and export.",
  "Documents are processed in the browser. Local sessions use IndexedDB; download results before clearing browser data.",
  "Local text changes: page-bound text wrapping, automatic continuation pages, atomic paste undo/redo and stored line breaks shared with PDF export.",
  "Local page/output changes: edited-PDF thumbnails share a debounced cached export; delete page with atomic history and original-page retention; legacy CJK font recovery and export fallback; stable blob download and visible save link.",
  "Noto Sans SC Regular/Bold, Noto CJK Sans 2.004: Copyright the Noto Project Authors. SIL Open Font License 1.1. Static TTF instances with even glyph alignment; source: https://github.com/notofonts/noto-cjk . License and pinned provenance: fonts/noto-sc/OFL.txt and fonts/noto-sc/SOURCE.json.",
  "Twemoji graphics: Copyright Twitter, Inc. and other contributors. CC-BY 4.0. Source: https://github.com/twitter/twemoji . See emojis/NOTICE.txt.",
  "Dependencies and font licenses (complete notices are in licenses/):",
];
for (const [location, info] of Object.entries(lock.packages)) {
  if (!location || info.dev || !existsSync(location)) continue;
  const metadata = path.join(location, "package.json");
  if (!existsSync(metadata)) continue;
  const pkg = JSON.parse(readFileSync(metadata, "utf8"));
  const name = pkg.name || location;
  notices.push(`${name}@${pkg.version}: ${pkg.license || info.license || "See package license"}`);
  for (const file of readdirSync(location, { withFileTypes: true })) {
    if (!file.isFile() || !/^(licen[cs]e|copying|notice|ofl|ufl)([.\-_]|$)/i.test(file.name)) continue;
    copyFileSync(path.join(location, file.name), path.join(licenses, `${name.replace(/[^a-zA-Z0-9._-]/g, "_")}-${file.name}.txt`));
  }
}
writeFileSync(path.join(out, "THIRD-PARTY.txt"), notices.join("\n") + "\n");
writeFileSync(path.join(out, "site.webmanifest"), JSON.stringify({
  name: "Edit My PDF · PDF 在线编辑", short_name: "PDF 编辑", lang: "zh-CN",
  start_url: "/tools/edit-my-pdf/", scope: "/tools/edit-my-pdf/", display: "standalone",
  theme_color: "#1e59cd", background_color: "#f8f7f3",
  icons: [{ src: "icon-192.png", sizes: "192x192", type: "image/png" }, { src: "icon-512.png", sizes: "512x512", type: "image/png" }],
}, null, 2));
console.log(`Packaged editor with upstream provenance and ${notices.length - 7} dependency notices.`);
