import { canonicalWorkspacePath } from "./workspace-files";

// Top-realm hardening precedes every author script. Child browsing contexts and actual OS permissions still require native acceptance.
export const HTML_PREVIEW_CSP = [
    "default-src 'none'",
    "img-src data:",
    "media-src data:",
    "font-src data:",
    "style-src 'unsafe-inline' data:",
    "script-src 'unsafe-inline' data:",
    "worker-src 'none'",
    "connect-src 'none'",
    "form-action 'none'",
    "base-uri 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    // Engines may ignore this directive; the first script strips the top-realm constructors.
    "webrtc 'block'",
].join('; ');
const CSP_META = `<meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}">`;
const DEVICE_SURFACE_GUARD = '<script>(function(){'
    + 'var freeze=function(o,k){try{Object.defineProperty(o,k,'
    + '{value:undefined,writable:false,configurable:false});}catch(e){}};'
    + 'var both=function(k){freeze(navigator,k);'
    + 'try{freeze(Navigator.prototype,k);}catch(e){}};'
    + 'try{'
    + "['mediaDevices','getUserMedia','webkitGetUserMedia','mozGetUserMedia']"
    + '.forEach(both);'
    + "['RTCPeerConnection','webkitRTCPeerConnection','RTCDataChannel']"
    + '.forEach(function(k){freeze(window,k);});'
    + "if(typeof MediaDevices!=='undefined'&&MediaDevices.prototype)"
    + "{freeze(MediaDevices.prototype,'getUserMedia');}"
    + "['HTMLIFrameElement','HTMLFrameElement','HTMLObjectElement','HTMLEmbedElement']"
    + '.forEach(function(n){try{var C=window[n];if(C&&C.prototype){'
    + "['contentWindow','contentDocument'].forEach(function(k){"
    + 'try{Object.defineProperty(C.prototype,k,'
    + '{get:function(){return null;},configurable:false});}catch(e){}});'
    + '}}catch(e){}});'
    + '}catch(e){}})();</scr' + 'ipt>';
const CSP_PROLOG = `<!doctype html>${CSP_META}${DEVICE_SURFACE_GUARD}`;
// Only the per-preview loopback origin can supply additional files. Neither the
// node address nor a Workspace credential is visible to the document.
export const HTML_SNAPSHOT_CSP = HTML_PREVIEW_CSP
    .replace(/(img|media|font|style|script)-src /gu, "$1-src 'self' ")
    .replace("connect-src 'none'", "connect-src 'self'");
export const HTML_SNAPSHOT_PROLOG = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${HTML_SNAPSHOT_CSP}">${DEVICE_SURFACE_GUARD}`;
export function withHtmlPreviewCsp(html: string): string {
    // A decoded transport BOM or leading XML declaration must not precede our doctype in string-based HTML loaders.
    const body = (html.charCodeAt(0) === 0xfeff ? html.slice(1) : html).replace(/^\s*<\?xml\b[\s\S]*?\?>\s*/iu, "");
    return `${CSP_PROLOG}${body}`;
}

export function allowMobileHtmlNavigation(url: string, documentSettled: boolean): boolean {
    if (/^about:blank#/i.test(url)) return true;
    return !documentSettled && (url === '' || url === 'about:blank');
}

export function isMobileHtmlDocumentPath(path: string): boolean {
    try {
        return path.length <= 4096 && canonicalWorkspacePath(path) === path && /\.(?:html?|xhtml)$/iu.test(path);
    } catch { return false; }
}
/** Only a native address-field submission starts a website visit. */
export function mobileHtmlWebsiteAddress(input: string): string | undefined {
    const value = input.trim();
    if (!value || value.length > 4096 || /[\s\\\u0000-\u001f\u007f]/u.test(value)) return undefined;
    const hostWithPort = /^(?:localhost|[^/?#:@]+\.[^/?#:@]+|\[[\da-f:]+\]):\d+(?:[/?#]|$)/iu.test(value);
    const explicitScheme = !hostWithPort && /^[a-z][a-z\d+.-]*:/iu.test(value);
    try {
        if (explicitScheme && !/^https?:\/\//iu.test(value)) return undefined;
        const url = new URL(explicitScheme ? value : `https://${value}`);
        if (!url.hostname || url.username || url.password) return undefined;
        if (!explicitScheme && !url.hostname.includes(".") && url.hostname !== "localhost" && !hostWithPort) return undefined;
        return url.href;
    } catch { return undefined; }
}

export function allowMobileHtmlWebsiteNavigation(url: string): boolean {
    return /^https?:\/\//iu.test(url) && mobileHtmlWebsiteAddress(url) !== undefined;
}

export function mobileFileHtmlComplete(preview: { readonly text: string; readonly byteSize: bigint; readonly startByte: bigint; readonly endByte: bigint; readonly truncated: boolean }): boolean {
    return !preview.truncated && preview.startByte === 0n && preview.endByte === preview.byteSize
        && preview.byteSize <= 2_097_152n && BigInt(new TextEncoder().encode(preview.text).byteLength) === preview.byteSize;
}
