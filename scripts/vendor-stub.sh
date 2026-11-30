#!/usr/bin/env bash
# Vendor the OneBot v11 stub (private repo mouse9527/onebot-stub) at a pinned commit
# into tests/_vendor/onebot_stub/. CI cannot read the private repo with GITHUB_TOKEN,
# so the integration test installs this copy instead (no extra token / deploy key).
#
# usage: scripts/vendor-stub.sh <commit-sha> [repo-url-or-path]
set -euo pipefail

sha="${1:?usage: scripts/vendor-stub.sh <commit-sha> [repo-url-or-path]}"
repo="${2:-git@github.com:mouse9527/onebot-stub.git}"
root="$(cd "$(dirname "$0")/.." && pwd)"
dest="$root/tests/_vendor/onebot_stub"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

git clone --quiet "$repo" "$work/src"
git -C "$work/src" checkout --quiet "$sha"
full_sha="$(git -C "$work/src" rev-parse HEAD)"

rm -rf "$dest"
mkdir -p "$dest"
cp "$work/src/pyproject.toml" "$work/src/README.md" "$dest/"
cp -R "$work/src/src" "$dest/src"
find "$dest" -name '__pycache__' -type d -prune -exec rm -rf {} +

cat > "$dest/VENDORED.md" <<MD
# Vendored: onebot-stub

- Source: \`mouse9527/onebot-stub\` (private), commit \`$full_sha\`
- Copied: \`pyproject.toml\`, \`README.md\`, \`src/onebot_stub/\` -- unmodified
- Why: the integration test (\`tests/e2e/\`) runs the stub in GitHub Actions, and the
  workflow's \`GITHUB_TOKEN\` cannot read another private repository. Vendoring a pinned
  copy avoids adding a cross-repo token or deploy key.
- Refresh: \`scripts/vendor-stub.sh <commit-sha>\` (needs SSH read access to the stub repo)
- Do not edit these files here; change the stub upstream and re-vendor.
MD
echo "vendored onebot-stub @ $full_sha -> $dest"
