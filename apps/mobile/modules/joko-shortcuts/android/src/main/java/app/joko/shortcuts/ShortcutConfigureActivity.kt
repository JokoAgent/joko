package app.joko.shortcuts

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.res.Configuration
import android.os.Bundle
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import java.util.UUID

class ShortcutConfigureActivity : Activity() {
  private val night: Boolean
    get() = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES

  private fun dialogTheme(): Int =
    if (night) android.R.style.Theme_DeviceDefault_Dialog_Alert
    else android.R.style.Theme_DeviceDefault_Light_Dialog_Alert

  private enum class ActionChoice {
    VOICE_NEW_TASK,
    VOICE_CALL,
    NEW_TASK,
    PENDING_TASKS,
    REMOTE_DESKTOP,
    USAGE,
    AUTOMATIONS,
  }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    setResult(RESULT_CANCELED)

    val catalog = JokoShortcutsCatalog.load(this)
    val choices = listOf(
      ActionChoice.VOICE_NEW_TASK to getString(R.string.joko_shortcut_voice_new_task_long),
      ActionChoice.VOICE_CALL to getString(R.string.joko_shortcut_voice_call_long),
      ActionChoice.NEW_TASK to getString(R.string.joko_shortcut_new_task_long),
      ActionChoice.PENDING_TASKS to getString(R.string.joko_shortcut_pending_tasks_long),
      ActionChoice.REMOTE_DESKTOP to getString(R.string.joko_shortcut_remote_desktop_long),
      ActionChoice.USAGE to getString(R.string.joko_shortcut_usage_long),
      ActionChoice.AUTOMATIONS to getString(R.string.joko_shortcut_automations_long),
    )

