package app.joko.shortcuts

import android.content.Context
import android.net.Uri
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.UUID

data class ShortcutNode(
  val id: String,
  val name: String,
  val online: Boolean,
  val platform: String,
)

data class ShortcutPartner(
  val id: String,
  val partnerId: String,
  val name: String,
  val profileId: String,
  val hostName: String,
  val hostOnline: Boolean,
  val isDefault: Boolean,
)

data class ShortcutTaskStatus(
  val waitingCount: Int,
  val unreadCount: Int,
  val runningCount: Int,
  val topTaskTitle: String?,
  val topTaskNodeName: String?,
  val topTaskLink: String?,
)

data class ShortcutCatalogSnapshot(
  val version: Int,
  val updatedAtMs: Double,
  val ownerKey: String?,
  val defaultProfileId: String?,
  val nodes: List<ShortcutNode>,
  val partners: List<ShortcutPartner>,
  val taskStatus: ShortcutTaskStatus?,
)

object JokoShortcutsCatalog {
  const val CATALOG_FILE_NAME = "joko-shortcuts-catalog.json"

  const val ACTION_VOICE_NEW_TASK = "app.joko.action.VOICE_NEW_TASK"
  const val ACTION_VOICE_CALL = "app.joko.action.VOICE_CALL"
  const val ACTION_NEW_TASK = "app.joko.action.NEW_TASK"
  const val ACTION_OPEN_DESTINATION = "app.joko.action.OPEN_DESTINATION"

  const val EXTRA_PROFILE_ID = "profile_id"
  const val EXTRA_NODE_NAME = "node_name"
  const val EXTRA_PARTNER_ID = "partner_id"
  const val EXTRA_DESTINATION = "destination"
  const val EXTRA_DRAFT = "draft"

  val ALLOWED_DESTINATIONS: Set<String> = setOf(
    "pending-tasks",
    "new-task",
    "remote-desktop",
    "usage",
    "automations",
    "home",
  )

  private const val MAX_ID_LENGTH = 160
  private const val MAX_LABEL_LENGTH = 160
  private const val MAX_DRAFT_LENGTH = 4000

  fun catalogFile(context: Context): File = File(context.filesDir, CATALOG_FILE_NAME)

  fun writeRaw(context: Context, json: String): Boolean {
    return try {
      val file = catalogFile(context)
      file.parentFile?.mkdirs()
      val tmp = File(file.parentFile, "${file.name}.tmp")
      tmp.writeText(json, Charsets.UTF_8)
      if (!tmp.renameTo(file)) {
        file.delete()
        if (!tmp.renameTo(file)) {
          tmp.delete()
          return false
        }
      }
      true
    } catch (_: Exception) {
      false
    }
  }

  fun readRaw(context: Context): String? {
    return try {
      val file = catalogFile(context)
      if (file.exists()) file.readText(Charsets.UTF_8) else null
    } catch (_: Exception) {
      null
    }
  }

  fun clear(context: Context) {
    try {
      catalogFile(context).delete()
    } catch (_: Exception) {
    }
  }

  fun load(context: Context): ShortcutCatalogSnapshot? = parse(readRaw(context))

  fun parse(raw: String?): ShortcutCatalogSnapshot? {
    if (raw.isNullOrBlank()) return null
    return try {
      val obj = JSONObject(raw)
      val nodes = parseNodes(obj.optJSONArray("nodes"))
      val partners = parsePartners(obj.optJSONArray("partners"))
      val taskStatus = obj.optJSONObject("taskStatus")?.let { status ->
        ShortcutTaskStatus(
          waitingCount = status.optInt("waitingCount", 0).coerceAtLeast(0),
          unreadCount = status.optInt("unreadCount", 0).coerceAtLeast(0),
          runningCount = status.optInt("runningCount", 0).coerceAtLeast(0),
          topTaskTitle = status.optNullableString("topTaskTitle"),
          topTaskNodeName = status.optNullableString("topTaskNodeName"),
          topTaskLink = status.optNullableString("topTaskLink"),
        )
      }
      ShortcutCatalogSnapshot(
        version = obj.optInt("version", 1),
        updatedAtMs = obj.optDouble("updatedAtMs", 0.0),
        ownerKey = obj.optNullableString("ownerKey"),
        defaultProfileId = obj.optNullableString("defaultProfileId"),
        nodes = nodes,
        partners = partners,
        taskStatus = taskStatus,
      )
    } catch (_: Exception) {
      null
    }
  }

  private fun parseNodes(array: JSONArray?): List<ShortcutNode> {
    if (array == null) return emptyList()
    val result = ArrayList<ShortcutNode>(array.length())
    for (index in 0 until array.length()) {
      val item = array.optJSONObject(index) ?: continue
      val id = item.optNullableString("id") ?: continue
      val name = item.optNullableString("name") ?: id
      result.add(
        ShortcutNode(
          id = id,
          name = name,
          online = item.optBoolean("online", false),
          platform = item.optNullableString("platform") ?: "",
        ),
      )
    }
    return result
  }

  private fun parsePartners(array: JSONArray?): List<ShortcutPartner> {
    if (array == null) return emptyList()
    val result = ArrayList<ShortcutPartner>(array.length())
    for (index in 0 until array.length()) {
      val item = array.optJSONObject(index) ?: continue
      val id = item.optNullableString("id") ?: continue
      val partnerId = item.optNullableString("partnerId") ?: id
      val name = item.optNullableString("name") ?: id
      result.add(
        ShortcutPartner(
          id = id,
          partnerId = partnerId,
          name = name,
          profileId = item.optNullableString("profileId") ?: "",
          hostName = item.optNullableString("hostName") ?: "",
          hostOnline = item.optBoolean("hostOnline", false),
          isDefault = item.optBoolean("isDefault", false),
        ),
      )
    }
    return result
  }

