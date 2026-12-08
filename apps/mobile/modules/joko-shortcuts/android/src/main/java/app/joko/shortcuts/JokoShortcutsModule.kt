package app.joko.shortcuts

import android.app.KeyguardManager
import android.content.Context
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class JokoShortcutsModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("JokoShortcuts")

    Events("onForegroundAction", "onShortcutRequest", "onShortcutRequestCancelled")

    Function("writeCatalog") { json: String ->
      val context = appContext.reactContext ?: return@Function false
      val written = JokoShortcutsCatalog.writeRaw(context, json)
      if (written) {
        JokoShortcutManager.syncFromCatalog(context, JokoShortcutsCatalog.parse(json))
      }
      written
    }

    Function("readCatalog") {
      val context = appContext.reactContext ?: return@Function null
      JokoShortcutsCatalog.readRaw(context)
    }

    Function("clearCatalog") {
      val context = appContext.reactContext ?: return@Function null
      JokoShortcutsCatalog.clear(context)
      JokoShortcutManager.clearDynamicShortcutsAndRefreshTiles(context)
      null
    }

    Function("consumePendingForegroundActions") {
      emptyList<Map<String, Any?>>()
    }

    Function("consumePendingRequests") {
      emptyList<Map<String, Any?>>()
    }

    Function("isRequestPending") { _: String ->
      false
    }

    AsyncFunction("resolveRequest") { _: String, _: String ->
      false
    }

    Function("cleanupAttachments") { _: String ->
      null
    }

    Function("reloadControls") {
      val context = appContext.reactContext ?: return@Function null
      JokoShortcutManager.refreshTiles(context)
      null
    }

    AsyncFunction("isProtectedDataAvailable") {
      val context = appContext.reactContext ?: return@AsyncFunction true
      val keyguard = context.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
      keyguard?.isDeviceLocked != true
    }
  }
}
