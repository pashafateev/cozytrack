package expo.modules.cozytrack

import android.app.Application
import android.content.Context
import com.facebook.react.modules.core.ReactChoreographer
import expo.modules.core.interfaces.ApplicationLifecycleListener
import expo.modules.core.interfaces.Package

/** Expo finds this by name. React Native keeps the first frame source it is given. */
class CozytrackRecordingPackage : Package {
    override fun createApplicationLifecycleListeners(context: Context) = listOf(
        object : ApplicationLifecycleListener {
            override fun onCreate(application: Application) = ReactChoreographer.initialize(RoomFrames.provider)
        }
    )
}
