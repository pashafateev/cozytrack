package expo.modules.cozytrack

import android.os.Looper
import android.view.Choreographer.FrameCallback
import com.facebook.react.internal.ChoreographerProvider
import java.time.Duration
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

/** React Native timers run only on frames, and Android sends none to a hidden app. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class RoomFramesTest {
    private class Screen : ChoreographerProvider.Choreographer {
        val waiting = mutableListOf<FrameCallback>()
        override fun postFrameCallback(callback: FrameCallback) { waiting += callback }
        override fun removeFrameCallback(callback: FrameCallback) { waiting -= callback }
        fun draw() = waiting.toList().also { waiting.clear() }.forEach { it.doFrame(1) }
    }

    private val screen = Screen()
    private var held = true
    private var ran = 0
    private val callback = FrameCallback { ran++ }
    private val frames = RoomFrames(screen) { held }

    private fun pass(ms: Long) = shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(ms))

    @Test
    fun `timers keep running off screen while the room is held`() {
        frames.postFrameCallback(callback)
        pass(1000)
        assertEquals(1, ran)
        screen.draw() // The screen returns: the same request must not run twice.
        assertEquals(1, ran)
    }

    @Test
    fun `the screen drives timers whenever it is drawing`() {
        frames.postFrameCallback(callback)
        screen.draw()
        pass(1000)
        assertEquals(1, ran)
    }

    @Test
    fun `nothing runs off screen without a held room or after removal`() {
        held = false
        frames.postFrameCallback(callback)
        pass(1000)
        assertEquals(0, ran)
        frames.removeFrameCallback(callback)
        held = true
        frames.postFrameCallback(callback)
        frames.removeFrameCallback(callback)
        pass(1000)
        screen.draw()
        assertEquals(0, ran)
    }
}
