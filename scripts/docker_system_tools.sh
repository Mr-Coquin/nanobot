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
            # Takeover mode: a virtual display plus a password-protected noVNC view
            # lets a human finish CAPTCHAs and logins in the agent's browser.
            apt_install xvfb x11vnc novnc python3-websockify
            cat > /usr/local/bin/nanobot-browser-mcp <<'EOF'
#!/bin/sh
# Chromium over MCP. Installed by NANOBOT_SYSTEM_TOOLS=browser.
# NANOBOT_BROWSER_TAKEOVER=1 runs headed on a virtual display with a live view.
set -eu
export PLAYWRIGHT_BROWSERS_PATH=/opt/ms-playwright
output_dir="${HOME:-/home/nanobot}/.nanobot/workspace/browser"
mkdir -p "$output_dir"
# The container drops all capabilities, so Chromium cannot start its own sandbox.
if [ "${NANOBOT_BROWSER_TAKEOVER:-}" != "1" ]; then
    exec playwright-mcp --headless --browser chromium --isolated --no-sandbox \
        --output-dir "$output_dir" "$@"
fi

password="${NANOBOT_BROWSER_VNC_PASSWORD:-}"
if [ "${#password}" -lt 8 ]; then
    echo "nanobot-browser-mcp: NANOBOT_BROWSER_TAKEOVER=1 needs NANOBOT_BROWSER_VNC_PASSWORD (at least 8 characters)" >&2
    exit 1
fi
view_port="${NANOBOT_BROWSER_VIEW_PORT:-6080}"
case "$view_port" in
    ''|*[!0-9]*)
        echo "nanobot-browser-mcp: NANOBOT_BROWSER_VIEW_PORT must be a number, for example 6080" >&2
        exit 1
        ;;
esac

passfile=/tmp/nanobot-browser-vnc.pass
(umask 077; x11vnc -storepasswd "$password" "$passfile") </dev/null >/dev/null 2>&1

# stdout is the MCP stdio channel: helpers read nothing and log to /tmp only.
# A live pid is not enough: pids are reused after a container restart, so the
# command line must still match.
running() {
    [ -f "$1" ] || return 1
    pid=$(cat "$1" 2>/dev/null) || return 1
    kill -0 "$pid" 2>/dev/null || return 1
    grep -qa "$2" "/proc/$pid/cmdline" 2>/dev/null
}

# start_helper <pidfile> <logfile> <command...> keeps a helper from a previous run.
start_helper() {
    pidfile=$1
    logfile=$2
    shift 2
    if running "$pidfile" "$1"; then
        return 0
    fi
    "$@" </dev/null >"$logfile" 2>&1 &
    echo $! >"$pidfile"
}

# Xvfb records its own pid in /tmp/.X99-lock; a dead display leaves both behind.
if ! running /tmp/.X99-lock Xvfb; then
    rm -f /tmp/.X99-lock /tmp/.X11-unix/X99
    Xvfb :99 -screen 0 1366x900x24 -nolisten tcp \
        </dev/null >/tmp/nanobot-browser-xvfb.log 2>&1 &
fi
tries=0
while [ ! -S /tmp/.X11-unix/X99 ]; do
    tries=$((tries + 1))
    if [ "$tries" -gt 20 ]; then
        echo "nanobot-browser-mcp: Xvfb did not open display :99, see /tmp/nanobot-browser-xvfb.log" >&2
        exit 1
    fi
    sleep 1
done

start_helper /tmp/nanobot-browser-x11vnc.pid /tmp/nanobot-browser-x11vnc.log \
    x11vnc -display :99 -localhost -rfbport 5900 -rfbauth "$passfile" -forever -shared
start_helper /tmp/nanobot-browser-websockify.pid /tmp/nanobot-browser-websockify.log \
    websockify --web /usr/share/novnc "0.0.0.0:$view_port" localhost:5900

# Without --isolated the profile keeps logins across restarts, and only one MCP
# client can use it at a time.
profile_dir="$output_dir/profile"
mkdir -p "$profile_dir"
export DISPLAY=:99
# Playwright sizes the headed window to the viewport plus Chromium's toolbar and
# infobar, so 1280x720 fits the 1366x900 display without a window manager.
exec playwright-mcp --browser chromium --no-sandbox \
    --user-data-dir "$profile_dir" --viewport-size 1280x720 \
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
