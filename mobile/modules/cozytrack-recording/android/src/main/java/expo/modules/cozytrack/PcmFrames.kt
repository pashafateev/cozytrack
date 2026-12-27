package expo.modules.cozytrack

import java.io.Closeable
import java.io.File
import java.io.RandomAccessFile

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

    private val input = RandomAccessFile(file, "r")
    private val lock = Object()
    private var finalLength = -1L // Guarded by lock; negative while capturing.
    @Volatile private var position = 0L

    /** Holds the frame the last [next] returned. */
    val frame = ByteArray(FRAME_BYTES)

    /** Bytes handed out so far. */
    val consumed: Long get() = position

    /** The even length the recording ends at, once the capture has closed. */
    val finalBytes: Long? get() = synchronized(lock) { finalLength.takeIf { it >= 0 } }

    /**
     * Reads the next frame into [frame] and returns its size: always a whole
     * frame while the capture is still writing, and possibly a shorter one at
     * the very end. Otherwise [NOTHING_YET] or [ENDED].
     */
    fun next(): Int {
        val end = finalBytes
        val available = (end ?: input.length()) - position
        val size = when {
            available >= FRAME_BYTES -> FRAME_BYTES
            end == null -> return NOTHING_YET
            available <= 0 -> return ENDED
            else -> available.toInt()
        }
        input.seek(position)
        input.readFully(frame, 0, size) // Throws if the file is shorter than it should be.
        position += size
        return size
    }

    /** True once every sample up to the final length has been handed out. */
    fun atEnd(): Boolean = finalBytes == position

    /** The capture has closed with this many bytes on disk. A torn odd byte is dropped. */
    fun finish(byteLength: Long) = synchronized(lock) {
        finalLength = byteLength / 2 * 2
        lock.notifyAll()
    }

    /** Waits for the capture to write more, at most [millis], or until it finishes. */
    fun awaitMore(millis: Long) = synchronized(lock) {
        if (finalLength < 0) lock.wait(millis)
    }

    override fun close() = input.close()
}
