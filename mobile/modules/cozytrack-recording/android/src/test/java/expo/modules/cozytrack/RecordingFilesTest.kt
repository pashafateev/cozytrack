package expo.modules.cozytrack

import android.content.Context
import android.util.AtomicFile
import androidx.test.core.app.ApplicationProvider
import java.io.File
import java.util.UUID
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [29])
class RecordingFilesTest {
    private val context = ApplicationProvider.getApplicationContext<Context>()
    private val files = RecordingFiles(context)

    @Test
    fun `manifest survives store recreation and failed replacement`() {
        val id = UUID.randomUUID().toString()
        val first = """{"id":"$id","state":"recording"}"""
        files.putManifest(id, first)
        val file = File(files.directory(id), "recording.json")
        val atomic = AtomicFile(file)
        val write = atomic.startWrite()
        write.write("""{"id":""".toByteArray())
        atomic.failWrite(write)
        assertTrue(RecordingFiles(context).listManifests().contains(first))
        files.remove(id)
    }

    @Test
    fun `paths and manifest identities cannot escape private storage`() {
        assertThrows(IllegalArgumentException::class.java) { files.directory("../elsewhere") }
        val id = UUID.randomUUID().toString()
        assertThrows(IllegalArgumentException::class.java) {
            files.putManifest(id, """{"id":"not-the-same-recording"}""")
        }
    }
}
