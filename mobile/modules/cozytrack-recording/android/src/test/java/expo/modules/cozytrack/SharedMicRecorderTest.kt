package expo.modules.cozytrack

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import java.util.UUID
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
}
