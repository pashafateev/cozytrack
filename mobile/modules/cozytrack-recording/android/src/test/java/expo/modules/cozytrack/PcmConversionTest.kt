package expo.modules.cozytrack

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.CancellationException
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class PcmConversionTest {
    @get:Rule
    val folder = TemporaryFolder()

    private val frame = PcmFrames.FRAME_BYTES

    private fun samples(count: Int) = ByteArray(count) { (it * 31 + 7).toByte() }

    private fun recording(bytes: ByteArray) = folder.newFile().apply { writeBytes(bytes) }

    private fun finished(file: File) = PcmFrames(file).apply { finish(file.length()) }

    private data class Queued(val size: Int, val timestampUs: Long, val last: Boolean)

    /**
     * Stands in for the encoder: holds up to [room] frames at a time and
     * gives each back as encoded audio the next time it is drained.
     */
    private open class Encoder(private val room: Int = 4) : OpusStream {
        val queued = mutableListOf<Queued>()
        val bytes = ByteArrayOutputStream()
        var waits = 0
        var mostHeld = 0
        private val held = ArrayDeque<Queued>()

        override fun queue(frame: ByteArray, size: Int, timestampUs: Long, last: Boolean): Boolean {
            if (held.size >= room) return false
            val entry = Queued(size, timestampUs, last)
            queued += entry
            held += entry
            mostHeld = maxOf(mostHeld, held.size)
            bytes.write(frame, 0, size)
            return true
        }

        override fun drain(waitUs: Long): Drained {
            if (waitUs > 0) waits++
            val entry = held.removeFirstOrNull() ?: return Drained.NOTHING
            return if (entry.last) Drained.ENDED else Drained.SOME
        }
    }

    @Test
    fun `every sample of a finished recording reaches the encoder once and in order`() {
        val bytes = samples(frame * 50 + 960)
        val encoder = Encoder()
        val converted = finished(recording(bytes)).use { PcmConversion().run(it, encoder) }
        assertEquals(bytes.size.toLong(), converted)
        assertArrayEquals(bytes, encoder.bytes.toByteArray())
        assertEquals(List(50) { frame } + 960, encoder.queued.map { it.size })
        assertEquals(List(51) { it * 20_000L }, encoder.queued.map { it.timestampUs })
        // Only the last frame, here a short one, ends the recording.
        assertEquals(List(50) { false } + true, encoder.queued.map { it.last })
    }

    @Test
    fun `the encoder is not waited on after every frame`() {
        val encoder = Encoder()
        finished(recording(samples(frame * 1000))).use { PcmConversion().run(it, encoder) }
        assertEquals(1000, encoder.queued.size)
        // It is given as much as it has room for before anything waits for it.
        assertEquals(4, encoder.mostHeld)
        assertTrue("waited ${encoder.waits} times", encoder.waits < 10)
    }

    @Test
    fun `a recording that finishes after its last frame was queued is ended with an empty frame`() {
        val file = recording(samples(frame * 2))
        PcmFrames(file).use { frames ->
            val encoder = object : Encoder() {
                override fun queue(frame: ByteArray, size: Int, timestampUs: Long, last: Boolean): Boolean {
                    val taken = super.queue(frame, size, timestampUs, last)
                    // The capture closes just after its final frame went to the encoder.
                    if (queued.size == 2) frames.finish(file.length())
                    return taken
                }
            }
            assertEquals(frame * 2L, PcmConversion().run(frames, encoder))
            assertEquals(
                listOf(Queued(frame, 0, false), Queued(frame, 20_000, false), Queued(0, 40_000, true)),
                encoder.queued
            )
        }
    }

    @Test
    fun `a recording still being captured is followed to its end`() {
        val bytes = samples(frame * 20 + 960)
        val file = recording(ByteArray(0))
        val capture = thread {
            FileOutputStream(file, true).use { output ->
                for (start in bytes.indices step 960) {
                    output.write(bytes, start, minOf(960, bytes.size - start))
                    Thread.sleep(2)
                }
            }
        }
        PcmFrames(file).use { frames ->
            val closer = thread { capture.join(); frames.finish(file.length()) }
            val encoder = Encoder()
            assertEquals(bytes.size.toLong(), PcmConversion().run(frames, encoder))
            assertArrayEquals(bytes, encoder.bytes.toByteArray())
            assertEquals(List(20) { frame } + 960, encoder.queued.map { it.size })
            closer.join()
        }
    }

    @Test
    fun `waiting for a capture to write more is not a stall`() {
        val file = recording(samples(frame))
        PcmFrames(file).use { frames ->
            val capture = thread {
                // Much longer than the stall limit below.
                Thread.sleep(600)
                FileOutputStream(file, true).use { it.write(samples(frame)) }
                frames.finish(file.length())
            }
            val encoder = Encoder()
            assertEquals(frame * 2L, PcmConversion(stallNanos = 100_000_000L).run(frames, encoder))
            capture.join()
        }
    }

    /** Takes one frame and never gives anything back. */
    private class StuckEncoder : OpusStream {
        var taken = 0
        override fun queue(frame: ByteArray, size: Int, timestampUs: Long, last: Boolean) = taken++ == 0
        override fun drain(waitUs: Long): Drained {
            if (waitUs > 0) Thread.sleep(waitUs / 1000)
            return Drained.NOTHING
        }
    }

    @Test
    fun `an encoder that stops answering is reported instead of being waited on for ever`() {
        val failure = assertThrows(IllegalStateException::class.java) {
            finished(recording(samples(frame * 5))).use {
                PcmConversion(stallNanos = 100_000_000L).run(it, StuckEncoder())
            }
        }
        assertTrue(failure.message.orEmpty().contains("stalled"))
    }

    @Test
    fun `an encoder that stops answering is reported even while the capture carries on`() {
        // Not finished: samples are waiting, but the encoder will not take them.
        PcmFrames(recording(samples(frame * 5))).use { frames ->
            val failure = assertThrows(IllegalStateException::class.java) {
                PcmConversion(stallNanos = 100_000_000L).run(frames, StuckEncoder())
            }
            assertTrue(failure.message.orEmpty().contains("stalled"))
        }
    }

    @Test
    fun `an encoder that never finishes after the last frame is reported`() {
        val encoder = object : Encoder() {
            override fun drain(waitUs: Long): Drained {
                if (waitUs > 0) Thread.sleep(waitUs / 1000)
                return if (super.drain(waitUs) == Drained.NOTHING) Drained.NOTHING else Drained.SOME
            }
        }
        val failure = assertThrows(IllegalStateException::class.java) {
            finished(recording(samples(frame * 3))).use {
                PcmConversion(stallNanos = 100_000_000L).run(it, encoder)
            }
        }
        assertTrue(failure.message.orEmpty().contains("stalled"))
    }

    @Test
    fun `a stopped conversion ends without converting the rest`() {
        val checks = AtomicInteger()
        val encoder = Encoder()
        assertThrows(CancellationException::class.java) {
            finished(recording(samples(frame * 1000))).use {
                PcmConversion().run(it, encoder) { checks.incrementAndGet() > 3 }
            }
        }
        assertTrue(encoder.queued.size < 1000)
    }

    @Test
    fun `a conversion waiting for the capture can be stopped`() {
        PcmFrames(recording(samples(frame))).use { frames ->
            val started = System.nanoTime()
            assertThrows(CancellationException::class.java) {
                PcmConversion().run(frames, Encoder()) { System.nanoTime() - started > 300_000_000L }
            }
        }
    }

    @Test
    fun `an encoder that ends before the recording does is an error`() {
        val encoder = object : Encoder() {
            override fun drain(waitUs: Long) =
                if (queued.size >= 2) Drained.ENDED else super.drain(waitUs)
        }
        assertThrows(IllegalStateException::class.java) {
            finished(recording(samples(frame * 10))).use { PcmConversion().run(it, encoder) }
        }
    }

    @Test
    fun `a recording with no samples is an error, not an empty file`() {
        val failure = assertThrows(IllegalStateException::class.java) {
            finished(recording(ByteArray(1))).use { PcmConversion().run(it, Encoder()) }
        }
        assertTrue(failure.message.orEmpty().contains("No captured microphone samples"))
    }
}
