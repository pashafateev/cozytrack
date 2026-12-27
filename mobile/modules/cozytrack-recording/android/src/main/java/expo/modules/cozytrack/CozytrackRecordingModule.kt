package expo.modules.cozytrack

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.functions.Coroutine
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.util.UUID
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class CozytrackRecordingModule : Module() {
    private val networkQueue = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    /** One conversion at a time, apart from the queue that starts and stops capture. */
    private val encodeQueue = CoroutineScope(SupervisorJob() + Dispatchers.IO.limitedParallelism(1))
    private val files by lazy { RecordingFiles(requireNotNull(appContext.reactContext)) }
    private val recorder by lazy {
        SharedMicRecorder(files, { RoomService.isHolding }) { id, message ->
            runCatching { sendEvent("onRecordingError", mapOf("id" to id, "message" to message)) }
        }
    }
    private val http by lazy { GuestHttp(requireNotNull(appContext.reactContext), files) }
    private val connectionFile by lazy {
        File(requireNotNull(appContext.reactContext).noBackupFilesDir, "cozytrack-connection.json")
    }

    private var roomTask: Int? = null

    /**
     * React Native pauses JavaScript timers in the background unless a headless
     * task is active. RoomFrames supplies the clock they then run on.
     */
    private fun keepTimersRunning() {
        if (roomTask != null) return
        val context = appContext.reactContext as? ReactContext ?: return
        roomTask = HeadlessJsTaskContext.getInstance(context)
            .startTask(HeadlessJsTaskConfig("CozytrackRoom", Arguments.createMap(), 0, true))
    }

    private fun releaseRoom() {
        val context = appContext.reactContext ?: return
        roomTask?.let { HeadlessJsTaskContext.getInstance(context as ReactContext).finishTask(it) }
        roomTask = null
        RoomService.release(context)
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
            recorder.stopConverting(id)
            files.remove(id)
        }
        AsyncFunction("holdRoom") Coroutine { ->
            withContext(Dispatchers.IO) { RoomService.hold(requireNotNull(appContext.reactContext)) }
            withContext(Dispatchers.Main) { keepTimersRunning() }
        }
        AsyncFunction("releaseRoom") { releaseRoom() }
        AsyncFunction("showSending") { RoomService.showSending(requireNotNull(appContext.reactContext)) }
        AsyncFunction("moveToBackground") { appContext.currentActivity?.moveTaskToBack(true) ?: false }
        Function("isRoomHeld") { RoomService.isHolding }
        AsyncFunction("startRecording") { id: String -> recorder.start(id) }
        AsyncFunction("interruptRecording") { message: String -> recorder.interrupt(message) }
        AsyncFunction("stopRecording") { recorder.stop() }
        AsyncFunction("recoverRecording") { id: String ->
            mapOf("durationMs" to recorder.recover(id))
        }
        AsyncFunction("encodeRecording") { id: String -> recorder.encode(id) }.runOnQueue(encodeQueue)
        AsyncFunction("uploadRecording") { id: String, url: String ->
            check(!recorder.isActive(id)) { "Cannot upload a recording that is still capturing" }
            http.upload(id, url)
        }.runOnQueue(networkQueue)
        OnActivityEntersBackground { recorder.setForeground(false) }
        OnActivityEntersForeground { recorder.setForeground(true) }
        OnCreate { RoomService.onReleased = { recorder.roomReleased() } }
        OnDestroy {
            RoomService.onReleased = null
            releaseRoom()
            networkQueue.launch { recorder.release() }
        }
    }
}
