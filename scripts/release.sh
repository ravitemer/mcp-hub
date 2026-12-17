#!/usr/bin/env bash
set -e  # Exit on error

# Get the directory where the script is located
SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
# Get the project root (parent directory of scripts/)
PROJECT_ROOT="$( cd "$SCRIPT_DIR/.." && pwd )"

# Ensure we're in the project root
cd "$PROJECT_ROOT"

# Ensure we're on main branch
if [[ $(git branch --show-current) != "main" ]]; then
  echo "Error: Must be on main branch"
  exit 1
fi

# Ensure working directory is clean
if [[ -n $(git status -s) ]]; then
  echo "Error: Working directory must be clean"
  exit 1
fi

# Get version type and optional npm dist-tag (default to a non-default tag so
# promotion to @latest stays an explicit, coordinated step).
VERSION_TYPE=${1:-patch}
DIST_TAG=${2:-next}
PREPARE_ONLY=${RELEASE_PREPARE_ONLY:-0}

if [[ "$DIST_TAG" == "latest" && "${ALLOW_DIRECT_LATEST:-0}" != "1" ]]; then
  echo "Error: Publishing directly to @latest is blocked by default."
  echo "Publish to a non-default dist-tag first (e.g. 'next'), verify the matching"
  echo "mcphub.nvim release, then run: npm dist-tag add mcp-hub@<version> latest"
  echo "Set ALLOW_DIRECT_LATEST=1 only if you intentionally want a direct @latest publish."
  exit 1
fi

# Run lint and tests before modifying version files
npm run lint
npm test

# Store original version before any changes
ORIGINAL_VERSION=$(node -p "require('./package.json').version")

# Update version in package.json and package-lock.json without git operations
npm --no-git-tag-version version $VERSION_TYPE

# Get the new version after npm version bump
CURRENT_VERSION=$(node -p "require('./package.json').version")

# Check if CHANGELOG.md exists and contains the new version
if [ -f CHANGELOG.md ]; then
    if ! grep -q "## \[${CURRENT_VERSION}\]" CHANGELOG.md; then
        echo "Error: CHANGELOG.md does not contain documentation for version ${CURRENT_VERSION}"
        echo "Please update CHANGELOG.md before releasing"
        echo "Reverting version changes..."
        # Restore files to their original state
        git checkout package.json package-lock.json
        echo "Reverted package.json and package-lock.json back to version ${ORIGINAL_VERSION}"
        exit 1
    fi
else
    echo "Warning: CHANGELOG.md not found"
    read -p "Continue without CHANGELOG.md? (y/N) " -n 1 -r
    echo    # Move to a new line
    if [[ ! $REPLY =~ ^[Yy]$ ]]
    then
        echo "Reverting version changes..."
        # Restore files to their original state
        git checkout package.json package-lock.json
        echo "Reverted package.json and package-lock.json back to version ${ORIGINAL_VERSION}"
        exit 1
    fi
fi

# Build with the updated version embedded in dist/cli.js
npm run build

# Calculate new Nix npmDepsHash if nix is available
NIX_BIN="$(command -v nix 2>/dev/null || true)"
if [[ -z "$NIX_BIN" && -x /nix/var/nix/profiles/default/bin/nix ]]; then
    NIX_BIN="/nix/var/nix/profiles/default/bin/nix"
fi

NEW_HASH=""
if [[ -n "$NIX_BIN" ]]; then
    echo "Calculating npm dependencies hash..."
    NEW_HASH=$("$NIX_BIN" --extra-experimental-features 'nix-command flakes' run nixpkgs#prefetch-npm-deps -- ./package-lock.json)
else
    echo "Warning: 'nix' not found in PATH — updating version in flake.nix only."
    echo "If dependencies changed, copy the computed npmDepsHash from GitHub Actions 'nix-check' after pushing."
fi

# Update version (and npmDepsHash when computed) in flake.nix portably (macOS & Linux)
echo "Updating flake.nix..."
CURRENT_VERSION="$CURRENT_VERSION" NEW_HASH="$NEW_HASH" node -e '
const fs = require("fs");
let flake = fs.readFileSync("flake.nix", "utf8");
flake = flake.replace(/version = "[0-9]+\.[0-9]+\.[0-9]+";/, `version = "${process.env.CURRENT_VERSION}";`);
if (process.env.NEW_HASH) {
  flake = flake.replace(/npmDepsHash = "sha256-[A-Za-z0-9+/]+=";/, `npmDepsHash = "${process.env.NEW_HASH}";`);
}
fs.writeFileSync("flake.nix", flake, "utf8");
'

# Create a single commit with all changes
git add package.json package-lock.json flake.nix
git commit -m "chore(release): v${CURRENT_VERSION}"

# Create the tag
git tag -a "v${CURRENT_VERSION}" -m "v${CURRENT_VERSION}"

# Extract changelog for current version
if [ -f CHANGELOG.md ]; then
    # Extract content between current version header and the next header using sed
    RELEASE_NOTES=$(sed -n "/## \[${CURRENT_VERSION}\]/,/## \[/p" CHANGELOG.md | sed -e '1d;$d')
    
    if [ -z "$RELEASE_NOTES" ]; then
        RELEASE_NOTES="Release version ${CURRENT_VERSION}"
    fi
else
    RELEASE_NOTES="Release version ${CURRENT_VERSION}"
fi

if [[ "$PREPARE_ONLY" == "1" ]]; then
    echo "Prepared local commit and tag v${CURRENT_VERSION} (RELEASE_PREPARE_ONLY=1)."
    echo "Nothing was pushed or published."
    exit 0
fi

# Ask for confirmation before publishing
read -p "Ready to publish v${CURRENT_VERSION} to npm dist-tag '${DIST_TAG}' and push main + tag v${CURRENT_VERSION}. Continue? (y/N) " -n 1 -r
echo    # Move to a new line
if [[ $REPLY =~ ^[Yy]$ ]]
then
    
    echo "Publishing to npm under dist-tag '${DIST_TAG}'..."
    npm publish --tag "${DIST_TAG}"
    
    # Push only main and the created release tag (never all local tags)
    git push origin main "refs/tags/v${CURRENT_VERSION}"
    
    # Create GitHub release
    echo "Creating GitHub release..."
    echo "$RELEASE_NOTES" | gh release create "v${CURRENT_VERSION}" --title "v${CURRENT_VERSION}" --notes-file -

    echo "🎉 v${CURRENT_VERSION} published to npm tag '${DIST_TAG}'!"
    if [[ "$DIST_TAG" != "latest" ]]; then
        echo "Next, verify the package and matching mcphub.nvim release, then promote:"
        echo "  npm dist-tag add mcp-hub@${CURRENT_VERSION} latest"
    fi
else
    # Cleanup if user cancels
    echo "Publishing canceled. Cleaning up..."
    git tag -d "v${CURRENT_VERSION}"
    git reset --hard HEAD~1
    echo "Cleanup complete. No changes were published."
fi
