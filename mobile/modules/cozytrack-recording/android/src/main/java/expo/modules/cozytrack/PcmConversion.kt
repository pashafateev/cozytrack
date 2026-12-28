package expo.modules.cozytrack

import java.util.concurrent.CancellationException

/** What [OpusStream.drain] found. */
enum class Drained { NOTHING, SOME, ENDED }

/**
 * The encoder and the file it writes, as the conversion loop sees them:
 * MediaCodec and MediaMuxer in the app, a stand-in in JVM tests.
 */
interface OpusStream {
    /**
     * Takes [size] bytes of [frame] if the encoder has room right now, and
     * says whether it did. [last] marks the end of the recording; the last
     * frame may be empty.
     */
    fun queue(frame: ByteArray, size: Int, timestampUs: Long, last: Boolean): Boolean

    /** Moves encoded audio that is ready into the file, waiting up to [waitUs] for some. */
    fun drain(waitUs: Long): Drained
}

/**
 * The one loop that turns samples into encoded audio, whether the recording
 * is finished or still being captured.
 *
 * It never waits for the encoder after each frame: it moves whatever encoded
 * audio is ready, gives the encoder as many frames as it has room for, and
 * waits only when neither is possible.
 */
class PcmConversion(private val stallNanos: Long = 15_000_000_000L) {
    private companion object {
        const val ENCODER_WAIT_US = 10_000L
        /** A finishing capture ends this wait early, so it only bounds how often a quiet loop wakes. */
        const val CAPTURE_WAIT_MS = 100L
    }

    /** Returns the bytes converted, which is all of the finished recording. */
    fun run(frames: PcmFrames, stream: OpusStream, cancelled: () -> Boolean = { false }): Long {
        var size = PcmFrames.NOTHING_YET // A frame that was read and is waiting for room.
        var inputEnded = false
        var outputEnded = false
        var lastProgress = System.nanoTime()
        while (!outputEnded) {
            if (cancelled()) throw CancellationException("The conversion was stopped")
            var progressed = false
            var drained = stream.drain(0)
            while (drained == Drained.SOME) {
                progressed = true
                drained = stream.drain(0)
            }
            if (drained == Drained.ENDED) break

            var caughtUp = false
            while (!inputEnded) {
                if (size == PcmFrames.NOTHING_YET) size = frames.next()
                if (size == PcmFrames.NOTHING_YET) {
                    caughtUp = true
                    break
                }
                val bytes = maxOf(size, 0) // Nothing left: an empty frame ends the input.
                val last = size == PcmFrames.ENDED || frames.atEnd()
                val timestampUs = (frames.consumed - bytes) / 2 * 1_000_000L / OpusWebmEncoder.SAMPLE_RATE
                if (!stream.queue(frames.frame, bytes, timestampUs, last)) break
                size = PcmFrames.NOTHING_YET
                inputEnded = last
                progressed = true
            }

            when {
                progressed -> lastProgress = System.nanoTime()
                // The capture decides when more arrives, so this is not the encoder stalling.
                caughtUp -> {
                    frames.awaitMore(CAPTURE_WAIT_MS)
                    lastProgress = System.nanoTime()
                }
                else -> {
                    when (stream.drain(ENCODER_WAIT_US)) {
                        Drained.SOME -> lastProgress = System.nanoTime()
                        Drained.ENDED -> outputEnded = true
                        Drained.NOTHING -> check(System.nanoTime() - lastProgress < stallNanos) {
                            "Native Opus encoder stalled; local PCM has been retained"
                        }
                    }
                }
            }
        }
        check(inputEnded && frames.atEnd()) { "The encoder finished before the recording did" }
        check(frames.consumed > 0) { "No captured microphone samples are available" }
        return frames.consumed
    }
}
