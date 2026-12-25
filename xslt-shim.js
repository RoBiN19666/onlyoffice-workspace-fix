/*
 * XSLTProcessor polyfill for ONLYOFFICE Workspace 12.9
 *
 * Chrome removed the native XSLTProcessor (Nov 2026). The Files module calls
 * `new XSLTProcessor()` and the document list dies with:
 *     Can't translate xml : ReferenceError: XSLTProcessor is not defined
 *
 * This shim restores the API. Transformation itself runs server-side through
 * /xslt-polyfill/transform (libxslt, the reference XSLT implementation), so the
 * result is identical to what the browser used to produce natively.
 *
 * A synchronous XHR is used on purpose: the portal's caller expects the
 * fragment synchronously. The request stays on localhost behind nginx and
 * takes a few milliseconds.
 */
(function () {
    if (typeof window === 'undefined') return;

    // A constructor may exist but be disabled (Chrome 144 can throw
    // "Failed to construct 'XSLTProcessor': XSLT is disabled"). Probe a tiny
    // transformation instead of trusting mere presence.
    function nativeXslWorks() {
        try {
            if (!window.XSLTProcessor) return false;
            var processor = new window.XSLTProcessor();
            if (typeof processor.importStylesheet !== 'function' ||
                typeof processor.transformToFragment !== 'function') return false;
            var xsl = new DOMParser().parseFromString(
                '<xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform">' +
                '<xsl:template match="/"><ok/></xsl:template></xsl:stylesheet>',
                'text/xml');
            var source = new DOMParser().parseFromString('<root/>', 'text/xml');
            processor.importStylesheet(xsl);
            var fragment = processor.transformToFragment(source, document);
            return !!(fragment && fragment.firstChild);
        } catch (e) {
            return false;
        }
    }

    if (nativeXslWorks()) return;

    var ENDPOINT = '/xslt-polyfill/transform';

    function serialize(node) {
        return new XMLSerializer().serializeToString(node);
    }

    function transform(source, stylesheet) {
        var xhr = new XMLHttpRequest();
        xhr.open('POST', ENDPOINT, false); // synchronous by design
        var body = serialize(source);
        if (stylesheet) {
            // Send the stylesheet the portal gave us. It is already localized to
            // the current user's language, so the server needs no copy of its
            // own and installation has no manual step.
            xhr.setRequestHeader('Content-Type', 'application/json; charset=utf-8');
            body = JSON.stringify({ xsl: stylesheet, xml: body });
        } else {
            xhr.setRequestHeader('Content-Type', 'text/xml; charset=utf-8');
        }
        try {
            xhr.send(body);
        } catch (e) {
            throw new Error('transform request failed: ' + e);
        }
        if (xhr.status !== 200) {
            throw new Error('transform failed: HTTP ' + xhr.status + ' ' + (xhr.responseText || ''));
        }
        return xhr.responseText;
    }

    var VOID_TAGS = /^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i;

    /**
     * The stylesheet emits XML-flavoured HTML: empty <div/>, <span/>, <a/> and
     * custom <resource/> placeholders use self-closing syntax. HTML parsers do
     * not self-close unknown/ordinary elements, so a naive parse nests the rest
     * of the row inside them and all titles disappear. Expand them to open+close
     * pairs first, keeping real void elements untouched.
     */
    function expandSelfClosing(html) {
        return html.replace(/<([a-zA-Z][\w-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)\/>/g, function (match, name, attrs) {
            if (VOID_TAGS.test(name)) return match;
            return '<' + name + attrs + '></' + name + '>';
        });
    }

    function toFragment(html, ownerDocument) {
        // The portal mixes li/div/input, so HTML parsing is the right model
        var parsed = new DOMParser().parseFromString(expandSelfClosing(html), 'text/html');
        var fragment = ownerDocument.createDocumentFragment();
        var nodes = parsed.body ? parsed.body.childNodes : [];
        for (var i = 0; i < nodes.length; i++) {
            fragment.appendChild(ownerDocument.importNode(nodes[i], true));
        }
        return fragment;
    }

    function XSLTProcessor() {
        this._stylesheet = null;
        this._params = {};
    }

    XSLTProcessor.prototype.importStylesheet = function (doc) {
        // The portal passes the combined, already-localized collection.xsl.
        // We forward it to the service with each transform, so no stylesheet
        // copy has to be placed on the server.
        try {
            this._stylesheet = serialize(doc);
        } catch (e) {
            this._stylesheet = null;
        }
    };

    XSLTProcessor.prototype.setParameter = function (ns, name, value) {
        this._params[(ns || '') + '|' + name] = value;
    };

    XSLTProcessor.prototype.getParameter = function (ns, name) {
        return this._params[(ns || '') + '|' + name];
    };

    XSLTProcessor.prototype.removeParameter = function (ns, name) {
        delete this._params[(ns || '') + '|' + name];
    };

    XSLTProcessor.prototype.reset = function () {
        this._params = {};
    };

    XSLTProcessor.prototype.transformToFragment = function (source, ownerDocument) {
        var html;
        try {
            html = transform(source, this._stylesheet);
        } catch (e) {
            throw new Error("Can't translate xml : " + e.message);
        }
        return toFragment(html, ownerDocument);
    };

    XSLTProcessor.prototype.transformToDocument = function (source) {
        var html;
        try {
            html = transform(source, this._stylesheet);
        } catch (e) {
            throw new Error("Can't translate xml : " + e.message);
        }
        return new DOMParser().parseFromString('<div>' + expandSelfClosing(html) + '</div>', 'text/html');
    };

    window.XSLTProcessor = XSLTProcessor;
})();
