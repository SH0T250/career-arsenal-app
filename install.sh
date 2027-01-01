#!/usr/bin/env bash
set -euo pipefail

# Career Arsenal installer for macOS and Linux.
# Installs per-user without root privileges, keeps app code separate from user data,
# verifies Node.js prerequisites before downloading, and validates ownership before mutating directories.

REPO_SLUG="SH0T250/career-arsenal-app"
API_BASE="https://api.github.com/repos/${REPO_SLUG}"
ARCHIVE_BASE="https://github.com/${REPO_SLUG}/archive/refs/heads"
WORK_DIR=""

cleanup_work_dir() {
  if [[ -n "$WORK_DIR" && -d "$WORK_DIR" ]]; then
    rm -rf -- "$WORK_DIR"
  fi
}

USE_COLOR=0
if [[ -t 1 && -z "${NO_COLOR:-}" ]]; then
  USE_COLOR=1
fi

info() {
  if [[ "$USE_COLOR" -eq 1 ]]; then
    printf '\033[1;36m==>\033[0m %s\n' "$1"
  else
    printf '==> %s\n' "$1"
  fi
}

ok() {
  if [[ "$USE_COLOR" -eq 1 ]]; then
    printf '\033[1;32m[ok]\033[0m %s\n' "$1"
  else
    printf '[ok] %s\n' "$1"
  fi
}

warn() {
  if [[ "$USE_COLOR" -eq 1 ]]; then
    printf '\033[1;33m[warn]\033[0m %s\n' "$1" >&2
  else
    printf '[warn] %s\n' "$1" >&2
  fi
}

fail() {
  if [[ "$USE_COLOR" -eq 1 ]]; then
    printf '\033[1;31m[error]\033[0m %s\n' "$1" >&2
  else
    printf '[error] %s\n' "$1" >&2
  fi
  exit 1
}

print_usage() {
  cat <<'EOF'
Career Arsenal Installer (macOS / Linux)

Usage:
  install.sh [options]

Options:
  --version <tag>       Install a specific release tag (for example, v0.2.0)
  --ref <branch>        Install from an unpinned git branch (for example, main)
  --from-dir <path>     Install from a local Career Arsenal checkout directory
  --install-dir <path>  App install directory (default: ~/.local/share/career-arsenal)
  --data-dir <path>     User data directory (default: ~/CareerArsenal)
  --bin-dir <path>      Launcher shim directory (default: ~/.local/bin)
  --demo                Launch Demo Mode after installing
  --uninstall           Remove Career Arsenal app code and launcher shim (keeps user data)
  --purge               With --uninstall, also permanently delete an installer-created data directory
  --yes                 Skip the interactive confirmation prompt for --purge
  -h, --help            Show this help text

Examples:
  curl -fsSL https://raw.githubusercontent.com/SH0T250/career-arsenal-app/main/install.sh | bash
  curl -fsSL https://raw.githubusercontent.com/SH0T250/career-arsenal-app/main/install.sh | bash -s -- --demo
  curl -fsSL https://raw.githubusercontent.com/SH0T250/career-arsenal-app/main/install.sh | bash -s -- --uninstall
EOF
}

shell_quote() {
  local s="$1"
  local sq="'"
  local rep="'\''"
  printf "'%s'" "${s//$sq/$rep}"
}

