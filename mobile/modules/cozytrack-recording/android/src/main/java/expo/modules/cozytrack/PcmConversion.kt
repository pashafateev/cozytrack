package expo.modules.cozytrack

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
 */
class PcmConversion(private val stallNanos: Long = 15_000_000_000L) {
    /** Returns the bytes converted, which is all of the finished recording. */
    fun run(frames: PcmFrames, stream: OpusStream, cancelled: () -> Boolean = { false }): Long = TODO()
}
