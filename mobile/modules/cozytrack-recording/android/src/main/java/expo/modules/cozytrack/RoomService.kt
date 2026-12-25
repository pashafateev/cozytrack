package expo.modules.cozytrack

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Held for as long as the guest is in the room, so a locked phone or another
 * app does not silence the microphone. Android allows that only with a visible
 * notification, and only if the hold begins while the app is on screen.
 */
class RoomService : Service() {
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                startForeground(NOTIFICATION_ID, notification(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
            } else {
                startForeground(NOTIFICATION_ID, notification())
            }
            if (wakeLock == null) {
                // The screen may be off for a whole take; released in onDestroy.
                wakeLock = getSystemService(PowerManager::class.java)
                    .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "cozytrack:room")
                    .apply { acquire() }
            }
            isHolding = true
        } catch (error: RuntimeException) {
            // For example the app left the screen before the hold began.
            failure = error
            stopSelf()
        } finally {
            started.countDown()
        }
        return START_NOT_STICKY
    }

    /** The guest swiped the app away: do not keep the microphone behind their back. */
    override fun onTaskRemoved(rootIntent: Intent?) = stopSelf()

    override fun onDestroy() {
        wakeLock?.release()
        wakeLock = null
        if (isHolding) {
            isHolding = false
            onReleased?.invoke()
        }
        super.onDestroy()
    }

    private fun notification(): Notification {
        getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(CHANNEL_ID, "Studio connection", NotificationManager.IMPORTANCE_LOW)
        )
        val open = packageManager.getLaunchIntentForPackage(packageName)?.let {
            PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_IMMUTABLE)
        }
        val builder = Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setContentTitle("Connected to the studio")
            .setContentText("Your microphone is on. Open the app to leave the room.")
            .setContentIntent(open)
            .setOngoing(true)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        }
        return builder.build()
    }

    companion object {
        private const val CHANNEL_ID = "studio-connection"
        private const val NOTIFICATION_ID = 7880

        @Volatile var isHolding = false
            private set
        @Volatile var onReleased: (() -> Unit)? = null
        @Volatile private var failure: RuntimeException? = null
        @Volatile private var started = CountDownLatch(1)

        /** Returns once the microphone is held. Call off the main thread. */
        @Synchronized
        fun hold(context: Context) {
            if (isHolding) return
            failure = null
            started = CountDownLatch(1)
            context.startForegroundService(Intent(context, RoomService::class.java))
            val answered = started.await(5, TimeUnit.SECONDS)
            check(answered && isHolding) {
                "Android did not allow recording to continue in the background; keep this screen open" +
                    (failure?.let { " (${it.javaClass.simpleName})" } ?: "")
            }
        }

        fun release(context: Context) {
            context.stopService(Intent(context, RoomService::class.java))
        }
    }
}
