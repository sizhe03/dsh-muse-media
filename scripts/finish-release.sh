#!/usr/bin/env bash
# Run from a full checkout of the tagged commit. No force pushes or tag creation.
set -euo pipefail
tag=${GITHUB_REF_NAME:?}
sha=$(git rev-parse HEAD)
version=$(node -p "require('./package.json').version")
[[ "$tag" == "v$version" && "$sha" == "${GITHUB_SHA:?}" ]] || { echo "Unexpected release checkout"; exit 1; }
git fetch --no-tags origin "refs/tags/$tag" refs/heads/main:refs/remotes/origin/main
[[ "$(git rev-parse 'FETCH_HEAD^0')" == "$sha" ]] || { echo "Remote tag changed"; exit 1; }

# A retry after a successful push may already have the tagged commit on main.
if git merge-base --is-ancestor origin/main HEAD; then
  git diff --quiet origin/main HEAD -- .github/workflows || {
    echo "Land workflow changes on main before tagging"; exit 1;
  }
elif ! git merge-base --is-ancestor HEAD origin/main || ! git diff --quiet HEAD origin/main -- package.json; then
  echo "main diverged from $tag. Reconcile manually without moving the published tag."
  exit 1
fi
if [[ "${1:-}" == "preflight" ]]; then exit 0; fi
[[ "${1:-}" == "publish" ]] || { echo "Expected preflight or publish"; exit 1; }

dir=$(mktemp -d)
node scripts/release.mjs notes > "$dir/notes.md"
printf '{"name":"release-check","private":true}\n' > "$dir/package.json"
# npm may acknowledge publication several minutes before the tarball and attestations propagate.
check_registry() (
  cd "$dir" || exit 1
  export npm_config_registry=https://registry.npmjs.org/
  curl -fsS --max-time 20 "https://registry.npmjs.org/dsh-muse-media" > registry.json &&
    node -e 'if (require("./registry.json")["dist-tags"].latest !== process.argv[1]) process.exit(1)' "$version" &&
    npm install --ignore-scripts --no-fund --no-audit --prefer-online --fetch-retries=1 "dsh-muse-media@$version" &&
    npm audit signatures --include-attestations --json --fetch-retries=1 > audit.json
)
for attempt in {1..20}; do
  if check_registry; then break; fi
  if [[ "$attempt" == 20 ]]; then echo "npm verification timed out"; exit 1; fi
  echo "Waiting for npm metadata, download and signed provenance ($attempt/20)"
  sleep 20
done
node scripts/release.mjs proof "$dir" "$sha"
node scripts/sync-market-index.mjs --verified-registry "$dir/registry.json"
# An automated push does not start another push workflow. Exercise the branch rule here.
CI=true GITHUB_REF_TYPE=branch GITHUB_REF=refs/heads/main node --test test/market-index.test.mjs test/manifest.test.mjs test/release-script.test.mjs
npm pack --dry-run --ignore-scripts --silent
git diff --check -- market-index.json

if [[ "$sha" != "$(git rev-parse origin/main)" ]] && git merge-base --is-ancestor HEAD origin/main && ! git diff --quiet origin/main -- market-index.json; then
  echo "main already contains the tag but has a different index. Check it manually."
  exit 1
fi
if git merge-base --is-ancestor origin/main HEAD; then
  if ! git diff --quiet -- market-index.json; then
    git add -- market-index.json
    git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
      commit -m "$version: sync market index from verified npm release" -- market-index.json
  fi
  git push origin HEAD:refs/heads/main
fi

if gh release view "$tag" --json url --jq .url; then
  echo "Keeping existing GitHub release unchanged."
else
  gh release create "$tag" --verify-tag --latest --title "Muse $tag" --notes-file "$dir/notes.md"
fi
