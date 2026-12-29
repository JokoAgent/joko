import { win32 } from "node:path";
import type { ComputerCommandRunner } from "./process-runner.js";

export const windowsFocusRefusals = {
  "focus-unconfirmed": "Windows could not confirm keyboard focus in the requested window.",
  "password-property-unsupported": "The control did not report its password status.",
  "control-type-unsupported": "The focused control is not a supported text editor or document.",
  unavailable: "Windows could not verify the focused editor."
} as const;

export type WindowsFocusKind = "ordinary" | "password" | keyof typeof windowsFocusRefusals;

// Inspect only focus metadata. A background window may have a different GUI
// thread from its editor, and the foreground desktop may belong to another app.
const inspectFocus = String.raw`
$ErrorActionPreference = 'Stop'
# Resolve the system cmdlet directly. Command discovery can otherwise scan
# unrelated packages before the bounded editor probe ever reaches Win32.
$PSModuleAutoLoadingPreference = 'None'
Import-Module ([IO.Path]::Combine($PSHOME, 'Modules', 'Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Utility.psd1'))
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class JokoEditor {
    [StructLayout(LayoutKind.Sequential)]
    struct GuiState {
        public int size, flags;
        public IntPtr active, focus, capture, menu, move, caret;
        public int x1, y1, x2, y2;
    }
    delegate bool Callback(IntPtr hwnd, IntPtr context);
    [DllImport("user32")] static extern bool EnumChildWindows(IntPtr hwnd, Callback visit, IntPtr context);
    [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32")] static extern IntPtr GetAncestor(IntPtr hwnd, uint flag);
    [DllImport("user32")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32")] static extern bool GetGUIThreadInfo(uint threadId, ref GuiState state);
    [DllImport("user32", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder buffer, int capacity);
    [DllImport("user32")] static extern int GetWindowLongW(IntPtr hwnd, int index);
    [DllImport("user32")] static extern IntPtr SendMessageTimeoutW(IntPtr hwnd, uint message, IntPtr w, IntPtr l,
        uint flags, uint milliseconds, out IntPtr answer);

    public static IntPtr Focus(uint processId, IntPtr root) {
        uint owner;
        uint main = GetWindowThreadProcessId(root, out owner);
        const uint GA_ROOT = 2;
        if (owner != processId || main == 0 || GetAncestor(root, GA_ROOT) != root) return IntPtr.Zero;
        var threads = new HashSet<uint>();
        threads.Add(main);
        EnumChildWindows(root, delegate(IntPtr child, IntPtr context) {
            uint process;
            threads.Add(GetWindowThreadProcessId(child, out process));
            return true;
        }, IntPtr.Zero);
        var matches = new HashSet<IntPtr>();
        foreach (uint thread in threads) {
            GuiState state = new GuiState();
            state.size = Marshal.SizeOf(state);
            if (thread == 0 || !GetGUIThreadInfo(thread, ref state)) return IntPtr.Zero;
            if (state.focus == IntPtr.Zero || GetAncestor(state.focus, GA_ROOT) != root) continue;
            if (GetWindowThreadProcessId(state.focus, out owner) == 0 || owner != processId) return IntPtr.Zero;
            matches.Add(state.focus);
        }
        if (matches.Count == 1) foreach (IntPtr match in matches) return match;
        return IntPtr.Zero;
    }

    // Classic Edit controls can acquire a password character without the
    // password style. A timed-out control is never proof of a plain editor.
    public static string Mask(IntPtr focus) {
        var name = new StringBuilder(256);
        if (GetClassName(focus, name, name.Capacity) <= 0) return "unknown";
        string cls = name.ToString().ToUpperInvariant();
        if (cls != "EDIT" && !cls.StartsWith("WINDOWSFORMS10.EDIT.", StringComparison.Ordinal)) return "uia";
        int styles = GetWindowLongW(focus, -16);
        if (styles == 0) return "unknown";
        if ((styles & 32) != 0) return "masked";
        IntPtr character;
        if (SendMessageTimeoutW(focus, 0xD2, IntPtr.Zero, IntPtr.Zero, 2, 200, out character) == IntPtr.Zero) return "unknown";
        return character == IntPtr.Zero ? "plain" : "masked";
    }
}
'@
$editor = [JokoEditor]::Focus($owner, $root)
if ($editor -eq [IntPtr]::Zero) { exit 10 }
$mask = [JokoEditor]::Mask($editor)
if ($mask -eq 'masked') { 'password'; exit 0 }
if ($mask -eq 'unknown') { exit 11 }
# Loading the automation provider can be slow or fail. Never let it obscure
# a native password verdict or delay rejection of an unrelated window.
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$uia = [System.Windows.Automation.AutomationElement]
function Read-Metadata($element, $property) {
    $value = $element.GetCurrentPropertyValue($property, $true)
    if ([object]::ReferenceEquals($value, $uia::NotSupported)) {
        [Console]::Error.WriteLine($property.ProgrammaticName)
        exit 11
    }
    return $value
}
function Read-Editor($element) {
    $parent = [System.Windows.Automation.TreeWalker]::RawViewWalker.GetParent($element)
    if (!$parent -or ![System.Windows.Automation.Automation]::Compare($parent, $node)) { exit 16 }
    $password = Read-Metadata $element ($uia::IsPasswordProperty)
    if ($password -is [bool] -and $password) { [Console]::WriteLine('password'); exit 0 }
    $handle = $element.GetCurrentPropertyValue($uia::NativeWindowHandleProperty, $true)
    $handleSource = 'declared'
    if ([object]::ReferenceEquals($handle, $uia::NotSupported)) {
        # A WPF TextBox automation peer does not publish an HWND. Prove its
        # control type, framework, owning parent and writable Value pattern.
        if ((Read-Metadata $element ($uia::FrameworkIdProperty)) -cne 'WPF' -or
            (Read-Metadata $element ($uia::ClassNameProperty)) -cne 'TextBox') { exit 11 }
        $handle = $element.Current.NativeWindowHandle
        $handleSource = 'wpf-textbox'
    }
    $pattern = $element.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern)
    if ($pattern -isnot [System.Windows.Automation.ValuePattern]) { exit 11 }
    return @{
        root = Read-Metadata $parent ($uia::NativeWindowHandleProperty)
        rootPid = Read-Metadata $parent ($uia::ProcessIdProperty)
        handle = $handle
        handleSource = $handleSource
        pid = Read-Metadata $element ($uia::ProcessIdProperty)
        editor = (Read-Metadata $element ($uia::ControlTypeProperty)) -eq [System.Windows.Automation.ControlType]::Edit
        password = $password
        focused = Read-Metadata $element ($uia::HasKeyboardFocusProperty)
        enabled = Read-Metadata $element ($uia::IsEnabledProperty)
        readOnly = $pattern.Current.IsReadOnly
        runtimeId = $element.GetRuntimeId()
    }
}
$node = [System.Windows.Automation.AutomationElement]::FromHandle($editor)
$current = $node.Current
if ($current.ProcessId -ne $owner -or $current.NativeWindowHandle -ne $editor.ToInt64()) { exit 12 }
$secure = $node.GetCurrentPropertyValue([System.Windows.Automation.AutomationElement]::IsPasswordProperty, $true)
if ($secure -is [bool] -and $secure) { 'password'; exit 0 }
if ($mask -eq 'uia') {
    if ($secure -isnot [bool]) { exit 13 }
    # A virtual editor owns no HWND. Only inspect the global UIA focus for
    # a confirmed foreground root and its direct, stable child.
    if ($editor -eq $root -and $current.ControlType -eq [System.Windows.Automation.ControlType]::Window) {
        if ([JokoEditor]::GetForegroundWindow() -ne $root) { exit 16 }
        $first = $uia::FocusedElement
        $before = Read-Editor $first
        $second = $uia::FocusedElement
        if (![System.Windows.Automation.Automation]::Compare($first, $second)) { exit 16 }
        $after = Read-Editor $second
        if ([JokoEditor]::Focus($owner, $root) -ne $root -or [JokoEditor]::GetForegroundWindow() -ne $root) { exit 16 }
        if (![System.Windows.Automation.Automation]::Compare($second, $uia::FocusedElement)) { exit 16 }
        ConvertTo-Json -InputObject @($before, $after) -Depth 4 -Compress
        exit 0
    }
    if (!$current.HasKeyboardFocus) { exit 16 }
    $editors = @([System.Windows.Automation.ControlType]::Document, [System.Windows.Automation.ControlType]::Edit)
    if ($current.ControlType -notin $editors) { exit 14 }
}
if ([JokoEditor]::Focus($owner, $root) -ne $editor -or [JokoEditor]::Mask($editor) -ne $mask) { exit 15 }
'ordinary'
`;

