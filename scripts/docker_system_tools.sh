#!/bin/sh
# Install optional system tools for the agent's shell into the Docker image.
#
# Usage: docker_system_tools.sh "<comma-separated tool groups>"
# Called from the Dockerfile with the NANOBOT_SYSTEM_TOOLS build argument.
# An empty list installs nothing, so the default image stays unchanged.
set -eu

TOOLS=$(printf '%s' "${1:-}" | tr ',' ' ')
[ -n "$TOOLS" ] || exit 0

NODE_MAJOR=24

APT_UPDATED=
apt_install() {
    if [ -z "$APT_UPDATED" ]; then
        apt-get update
        APT_UPDATED=1
    fi
    apt-get install -y --no-install-recommends "$@"
}

# Install the latest Node.js release of NODE_MAJOR from nodejs.org into
# /usr/local, verified against the release's SHASUMS256.txt.
install_node() {
    command -v node >/dev/null 2>&1 && return 0
    case "$(dpkg --print-architecture)" in
        amd64) arch=x64 ;;
        arm64) arch=arm64 ;;
        *) echo "Node.js: unsupported architecture $(dpkg --print-architecture)" >&2; exit 1 ;;
    esac
    apt_install xz-utils
    base="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
    tmp=$(mktemp -d)
    curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
    file=$(awk -v suffix="-linux-$arch.tar.xz" 'substr($2, length($2) - length(suffix) + 1) == suffix { print $2 }' "$tmp/SHASUMS256.txt")
    [ -n "$file" ] || { echo "Node.js: no linux-$arch archive in $base" >&2; exit 1; }
    curl -fsSL "$base/$file" -o "$tmp/$file"
    (cd "$tmp" && grep " $file\$" SHASUMS256.txt | sha256sum -c -)
    # --no-same-owner: the archive files belong to uid 1000, which is also the
    # runtime user. Keep /usr/local owned by root.
    tar -xJf "$tmp/$file" -C /usr/local --strip-components=1 --no-same-owner --exclude='*/CHANGELOG.md' --exclude='*/README.md' --exclude='*/LICENSE'
    rm -rf "$tmp"
    node --version
}

for tool in $TOOLS; do
    case "$tool" in
        browser)
            install_node
            # Browsers come from the explicit install below, not npm lifecycle scripts.
            PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm install -g @playwright/mcp@0.0.87
            # Drive the Playwright CLI shipped inside the installed package tree so the
            # Chromium build matches the Playwright version @playwright/mcp depends on.
            npm_root=$(npm root -g)
            playwright_cli=
            for candidate in \
                "$npm_root/playwright-core/cli.js" \
                "$npm_root/@playwright/mcp/node_modules/playwright-core/cli.js" \
                "$npm_root/playwright/cli.js" \
                "$npm_root/@playwright/mcp/node_modules/playwright/cli.js"
            do
                if [ -f "$candidate" ]; then
                    playwright_cli=$candidate
                    break
                fi
            done
            [ -n "$playwright_cli" ] || { echo "browser: no Playwright CLI under $npm_root" >&2; exit 1; }
            # Shared path, readable by the runtime user (uid 1000) that starts the MCP server.
            PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright node "$playwright_cli" install --with-deps chromium
            chmod -R a+rX /opt/ms-playwright
            cat > /usr/local/bin/nanobot-browser-mcp <<'EOF'
#!/bin/sh
# Headless Chromium over MCP. Installed by NANOBOT_SYSTEM_TOOLS=browser.
set -eu
export PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
output_dir="${HOME:-/home/nanobot}/.nanobot/workspace/browser"
mkdir -p "$output_dir"
# The container drops all capabilities, so Chromium cannot start its own sandbox.
exec playwright-mcp --headless --browser chromium --isolated --no-sandbox \
    --output-dir "$output_dir" "$@"
EOF
            chmod +x /usr/local/bin/nanobot-browser-mcp
            ;;
        *)
            echo "Unknown NANOBOT_SYSTEM_TOOLS entry: $tool" >&2
            exit 1
            ;;
    esac
done
rm -rf /var/lib/apt/lists/* /root/.npm
