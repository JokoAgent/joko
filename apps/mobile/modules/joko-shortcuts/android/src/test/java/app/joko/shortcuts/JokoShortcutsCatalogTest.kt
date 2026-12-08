package app.joko.shortcuts

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class JokoShortcutsCatalogTest {
  @Test
  fun parsesCatalogAndSelectsPrimaryNodeAndPartners() {
    val json = """
      {
        "version": 1,
        "updatedAtMs": 1700000000000,
        "ownerKey": "owner-sha256",
        "defaultProfileId": "node-2",
        "nodes": [
          { "id": "node-1", "name": "Studio Mac", "online": true, "platform": "darwin" },
          { "id": "node-2", "name": "Workstation", "online": true, "platform": "linux" },
          { "id": "node-3", "name": "Offline Box", "online": false, "platform": "win32" }
        ],
        "partners": [
          { "id": "p-ops", "partnerId": "partner-ops", "name": "Ops", "profileId": "node-1", "hostName": "Studio Mac", "hostOnline": true, "isDefault": false },
          { "id": "p-main", "partnerId": "partner-main", "name": "Architect", "profileId": "node-2", "hostName": "Workstation", "hostOnline": true, "isDefault": true }
        ],
        "taskStatus": {
          "waitingCount": 2,
          "unreadCount": 1,
          "runningCount": 3,
          "topTaskTitle": "Fix build",
          "topTaskNodeName": "Workstation",
          "topTaskLink": "joko://task/s-1?profile=node-2&server=srv-2"
        }
      }
    """.trimIndent()

    val parsed = JokoShortcutsCatalog.parse(json)
    assertNotNull(parsed)
    assertEquals("owner-sha256", parsed!!.ownerKey)
    assertEquals("node-2", JokoShortcutsCatalog.primaryOnlineNode(parsed)?.id)
    assertEquals("Architect", JokoShortcutsCatalog.defaultPartner(parsed)?.name)
    assertEquals("Ops", JokoShortcutsCatalog.secondaryPartner(parsed)?.name)
    assertEquals(2, parsed.taskStatus?.waitingCount)
    assertEquals(1, parsed.taskStatus?.unreadCount)
    assertEquals(3, parsed.taskStatus?.runningCount)
  }

  @Test
  fun buildsValidatedShortcutDeepLinksAndRejectsUnknownActions() {
    val voice = JokoShortcutsCatalog.buildDeepLinkString(
      scheme = "joko",
      action = JokoShortcutsCatalog.ACTION_VOICE_NEW_TASK,
      profileId = "node-1",
      nodeName = "Studio Mac",
      draft = "Check PR #42 & tests",
      nonce = "n-1",
    )
    assertEquals(
      "joko://shortcut/voice-new-task?profileId=node-1&nodeName=Studio%20Mac&initialText=Check%20PR%20%2342%20%26%20tests&nonce=n-1",
      voice,
    )

    val callDefault = JokoShortcutsCatalog.buildDeepLinkString(
      scheme = "JOKO",
      action = JokoShortcutsCatalog.ACTION_VOICE_CALL,
      partnerId = "default",
      nonce = "n-2",
    )
    assertEquals("joko://shortcut/voice-call?nonce=n-2", callDefault)

    val callPartner = JokoShortcutsCatalog.buildDeepLinkString(
      scheme = "joko",
      action = JokoShortcutsCatalog.ACTION_VOICE_CALL,
      partnerId = "partner-main",
      nonce = "n-3",
    )
    assertEquals("joko://shortcut/voice-call?partnerId=partner-main&nonce=n-3", callPartner)

    val newTask = JokoShortcutsCatalog.buildDeepLinkString(
      scheme = "joko",
      action = JokoShortcutsCatalog.ACTION_NEW_TASK,
      profileId = "auto",
      draft = "查 CI + logs",
      nonce = "n-4",
    )
    assertEquals("joko://shortcut/new-task?initialText=%E6%9F%A5%20CI%20%2B%20logs&nonce=n-4", newTask)

    val openBadDest = JokoShortcutsCatalog.buildDeepLinkString(
      scheme = "javascript://evil",
      action = JokoShortcutsCatalog.ACTION_OPEN_DESTINATION,
      destination = "../../secret",
      nonce = "n-5",
    )
    assertEquals("joko://shortcut/open?destination=pending-tasks&nonce=n-5", openBadDest)

    val unknown = JokoShortcutsCatalog.buildDeepLinkString(
      scheme = "joko",
      action = "app.joko.action.SEND_TASK_SILENT",
      nonce = "n-6",
    )
    assertNull(unknown)
  }

  @Test
  fun boundsOversizedDraftsAndIgnoresMalformedJson() {
    assertNull(JokoShortcutsCatalog.parse("{not-json"))
    val hugeDraft = "a".repeat(6000)
    val link = JokoShortcutsCatalog.buildDeepLinkString(
      scheme = "joko",
      action = JokoShortcutsCatalog.ACTION_NEW_TASK,
      draft = hugeDraft,
      nonce = "n-5",
    )
    assertNotNull(link)
    assertTrue(link!!.length < 4100)
  }
}