normalize_path() {
  local p="$1"
  if [[ -z "$p" ]]; then
    printf ''
    return
  fi
  if [[ "$p" == "~" ]]; then
    p="$HOME"
  elif [[ "$p" == \~/* ]]; then
    p="$HOME/${p#\~/}"
  fi
  if [[ "$p" != /* ]]; then
    p="$PWD/$p"
  fi
  local -a parts=()
  local -a out=()
  local seg
  IFS='/' read -r -a parts <<< "$p"
  for seg in "${parts[@]}"; do
    if [[ -z "$seg" || "$seg" == "." ]]; then
      continue
    elif [[ "$seg" == ".." ]]; then
      if (( ${#out[@]} > 0 )); then
        unset 'out[${#out[@]}-1]'
      fi
    else
      out+=("$seg")
    fi
  done
  if (( ${#out[@]} == 0 )); then
    printf '/'
  else
    local joined
    local IFS='/'
    joined="${out[*]}"
    printf '/%s' "$joined"
  fi
}

canonical_path() {
  local p
  p="$(normalize_path "$1")"
  local cur="$p"
  local tail=""
  while [[ ! -e "$cur" && "$cur" != "/" ]]; do
    local base
    base="${cur##*/}"
    cur="${cur%/*}"
    [[ -z "$cur" ]] && cur="/"
    if [[ -z "$tail" ]]; then
      tail="$base"
    else
      tail="${base}/${tail}"
    fi
  done
  if [[ -d "$cur" ]]; then
    cur="$(cd -P "$cur" 2>/dev/null && pwd -P || printf '%s' "$cur")"
  elif [[ -e "$cur" ]]; then
    local parent="${cur%/*}"
    local leaf="${cur##*/}"
    [[ -z "$parent" ]] && parent="/"
    parent="$(cd -P "$parent" 2>/dev/null && pwd -P || printf '%s' "$parent")"
    if [[ "$parent" == "/" ]]; then
      cur="/${leaf}"
    else
      cur="${parent}/${leaf}"
    fi
  fi
  if [[ -n "$tail" ]]; then
    if [[ "$cur" == "/" ]]; then
      printf '/%s' "$tail"
    else
      printf '%s/%s' "$cur" "$tail"
    fi
  else
    printf '%s' "$cur"
  fi
}

is_same_or_nested() {
  local a b
  a="$(canonical_path "$1")"
  b="$(canonical_path "$2")"
  if [[ "$(uname -s)" == "Darwin" ]]; then
    a="$(printf '%s' "$a" | tr '[:upper:]' '[:lower:]')"
    b="$(printf '%s' "$b" | tr '[:upper:]' '[:lower:]')"
  fi
  [[ "$a" == "$b" || "$a" == "$b/"* || "$b" == "$a/"* ]]
}

is_unsafe_delete_target() {
  local target norm_home
  target="$(canonical_path "$1")"
  norm_home="$(canonical_path "$HOME")"
  case "$target" in
    ""|"/"|"/usr"|"/usr/local"|"/bin"|"/etc"|"/var"|"/tmp"|"/private/tmp"|"/opt"|"/home"|"/Users"|"$norm_home")
      return 0
      ;;
  esac
  if [[ "$norm_home" == "$target/"* ]]; then
    return 0
  fi
  return 1
}

is_owned_install_dir() {
  local dir="$1"
  local meta="${dir}/install-meta.json"
  [[ -f "$meta" ]] || return 1
  if command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("node:fs");
      try {
        const raw = fs.readFileSync(process.argv[1], "utf8").replace(/^\uFEFF/, "");
        const m = JSON.parse(raw);
        process.exit(m && m.app === "career-arsenal" ? 0 : 1);
      } catch {
        process.exit(1);
      }
    ' "$meta"
    return $?
  fi
  grep -q '"app"[[:space:]]*:[[:space:]]*"career-arsenal"' "$meta"
}

read_meta_field() {
  local dir="$1"
  local field="$2"
  local meta="${dir}/install-meta.json"
  [[ -f "$meta" ]] || return 0
  if command -v node >/dev/null 2>&1; then
    node -e '
      const fs = require("node:fs");
      try {
        const raw = fs.readFileSync(process.argv[1], "utf8").replace(/^\uFEFF/, "");
        const m = JSON.parse(raw);
        const v = m && typeof m[process.argv[2]] === "string" ? m[process.argv[2]] : "";
        process.stdout.write(v);
      } catch {}
    ' "$meta" "$field"
  fi
}

print_node_help() {
  local os_name="$1"
  printf '\nInstall a supported Node.js version, then re-run this installer:\n' >&2
  if [[ "$os_name" == "Darwin" ]]; then
    printf '  Homebrew:  brew install node@22   (or: brew install node)\n' >&2
    printf '  Website:   https://nodejs.org/\n' >&2
  else
    printf '  Website:   https://nodejs.org/\n' >&2
    printf '  nvm:       nvm install 22 && nvm use 22\n' >&2
    printf '  Distro:    Use your package manager to install Node.js 22.18+ or 24+\n' >&2
  fi
}

check_node() {
  local os_name
  os_name="$(uname -s)"

  if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
    warn "Node.js 22.18+ (22.x) or 24+ is required, but node/npm was not found on PATH."
    print_node_help "$os_name"
    exit 1
  fi

  local version_raw
  version_raw="$(node -v 2>/dev/null || true)"
  if [[ ! "$version_raw" =~ ^v([0-9]+)\.([0-9]+)\.([0-9]+) ]]; then
    warn "Could not parse Node.js version: ${version_raw:-unknown}"
    print_node_help "$os_name"
    exit 1
  fi

  local major minor
  major="${BASH_REMATCH[1]}"
  minor="${BASH_REMATCH[2]}"

  if (( major == 22 && minor >= 18 )) || (( major >= 24 )); then
    ok "Node.js ${version_raw} meets requirement (>=22.18.0 <23 || >=24)."
    return 0
  fi

  warn "Node.js ${version_raw} is not supported. Career Arsenal requires Node.js 22.18+ (22.x) or 24+ (Node 23 is not supported)."
  print_node_help "$os_name"
  exit 1
}

check_download_tools() {
  if ! command -v curl >/dev/null 2>&1; then
    fail "curl is required to download Career Arsenal. Install curl and re-run."
  fi
  if ! command -v tar >/dev/null 2>&1; then
    fail "tar is required to extract the release archive. Install tar and re-run."
  fi
}

