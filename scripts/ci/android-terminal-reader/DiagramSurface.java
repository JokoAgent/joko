package app.joko.test.terminalreader;

/** Uses parent-before-child accessibility order. Restrict the search to the
 * smallest branch containing both file toolbar actions and the painted node.
 * Chromium publishes its web document below the native WebView, sometimes
 * with a different extent. Only distinct outer surfaces compete for input. */
final class DiagramSurface {
    static int select(int[] parent, int count, int source, int rendered, Object[] containing) {
        if (source < 0 || rendered < 0 || source == rendered) return -1;
        final int sourceFlag = 1, renderedFlag = 2, diagramFlag = 4;
        int[] flags = new int[count];
        flags[source] = sourceFlag;
        flags[rendered] = renderedFlag;
        int scope = -1;
        for (int i = count - 1; i >= 0; --i) {
            if (containing[i] != null) flags[i] |= diagramFlag;
            if (flags[i] == (sourceFlag | renderedFlag | diagramFlag)) { scope = i; break; }
            if (parent[i] >= 0) flags[parent[i]] |= flags[i];
        }
        if (scope < 0) return -1;
        boolean[] eligible = new boolean[count];
        eligible[scope] = true;
        int selected = -1;
        for (int i = scope + 1; i < count; ++i) {
            if (!eligible[parent[i]]) continue;
            if (containing[i] == null) {
                eligible[i] = true;
            } else {
                if (selected >= 0) return -2;
                selected = i;
            }
        }
        return selected;
    }
}
