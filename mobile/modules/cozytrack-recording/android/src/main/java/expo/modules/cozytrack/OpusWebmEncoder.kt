package expo.modules.cozytrack

import android.media.MediaCodec
import android.media.MediaCodecList
import android.media.MediaFormat
import android.media.MediaMuxer
import java.io.File
import java.io.RandomAccessFile
import java.util.concurrent.CancellationException

/**
 * Keep raw 48 kHz mono PCM on disk until the server accepts the final artifact.
 * Encoding is retryable after process death and never needs a second microphone.
 *
 * The same conversion runs while a take is captured and, if that did not
 * finish, again from the retained samples. Either way it writes encoding.webm
 * and renames it to the output only once it is complete and on disk, so a
 * file with the output's name is always a whole recording.
 */
class OpusWebmEncoder {
    companion object {
        const val SAMPLE_RATE = 48000
        const val CHANNELS = 1
        private const val BIT_RATE = 256000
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

    /** Converts a finished recording. Returns its length in milliseconds. */
    fun encode(pcm: File, output: File): Long {
        val byteLength = pcm.length()
        check(byteLength / 2 * 2 > 0) { "No captured microphone samples are available" }
        return PcmFrames(pcm).use { frames ->
            frames.finish(byteLength)
            encode(frames, output)
        }
    }

    /**
     * Converts a recording that may still be capturing, following it until
     * the capture closes. [cancelled] stops it without leaving a finished file.
     */
    fun encode(frames: PcmFrames, output: File, cancelled: () -> Boolean = { false }): Long {
        requireEncoder()
        val temporary = File(output.parentFile, "encoding.webm")
        val codec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_OPUS)
        var working: RandomAccessFile? = null
        var muxer: MediaMuxer? = null
        var stream: CodecStream? = null
        var codecStarted = false
        var committed = false
        try {
            codec.configure(format(), null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
            codec.start()
            codecStarted = true
            // MediaMuxer(path) opens its file in "rws" mode, so every write the WebM
            // writer makes waits for storage. Plain writes and one sync before the
            // rename are as safe, and leave the disk to the capture.
            val file = RandomAccessFile(temporary, "rw")
            working = file
            file.setLength(0)
            val mediaMuxer = MediaMuxer(file.fd, MediaMuxer.OutputFormat.MUXER_OUTPUT_WEBM)
            muxer = mediaMuxer
            val codecStream = CodecStream(codec, mediaMuxer)
            stream = codecStream
            // No whole-take Blob, base64, or audio bytes on the JS bridge.
            val byteLength = PcmConversion().run(frames, codecStream, cancelled)
            check(codecStream.muxerStarted) { "Encoder did not produce a WebM audio track" }
            if (cancelled()) throw CancellationException("The conversion was stopped")
            mediaMuxer.stop()
            codecStream.muxerStarted = false
            mediaMuxer.release()
            muxer = null
            file.fd.sync()
            file.close()
            working = null
            check(temporary.length() > 0 && temporary.renameTo(output)) {
                "Could not commit local WebM; local PCM has been retained"
            }
            committed = true
            return (byteLength / 2) * 1000L / SAMPLE_RATE
        } finally {
            if (stream?.muxerStarted == true) runCatching { muxer?.stop() }
            runCatching { muxer?.release() }
            if (codecStarted) runCatching { codec.stop() }
            codec.release()
            runCatching { working?.close() }
            // A partial file is useless: the next conversion starts from the samples.
            if (!committed) runCatching { temporary.delete() }
        }
    }

    /** MediaCodec's Opus encoder feeding MediaMuxer's WebM file. */
    private class CodecStream(private val codec: MediaCodec, private val muxer: MediaMuxer) : OpusStream {
        private val info = MediaCodec.BufferInfo()
        private var track = -1
        var muxerStarted = false

        override fun queue(frame: ByteArray, size: Int, timestampUs: Long, last: Boolean): Boolean {
            val index = codec.dequeueInputBuffer(0)
            if (index < 0) return false
            val buffer = checkNotNull(codec.getInputBuffer(index))
            buffer.clear()
            check(buffer.remaining() >= size) { "Opus encoder cannot take a whole 20 ms frame" }
            buffer.put(frame, 0, size)
            codec.queueInputBuffer(
                index, 0, size, timestampUs,
                if (last) MediaCodec.BUFFER_FLAG_END_OF_STREAM else 0
            )
            return true
        }

        override fun drain(waitUs: Long): Drained {
            val index = codec.dequeueOutputBuffer(info, waitUs)
            if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                check(!muxerStarted) { "Opus output changed format while encoding" }
                track = muxer.addTrack(codec.outputFormat)
                muxer.start()
                muxerStarted = true
                return Drained.SOME
            }
            if (index < 0) return Drained.NOTHING
            try {
                if (info.size > 0 && info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG == 0) {
                    check(muxerStarted) { "Opus output arrived before its format" }
                    val buffer = checkNotNull(codec.getOutputBuffer(index))
                    buffer.position(info.offset)
                    buffer.limit(info.offset + info.size)
                    muxer.writeSampleData(track, buffer, info)
                }
                return if (info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0) Drained.ENDED else Drained.SOME
            } finally {
                codec.releaseOutputBuffer(index, false)
            }
        }
    }
}