curl_https_status() {
  local url="$1"
  local out_file="$2"
  local use_api_auth="${3:-0}"
  if [[ "$use_api_auth" == "1" && -n "${GITHUB_TOKEN:-}" ]]; then
    curl -sSL --proto '=https' --proto-redir '=https' --tlsv1.2 -w '%{http_code}' -K - -o "$out_file" "$url" <<EOF
header = "Accept: application/vnd.github+json"
header = "User-Agent: career-arsenal-installer"
header = "Authorization: Bearer ${GITHUB_TOKEN}"
EOF
  else
    curl -sSL --proto '=https' --proto-redir '=https' --tlsv1.2 -w '%{http_code}'       -H "Accept: application/vnd.github+json"       -H "User-Agent: career-arsenal-installer"       -o "$out_file" "$url"
  fi
}

curl_https() {
  local url="$1"
  local out_file="$2"
  local use_api_auth="${3:-0}"
  local status
  status="$(curl_https_status "$url" "$out_file" "$use_api_auth")" || return 1
  [[ "$status" =~ ^2[0-9][0-9]$ ]]
}

verify_sha256_if_available() {
  local archive_file="$1"
  local checksum_url="$2"
  local checksum_name="$3"
  local tag_label="$4"
  local work_dir="$5"

  if [[ -z "$checksum_name" ]]; then
    info "Note: Release ${tag_label} does not publish a SHA-256 checksum asset. Archive was downloaded over HTTPS from GitHub for tag ${tag_label}."
    return 0
  fi
  if [[ -z "$checksum_url" || "$checksum_url" != https://* ]]; then
    fail "Release ${tag_label} advertised checksum asset ${checksum_name} without a valid HTTPS download URL. Aborting."
  fi

  local sum_file="${work_dir}/checksums.txt"
  info "Downloading checksum asset (${checksum_name})..."
  curl_https "$checksum_url" "$sum_file" 0 || fail "Failed to download checksum asset ${checksum_name}."

  local actual_hash
  actual_hash="$(node -e '
    const fs = require("node:fs");
    const crypto = require("node:crypto");
    const hash = crypto.createHash("sha256");
    hash.update(fs.readFileSync(process.argv[1]));
    process.stdout.write(hash.digest("hex"));
  ' "$archive_file")"

  local verify_status
  verify_status="$(node -e '
    const fs = require("node:fs");
    const lines = fs.readFileSync(process.argv[1], "utf8").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const actual = process.argv[2].toLowerCase();
    const archiveBase = process.argv[3];
    if (lines.length === 0) {
      process.stdout.write("unparsed");
      process.exit(0);
    }
    const entries = [];
    for (const line of lines) {
      const m = line.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
      if (!m) {
        process.stdout.write("unparsed");
        process.exit(0);
      }
      entries.push({ hash: m[1].toLowerCase(), file: m[2].trim() });
    }
    const matches = entries.filter((e) => e.file === archiveBase || e.file.endsWith("/" + archiveBase));
    if (matches.length === 0) {
      process.stdout.write("no-entry");
      process.exit(0);
    }
    if (matches.length > 1) {
      process.stdout.write("ambiguous");
      process.exit(0);
    }
    process.stdout.write(matches[0].hash === actual ? "ok" : "mismatch:" + matches[0].hash);
  ' "$sum_file" "$actual_hash" "$(basename "$archive_file")")"

  case "$verify_status" in
    ok)
      ok "Verified SHA-256 checksum (${actual_hash:0:12}...)."
      ;;
    mismatch:*)
      fail "SHA-256 checksum mismatch for ${tag_label}. Expected ${verify_status#mismatch:}, got ${actual_hash}."
      ;;
    ambiguous)
      fail "Release ${tag_label} checksum asset ${checksum_name} contains duplicate entries for $(basename "$archive_file"). Aborting."
      ;;
    unparsed)
      fail "Release ${tag_label} published checksum asset ${checksum_name}, but it could not be parsed. Aborting."
      ;;
    no-entry)
      fail "Release ${tag_label} published checksum asset ${checksum_name}, but it did not contain an entry for $(basename "$archive_file"). Aborting."
      ;;
  esac
}

validate_runtime_layout() {
  local dir="$1"
  local required=(
    "package.json"
    "package-lock.json"
    "arsenal/scripts/serve.ts"
    "arsenal/scripts/launch.ts"
    "arsenal/scripts/demo.ts"
    "engine"
  )
  local item
  for item in "${required[@]}"; do
    if [[ ! -e "${dir}/${item}" ]]; then
      fail "Source is missing required runtime file '${item}'. This release may predate installer support (v0.2.0 or newer is required)."
    fi
  done
}