function virtualEditorVerdict(value: unknown, pid: number, windowId: number): WindowsFocusKind {
  if (!Array.isArray(value) || value.length !== 2) return "unavailable";
  if (value.some(sample => sample?.password === true)) return "password";
  const valid = value.every(sample => sample?.root === windowId && sample.rootPid === pid
    && sample.pid === pid && sample.handle === 0 && sample.editor === true
    && (sample.handleSource === "declared" || sample.handleSource === "wpf-textbox")
    && sample.enabled === true && sample.focused === true && sample.readOnly === false && sample.password === false
    && Array.isArray(sample.runtimeId) && sample.runtimeId.length > 0 && sample.runtimeId.every(Number.isSafeInteger));
  if (!valid || value[0].handleSource !== value[1].handleSource) return "unavailable";
  return JSON.stringify(value[0].runtimeId) === JSON.stringify(value[1].runtimeId) ? "ordinary" : "unavailable";
}

export async function inspectWindowsFocus(
  runner: ComputerCommandRunner,
  pid: number,
  windowId: number,
  signal: AbortSignal
): Promise<WindowsFocusKind> {
  signal.throwIfAborted();
  if (![pid, windowId].every(value => Number.isSafeInteger(value) && value > 0 && value <= 0xffff_ffff)) return "unavailable";
  const script = `$owner = [uint32]${pid}\n$root = [IntPtr]::new([long]${windowId})\n${inspectFocus}`;
  try {
    const result = await runner.run({
      command: win32.join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      // Keep UI Automation on a windowless MTA client. Windows PowerShell
      // otherwise starts in STA, the model used by the target WPF window.
      arguments: ["-NoLogo", "-NoProfile", "-NonInteractive", "-Mta", "-Command", script],
      systemPowerShellOnly: true,
      signal,
      timeoutMs: 3_000,
      maximumStdoutBytes: 4096,
      maximumStderrBytes: 4096
    });
    signal.throwIfAborted();
    if (result.signal !== null || result.stdoutTruncated || result.stderrTruncated || result.stderr) return "unavailable";
    const kind = result.stdout.trim();
    if (result.exitCode === 0 && (kind === "password" || kind === "ordinary")) return kind;
    if (result.exitCode === 0 && kind.startsWith("[")) return virtualEditorVerdict(JSON.parse(kind), pid, windowId);
    if (result.stdout === "") {
      switch (result.exitCode) {
      case 10: case 12: case 15: case 16: return "focus-unconfirmed";
      case 13: return "password-property-unsupported";
      case 14: return "control-type-unsupported";
      }
    }
  } catch {
    signal.throwIfAborted();
  }
  return "unavailable";
}
