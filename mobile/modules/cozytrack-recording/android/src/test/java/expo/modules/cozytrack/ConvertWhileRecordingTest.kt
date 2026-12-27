package expo.modules.cozytrack

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import java.io.ByteArrayOutputStream
import java.io.File
import java.nio.ByteBuffer
import java.util.UUID
import java.util.concurrent.CancellationException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread
import kotlin.random.Random
import livekit.org.webrtc.AudioTrackSink
import org.junit.After
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

/**
 * Runs whole captures with stand-in samples and a stand-in encoder. The real
 * encoder is covered on a phone by OpusWebmEncoderDeviceTest.
 */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ConvertWhileRecordingTest {
    private val files = RecordingFiles(ApplicationProvider.getApplicationContext<Context>())
    private val microphone = Microphone()
    private val errors = CopyOnWriteArrayList<String>()
    /** The samples each conversion after the take was given, by recording. */
    private val convertedAfterwards = CopyOnWriteArrayList<Pair<String, ByteArray>>()
    /** The samples each conversion during the take read, by recording. */
    private val convertedMeanwhile = ConcurrentHashMap<String, ByteArray>()
    private val recorders = mutableListOf<SharedMicRecorder>()
    private val waiting = mutableListOf<CountDownLatch>()

    private class Microphone : SampleSource {
        @Volatile var sink: AudioTrackSink? = null

        override fun register(sink: AudioTrackSink) {
            this.sink = sink
        }

        override fun unregister(sink: AudioTrackSink) {
            if (this.sink === sink) this.sink = null
        }

        /** Delivers samples the way LiveKit does: 10 ms at a time. */
        fun deliver(samples: ByteArray) {
            val listener = checkNotNull(sink) { "Nothing is capturing" }
            for (start in samples.indices step 960) {
                val size = minOf(960, samples.size - start)
                listener.onData(ByteBuffer.wrap(samples, start, size), 16, 48000, 1, size / 2, 0L)
                if (start / 960 % 20 == 19) Thread.sleep(1) // Stay well inside the capture's two second queue.
            }
        }
    }

    @After
    fun tearDown() {
        waiting.forEach { it.countDown() }
        recorders.forEach { runCatching { it.release() } }
    }

    private fun latch() = CountDownLatch(1).also { waiting += it }

    private fun samples(bytes: Int = 96000, seed: Int = 1) = Random(seed).nextBytes(bytes)

    /**
     * Stands in for the encoder: follows the take to its end, then commits
     * everything it read as the finished file, the way the encoder commits.
     */
    private fun copying(beforeCommit: () -> Unit = {}) = { frames: PcmFrames, output: File, cancelled: () -> Boolean ->
        val read = ByteArrayOutputStream()
        while (true) {
            if (cancelled()) throw CancellationException()
            val size = frames.next()
            if (size == PcmFrames.ENDED) break
            if (size == PcmFrames.NOTHING_YET) frames.awaitMore(10) else read.write(frames.frame, 0, size)
        }
        convertedMeanwhile[output.parentFile!!.name] = read.toByteArray()
        beforeCommit()
        if (cancelled()) throw CancellationException()
        val working = File(output.parentFile, "encoding.webm")
        working.writeBytes(read.toByteArray())
        check(working.renameTo(output))
    }

    private fun recorder(whileCapturing: (PcmFrames, File, () -> Boolean) -> Unit) = SharedMicRecorder(
        files,
        { true },
        { pcm, output ->
            convertedAfterwards += pcm.parentFile!!.name to pcm.readBytes()
            output.writeBytes(pcm.readBytes())
        },
        {},
        microphone,
        whileCapturing
    ) { _, message -> errors += message }.also { recorders += it }

    private fun begin(recorder: SharedMicRecorder): String {
        val id = UUID.randomUUID().toString()
        files.putManifest(id, """{"id":"$id"}""")
        recorder.start(id)
        return id
    }

    private fun kept(id: String) = File(files.directory(id), "capture.pcm")

    private fun finished(id: String) = File(files.directory(id), "recording.webm")

    @Test
    fun `a take converted while it was recorded is not converted again for the upload`() {
        val recorder = recorder(copying())
        val id = begin(recorder)
        val take = samples()
        microphone.deliver(take)
        val stopped = recorder.stop()
        assertEquals(false, stopped["interrupted"])
        assertEquals(1000L, stopped["durationMs"])

        recorder.encode(id)
        assertArrayEquals(take, finished(id).readBytes())
        assertTrue(convertedAfterwards.isEmpty())
        // Asking again changes nothing either.
        recorder.encode(id)
        assertTrue(convertedAfterwards.isEmpty())
    }

    @Test
    fun `stopping does not wait for the conversion to finish`() {
        val finish = latch()
        val recorder = recorder(copying(beforeCommit = { finish.await() }))
        val id = begin(recorder)
        microphone.deliver(samples())

        val stopped = AtomicReference<Map<String, Any>>()
        thread { stopped.set(recorder.stop()) }.join(5000)
        assertEquals(mapOf("durationMs" to 1000L, "interrupted" to false), stopped.get())
        assertFalse(finished(id).exists())
        assertFalse(recorder.isActive())

        finish.countDown()
        recorder.encode(id)
        assertTrue(convertedAfterwards.isEmpty())
    }

    @Test
    fun `if converting while recording fails, the take is still complete and is converted from its samples`() {
        val failed = CountDownLatch(1)
        val recorder = recorder { frames, _, _ ->
            while (frames.next() == PcmFrames.NOTHING_YET) frames.awaitMore(10)
            failed.countDown()
            throw Error("The encoder died")
        }
        val id = begin(recorder)
        val take = samples(192000)
        microphone.deliver(take.copyOf(96000))
        assertTrue(failed.await(5, TimeUnit.SECONDS))
        // Capture carries on as if nothing had happened.
        assertTrue(recorder.isActive(id))
        microphone.deliver(take.copyOfRange(96000, 192000))

        assertEquals(mapOf("durationMs" to 2000L, "interrupted" to false), recorder.stop())
        assertTrue(errors.isEmpty())
        assertArrayEquals(take, kept(id).readBytes())
        assertFalse(finished(id).exists())

        recorder.encode(id)
        assertEquals(listOf(id), convertedAfterwards.map { it.first })
        assertArrayEquals(take, convertedAfterwards.single().second)
        assertTrue(finished(id).length() > 0)
    }

    @Test
    fun `a working file left by a killed app is not taken for the finished one`() {
        val id = UUID.randomUUID().toString()
        val directory = files.directory(id)
        val take = samples()
        files.writeJson(File(directory, "capture.json"), """{"sampleRate":48000,"channels":1,"bitsPerSample":16}""")
        kept(id).writeBytes(take)
        File(directory, "encoding.webm").writeBytes(ByteArray(4096) { 7 })

        // A new process: nothing is converting this take any more.
        val recorder = recorder(copying())
        assertEquals(1000L, recorder.recover(id))
        recorder.encode(id)
        assertEquals(listOf(id), convertedAfterwards.map { it.first })
        assertArrayEquals(take, convertedAfterwards.single().second)
        assertArrayEquals(take, finished(id).readBytes())
    }

    @Test
    fun `a new take can start while the previous one is still being converted`() {
        val finish = latch()
        val recorder = recorder(copying(beforeCommit = { finish.await() }))
        val first = begin(recorder)
        val firstTake = samples(seed = 1)
        microphone.deliver(firstTake)
        assertEquals(false, recorder.stop()["interrupted"])
        assertFalse(finished(first).exists())

        val second = begin(recorder)
        val secondTake = samples(seed = 2)
        microphone.deliver(secondTake)
        assertEquals(mapOf("durationMs" to 1000L, "interrupted" to false), recorder.stop())

        finish.countDown()
        recorder.encode(first)
        recorder.encode(second)
        assertArrayEquals(firstTake, finished(first).readBytes())
        assertArrayEquals(secondTake, finished(second).readBytes())
        assertTrue(convertedAfterwards.isEmpty())
        assertTrue(errors.isEmpty())
    }

    @Test
    fun `what is kept and what is converted are exactly the samples delivered`() {
        val recorder = recorder(copying())
        val id = begin(recorder)
        // 1.01 seconds: the take ends half way through a 20 ms frame.
        val take = samples(96960)
        microphone.deliver(take.copyOf(30720))
        Thread.sleep(50)
        microphone.deliver(take.copyOfRange(30720, 60480))
        Thread.sleep(50)
        microphone.deliver(take.copyOfRange(60480, 96960))

        assertEquals(mapOf("durationMs" to 1010L, "interrupted" to false), recorder.stop())
        recorder.encode(id)
        assertArrayEquals(take, kept(id).readBytes())
        assertArrayEquals(take, convertedMeanwhile[id])
        assertArrayEquals(take, finished(id).readBytes())
        assertTrue(convertedAfterwards.isEmpty())
        assertTrue(errors.isEmpty())
    }

    @Test
    fun `the upload waits for a conversion that is still finishing instead of starting another`() {
        val finish = latch()
        val recorder = recorder(copying(beforeCommit = { finish.await() }))
        val id = begin(recorder)
        val take = samples()
        microphone.deliver(take)
        recorder.stop()

        val encoded = CountDownLatch(1)
        thread { recorder.encode(id); encoded.countDown() }
        assertFalse(encoded.await(300, TimeUnit.MILLISECONDS))
        assertTrue(convertedAfterwards.isEmpty())
        // Waiting holds nothing the next take needs.
        val next = begin(recorder)
        assertTrue(recorder.isActive(next))
        recorder.stop()

        finish.countDown()
        assertTrue(encoded.await(5, TimeUnit.SECONDS))
        assertArrayEquals(take, finished(id).readBytes())
        assertTrue(convertedAfterwards.isEmpty())
    }

    @Test
    fun `an interrupted take is converted to the end of what was kept`() {
        val recorder = recorder(copying())
        val id = begin(recorder)
        val take = samples()
        microphone.deliver(take)
        recorder.interrupt("A phone call took the microphone")

        val stopped = recorder.stop()
        assertEquals(true, stopped["interrupted"])
        assertEquals("A phone call took the microphone", stopped["error"])
        recorder.encode(id)
        assertArrayEquals(take, kept(id).readBytes())
        assertArrayEquals(kept(id).readBytes(), finished(id).readBytes())
        assertTrue(convertedAfterwards.isEmpty())
    }

    @Test
    fun `tearing the recorder down stops the conversion without finishing the file`() {
        val ended = CountDownLatch(1)
        val copy = copying()
        val recorder = recorder { frames, output, cancelled ->
            try {
                copy(frames, output, cancelled)
            } finally {
                ended.countDown()
            }
        }
        val id = begin(recorder)
        val take = samples()
        microphone.deliver(take)
        recorder.release()

        assertTrue(ended.await(5, TimeUnit.SECONDS))
        assertFalse(finished(id).exists())
        assertArrayEquals(take, kept(id).readBytes())
    }

    @Test
    fun `discarding a take stops its conversion first`() {
        val ended = CountDownLatch(1)
        val recorder = recorder { _, _, cancelled ->
            try {
                // Slow to finish: still busy long after the take stopped.
                while (!cancelled()) Thread.sleep(5)
            } finally {
                ended.countDown()
            }
        }
        val id = begin(recorder)
        microphone.deliver(samples())
        recorder.stop()
        assertEquals(1L, ended.count)

        recorder.stopConverting(id)
        assertEquals(0L, ended.count)
        files.remove(id)
        // Nothing to stop is not an error.
        recorder.stopConverting(id)
    }
}