stage_from_dir() {
  local src_dir="$1"
  local dest_dir="$2"

  validate_runtime_layout "$src_dir"
  mkdir -p "$dest_dir"

  local -a copy_items=()
  local candidate
  for candidate in package.json package-lock.json arsenal engine demo LICENSE NOTICE README.md SECURITY.md CHANGELOG.md; do
    if [[ -e "${src_dir}/${candidate}" ]]; then
      copy_items+=("$candidate")
    fi
  done

  tar -C "$src_dir"     --exclude='.git'     --exclude='node_modules'     --exclude='.arsenal'     --exclude='.env'     --exclude='.env.*'     --exclude='engine/cv.md'     --exclude='engine/data'     --exclude='engine/reports'     --exclude='engine/output'     --exclude='graft'     -cf - "${copy_items[@]}" | tar -C "$dest_dir" -xf -
}

stop_managed_servers() {
  local app_dir="$1"
  local data_dir="$2"
  [[ -f "${app_dir}/arsenal/scripts/launch.ts" ]] || return 0
  command -v node >/dev/null 2>&1 || return 0

  local -a ports=()
  local state_dir="${data_dir}/.arsenal"
  if [[ -d "$state_dir" ]]; then
    local f base port
    for f in "${state_dir}"/launcher-state-*.json; do
      [[ -e "$f" ]] || continue
      base="$(basename "$f")"
      port="${base#launcher-state-}"
      port="${port%.json}"
      if [[ "$port" =~ ^[0-9]+$ ]]; then
        ports+=("$port")
      fi
    done
  fi
  if (( ${#ports[@]} == 0 )); then
    ports=(7777)
  fi

  local p
  for p in "${ports[@]}"; do
    CAREER_OPS_ROOT="$data_dir" node "${app_dir}/arsenal/scripts/launch.ts" stop --port "$p" >/dev/null 2>&1 || true
  done
}

shim_owned_by_install() {
  local shim_path="$1"
  local install_dir="$2"
  [[ -f "$shim_path" && ! -L "$shim_path" ]] || return 1
  local q_install
  q_install="$(shell_quote "$install_dir")"
  grep -q "^# CAREER_ARSENAL_SHIM_V1$" "$shim_path" 2>/dev/null     && grep -Fq "INSTALL_DIR=${q_install}" "$shim_path" 2>/dev/null
}

write_launcher_shim() {
  local bin_dir="$1"
  local install_dir="$2"
  local data_dir="$3"
  local shim_path="${bin_dir}/career-arsenal"

  if [[ -L "$shim_path" ]]; then
    warn "Refusing to overwrite symlink at ${shim_path}."
    return 1
  fi
  if [[ -e "$shim_path" ]] && ! shim_owned_by_install "$shim_path" "$install_dir"; then
    warn "Refusing to overwrite existing launcher at ${shim_path} (not owned by ${install_dir})."
    return 1
  fi

  local q_install q_data
  q_install="$(shell_quote "$install_dir")"
  q_data="$(shell_quote "$data_dir")"

  mkdir -p "$bin_dir"
  local tmp_shim="${bin_dir}/.career-arsenal.tmp.$$"
  cat > "$tmp_shim" <<EOF
#!/usr/bin/env bash
# CAREER_ARSENAL_SHIM_V1
set -euo pipefail

INSTALL_DIR=${q_install}
APP_DIR="\${INSTALL_DIR}/app"
DEFAULT_DATA_DIR=${q_data}

if [[ ! -d "\$APP_DIR" ]]; then
  printf 'Career Arsenal app files not found at %s. Re-run the installer.\n' "\$APP_DIR" >&2
  exit 1
fi

ensure_data_root() {
  if [[ -z "\${CAREER_OPS_ROOT:-}" && -z "\${CAREER_OPS_DATA_DIR:-}" ]]; then
    mkdir -p "\$DEFAULT_DATA_DIR"
    export CAREER_OPS_ROOT="\$DEFAULT_DATA_DIR"
  fi
}

cmd="\${1:-open}"
if [[ \$# -gt 0 ]]; then
  shift
fi

case "\$cmd" in
  open|start|stop|status|toggle|shortcut)
    ensure_data_root
    exec node "\$APP_DIR/arsenal/scripts/launch.ts" "\$cmd" "\$@"
    ;;
  serve)
    ensure_data_root
    exec node "\$APP_DIR/arsenal/scripts/serve.ts" "\$@"
    ;;
  demo)
    exec node "\$APP_DIR/arsenal/scripts/demo.ts" "\$@"
    ;;
  version|--version|-v)
    if [[ -f "\$INSTALL_DIR/install-meta.json" ]]; then
      node -e 'const raw = require("node:fs").readFileSync(process.argv[1], "utf8").replace(/^\uFEFF/, ""); const m = JSON.parse(raw); console.log("Career Arsenal " + (m.version || "unknown"));' "\$INSTALL_DIR/install-meta.json"
    else
      node -e 'const p = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); console.log("Career Arsenal " + (p.version || "unknown"));' "\$APP_DIR/package.json"
    fi
    ;;
  help|--help|-h)
    cat <<'USAGE'
Career Arsenal CLI

Usage:
  career-arsenal [command] [options]

Commands:
  open      Start the War Room on 127.0.0.1 and open your browser (default)
  start     Start the War Room server in the background
  stop      Stop the managed War Room server
  status    Check whether the War Room server is running
  toggle    Start if stopped, or stop if running
  serve     Run the War Room server in the foreground
  demo      Launch Demo Mode with fictional sample data
  shortcut  Create a desktop application shortcut
  version   Print the installed version
  help      Show this help text
USAGE
    ;;
  *)
    printf 'Unknown command: %s. Run "career-arsenal help" for usage.\n' "\$cmd" >&2
    exit 2
    ;;
