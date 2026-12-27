package expo.modules.cozytrack

import android.os.Handler
import android.os.Looper
import android.view.Choreographer
import android.view.Choreographer.FrameCallback
import com.facebook.react.internal.ChoreographerProvider

/**
 * React Native runs JavaScript timers on screen frames, and Android sends no
 * frames to a hidden app. Without this, LiveKit's timeouts and the recording
 * check stall in the background and the guest drops out of the room.
 *
 * While the room is held, a frame that does not arrive is replaced by a clock tick.
 */
class RoomFrames(
    private val screen: ChoreographerProvider.Choreographer,
    private val isRoomHeld: () -> Boolean,
) : ChoreographerProvider.Choreographer {
    private val handler = Handler(Looper.getMainLooper())
    private val pending = HashMap<FrameCallback, Request>()

    private inner class Request(val callback: FrameCallback) : FrameCallback, Runnable {
        override fun doFrame(frameTimeNanos: Long) = finish(frameTimeNanos)
        override fun run() = finish(System.nanoTime())

        private fun finish(timeNanos: Long) {
            if (cancel(this)) callback.doFrame(timeNanos)
        }
    }

    override fun postFrameCallback(callback: FrameCallback) {
        val request = Request(callback)
        synchronized(pending) { pending.put(callback, request) }?.let(::detach)
        screen.postFrameCallback(request)
        if (isRoomHeld()) handler.postDelayed(request, MISSED_FRAME_MS)
    }

    override fun removeFrameCallback(callback: FrameCallback) {
        synchronized(pending) { pending[callback] }?.let(::cancel)
    }

    /** True for exactly one of the screen frame, the clock tick, or a removal. */
    private fun cancel(request: Request): Boolean {
        if (!synchronized(pending) { pending.remove(request.callback, request) }) return false
        detach(request)
        return true
    }

    private fun detach(request: Request) {
        screen.removeFrameCallback(request)
        handler.removeCallbacks(request)
    }

    companion object {
        private const val MISSED_FRAME_MS = 100L

        val provider = object : ChoreographerProvider {
            override fun getChoreographer(): ChoreographerProvider.Choreographer {
                val android = Choreographer.getInstance()
                return RoomFrames(object : ChoreographerProvider.Choreographer {
                    override fun postFrameCallback(callback: FrameCallback) = android.postFrameCallback(callback)
                    override fun removeFrameCallback(callback: FrameCallback) = android.removeFrameCallback(callback)
                }) { RoomService.isHolding }
            }
        }
    }
}
