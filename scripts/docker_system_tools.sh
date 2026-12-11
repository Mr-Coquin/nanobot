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
        office)
            # The -nogui variants keep X11/GTK out of the image; no Java is
            # installed. Carlito/Caladea are metric-compatible with Calibri/Cambria.
            apt_install \
                libreoffice-writer-nogui \
                libreoffice-calc-nogui \
                libreoffice-impress-nogui \
                fonts-dejavu-core \
                fonts-liberation2 \
                fonts-crosextra-carlito \
                fonts-crosextra-caladea
            ;;
        *)
            echo "Unknown NANOBOT_SYSTEM_TOOLS entry: $tool" >&2
            exit 1
            ;;
    esac
done
rm -rf /var/lib/apt/lists/* /root/.npm
