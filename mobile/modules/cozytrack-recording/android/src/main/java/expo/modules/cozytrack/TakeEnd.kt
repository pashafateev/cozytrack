package expo.modules.cozytrack

/**
 * Passes the length a take ended at from its capture to its conversion,
 * whichever of the two gets here first. A capture can fail and close while
 * its conversion is still being set up; the conversion must hear of the end
 * all the same, or it would wait for more samples for ever.
 */
class TakeEnd {
    /** The capture has closed with this many bytes on disk. */
    fun reached(byteLength: Long): Unit = TODO()

    /** Calls [listener] with the length once the take has ended, at once if it already has. */
    fun onReached(listener: (Long) -> Unit): Unit = TODO()
}