  private fun JSONObject.optNullableString(key: String): String? {
    if (!has(key) || isNull(key)) return null
    val value = optString(key, "").trim()
    return value.ifEmpty { null }
  }

  fun primaryOnlineNode(snapshot: ShortcutCatalogSnapshot?): ShortcutNode? {
    if (snapshot == null) return null
    val online = snapshot.nodes.filter { it.online }
    if (online.isEmpty()) return null
    val preferred = snapshot.defaultProfileId?.let { id -> online.firstOrNull { it.id == id } }
    return preferred ?: online.first()
  }

  fun defaultPartner(snapshot: ShortcutCatalogSnapshot?): ShortcutPartner? {
    if (snapshot == null || snapshot.partners.isEmpty()) return null
    return snapshot.partners.firstOrNull { it.isDefault } ?: snapshot.partners.first()
  }

  fun secondaryPartner(snapshot: ShortcutCatalogSnapshot?): ShortcutPartner? {
    if (snapshot == null || snapshot.partners.size < 2) return null
    val primary = defaultPartner(snapshot)
    return snapshot.partners.firstOrNull { it.id != primary?.id }
  }

  fun resolveUrlScheme(context: Context): String {
    val configured = try {
      context.getString(R.string.joko_shortcuts_scheme).trim()
    } catch (_: Exception) {
      ""
    }
    return sanitizeScheme(configured)
  }

  fun sanitizeScheme(raw: String?): String {
    val cleaned = raw?.trim()?.lowercase() ?: ""
    if (cleaned.isNotEmpty() && cleaned.matches(Regex("^[a-z][a-z0-9+.-]{0,31}$"))) {
      return cleaned
    }
    return "joko"
  }

  fun sanitizeParam(raw: String?, maxLength: Int = MAX_ID_LENGTH): String? {
    val trimmed = raw?.trim() ?: return null
    if (trimmed.isEmpty()) return null
    return if (trimmed.length > maxLength) trimmed.substring(0, maxLength) else trimmed
  }

  fun normalizeDestination(raw: String?): String {
    val normalized = raw?.trim()?.lowercase() ?: return "pending-tasks"
    return if (normalized in ALLOWED_DESTINATIONS) normalized else "pending-tasks"
  }

  fun buildDeepLinkString(
    scheme: String,
    action: String,
    profileId: String? = null,
    nodeName: String? = null,
    partnerId: String? = null,
    destination: String? = null,
    draft: String? = null,
    nonce: String = UUID.randomUUID().toString(),
  ): String? {
    val safeScheme = sanitizeScheme(scheme)
    val params = LinkedHashMap<String, String>()
    val routePath = when (action) {
      ACTION_VOICE_NEW_TASK -> {
        sanitizeParam(profileId)?.takeIf { it != "auto" }?.let { params["profileId"] = it }
        sanitizeParam(nodeName, MAX_LABEL_LENGTH)?.let { params["nodeName"] = it }
        sanitizeParam(draft, MAX_DRAFT_LENGTH)?.let { params["initialText"] = it }
        "voice-new-task"
      }
      ACTION_VOICE_CALL -> {
        sanitizeParam(partnerId)?.takeIf { it != "default" }?.let { params["partnerId"] = it }
        "voice-call"
      }
      ACTION_NEW_TASK -> {
        sanitizeParam(profileId)?.takeIf { it != "auto" }?.let { params["profileId"] = it }
        sanitizeParam(nodeName, MAX_LABEL_LENGTH)?.let { params["nodeName"] = it }
        sanitizeParam(draft, MAX_DRAFT_LENGTH)?.let { params["initialText"] = it }
        "new-task"
      }
      ACTION_OPEN_DESTINATION -> {
        params["destination"] = normalizeDestination(destination)
        sanitizeParam(profileId)?.takeIf { it != "auto" }?.let { params["profileId"] = it }
        sanitizeParam(nodeName, MAX_LABEL_LENGTH)?.let { params["nodeName"] = it }
        "open"
      }
      else -> return null
    }
    sanitizeParam(nonce)?.let { params["nonce"] = it }

    val query = params.entries.joinToString("&") { (key, value) ->
      "${percentEncode(key)}=${percentEncode(value)}"
    }
    return "$safeScheme://shortcut/$routePath?$query"
  }

  fun buildDeepLinkUri(
    context: Context,
    action: String,
    profileId: String? = null,
    nodeName: String? = null,
    partnerId: String? = null,
    destination: String? = null,
    draft: String? = null,
    nonce: String = UUID.randomUUID().toString(),
  ): Uri? {
    val raw = buildDeepLinkString(
      scheme = resolveUrlScheme(context),
      action = action,
      profileId = profileId,
      nodeName = nodeName,
      partnerId = partnerId,
      destination = destination,
      draft = draft,
      nonce = nonce,
    ) ?: return null
    return Uri.parse(raw)
  }

  private fun percentEncode(value: String): String {
    val bytes = value.toByteArray(Charsets.UTF_8)
    val sb = StringBuilder(bytes.size)
    for (byte in bytes) {
      val c = byte.toInt() and 0xFF
      val unreserved = (c in 'A'.code..'Z'.code) ||
        (c in 'a'.code..'z'.code) ||
        (c in '0'.code..'9'.code) ||
        c == '-'.code || c == '_'.code || c == '.'.code || c == '~'.code
      if (unreserved) {
        sb.append(c.toChar())
      } else {
        sb.append('%')
        sb.append(HEX_CHARS[(c ushr 4) and 0x0F])
        sb.append(HEX_CHARS[c and 0x0F])
      }
    }
    return sb.toString()
  }

  private val HEX_CHARS = "0123456789ABCDEF".toCharArray()
}
