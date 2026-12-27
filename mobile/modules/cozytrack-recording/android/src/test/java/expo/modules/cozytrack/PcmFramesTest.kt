package expo.modules.cozytrack

import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class PcmFramesTest {
    @get:Rule
    val folder = TemporaryFolder()

    private val frame = PcmFrames.FRAME_BYTES

    private fun samples(count: Int, from: Int = 0) = ByteArray(count) { ((it + from) * 31 + 7).toByte() }

    private fun recording(bytes: ByteArray) = folder.newFile().apply { writeBytes(bytes) }

    private fun append(file: File, bytes: ByteArray) = FileOutputStream(file, true).use { it.write(bytes) }

    /** Reads frames until there is nothing more to hand out right now. */
    private fun PcmFrames.readFrames(): List<ByteArray> {
        val read = mutableListOf<ByteArray>()
        while (true) {
            val size = next()
            if (size <= 0) return read
            read += frame.copyOf(size)
        }
    }

    private fun List<ByteArray>.joined() = fold(ByteArray(0)) { all, part -> all + part }

    @Test
    fun `a finished recording is handed out in whole 20 ms frames and a shorter last one`() {
        val bytes = samples(frame * 2 + 960)
        val file = recording(bytes)
        PcmFrames(file).use { frames ->
            frames.finish(file.length())
            val read = frames.readFrames()
            assertEquals(listOf(frame, frame, 960), read.map { it.size })
            assertArrayEquals(bytes, read.joined())
            assertEquals(PcmFrames.ENDED, frames.next())
            assertEquals(bytes.size.toLong(), frames.consumed)
            assertTrue(frames.atEnd())
        }
    }

    @Test
    fun `there is nothing yet once the reader has caught up with a recording still being written`() {
        val file = recording(samples(frame + 500))
        PcmFrames(file).use { frames ->
            assertEquals(frame, frames.next())
            // Half a frame is on disk, but only the end of a recording may be short.
            assertEquals(PcmFrames.NOTHING_YET, frames.next())
            assertEquals(PcmFrames.NOTHING_YET, frames.next())
            assertEquals(frame.toLong(), frames.consumed)
            assertFalse(frames.atEnd())
            assertNull(frames.finalBytes)
        }
    }

    @Test
    fun `samples written later are read`() {
        val bytes = samples(frame * 3)
        val file = recording(bytes.copyOf(frame + 500))
        PcmFrames(file).use { frames ->
            val read = frames.readFrames().toMutableList()
            assertEquals(1, read.size)
            append(file, bytes.copyOfRange(frame + 500, frame * 2 + 10))
            read += frames.readFrames()
            assertEquals(2, read.size)
            append(file, bytes.copyOfRange(frame * 2 + 10, frame * 3))
            read += frames.readFrames()
            assertEquals(listOf(frame, frame, frame), read.map { it.size })
            assertArrayEquals(bytes, read.joined())
        }
    }

    @Test
    fun `the recording ends exactly at its final length`() {
        val bytes = samples(frame + 500)
        val file = recording(bytes)
        PcmFrames(file).use { frames ->
            assertEquals(frame, frames.next())
            assertEquals(PcmFrames.NOTHING_YET, frames.next())
            frames.finish(file.length())
            assertEquals(500, frames.next())
            assertArrayEquals(bytes.copyOfRange(frame, frame + 500), frames.frame.copyOf(500))
            assertTrue(frames.atEnd())
            assertEquals(PcmFrames.ENDED, frames.next())
            assertEquals(PcmFrames.ENDED, frames.next())
            assertEquals((frame + 500).toLong(), frames.consumed)
            assertEquals((frame + 500).toLong(), frames.finalBytes)
        }
    }

    @Test
    fun `a torn odd last byte is dropped`() {
        val bytes = samples(frame + 501)
        val file = recording(bytes)
        PcmFrames(file).use { frames ->
            frames.finish(file.length())
            val read = frames.readFrames()
            assertEquals(listOf(frame, 500), read.map { it.size })
            assertArrayEquals(bytes.copyOf(frame + 500), read.joined())
            assertEquals(PcmFrames.ENDED, frames.next())
            assertEquals((frame + 500).toLong(), frames.finalBytes)
        }
    }

    @Test
    fun `nothing past the final length is read`() {
        val file = recording(samples(frame * 2))
        PcmFrames(file).use { frames ->
            frames.finish(frame.toLong())
            assertEquals(frame, frames.next())
            assertEquals(PcmFrames.ENDED, frames.next())
            assertEquals(frame.toLong(), frames.consumed)
        }
    }

    @Test
    fun `a frame read just before the recording finished turns out to be the last`() {
        val file = recording(samples(frame))
        PcmFrames(file).use { frames ->
            assertEquals(frame, frames.next())
            assertFalse(frames.atEnd())
            frames.finish(file.length())
            assertTrue(frames.atEnd())
            assertEquals(PcmFrames.ENDED, frames.next())
        }
    }

    @Test
    fun `a finished recording with no samples ends at once`() {
        val file = recording(ByteArray(1))
        PcmFrames(file).use { frames ->
            frames.finish(file.length())
            assertEquals(PcmFrames.ENDED, frames.next())
            assertEquals(0L, frames.consumed)
            assertEquals(0L, frames.finalBytes)
        }
    }

    @Test
    fun `a recording shorter on disk than its final length is an error, not silence`() {
        val file = recording(samples(frame))
        PcmFrames(file).use { frames ->
            frames.finish(frame * 2L)
            assertEquals(frame, frames.next())
            assertThrows(Exception::class.java) { frames.next() }
        }
    }

    @Test
    fun `waiting for more samples ends as soon as the recording finishes`() {
        val file = recording(samples(frame))
        PcmFrames(file).use { frames ->
            val started = System.nanoTime()
            val waiter = thread { frames.awaitMore(30_000) }
            Thread.sleep(100)
            frames.finish(file.length())
            waiter.join(5000)
            assertFalse(waiter.isAlive)
            assertTrue(TimeUnit.NANOSECONDS.toSeconds(System.nanoTime() - started) < 5)
            // Finished already: there is nothing to wait for.
            frames.awaitMore(30_000)
        }
    }

    @Test
    fun `waiting for more samples gives up after the time it was given`() {
        PcmFrames(recording(samples(frame))).use { frames ->
            val started = System.nanoTime()
            frames.awaitMore(50)
            val waitedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - started)
            assertTrue("waited $waitedMs ms", waitedMs in 40..5000)
        }
    }
}
