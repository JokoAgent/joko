package app.joko.notifications

import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.Looper
import expo.modules.kotlin.functions.Queues
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.TimeZone

private const val PREFS = "joko_notification_connection"

internal fun preferences(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

class JokoNotificationConnectionModule : Module() {
  private val context get() = requireNotNull(appContext.reactContext).applicationContext
  private var owner: String? = null
  private var renderer: NotificationRenderer? = null

  override fun definition() = ModuleDefinition {
    Name("JokoNotificationConnection")
    Events("onPaused", "onTransportFrame")
    AsyncFunction("prepareRenderer") { occurrence: Int, html: String ->
      renderer?.close()
      val next = NotificationRenderer(context, occurrence) { frame ->
        if (renderer?.occurrence == occurrence) sendEvent("onTransportFrame", mapOf("occurrence" to occurrence, "frame" to frame))
      }
      renderer = next
      try { next.load(html) } catch (error: Exception) {
        renderer = null
        next.close()
        throw error
      }
    }.runOnQueue(Queues.MAIN)
    AsyncFunction("writeRenderer") { occurrence: Int, frame: String ->
      checkNotNull(renderer?.takeIf { it.occurrence == occurrence }).send(frame)
    }.runOnQueue(Queues.MAIN)
    AsyncFunction("closeRenderer") { occurrence: Int ->
      if (renderer?.occurrence == occurrence) {
        renderer?.close()
        renderer = null
      }
    }.runOnQueue(Queues.MAIN)
    Function("permitted") { session: String ->
      NotificationConnectionService.owns(session) &&
        context.getSystemService(NotificationManager::class.java)?.areNotificationsEnabled() == true
    }

    AsyncFunction("settings") {
      val app = context
      val locales = app.resources.configuration.locales
      val china = (0 until locales.size()).any { locales[it].country == "CN" } ||
        TimeZone.getDefault().id in setOf("Asia/Shanghai", "Asia/Chongqing")
      val google = runCatching { app.packageManager.getApplicationInfo("com.google.android.gms", 0).enabled }.getOrDefault(false)
      mapOf("mode" to preferences(app).getString("mode", "auto"), "automatic" to china, "fcm" to google)
    }
    AsyncFunction("setMode") { mode: String ->
      require(mode in setOf("auto", "on", "off"))
      check(preferences(context).edit().putString("mode", mode).commit())
    }
    AsyncFunction("start") { session: String, title: String, stop: String, promise: Promise ->
      val app = context
      if (preferences(app).getString("mode", "auto") == "off" ||
          app.getSystemService(NotificationManager::class.java)?.areNotificationsEnabled() != true) {
        promise.reject("NOTIFICATIONS_DISABLED", "Notifications are disabled.", null)
        return@AsyncFunction
      }
      val connection = NotificationConnection(session, title, stop, promise, read = {
        val react = appContext.reactContext
        check(react is ReactContext && react.hasActiveReactInstance())
        // Keep React Native's timers live for the paired read even when the
        // Activity has paused. Only the ephemeral listener id crosses the bridge.
        val data = Arguments.createMap().apply { putString("session", session) }
        HeadlessJsTaskContext.getInstance(react).startTask(
          HeadlessJsTaskConfig("JokoReadNotification", data, 30_000L, true)
        )
      }, paused = {
        sendEvent("onPaused", mapOf("session" to session))
      })
      owner = session
      NotificationConnectionService.install(connection)
      try {
        val intent = Intent(app, NotificationConnectionService::class.java).putExtra("session", session)
        if (Build.VERSION.SDK_INT >= 26) app.startForegroundService(intent) else app.startService(intent)
      } catch (error: Exception) {
        NotificationConnectionService.release(session)
        connection.fail()
      }
    }
    Function("stop") { session: String ->
      if (NotificationConnectionService.release(session)) {
        context.stopService(Intent(context, NotificationConnectionService::class.java))
      }
      if (owner == session) owner = null
    }
    OnDestroy {
      Handler(Looper.getMainLooper()).post {
        renderer?.close()
        renderer = null
      }
      val session = owner
      if (session != null && NotificationConnectionService.release(session)) {
        appContext.reactContext?.let { it.stopService(Intent(it, NotificationConnectionService::class.java)) }
      }
    }
  }
}
