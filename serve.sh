#!/usr/bin/env bash
# A single Node process hosts public/, Socket.IO and opt-in diagnostic logging.
set -euo pipefail
cd "$(dirname "$0")"
umask 077
action=${1:-start}
managed=false
if [[ "$PWD" == /home/ubuntu/TrashSync && -f /etc/systemd/system/trashsync.service ]]; then
    managed=true
fi
export TRASHSYNC_LOG_DIR="${TRASHSYNC_LOG_DIR:-$PWD/logs}"

read_samples() {
    if [[ "$managed" == true ]]; then
        # DynamicUser owns these private files. Only read our rotated JSONL.
        sudo -n find /var/log/private/trashsync -maxdepth 1 -type f -name 'diagnostics-*.jsonl' -exec cat {} +
    elif [[ -d "$TRASHSYNC_LOG_DIR" ]]; then
        find "$TRASHSYNC_LOG_DIR" -maxdepth 1 -type f -name 'diagnostics-*.jsonl' -exec cat {} +
    fi
}

case "$action" in
    start|run)
        if [[ "$action" == start && "$managed" == true ]]; then
            sudo systemctl start trashsync.service
            exec systemctl --no-pager status trashsync.service
        fi
        if [[ ! -f node_modules/express/package.json || ! -f node_modules/socket.io/package.json ]]; then
            if [[ "$action" == run ]]; then
                echo 'Missing runtime dependencies. Run npm ci --omit=dev --ignore-scripts before starting systemd.' >&2
                exit 1
            fi
            npm ci --omit=dev --ignore-scripts --no-audit --no-fund
        fi
        mkdir -p "$TRASHSYNC_LOG_DIR"
        echo 'TrashSync · 诊断默认关闭，在网页「网络详情」中开启。使用 ./serve.sh logs 查看记录。'
        exec node server.js
        ;;
    report|logs)
        if [[ "$action" == report && -z "${2:-}" ]]; then
            echo 'Usage: ./serve.sh report CODE' >&2
            exit 2
        fi
        if [[ -n "${2:-}" && ! "$2" =~ ^[A-Fa-f0-9]{10}$ ]]; then
            echo 'Expected a 10-character diagnostic code.' >&2
            exit 2
        fi
        read_samples | node diagnostic-report.js "$action" "${2:-}"
        ;;
    *)
        echo 'Usage: ./serve.sh [start | logs [CODE] | report CODE]' >&2
        exit 2
        ;;
esac
