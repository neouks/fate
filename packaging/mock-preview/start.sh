#!/bin/sh
set -eu
cd "$(dirname "$0")"
script_dir=$PWD

node_ready() {
  "$1" -e '
    const [major, minor] = process.versions.node.split(".").map(Number);
    process.exit(major > 22 || major === 22 && minor >= 19 ? 0 : 1);
  ' >/dev/null 2>&1
}

if [ -f npm-preview.mjs ]; then
  cache="$script_dir/../../artifacts/mock-preview/runtime"
  entry=npm-preview.mjs
  if [ "$#" -eq 0 ] || [ "${1#--}" != "$1" ]; then
    set -- preview "$@"
  fi
else
  cache="$script_dir/.runtime"
  entry=serve.mjs
fi

node_bin=$(command -v node || true)
if [ -z "$node_bin" ] || ! node_ready "$node_bin" || \
   { [ "$entry" = npm-preview.mjs ] && ! npm --version >/dev/null 2>&1; }; then
  case "$(uname -s)" in Darwin) node_os=darwin ;; Linux) node_os=linux ;; *) echo "此系统不支持自动安装 Node.js。" >&2; exit 1 ;; esac
  case "$(uname -m)" in
    arm64|aarch64) node_arch=arm64 ;;
    x86_64|amd64) node_arch=x64 ;;
    *) echo "此架构不支持自动安装 Node.js。" >&2; exit 1 ;;
  esac
  assets="$script_dir"
  if [ "$entry" = npm-preview.mjs ]; then
    assets="$script_dir/.."
  fi
  manifest="$assets/node-checksums.txt"
  filename=$(awk -v suffix="-$node_os-$node_arch.tar.xz" 'substr($2, length($2)-length(suffix)+1)==suffix {print $2; exit}' "$manifest")
  checksum=$(awk -v filename="$filename" '$2==filename {print $1; exit}' "$manifest")
  if [ -z "$filename" ] || [ -z "$checksum" ]; then
    printf '%s\n' '未找到当前平台的 Node.js 校验值。' >&2
    exit 1
  fi
  stem=${filename%.tar.xz}
  version=${stem%"-$node_os-$node_arch"}
  version=${version#node-}
  node_bin="$cache/$stem/bin/node"

  if ! node_ready "$node_bin"; then
    mkdir -p "$cache"
    work=$(mktemp -d "$cache/.download.XXXXXX")
    trap 'rm -r "$work"' 0
    downloaded=false
    while IFS= read -r source; do
      printf '正在下载 Node.js %s（%s）…\n' "$version" "$source" >&2
      if ! curl --fail --show-error --location --connect-timeout 8 --max-time 180 \
        --speed-limit 1024 --speed-time 12 \
        "${source%/}/$version/$filename" --output "$work/$filename"; then
        printf '%s\n' '下载失败，尝试下一来源。' >&2
        continue
      fi
      printf '%s\n' '正在校验 Node.js 安装包…' >&2
      if command -v sha256sum >/dev/null 2>&1; then
        hash=$(sha256sum "$work/$filename")
      else
        hash=$(shasum -a 256 "$work/$filename")
      fi
      if [ "${hash%% *}" = "$checksum" ]; then
        downloaded=true
        break
      fi
      printf '%s\n' 'Node.js SHA-256 校验失败，尝试下一来源。' >&2
    done <<EOF_MIRRORS
$(awk -v preferred="${FATE_NODE_MIRROR:-}" '
      BEGIN { sub(/\/+$/, "", preferred); if (length(preferred)) { seen[preferred] = 1; print preferred } }
      $1 == "node" && !seen[$2]++ { print $2 }
    ' "$assets/mirrors.txt")
EOF_MIRRORS
    if [ "$downloaded" != true ]; then
      printf '%s\n' '无法下载并校验 Node.js 运行时。' >&2
      exit 1
    fi
    printf '%s\n' '正在解压 Node.js 安装包…' >&2
    tar -xf "$work/$filename" -C "$work"
    # Move into the cache only after extraction. A concurrent install may win.
    if ! mv "$work/$stem" "$cache/"; then
      node_ready "$node_bin" || exit 1
    fi
    rm -r "$work"
    trap - 0
    node_ready "$node_bin"
  fi
  PATH="${node_bin%/*}:$PATH"
  export PATH
fi

exec "$node_bin" "$entry" "$@"
