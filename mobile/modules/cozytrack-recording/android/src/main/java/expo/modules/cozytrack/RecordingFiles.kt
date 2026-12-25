package expo.modules.cozytrack

import android.content.Context
import android.util.AtomicFile
import org.json.JSONObject
import java.io.File
import java.util.UUID

/**
 * Audio and upload capabilities stay in private, non-backed-up app storage.
 * An atomic manifest is the commit record; a process crash must never expose
 * a half-written manifest or delete the PCM needed to reconstruct its WebM.
 */
class RecordingFiles(context: Context) {
    private val root = File(context.noBackupFilesDir, "cozytrack-recordings").apply {
        check(isDirectory || mkdirs()) { "Cannot create private recording directory" }
    }

    fun directory(id: String): File {
        require(UUID.fromString(id).toString() == id) { "Invalid recording id" }
        return File(root, id).apply {
            check(isDirectory || mkdirs()) { "Cannot create recording directory" }
        }
    }

    fun writeJson(file: File, json: String) {
        JSONObject(json) // Reject malformed data before replacing the commit record.
        val atomic = AtomicFile(file)
        val output = atomic.startWrite()
        try {
            output.write(json.toByteArray(Charsets.UTF_8))
            output.fd.sync()
            atomic.finishWrite(output)
        } catch (error: Throwable) {
            atomic.failWrite(output)
            throw error
        }
    }

    fun readJson(file: File): String =
        AtomicFile(file).openRead().use { it.readBytes().toString(Charsets.UTF_8) }

    @Synchronized
    fun putManifest(id: String, json: String) {
        require(JSONObject(json).getString("id") == id) { "Manifest identity mismatch" }
        writeJson(File(directory(id), "recording.json"), json)
    }

    @Synchronized
    fun listManifests(): List<String> =
        root.listFiles().orEmpty().filter { it.isDirectory }.mapNotNull { directory ->
            val manifest = File(directory, "recording.json")
            if (!manifest.exists() && !File(directory, "recording.json.bak").exists()) {
                null
            } else {
                // Do not hide corruption by returning an empty recovery list.
                readJson(manifest)
            }
        }

    @Synchronized
    fun remove(id: String) {
        check(directory(id).deleteRecursively()) { "Could not clear local recording" }
    }
}
