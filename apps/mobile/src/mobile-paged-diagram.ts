import type { MobileTextPages } from "./mobile-text-pages";

// Even a string consisting entirely of six-byte JSON escapes stays below a 192 KiB bridge message.
const partSize = 30 * 1_024;
const request = "joko-diagram:part:";

/** Only the trusted renderer receives executable code. Every document part stays a string. */
export function mobileDiagramTransfer(instanceId: string, runtime: string, pages: MobileTextPages) {
  let phase: "runtime" | "document" = "runtime";
  let index = 0, page = 0, offset = 0;
  let complete = false;
  return {
    get complete() { return complete; },
    answer(message: string): string | undefined {
      if (complete || message !== request + instanceId + ":" + index) return;
      const text = phase === "runtime" ? runtime : pages.read(page).text;
      let end = Math.min(text.length, offset + partSize);
      if (end < text.length && /[\uD800-\uDBFF]/u.test(text[end - 1]!)) end--;
      const data = text.slice(offset, end);
      offset = end;
      const kind = phase;
      if (end === text.length) {
        offset = 0;
        if (phase === "runtime") phase = "document";
        else if (++page === pages.count) complete = true;
      }
      const payload = JSON.stringify([instanceId, index++, kind, data, complete])
        .replace(/</gu, "\\u003c").replace(/\u2028/gu, "\\u2028").replace(/\u2029/gu, "\\u2029");
      return "window.jokoDiagramPart && window.jokoDiagramPart(" + payload + ");true;";
    }
  };
}

// Part requests advance only after the current reader accepted the previous part.
// Neither a URL nor a filesystem handle crosses the bridge.
export function mobileDiagramReceiver(render: string, timeout: number): string {
  return `(function(){
    var next=0, scripts=[], parts=[], readingDocument=false;
    function ask(){
      clearTimeout(timer);
      timer=setTimeout(function(){window.jokoDiagramPart=null;finish('error');},${timeout});
      window.ReactNativeWebView.postMessage(${JSON.stringify(request)}+instanceId+':'+next);
    }
    window.jokoDiagramPart=function(packet){
      if(settled||packet[0]!==instanceId||packet[1]!==next)return;
      if(packet[2]==='runtime'&&!readingDocument)scripts.push(packet[3]);
      else if(packet[2]==='document'){readingDocument=true;parts.push(packet[3]);}
      else {finish('error');return;}
      next++;
      if(!packet[4]){ask();return;}
      window.jokoDiagramPart=null;
      try{
        var runtimeText=scripts.join(''),documentText=parts.join('').replace(/^\\uFEFF/,'');
        scripts=[];parts=[];
        if(!documentText||!readingDocument)throw new Error('Empty diagram');
        ${render}
      }catch(error){finish('error');}
    };
    ask();
  })();`;
}
