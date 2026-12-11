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
YT_DLP_VERSION=2026.12.06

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

# Install the pinned yt-dlp standalone binary, verified against the release's
# SHA2-256SUMS; Debian's yt-dlp package is too old. `yt-dlp -U` cannot overwrite
# /usr/local/bin as uid 1000, so bump YT_DLP_VERSION and rebuild the image.
install_yt_dlp() {
    command -v yt-dlp >/dev/null 2>&1 && return 0
    case "$(dpkg --print-architecture)" in
        amd64) asset=yt-dlp_linux ;;
        arm64) asset=yt-dlp_linux_aarch64 ;;
        *) echo "yt-dlp: unsupported architecture $(dpkg --print-architecture)" >&2; exit 1 ;;
    esac
    base="https://github.com/yt-dlp/yt-dlp/releases/download/$YT_DLP_VERSION"
    tmp=$(mktemp -d)
    curl -fsSL "$base/SHA2-256SUMS" -o "$tmp/SHA2-256SUMS"
    curl -fsSL "$base/$asset" -o "$tmp/$asset"
    (cd "$tmp" && grep " $asset\$" SHA2-256SUMS | sha256sum -c -)
    install -m 0755 "$tmp/$asset" /usr/local/bin/yt-dlp
    rm -rf "$tmp"
    yt-dlp --version
}

for tool in $TOOLS; do
    case "$tool" in
        media)
            apt_install ffmpeg
            install_node
            install_yt_dlp
            ;;
        *)
            echo "Unknown NANOBOT_SYSTEM_TOOLS entry: $tool" >&2
            exit 1
            ;;
    esac
done
rm -rf /var/lib/apt/lists/* /root/.npm
