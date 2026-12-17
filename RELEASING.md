# Releasing `mcp-hub`

This guide covers solo-maintainer releases for `mcp-hub` and coordinated releases with [`mcphub.nvim`](https://github.com/ravitemer/mcphub.nvim).

## Prerequisites

- Logged into npm (`npm whoami`) and GitHub CLI (`gh auth status`)
- Node.js `>= 22.0.0`
- Optional: [Nix](https://determinate.systems/nix-installer/) installed locally so `./scripts/release.sh` updates `flake.nix`'s `npmDepsHash` automatically (otherwise GitHub Actions' `nix-check` job computes and prints the exact hash for you)

---

## Standard Release (Patch or Minor within the Same Major, e.g. `5.0.1` / `5.1.0`)

1. Ensure all changes are committed on `main` and CI is green.
2. Add a `## [X.Y.Z] - YYYY-MM-DD` section to `CHANGELOG.md` and commit it.
3. Run the release script from the repo root:
   ```bash
   ./scripts/release.sh patch      # or: minor | 5.0.1
   ```
   What `scripts/release.sh` does automatically:
   - Verifies clean `main` branch and runs `npm run lint` + `npm test`
   - Bumps `package.json` & `package-lock.json` and verifies `CHANGELOG.md` has `## [X.Y.Z]`
   - Builds `dist/cli.js` (`npm run build`)
   - Updates `version` (and `npmDepsHash` when `nix` is installed) in `flake.nix`
   - Commits `chore(release): vX.Y.Z` and creates annotated tag `vX.Y.Z`
   - Prompts for confirmation, then publishes to npm under `--tag next`, pushes `main` + `refs/tags/vX.Y.Z`, and creates the GitHub Release

   *(Dry-run locally without pushing/publishing: `RELEASE_PREPARE_ONLY=1 ./scripts/release.sh patch`.)*
4. Verify the published npm package:
   ```bash
   npm view mcp-hub@5.0.1 version engines dist-tags
   ```
5. Promote to `@latest`:
   ```bash
   npm dist-tag add mcp-hub@5.0.1 latest
   ```

---

## Coordinated / Breaking Release (New Major or New Plugin Minimum)

When `mcphub.nvim` must upgrade alongside `mcp-hub` (e.g. `mcp-hub 6.0.0` + `mcphub.nvim 8.0.0`):

1. **Publish `mcp-hub` under `--tag next` first** (`./scripts/release.sh major next`). Do **not** promote to `@latest` yet.
2. **Release matching `mcphub.nvim`** (`./scripts/release.sh major --backend 6.0.0` in `mcphub.nvim`).
3. **Verify** a fresh `mcphub.nvim` bundled install (`bundled_build.lua`) pulls `mcp-hub@6.0.0` from npm and passes `:checkhealth mcphub`.
4. **Promote `mcp-hub` to `@latest`:**
   ```bash
   npm dist-tag add mcp-hub@6.0.0 latest
   ```

---

## Updating `flake.nix` `npmDepsHash` Manually (If Needed)

Whenever `package-lock.json` changes:

```bash
nix --extra-experimental-features 'nix-command flakes' run nixpkgs#prefetch-npm-deps -- ./package-lock.json
```

Copy the printed `sha256-...=` string into `flake.nix` (`npmDepsHash = "...";`) and verify with `nix build && ./result/bin/mcp-hub --check-local-access --version`.
