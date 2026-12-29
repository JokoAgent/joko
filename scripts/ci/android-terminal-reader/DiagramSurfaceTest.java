package app.joko.test.terminalreader;

public final class DiagramSurfaceTest {
    private static void check(int expected, int source, int rendered, int... matches) {
        // Root with a task composer and a Files branch. The latter owns the
        // toolbar, diagram and an optional second, independent WebView.
        int[] parent = { -1, 0, 0, 2, 2, 2, 3, 3, 4, 8 };
        String[] rects = new String[parent.length];
        for (int match : matches) rects[match] = "bounds-" + match;
        int actual = DiagramSurface.select(parent, parent.length, source, rendered, rects);
        if (actual != expected) throw new AssertionError("Expected " + expected + ", got " + actual);
    }

    public static void main(String[] args) {
        check(4, 6, 7, 1, 4, 8, 9);
        check(8, 6, 7, 1, 8, 9);
        check(-2, 6, 7, 4, 5, 8);
        check(-1, 6, 7);
        check(-1, -1, 7, 4);
        check(-1, 6, -1, 4);
        check(-1, 6, 6, 4);
    }
}
