package expo.modules.cozytrack

import android.os.SystemClock
import com.livekit.reactnative.LiveKitReactNative
import livekit.org.webrtc.AudioTrackSink
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/** Where microphone samples come from: LiveKit in the app, a stand-in in JVM tests. */
interface SampleSource {
    fun register(sink: AudioTrackSink)
    fun unregister(sink: AudioTrackSink)
}

/** LiveKit's one microphone, shared with the call. */
object LiveKitMicrophone : SampleSource {
    override fun register(sink: AudioTrackSink) {
        LiveKitReactNative.audioRecordSamplesDispatcher.registerSink(sink)
    }

    override fun unregister(sink: AudioTrackSink) {
        LiveKitReactNative.audioRecordSamplesDispatcher.unregisterSink(sink)
    }
}

/**
 * Borrows LiveKit's one microphone's PCM dispatcher. Never opens AudioRecord,
 * changes publication ownership, or sends audio samples through JavaScript.
 *
 * This pins the integration to @livekit/react-native 3.1.0's Android API.
 * Device quality and interruption behavior remain unverified pilot gates.
 */
class SharedMicRecorder(
    private val files: RecordingFiles,
    private val isRoomHeld: () -> Boolean,
    private val encodeFile: (File, File) -> Unit = { pcm, output -> OpusWebmEncoder().encode(pcm, output) },
    private val requireEncoder: () -> Unit = { OpusWebmEncoder().requireEncoder() },
    private val microphone: SampleSource = LiveKitMicrophone,
    /** Converts a take while it is captured: samples to follow, the finished file, and whether to stop. */
    private val encodeWhileCapturing: (PcmFrames, File, () -> Boolean) -> Unit =
        { frames, output, cancelled -> OpusWebmEncoder().encode(frames, output, cancelled) },
    private val onError: (String, String) -> Unit
) {
    private val cleanup = Executors.newSingleThreadExecutor()
    @Volatile private var active: Capture? = null
    @Volatile private var foreground = true

    fun isActive(id: String? = null): Boolean = active?.let { id == null || it.id == id } ?: false

    @Synchronized
    fun start(id: String) {
        check(foreground || isRoomHeld()) { "This pilot records only while its screen is in the foreground" }
        check(active == null) { "A local recorder already owns the microphone samples" }
        requireEncoder()
        val directory = files.directory(id)
        check(File(directory, "recording.json").exists()) { "Persist a manifest before capture starts" }
        check(!File(directory, "capture.pcm").exists()) { "Never overwrite a retained recording" }
        files.writeJson(File(directory, "capture.json"), JSONObject().apply {
            put("sampleRate", OpusWebmEncoder.SAMPLE_RATE)
            put("channels", 1)
            put("bitsPerSample", 16)
        }.toString())
        val capture = Capture(id, directory)
        try {
            capture.start()
            active = capture
            if (!foreground && interruptsInBackground()) capture.interrupt("App left the foreground before capture was ready")
        } catch (error: Throwable) {
            capture.close()
            throw error
        }
    }

    /** Without a held room, Android feeds a background app silence instead of its microphone. */
    fun interruptsInBackground() = !isRoomHeld()

    fun setForeground(value: Boolean) {
        foreground = value
        if (!value && interruptsInBackground()) {
            active?.interrupt("App left the foreground; local audio is retained and may be incomplete")
        }
    }

    /** The room hold ended; on screen the recorder can carry on without it. */
    fun roomReleased() = setForeground(foreground)

    fun interrupt(message: String) {
        active?.interrupt(message)
    }

    @Synchronized
    fun stop(): Map<String, Any> {
        val capture = checkNotNull(active) { "No native recording is active" }
        capture.close()
        active = null
        // A format change, stall, or full disk is not silently uploaded as complete.
        val error = capture.error.get()
        if (error != null) {
            return mapOf("durationMs" to capture.durationMs(), "interrupted" to true, "error" to error)
        }
        return try {
            mapOf("durationMs" to recover(capture.id), "interrupted" to false)
        } catch (failure: Throwable) {
            mapOf(
                "durationMs" to capture.durationMs(),
                "interrupted" to true,
                "error" to (failure.message ?: "Local audio could not be read back; it is retained")
            )
        }
    }

    /** Checks and measures retained samples. Encoding is left to the upload. */
    fun recover(id: String): Long {
        val durationMs = samplesMs(checkedSamples(id))
        check(durationMs > 0) { "No captured microphone samples are available" }
        return durationMs
    }

    /**
     * Takes minutes for a long take, so it must hold no lock that start() or
     * stop() needs. Callers run one at a time. The encoder commits its file by
     * rename and retained samples never change, so an existing file is complete.
     */
    fun encode(id: String) {
        val samples = checkedSamples(id)
        val output = File(samples.parentFile, "recording.webm")
        if (output.length() == 0L) encodeFile(samples, output)
    }

    /** Stops a stopped take's conversion, so that its files can be removed. */
    fun stopConverting(id: String): Unit = TODO()

    private fun samplesMs(samples: File) = samples.length() / 2 * 1000L / OpusWebmEncoder.SAMPLE_RATE

    private fun checkedSamples(id: String): File {
        check(!isActive(id)) { "This recording is still capturing" }
        val directory = files.directory(id)
        val meta = JSONObject(files.readJson(File(directory, "capture.json")))
        check(meta.getInt("sampleRate") == OpusWebmEncoder.SAMPLE_RATE &&
            meta.getInt("channels") == 1 && meta.getInt("bitsPerSample") == 16) {
            "Retained recording has an unsupported PCM format"
        }
        return File(directory, "capture.pcm")
    }

    @Synchronized
    fun release() {
        active?.close()
        active = null
        cleanup.shutdown()
        // Do not finalize, upload, or delete files on app/bridge teardown.
    }

    private inner class Capture(val id: String, private val directory: File) : AudioTrackSink {
        // At most two seconds of 10ms callbacks in memory; fail rather than drop samples.
        private val queue = ArrayBlockingQueue<ByteArray>(200)
        private val writer = Executors.newSingleThreadExecutor()
        private val watchdog = Executors.newSingleThreadScheduledExecutor()
        private val writerFinished = CountDownLatch(1)
        private val output = FileOutputStream(File(directory, "capture.pcm"))
        val error = AtomicReference<String?>(null)
        @Volatile private var accepting = true
        @Volatile private var lastSampleMs = SystemClock.elapsedRealtime()
        private var attached = false
        private var closed = false
        private var stopping = false

        fun start() {
            writer.execute {
                try {
                    var lastSyncMs = SystemClock.elapsedRealtime()
                    while (true) {
                        val data = queue.take()
                        if (data.isEmpty()) break // Ordered drain marker, not an audio callback.
                        output.write(data)
                        val now = SystemClock.elapsedRealtime()
                        if (now - lastSyncMs >= 1000) {
                            output.fd.sync()
                            lastSyncMs = now
                        }
                    }
                } catch (_: Throwable) {
                    fail("Cannot persist microphone samples; local recording was interrupted")
                } finally {
                    try {
                        output.fd.sync()
                        output.close()
                    } catch (_: Throwable) {
                        fail("Could not commit microphone data to local storage; recording needs recovery")
                        runCatching { output.close() }
                    }
                    writerFinished.countDown()
                }
            }
            microphone.register(this)
            attached = true
            watchdog.scheduleAtFixedRate({
                if (accepting && SystemClock.elapsedRealtime() - lastSampleMs > 3000) {
                    fail("Microphone samples stopped; local recording needs recovery")
                }
            }, 1, 1, TimeUnit.SECONDS)
        }

        override fun onData(
            audioData: ByteBuffer,
            bitsPerSample: Int,
            sampleRate: Int,
            numberOfChannels: Int,
            numberOfFrames: Int,
            absoluteCaptureTimestampMs: Long
        ) {
            if (!accepting) return
            if (bitsPerSample != 16 || sampleRate != OpusWebmEncoder.SAMPLE_RATE || numberOfChannels != 1) {
                fail("Microphone format is not 48 kHz mono PCM16; the pilot cannot safely record this route")
                return
            }
            val source = audioData.duplicate()
            val byteCount = numberOfFrames * numberOfChannels * 2
            if (byteCount <= 0 || byteCount > source.remaining()) {
                fail("Microphone returned an invalid PCM frame")
                return
            }
            val bytes = ByteArray(byteCount)
            source.get(bytes)
            if (!queue.offer(bytes)) {
                fail("Local storage cannot keep up with microphone capture; samples were not silently dropped")
            }
            lastSampleMs = SystemClock.elapsedRealtime()
        }

        private fun fail(message: String) {
            if (error.compareAndSet(null, message)) {
                accepting = false
                // Do not unregister from the synchronized audio callback. Drain
                // natively even if backgrounded JavaScript cannot handle the event.
                runCatching { cleanup.execute { runCatching { close() } } }
                onError(id, message)
            }
        }

        fun interrupt(message: String) = fail(message)

        fun durationMs() = samplesMs(File(directory, "capture.pcm"))

        @Synchronized
        fun close() {
            if (closed) return
            if (attached) {
                microphone.unregister(this)
                attached = false
            }
            accepting = false
            watchdog.shutdownNow()
            if (!stopping) {
                check(writerFinished.count == 0L || queue.offer(ByteArray(0), 5, TimeUnit.SECONDS)) {
                    "PCM writer is blocked; local files have been retained"
                }
                stopping = true
            }
            writer.shutdown()
            check(writer.awaitTermination(15, TimeUnit.SECONDS)) {
                "PCM writer did not drain; local files have been retained"
            }
            closed = true
        }
    }
}
