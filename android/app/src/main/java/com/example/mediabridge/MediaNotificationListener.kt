package com.example.mediabridge

import android.service.notification.NotificationListenerService

/** Minimal listener: being enabled grants getActiveSessions() access. */
class MediaNotificationListener : NotificationListenerService() {
    override fun onListenerConnected() {
        super.onListenerConnected()
        ListenerRegistry.setConnected(true)
    }

    override fun onListenerDisconnected() {
        ListenerRegistry.setConnected(false)
        super.onListenerDisconnected()
    }
}

object ListenerRegistry {
    @Volatile
    var connected: Boolean = false
        private set

    private var onChanged: ((Boolean) -> Unit)? = null

    fun setConnected(value: Boolean) {
        if (connected == value) return
        connected = value
        onChanged?.invoke(value)
    }

    fun setOnChanged(listener: ((Boolean) -> Unit)?) {
        onChanged = listener
    }
}
