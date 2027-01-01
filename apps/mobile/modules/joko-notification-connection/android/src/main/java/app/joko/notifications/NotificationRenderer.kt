package app.joko.notifications

import android.annotation.SuppressLint
import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebMessage
import android.webkit.WebMessagePort
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient

private const val ORIGIN = "https://joko-linkspan.invalid"
private const val FRAME_LIMIT = 1_048_576

/**
 * A notification listener must not enqueue transport writes on Fabric's paused
 * view command queue. The selected, bundled Linkspan runtime gets a private
 * port at its exact origin, with no JavascriptInterface or UI navigation.
 * All access (including teardown) is serialized on the Android main looper.
 */
internal class NotificationRenderer(
  context: Context,
  val occurrence: Int,
  private val emit: (String) -> Unit
) {
  private val host = WebView(context.applicationContext)
  private var port: WebMessagePort? = null
  private var closed = false

  @SuppressLint("SetJavaScriptEnabled")
  fun load(html: String) {
    check(!closed && html.length in 1..120_000_000)
    host.settings.apply {
      javaScriptEnabled = true
      allowFileAccess = false
      allowContentAccess = false
      domStorageEnabled = false
      mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
      javaScriptCanOpenWindowsAutomatically = false
    }
    host.webViewClient = object : WebViewClient() {
      override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
      override fun onPageFinished(view: WebView, url: String) {
        if (closed || port != null) return
        if (url != ORIGIN && url != "$ORIGIN/") { fail(); return }
        try {
          val channel = host.createWebMessageChannel()
          port = channel[0]
          channel[0].setWebMessageCallback(object : WebMessagePort.WebMessageCallback() {
            override fun onMessage(sender: WebMessagePort, message: WebMessage) {
              if (closed || port !== channel[0]) return
              val frame = message.data
              if (frame == null || frame.length !in 1..FRAME_LIMIT) { fail(); return }
              emit(frame)
            }
          })
          host.postWebMessage(WebMessage("notification", arrayOf(channel[1])), Uri.parse(ORIGIN))
        } catch (_: Exception) { fail() }
      }

      override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
        fail()
        return true
      }
    }
    host.loadDataWithBaseURL("$ORIGIN/", html, "text/html", "UTF-8", null)
  }

  fun send(frame: String) {
    check(!closed && frame.length in 1..(FRAME_LIMIT + 128))
    checkNotNull(port).postMessage(WebMessage(frame))
  }

  private fun fail() {
    if (closed) return
    close()
    emit("""{"type":"failure"}""")
  }

  fun close() {
    if (closed) return
    closed = true
    runCatching { port?.close() }
    port = null
    // A renderer callback may be on the stack. Release the WebView after it returns.
    Handler(Looper.getMainLooper()).post { host.destroy() }
  }
}
