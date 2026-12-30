package app.joko.test.terminalreader;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.Activity;
import android.app.Instrumentation;
import android.app.UiAutomation;
import android.graphics.Point;
import android.graphics.Rect;
import android.hardware.display.DisplayManager;
import android.os.Bundle;
import android.util.Base64;
import android.util.Xml;
import android.view.Display;
import android.view.accessibility.AccessibilityNodeInfo;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.util.ArrayDeque;
import java.util.concurrent.TimeoutException;
import org.xmlpull.v1.XmlSerializer;

/** One read of the visible Joko window in the isolated test AVD. The host still
 * parses the same XML attributes, applies the same bounds and checks every tap. */
public final class MobileWindow extends Instrumentation {
    private static final String APP = "app.joko.mobile";

    @Override public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        start();
    }

    private static void attribute(XmlSerializer xml, String key, CharSequence value) throws IOException {
        if (value != null && value.length() > 0) xml.attribute(null, key, value.toString());
    }

    private static void writeNode(XmlSerializer xml, AccessibilityNodeInfo node, Point size) throws IOException {
        Rect bounds = new Rect();
        node.getBoundsInScreen(bounds);
        if (!bounds.intersect(0, 0, size.x, size.y)) return;
        xml.startTag(null, "node");
        attribute(xml, "package", APP);
        attribute(xml, "bounds", bounds.toShortString());
        attribute(xml, "class", node.getClassName());
        attribute(xml, "resource-id", node.getViewIdResourceName());
        if (!node.isPassword()) {
            attribute(xml, "text", node.getText());
            attribute(xml, "content-desc", node.getContentDescription());
        }
        attribute(xml, "password", Boolean.toString(node.isPassword()));
        attribute(xml, "clickable", Boolean.toString(node.isClickable()));
        attribute(xml, "long-clickable", Boolean.toString(node.isLongClickable()));
        attribute(xml, "focusable", Boolean.toString(node.isFocusable()));
        attribute(xml, "enabled", Boolean.toString(node.isEnabled()));
        attribute(xml, "scrollable", Boolean.toString(node.isScrollable()));
        attribute(xml, "checked", Boolean.toString(node.isChecked()));
        attribute(xml, "selected", Boolean.toString(node.isSelected()));
        xml.endTag(null, "node");
    }

    private byte[] readWindow(UiAutomation automation) throws IOException {
        Point size = new Point();
        getContext().getSystemService(DisplayManager.class).getDisplay(Display.DEFAULT_DISPLAY).getRealSize(size);
        ByteArrayOutputStream output = new ByteArrayOutputStream();
        XmlSerializer xml = Xml.newSerializer();
        xml.setOutput(output, "UTF-8");
        xml.startTag(null, "hierarchy");
        automation.clearCache();
        AccessibilityNodeInfo root = automation.getRootInActiveWindow();
        if (root != null && APP.equals(String.valueOf(root.getPackageName()))) {
            ArrayDeque<AccessibilityNodeInfo> stack = new ArrayDeque<>();
            stack.push(root);
            int scheduled = 1;
            while (!stack.isEmpty()) {
                AccessibilityNodeInfo node = stack.pop();
                if (node.getWindowId() != root.getWindowId() || !APP.equals(String.valueOf(node.getPackageName()))) continue;
                if (node.isVisibleToUser()) writeNode(xml, node, size);
                for (int i = node.getChildCount() - 1; i >= 0; --i) {
                    if (++scheduled > 4096) throw new IOException("AVD window exceeds node budget.");
                    AccessibilityNodeInfo child = node.getChild(i);
                    if (child != null && child.isVisibleToUser()) stack.push(child);
                }
            }
        }
        xml.endTag(null, "hierarchy");
        xml.flush();
        return output.toByteArray();
    }

    @Override public void onStart() {
        UiAutomation automation = getUiAutomation();
        AccessibilityServiceInfo info = automation.getServiceInfo();
        info.flags |= AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS | AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS;
        automation.setServiceInfo(info);
        try {
            automation.waitForIdle(1000, 10000);
            byte[] xml = readWindow(automation);
            if (xml.length > 2 * 1024 * 1024) throw new IOException("AVD window exceeds byte budget.");
            // Keep each Binder transaction small, including on long task pages.
            int parts = 0;
            for (int start = 0; start < xml.length; start += 24576) {
                Bundle chunk = new Bundle();
                chunk.putString("mobileWindow", parts++ + "," + Base64.encodeToString(xml, start,
                        Math.min(xml.length - start, 24576), Base64.NO_WRAP));
                sendStatus(1, chunk);
            }
            Bundle result = new Bundle();
            result.putString("windowBytes", xml.length + "," + parts);
            finish(Activity.RESULT_OK, result);
        } catch (IOException | TimeoutException error) {
            finish(Activity.RESULT_CANCELED, new Bundle());
        }
    }
}