esac
EOF
  chmod 755 "$tmp_shim"
  mv -f -- "$tmp_shim" "$shim_path"
}

do_uninstall() {
  local install_dir="$1"
  local data_dir="$2"
  local bin_dir="$3"
  local data_dir_explicit="$4"
  local bin_dir_explicit="$5"
  local purge="$6"
  local assume_yes="$7"

  if is_unsafe_delete_target "$install_dir"; then
    fail "Refusing to delete unsafe install directory: ${install_dir}"
  fi

  local recorded_data=""
  local recorded_bin=""
  if [[ -d "$install_dir" ]]; then
    if ! is_owned_install_dir "$install_dir"; then
      fail "Refusing to delete ${install_dir}: it does not appear to be a Career Arsenal installation (install-meta.json missing)."
    fi
    recorded_data="$(read_meta_field "$install_dir" "dataDir")"
    recorded_bin="$(read_meta_field "$install_dir" "binDir")"
  fi

  if [[ "$data_dir_explicit" -eq 0 && -n "$recorded_data" ]]; then
    data_dir="$(normalize_path "$recorded_data")"
  fi
  if [[ "$bin_dir_explicit" -eq 0 && -n "$recorded_bin" ]]; then
    bin_dir="$(normalize_path "$recorded_bin")"
  fi

  if is_same_or_nested "$install_dir" "$data_dir"; then
    fail "Refusing to uninstall because install directory (${install_dir}) and user data directory (${data_dir}) overlap."
  fi

  local should_purge=0
  if [[ "$purge" -eq 1 ]]; then
    if is_unsafe_delete_target "$data_dir"; then
      fail "Refusing to purge unsafe data directory: ${data_dir}"
    fi
    if [[ -d "$data_dir" ]]; then
      if [[ ! -f "${data_dir}/.career-arsenal-data" ]]; then
        fail "Refusing to purge ${data_dir}: directory was not created by the Career Arsenal installer."
      fi
      if [[ "$assume_yes" -ne 1 ]]; then
        if [[ ! -t 0 ]]; then
          fail "Refusing to purge ${data_dir} in non-interactive mode without --yes."
        fi
        printf 'This will permanently delete your Career Arsenal data at:\n  %s\n' "$data_dir"
        printf 'Type YES to confirm: '
        local reply=""
        IFS= read -r reply || true
        if [[ "$reply" == "YES" ]]; then
          should_purge=1
        else
          info "Purge cancelled. User data will be kept at ${data_dir}."
        fi
      else
        should_purge=1
      fi
    fi
  fi

  if [[ -d "${install_dir}/app" ]]; then
    info "Stopping Career Arsenal if it is running..."
    stop_managed_servers "${install_dir}/app" "$data_dir"
  fi

  local shim_path="${bin_dir}/career-arsenal"
  if shim_owned_by_install "$shim_path" "$install_dir"; then
    rm -f -- "$shim_path"
    ok "Removed launcher command: ${shim_path}"
  fi

  if [[ -d "$install_dir" ]]; then
    rm -rf -- "$install_dir"
    ok "Removed app files: ${install_dir}"
  else
    info "App directory not found at ${install_dir} (already removed)."
  fi

  if [[ "$should_purge" -eq 1 ]]; then
    rm -rf -- "$data_dir"
    ok "Permanently removed user data: ${data_dir}"
  elif [[ "$purge" -eq 0 ]]; then
    info "User data was kept at: ${data_dir}"
    info "To delete user data too, run again with --uninstall --purge."
  fi
}

