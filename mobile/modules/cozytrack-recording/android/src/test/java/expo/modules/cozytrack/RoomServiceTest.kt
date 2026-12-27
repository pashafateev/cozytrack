package expo.modules.cozytrack

import android.app.Notification
import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import androidx.test.core.app.ApplicationProvider
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class RoomServiceTest {
    private val context = ApplicationProvider.getApplicationContext<Context>()

    @Test
    fun `holds the microphone with a visible ongoing notification until stopped`() {
        val service = Robolectric.buildService(RoomService::class.java).create().startCommand(0, 1)
        val shadow = shadowOf(service.get())
        assertTrue(RoomService.isHolding)
        val notification = shadow.lastForegroundNotification
        assertNotNull(notification)
        assertTrue(notification.flags and Notification.FLAG_ONGOING_EVENT != 0)
        assertEquals(ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE, service.get().foregroundServiceType)

        var released = false
        RoomService.onReleased = { released = true }
        service.destroy()
        assertFalse(RoomService.isHolding)
        assertTrue(released)
    }

    @Test
    fun `is declared as a private microphone service with the permissions Android requires`() {
        val packages = context.packageManager
        val info = packages.getServiceInfo(ComponentName(context, RoomService::class.java), 0)
        assertFalse(info.exported)
        assertEquals(ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE, info.foregroundServiceType)
        val requested = packages.getPackageInfo(context.packageName, PackageManager.GET_PERMISSIONS)
            .requestedPermissions.orEmpty().toList()
        assertTrue(requested.containsAll(listOf(
            "android.permission.FOREGROUND_SERVICE",
            "android.permission.FOREGROUND_SERVICE_MICROPHONE",
            "android.permission.POST_NOTIFICATIONS",
            "android.permission.WAKE_LOCK",
        )))
    }

    @Test
    fun `stops claiming the microphone is on once only sending remains`() {
        val service = Robolectric.buildService(RoomService::class.java).create().startCommand(0, 1)
        val manager = shadowOf(context.getSystemService(NotificationManager::class.java))
        fun title() = manager.allNotifications.last().extras.getString(Notification.EXTRA_TITLE)
        RoomService.showSending(context)
        assertTrue(RoomService.isHolding)
        assertEquals("Sending your recording", title())
        RoomService.hold(context) // Rejoined before the upload finished.
        assertEquals("Connected to the studio", title())
        service.destroy()
        context.getSystemService(NotificationManager::class.java).cancelAll()
        RoomService.showSending(context)
        assertEquals(0, manager.size())
    }
}
