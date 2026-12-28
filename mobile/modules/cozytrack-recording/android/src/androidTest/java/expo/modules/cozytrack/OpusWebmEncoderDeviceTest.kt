package expo.modules.cozytrack

import android.media.MediaExtractor
import android.media.MediaFormat
import android.os.SystemClock
import android.util.Log
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import java.io.File
import java.io.FileOutputStream
import java.util.UUID
import java.util.concurrent.CancellationException
import kotlin.concurrent.thread
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.sin
import org.junit.After
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Runs the real MediaCodec Opus encoder and WebM muxer, which JVM tests
 * cannot. Needs an attached phone or emulator:
 * `./gradlew :cozytrack-recording:connectedDebugAndroidTest`.
 */
@RunWith(AndroidJUnit4::class)
class OpusWebmEncoderDeviceTest {
    private companion object {
        const val TAG = "CozytrackEncodeTest"
        const val BYTES_PER_SECOND = OpusWebmEncoder.SAMPLE_RATE * 2
        const val TOLERANCE_US = 40_000L
    }

    private val directory = File(
        InstrumentationRegistry.getInstrumentation().targetContext.cacheDir,
        "opus-${UUID.randomUUID()}"
    ).apply { check(mkdirs()) }
    private val pcm = File(directory, "capture.pcm")
    private val webm = File(directory, "recording.webm")

    @After
    fun clear() {
        directory.deleteRecursively()
    }

    /** A 440 Hz tone as 48 kHz mono PCM16, starting at the given sample. */
    private fun tone(bytes: Int, fromSample: Long = 0): ByteArray {
        val data = ByteArray(bytes)
        for (index in 0 until bytes / 2) {
            val value = (sin(2 * PI * 440 * (fromSample + index) / OpusWebmEncoder.SAMPLE_RATE) * 12000).toInt()
            data[index * 2] = value.toByte()
            data[index * 2 + 1] = (value shr 8).toByte()
        }
        return data
    }

    private fun writeTone(byteLength: Long) = FileOutputStream(pcm).use { output ->
        var written = 0L
        while (written < byteLength) {
            val chunk = minOf(BYTES_PER_SECOND.toLong(), byteLength - written).toInt()
            output.write(tone(chunk, written / 2))
            written += chunk
        }
    }

    private fun pcmUs(byteLength: Long) = byteLength / 2 * 1_000_000L / OpusWebmEncoder.SAMPLE_RATE

    /** Checks the file is one 48 kHz mono Opus track as long as the samples it came from. */
    private fun assertOpusWebm(byteLength: Long) {
        assertTrue("No finished WebM", webm.length() > 0)
        assertFalse("The working file was left behind", File(directory, "encoding.webm").exists())
        val extractor = MediaExtractor()
        try {
            extractor.setDataSource(webm.absolutePath)
            assertEquals(1, extractor.trackCount)
            val format = extractor.getTrackFormat(0)
            assertEquals(MediaFormat.MIMETYPE_AUDIO_OPUS, format.getString(MediaFormat.KEY_MIME))
            assertEquals(OpusWebmEncoder.SAMPLE_RATE, format.getInteger(MediaFormat.KEY_SAMPLE_RATE))
            assertEquals(1, format.getInteger(MediaFormat.KEY_CHANNEL_COUNT))

            extractor.selectTrack(0)
            var packets = 0
            var lastUs = -1L
            while (extractor.sampleTime >= 0) {
                packets++
                lastUs = extractor.sampleTime
                extractor.advance()
            }
            val expectedUs = pcmUs(byteLength)
            val audioUs = lastUs + 20_000 // Each Opus packet here carries 20 ms.
            val statedUs = if (format.containsKey(MediaFormat.KEY_DURATION)) format.getLong(MediaFormat.KEY_DURATION) else null
            Log.i(TAG, "expected $expectedUs us; $packets packets ending at $audioUs us; file states $statedUs us; ${webm.length()} bytes")
            assertTrue("Audio runs to $audioUs us, expected $expectedUs us", abs(audioUs - expectedUs) <= TOLERANCE_US)
            if (statedUs != null) {
                assertTrue("File states $statedUs us, expected $expectedUs us", abs(statedUs - expectedUs) <= TOLERANCE_US)
            }
        } finally {
            extractor.release()
        }
    }