main() {
  local version=""
  local ref=""
  local from_dir=""
  local install_dir="${CAREER_ARSENAL_INSTALL_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/career-arsenal}"
  local data_dir="${CAREER_ARSENAL_DATA_DIR:-$HOME/CareerArsenal}"
  local bin_dir="${CAREER_ARSENAL_BIN_DIR:-$HOME/.local/bin}"
  local data_dir_explicit=0
  local bin_dir_explicit=0
  local run_demo=0
  local uninstall=0
  local purge=0
  local assume_yes=0

  [[ -n "${CAREER_ARSENAL_DATA_DIR:-}" ]] && data_dir_explicit=1
  [[ -n "${CAREER_ARSENAL_BIN_DIR:-}" ]] && bin_dir_explicit=1

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --version)
        [[ $# -ge 2 ]] || fail "--version requires a release tag."
        version="$2"
        shift 2
        ;;
      --ref)
        [[ $# -ge 2 ]] || fail "--ref requires a branch name."
        ref="$2"
        shift 2
        ;;
      --from-dir)
        [[ $# -ge 2 ]] || fail "--from-dir requires a directory path."
        from_dir="$2"
        shift 2
        ;;
      --install-dir)
        [[ $# -ge 2 ]] || fail "--install-dir requires a directory path."
        install_dir="$2"
        shift 2
        ;;
      --data-dir)
        [[ $# -ge 2 ]] || fail "--data-dir requires a directory path."
        data_dir="$2"
        data_dir_explicit=1
        shift 2
        ;;
      --bin-dir)
        [[ $# -ge 2 ]] || fail "--bin-dir requires a directory path."
        bin_dir="$2"
        bin_dir_explicit=1
        shift 2
        ;;
      --demo)
        run_demo=1
        shift
        ;;
      --uninstall)
        uninstall=1
        shift
        ;;
      --purge)
        purge=1
        shift
        ;;
      --yes)
        assume_yes=1
        shift
        ;;
      -h|--help)
        print_usage
        exit 0
        ;;
      *)
        fail "Unknown option: $1. Run with --help for usage."
        ;;
    esac
  done

  if [[ "$purge" -eq 1 && "$uninstall" -ne 1 ]]; then
    fail "--purge can only be used with --uninstall."
  fi
  if [[ "$uninstall" -eq 1 && "$run_demo" -eq 1 ]]; then
    fail "--demo cannot be combined with --uninstall."
  fi

  local source_count=0
  [[ -n "$version" ]] && source_count=$((source_count + 1))
  [[ -n "$ref" ]] && source_count=$((source_count + 1))
  [[ -n "$from_dir" ]] && source_count=$((source_count + 1))
  if (( source_count > 1 )); then
    fail "Choose only one of --version, --ref, or --from-dir."
  fi

  install_dir="$(normalize_path "$install_dir")"
  data_dir="$(normalize_path "$data_dir")"
  bin_dir="$(normalize_path "$bin_dir")"

  if is_same_or_nested "$install_dir" "$data_dir"; then
    fail "Install directory (${install_dir}) and user data directory (${data_dir}) must be separate and not nested."
  fi

  if [[ "$uninstall" -eq 1 ]]; then
    do_uninstall "$install_dir" "$data_dir" "$bin_dir" "$data_dir_explicit" "$bin_dir_explicit" "$purge" "$assume_yes"
    exit 0
  fi

  local prev_data_dir="$data_dir"
  if [[ -d "$install_dir" ]]; then
    if [[ -n "$(ls -A "$install_dir" 2>/dev/null || true)" ]] && ! is_owned_install_dir "$install_dir"; then
      fail "Install directory ${install_dir} already exists and is not a Career Arsenal installation. Choose an empty directory with --install-dir."
    fi
    if is_owned_install_dir "$install_dir"; then
      local rec_data rec_bin
      rec_data="$(read_meta_field "$install_dir" "dataDir")"
      rec_bin="$(read_meta_field "$install_dir" "binDir")"
      if [[ -n "$rec_data" ]]; then
        prev_data_dir="$(normalize_path "$rec_data")"
      fi
      if [[ "$data_dir_explicit" -eq 0 && -n "$rec_data" ]]; then
        data_dir="$(normalize_path "$rec_data")"
      fi
      if [[ "$bin_dir_explicit" -eq 0 && -n "$rec_bin" ]]; then
        bin_dir="$(normalize_path "$rec_bin")"
      fi
      if is_same_or_nested "$install_dir" "$data_dir"; then
        fail "Install directory (${install_dir}) and user data directory (${data_dir}) must be separate and not nested."
      fi
    fi
  fi

  check_node

  mkdir -p "$install_dir"
  WORK_DIR="$(mktemp -d "${install_dir}/.stage.XXXXXX")"
  trap cleanup_work_dir EXIT
  local work_dir="$WORK_DIR"

  local resolved_version=""
  local source_desc=""
  local stage_src="${work_dir}/src"

  if [[ -n "$from_dir" ]]; then
    from_dir="$(normalize_path "$from_dir")"
    info "Installing Career Arsenal from local directory: ${from_dir}"
    stage_from_dir "$from_dir" "$stage_src"
    resolved_version="$(node -e 'const p = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(p.version || "local");' "$stage_src/package.json")"
    source_desc="local:${from_dir}"
  elif [[ -n "$ref" ]]; then
    if [[ ! "$ref" =~ ^[A-Za-z0-9._/-]+$ || "$ref" == *".."* || "$ref" == /* || "$ref" == */ ]]; then
      fail "Invalid branch ref: ${ref}"
    fi
    check_download_tools
    warn "Installing unpinned branch '${ref}'. For reproducible installs, omit --ref or pin --version <tag>."
    local archive_file="${work_dir}/branch.tar.gz"
    info "Downloading branch archive for ${ref}..."
    curl_https "${ARCHIVE_BASE}/${ref}.tar.gz" "$archive_file" 0       || fail "Failed to download branch archive for '${ref}'."
    mkdir -p "$stage_src"
    tar -xzf "$archive_file" -C "$stage_src" --strip-components=1
    validate_runtime_layout "$stage_src"
    resolved_version="ref:${ref}"
    source_desc="branch:${ref}"
  else
    check_download_tools
    local meta_file="${work_dir}/release.json"
    if [[ -n "$version" ]]; then
      if [[ ! "$version" =~ ^[A-Za-z0-9._-]+$ ]]; then
        fail "Invalid release tag: ${version}"
      fi
      info "Fetching release metadata for tag ${version}..."
      curl_https "${API_BASE}/releases/tags/${version}" "$meta_file" 1         || fail "Could not find GitHub release for tag '${version}'."
    else
      info "Checking latest Career Arsenal release..."
      local latest_status
      latest_status="$(curl_https_status "${API_BASE}/releases/latest" "$meta_file" 1)" || fail "Could not query GitHub releases for ${REPO_SLUG}."
      if [[ "$latest_status" == "404" ]]; then
        curl_https "${API_BASE}/releases?per_page=30" "$meta_file" 1           || fail "Could not query GitHub releases for ${REPO_SLUG}."
      elif [[ ! "$latest_status" =~ ^2[0-9][0-9]$ ]]; then
        fail "GitHub API returned HTTP ${latest_status} while checking latest release."
      fi
    fi

    local parsed_file="${work_dir}/parsed-release.json"
    node -e '
      const fs = require("node:fs");
      const raw = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const requested = process.argv[2];
      let rel = null;
      if (Array.isArray(raw)) {
        const eligible = raw.filter((r) => r && !r.draft && typeof r.tag_name === "string");
        eligible.sort((a, b) => String(b.published_at || "").localeCompare(String(a.published_at || "")));
        rel = eligible.find((r) => !r.prerelease) || eligible[0] || null;
      } else if (raw && !raw.draft) {
        rel = raw;
      }
      if (!rel || typeof rel.tag_name !== "string" || !rel.tag_name) {
        process.stderr.write("No published release found.\n");
        process.exit(1);
      }
      if (requested && rel.tag_name !== requested) {
        process.stderr.write("Resolved tag " + rel.tag_name + " did not match requested tag " + requested + ".\n");
        process.exit(1);
      }
      if (!/^v?[0-9]+\.[0-9]+\.[0-9]+([.-][A-Za-z0-9.-]+)?$/.test(rel.tag_name)) {
        process.stderr.write("Unexpected release tag format: " + rel.tag_name + "\n");
        process.exit(1);
      }
      const assets = Array.isArray(rel.assets) ? rel.assets : [];
      const sumAsset = assets.find((a) => a && typeof a.name === "string" && /^(SHA256SUMS(\.txt)?|checksums\.txt)$/i.test(a.name)) || null;
      const out = {
        tag: rel.tag_name,
        prerelease: Boolean(rel.prerelease),
        tarball: typeof rel.tarball_url === "string" ? rel.tarball_url : "",
        sumUrl: sumAsset && typeof sumAsset.browser_download_url === "string" ? sumAsset.browser_download_url : "",
        sumName: sumAsset ? sumAsset.name : "",
      };
      fs.writeFileSync(process.argv[3], JSON.stringify(out));
    ' "$meta_file" "$version" "$parsed_file"

    local rel_tag rel_pre rel_tarball rel_sum_url rel_sum_name
    rel_tag="$(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).tag)' "$parsed_file")"
    rel_pre="$(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).prerelease ? "1" : "0")' "$parsed_file")"
    rel_tarball="$(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).tarball)' "$parsed_file")"
    rel_sum_url="$(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).sumUrl)' "$parsed_file")"
    rel_sum_name="$(node -e 'process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).sumName)' "$parsed_file")"
    [[ -n "$rel_tarball" && "$rel_tarball" == https://* ]] || fail "Release ${rel_tag} has no valid HTTPS source tarball URL."

    if [[ "$rel_pre" == "1" ]]; then
      info "Resolved release ${rel_tag} (early preview pre-release)."
    else
      info "Resolved release ${rel_tag}."
    fi

    local archive_file="${work_dir}/career-arsenal-${rel_tag}.tar.gz"
    info "Downloading ${rel_tag} source archive..."
    curl_https "$rel_tarball" "$archive_file" 0 || fail "Failed to download archive for ${rel_tag}."
    verify_sha256_if_available "$archive_file" "$rel_sum_url" "$rel_sum_name" "$rel_tag" "$work_dir"

    mkdir -p "$stage_src"
    tar -xzf "$archive_file" -C "$stage_src" --strip-components=1
    validate_runtime_layout "$stage_src"
    resolved_version="$rel_tag"
    source_desc="release:${rel_tag}"
  fi

  info "Installing production dependencies (npm ci --omit=dev --ignore-scripts)..."
  (cd "$stage_src" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund)

  if [[ -L "${stage_src}/engine/.career-ops-data" ]]; then
    rm -f -- "${stage_src}/engine/.career-ops-data"
  fi
  printf '%s\n' "$data_dir" > "${stage_src}/engine/.career-ops-data"

  local app_dir="${install_dir}/app"
  local app_backup="${install_dir}/.app.prev.$$"
  local meta_backup="${install_dir}/.meta.prev.$$"
  local was_upgrade=0
  [[ -d "$app_dir" ]] && was_upgrade=1

  if [[ "$was_upgrade" -eq 1 ]]; then
    stop_managed_servers "$app_dir" "$prev_data_dir"
    info "Upgrading existing installation at ${app_dir} (keeping user data untouched)..."
    [[ -f "${install_dir}/install-meta.json" ]] && cp -- "${install_dir}/install-meta.json" "$meta_backup"
    mv -- "$app_dir" "$app_backup"
  fi

  local activate_ok=1
  if ! mv -- "$stage_src" "$app_dir"; then
    activate_ok=0
  elif ! node -e '
    const fs = require("node:fs");
    const meta = {
      app: "career-arsenal",
      version: process.argv[2],
      source: process.argv[3],
      installDir: process.argv[4],
      dataDir: process.argv[5],
      binDir: process.argv[6],
      installedAt: new Date().toISOString(),
    };
    fs.writeFileSync(process.argv[1], JSON.stringify(meta, null, 2) + "\n");
  ' "${install_dir}/install-meta.json" "$resolved_version" "$source_desc" "$install_dir" "$data_dir" "$bin_dir"; then
    activate_ok=0
  elif ! write_launcher_shim "$bin_dir" "$install_dir" "$data_dir"; then
    activate_ok=0
  fi

  if [[ "$activate_ok" -ne 1 ]]; then
    if [[ "$was_upgrade" -eq 1 && -d "$app_backup" ]]; then
      rm -rf -- "$app_dir" || true
      mv -- "$app_backup" "$app_dir" || true
      if [[ -f "$meta_backup" ]]; then mv -f -- "$meta_backup" "${install_dir}/install-meta.json" || true; fi
    fi
    fail "Failed to finalize installation; previous version restored."
  fi

  rm -rf -- "$app_backup" "$meta_backup"

  # Create user data dir and mark it as installer-created ONLY if newly created or empty.
  if [[ ! -d "$data_dir" ]]; then
    mkdir -p "$data_dir"
    printf 'career-arsenal-data\n' > "${data_dir}/.career-arsenal-data"
  elif [[ -z "$(ls -A "$data_dir" 2>/dev/null || true)" ]]; then
    printf 'career-arsenal-data\n' > "${data_dir}/.career-arsenal-data"
  fi

  if [[ "$was_upgrade" -eq 1 ]]; then
    ok "Upgraded Career Arsenal to ${resolved_version}."
  else
    ok "Installed Career Arsenal ${resolved_version}."
  fi

  printf '\n'
  printf '  App folder:  %s\n' "$app_dir"
  printf '  User data:   %s\n' "$data_dir"
  printf '  Command:     %s/career-arsenal\n' "$bin_dir"
  printf '\n'

  case ":${PATH}:" in
    *":${bin_dir}:"*)
      printf 'Run "career-arsenal" to start the War Room on http://127.0.0.1:7777\n'
      printf 'Run "career-arsenal demo" to explore with fictional sample data.\n'
      ;;
    *)
      local q_bin
      q_bin="$(shell_quote "$bin_dir")"
      warn "${bin_dir} is not currently on your PATH."
      printf 'Add it to your shell profile (replace ~/.zshrc with ~/.bashrc on Linux):\n'
      # shellcheck disable=SC2016
      printf '  export PATH=%s:"$PATH"\n' "$q_bin"
      printf 'Or run directly now: %s\n' "$(shell_quote "${bin_dir}/career-arsenal")"
      ;;
  esac

  if [[ "$run_demo" -eq 1 ]]; then
    printf '\n'
    info "Launching Career Arsenal Demo Mode..."
    cleanup_work_dir
    trap - EXIT
    exec "${bin_dir}/career-arsenal" demo
  fi
}

main "$@"
