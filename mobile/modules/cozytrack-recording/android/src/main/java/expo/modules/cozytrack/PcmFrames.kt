package expo.modules.cozytrack

import java.io.Closeable
import java.io.File

/**
 * Hands out a recording's samples one 20 ms frame at a time, and can follow
 * a recording that is still being captured. It reads the file the capture
 * writes, so it can never slow the capture down or make it drop samples, and
 * what it hands out is exactly what is kept on disk for recovery.
 *
 * One thread reads; another may call [finish].
 */
class PcmFrames(file: File) : Closeable {
    companion object {
        /** 20 ms of 48 kHz mono PCM16. */
        const val FRAME_BYTES = 1920
        /** The reader has caught up with a capture that is still writing. */
        const val NOTHING_YET = 0
        const val ENDED = -1
    }

    /** Holds the frame the last [next] returned. */
    val frame = ByteArray(FRAME_BYTES)

    /** Bytes handed out so far. */
    val consumed: Long get() = TODO()

    /** The even length the recording ends at, once the capture has closed. */
    val finalBytes: Long? get() = TODO()

    /**
     * Reads the next frame into [frame] and returns its size: always a whole
     * frame while the capture is still writing, and possibly a shorter one at
     * the very end. Otherwise [NOTHING_YET] or [ENDED].
     */
    fun next(): Int = TODO()

    /** True once every sample up to the final length has been handed out. */
    fun atEnd(): Boolean = TODO()

    /** The capture has closed with this many bytes on disk. A torn odd byte is dropped. */
    fun finish(byteLength: Long): Unit = TODO()

    /** Waits for the capture to write more, at most [millis], or until it finishes. */
    fun awaitMore(millis: Long): Unit = TODO()

    override fun close(): Unit = TODO()
}
