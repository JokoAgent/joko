using System;
using System.Collections.Generic;

internal static class WindowsFunctionKeyFixture
{
    public static void Main()
    {
        const uint AltDown = 0x20;
        const int F8 = 0x77;
        const int MouseLeft = 0x01;
        const int GamepadA = 0xC3;
        const int RightControl = 0xA3;
        const int LetterA = 0x41;
        var physicalState = new HashSet<int> { F8 };
        Func<int, bool> isKeyDown = physicalState.Contains;

        Check(!JokoFunctionKeyListener.HasShortcutConflict(0, F8, isKeyDown),
            "The function key itself should not block a bare shortcut.");
        physicalState.Add(MouseLeft);
        physicalState.Add(GamepadA);
        Check(!JokoFunctionKeyListener.HasShortcutConflict(0, F8, isKeyDown),
            "Mouse and gamepad buttons should not block a keyboard shortcut.");
        physicalState.Add(RightControl);
        Check(JokoFunctionKeyListener.HasShortcutConflict(0, F8, isKeyDown),
            "A held modifier should block the shortcut even when its key-down event was missed.");
        physicalState.Remove(RightControl);
        Check(JokoFunctionKeyListener.HasShortcutConflict(AltDown, F8, key => false),
            "The Windows Alt context flag should block the shortcut even when key polling returns zero.");
        physicalState.Add(LetterA);
        Check(JokoFunctionKeyListener.HasShortcutConflict(0, F8, isKeyDown),
            "An ordinary held key should block the shortcut even when its key-down event was missed.");
        physicalState.Remove(LetterA);
        Check(!JokoFunctionKeyListener.HasShortcutConflict(0, F8, isKeyDown),
            "A bare shortcut should work as soon as the other keyboard key is released.");

        Console.WriteLine("Verified bare function keys, missed modifier and ordinary key edges, and the Windows Alt context flag.");
    }

    private static void Check(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }
}
