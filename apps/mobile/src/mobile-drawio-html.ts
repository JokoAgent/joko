import { mobileDiagramReceiver } from "./mobile-paged-diagram";
import { mobileMarkdownScriptValue, type MobileMarkdownColors } from "./mobile-markdown-rich-html";

export interface MobileDrawioRuntime {
  readonly script: string;
}

export const MOBILE_DRAWIO_MAX_SOURCE_CHARS = 2_000_000;

export function buildMobileDrawioHtml(input: {
  readonly instanceId: string;
  readonly xml: string;
  readonly paged?: boolean;
  readonly colors: MobileMarkdownColors;
  readonly themePreference?: "system" | "light" | "dark";
}, runtime: MobileDrawioRuntime): string {
  const { background, surface, ink, muted, accent, border, negative } = input.colors;
  if (!/^[A-Za-z0-9._:-]{1,160}$/u.test(input.instanceId)
    || (input.paged ? input.xml.length !== 0 : input.xml.length === 0)
    || input.xml.length > MOBILE_DRAWIO_MAX_SOURCE_CHARS
    || [background, surface, ink, muted, accent, border, negative].some((color) => !/^#[0-9a-f]{3,8}$/iu.test(color))) {
    throw new Error("The draw.io preview surface is invalid.");
  }
  const dark = Number.parseInt(surface.slice(1, 3), 16) < 128;
  // Pass dark-mode "auto" only when the user selected System theme; explicit themes stay fixed.
  const colorScheme = input.themePreference === "light" || input.themePreference === "dark"
    ? input.themePreference
    : input.themePreference === "system"
      ? "light dark"
      : dark ? "dark" : "light";
  const darkMode = colorScheme === "light dark" ? "auto" : colorScheme;
  const options = {
    xml: input.xml,
    highlight: accent,
    lightbox: false,
    editable: false,
    nav: true,
    resize: true,
    toolbar: "zoom layers pages",
    "dark-mode": darkMode,
    "check-visible-state": false
  };
  return `<!doctype html><html><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'">
    <style>html,body{margin:0;min-height:100%;background:${surface};color:${ink};color-scheme:${colorScheme}}
    body{box-sizing:border-box;min-height:100vh;display:grid;place-items:center;padding:12px}
    #diagram{width:100%;max-width:100%;min-width:0}</style></head><body>
    <div id="diagram" class="mxgraph"></div><script>
    var instanceId=${mobileMarkdownScriptValue(input.instanceId)};
    var diagramXml=${mobileMarkdownScriptValue(input.xml)};
    var graphOptions=${mobileMarkdownScriptValue(JSON.stringify(options))};
    var settled=false;
    function finish(state){if(settled)return;settled=true;clearTimeout(timer);
      if(window.ReactNativeWebView){window.ReactNativeWebView.postMessage(JSON.stringify({type:'joko-drawio/status',instanceId:instanceId,state:state}));}}
    function blockAnchor(event){if(event.target instanceof Element&&event.target.closest('a[href], a[xlink\\\\:href]')){event.preventDefault();event.stopImmediatePropagation();}}
    ['click','auxclick','contextmenu'].forEach(function(type){document.addEventListener(type,blockAnchor,true);});
    window.mxLoadResources=false;window.mxLoadStylesheets=false;
    var timer=setTimeout(function(){finish('error');},15000);
    function draw(viewerRuntime){
      var viewerScript=document.createElement('script');
      viewerScript.textContent=viewerRuntime;
      document.head.appendChild(viewerScript);
      var Graph=window.Graph,GraphViewer=window.GraphViewer,mxStencilRegistry=window.mxStencilRegistry;
      var root=new DOMParser().parseFromString(diagramXml,'application/xml').documentElement;
      var diagram=document.getElementById('diagram');
      if(!Graph||!GraphViewer||!mxStencilRegistry||!diagram||!root||root.localName==='parsererror'){
        throw new Error('Unable to load the diagram viewer.');
      }
      mxStencilRegistry.dynamicLoading=false;
      mxStencilRegistry.allowEval=false;
      Graph.prototype.openLink=function(){return null;};
      window.open=function(){return null;};
      diagram.setAttribute('data-mxgraph',graphOptions);
      GraphViewer.createViewerForElement(diagram,function(viewer){
        if(viewer&&viewer.graph&&typeof viewer.graph.customLinkClicked==='function'){
          var graph=viewer.graph;
          var selectPage=graph.customLinkClicked.bind(graph);
          graph.customLinkClicked=function(link,cell){return Graph.isPageLink&&Graph.isPageLink(link)&&selectPage(link,cell);};
        }
        finish('ready');
      });
    }
    try{
      ${input.paged ? mobileDiagramReceiver(`
        diagramXml=documentText;
        var options=JSON.parse(graphOptions);options.xml=documentText;
        graphOptions=JSON.stringify(options);
        draw(runtimeText);`, 15_000) : `draw(${mobileMarkdownScriptValue(runtime.script)});`}
    }catch(error){finish('error');}
    </script></body></html>`;
}

export function parseMobileDrawioStatus(raw: string, instanceId: string): { readonly state: "ready" | "error" } | undefined {
  if (raw.length > 512) return undefined;
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (!value || typeof value !== "object" || Array.isArray(value)
      || value.type !== "joko-drawio/status" || value.instanceId !== instanceId
      || (value.state !== "ready" && value.state !== "error")) return undefined;
    return { state: value.state };
  } catch {
    return undefined;
  }
}
