#!/bin/sh
set -eu

case " $* " in
  *" compose-bootstrap.mjs "*|*"/compose-bootstrap.mjs"*)
    umask 077
    exec "$@"
    ;;
esac

case " $* " in
  *" --system-update-mode=updater "*|*" --system-update-mode=docker-daemon "*|*" --system-update-mode=worker "*|*" --system-update-mode=recover "*)
    case "${1:-}" in
      --*) set -- node /app/dist/main.js "$@" ;;
    esac
    umask 077
    unset HTTP_PROXY http_proxy ALL_PROXY all_proxy
    if [ -n "${HTTPS_PROXY:-}${https_proxy:-}" ]; then
      export NODE_USE_ENV_PROXY=1
    fi
    exec "$@"
    ;;
esac

if [ "$(id -u)" = 0 ]; then
  data_dir="${DATA_DIR:-/data}"
  while [ "$data_dir" != "/" ] && [ "${data_dir%/}" != "$data_dir" ]; do
    data_dir="${data_dir%/}"
  done
  is_root_data_dir=0
  if [ "$data_dir" = "/" ]; then
    is_root_data_dir=1
  elif [ -d "$data_dir" ] && [ "$(cd "$data_dir" 2>/dev/null && pwd -P)" = "/" ]; then
    is_root_data_dir=1
  fi
  if [ "$is_root_data_dir" != 1 ]; then
    mkdir -p "$data_dir"
    chown -h 1000:1000 "$data_dir"
    find "$data_dir" -xdev \
      \( -path "$data_dir/server" -o -path "$data_dir/server-relay" -o -path "$data_dir/.system-update" \) -prune -o \
      \( \! -user 1000 -o \! -group 1000 \) -exec chown -h 1000:1000 {} +
  fi
  runtime_gid=1000
  socket=${DOCKER_SOCKET:-/var/run/docker.sock}
  update_root="${SYSTEM_UPDATE_ROOT:-/var/lib/rustdesk-console-updater}"
  while [ "$update_root" != "/" ] && [ "${update_root%/}" != "$update_root" ]; do
    update_root="${update_root%/}"
  done
  maintenance_file="${SYSTEM_UPDATE_MAINTENANCE_FILE:-$update_root/maintenance.json}"
  if [ -e "$maintenance_file" ] || [ -L "$maintenance_file" ]; then
    export SYSTEM_UPDATE_MAINTENANCE_FILE="$maintenance_file"
  fi

  if [ -S "$socket" ] && [ "${SYSTEM_UPDATE_DOCKER:-1}" != 0 ]; then
    is_safe_shared_dir() {
      d="$1"
      [ ! -L "$d" ] && [ -d "$d" ] || return 1
      d_uid=$(stat -c '%u' "$d")
      d_mode=$(stat -c '%a' "$d")
      [ "$d_uid" = 0 ] &&
        [ "$(( 0$d_mode & 01 ))" != 0 ] &&
        { [ "$(( 0$d_mode & 022 ))" = 0 ] || [ "$(( 0$d_mode & 01000 ))" != 0 ]; }
    }
    state_dir="${SYSTEM_UPDATE_STATE_DIR:-$update_root/state}"
    if [ -n "${SYSTEM_UPDATE_IPC_DIR:-}" ]; then
      ipc_dir="$SYSTEM_UPDATE_IPC_DIR"
    elif [ -n "${SYSTEM_UPDATE_SOCKET:-}" ]; then
      ipc_dir=$(dirname -- "$SYSTEM_UPDATE_SOCKET")
    else
      ipc_dir="/run/rustdesk-console-updater"
    fi
    while [ "$ipc_dir" != "/" ] && [ "${ipc_dir%/}" != "$ipc_dir" ]; do
      ipc_dir="${ipc_dir%/}"
    done
    maintenance_dir=$(dirname -- "$maintenance_file")

    ipc_dir_existed=0
    ipc_dir_type_ok=1
    if [ -e "$ipc_dir" ] || [ -L "$ipc_dir" ]; then
      ipc_dir_existed=1
      if [ -L "$ipc_dir" ] || [ ! -d "$ipc_dir" ]; then
        ipc_dir_type_ok=0
      fi
    fi

    if [ "$ipc_dir_type_ok" != 1 ]; then
      echo "Skipping in-container updater daemon: $ipc_dir must be a root-owned, traversable protected or sticky directory." >&2
    else
      ipc_writable=0
      if mkdir -p "$ipc_dir" 2>/dev/null; then
        ipc_probe="$ipc_dir/.write-probe.$$"
        if ( set -C; : > "$ipc_probe" ) 2>/dev/null; then
          rm -f "$ipc_probe" 2>/dev/null || true
          ipc_writable=1
        fi
      fi
      if [ "$ipc_writable" != 1 ]; then
        echo "Skipping in-container updater daemon: $ipc_dir is read-only (remove legacy updater-ipc:ro mount to enable one-click updates)." >&2
      elif [ "$ipc_dir_existed" = 1 ] && [ "$ipc_dir" != "/run/rustdesk-console-updater" ] && ! is_safe_shared_dir "$ipc_dir"; then
        echo "Skipping in-container updater daemon: $ipc_dir must be a root-owned, traversable protected or sticky directory." >&2
      else
        maint_dir_existed=0
        maint_dir_safe=1
        if [ -e "$maintenance_dir" ] || [ -L "$maintenance_dir" ]; then
          maint_dir_existed=1
          if [ "$maintenance_dir" != "$update_root" ] && ! is_safe_shared_dir "$maintenance_dir"; then
            maint_dir_safe=0
          fi
        fi
        state_paths_safe=1
        for p in "$update_root" "$state_dir"; do
          if [ -L "$p" ] || { [ -e "$p" ] && [ ! -d "$p" ]; }; then
            state_paths_safe=0
          fi
        done
        if [ "$maint_dir_safe" != 1 ]; then
          echo "Skipping in-container updater daemon: $maintenance_dir must be a root-owned, traversable protected or sticky directory." >&2
        elif [ "$state_paths_safe" != 1 ]; then
          echo "Skipping in-container updater daemon: unable to prepare root-owned updater state at $update_root / $state_dir." >&2
        else
          state_ready=0
          if mkdir -p "$update_root" "$state_dir" "$ipc_dir" "$maintenance_dir" 2>/dev/null &&
            chown -h 0:0 "$update_root" "$state_dir" 2>/dev/null &&
            chmod 755 "$update_root" 2>/dev/null &&
            chmod 700 "$state_dir" 2>/dev/null; then
            ipc_ok=1
            if [ "$ipc_dir_existed" = 0 ] || [ "$ipc_dir" = "/run/rustdesk-console-updater" ]; then
              if ! chown -h 0:0 "$ipc_dir" 2>/dev/null || ! chmod 755 "$ipc_dir" 2>/dev/null; then
                ipc_ok=0
              fi
            fi
            maint_ok=1
            if [ "$maint_dir_existed" = 0 ] || [ "$maintenance_dir" = "$update_root" ]; then
              if ! chown -h 0:0 "$maintenance_dir" 2>/dev/null || ! chmod 755 "$maintenance_dir" 2>/dev/null; then
                maint_ok=0
              fi
            fi
            if [ "$ipc_ok" = 1 ] && [ "$maint_ok" = 1 ]; then
              state_ready=1
            fi
          fi
          if [ "$state_ready" != 1 ]; then
            echo "Skipping in-container updater daemon: unable to prepare root-owned updater state at $update_root / $state_dir." >&2
          else
            export SYSTEM_UPDATE_SOCKET="${SYSTEM_UPDATE_SOCKET:-$ipc_dir/control.sock}"
            export SYSTEM_UPDATE_MAINTENANCE_FILE="$maintenance_file"
            if [ "${SYSTEM_UPDATE_SKIP_DAEMON:-0}" != 1 ]; then
              (
                umask 077
                unset HTTP_PROXY http_proxy ALL_PROXY all_proxy
                if [ -n "${HTTPS_PROXY:-}${https_proxy:-}" ]; then
                  export NODE_USE_ENV_PROXY=1
                fi
                SYSTEM_UPDATE_STATE_DIR="$state_dir" \
                  SYSTEM_UPDATE_IPC_DIR="$ipc_dir" \
                  SYSTEM_UPDATE_SOCKET_UID=1000 \
                  DOCKER_SOCKET="$socket" \
                  exec node /app/dist/main.js --system-update-mode=docker-daemon
              ) &
            fi
          fi
        fi
      fi
    fi
  fi

  if [ "${SERVER_MANAGEMENT_LOCAL:-0}" = 1 ]; then
    if [ ! -S "$socket" ]; then
      echo "Local server management requires a mounted Docker socket" >&2
      exit 1
    fi
    # su-exec clears supplementary groups; retain only the explicitly mounted socket group.
    runtime_gid=$(stat -c '%g' "$socket")
  fi
  unset GITHUB_TOKEN
  exec su-exec "1000:$runtime_gid" "$@"
fi
exec "$@"
