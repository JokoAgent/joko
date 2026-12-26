package app.joko.test.terminalreader;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.Activity;
import android.app.Instrumentation;
import android.app.UiAutomation;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.accessibility.AccessibilityNodeInfo;
import java.util.ArrayDeque;
import java.util.regex.Pattern;

/** Keep a single accessibility client connected while the WebView publishes
 * its virtual descendants. The signed application is a separate process. */
public final class TerminalReader extends Instrumentation {
    private static final Pattern REPLY = Pattern.compile("Original PTY reply [a-f0-9]{10}");

    @Override public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        start();
    }

    @Override public void onStart() {
        UiAutomation automation = getUiAutomation();
        AccessibilityServiceInfo info = automation.getServiceInfo();
        info.flags |= AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS;
        automation.setServiceInfo(info);
        long deadline = SystemClock.elapsedRealtime() + 25000;
        Bundle result = new Bundle();
        while (SystemClock.elapsedRealtime() < deadline) {
            automation.clearCache();
            AccessibilityNodeInfo root = automation.getRootInActiveWindow();
            if (root != null && "app.joko.mobile".equals(String.valueOf(root.getPackageName()))) {
                ArrayDeque<AccessibilityNodeInfo> pending = new ArrayDeque<>();
                pending.add(root);
                boolean webView = false;
                int visited = 0;
                while (!pending.isEmpty() && ++visited <= 4096) {
                    AccessibilityNodeInfo node = pending.remove();
                    if ("app.joko.mobile".equals(String.valueOf(node.getPackageName())) && node.isVisibleToUser()) {
                        webView |= "android.webkit.WebView".equals(String.valueOf(node.getClassName()));
                        for (CharSequence label : new CharSequence[]{node.getText(), node.getContentDescription()}) {
                            if (label != null && REPLY.matcher(label).matches()) {
                                result.putString("row", label.toString());
                                finish(Activity.RESULT_OK, result);
                                return;
                            }
                        }
                    }
                    for (int i = 0; i < node.getChildCount() && pending.size() < 4096; ++i) {
                        AccessibilityNodeInfo child = node.getChild(i);
                        if (child != null) pending.add(child);
                    }
                }
                result.putBoolean("webView", webView);
                result.putInt("nodeCount", visited);
            }
            SystemClock.sleep(250);
        }
        finish(Activity.RESULT_CANCELED, result);
    }
}
