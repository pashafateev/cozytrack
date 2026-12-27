package expo.modules.cozytrack

import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CyclicBarrier
import kotlin.concurrent.thread
import org.junit.Assert.*
import org.junit.Test

class TakeEndTest {
    private val told = CopyOnWriteArrayList<Long>()

    @Test
    fun `a conversion that starts after the take has ended is told its length at once`() {
        val end = TakeEnd()
        end.reached(96000)
        end.onReached { told += it }
        assertEquals(listOf(96000L), told)
    }

    @Test
    fun `a conversion that started first is told when the take ends`() {
        val end = TakeEnd()
        end.onReached { told += it }
        assertTrue(told.isEmpty())
        end.reached(96000)
        assertEquals(listOf(96000L), told)
    }

    @Test
    fun `a take with no conversion can still end`() {
        TakeEnd().reached(96000)
    }

    @Test
    fun `the length is told exactly once when the take ends just as its conversion starts`() {
        repeat(2000) { round ->
            val end = TakeEnd()
            val heard = CopyOnWriteArrayList<Long>()
            val together = CyclicBarrier(2)
            val closing = thread { together.await(); end.reached(round.toLong()) }
            val starting = thread { together.await(); end.onReached { heard += it } }
            closing.join()
            starting.join()
            assertEquals(listOf(round.toLong()), heard)
        }
    }
}
