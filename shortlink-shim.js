/*
 * Short share-link memory for ONLYOFFICE Workspace.
 *
 * "Сократить ссылку" is a one-shot action: the dialog never stores the choice,
 * so after closing it the link is rebuilt from the file or folder again and
 * copying hands out the long form. The short code itself still exists
 * server-side in the portal's `short_links` table.
 *
 * The shim asks the companion service about a specific link (one small lookup
 * per link, cached in the page) and swaps long links for their short twins in
 * JSON responses before the portal reads them. The UI decides whether to show
 * "Сокращенная" by looking at the link value, so rewriting the data makes
 * label, link field and clipboard all agree.
 *
 * Only per-link lookups are exposed over HTTP: the full table of short links is
 * never handed to a browser, and a lookup needs the long URL (which already
 * contains the share token) to return anything.
 *
 * Hooked at the XMLHttpRequest level because the portal does not consistently
 * use jQuery's data converters. If anything fails the dialog behaves as before.
 */
(function () {
    if (typeof window === 'undefined') return;
    if (window.__shortLinkShim) return;
    window.__shortLinkShim = true;

    var ENDPOINT = '/xslt-polyfill/short-link';
    var POSITIVE_TTL = 10 * 60 * 1000;
    var NEGATIVE_TTL = 1 * 1000;
    var cache = Object.create(null); // key -> {short, ts}

    function decodeChunk(chunk) {
        var s = chunk.replace(/-/g, '+').replace(/_/g, '/');
        while (s.length % 4) s += '=';
        try {
            return atob(s);
        } catch (e) {
            return null;
        }
    }

    function decodeDoc(doc) {
        var txt = decodeChunk(doc);
        if (txt) return txt;
        // Old links may carry one stray trailing character in the doc param.
        if (doc.length > 1) return decodeChunk(doc.slice(0, -1));
        return null;
    }

    // Mirrors key_from_url() in service.py. Two shapes: a normal share link
    // carries {"entry","link"}, a "quick external link" only the entry id.
    // Files use doc=; folders use share= plus a #<folderId> fragment.
    function keyFromUrl(url) {
        if (!url || typeof url !== 'string' || url.indexOf('/sh/') !== -1) return null;
        var m = /[?&](?:doc|share)=([^&#]+)/.exec(url);
        if (!m) return null;
        var txt = decodeDoc(m[1]);
        if (!txt) return null;
        var start = txt.indexOf('{');
        var end = txt.lastIndexOf('}');
        if (start >= 0 && end > start) {
            try {
                var payload = JSON.parse(txt.slice(start, end + 1).replace(/\\"/g, '"'));
                if (payload && payload.entry && payload.link) {
                    return payload.entry + '|' + payload.link;
                }
            } catch (e) { /* fall through */ }
        }
        var quoted = /"([^"]+)"/.exec(txt);
        if (quoted) return 'quick|' + quoted[1];
        return null;
    }

    // Synchronous lookup with a small per-page cache: the caller expects the
    // answer right now, and the request stays on localhost.
    function shortFor(url) {
        var key = keyFromUrl(url);
        if (!key) return null;
        var now = Date.now();
        var hit = cache[key];
        if (hit) {
            if (hit.short) return hit.short;
            if (now - hit.ts < NEGATIVE_TTL) return null;
        }
        var result = null;
        try {
            var xhr = new XMLHttpRequest();
            xhr.open('GET', ENDPOINT + '?url=' + encodeURIComponent(url), false);
            xhr.send(null);
            if (xhr.status === 200) {
                var text = (xhr.responseText || '').trim();
                if (text.indexOf('/sh/') !== -1) result = text;
            }
        } catch (e) { /* treat as "not shortened" */ }
        cache[key] = { short: result, ts: now };
        return result;
    }

    function rewrite(obj, depth) {
        if (!obj || typeof obj !== 'object' || (depth || 0) > 12) return false;
        var changed = false;
        for (var key in obj) {
            if (!Object.prototype.hasOwnProperty.call(obj, key)) continue;
            var value = obj[key];
            if (typeof value === 'string') {
                var normalized = value.indexOf('\\/') !== -1 ? value.replace(/\\\//g, '/') : value;
                if ((normalized.indexOf('doc=') !== -1 || normalized.indexOf('share=') !== -1)
                    && normalized.indexOf('/sh/') === -1) {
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

    function transformText(text) {
        if (typeof text !== 'string') return text;
        if (text.indexOf('doc=') === -1 && text.indexOf('share=') === -1
            && text.indexOf('/Products/Files/') === -1) return text;
        var trimmed = text.replace(/^\s+/, '');
        if (trimmed.charAt(0) !== '{' && trimmed.charAt(0) !== '[') return text;
        try {
            var parsed = JSON.parse(text);
            if (!rewrite(parsed)) return text;
            return JSON.stringify(parsed);
        } catch (e) {
            return text;
        }
    }

    // --- XHR-level interception -------------------------------------------
    // Replace the getters on the prototype: the portal's transport creates
    // plain XHR objects and reads responseText/response directly, so an
    // own-property override on the instance is not guaranteed to be consulted.
    (function patchXhr() {
        var proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
        if (!proto) return;
        var desc = Object.getOwnPropertyDescriptor(proto, 'responseText');
        if (desc && desc.get) {
            try {
                Object.defineProperty(proto, 'responseText', {
                    configurable: true,
                    get: function () {
                        var text = desc.get.call(this);
                        if (this.readyState !== 4 || typeof text !== 'string') return text;
                        return transformText(text);
                    }
                });
            } catch (e) { /* leave the native getter in place */ }
        }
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
        } catch (e) { /* ignore */ }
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
        } catch (e) { /* ignore */ }
    })();

    // A freshly shortened link must not be answered from the negative cache.
    document.addEventListener('click', function (event) {
        var el = event.target;
        while (el && el !== document) {
            if (el.classList && el.classList.contains('link-action-short')) {
                cache = Object.create(null);
                return;
            }
            el = el.parentNode;
        }
    }, true);
})();
