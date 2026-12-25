#!/usr/bin/env bash
#
# XSLTProcessor polyfill for ONLYOFFICE Workspace 12.9.0.
# Installs a server-side libxslt transform service and injects a browser shim.
# ONLYOFFICE 12.9.1 fixed this issue upstream; do not install this layer there.
#
set -euo pipefail

TPL_SRC="/var/www/onlyoffice/WebStudio/Products/Files/Templates"
OPT_DIR="/opt/xslt-service"
STATE_DIR="/var/lib/xslt-service"
WEB_DIR="/var/www/onlyoffice/xslt-polyfill"
NGINX_INCLUDE="/etc/nginx/includes/onlyoffice-communityserver-99-polyfill.conf"
UNIT="/etc/systemd/system/xslt-transform.service"
SERVICE_USER="www-data"
SERVICE_PORT="5099"

die() { echo "error: $*" >&2; exit 1; }
[ "$(id -u)" -eq 0 ] || die "run as root (sudo ./install.sh)"
[ -d "$TPL_SRC" ] || die "templates not found: $TPL_SRC"
command -v python3 >/dev/null || die "python3 is required"
python3 -c "import sys; sys.exit(0 if sys.version_info >= (3, 7) else 1)" || die "python3 >= 3.7 is required"
python3 -c "import lxml" 2>/dev/null || die "python3-lxml is required: apt-get install -y python3-lxml"
command -v mysql >/dev/null || die "mysql client is required: apt-get install -y mysql-client"
command -v curl >/dev/null || die "curl is required for the service health check: apt-get install -y curl"
nginx -V 2>&1 | grep -q -- "--with-http_sub_module" || die "nginx is built without http_sub_module"
nginx -V 2>&1 | grep -q -- "--with-http_auth_request_module" || die "nginx is built without http_auth_request_module (needed to protect /transform)"
# The fix relies on the portal's own XSLT pipeline; sanity-check that it is there.
FILES_TPL="/var/www/onlyoffice/WebStudio/Products/Files/js/templatemanager.js"
if [ -f "$FILES_TPL" ] && grep -q 'XPathEvaluator' "$FILES_TPL"; then
  die "ONLYOFFICE 12.9.1+ already fixes XSLT; this layer is for 12.9.0 only. Use the combined onlyoffice-workspace overlay instead."
fi
grep -rqa "XSLTProcessor" /var/www/onlyoffice/Data/bundle/files/javascript/ 2>/dev/null \
  || die "Files module bundle not found or has no XSLTProcessor (unexpected ONLYOFFICE version?)"

echo "==> installing python service"
install -d -m 755 "$OPT_DIR" "$WEB_DIR"
install -d -m 750 -o "$SERVICE_USER" -g "$SERVICE_USER" "$STATE_DIR"

# Vendor templates are copied from the portal itself (not redistributed in git)
# and stripped of the <register/> directive, which libxslt rejects.
for f in "$TPL_SRC"/*.xsl; do
  sed '/<register /d' "$f" > "$OPT_DIR/$(basename "$f")"
done
chmod 644 "$OPT_DIR"/*.xsl

install -m 644 "$(dirname "$0")/service.py" "$OPT_DIR/service.py"
install -m 644 "$(dirname "$0")/xslt-shim.js" "$WEB_DIR/xslt-shim.js"
install -m 644 "$(dirname "$0")/unload-shim.js" "$WEB_DIR/unload-shim.js"
install -m 644 "$(dirname "$0")/shortlink-shim.js" "$WEB_DIR/shortlink-shim.js"
install -m 644 "$(dirname "$0")/theme-shim.js" "$WEB_DIR/theme-shim.js"
# A UTF-8 BOM (Windows editors add one) makes nginx reject the config and can
# confuse other parsers, so drop it from everything we install.
for f in "$OPT_DIR/service.py" "$WEB_DIR"/*.js; do
  sed -i '1s/^\xEF\xBB\xBF//' "$f"
done

# DB credentials for the short-link index. Parsed from the portal's own
# connection string so we never ask the admin to retype them.
DB_CONF_SRC="/var/www/onlyoffice/WebStudio/web.connections.config"
if [ -f "$DB_CONF_SRC" ]; then
  echo "==> reading portal database credentials"
  python3 - "$DB_CONF_SRC" "$OPT_DIR/db.json" <<'PY'
import json, re, sys
raw = open(sys.argv[1], encoding="utf-8", errors="ignore").read()
m = re.search(r'connectionString="([^"]+)"', raw)
if not m:
    raise SystemExit("connectionString not found")
parts = dict(kv.split("=", 1) for kv in m.group(1).split(";") if "=" in kv)
json.dump({
    "host": parts.get("Server", "127.0.0.1"),
    "user": parts.get("User ID", "root"),
    "password": parts.get("Password", ""),
    "database": parts.get("Database", "onlyoffice"),
}, open(sys.argv[2], "w"))
PY
  chown root:"$SERVICE_USER" "$OPT_DIR/db.json"
  chmod 640 "$OPT_DIR/db.json"
else
  echo "warning: $DB_CONF_SRC not found; short-link shim will run without the map" >&2
fi

echo "==> installing systemd unit"
install -m 644 "$(dirname "$0")/systemd/xslt-transform.service" "$UNIT"
sed -i '1s/^\xEF\xBB\xBF//' "$UNIT"
sed -i "s/__PORT__/$SERVICE_PORT/" "$UNIT"
systemctl daemon-reload
systemctl enable xslt-transform >/dev/null 2>&1 || true
systemctl restart xslt-transform

echo "==> configuring nginx"
install -m 644 "$(dirname "$0")/nginx/onlyoffice-polyfill.conf" "$NGINX_INCLUDE"
sed -i '1s/^\xEF\xBB\xBF//' "$NGINX_INCLUDE"
nginx -t
systemctl reload nginx

sleep 1
health="$(curl -sS -m 5 "http://127.0.0.1:$SERVICE_PORT/health" || true)"
[ "$health" = "ok" ] || die "service did not come up (health='$health')"

cat <<EOF

Installed.

No further steps: the browser shim sends the portal's own localized stylesheet
with every transform, so there is nothing to fetch or configure by hand.

Just reload the portal with Ctrl+F5.

Rollback: sudo ./uninstall.sh
EOF
