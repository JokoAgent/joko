package app.joko.test.terminalreader;

import android.accessibilityservice.AccessibilityServiceInfo;
import android.app.Activity;
import android.app.Instrumentation;
import android.app.UiAutomation;
import android.graphics.Rect;
import android.os.Bundle;
import android.os.SystemClock;
import android.view.accessibility.AccessibilityNodeInfo;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.regex.Pattern;

/** Keep a single accessibility client connected while the WebView publishes
 * its virtual descendants. The signed application is a separate process. */
public final class TerminalReader extends Instrumentation {
    private static final Pattern REPLY = Pattern.compile("Original PTY reply [a-f0-9]{10}");
    private String mode;
    private String command;
    private String deviceId;
    private String expectedDraft;
    private boolean coldStart;

    @Override public void onCreate(Bundle arguments) {
        super.onCreate(arguments);
        mode = arguments == null ? "terminal" : arguments.getString("mode", "terminal");
        if ("terminal".equals(mode) && arguments != null) {
            command = arguments.getString("command");
            deviceId = arguments.getString("deviceId");
        }
        if ("draft".equals(mode)) {
            expectedDraft = arguments.getString("expected");
            coldStart = "true".equals(arguments.getString("cold"));
        }
        start();
    }

    private static boolean labelled(AccessibilityNodeInfo node, String expected) {
        return !node.isPassword() && (expected.equals(String.valueOf(node.getContentDescription()))
                || expected.equals(String.valueOf(node.getText())));
    }

    private static boolean ownsId(AccessibilityNodeInfo node, String id) {
        String actual = node.getViewIdResourceName();
        return id.equals(actual) || ("app.joko.mobile:id/" + id).equals(actual);
    }

    private void announce(String control, Rect bounds) {
        Bundle ready = new Bundle();
        ready.putString("terminalControl", control + "," + bounds.centerX() + "," + bounds.centerY());
        sendStatus(1, ready);
    }

    private boolean readReply(AccessibilityNodeInfo node, Bundle result) {
        if (node == null || node.isPassword() || !node.isVisibleToUser()
                || !"app.joko.mobile".equals(String.valueOf(node.getPackageName()))) return false;
        for (CharSequence label : new CharSequence[]{node.getText(), node.getContentDescription()}) {
            if (label != null && REPLY.matcher(label).matches()) {
                result.putString("row", label.toString());
                finish(Activity.RESULT_OK, result);
                return true;
            }
        }
        return false;
    }

