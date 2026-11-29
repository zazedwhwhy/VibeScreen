import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';

function assetPath(filename, contents) {
  const digest = createHash('sha256').update(contents).digest('hex').slice(0, 16);
  return 'assets/' + filename.replace(/(\.[^.]+)$/, `-${digest}$1`);
}

export default defineConfig({
  plugins: [{
    name: 'vibescreen-offline-shell',
    apply: 'build',
    enforce: 'post',
    generateBundle(_options, bundle) {
      const designLicenses = ['Geist', 'Reicon'].map(name =>
        readFileSync(new URL(`../service/admin/design/${name}-LICENSE.txt`, import.meta.url), 'utf8'));
      this.emitFile({ type: 'asset', fileName: 'design-licenses.txt', source: designLicenses.join('\n\n') });
      const assets = Object.keys(bundle).filter((file) => file.startsWith('assets/'));
      const html = bundle['index.html'];
      const publish = (name, contents) => {
        const fileName = assetPath(name, contents);
        this.emitFile({ type: 'asset', fileName, source: contents });
        assets.push(fileName);
        html.source = html.source.replaceAll(`href="/${name}"`, `href="/${fileName}"`);
        return '/' + fileName;
      };
      const manifest = JSON.parse(readFileSync(new URL('./public/manifest.webmanifest', import.meta.url), 'utf8'));
      for (const icon of manifest.icons) {
        const contents = readFileSync(new URL('./public' + icon.src, import.meta.url));
        icon.src = publish(icon.src.slice(1), contents);
      }
      const manifestJSON = JSON.stringify(manifest);
      publish('manifest.webmanifest', manifestJSON);
      // Existing installs also request the manifest at its original URL.
      this.emitFile({ type: 'asset', fileName: 'manifest.webmanifest', source: manifestJSON });
      const worker = readFileSync(new URL('./src/service-worker.js', import.meta.url), 'utf8');
      const version = createHash('sha256').update(worker + assets.join('\n'));
      version.update(html.source);
      const revision = version.digest('hex').slice(0, 16);
      html.source = html.source.replace('__APP_WORKER__', `/sw.js?v=${revision}`);
      // Previously installed workers intercept "/" but leave this entry online.
      this.emitFile({ type: 'asset', fileName: 'open.html', source: html.source });
      this.emitFile({
        type: 'asset',
        fileName: 'sw.js',
        source: worker
          .replace('__APP_CACHE__', `vibescreen-shell-${revision}`)
          .replace('/* APP_FILES */ []', JSON.stringify(['/', ...assets.map((file) => `/${file}`)])),
      });
    },
  }],
});
