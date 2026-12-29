import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin, type ViteDevServer } from "vite";

const root = fileURLToPath(new URL(".", import.meta.url));

// Development only: answers a request for a path under the base path with the file `lookup` returns
// for the part below the base, and leaves every other request to Vite. The query string is ignored.
function serveUnderBase(server: ViteDevServer, lookup: (name: string) => { type: string; body: string | Buffer } | undefined) {
  const base = server.config.base;
  server.middlewares.use((request, response, next) => {
    const [pathname = ""] = (request.url ?? "").split("?");
    const file = pathname.startsWith(base) ? lookup(pathname.slice(base.length)) : undefined;
    if (!file) {
      next();
      return;
    }
    response.setHeader("Content-Type", file.type);
    response.end(file.body);
  });
}

// pdf.js loads some of its resources while a document is open, from directory addresses it appends
// file names to: the WebAssembly decoders for JPEG 2000 and JBIG2 images and for ICC colour (wasm/),
// the predefined CMaps that CJK fonts use (cmaps/), the CMYK profile (iccs/) and the standard 14
// fonts for PDFs that do not embed theirs (standard_fonts/). This copies them from pdfjs-dist into
// the build under one folder, beside the other hashed assets, named after a hash of their contents,
// so they cache for ever and move when pdf.js is updated, and serves them from node_modules in
// development. src/pdf.ts reads the folder's address from the virtual module
// "virtual:pdfjs-resources" and hands it to pdf.js; nothing is fetched from a CDN, so every request
// stays on the site's own origin. The files are not imported by any chunk: pdf.js fetches each one
// the first time a document needs it.
const PDFJS_RESOURCE_DIRS = ["wasm", "cmaps", "iccs", "standard_fonts"];
// The QuickJS sandbox runs form scripts in pdf.js's own viewer, which this app does not use.
const PDFJS_RESOURCE_SKIP = /^quickjs-/;
const PDFJS_RESOURCE_TYPES: Record<string, string> = {
  ".wasm": "application/wasm",
  ".js": "text/javascript",
  ".bcmap": "application/octet-stream",
  ".icc": "application/vnd.iccprofile",
  ".pfb": "application/x-font-type1",
  ".ttf": "font/ttf",
};
function pdfjsResources(): Plugin {
  const virtualId = "virtual:pdfjs-resources";
  const resolvedId = `\0${virtualId}`;
  // The package folder, found from the entry point (build/pdf.mjs) rather than from package.json,
  // which an exports map could hide one day.
  const packageDir = path.resolve(path.dirname(createRequire(import.meta.url).resolve("pdfjs-dist")), "..");
  const files = PDFJS_RESOURCE_DIRS.flatMap((dir) =>
    readdirSync(path.join(packageDir, dir), { withFileTypes: true })
      .filter((entry) => entry.isFile() && !PDFJS_RESOURCE_SKIP.test(entry.name))
      .map((entry) => `${dir}/${entry.name}`)
      .sort(),
  );
  const hash = createHash("sha256");
  for (const file of files) hash.update(file).update(readFileSync(path.join(packageDir, file)));
  const digest = hash.digest("hex").slice(0, 8);
  // "assets/pdfjs-<digest>/" by default; set once the config is final, in case assetsDir is changed.
  let folder = "";
  return {
    name: "pdfjs-resources",
    configResolved(config) {
      folder = `${config.build.assetsDir.replace(/\/+$/, "")}/pdfjs-${digest}/`;
    },
    resolveId(id) {
      return id === virtualId ? resolvedId : undefined;
    },
    load(id) {
      if (id !== resolvedId) return undefined;
      // An empty folder would send pdf.js to the wrong addresses without a word, so fail here instead.
      if (!folder) throw new Error("pdfjs-resources: the resource folder is not known yet; configResolved has not run.");
      return `export const PDFJS_RESOURCES = ${JSON.stringify(folder)};`;
    },
    configureServer(server) {
      serveUnderBase(server, (name) => {
        const file = name.startsWith(folder) ? name.slice(folder.length) : "";
        if (!files.includes(file)) return undefined;
        return {
          type: PDFJS_RESOURCE_TYPES[path.extname(file)] ?? "application/octet-stream",
          body: readFileSync(path.join(packageDir, file)),
        };
      });
    },
    generateBundle() {
      // The prerender's server bundle (scripts/prerender.mjs) renders no documents.
      if (this.environment.config.consumer !== "client") return;
      for (const file of files) {
        this.emitFile({ type: "asset", fileName: `${folder}${file}`, source: readFileSync(path.join(packageDir, file)) });
      }
    },
  };
}

// The path the site is served under: "/" (the default) or "/<repo>/" for a GitHub Pages project
// site. Read from VITE_BASE at build time; either "/repo" or "/repo/" is accepted.
function basePath(value: string | undefined): string {
  const trimmed = (value ?? "").replace(/^\/+|\/+$/g, "");
  return trimmed ? `/${trimmed}/` : "/";
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, root, "VITE_");
  return {
    base: basePath(env.VITE_BASE ?? "/tools/edit-my-pdf/"),
    plugins: [
      react(),
      tailwindcss(),
      pdfjsResources(),
    ],
    resolve: {
      alias: {
        "@": path.resolve(root, "src"),
      },
    },
  };
});
