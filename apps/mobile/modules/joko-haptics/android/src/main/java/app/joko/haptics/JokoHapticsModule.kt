package app.joko.haptics

import android.os.Build
import android.view.HapticFeedbackConstants
import expo.modules.kotlin.functions.Queues
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class JokoHapticsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("JokoHaptics")

    AsyncFunction("play") { kind: String -> play(kind) }.runOnQueue(Queues.MAIN)
  }

  private fun play(kind: String): Boolean {
    val view = appContext.currentActivity?.window?.decorView ?: return false
    if (!view.isAttachedToWindow || !view.hasWindowFocus() || !view.isHapticFeedbackEnabled) return false
    val effect = when (kind) {
      "selection" -> HapticFeedbackConstants.CLOCK_TICK
      "read" -> HapticFeedbackConstants.KEYBOARD_TAP
      "commit" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
        HapticFeedbackConstants.CONFIRM
      } else {
        HapticFeedbackConstants.LONG_PRESS
      }
      else -> return false
    }
    return view.performHapticFeedback(effect)
  }
}
