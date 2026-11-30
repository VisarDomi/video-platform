#!/usr/bin/env bash
# Every check this repository has, in a clone of it: install, build, each package's unit and
# contract tests, the simulated sites' plug-ins, Python scripts/dashboard/VM tests, the
# website checks, the iPhone engine's logic tests, and the end-to-end runs against the simulator.
# A machine's own CI runs it on each new commit (the owner's PC: environment services/local-ci).
#   bash scripts/check-local.sh            everything (about 15 minutes on two CPUs)
#   bash scripts/check-local.sh --quick    without the end-to-end runs
set -euo pipefail
cd "$(dirname "$0")/.."
quick=${1:-}
step() { printf '\n== %s\n' "$*"; }

# The checks never read this machine's deployment: the extensions build from the simulated
# sites, whatever sites file the machine's own services use (only the build sees this file;
# the tests bring their own).
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
cat > "$scratch/sites.json" <<'JSON'
{"extensions": {"pc": "https://127.0.0.1", "hostApp": "Baseline"},
 "sites": [{"id": "ts-live", "plugin": "plugin-ts-live"}, {"id": "ladder-live", "plugin": "plugin-ladder-live"}, {"id": "fmp4-live", "plugin": "plugin-fmp4-live"}],
 "fileHosts": [{"id": "file-host", "plugin": "plugin-file-host"}]}
JSON

step install
PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci --no-audit --no-fund
step build
VIDEO_SITES_FILE="$scratch/sites.json" npm run build:all
step "typecheck: website and live extensions"
npm run check -w app
npm run check -w live-extensions
for workspace in sdk shared auth downloader server descriptor pipeline simulator; do
    step "tests: $workspace"
    npm test -w "$workspace"
done
step "tests: simulated sites' plug-ins and profile"
npm run test:sim-plugins
step "tests: Python scripts, dashboard and VM harness"
npm run test:python
step "tests: the website's providers and dashboard"
npm run test:app:pages
node --test packages/app/test/pipeline-dashboard.test.mjs
step "tests: the iPhone engine (Swift for Linux)"
if command -v swiftc >/dev/null || [ -x "$HOME/.local/share/swiftly/bin/swiftc" ] || [ "$(uname)" = Darwin ]; then
    bash apps/ios/scripts/test.sh
else
    echo "skipped: no Swift toolchain (apps/ios/README.md, Tests)"
fi
if [ "$quick" != --quick ]; then
    step "end to end: capture"
    npm run e2e:capture
    step "end to end: pipeline (form host)"
    npm run e2e:pipeline
    step "end to end: pipeline (API host)"
    npm run e2e:pipeline -- --destination api-host
    step "end to end: uplink"
    npm run e2e:uplink
    step "end to end: file host"
    npm run e2e:file-host
fi
step passed
