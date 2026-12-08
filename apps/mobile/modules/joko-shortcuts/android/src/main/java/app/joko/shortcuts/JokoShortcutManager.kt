package app.joko.shortcuts

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import android.service.quicksettings.TileService
import android.util.Log
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat

object JokoShortcutManager {
  private const val TAG = "JokoShortcuts"

  private const val DYNAMIC_PARTNER_ID = "joko_dynamic_voice_call_partner"
  private const val DYNAMIC_NODE_DESKTOP_ID = "joko_dynamic_remote_desktop"
  private const val DYNAMIC_USAGE_ID = "joko_dynamic_usage"

  fun createLaunchIntent(
    context: Context,
    action: String,
    profileId: String? = null,
    nodeName: String? = null,
    partnerId: String? = null,
    destination: String? = null,
    draft: String? = null,
  ): Intent = Intent(context, ShortcutLaunchActivity::class.java).apply {
    this.action = action
    if (!profileId.isNullOrBlank()) putExtra(JokoShortcutsCatalog.EXTRA_PROFILE_ID, profileId)
    if (!nodeName.isNullOrBlank()) putExtra(JokoShortcutsCatalog.EXTRA_NODE_NAME, nodeName)
    if (!partnerId.isNullOrBlank()) putExtra(JokoShortcutsCatalog.EXTRA_PARTNER_ID, partnerId)
    if (!destination.isNullOrBlank()) putExtra(JokoShortcutsCatalog.EXTRA_DESTINATION, destination)
    if (!draft.isNullOrBlank()) putExtra(JokoShortcutsCatalog.EXTRA_DRAFT, draft)
  }

  fun syncFromCatalog(context: Context, snapshot: ShortcutCatalogSnapshot?) {
    val appContext = context.applicationContext
    updateDynamicShortcuts(appContext, snapshot)
    refreshTiles(appContext)
  }

  fun clearDynamicShortcutsAndRefreshTiles(context: Context) {
    val appContext = context.applicationContext
    try {
      ShortcutManagerCompat.removeAllDynamicShortcuts(appContext)
    } catch (error: Exception) {
      Log.w(TAG, "Failed to clear dynamic shortcuts", error)
    }
    refreshTiles(appContext)
  }

  private fun updateDynamicShortcuts(context: Context, snapshot: ShortcutCatalogSnapshot?) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N_MR1) return
    if (snapshot == null || snapshot.ownerKey.isNullOrBlank()) {
      try {
        ShortcutManagerCompat.removeAllDynamicShortcuts(context)
      } catch (_: Exception) {
      }
      return
    }

    val dynamic = ArrayList<ShortcutInfoCompat>(2)

    val primaryNode = JokoShortcutsCatalog.primaryOnlineNode(snapshot)
    if (primaryNode != null) {
      val shortLabel = context.getString(R.string.joko_shortcut_remote_desktop_short)
      val longLabel = context.getString(
        R.string.joko_shortcut_remote_desktop_named,
        primaryNode.name,
      )
      dynamic.add(
        ShortcutInfoCompat.Builder(context, DYNAMIC_NODE_DESKTOP_ID)
          .setShortLabel(shortLabel)
          .setLongLabel(longLabel)
          .setIcon(IconCompat.createWithResource(context, R.drawable.ic_joko_shortcut_desktop))
          .setRank(0)
          .setIntent(
            createLaunchIntent(
              context = context,
              action = JokoShortcutsCatalog.ACTION_OPEN_DESTINATION,
              destination = "remote-desktop",
              profileId = primaryNode.id,
              nodeName = primaryNode.name,
            ),
          )
          .build(),
      )
    } else {
      dynamic.add(
        ShortcutInfoCompat.Builder(context, DYNAMIC_USAGE_ID)
          .setShortLabel(context.getString(R.string.joko_shortcut_usage_short))
          .setLongLabel(context.getString(R.string.joko_shortcut_usage_long))
          .setIcon(IconCompat.createWithResource(context, R.drawable.ic_joko_shortcut_usage))
          .setRank(0)
          .setIntent(
            createLaunchIntent(
              context = context,
              action = JokoShortcutsCatalog.ACTION_OPEN_DESTINATION,
              destination = "usage",
            ),
          )
          .build(),
      )
    }

    val secondPartner = JokoShortcutsCatalog.secondaryPartner(snapshot)
    if (secondPartner != null) {
      val label = context.getString(R.string.joko_shortcut_call_named, secondPartner.name)
      dynamic.add(
        ShortcutInfoCompat.Builder(context, DYNAMIC_PARTNER_ID)
          .setShortLabel(secondPartner.name)
          .setLongLabel(label)
          .setIcon(IconCompat.createWithResource(context, R.drawable.ic_joko_shortcut_voice_call))
          .setRank(1)
          .setIntent(
            createLaunchIntent(
              context = context,
              action = JokoShortcutsCatalog.ACTION_VOICE_CALL,
              partnerId = secondPartner.partnerId,
            ),
          )
          .build(),
      )
    }

    try {
      val maxCount = ShortcutManagerCompat.getMaxShortcutCountPerActivity(context).coerceAtLeast(1)
      val staticCount = ShortcutManagerCompat.getShortcuts(
        context,
        ShortcutManagerCompat.FLAG_MATCH_MANIFEST,
      ).size
      val dynamicBudget = (maxCount - staticCount).coerceAtLeast(1)
      ShortcutManagerCompat.setDynamicShortcuts(context, dynamic.take(dynamicBudget))
    } catch (error: Exception) {
      Log.w(TAG, "Failed to publish dynamic shortcuts", error)
    }
  }

  fun refreshTiles(context: Context) {
    val services = listOf(
      JokoVoiceNewTaskTileService::class.java,
      JokoVoiceCallTileService::class.java,
      JokoPendingTasksTileService::class.java,
    )
    for (serviceClass in services) {
      try {
        TileService.requestListeningState(context, ComponentName(context, serviceClass))
      } catch (_: Exception) {
      }
    }
  }
}