    @Override public void onStart() {
        UiAutomation automation = getUiAutomation();
        AccessibilityServiceInfo info = automation.getServiceInfo();
        info.flags |= AccessibilityServiceInfo.FLAG_INCLUDE_NOT_IMPORTANT_VIEWS;
        // Ask the WebView for its screen reader tree. The rendered terminal
        // has virtual rows, which may be missing from the first child cache.
        boolean draft = "draft".equals(mode);
        if ("terminal".equals(mode)) info.flags |= AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS;
        if ("terminal".equals(mode) || draft) info.feedbackType |= AccessibilityServiceInfo.FEEDBACK_SPOKEN;
        automation.setServiceInfo(info);
        boolean opened = false, entering = false, sending = false;
        Rect originalSend = new Rect();
        int terminalWindow = -1;
        boolean focused = false, outputFocused = false;
        long deadline = SystemClock.elapsedRealtime() + (coldStart ? 45000 : 25000);
        Bundle result = new Bundle();
        boolean pdf = "pdf-field".equals(mode) || "pdf-open".equals(mode);
        if (!pdf && !("terminal".equals(mode) && command != null && command.matches("cat /[A-Za-z0-9._/-]+")
                && deviceId != null && deviceId.matches("[a-f0-9-]{36}"))
                && !(draft && expectedDraft != null)) {
            finish(Activity.RESULT_CANCELED, result);
            return;
        }
        while (SystemClock.elapsedRealtime() < deadline) {
            automation.clearCache();
            AccessibilityNodeInfo root = automation.getRootInActiveWindow();
            if (root != null && "app.joko.mobile".equals(String.valueOf(root.getPackageName()))) {
                ArrayDeque<AccessibilityNodeInfo> pending = new ArrayDeque<>();
                pending.add(root);
                boolean webView = false;
                // Native WebViews and their virtual document roots can both
                // report the WebView class. Keep their ancestry, not the
                // child count of whichever node happened to be visited last.
                // The mounted shell can retain a composer WebView behind the terminal.
                // Count documents only below the terminal screen that owns the input.
                HashSet<AccessibilityNodeInfo> inTerminal = new HashSet<>();
                int terminalScreens = 0;
                HashSet<AccessibilityNodeInfo> inDocument = new HashSet<>();
                ArrayList<AccessibilityNodeInfo> visibleRows = new ArrayList<>();
                AccessibilityNodeInfo terminalSurface = null;
                int surfaces = 0, webChildren = 0;
                boolean fixtureTitle = false, closeTerminal = false;
                boolean originalTask = false;
                boolean originalDevice = false;
                int matches = 0;
                int fields = 0, buttons = 0;
                Rect field = new Rect(), button = new Rect();
                int visited = 0;
                while (!pending.isEmpty() && ++visited <= 4096) {
                    AccessibilityNodeInfo node = pending.remove();
                    boolean screen = opened && node.isVisibleToUser()
                            && "app.joko.mobile".equals(String.valueOf(node.getPackageName()))
                            && ownsId(node, "deviceTerminal.screen");
                    if (screen) terminalScreens++;
                    boolean terminal = screen || inTerminal.contains(node);
                    boolean descendant = inDocument.contains(node);
                    boolean surface = false;
                    if ("app.joko.mobile".equals(String.valueOf(node.getPackageName())) && node.isVisibleToUser()) {
                        if (terminal) {
                            fixtureTitle |= labelled(node, "Terminal fixture computer");
                            closeTerminal |= labelled(node, "Close terminal");
                            surface = "android.webkit.WebView".equals(String.valueOf(node.getClassName()));
                            if (surface && !descendant) {
                                surfaces++;
                                terminalSurface = node;
                                webChildren += node.getChildCount();
                            }
                            if (descendant && sending && !node.isPassword()) visibleRows.add(node);
                        }
                        webView |= "android.webkit.WebView".equals(String.valueOf(node.getClassName()));
                        if (draft) {
                            // Never treat the labelled WebView container as an empty editor.
                            // Only compare its live editable descendant, without moving focus.
                            if (!node.isPassword()) {
                                originalTask |= "Android resource task".equals(String.valueOf(node.getText()));
                                CharSequence label = node.getContentDescription();
                                if (node.isEnabled() && (node.isEditable() || "android.widget.EditText".equals(String.valueOf(node.getClassName())))
                                        && (label == null || label.length() == 0 || "Task message".contentEquals(label))) {
                                    fields++;
                                    String text = node.getText() == null ? "" : node.getText().toString();
                                    if ("-".equals(expectedDraft)
                                            ? text.isEmpty() || "Task message".equals(text) || "Message Joko…".equals(text)
                                                || "Type a message or hold to talk".equals(text)
                                            : expectedDraft.equals(text)) matches++;
                                }
                            }
                        } else if (pdf) {
                            // Do not read, forward or log text from the password control.
                            if (node.isEnabled() && node.isPassword()
                                    && "android.widget.EditText".equals(String.valueOf(node.getClassName()))) {
                                fields++;
                                node.getBoundsInScreen(field);
                            } else if (!node.isPassword() && node.isEnabled() && node.isClickable()
                                    && ("Open".equals(String.valueOf(node.getText()))
                                        || "Open".equals(String.valueOf(node.getContentDescription())))) {
                                buttons++;
                                node.getBoundsInScreen(button);
                            }
                        } else if (!opened) {
                            // The shell can retain unrelated WebViews. Authorize the
                            // action by the visible device identity, never focus those views.
                            originalDevice |= labelled(node, deviceId);
                            if (node.isEnabled() && node.isClickable() && labelled(node, "Open terminal")) {
                                buttons++;
                                node.getBoundsInScreen(button);
                            }
                        } else if (terminal && ownsId(node, "deviceTerminal.input") && !node.isPassword() && node.isEnabled()
                                && "android.widget.EditText".equals(String.valueOf(node.getClassName()))
                                && "Terminal input".equals(String.valueOf(node.getContentDescription()))) {
                            fields++;
                            node.getBoundsInScreen(field);
                            if (command.equals(String.valueOf(node.getText()))) matches++;
                        } else if (terminal && ownsId(node, "deviceTerminal.send") && node.isEnabled() && node.isClickable() && labelled(node, "Send")) {
                            buttons++;
                            node.getBoundsInScreen(button);
                        }
                    }
                    for (int i = 0; i < node.getChildCount() && pending.size() < 4096; ++i) {
                        AccessibilityNodeInfo child = node.getChild(i);
                        if (child != null) {
                            if (terminal) inTerminal.add(child);
                            if (surface || descendant) inDocument.add(child);
                            pending.add(child);
                        }
                    }
                }
                result.putBoolean("webView", webView);
                result.putInt("nodeCount", visited);
                boolean originalTerminal = opened && terminalScreens == 1 && pending.isEmpty() && fixtureTitle && closeTerminal
                        && fields == 1 && surfaces == 1 && terminalSurface != null
                        && (terminalWindow == -1 || terminalWindow == root.getWindowId());
                if (!pdf && !draft) {
                    result.putBoolean("originalTerminal", originalTerminal);
                    result.putInt("terminalScreens", terminalScreens);
                    result.putInt("surfaces", surfaces);
                    result.putInt("visibleRows", visibleRows.size());
                    result.putInt("webChildren", webChildren);
                    result.putBoolean("focused", focused);
                    if (!opened) result.putBoolean("originalDevice", originalDevice);
                    result.putInt("buttons", buttons);
                    result.putInt("fields", fields);
                    result.putBoolean("completeTree", pending.isEmpty());
                }
                if (originalTerminal) {
                    // Typing and dismissing the keyboard can take accessibility
                    // focus away from the original document. Request it again
                    // after the exact command has left the editor, without
                    // moving input focus or tapping any control a second time.
                    if (!entering && !focused) {
                        focused = terminalSurface.isAccessibilityFocused()
                                || terminalSurface.performAction(AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS);
                    }
                    if (sending && matches == 0) {
                        if (!outputFocused) {
                            outputFocused = terminalSurface.isAccessibilityFocused()
                                    || terminalSurface.performAction(AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS);
                        }
                        result.putBoolean("outputFocused", outputFocused);
                        result.putBoolean("afterSend", true);
                        for (AccessibilityNodeInfo candidate : visibleRows) {
                            if (readReply(candidate, result)) return;
                        }
                        for (AccessibilityNodeInfo candidate : terminalSurface.findAccessibilityNodeInfosByText("Original PTY reply")) {
                            if (candidate.getWindowId() == terminalWindow && readReply(candidate, result)) return;
                        }
                    }
                }
                if (draft) {
                    result.putBoolean("originalTask", originalTask);
                    result.putInt("editors", fields);
                    result.putInt("exactMatches", matches);
                    if (webView && pending.isEmpty() && originalTask && fields == 1 && matches == 1) {
                        finish(Activity.RESULT_OK, result);
                        return;
                    }
                } else if (pdf) {
                    result.putInt("secureFields", fields);
                    result.putInt("openButtons", buttons);
                    if (webView && pending.isEmpty() && fields == 1 && buttons == 1 && !field.isEmpty() && !button.isEmpty()) {
                        Rect target = "pdf-field".equals(mode) ? field : button;
                        result.putString("control", mode);
                        result.putString("center", target.centerX() + "," + target.centerY());
                        finish(Activity.RESULT_OK, result);
                        return;
                    }
                } else if (pending.isEmpty() && buttons == 1 && !button.isEmpty()) {
                    if (!opened && originalDevice) {
                        opened = true;
                        announce("open", button);
                    } else if (originalTerminal && webChildren > 0 && !field.isEmpty()) {
                        if (!entering) {
                            terminalWindow = root.getWindowId();
                            entering = true;
                            originalSend.set(button);
                            announce("input", field);
                        } else if (!sending && matches == 1 && originalSend.equals(button)) {
                            // Do not hand out coordinates while the keyboard has displaced Send.
                            sending = true;
                            announce("send", button);
                            deadline = SystemClock.elapsedRealtime() + 25000;
                        }
                    }
                }
            }
            SystemClock.sleep(250);
        }
        if (opened) result.putString("announced", sending ? "send" : entering ? "input" : "open");
        finish(Activity.RESULT_CANCELED, result);
    }
}
