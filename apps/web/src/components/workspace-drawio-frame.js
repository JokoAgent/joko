(() => {
  "use strict";

  function blockAnchor(event) {
    if (event.target instanceof Element && event.target.closest("a[href], a[xlink\\:href]")) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }
  for (const type of ["click", "auxclick", "contextmenu"]) {
    document.addEventListener(type, blockAnchor, true);
  }

  function render(event) {
    const request = event.data;
    if (event.source !== window.parent || request?.type !== "joko-drawio-render" || typeof request.xml !== "string") return;
    window.removeEventListener("message", render);
    try {
      const { Graph, GraphViewer, mxStencilRegistry } = window;
      const root = new DOMParser().parseFromString(request.xml, "application/xml").documentElement;
      const diagram = document.getElementById("diagram");
      if (!Graph || !GraphViewer || !mxStencilRegistry || !diagram || root.localName === "parsererror") {
        throw new Error("Unable to load the diagram viewer.");
      }

      mxStencilRegistry.dynamicLoading = false;
      mxStencilRegistry.allowEval = false;
      Graph.prototype.openLink = () => null;
      window.open = () => null;
      const colorScheme = request.theme === "light" || request.theme === "dark" ? request.theme : "light dark";
      document.documentElement.style.colorScheme = colorScheme;
      diagram.setAttribute("data-mxgraph", JSON.stringify({
        xml: request.xml,
        highlight: "#ff9800",
        lightbox: false,
        editable: false,
        nav: true,
        resize: true,
        "dark-mode": colorScheme === "light dark" ? "auto" : colorScheme,
        "check-visible-state": false
      }));
      GraphViewer.createViewerForElement(diagram, viewer => {
        const graph = viewer.graph;
        const selectPage = graph.customLinkClicked.bind(graph);
        graph.customLinkClicked = (link, cell) => Graph.isPageLink(link) && selectPage(link, cell);
        window.parent.postMessage("joko-drawio-rendered", "*");
      });
    } catch {
      window.parent.postMessage("joko-drawio-error", "*");
    }
  }
  window.addEventListener("message", render);
})();
