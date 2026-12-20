# Throwaway Phase 1 spikes for docs/tui-design.md

Not part of the product. Delete (or move the fixture into tests/) in Phase 2.

- `fixture.json` + `echo-server.mjs`: hub probe with a healthy, a failing and a disabled server.
  Replace `SPIKE_DIR` with this directory's absolute path, then
  `XDG_STATE_HOME=$(mktemp -d) node src/utils/cli.js --port 39111 --config scratch/tui-spike/fixture.json --watch`.
- `perf.jsx` + `build.mjs`: Ink 8 render-cost and bundle-size check
  (`npm i ink@8.0.0 react@19.3.1 ink-testing-library@4.0.0 esbuild && node build.mjs && node out/perf.mjs`).
