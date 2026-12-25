/*
 * 'unload' shim for ONLYOFFICE Workspace.
 *
 * Chromium disabled the 'unload' event (deprecated since 117, blocked by
 * Permissions Policy in 2026). The portal still registers handlers for it to
 * release document locks and close sockets when a tab goes away, so every page
 * logs:
 *
 *     [Violation] Permissions policy violation: unload is not allowed in this document.
 *
 * and the cleanup silently never runs.
 *
 * This maps 'unload' onto 'pagehide', which is the supported replacement and
 * fires in the same situations (navigation, tab close, reload). Handlers are
 * skipped when the page goes into bfcache (event.persisted), because there the
 * page is kept alive and will be restored instead of torn down.
 */
(function () {
    if (typeof window === 'undefined') return;
    if (window.__unloadShimInstalled) return;
    window.__unloadShimInstalled = true;

    var proto = window.EventTarget && window.EventTarget.prototype;
    if (!proto || !proto.addEventListener) return;

    var origAdd = proto.addEventListener;
    var origRemove = proto.removeEventListener;
    var wrapped = new WeakMap();   // listener -> pagehide wrapper

    function wrap(listener) {
        var fired = false;
        return function (event) {
            // bfcache: the page is not being destroyed, keep its state
            if (event && event.persisted) return;
            if (fired) return;
            fired = true;
            if (typeof listener === 'function') {
                try {
                    listener.call(this, event);
                } catch (e) {
                    if (window.console) console.error('[unload-shim] handler failed', e);
                }
            } else if (listener && typeof listener.handleEvent === 'function') {
                try {
                    listener.handleEvent(event);
                } catch (e) {
                    if (window.console) console.error('[unload-shim] handler failed', e);
                }
            }
        };
    }

    proto.addEventListener = function (type, listener, options) {
        if (type === 'unload' && listener) {
            var w = wrapped.get(listener);
            if (!w) {
                w = wrap(listener);
                wrapped.set(listener, w);
            }
            // Do not forward to 'unload': that is what triggers the violation.
            return origAdd.call(this, 'pagehide', w, options);
        }
        return origAdd.apply(this, arguments);
    };

    proto.removeEventListener = function (type, listener, options) {
        if (type === 'unload' && listener && wrapped.has(listener)) {
            return origRemove.call(this, 'pagehide', wrapped.get(listener), options);
        }
        return origRemove.apply(this, arguments);
    };

    // window.onunload = fn
    var existingOnUnload = window.onunload;
    var current = existingOnUnload;
    var currentWrapper = null;
    try {
        // Drop the native unload handler: otherwise it stays registered,
        // keeps triggering the Permissions-Policy violation, and never
        // reaches pagehide.
        window.onunload = null;

        function setOnUnload(fn) {
            if (currentWrapper) {
                origRemove.call(window, 'pagehide', currentWrapper);
                currentWrapper = null;
            }
            current = typeof fn === 'function' ? fn : null;
            if (current) {
                currentWrapper = wrap(current);
                origAdd.call(window, 'pagehide', currentWrapper);
            }
        }

        Object.defineProperty(window, 'onunload', {
            configurable: true,
            get: function () { return current; },
            set: setOnUnload
        });

        // The Files module assigns winEditor.onunload from the parent window
        // before the child page has loaded this shim. Redirect that pre-existing
        // handler too.
        if (typeof current === 'function') {
            currentWrapper = wrap(current);
            origAdd.call(window, 'pagehide', currentWrapper);
        }
    } catch (e) {
        // Restore the original property handler if defining the accessor failed.
        try {
            if (typeof existingOnUnload === 'function') {
                window.onunload = existingOnUnload;
            }
        } catch (e2) { /* non-fatal */ }
    }
})();
