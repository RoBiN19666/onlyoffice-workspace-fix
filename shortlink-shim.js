/*
 * Short share-link memory for ONLYOFFICE Workspace.
 *
 * "РЎРѕРєСЂР°С‚РёС‚СЊ СЃСЃС‹Р»РєСѓ" is a one-shot action: the dialog never stores the choice,
 * so after closing it the link is rebuilt from the file again and copying hands
 * out the long form. The short code itself still exists server-side in the
 * portal's `short_links` table.
 *
 * This shim reuses that table. It downloads a map (entry + link id -> short
 * URL) from the companion service and swaps long links for their short twins in
 * JSON responses, before any portal code reads them. The UI decides whether to
 * show "РЎРѕРєСЂР°С‰РµРЅРЅР°СЏ" by looking at the link value, so rewriting the data makes
 * label, link field and clipboard all agree.
 *
 * Hooked at the XMLHttpRequest level because the portal does not consistently
 * use jQuery's data converters. If anything fails the dialog behaves as before.
 */
(function () {
    if (typeof window === 'undefined') return;
    if (window.__shortLinkShim) return;
    window.__shortLinkShim = true;

    var ENDPOINT = '/xslt-polyfill/short-links';
    var REFRESH_MS = 10 * 60 * 1000;
    var map = Object.create(null);

    function decodeChunk(chunk) {
        var s = chunk.replace(/-/g, '+').replace(/_/g, '/');
        while (s.length % 4) s += '=';
        try {
            return atob(s);
        } catch (e) {
            return null;
        }
    }

    // Mirrors key_from_url() in service.py: pull entry and link id out of the
    // base64 payload embedded in the share URL.
    function extractKey(doc) {
        var txt = decodeChunk(doc);
        if (!txt) return null;
        var start = txt.indexOf('{');
        var end = txt.lastIndexOf('}');
        if (start < 0 || end <= start) return null;
        try {
            var payload = JSON.parse(txt.slice(start, end + 1).replace(/\\"/g, '"'));
            if (payload && payload.entry && payload.link) {
                return payload.entry + '|' + payload.link;
            }
        } catch (e) { /* not this chunk */ }
        return null;
    }

    function keyFromUrl(url) {
        if (!url || typeof url !== 'string' || url.indexOf('/sh/') !== -1) return null;
        var m = /[?&]doc=([^&]+)/.exec(url);
        if (!m) return null;
        var doc = m[1];
        var direct = extractKey(doc);
        if (direct) return direct;
        // Older links pack the payload as <hash>_<base64 json>.
        for (var i = 0; i < doc.length; i++) {
            if (doc.charAt(i) !== '_') continue;
            var key = extractKey(doc.slice(i + 1));
            if (key) return key;
        }
        return null;
    }

    function shortFor(url) {
        var key = keyFromUrl(url);
        return key ? (map[key] || null) : null;
    }

    function loadMap(force) {
        var xhr = new XMLHttpRequest();
        xhr.open('GET', ENDPOINT + (force ? '?force=1' : ''), true);
        xhr.onload = function () {
            if (xhr.status !== 200) return;
            try {
                map = JSON.parse(xhr.responseText) || {};
            } catch (e) { /* keep the old map */ }
        };
        xhr.onerror = function () { /* silent: stock behaviour remains */ };
        xhr.send(null);
    }

    function rewrite(obj, depth) {
        if (!obj || typeof obj !== 'object' || (depth || 0) > 12) return false;
        var changed = false;
        for (var key in obj) {
            if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
            var value = obj[key];
            if (typeof value === 'string') {
                var normalized = value.indexOf('\\/') !== -1 ? value.replace(/\\\//g, '/') : value;
                if (normalized.indexOf('doc=') !== -1 && normalized.indexOf('/sh/') === -1) {
                    var shortUrl = shortFor(normalized);
                    if (shortUrl) {
                        obj[key] = shortUrl;
                        changed = true;
                    }
                }
            } else if (value && typeof value === 'object') {
                if (rewrite(value, (depth || 0) + 1)) changed = true;
            }
        }
        return changed;
    }

    var lastSync = 0;

    // The map may be stale (a link was shortened a moment ago, or the server
    // cache was older than the change). Rather than depend on timers, refresh
    // synchronously when a payload carries a link we cannot resolve yet.
    function refreshNow() {
        var now = Date.now();
        if (now - lastSync < 2000) return;
        lastSync = now;
        try {
            var xhr = new XMLHttpRequest();
            xhr.open('GET', ENDPOINT + '?force=1', false);
            xhr.send(null);
            if (xhr.status === 200) {
                var fresh = JSON.parse(xhr.responseText) || {};
                if (fresh) map = fresh;
            }
        } catch (e) { /* keep the old map */ }
    }

    function transformText(text) {
        if (typeof text !== 'string') return text;
        if (text.indexOf('doc=') === -1 && text.indexOf('/Products/Files/') === -1) return text;
        var trimmed = text.replace(/^\s+/, '');
        if (trimmed.charAt(0) !== '{' && trimmed.charAt(0) !== '[') return text;
        try {
            var parsed = JSON.parse(text);
            var changed = rewrite(parsed);
            if (!changed) {
                refreshNow();
                changed = rewrite(parsed);
            }
            return changed ? JSON.stringify(parsed) : text;
        } catch (e) {
            return text;
        }
    }

    // --- XHR-level interception -------------------------------------------
    // Replace the getter on the prototype: the portal's transport creates
    // plain XHR objects and reads responseText directly, so an own-property
    // override on the instance is not guaranteed to be consulted.
    (function patchXhr() {
        var proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
        if (!proto) return;
        var desc = Object.getOwnPropertyDescriptor(proto, 'responseText');
        if (!desc || !desc.get) {
            return;
        }
        try {
            Object.defineProperty(proto, 'responseText', {
                configurable: true,
                get: function () {
                    var text = desc.get.call(this);
                    if (this.readyState !== 4 || typeof text !== 'string') return text;
                    return transformText(text);
                }
            });
        } catch (e) {
        }
        // Some transports read xhr.response instead of responseText.
        try {
            var descResponse = Object.getOwnPropertyDescriptor(proto, 'response');
            if (descResponse && descResponse.get) {
                Object.defineProperty(proto, 'response', {
                    configurable: true,
                    get: function () {
                        var value = descResponse.get.call(this);
                        if (this.readyState !== 4) return value;
                        if (typeof value === 'string') return transformText(value);
                        if (value && typeof value === 'object') {
                            try { rewrite(value); } catch (e) { /* ignore */ }
                        }
                        return value;
                    }
                });
            }
        } catch (e) {
        }
        // jQuery exposes parsed JSON as xhr.responseJSON when responseType is json.
        try {
            var descJson = Object.getOwnPropertyDescriptor(proto, 'responseJSON');
            if (descJson && descJson.get) {
                Object.defineProperty(proto, 'responseJSON', {
                    configurable: true,
                    get: function () {
                        var value = descJson.get.call(this);
                        if (value && typeof value === 'object') {
                            try { rewrite(value); } catch (e) { /* ignore */ }
                        }
                        return value;
                    }
                });
            }
        } catch (e) {
        }
    })();

    loadMap();
    window.setInterval(loadMap, REFRESH_MS);

    // A freshly shortened link must reach the map before the dialog is reopened.
    // The server caches the index, so ask for a forced rebuild and retry.
    document.addEventListener('click', function (event) {
        var el = event.target;
        while (el && el !== document) {
            if (el.classList && el.classList.contains('link-action-short')) {
                window.setTimeout(function () { loadMap(true); }, 2000);
                window.setTimeout(function () { loadMap(true); }, 6000);
                return;
            }
            el = el.parentNode;
        }
    }, true);
})();

