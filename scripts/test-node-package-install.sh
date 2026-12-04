#!/bin/bash
set -euo pipefail

# Run packed Node SDK consumers outside the monorepo's dependency search path.
# Optional: --with-openfeature, OF_SERVER_SDK_VERSION, and OF_CORE_VERSION.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
WITH_OPENFEATURE=false
for arg in "$@"; do
  case "$arg" in
    --with-openfeature) WITH_OPENFEATURE=true ;;
    *) echo "Unknown argument: $arg" >&2; exit 1 ;;
  esac
done

OF_SERVER_SDK_VERSION="${OF_SERVER_SDK_VERSION:-latest}"
OF_CORE_VERSION="${OF_CORE_VERSION:-latest}"
TEST_APP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/openfeature-node-install.XXXXXX")"
trap 'rm -rf "$TEST_APP_DIR"' EXIT
node "$SCRIPT_DIR/lib/nodeInstallTestApp.js" "$REPO_ROOT" "$TEST_APP_DIR"

export NODE_INSTALL_REPOSITORY="$REPO_ROOT"
if [ "$WITH_OPENFEATURE" = true ]; then
  export NODE_INSTALL_OPENFEATURE=present
else
  export NODE_INSTALL_OPENFEATURE=absent
fi
unset NODE_PATH

echo "Testing packed Node SDK in $TEST_APP_DIR"
echo "Expected OpenFeature dependencies: $NODE_INSTALL_OPENFEATURE"

cd "$REPO_ROOT/packages/core"
yarn pack --out "$TEST_APP_DIR/core.tgz"
cd "$REPO_ROOT/packages/node-server"
yarn pack --out "$TEST_APP_DIR/node-server.tgz"

cd "$TEST_APP_DIR"
# The local resolution selects the packed core for direct and transitive imports.
YARN_ENABLE_IMMUTABLE_INSTALLS=false yarn install
if [ "$WITH_OPENFEATURE" = true ]; then
  yarn add "@openfeature/server-sdk@$OF_SERVER_SDK_VERSION" "@openfeature/core@$OF_CORE_VERSION"
fi

node "$SCRIPT_DIR/assert-node-package-purity.js" "$TEST_APP_DIR/node_modules"
node -e 'require("./openfeature.cjs").loadOpenFeature(require)'
yarn typecheck
yarn test

if [ "$WITH_OPENFEATURE" = false ]; then
  node "$SCRIPT_DIR/report-node-entrypoint-bundle-sizes.js" "$TEST_APP_DIR"
  node --test bundle.test.cjs
fi

# Browser interoperability is a separate check with an explicit companion build.
echo "Checking interoperability with the repository browser build..."
node --test browser-bootstrap.test.cjs
echo "Packed Node SDK checks passed (OpenFeature $NODE_INSTALL_OPENFEATURE)."
