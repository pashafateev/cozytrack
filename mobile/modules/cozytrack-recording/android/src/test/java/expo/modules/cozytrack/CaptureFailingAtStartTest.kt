package expo.modules.cozytrack

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import java.io.File
import java.nio.ByteBuffer
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread
import livekit.org.webrtc.AudioTrackSink
import org.junit.After
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class CaptureFailingAtStartTest {
    private val files = RecordingFiles(ApplicationProvider.getApplicationContext<Context>())
    private val errors = CopyOnWriteArrayList<String>()
    private val convertedAfterwards = AtomicInteger()
    private val convertingMeanwhile = AtomicInteger()

    /**
     * Its very first sample is in a format the recorder refuses, which fails
     * the capture, and it leaves the capture time to close before it lets
     * the start carry on.
     */
    private val microphone = object : SampleSource {
        override fun register(sink: AudioTrackSink) {
            sink.onData(ByteBuffer.wrap(ByteArray(882)), 16, 44100, 1, 441, 0L)
            Thread.sleep(300)
        }

        override fun unregister(sink: AudioTrackSink) {}
    }

    private val recorder = SharedMicRecorder(
        files,
        { true },
        { _, _ -> convertedAfterwards.incrementAndGet() },
        {},
        microphone,
        { frames, _, cancelled ->
            convertingMeanwhile.incrementAndGet()
            try {
                // Follows the take until it is told where it ends.
                while (!cancelled() && frames.next() != PcmFrames.ENDED) frames.awaitMore(10)
            } finally {
                convertingMeanwhile.decrementAndGet()
            }
        }
    ) { _, message -> errors += message }

    @After
    fun tearDown() {
        runCatching { recorder.release() }
    }

    @Test
    fun `a take whose microphone fails while it is starting does not hold up the upload`() {
        val id = UUID.randomUUID().toString()
        files.putManifest(id, """{"id":"$id"}""")
        // Whether the start is refused or the take begins already failed is not the point here.
        runCatching { recorder.start(id) }
        if (recorder.isActive(id)) assertEquals(true, recorder.stop()["interrupted"])
        assertEquals(1, errors.size)
        assertTrue(errors.single().contains("48 kHz mono PCM16"))

        // The upload asks for the file. One queue serves every recording, so this must come back.
        val asking = thread { runCatching { recorder.encode(id) } }
        asking.join(TimeUnit.SECONDS.toMillis(5))
        assertFalse("The upload is still waiting for a conversion that will never end", asking.isAlive)
        assertEquals(1, convertedAfterwards.get())
        assertEquals(0, convertingMeanwhile.get())
        assertFalse(File(files.directory(id), "recording.webm").exists())
    }
}
