import { build } from "esbuild";
const banner = { js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" };
for (const [e, minify] of [["perf.jsx", false], ["entry.jsx", true]])
  await build({ entryPoints: [e], bundle: true, platform: "node", format: "esm", target: "node22", minify, banner,
    outfile: "out/" + e.replace(".jsx", ".mjs"), alias: { "react-devtools-core": "./stub-devtools.mjs" },
    define: { "process.env.NODE_ENV": '"production"' }, logLevel: "error" });
