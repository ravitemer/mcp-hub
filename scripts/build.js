import { build } from 'esbuild';
import { chmodSync, readFileSync, rmSync } from 'fs';

async function buildApp() {
  try {
    rmSync('dist', { recursive: true, force: true });

    // Read version from package.json
    const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
    const version = pkg.version;

    const result = await build({
      entryPoints: ['src/utils/cli.js'],
      bundle: true,
      platform: 'node',
      target: 'node22',
      format: 'esm',
      outfile: 'dist/cli.js',
      banner: {
        js: `
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
globalThis.require = require;
`
      },
      external: [],
      define: {
        'process.env.NODE_ENV': '"production"',
        'process.env.VERSION': `"${version}"` // Inject version from package.json
      },
      keepNames: true,
      minify: true,
      sourcemap: false,
    });
    if (process.platform !== 'win32') {
      chmodSync('dist/cli.js', 0o755);
    }
    console.log('Build complete!', result);
  } catch (err) {
    console.error('Build failed:', err);
    process.exit(1);
  }
}

buildApp();
