#!/usr/bin/env bash
#
# Removes the XSLTProcessor polyfill and restores the portal to its original state.
#
set -euo pipefail

OPT_DIR="/opt/xslt-service"
STATE_DIR="/var/lib/xslt-service"
WEB_DIR="/var/www/onlyoffice/xslt-polyfill"
NGINX_INCLUDE="/etc/nginx/includes/onlyoffice-communityserver-99-polyfill.conf"
UNIT="/etc/systemd/system/xslt-transform.service"

die() { echo "error: $*" >&2; exit 1; }
[ "$(id -u)" -eq 0 ] || die "run as root (sudo ./uninstall.sh)"

echo "==> stopping service"
systemctl disable --now xslt-transform >/dev/null 2>&1 || true
rm -f "$UNIT"
systemctl daemon-reload

echo "==> reverting nginx"
rm -f "$NGINX_INCLUDE"
nginx -t
systemctl reload nginx

echo "==> removing files"
rm -rf "$OPT_DIR" "$WEB_DIR" "$STATE_DIR"

echo "Done. Portal is back to stock behaviour."
echo "Browsers that still have native XSLT will work as before."
echo "Chromium without XSLT will show the original error again."