    AlertDialog.Builder(this, dialogTheme())
      .setTitle(R.string.joko_shortcut_create_title)
      .setItems(choices.map { it.second }.toTypedArray()) { _, which ->
        onActionPicked(choices[which].first, catalog)
      }
      .setNegativeButton(android.R.string.cancel) { _, _ -> finish() }
      .setOnCancelListener { finish() }
      .show()
  }

  private fun onActionPicked(choice: ActionChoice, catalog: ShortcutCatalogSnapshot?) {
    val nodes = catalog?.nodes ?: emptyList()
    val partners = catalog?.partners ?: emptyList()

    when (choice) {
      ActionChoice.VOICE_NEW_TASK -> {
        if (nodes.size > 1) {
          pickNode(nodes) { node ->
            val label = if (node != null) {
              getString(R.string.joko_shortcut_voice_new_task_named, node.name)
            } else {
              getString(R.string.joko_shortcut_voice_new_task_short)
            }
            returnShortcut(
              idPrefix = "pinned_voice_new_task",
              label = label,
              iconRes = R.drawable.ic_joko_shortcut_voice_task,
              launchIntent = JokoShortcutManager.createLaunchIntent(
                context = this,
                action = JokoShortcutsCatalog.ACTION_VOICE_NEW_TASK,
                profileId = node?.id,
                nodeName = node?.name,
              ),
            )
          }
        } else {
          returnShortcut(
            idPrefix = "pinned_voice_new_task",
            label = getString(R.string.joko_shortcut_voice_new_task_short),
            iconRes = R.drawable.ic_joko_shortcut_voice_task,
            launchIntent = JokoShortcutManager.createLaunchIntent(
              context = this,
              action = JokoShortcutsCatalog.ACTION_VOICE_NEW_TASK,
            ),
          )
        }
      }

      ActionChoice.VOICE_CALL -> {
        if (partners.size > 1) {
          pickPartner(partners) { partner ->
            val label = if (partner != null) {
              getString(R.string.joko_shortcut_call_named, partner.name)
            } else {
              getString(R.string.joko_shortcut_voice_call_short)
            }
            returnShortcut(
              idPrefix = "pinned_voice_call",
              label = label,
              iconRes = R.drawable.ic_joko_shortcut_voice_call,
              launchIntent = JokoShortcutManager.createLaunchIntent(
                context = this,
                action = JokoShortcutsCatalog.ACTION_VOICE_CALL,
                partnerId = partner?.partnerId,
              ),
            )
          }
        } else {
          returnShortcut(
            idPrefix = "pinned_voice_call",
            label = getString(R.string.joko_shortcut_voice_call_short),
            iconRes = R.drawable.ic_joko_shortcut_voice_call,
            launchIntent = JokoShortcutManager.createLaunchIntent(
              context = this,
              action = JokoShortcutsCatalog.ACTION_VOICE_CALL,
            ),
          )
        }
      }

      ActionChoice.NEW_TASK -> {
        if (nodes.size > 1) {
          pickNode(nodes) { node ->
            val label = if (node != null) {
              getString(R.string.joko_shortcut_new_task_named, node.name)
            } else {
              getString(R.string.joko_shortcut_new_task_short)
            }
            returnShortcut(
              idPrefix = "pinned_new_task",
              label = label,
              iconRes = R.drawable.ic_joko_shortcut_new_task,
              launchIntent = JokoShortcutManager.createLaunchIntent(
                context = this,
                action = JokoShortcutsCatalog.ACTION_NEW_TASK,
                profileId = node?.id,
                nodeName = node?.name,
              ),
            )
          }
        } else {
          returnShortcut(
            idPrefix = "pinned_new_task",
            label = getString(R.string.joko_shortcut_new_task_short),
            iconRes = R.drawable.ic_joko_shortcut_new_task,
            launchIntent = JokoShortcutManager.createLaunchIntent(
              context = this,
              action = JokoShortcutsCatalog.ACTION_NEW_TASK,
            ),
          )
        }
      }

      ActionChoice.PENDING_TASKS -> returnShortcut(
        idPrefix = "pinned_pending_tasks",
        label = getString(R.string.joko_shortcut_pending_tasks_short),
        iconRes = R.drawable.ic_joko_shortcut_pending,
        launchIntent = JokoShortcutManager.createLaunchIntent(
          context = this,
          action = JokoShortcutsCatalog.ACTION_OPEN_DESTINATION,
          destination = "pending-tasks",
        ),
      )

      ActionChoice.REMOTE_DESKTOP -> {
        if (nodes.size > 1) {
          pickNode(nodes) { node ->
            val label = if (node != null) {
              getString(R.string.joko_shortcut_remote_desktop_named, node.name)
            } else {
              getString(R.string.joko_shortcut_remote_desktop_short)
            }
            returnShortcut(
              idPrefix = "pinned_remote_desktop",
              label = label,
              iconRes = R.drawable.ic_joko_shortcut_desktop,
              launchIntent = JokoShortcutManager.createLaunchIntent(
                context = this,
                action = JokoShortcutsCatalog.ACTION_OPEN_DESTINATION,
                destination = "remote-desktop",
                profileId = node?.id,
                nodeName = node?.name,
              ),
            )
          }
        } else {
          returnShortcut(
            idPrefix = "pinned_remote_desktop",
            label = getString(R.string.joko_shortcut_remote_desktop_short),
            iconRes = R.drawable.ic_joko_shortcut_desktop,
            launchIntent = JokoShortcutManager.createLaunchIntent(
              context = this,
              action = JokoShortcutsCatalog.ACTION_OPEN_DESTINATION,
              destination = "remote-desktop",
            ),
          )
        }
      }

      ActionChoice.USAGE -> returnShortcut(
        idPrefix = "pinned_usage",
        label = getString(R.string.joko_shortcut_usage_short),
        iconRes = R.drawable.ic_joko_shortcut_usage,
        launchIntent = JokoShortcutManager.createLaunchIntent(
          context = this,
          action = JokoShortcutsCatalog.ACTION_OPEN_DESTINATION,
          destination = "usage",
        ),
      )

      ActionChoice.AUTOMATIONS -> returnShortcut(
        idPrefix = "pinned_automations",
        label = getString(R.string.joko_shortcut_automations_short),
        iconRes = R.drawable.ic_joko_shortcut_automations,
        launchIntent = JokoShortcutManager.createLaunchIntent(
          context = this,
          action = JokoShortcutsCatalog.ACTION_OPEN_DESTINATION,
          destination = "automations",
        ),
      )
    }
  }

  private fun pickNode(
    nodes: List<ShortcutNode>,
    onSelected: (ShortcutNode?) -> Unit,
  ) {
    val labels = ArrayList<String>(nodes.size + 1).apply {
      add(getString(R.string.joko_shortcut_node_auto))
      for (n in nodes) add(n.name)
    }
    AlertDialog.Builder(this, dialogTheme())
      .setTitle(R.string.joko_shortcut_pick_node)
      .setItems(labels.toTypedArray()) { _, which ->
        onSelected(if (which == 0) null else nodes[which - 1])
      }
      .setNegativeButton(android.R.string.cancel) { _, _ -> finish() }
      .setOnCancelListener { finish() }
      .show()
  }

  private fun pickPartner(
    partners: List<ShortcutPartner>,
    onSelected: (ShortcutPartner?) -> Unit,
  ) {
    val labels = ArrayList<String>(partners.size + 1).apply {
      add(getString(R.string.joko_shortcut_partner_default))
      for (p in partners) add(p.name)
    }
    AlertDialog.Builder(this, dialogTheme())
      .setTitle(R.string.joko_shortcut_pick_partner)
      .setItems(labels.toTypedArray()) { _, which ->
        onSelected(if (which == 0) null else partners[which - 1])
      }
      .setNegativeButton(android.R.string.cancel) { _, _ -> finish() }
      .setOnCancelListener { finish() }
      .show()
  }

  private fun returnShortcut(
    idPrefix: String,
    label: String,
    iconRes: Int,
    launchIntent: Intent,
  ) {
    val shortcut = ShortcutInfoCompat.Builder(this, "${idPrefix}_${UUID.randomUUID()}")
      .setShortLabel(label)
      .setLongLabel(label)
      .setIcon(IconCompat.createWithResource(this, iconRes))
      .setIntent(launchIntent)
      .build()
    val result = ShortcutManagerCompat.createShortcutResultIntent(this, shortcut)
    setResult(RESULT_OK, result)
    finish()
  }
}
