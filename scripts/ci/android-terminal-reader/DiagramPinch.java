package app.joko.test.terminalreader;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.Activity;
import android.app.Instrumentation;
import android.app.UiAutomation;
import android.graphics.Rect;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.InputDevice;
import android.view.MotionEvent;
import android.view.accessibility.AccessibilityNodeInfo;

/** One two-finger gesture in the owned AVD's workspace diagram. This class
 * runs in the test APK, outside both the mobile app and its WebView. */
public final class DiagramPinch extends Instrumentation {
    private Rect painted;
    private String phase = "window";
    private int matchingSurfaces;

    @Override public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        int left = Integer.parseInt(arguments.getString("left"));
        int top = Integer.parseInt(arguments.getString("top"));
        int width = Integer.parseInt(arguments.getString("width"));
        int height = Integer.parseInt(arguments.getString("height"));
        painted = new Rect(left, top, left + width, top + height);
        start();
    }

    private static boolean action(AccessibilityNodeInfo node, String label) {
        return node.isEnabled() && node.isClickable()
                && (label.equals(String.valueOf(node.getContentDescription())) || label.equals(String.valueOf(node.getText())));
    }

    private Rect diagramBounds(UiAutomation automation) {
        automation.clearCache();
        AccessibilityNodeInfo root = automation.getRootInActiveWindow();
        phase = "window";
        if (root == null || !"app.joko.mobile".equals(String.valueOf(root.getPackageName())) || painted.isEmpty()) return null;
        AccessibilityNodeInfo[] nodes = new AccessibilityNodeInfo[4096];
        int[] parent = new int[nodes.length];
        Rect[] surfaces = new Rect[nodes.length];
        nodes[0] = root;
        parent[0] = -1;
        int count = 1, source = -1, rendered = -1, toolbarBottom = 0;
        matchingSurfaces = 0;
        boolean original = false;
        for (int index = 0; index < count; ++index) {
            AccessibilityNodeInfo node = nodes[index];
            if (node.isVisibleToUser() && "app.joko.mobile".equals(String.valueOf(node.getPackageName()))) {
                if (node.isPassword()) { phase = "protected"; return null; }
                original |= action(node, "Share zoom.mmd");
                boolean sourceButton = action(node, "Source");
                boolean renderedButton = action(node, "Rendered");
                if (sourceButton || renderedButton) {
                    if ((sourceButton && source >= 0) || (renderedButton && rendered >= 0)) { phase = "multiple-toolbars"; return null; }
                    if (sourceButton) source = index;
                    if (renderedButton) rendered = index;
                    Rect button = new Rect();
                    node.getBoundsInScreen(button);
                    toolbarBottom = Math.max(toolbarBottom, button.bottom);
                }
                if ("android.webkit.WebView".equals(String.valueOf(node.getClassName()))) {
                    Rect rect = new Rect();
                    node.getBoundsInScreen(rect);
                    if (rect.contains(painted)) surfaces[index] = rect;
                }
            }
            for (int i = 0; i < node.getChildCount(); ++i) {
                if (count == nodes.length) { phase = "incomplete"; return null; }
                AccessibilityNodeInfo child = node.getChild(i);
                if (child != null) { parent[count] = index; nodes[count++] = child; }
            }
        }
        if (!original) { phase = "file"; return null; }
        if (source < 0 || rendered < 0 || toolbarBottom <= 0) { phase = "toolbar"; return null; }
        for (int i = 0; i < count; ++i) {
            if (surfaces[i] == null) continue;
            // The test document's blue center node straddles the middle of
            // the fitted diagram, directly below these native file controls.
            if (surfaces[i].top < toolbarBottom || !painted.contains(surfaces[i].centerX(), surfaces[i].centerY())) surfaces[i] = null;
            else matchingSurfaces++;
        }
        int selected = DiagramSurface.select(parent, count, source, rendered, surfaces);
        if (selected < 0) { phase = selected == -2 ? "ambiguous" : "surface"; return null; }
        Rect bounds = surfaces[selected];
        phase = "viewport";
        if (bounds.width() <= 200 || bounds.height() <= 200) return null;
        int reach = (int) Math.ceil(0.24 * bounds.width());
        return bounds.contains(painted.centerX() - reach, painted.centerY())
                && bounds.contains(painted.centerX() + reach, painted.centerY()) ? bounds : null;
    }

    private boolean touch(UiAutomation automation, long start, Rect bounds, int action, int count, float radius) {
        MotionEvent.PointerProperties[] pointers = new MotionEvent.PointerProperties[count];
        MotionEvent.PointerCoords[] positions = new MotionEvent.PointerCoords[count];
        for (int i = 0; i < count; ++i) {
            pointers[i] = new MotionEvent.PointerProperties();
            pointers[i].id = i;
            pointers[i].toolType = MotionEvent.TOOL_TYPE_FINGER;
            positions[i] = new MotionEvent.PointerCoords();
            positions[i].x = painted.centerX() + (i == 0 ? -radius : radius) * bounds.width();
            positions[i].y = painted.centerY();
            positions[i].pressure = 1;
            positions[i].size = 1;
        }
        MotionEvent event = MotionEvent.obtain(start, SystemClock.uptimeMillis(), action, count,
                pointers, positions, 0, 0, 1, 1, 0, 0, InputDevice.SOURCE_TOUCHSCREEN, 0);
        try { return automation.injectInputEvent(event, true); }
        finally { event.recycle(); }
    }

    private boolean pinch(UiAutomation automation, Rect bounds) {
        long start = SystemClock.uptimeMillis();
        int second = 1 << MotionEvent.ACTION_POINTER_INDEX_SHIFT;
        float radius = 0.1f;
        if (!touch(automation, start, bounds, MotionEvent.ACTION_DOWN, 1, radius)) return false;
        int fingers = 1;
        try {
            if (!touch(automation, start, bounds, MotionEvent.ACTION_POINTER_DOWN | second, 2, radius)) return false;
            fingers = 2;
            for (int step = 1; step <= 14; ++step) {
                SystemClock.sleep(24);
                radius = 0.1f + 0.01f * step;
                if (!touch(automation, start, bounds, MotionEvent.ACTION_MOVE, 2, radius)) return false;
            }
            if (!touch(automation, start, bounds, MotionEvent.ACTION_POINTER_UP | second, 2, radius)) return false;
            fingers = 1;
            if (!touch(automation, start, bounds, MotionEvent.ACTION_UP, 1, radius)) return false;
            fingers = 0;
            return true;
        } finally {
            if (fingers != 0) touch(automation, start, bounds, MotionEvent.ACTION_CANCEL, fingers, radius);
        }
    }

    @Override public void onStart() {
        UiAutomation automation = getUiAutomation();
        AccessibilityServiceInfo info = automation.getServiceInfo();
        info.flags |= AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS;
        info.feedbackType |= AccessibilityServiceInfo.FEEDBACK_SPOKEN;
        automation.setServiceInfo(info);
        long deadline = SystemClock.elapsedRealtime() + 10000;
        Bundle result = new Bundle();
        while (SystemClock.elapsedRealtime() < deadline) {
            Rect bounds = diagramBounds(automation);
            if (bounds == null) {
                SystemClock.sleep(200);
                continue;
            }
            phase = "injection";
            if (!pinch(automation, bounds)) break;
            result.putString("diagramViewport", bounds.toShortString());
            result.putInt("diagramSurfaces", matchingSurfaces);
            result.putBoolean("diagramPinch", true);
            finish(Activity.RESULT_OK, result);
            return;
        }
        result.putString("diagramPhase", phase);
        result.putInt("diagramSurfaces", matchingSurfaces);
        finish(Activity.RESULT_CANCELED, result);
    }
}
