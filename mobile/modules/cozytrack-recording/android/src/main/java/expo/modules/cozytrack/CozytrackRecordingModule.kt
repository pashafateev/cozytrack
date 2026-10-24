package expo.modules.cozytrack

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.util.UUID
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

class CozytrackRecordingModule : Module() {
    private val networkQueue = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val files by lazy { RecordingFiles(requireNotNull(appContext.reactContext)) }
    private val recorder by lazy {
        SharedMicRecorder(files) { id, message ->
            runCatching { sendEvent("onRecordingError", mapOf("id" to id, "message" to message)) }
        }
    }
    private val http by lazy { GuestHttp(requireNotNull(appContext.reactContext), files) }
    private val connectionFile by lazy {
        File(requireNotNull(appContext.reactContext).noBackupFilesDir, "cozytrack-connection.json")
    }

    override fun definition() = ModuleDefinition {
        Name("CozytrackRecording")
        Events("onRecordingError")

        Function("createId") { UUID.randomUUID().toString() }
        AsyncFunction("configureApi") { origin: String, allowDevelopmentHttp: Boolean ->
            check(!recorder.isActive()) { "Cannot change server during local capture" }
            http.configure(origin, allowDevelopmentHttp)
        }
        AsyncFunction("httpRequest") {
            url: String, method: String, headers: Map<String, String>, body: String?, credentials: String ->
            http.request(url, method, headers, body, credentials)
        }.runOnQueue(networkQueue)
        AsyncFunction("rememberConnection") { json: String ->
            files.writeJson(connectionFile, json)
        }
        AsyncFunction("getConnection") {
            if (connectionFile.exists()) files.readJson(connectionFile) else null
        }
        AsyncFunction("listManifests") { files.listManifests() }
        AsyncFunction("putManifest") { id: String, json: String ->
            files.putManifest(id, json)
        }
        AsyncFunction("removeRecording") { id: String ->
            check(!recorder.isActive(id)) { "Cannot discard an active recording" }
            files.remove(id)
        }
        AsyncFunction("startRecording") { id: String -> recorder.start(id) }
        AsyncFunction("interruptRecording") { message: String -> recorder.interrupt(message) }
        AsyncFunction("stopRecording") { recorder.stop() }
        AsyncFunction("recoverRecording") { id: String ->
            mapOf("durationMs" to recorder.recover(id))
        }
        AsyncFunction("uploadRecording") { id: String, url: String ->
            check(!recorder.isActive(id)) { "Cannot upload a recording that is still capturing" }
            http.upload(id, url)
        }.runOnQueue(networkQueue)
        OnActivityEntersBackground { recorder.setForeground(false) }
        OnActivityEntersForeground { recorder.setForeground(true) }
        OnDestroy { networkQueue.launch { recorder.release() } }
    }
}
