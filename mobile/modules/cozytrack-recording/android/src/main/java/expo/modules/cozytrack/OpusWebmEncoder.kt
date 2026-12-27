package expo.modules.cozytrack

import android.media.MediaCodec
import android.media.MediaCodecList
import android.media.MediaFormat
import android.media.MediaMuxer
import java.io.File
import java.io.FileInputStream
import java.io.RandomAccessFile

/**
 * Keep raw 48 kHz mono PCM on disk until the server accepts the final artifact.
 * Encoding is retryable after process death and never needs a second microphone.
 */
class OpusWebmEncoder {
    companion object {
        const val SAMPLE_RATE = 48000
        const val CHANNELS = 1
        private const val BIT_RATE = 256000
        private const val TIMEOUT_US = 10000L
    }

    private fun format() = MediaFormat.createAudioFormat(
        MediaFormat.MIMETYPE_AUDIO_OPUS, SAMPLE_RATE, CHANNELS
    ).apply {
        setInteger(MediaFormat.KEY_BIT_RATE, BIT_RATE)
        setInteger(MediaFormat.KEY_PCM_ENCODING, android.media.AudioFormat.ENCODING_PCM_16BIT)
    }

    fun requireEncoder() {
        check(MediaCodecList(MediaCodecList.REGULAR_CODECS).findEncoderForFormat(format()) != null) {
            "This device has no compatible 48 kHz mono Opus encoder"
        }
    }

    /**
     * Converts a recording that may still be capturing, following it until
     * the capture closes. [cancelled] stops it without leaving a finished file.
     */
    fun encode(frames: PcmFrames, output: File, cancelled: () -> Boolean = { false }): Long = TODO()

    fun encode(pcm: File, output: File): Long {
        val byteLength = pcm.length() / 2 * 2 // Drop only a torn last 16-bit sample.
        check(byteLength > 0) { "No captured microphone samples are available" }
        requireEncoder()
        val temporary = File(output.parentFile, "encoding.webm")
        val codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_OPUS)
        var muxer: MediaMuxer? = null
        var codecStarted = false
        var muxerStarted = false
        try {
            codec.configure(format(), null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            codec.start()
            codecStarted = true
            val mediaMuxer = MediaMuxer(temporary.absolutePath, MediaMuxer.OutputFormat.MUXER_OUTPUT_WEBM)
            muxer = mediaMuxer
            var track = -1
            var bytesRead = 0L
            var inputEnded = false
            var outputEnded = false
            var lastProgress = System.nanoTime()
            val info = MediaCodec.BufferInfo()
            FileInputStream(pcm).use { input ->
                // No whole-take Blob, base64, or audio bytes on the JS bridge.
                while (!outputEnded) {
                    if (!inputEnded) {
                        val index = codec.dequeueInputBuffer(TIMEOUT_US)
                        if (index >= 0) {
                            val buffer = checkNotNull(codec.getInputBuffer(index))
                            buffer.clear()
                            val remaining = byteLength - bytesRead
                            // Supply integral 20ms frames (or the final shorter frame).
                            val size = minOf(1920L, buffer.remaining().toLong(), remaining).toInt() / 2 * 2
                            val bytes = ByteArray(size)
                            var read = 0
                            while (read < size) {
                                val count = input.read(bytes, read, size - read)
                                check(count > 0) { "Captured PCM ended unexpectedly" }
                                read += count
                            }
                            buffer.put(bytes)
                            val timestampUs = (bytesRead / 2) * 1_000_000L / SAMPLE_RATE
                            bytesRead += size
                            inputEnded = bytesRead >= byteLength
                            codec.queueInputBuffer(
                                index, 0, size, timestampUs,
                                if (inputEnded) MediaCodec.BUFFER_FLAG_END_OF_STREAM else 0
                            )
                            lastProgress = System.nanoTime()
                        }
                    }
                    when (val index = codec.dequeueOutputBuffer(info, TIMEOUT_US)) {
                        MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                            check(!muxerStarted) { "Opus output changed format while encoding" }
                            track = mediaMuxer.addTrack(codec.outputFormat)
                            mediaMuxer.start()
                            muxerStarted = true
                            lastProgress = System.nanoTime()
                        }
                        else -> if (index >= 0) {
                            try {
                                if (info.size > 0 && info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0) {
                                    check(muxerStarted) { "Opus output arrived before its format" }
                                    val buffer = checkNotNull(codec.getOutputBuffer(index))
                                    buffer.position(info.offset)
                                    buffer.limit(info.offset + info.size)
                                    mediaMuxer.writeSampleData(track, buffer, info)
                                }
                                outputEnded = info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0
                                lastProgress = System.nanoTime()
                            } finally {
                                codec.releaseOutputBuffer(index, false)
                            }
                        }
                    }
                    check(System.nanoTime() - lastProgress < 15_000_000_000L) {
                        "Native Opus encoder stalled; local PCM has been retained"
                    }
                }
            }
            check(muxerStarted) { "Encoder did not produce a WebM audio track" }
            mediaMuxer.stop()
            muxerStarted = false
            mediaMuxer.release()
            muxer = null
            RandomAccessFile(temporary, "rw").use { it.fd.sync() }
            check(temporary.length() > 0 && temporary.renameTo(output)) {
                "Could not commit local WebM; local PCM has been retained"
            }
            return (byteLength / 2) * 1000L / SAMPLE_RATE
        } finally {
            if (muxerStarted) runCatching { muxer?.stop() }
            runCatching { muxer?.release() }
            if (codecStarted) runCatching { codec.stop() }
            codec.release()
        }
    }
}
