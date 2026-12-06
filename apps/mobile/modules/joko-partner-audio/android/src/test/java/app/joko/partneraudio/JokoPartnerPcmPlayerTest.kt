package app.joko.partneraudio

import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.FutureTask
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit.SECONDS
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class JokoPartnerPcmPlayerTest {
  @Test fun stoppingDuringAWriteFlushesAndSilencesTheOldGeneration() {
    val writing = CountDownLatch(1)
    val allowWrite = CountDownLatch(1)
    val track = Track { sample, size ->
      when {
        sample != 1.toByte() -> size
        writing.count == 0L -> 0
        else -> {
          writing.countDown()
          check(allowWrite.await(5, SECONDS)) { "The write was never released." }
          size
        }
      }
    }
    val player = start(track)
    val stopped = FutureTask { player.stopPlayback() }
    val stopThread = Thread(stopped)
    try {
      assertTrue(player.enqueue("old", pcm(1, 100), sampleRate, done = false))
      assertTrue(writing.await(5, SECONDS))
      stopThread.start()
      val deadline = System.nanoTime() + SECONDS.toNanos(5)
      val running = setOf(Thread.State.NEW, Thread.State.RUNNABLE)
      while (!stopped.isDone && stopThread.state in running) {
        check(System.nanoTime() < deadline) { "Stop did not reach the active write." }
        Thread.sleep(1)
      }
      assertFalse("Stop completed while the track was inside a write.", stopped.isDone)
      allowWrite.countDown()
      assertEquals(mapOf("itemId" to "old", "playedMs" to 0.0), stopped.get(5, SECONDS))
      assertFalse(track.isPlaying)
      val flushedAt = track.events.indexOf("flush")
      assertTrue(flushedAt >= 0)
      track.awaitWritten(1, 20)

      assertTrue(player.enqueue("next", pcm(2, 20), sampleRate, done = true))
      track.awaitWritten(2, 20)
      assertEquals(listOf("play", "wrote 2"), track.events.drop(flushedAt + 1))
    } finally {
      allowWrite.countDown()
      stopThread.join(5_000)
      player.stop()
    }
  }

  @Test fun interruptDuringTheFirstItemTailUsesItsPlayedFramesEvenAfterTheNextWrite() {
    val track = Track()
    val player = start(track)
    try {
      assertTrue(player.enqueue("first", pcm(1, 100), sampleRate, done = true))
      assertTrue(player.enqueue("second", pcm(2, 100), sampleRate, done = true))
      track.awaitWritten(1, 100)
      track.awaitWritten(2, 100)
      track.playbackHeadPosition = frames(75)
      assertEquals(mapOf("itemId" to "first", "playedMs" to 75.0), player.stopPlayback())
    } finally {
      player.stop()
    }
  }

  @Test fun naturalCompletionClearsTheItemAndLateDeliveryCannotCrossStop() {
    val track = Track()
    val completions = LinkedBlockingQueue<Completion>()
    val player = start(track) { generation, id, duration -> completions.add(Completion(generation, id, duration)) }
    try {
      assertTrue(player.enqueue("complete", pcm(1, 100), sampleRate, done = true))
      track.awaitWritten(1, 100)
      track.playbackHeadPosition = frames(100)
      val completed = checkNotNull(completions.poll(5, SECONDS)) { "Playback never completed." }
      assertEquals("complete", completed.id)
      assertEquals(100.0, completed.playedMs, 0.0)
      var delivered = 0
      player.publishIfCurrent(completed.generation) { delivered++ }
      assertEquals(mapOf("itemId" to null, "playedMs" to 0.0), player.stopPlayback())
      player.publishIfCurrent(completed.generation) { delivered++ }
      assertEquals(1, delivered)
      assertTrue(completions.isEmpty())
    } finally {
      player.stop()
    }
  }

  private fun start(track: Track, onFinished: (Long, String, Double) -> Unit = { _, _, _ -> }): JokoPartnerPcmPlayer =
    JokoPartnerPcmPlayer(onLevel = { _, _, _, _ -> }, onFinished = onFinished,
      createTrack = { track }, elapsedRealtime = { 100L }).also { it.start(sampleRate) }

  private data class Completion(val generation: Long, val id: String, val playedMs: Double)

  private class Track(private val writeChunk: (Byte, Int) -> Int = { _, size -> size }) :
    JokoPartnerPcmPlayer.PlaybackTrack {
    val events = CopyOnWriteArrayList<String>()
    private val writes = LinkedBlockingQueue<Pair<Byte, Int>>()
    @Volatile override var playbackHeadPosition = 0
    @Volatile override var isPlaying = false
      private set

    override fun play() {
      isPlaying = true
      events.add("play")
    }

    override fun pause() { isPlaying = false }
    override fun flush() {
      playbackHeadPosition = 0
      events.add("flush")
    }

    override fun release() = Unit

    override fun write(pcm: ByteArray, offset: Int, size: Int): Int {
      val sample = pcm[offset]
      val written = writeChunk(sample, size)
      if (written > 0) {
        events.add("wrote $sample")
        writes.add(sample to written)
      }
      return written
    }

    fun awaitWritten(sample: Byte, milliseconds: Int) {
      val expected = frames(milliseconds) * 2
      var total = 0
      while (total < expected) {
        val (value, count) = checkNotNull(writes.poll(5, SECONDS)) { "PCM for $sample was never written." }
        assertEquals(sample, value)
        total += count
      }
      assertEquals(expected, total)
    }
  }

  companion object {
    private const val sampleRate = 8_000
    private fun frames(milliseconds: Int): Int = milliseconds * sampleRate / 1_000
    private fun pcm(sample: Byte, milliseconds: Int): ByteArray = ByteArray(frames(milliseconds) * 2) { sample }
  }
}