    @Test
    fun aFinishedRecordingBecomesOneOpusTrackOfTheSameLength() {
        val byteLength = 30L * BYTES_PER_SECOND
        writeTone(byteLength)
        assertEquals(30_000L, OpusWebmEncoder().encode(pcm, webm))
        assertOpusWebm(byteLength)
    }

    @Test
    fun aFinishedRecordingEndingInAShortFrameBecomesOneOpusTrackOfTheSameLength() {
        val byteLength = 5L * BYTES_PER_SECOND + 960
        writeTone(byteLength)
        OpusWebmEncoder().encode(pcm, webm)
        assertOpusWebm(byteLength)
    }

    /**
     * Converts while a writer appends 10 ms at a time in real time, as the
     * capture does, and closes the recording only once the conversion has
     * caught up with everything written.
     */
    private fun convertWhileItGrows(byteLength: Long) {
        check(pcm.createNewFile())
        PcmFrames(pcm).use { frames ->
            val wholeFrames = byteLength / PcmFrames.FRAME_BYTES * PcmFrames.FRAME_BYTES
            val capture = thread {
                FileOutputStream(pcm, true).use { output ->
                    var written = 0L
                    while (written < byteLength) {
                        val chunk = minOf(960L, byteLength - written).toInt()
                        output.write(tone(chunk, written / 2))
                        written += chunk
                        SystemClock.sleep(10)
                    }
                }
                val deadline = SystemClock.elapsedRealtime() + 10_000
                while (frames.consumed < wholeFrames && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(5)
                Log.i(TAG, "capture closing with ${frames.consumed} of $byteLength bytes already converted")
                frames.finish(pcm.length())
            }
            OpusWebmEncoder().encode(frames, webm)
            capture.join()
            assertEquals(byteLength, frames.consumed)
        }
        assertOpusWebm(byteLength)
    }

    @Test
    fun aRecordingConvertedWhileItGrowsIsTheSameLength() {
        // A whole number of frames, all converted before the capture closes: unless a
        // frame was still waiting for the encoder, the input is ended by an empty frame.
        convertWhileItGrows(6L * BYTES_PER_SECOND)
    }

    @Test
    fun aRecordingConvertedWhileItGrowsCanEndInAShortFrame() {
        convertWhileItGrows(6L * BYTES_PER_SECOND + 960)
    }

    /**
     * Converting while recording only works if the phone converts faster than
     * it records. Twice as fast leaves room for a busy phone; the Galaxy A15
     * measured about 4x.
     */
    @Test
    fun fiveMinutesConvertAtLeastTwiceAsFastAsTheyWereRecorded() {
        val byteLength = 300L * BYTES_PER_SECOND
        writeTone(byteLength)
        val started = SystemClock.elapsedRealtime()
        OpusWebmEncoder().encode(pcm, webm)
        val tookMs = SystemClock.elapsedRealtime() - started
        val report = "Converted 300 s of audio in $tookMs ms (${"%.1f".format(300_000.0 / tookMs)}x real time)"
        Log.i(TAG, report)
        println(report)
        assertOpusWebm(byteLength)
        assertTrue(report, tookMs < 150_000)
    }

    @Test
    fun aStoppedConversionLeavesNoFinishedFile() {
        writeTone(2L * BYTES_PER_SECOND)
        PcmFrames(pcm).use { frames ->
            val started = SystemClock.elapsedRealtime()
            assertThrows(CancellationException::class.java) {
                // Never finished: it converts what is there, waits for more, and is then stopped.
                OpusWebmEncoder().encode(frames, webm) { SystemClock.elapsedRealtime() - started > 1500 }
            }
        }
        assertFalse(webm.exists())
        assertFalse(File(directory, "encoding.webm").exists())
    }
}
