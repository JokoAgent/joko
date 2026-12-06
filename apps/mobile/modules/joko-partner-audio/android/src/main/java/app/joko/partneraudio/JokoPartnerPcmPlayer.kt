// Licensed under the Apache License, Version 2.0; see apps/mobile/third-party/partner-voice/NOTICE.
package app.joko.partneraudio

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.os.Build
import android.os.Process
import android.os.SystemClock
import java.util.ArrayDeque
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlin.math.PI
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Low-latency streaming PCM16 voice-call playback on Android using AudioTrack
 * in USAGE_VOICE_COMMUNICATION mode so the hardware HAL feeds acoustic echo
 * cancellation on the paired VOICE_COMMUNICATION AudioRecord.
 */
internal class JokoPartnerPcmPlayer(
  private val onLevel: (generation: Long, itemId: String, level: Double, playedMs: Double) -> Unit,
  private val onFinished: (generation: Long, itemId: String, playedMs: Double) -> Unit,
  private val createTrack: (Int) -> PlaybackTrack = ::createAudioTrack,
  private val elapsedRealtime: () -> Long = { SystemClock.elapsedRealtime() },
) {
  interface PlaybackTrack {
    val isPlaying: Boolean
    val playbackHeadPosition: Int
    fun play()
    fun pause()
    fun flush()
    fun release()
    fun write(pcm: ByteArray, offset: Int, size: Int): Int
  }

  private data class PlaybackChunk(
    val generation: Long,
    val itemId: String,
    val pcm16: ByteArray,
    val sampleRate: Int,
    val done: Boolean,
  )

  private data class PlaybackItem(val id: String, val start: Long, var end: Long, var done: Boolean = false)

  private class PlaybackOutput(val track: PlaybackTrack, val sampleRate: Int) {
    val queue = LinkedBlockingQueue<PlaybackChunk>(256)
    val items = ArrayDeque<PlaybackItem>()
    var writtenFrames = 0L
    var playedFrames = 0L
    var rawHead = 0L
    var lastLevelEmitMs = 0L
    lateinit var writer: Thread

    fun milliseconds(frames: Long): Double = frames.toDouble() * 1_000.0 / sampleRate
  }

  private val lock = Any()
  private var generation = 0L
  private var output: PlaybackOutput? = null

  fun start(sampleRate: Int) {
    stop()
    val rate = sampleRate.coerceIn(8_000, 48_000)
    val next = PlaybackOutput(createTrack(rate), rate)
    next.writer = Thread({ runWriterLoop(next) }, "joko-partner-audio-playback")
    synchronized(lock) {
      output = next
      generation++
      next.writer.start()
    }
  }

  fun enqueue(itemId: String, pcm16: ByteArray, sampleRate: Int, done: Boolean): Boolean = synchronized(lock) {
    val active = output ?: return false
    if (itemId.isEmpty()) return false
    active.queue.offer(PlaybackChunk(generation, itemId, pcm16, sampleRate.coerceIn(8_000, 48_000), done))
  }

  fun stopPlayback(): Map<String, Any?> = synchronized(lock) {
    generation++
    val active = output
    var itemId: String? = null
    var playedMs = 0.0
    if (active != null) {
      runCatching {
        if (active.track.isPlaying) active.track.pause()
      }
      val head = playbackHead(active)
      val item = active.items.firstOrNull { head >= it.start && head < it.end }
      itemId = item?.id
      if (item != null) playedMs = active.milliseconds(head - item.start)
      runCatching { active.track.flush() }
      active.queue.clear()
      active.items.clear()
      active.writtenFrames = 0L
      active.playedFrames = 0L
      active.rawHead = 0L
      active.lastLevelEmitMs = 0L
    }
    mapOf("itemId" to itemId, "playedMs" to floor(playedMs))
  }

  fun publishIfCurrent(eventGeneration: Long, publish: () -> Unit) {
    synchronized(lock) {
      if (eventGeneration == generation) publish()
    }
  }

  fun playCue(kind: String) {
    val rate = synchronized(lock) { output?.sampleRate } ?: return
    val isDisconnect = kind == "disconnect"
    val totalSec = if (isDisconnect) 0.36 else 0.16
    val totalFrames = ceil(totalSec * rate).toInt().coerceAtLeast(1)
    val samples = FloatArray(totalFrames)
    if (isDisconnect) {
      mixCueTone(samples, rate, 0.0, 740.0, 659.25, 0.032, 0.11, 0.22, 0.08, 0.04, 0.008)
      mixCueTone(samples, rate, 0.14, 587.33, 523.25, 0.032, 0.13, 0.22, 0.08, 0.04, 0.008)
    } else {
      mixCueTone(samples, rate, 0.0, 880.0, 987.77, 0.032, 0.11, 0.18, 0.065, 0.04, 0.008)
    }
    val pcm = ByteArray(totalFrames * 2)
    for (i in 0 until totalFrames) {
      val s = (samples[i].coerceIn(-1f, 1f) * 32767f).roundToInt().coerceIn(-32768, 32767)
      pcm[i * 2] = (s and 0xff).toByte()
      pcm[i * 2 + 1] = ((s ushr 8) and 0xff).toByte()
    }
    Thread({
      runCatching {
        val attrs = AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
          .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
          .build()
        val format = AudioFormat.Builder()
          .setSampleRate(rate)
          .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
          .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
          .build()
        val cueTrack = AudioTrack.Builder()
          .setAudioAttributes(attrs)
          .setAudioFormat(format)
          .setTransferMode(AudioTrack.MODE_STATIC)
          .setBufferSizeInBytes(pcm.size)
          .build()
        try {
          cueTrack.write(pcm, 0, pcm.size)
          cueTrack.play()
          Thread.sleep((totalSec * 1000).toLong() + 40L)
        } finally {
          runCatching { cueTrack.stop() }
          runCatching { cueTrack.release() }
        }
      }
    }, "joko-partner-audio-cue").start()
  }

  fun stop() {
    val previous = synchronized(lock) {
      generation++
      val active = output ?: return
      output = null
      active.queue.clear()
      runCatching { active.track.pause() }
      runCatching { active.track.flush() }
      runCatching { active.track.release() }
      active
    }
    previous.writer.interrupt()
    if (previous.writer !== Thread.currentThread()) runCatching { previous.writer.join(500L) }
  }

  private fun runWriterLoop(active: PlaybackOutput) {
    runCatching { Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO) }
    try {
      while (true) {
        synchronized(lock) {
          if (output !== active) return
          retirePlayedItems(active, playbackHead(active))
        }
        val chunk = active.queue.poll(40L, TimeUnit.MILLISECONDS) ?: continue
        writeChunk(active, chunk)
      }
    } catch (_: InterruptedException) {
      Thread.currentThread().interrupt()
    }
  }

  private fun writeChunk(active: PlaybackOutput, chunk: PlaybackChunk) {
    val pcm = resampleIfNeeded(chunk.pcm16, chunk.sampleRate, active.sampleRate)
    val size = pcm.size - pcm.size % 2
    if (size == 0 && !chunk.done) return
    val rms = if (size > 0) computeRms(pcm) else 0.0
    val item = synchronized(lock) {
      if (output !== active || chunk.generation != generation) return
      active.items.peekLast()?.takeIf { it.id == chunk.itemId && !it.done }
        ?: PlaybackItem(chunk.itemId, active.writtenFrames, active.writtenFrames).also { active.items.addLast(it) }
    }
    var offset = 0
    while (offset < size) {
      val written = synchronized(lock) {
        if (output !== active || chunk.generation != generation) return
        val track = active.track
        val count = runCatching {
          if (!track.isPlaying) track.play()
          track.write(pcm, offset, min(size - offset, active.sampleRate / 50 * 2))
        }.getOrDefault(AudioTrack.ERROR_INVALID_OPERATION)
        if (count > 0) {
          active.writtenFrames += count / 2
          item.end = active.writtenFrames
        }
        val head = playbackHead(active)
        retirePlayedItems(active, head)
        val now = elapsedRealtime()
        if (count > 0 && offset == 0 && now - active.lastLevelEmitMs >= 50L) {
          active.lastLevelEmitMs = now
          val played = (head - item.start).coerceIn(0L, item.end - item.start)
          onLevel(generation, item.id, min(1.0, rms * 3.5), active.milliseconds(played))
        }
        count
      }
      if (written < 0) return
      if (written == 0) Thread.sleep(5L) else offset += written
    }
    synchronized(lock) {
      if (output !== active || chunk.generation != generation) return
      item.done = chunk.done
      retirePlayedItems(active, playbackHead(active))
    }
  }

  private fun playbackHead(active: PlaybackOutput): Long {
    val head = runCatching { active.track.playbackHeadPosition.toLong() and 0xffffffffL }.getOrDefault(active.rawHead)
    active.playedFrames = min(active.writtenFrames, active.playedFrames + ((head - active.rawHead) and 0xffffffffL))
    active.rawHead = head
    return active.playedFrames
  }

  private fun retirePlayedItems(active: PlaybackOutput, head: Long) {
    while (true) {
      val item = active.items.peekFirst() ?: return
      if (item.end > head || !item.done && active.items.size == 1) return
      active.items.removeFirst()
      if (item.done) onFinished(generation, item.id, active.milliseconds(item.end - item.start))
    }
  }

  private fun resampleIfNeeded(pcm: ByteArray, srcRate: Int, dstRate: Int): ByteArray {
    if (srcRate == dstRate) return pcm
    val inFrames = pcm.size / 2
    if (inFrames <= 0) return pcm
    val outFrames = max(1, (inFrames.toDouble() * dstRate / srcRate).roundToInt())
    val out = ByteArray(outFrames * 2)
    for (i in 0 until outFrames) {
      val srcIdx = min(inFrames - 1, floor(i.toDouble() * srcRate / dstRate).toInt())
      out[i * 2] = pcm[srcIdx * 2]
      out[i * 2 + 1] = pcm[srcIdx * 2 + 1]
    }
    return out
  }

  private fun computeRms(pcm: ByteArray): Double {
    val frames = pcm.size / 2
    if (frames <= 0) return 0.0
    var sumSq = 0.0
    for (i in 0 until frames) {
      val lo = pcm[i * 2].toInt() and 0xff
      val hi = pcm[i * 2 + 1].toInt()
      val sample = ((hi shl 8) or lo).toShort().toDouble() / 32768.0
      sumSq += sample * sample
    }
    return sqrt(sumSq / frames.toDouble())
  }

  private fun cueGain(
    t: Double,
    attack: Double,
    decayAt: Double,
    duration: Double,
    volume: Double,
    bodyVolume: Double,
  ): Double {
    val silent = 0.0001
    if (t < attack) {
      val p = if (attack > 0) min(1.0, max(0.0, t / attack)) else 1.0
      return silent * (volume / silent).pow(p)
    }
    if (t < decayAt) {
      val p = if (decayAt > attack) min(1.0, max(0.0, (t - attack) / (decayAt - attack))) else 1.0
      return volume * (bodyVolume / volume).pow(p)
    }
    val p = if (duration > decayAt) min(1.0, max(0.0, (t - decayAt) / (duration - decayAt))) else 1.0
    return bodyVolume * (silent / bodyVolume).pow(p)
  }

  private fun mixCueTone(
    out: FloatArray,
    sampleRate: Int,
    delaySec: Double,
    fromHz: Double,
    toHz: Double,
    rampAt: Double,
    duration: Double,
    volume: Double,
    bodyVolume: Double,
    decayAt: Double,
    attack: Double,
  ) {
    val startFrame = (delaySec * sampleRate).roundToInt()
    val durFrames = (duration * sampleRate).roundToInt()
    var phase = 0.0
    for (i in 0 until durFrames) {
      val idx = startFrame + i
      if (idx >= out.size) break
      val t = i.toDouble() / sampleRate.toDouble()
      val freqP = if (rampAt > 0) min(1.0, t / rampAt) else 1.0
      val hz = fromHz + (toHz - fromHz) * freqP
      phase += 2.0 * PI * hz / sampleRate.toDouble()
      val env = cueGain(t, attack, decayAt, duration, volume, bodyVolume)
      out[idx] = (out[idx] + (sin(phase) * env).toFloat()).coerceIn(-1f, 1f)
    }
  }
}

