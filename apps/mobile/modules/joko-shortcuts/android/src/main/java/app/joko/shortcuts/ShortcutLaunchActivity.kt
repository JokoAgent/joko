package app.joko.shortcuts

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.util.Log

class ShortcutLaunchActivity : Activity() {
  companion object {
    private const val TAG = "JokoShortcuts"
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    handleIncoming(intent)
    finish()
  }

  override fun onNewIntent(intent: Intent?) {
    super.onNewIntent(intent)
    handleIncoming(intent)
    finish()
  }

  private fun handleIncoming(incoming: Intent?) {
    val action = incoming?.action ?: return
    val uri = JokoShortcutsCatalog.buildDeepLinkUri(
      context = this,
      action = action,
      profileId = incoming.getStringExtra(JokoShortcutsCatalog.EXTRA_PROFILE_ID),
      nodeName = incoming.getStringExtra(JokoShortcutsCatalog.EXTRA_NODE_NAME),
      partnerId = incoming.getStringExtra(JokoShortcutsCatalog.EXTRA_PARTNER_ID),
      destination = incoming.getStringExtra(JokoShortcutsCatalog.EXTRA_DESTINATION),
      draft = incoming.getStringExtra(JokoShortcutsCatalog.EXTRA_DRAFT),
    )

    if (uri == null) {
      Log.w(TAG, "Ignoring unsupported shortcut action: $action")
      return
    }

    val launch = Intent(Intent.ACTION_VIEW, uri).apply {
      setPackage(packageName)
      addFlags(
        Intent.FLAG_ACTIVITY_NEW_TASK or
          Intent.FLAG_ACTIVITY_CLEAR_TOP or
          Intent.FLAG_ACTIVITY_SINGLE_TOP,
      )
    }

    try {
      startActivity(launch)
    } catch (error: Exception) {
      Log.w(TAG, "Unable to open Joko shortcut deep link", error)
    }
  }
}
