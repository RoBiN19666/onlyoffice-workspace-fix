/*
 * Persistent mode theme for ONLYOFFICE Workspace.
 *
 * The portal follows prefers-color-scheme but writes the resolved value to a
 * session-only `mode_theme_key` cookie. After the browser is restarted the
 * server renders the light theme again until the page sets the cookie and
 * reloads. Extend that cookie to one year and mirror the effective mode in
 * localStorage.
 */
(function () {
    if (typeof document === 'undefined') return;
    var COOKIE = 'mode_theme_key';
    var STORE = 'onlyoffice_mode_theme';
    var MAX_AGE = 60 * 60 * 24 * 365;
    var proto = window.Document && window.Document.prototype;
    if (!proto) return;
    var desc = Object.getOwnPropertyDescriptor(proto, 'cookie');
    if (!desc || typeof desc.get !== 'function' || typeof desc.set !== 'function') return;

    function readStored() {
        try {
            var v = window.localStorage.getItem(STORE);
            return v === 'light' || v === 'dark' ? v : null;
        } catch (e) {
            return null;
        }
    }

    function writeStored(value) {
        try {
            window.localStorage.setItem(STORE, value);
        } catch (e) {
            /* localStorage unavailable (private mode) */
        }
    }

    function cookieValue() {
        var m = new RegExp('(?:^|;\\s*)' + COOKIE + '=([^;]*)').exec(document.cookie || '');
        return m ? m[1] : '';
    }

    function setCookie(value) {
        desc.set.call(document,
            COOKIE + '=' + value + '; path=/; max-age=' + MAX_AGE + '; SameSite=Lax');
    }

    function preferred() {
        try {
            return window.matchMedia &&
                window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
        } catch (e) {
            return 'light';
        }
    }

    function effectiveMode() {
        var master = window.ASC && window.ASC.Resources && window.ASC.Resources.Master;
        var settings = master && master.ModeThemeSettings;
        if (settings && typeof settings.AutoDetect !== 'undefined') {
            if (settings.AutoDetect) {
                return preferred();
            }
            var name = settings.ModeThemeName;
            return (name === 1 || name === 'dark') ? 'dark' : 'light';
        }
        return preferred();
    }

    function remember() {
        writeStored(effectiveMode());
    }

    try {
        Object.defineProperty(proto, 'cookie', {
            configurable: true,
            enumerable: desc.enumerable,
            get: desc.get,
            set: function (value) {
                if (typeof value === 'string' && /^\s*mode_theme_key=/.test(value)) {
                    if (!/(?:^|;\s*)(?:max-age|expires)=/i.test(value)) {
                        value += '; max-age=' + MAX_AGE;
                    }
                    if (!/(?:^|;\s*)samesite=/i.test(value)) {
                        value += '; SameSite=Lax';
                    }
                    desc.set.call(this, value);
                    var m = new RegExp('(?:^|;\\s*)' + COOKIE + '=([^;]*)').exec(value);
                    if (m && (m[1] === 'light' || m[1] === 'dark')) {
                        writeStored(m[1]);
                    }
                    return;
                }
                desc.set.call(this, value);
            }
        });
    } catch (e) {
        return;
    }

    // If cookies were cleared but localStorage survived, restore the last mode
    // for the next request. The portal's own script will update it on the page.
    try {
        var stored = readStored();
        if (stored && !cookieValue()) {
            setCookie(stored);
        }
    } catch (e) {
        /* ignore */
    }

    // Record the effective choice (system theme or a manual Light/Dark choice).
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', remember);
    } else {
        remember();
    }
    window.addEventListener('load', remember);
})();
