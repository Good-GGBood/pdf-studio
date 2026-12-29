import { preview } from 'vite';
import { access } from 'node:fs/promises';

for (const app of ['pdf-studio','edit-my-pdf']) {
  await access('site/tools/' + app + '/index.html').catch(() => {
    throw new Error('Site not built. Run npm run build:site first.');
  });
}
const server = await preview({
  configFile: false, publicDir: false, appType: 'mpa',
  build: { outDir: 'site' },
  preview: { host: '127.0.0.1', port: 5179, strictPort: true },
  plugins: [{
    name: 'editor-session-fallback',
    configurePreviewServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.startsWith('/tools/edit-my-pdf/edit/')) req.url = '/tools/edit-my-pdf/index.html';
        next();
      });
    }
  }]
});
server.printUrls();
