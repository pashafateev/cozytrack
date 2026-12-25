package expo.modules.cozytrack

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import java.io.File
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class SharedMicRecorderTest {
    private val files = RecordingFiles(ApplicationProvider.getApplicationContext<Context>())
    private var holding = false
    private val recorder = SharedMicRecorder(files, { holding }) { _, _ -> }

    private fun refusal() = assertThrows(Throwable::class.java) {
        recorder.start(UUID.randomUUID().toString())
    }.message.orEmpty()

    @Test
    fun `a locked phone may start recording only while the room is held`() {
        recorder.setForeground(false)
        assertTrue(refusal().contains("foreground"))
        holding = true
        // Gets past the foreground rule; there is no real encoder or manifest here.
        assertFalse(refusal().contains("foreground"))
    }

    @Test
    fun `going to the background interrupts only when the room is not held`() {
        holding = true
        assertFalse(recorder.interruptsInBackground())
        holding = false
        assertTrue(recorder.interruptsInBackground())
    }

    private fun retainedSecond(): String {
        val id = UUID.randomUUID().toString()
        val directory = files.directory(id)
        files.writeJson(File(directory, "capture.json"), """{"sampleRate":48000,"channels":1,"bitsPerSample":16}""")
        File(directory, "capture.pcm").writeBytes(ByteArray(96000))
        return id
    }

    @Test
    fun `recovering a retained take only measures it and leaves encoding for the upload`() {
        // There is no Opus encoder here, so any attempt to encode would throw.
        assertEquals(1000L, recorder.recover(retainedSecond()))
    }

    @Test
    fun `a take can start while an earlier one is still encoding`() {
        val encoding = CountDownLatch(1)
        val finish = CountDownLatch(1)
        val busy = SharedMicRecorder(files, { true }, { _, output ->
            encoding.countDown()
            finish.await()
            output.writeBytes(byteArrayOf(1))
        }) { _, _ -> }
        val id = retainedSecond()
        val encoder = thread { busy.encode(id) }
        assertTrue(encoding.await(5, TimeUnit.SECONDS))
        // The start is refused for lack of a real encoder, but it must be answered now.
        val answered = CountDownLatch(1)
        thread { runCatching { busy.start(UUID.randomUUID().toString()) }; answered.countDown() }
        assertTrue(answered.await(2, TimeUnit.SECONDS))
        finish.countDown()
        encoder.join(5000)
    }

    @Test
    fun `an already encoded take is not encoded again`() {
        val id = retainedSecond()
        File(files.directory(id), "recording.webm").writeBytes(byteArrayOf(1))
        recorder.encode(id)
    }
}