private fun createAudioTrack(sampleRate: Int): JokoPartnerPcmPlayer.PlaybackTrack {
  val minBuf = AudioTrack.getMinBufferSize(
    sampleRate,
    AudioFormat.CHANNEL_OUT_MONO,
    AudioFormat.ENCODING_PCM_16BIT,
  ).coerceAtLeast(sampleRate / 10 * 2)
  val attrs = AudioAttributes.Builder()
    .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
    .build()
  val format = AudioFormat.Builder()
    .setSampleRate(sampleRate)
    .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
    .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
    .build()
  val builder = AudioTrack.Builder()
    .setAudioAttributes(attrs)
    .setAudioFormat(format)
    .setTransferMode(AudioTrack.MODE_STREAM)
    .setBufferSizeInBytes(max(minBuf, sampleRate / 10 * 2))
  if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
    builder.setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
  }
  val track = builder.build()
  return object : JokoPartnerPcmPlayer.PlaybackTrack {
    override val isPlaying: Boolean get() = track.playState == AudioTrack.PLAYSTATE_PLAYING
    override val playbackHeadPosition: Int get() = track.playbackHeadPosition
    override fun play() = track.play()
    override fun pause() = track.pause()
    override fun flush() = track.flush()
    override fun release() = track.release()
    override fun write(pcm: ByteArray, offset: Int, size: Int): Int =
      track.write(pcm, offset, size, AudioTrack.WRITE_NON_BLOCKING)
  }
}
