package app.joko.notifications

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import expo.modules.kotlin.Promise

internal class NotificationConnection(
  val id: String,
  val title: String,
  val stop: String,
  private var start: Promise?,
  val read: () -> Unit,
  val paused: () -> Unit
) {
  @Synchronized fun ready() { start?.resolve(null); start = null }
  @Synchronized fun fail() {
    start?.reject("CONNECTION_STOPPED", "The Android notification connection stopped.", null)
    start = null
  }
}

/** The Activity starts this service while visible. No credential, route,
 * task text or sender data is put in a start command or persisted here. */
class NotificationConnectionService : Service() {
  companion object {
    private const val CHANNEL = "joko-notification-connection"
    private const val PAUSE = "app.joko.notifications.PAUSE"
    private const val ID = 7928
    @Volatile private var active: NotificationConnection? = null
    @Synchronized internal fun install(connection: NotificationConnection) {
      active?.fail()
      active = connection
    }
    internal fun owns(id: String): Boolean = active?.id == id
    @Synchronized internal fun release(id: String): Boolean {
      val connection = active ?: return false
      if (connection.id != id) return false
      active = null
      connection.fail()
      return true
    }
  }

  private val handler = Handler(Looper.getMainLooper())
  private var session: String? = null
  private val tick = object : Runnable {
    override fun run() {
      val connection = active ?: return
      if (connection.id != session) return
      if (getSystemService(NotificationManager::class.java)?.areNotificationsEnabled() != true) {
        pause(connection, false)
        return
      }
      try {
        connection.read()
      } catch (_: Exception) {
        pause(connection, false)
        return
      }
      handler.postDelayed(this, 10_000L)
    }
  }

  override fun onBind(intent: Intent?) = null

  private fun pause(connection: NotificationConnection, persist: Boolean) {
    if (!release(connection.id)) return
    if (persist) preferences(this).edit().putString("mode", "off").apply()
    connection.paused()
    stopForeground(STOP_FOREGROUND_REMOVE)
    stopSelf()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val connection = active
    if (connection == null) {
      stopSelf(startId)
      return START_NOT_STICKY
    }
    if (intent == null || intent.getStringExtra("session") != connection.id) return START_NOT_STICKY
    if (intent.action == PAUSE) {
      pause(connection, true)
      return START_NOT_STICKY
    }
    session = connection.id
    try {
      val manager = requireNotNull(getSystemService(NotificationManager::class.java))
      val builder = if (Build.VERSION.SDK_INT >= 26) {
        manager.createNotificationChannel(NotificationChannel(CHANNEL, connection.title, NotificationManager.IMPORTANCE_LOW))
        Notification.Builder(this, CHANNEL)
      } else Notification.Builder(this)
      val stopIntent = Intent(this, NotificationConnectionService::class.java).setAction(PAUSE).putExtra("session", connection.id)
      val stop = PendingIntent.getService(this, connection.id.hashCode(), stopIntent, PendingIntent.FLAG_IMMUTABLE)
      val notification = builder.setSmallIcon(android.R.drawable.stat_notify_chat)
        .setContentTitle(connection.title).setOngoing(true).setOnlyAlertOnce(true)
        .setVisibility(Notification.VISIBILITY_PRIVATE)
        .addAction(Notification.Action.Builder(android.R.drawable.ic_menu_close_clear_cancel, connection.stop, stop).build())
        .build()
      startForeground(ID, notification)
      handler.removeCallbacks(tick)
      handler.postDelayed(tick, 10_000L)
      connection.ready()
    } catch (error: Exception) {
      release(connection.id)
      stopSelf(startId)
    }
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    handler.removeCallbacks(tick)
    val current = active
    if (current != null && current.id == session && release(current.id)) current.paused()
    super.onDestroy()
  }
}
