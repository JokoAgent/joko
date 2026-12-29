package expo.modules.jokomcpappsurface

import java.io.File
import java.net.ConnectException
import java.net.Socket
import java.net.URI
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class HtmlSnapshotServerTest {
  @get:Rule val cache = TemporaryFolder()

  @Test(timeout = 15_000)
  fun servesOneCompleteStaticDocumentOnlyWithItsOriginalCookieAndStopsListening() {
    val root = cache.newFolder("preview")
    val document = "<!--" + "x".repeat(2_100_000) + "--><p>last page 😀</p>"
    File(root, "0").writeText(document)
    File(root, "1").writeText("Unrelated")
    val token = "ac".repeat(24)
    val policy = "default-src 'none'; script-src 'none'; sandbox"
    val server = HtmlSnapshotServer(root.path, "index.html", token, policy, listOf(listOf("index.html", "0", "text/html")))
    val start = URI(server.start())
    val cookie = "joko_$token=$token"
    fun request(path: String, headers: String = "", method: String = "GET"): Pair<String, String> =
      Socket("127.0.0.1", start.port).use { socket ->
        socket.soTimeout = 3_000
        val request = "$method $path HTTP/1.1\r\nHost: ${start.authority}\r\n$headers\r\n"
        socket.getOutputStream().write(request.toByteArray())
        val response = socket.getInputStream().bufferedReader(Charsets.UTF_8).readText()
        val fields = response.split("\r\n\r\n", limit = 2)
        assertEquals(2, fields.size)
        fields[0] to fields[1]
      }
    try {
      assertEquals("127.0.0.1", start.host)
      assertEquals("/__joko/$token", start.path)
      assertTrue(request("/index.html").first.startsWith("HTTP/1.1 403 "))
      assertTrue(request("/index.html", "Cookie: joko_$token=other\r\n").first.startsWith("HTTP/1.1 403 "))
      val (redirect, empty) = request(start.path)
      assertTrue(redirect.startsWith("HTTP/1.1 302 "))
      assertTrue(redirect.contains("Set-Cookie: $cookie; HttpOnly; SameSite=Strict; Path=/\r\n"))
      assertTrue(redirect.endsWith("Location: /index.html"))
      assertEquals("", empty)
      val authorized = "Cookie: $cookie\r\n"
      val (headers, body) = request("/index.html", authorized)
      assertTrue(headers.startsWith("HTTP/1.1 200 "))
      assertTrue(headers.contains("Content-Length: ${document.toByteArray().size}\r\n"))
      assertTrue(headers.contains("Content-Security-Policy: $policy\r\n"))
      assertTrue(headers.contains("Cache-Control: no-store\r\n"))
      assertTrue(body == document)
      assertEquals(headers to "", request("/index.html", authorized, "HEAD"))
      assertTrue(request("/1", authorized).first.startsWith("HTTP/1.1 404 "))
      assertTrue(request("/index.html", authorized + "Origin: https://unrelated.invalid\r\n").first.startsWith("HTTP/1.1 403 "))
    } finally {
      server.stop()
    }
    try {
      Socket("127.0.0.1", start.port).use { fail("The retired document still accepts connections") }
    } catch (_: ConnectException) { /* Listener closed. */ }
  }

  @Test(timeout = 15_000)
  fun retiresTheListeningSocketBeforeReturningEvenWithAnIdleClient() {
    val root = cache.newFolder("idle")
    File(root, "0").writeText("<p>preview</p>")
    val server = HtmlSnapshotServer(root.path, "index.html", "ac".repeat(24), "default-src 'none'", listOf(listOf("index.html", "0", "text/html")))
    val port = URI(server.start()).port
    try {
      Socket("127.0.0.1", port).use { client ->
        client.soTimeout = 3_000
        client.getOutputStream().write("GET /index.html HTTP/1.1\r\n\r\n".toByteArray())
        assertTrue(client.getInputStream().bufferedReader().readText().startsWith("HTTP/1.1 403 "))
      }
      Socket("127.0.0.1", port).use { server.stop() }
      try {
        Socket("127.0.0.1", port).use { fail("The preview still listens after stop") }
      } catch (_: ConnectException) { /* Listener closed. */ }
    } finally {
      server.stop()
    }
  }
}
