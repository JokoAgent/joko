package app.joko.shortcuts

import android.app.PendingIntent
import android.content.Intent
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService

abstract class JokoQuickSettingsTileBase(private val requestCode: Int) : TileService() {
  protected abstract fun buildLaunchIntent(): Intent
  protected abstract fun applyTilePresentation(tile: Tile, catalog: ShortcutCatalogSnapshot?)

  override fun onStartListening() {
    super.onStartListening()
    val tile = qsTile ?: return
    val catalog = JokoShortcutsCatalog.load(this)
    applyTilePresentation(tile, catalog)
    tile.updateTile()
  }

  override fun onClick() {
    super.onClick()
    val launch = {
      val intent = buildLaunchIntent().apply {
        addFlags(
          Intent.FLAG_ACTIVITY_NEW_TASK or
            Intent.FLAG_ACTIVITY_CLEAR_TOP or
            Intent.FLAG_ACTIVITY_SINGLE_TOP,
        )
      }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
        val pending = PendingIntent.getActivity(
          this,
          requestCode,
          intent,
          PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        startActivityAndCollapse(pending)
      } else {
        @Suppress("DEPRECATION")
        startActivityAndCollapse(intent)
      }
    }

    if (isLocked) {
      unlockAndRun(launch)
    } else {
      launch()
    }
  }
}

class JokoVoiceNewTaskTileService : JokoQuickSettingsTileBase(requestCode = 4101) {
  override fun buildLaunchIntent(): Intent =
    JokoShortcutManager.createLaunchIntent(
      context = this,
      action = JokoShortcutsCatalog.ACTION_VOICE_NEW_TASK,
    )

  override fun applyTilePresentation(tile: Tile, catalog: ShortcutCatalogSnapshot?) {
    tile.state = Tile.STATE_INACTIVE
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      val node = JokoShortcutsCatalog.primaryOnlineNode(catalog)
      tile.subtitle = node?.name ?: getString(R.string.joko_tile_voice_new_task_subtitle)
    }
  }
}

class JokoVoiceCallTileService : JokoQuickSettingsTileBase(requestCode = 4102) {
  override fun buildLaunchIntent(): Intent =
    JokoShortcutManager.createLaunchIntent(
      context = this,
      action = JokoShortcutsCatalog.ACTION_VOICE_CALL,
    )

  override fun applyTilePresentation(tile: Tile, catalog: ShortcutCatalogSnapshot?) {
    tile.state = Tile.STATE_INACTIVE
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      val partner = JokoShortcutsCatalog.defaultPartner(catalog)
      tile.subtitle = partner?.name ?: getString(R.string.joko_tile_voice_call_subtitle)
    }
  }
}

class JokoPendingTasksTileService : JokoQuickSettingsTileBase(requestCode = 4103) {
  override fun buildLaunchIntent(): Intent =
    JokoShortcutManager.createLaunchIntent(
      context = this,
      action = JokoShortcutsCatalog.ACTION_OPEN_DESTINATION,
      destination = "pending-tasks",
    )

  override fun applyTilePresentation(tile: Tile, catalog: ShortcutCatalogSnapshot?) {
    val status = catalog?.taskStatus
    val needsAttention = status != null && (status.waitingCount > 0 || status.unreadCount > 0)
    tile.state = if (needsAttention) Tile.STATE_ACTIVE else Tile.STATE_INACTIVE

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      tile.subtitle = when {
        status == null -> getString(R.string.joko_tile_pending_tasks_subtitle)
        status.waitingCount > 0 -> getString(R.string.joko_tile_status_waiting, status.waitingCount)
        status.unreadCount > 0 -> getString(R.string.joko_tile_status_unread, status.unreadCount)
        status.runningCount > 0 -> getString(R.string.joko_tile_status_running, status.runningCount)
        else -> getString(R.string.joko_tile_status_all_clear)
      }
    }
  }
}
