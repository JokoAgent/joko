import { describe, expect, it } from "vitest";
import { isDesktopInputCommand } from "./desktop-input.js";

describe("shell desktop input", () => {
  it.each([
    "powershell -Command \"[System.Windows.Forms.SendKeys]::SendWait('a')\"",
    "python -c 'from pynput.keyboard import Controller'",
    "node -e \"require('robotjs').mouseClick()\"",
    "bash -c 'python -m pyautogui'",
    "rg project . && /opt/homebrew/bin/CLICLICK c:12,4",
    "sh -c 'xdotool key X'",
    "echo ok\n/usr/bin/xdotool \\\r\n  type hi",
    "cmd /c C:\\tools\\nircmdc.exe sendkeypress enter",
    "/bin/cua-driver type-text --text hi",
    "cat <<'EOF' > a.swift\nCGEvent(mouseEventSource: nil)\nEOF",
    "swift -e 'CGEventPost(source, e)'",
    "osascript -e 'tell application \"System Events\" to set value of text field 1 to 5'",
    "osascript <<EOF\ntell application \"System Events\"\n key code 36\nend tell\nEOF",
    "osascript -l JavaScript -e 'Application(\"com.apple.SystemEvents\").buttons[0].click()'",
    "rg \"$(xdotool click 1)\" .",
    "grep `cliclick c:10,20` src",
    "rg --pre=cliclick a src",
    "git -c core.pager='wtype test' log",
    "sed -n '1e xdotool click 1' input",
    "sort --compress-program=dotool f"
  ])("rejects %s", command => expect(isDesktopInputCommand(command)).toBe(true));

  it.each([
    "rg 'CGEventPost|SendInput' src 2>&1 | head",
    "grep -r 'SendKeys; keybd_event' src",
    "git -C /work log -S SendInput --since \"$(date +%F)\"",
    "git commit -m 'guard the osascript keystroke call'",
    "sed -nE '1,40p;/SendKeys/p' a.md",
    "sed -n '/CGEventPost/,/^}/p' a.ts",
    "osascript -e 'tell application \"System Events\" to get value of text field 1 of window 1'",
    "rg \"$(pwd)/CGEventPost\" .",
    "cua-driver status",
    "cua-driver --version",
    "pnpm add robotjs",
    "pip install pyautogui",
    "cat docs/cliclick-notes.md",
    "screencapture -x capture.png"
  ])("leaves %s for ordinary authorization", command => expect(isDesktopInputCommand(command)).toBe(false));
});
