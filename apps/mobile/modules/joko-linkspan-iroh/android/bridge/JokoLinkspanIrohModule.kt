package app.joko.linkspan

import android.os.Build
import computer.iroh.IrohAndroid
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import org.json.JSONObject

class LinkspanIrohModule : Module() {
  private val state = Any()
  private val cleanup = CoroutineScope(SupervisorJob() + Dispatchers.IO)
  private val supported = Build.VERSION.SDK_INT >= 24 &&
    Build.SUPPORTED_ABIS.any { it in BuildConfig.LINKSPAN_IROH_ABIS.split(',') }
  private var generation = 0
  private var destroyed = false
  private var engine: LinkspanIrohEngine? = null
  private var retiring: Deferred<Unit>? = null

  override fun definition() = ModuleDefinition {
    Name("LinkspanIroh")
    Function("isAvailable") { synchronized(state) { supported && !destroyed } }
    Function("suspendGeneration") { occurrence: Int -> advance(occurrence); Unit }
    AsyncFunction("requestScoped") Coroutine { occurrence: Int, message: String ->
      request(occurrence, message)
    }
    // Keep the installed bridge shape for clients from before scoped requests.
    AsyncFunction("request") Coroutine { message: String ->
      request(synchronized(state) { generation }, message)
    }
    AsyncFunction("dispose") Coroutine { -> synchronized(state) { retireLocked() }?.await(); Unit }
    OnDestroy {
      val pending = synchronized(state) {
        destroyed = true
        retireLocked()
      }
      if (pending == null) cleanup.cancel() else pending.invokeOnCompletion { cleanup.cancel() }
    }
  }

  private fun advance(occurrence: Int): Boolean = synchronized(state) {
    if (destroyed || occurrence < generation) return false
    if (occurrence > generation) {
      generation = occurrence
      retireLocked()
    }
    true
  }

  private fun retireLocked(): Deferred<Unit>? {
    val previous = engine ?: return retiring
    engine = null
    val older = retiring
    return cleanup.async {
      older?.await()
      previous.dispose()
    }.also { retiring = it }
  }

  private suspend fun engineFor(occurrence: Int, mayOpen: Boolean): LinkspanIrohEngine? {
    while (true) {
      val pending = synchronized(state) {
        if (!supported || destroyed || occurrence != generation) return null
        retiring ?: return engine ?: if (!mayOpen) null else {
          LinkspanIrohEngine {
            IrohAndroid.installAndroidContext(requireNotNull(appContext.reactContext).applicationContext)
          }.also { engine = it }
        }
      }
      pending.await()
      synchronized(state) { if (retiring === pending) retiring = null }
    }
  }

  private suspend fun request(occurrence: Int, message: String): String {
    if (message.length > 800_000) return failure("resource_exhausted")
    if (!advance(occurrence)) return failure("closed")
    return try {
      val method = JSONObject(message).optString("method")
      val selected = engineFor(occurrence, method == "identity" || method == "connect") ?: return failure("closed")
      val result = selected.request(message)
      synchronized(state) {
        if (occurrence == generation && engine === selected && !destroyed) result else failure("closed")
      }
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      failure("unavailable")
    }
  }

  private fun failure(code: String): String = "{\"success\":false,\"code\":\"$code\"}"
}
