package expo.modules.cozytrack

/**
 * Passes the length a take ended at from its capture to its conversion,
 * whichever of the two gets here first. A capture can fail and close while
 * its conversion is still being set up; the conversion must hear of the end
 * all the same, or it would wait for more samples for ever.
 */
class TakeEnd {
    private var byteLength: Long? = null
    private var listener: ((Long) -> Unit)? = null

    /** The capture has closed with this many bytes on disk. */
    @Synchronized
    fun reached(byteLength: Long) {
        this.byteLength = byteLength
        listener?.invoke(byteLength)
    }

    /** Calls [listener] with the length once the take has ended, at once if it already has. */
    @Synchronized
    fun onReached(listener: (Long) -> Unit) {
        this.listener = listener
        byteLength?.let(listener)
    }
}
