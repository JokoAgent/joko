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

    private static final class Document {
        final AccessibilityNodeInfo web;
        final ArrayList<AccessibilityNodeInfo> rows = new ArrayList<>();
        final ArrayList<AccessibilityNodeInfo> path = new ArrayList<>();
        void rememberChild(AccessibilityNodeInfo parent, AccessibilityNodeInfo child) {
            // Keep the actual nodes from this traversal. A second getChild()
            // can already describe a different Chromium accessibility tree.
            if (path.size() < 8 && parent.getChildCount() == 1
                    && parent == (path.isEmpty() ? web : path.get(path.size() - 1))) path.add(child);
        }
        Document(AccessibilityNodeInfo web) { this.web = web; }
    }

    private static final class Visit {
        final AccessibilityNodeInfo node;
        final Document document;
        Visit(AccessibilityNodeInfo node, Document document) {
            this.node = node;
            this.document = document;
        }
    }

    private void announce(String control, Rect bounds) {
        Bundle ready = new Bundle();
        ready.putString("terminalControl", control + "," + bounds.centerX() + "," + bounds.centerY());
        sendStatus(1, ready);
    }

    private static boolean focusTerminalDocument(Document selected, Rect output, Bundle result) {
        // Chromium may expose a container between the original WebView and
        // its accessibility document. Follow only the single-child chain
        // in that output frame. Never act on a sibling WebView or an editor.
        AccessibilityNodeInfo surface = selected.web;
        ArrayList<AccessibilityNodeInfo> chain = new ArrayList<>();
        Rect bounds = new Rect();
        result.putInt("documentPath", selected.path.size());
        for (AccessibilityNodeInfo node : selected.path) {
            if (node.getWindowId() != surface.getWindowId() || node.isPassword()
                    || node.isEditable() || !node.isVisibleToUser()
                    || !"app.joko.mobile".equals(String.valueOf(node.getPackageName()))) break;
            node.getBoundsInScreen(bounds);
            if (bounds.isEmpty() || !output.contains(bounds)) break;
            chain.add(node);
        }
        result.putInt("documentDepth", chain.size());
        for (int i = chain.size() - 1; i >= 0; i--) {
            AccessibilityNodeInfo document = chain.get(i);
            result.putInt("documentChildren", document.getChildCount());
            boolean focused = document.isAccessibilityFocused()
                    || document.performAction(AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS);
            result.putBoolean("documentFocused", focused);
            if (focused) return true;
        }
        return surface.isAccessibilityFocused() || surface.performAction(AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS);
    }

    private static boolean outputRow(AccessibilityNodeInfo node, Rect output, int window) {
        if (node == null || node.getWindowId() != window || node.isPassword() || node.isEditable()
                || !node.isVisibleToUser() || !"app.joko.mobile".equals(String.valueOf(node.getPackageName()))
                || "android.webkit.WebView".equals(String.valueOf(node.getClassName()))) return false;
        Rect bounds = new Rect();
        node.getBoundsInScreen(bounds);
        return !bounds.isEmpty() && output.contains(bounds);
    }

    private static boolean hasInitialContent(Document selected, Rect output, int window) {
        // A WebView and its empty virtual document can remain at the same
        // coordinates while Chromium is still publishing the terminal rows.
        for (AccessibilityNodeInfo row : selected.rows) {
            if (row.getChildCount() != 0 || !outputRow(row, output, window)) continue;
            for (CharSequence label : new CharSequence[]{row.getText(), row.getContentDescription()}) {
                if (label == null) continue;
                String value = label.toString().trim();
                if (!value.isEmpty() && !"Terminal".equals(value)) return true;
            }
        }
        return false;
    }

    private boolean readReply(AccessibilityNodeInfo node, Rect output, int window, Bundle result) {
        if (!outputRow(node, output, window)) return false;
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
        boolean pdf = "pdf-field".equals(mode) || "pdf-open".equals(mode);
        if ("terminal".equals(mode) || pdf) info.flags |= AccessibilityServiceInfo.FLAG_REPORT_VIEW_IDS;
        info.feedbackType |= AccessibilityServiceInfo.FEEDBACK_SPOKEN;
        automation.setServiceInfo(info);
        boolean opened = false, entering = false, sending = false;
        Rect originalSend = new Rect(), readyOutput = new Rect(), readyInput = new Rect();
        int readyWindow = -1;
        int terminalWindow = -1;
        boolean focused = false, outputFocused = false;
        long deadline = SystemClock.elapsedRealtime() + (coldStart ? 45000 : 25000);
        Bundle result = new Bundle();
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
                ArrayDeque<Visit> pending = new ArrayDeque<>();
                pending.add(new Visit(root, null));
                boolean webView = false;
                // The native controls and WebView can be siblings of the screen
                // in the accessibility tree. Match each test ID in the active
                // window and join the native document to its exact output frame.
                int terminalScreens = 0, outputs = 0;
                Rect screen = new Rect(), output = new Rect(), header = new Rect(), close = new Rect();
                ArrayList<Document> documents = new ArrayList<>();
                Document fieldOwner = null, buttonOwner = null;
                int pdfShares = 0;
                boolean originalTask = false;
                boolean originalDevice = false;
                int matches = 0;
                int fields = 0, buttons = 0;
                Rect field = new Rect(), button = new Rect();
                int visited = 0;
                boolean truncated = false;
                while (!pending.isEmpty() && ++visited <= 4096) {
                    Visit visit = pending.remove();
                    AccessibilityNodeInfo node = visit.node;
                    Document document = visit.document;
                    if (node.getWindowId() == root.getWindowId()
                            && "app.joko.mobile".equals(String.valueOf(node.getPackageName())) && node.isVisibleToUser()) {
                        boolean web = "android.webkit.WebView".equals(String.valueOf(node.getClassName()));
                        webView |= web;
                        if (opened || pdf) {
                            if (pdf && document == null && node.isEnabled() && node.isClickable()
                                    && labelled(node, "Share protected-reading.pdf")) pdfShares++;
                            if (opened && ownsId(node, "deviceTerminal.screen")) {
                                terminalScreens++;
                                node.getBoundsInScreen(screen);
                            }
                            if (ownsId(node, pdf ? "files.pdf.viewer" : "deviceTerminal.output")) {
                                outputs++;
                                node.getBoundsInScreen(output);
                            }
                            if (document != null) {
                                if (opened && !node.isPassword()) document.rows.add(node);
                            } else if (web) {
                                document = new Document(node);
                                documents.add(document);
                            } else {
                                if (labelled(node, "Terminal fixture computer")) node.getBoundsInScreen(header);
                                if (labelled(node, "Close terminal")) node.getBoundsInScreen(close);
                            }
                        }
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
                                fieldOwner = document;
                                node.getBoundsInScreen(field);
                            } else if (node.isEnabled() && node.isClickable() && labelled(node, "Open")) {
                                buttons++;
                                buttonOwner = document;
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
                        } else if (document == null && ownsId(node, "deviceTerminal.input") && !node.isPassword() && node.isEnabled()
                                && "android.widget.EditText".equals(String.valueOf(node.getClassName()))
                                && "Terminal input".equals(String.valueOf(node.getContentDescription()))) {
                            fields++;
                            node.getBoundsInScreen(field);
                            if (command.equals(String.valueOf(node.getText()))) matches++;
                        } else if (document == null && ownsId(node, "deviceTerminal.send") && node.isEnabled() && node.isClickable() && labelled(node, "Send")) {
                            buttons++;
                            node.getBoundsInScreen(button);
                        }
                    }
                    if (node.getChildCount() > 4096 - pending.size()) truncated = true;
                    for (int i = 0; i < node.getChildCount() && pending.size() < 4096; ++i) {
                        AccessibilityNodeInfo child = node.getChild(i);
                        if (child != null) {
                            if (opened && document != null) document.rememberChild(node, child);
                            pending.add(new Visit(child, document));
                        }
                    }
                }
                boolean completeTree = !truncated && pending.isEmpty();
                result.putBoolean("completeTree", completeTree);
                result.putBoolean("webView", webView);
                result.putInt("nodeCount", visited);
                Document selected = null;
                int surfaces = 0;
                for (Document candidate : documents) {
                    Rect bounds = new Rect();
                    candidate.web.getBoundsInScreen(bounds);
                    if (!bounds.isEmpty() && output.equals(bounds)) {
                        surfaces++;
                        selected = candidate;
                    }
                }
                boolean controls = !header.isEmpty() && !close.isEmpty() && !field.isEmpty() && !button.isEmpty()
                        && screen.contains(header) && screen.contains(close) && screen.contains(output)
                        && screen.contains(field) && screen.contains(button)
                        && Math.max(header.bottom, close.bottom) <= output.top
                        && output.bottom <= Math.min(field.top, button.top);
                int webChildren = selected == null ? 0 : selected.web.getChildCount();
                boolean originalTerminal = opened && completeTree && controls && terminalScreens == 1
                        && fields == 1 && buttons == 1 && outputs == 1 && surfaces == 1
                        && (terminalWindow == -1 || terminalWindow == root.getWindowId());
                if (!pdf && !draft) {
                    result.putBoolean("controls", controls);
                    result.putInt("documents", documents.size());
                    result.putInt("outputs", outputs);
                    result.putBoolean("originalTerminal", originalTerminal);
                    result.putInt("terminalScreens", terminalScreens);
                    result.putInt("surfaces", surfaces);
                    result.putInt("visibleRows", selected == null ? 0 : selected.rows.size());
                    result.putInt("webChildren", webChildren);
                    result.putBoolean("focused", focused);
                    if (!opened) result.putBoolean("originalDevice", originalDevice);
                    result.putInt("buttons", buttons);
                    result.putInt("fields", fields);
                }
                boolean ready = !entering && originalTerminal && webChildren > 0
                        && hasInitialContent(selected, output, root.getWindowId());
                boolean stable = ready && readyWindow == root.getWindowId() && readyOutput.equals(output)
                        && readyInput.equals(field) && originalSend.equals(button);
                if (!entering && opened) {
                    readyWindow = ready ? root.getWindowId() : -1;
                    readyOutput.set(output);
                    readyInput.set(field);
                    originalSend.set(button);
                    result.putBoolean("stableOutput", stable);
                    result.putBoolean("initialContent", ready);
                    result.putInt("initialRows", selected == null ? 0 : selected.rows.size());
                }
                if (originalTerminal) {
                    AccessibilityNodeInfo terminalSurface = selected.web;
                    // Typing and dismissing the keyboard can take accessibility
                    // focus away from the original document. Request it again
                    // after the exact command has left the editor, without
                    // moving input focus or tapping any control a second time.
                    if (!entering && !focused) {
                        focused = focusTerminalDocument(selected, output, result);
                    }
                    if (sending && matches == 0) {
                        if (!outputFocused || selected.rows.size() <= result.getInt("documentDepth", 0)) {
                            outputFocused = focusTerminalDocument(selected, output, result);
                        }
                        result.putBoolean("outputFocused", outputFocused);
                        result.putBoolean("afterSend", true);
                        for (AccessibilityNodeInfo candidate : selected.rows) {
                            if (readReply(candidate, output, terminalWindow, result)) return;
                        }
                        for (AccessibilityNodeInfo candidate : terminalSurface.findAccessibilityNodeInfosByText("Original PTY reply")) {
                            if (readReply(candidate, output, terminalWindow, result)) return;
                        }
                    }
                }
                if (draft) {
                    result.putBoolean("originalTask", originalTask);
                    result.putInt("editors", fields);
                    result.putInt("exactMatches", matches);
                    if (webView && completeTree && originalTask && fields == 1 && matches == 1) {
                        finish(Activity.RESULT_OK, result);
                        return;
                    }
                } else if (pdf) {
                    boolean originalPdf = completeTree && pdfShares == 1 && outputs == 1 && surfaces == 1;
                    boolean form = originalPdf && fields == 1 && buttons == 1 && fieldOwner == selected && buttonOwner == selected
                            && !field.isEmpty() && !button.isEmpty() && output.contains(field) && output.contains(button);
                    // The WebView can expose just its root until a screen reader requests focus.
                    // Never move input focus or ask for text from the password field.
                    if (originalPdf && !form && !focused) {
                        focused = selected.web.isAccessibilityFocused()
                                || selected.web.performAction(AccessibilityNodeInfo.ACTION_ACCESSIBILITY_FOCUS);
                    }
                    result.putBoolean("originalPdf", originalPdf);
                    result.putInt("documents", documents.size());
                    result.putInt("outputs", outputs);
                    result.putInt("surfaces", surfaces);
                    result.putInt("webChildren", webChildren);
                    result.putBoolean("focused", focused);
                    result.putBoolean("controls", form);
                    result.putInt("secureFields", fields);
                    result.putInt("openButtons", buttons);
                    if (form && webChildren > 0) {
                        Rect target = "pdf-field".equals(mode) ? field : button;
                        result.putString("control", mode);
                        result.putString("center", target.centerX() + "," + target.centerY());
                        finish(Activity.RESULT_OK, result);
                        return;
                    }
                } else if (completeTree && buttons == 1 && !button.isEmpty()) {
                    if (!opened && originalDevice) {
                        opened = true;
                        announce("open", button);
                    } else if (originalTerminal && webChildren > 0 && !field.isEmpty()) {
                        // Require readable terminal content at the same output, field
                        // and Send bounds in two complete reads before keyboard input.
                        if (!entering && stable) {
                            terminalWindow = root.getWindowId();
                            entering = true;
                            announce("input", field);
                        } else if (entering && !sending && matches == 1 && originalSend.equals(button)) {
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
