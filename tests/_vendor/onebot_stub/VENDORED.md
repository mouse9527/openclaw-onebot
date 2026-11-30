# Vendored: onebot-stub

- Source: `mouse9527/onebot-stub` (private), commit `640279e4d737a483d9d79c23966d4d51f2a910fd`
- Copied: `pyproject.toml`, `README.md`, `src/onebot_stub/` -- unmodified
- Why: the integration test (`tests/e2e/`) runs the stub in GitHub Actions, and the
  workflow's `GITHUB_TOKEN` cannot read another private repository. Vendoring a pinned
  copy avoids adding a cross-repo token or deploy key.
- Refresh: `scripts/vendor-stub.sh <commit-sha>` (needs SSH read access to the stub repo)
- Do not edit these files here; change the stub upstream and re-vendor.
