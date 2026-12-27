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
 * app does not silence the microphone, and then until their audio is sent.
 * Android allows that only with a visible notification, and only if the hold
 * begins while the app is on screen.
 */
class RoomService : Service() {
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                startForeground(NOTIFICATION_ID, notification(this), ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
            } else {
                startForeground(NOTIFICATION_ID, notification(this))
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
            if (isHolding) return show(context, sending = false) // Rejoined while sending.
            failure = null
            started = CountDownLatch(1)
            context.startForegroundService(Intent(context, RoomService::class.java))
            val answered = started.await(5, TimeUnit.SECONDS)
            check(answered && isHolding) {
                "Android did not allow recording to continue in the background; keep this screen open" +
                    (failure?.let { " (${it.javaClass.simpleName})" } ?: "")
            }
        }

        private fun notification(context: Context, sending: Boolean = false): Notification {
            context.getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "Studio connection", NotificationManager.IMPORTANCE_LOW)
            )
            val open = context.packageManager.getLaunchIntentForPackage(context.packageName)?.let {
                PendingIntent.getActivity(context, 0, it, PendingIntent.FLAG_IMMUTABLE)
            }
            val builder = Notification.Builder(context, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_btn_speak_now)
                .setContentTitle(if (sending) "Sending your recording" else "Connected to the studio")
                .setContentText(
                    if (sending) "You left the room and your microphone is off."
                    else "Your microphone is on. Open the app to leave the room."
                )
                .setContentIntent(open)
                .setOngoing(true)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
            }
            return builder.build()
        }

        /** After leaving, stay awake until the audio is sent, without claiming the microphone is on. */
        fun showSending(context: Context) = show(context, sending = true)

        private fun show(context: Context, sending: Boolean) {
            if (!isHolding) return
            context.getSystemService(NotificationManager::class.java)
                .notify(NOTIFICATION_ID, notification(context, sending))
        }

        fun release(context: Context) {
            context.stopService(Intent(context, RoomService::class.java))
        }
    }
}
