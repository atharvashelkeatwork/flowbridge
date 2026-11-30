package com.example.mediabridge

import android.content.ComponentName
import android.content.Context
import android.media.AudioManager
import android.media.session.MediaController
import android.media.session.MediaSessionManager
import android.media.session.PlaybackState
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.view.KeyEvent
import androidx.core.app.NotificationManagerCompat
import java.util.Collections
import java.util.IdentityHashMap

/** Computes playback status and performs play/pause (spec §7.4 and §7.5). */
class MediaStateObserver(
    private val context: Context,
    private val onStatusChange: (String) -> Unit,
) {
    private val sessionManager = context.getSystemService(Context.MEDIA_SESSION_SERVICE) as MediaSessionManager
    private val listenerComponent = ComponentName(context, MediaNotificationListener::class.java)
    private val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as AudioManager
    private val powerManager = context.getSystemService(Context.POWER_SERVICE) as PowerManager
    private val handler = Handler(Looper.getMainLooper())
    private val sessionsListener = MediaSessionManager.OnActiveSessionsChangedListener {
        attachCallbacks()
        scheduleEmit()
    }

    private val controllerCallback = object : MediaController.Callback() {
        override fun onPlaybackStateChanged(state: PlaybackState?) = scheduleEmit()
    }

    private val attached = Collections.newSetFromMap(IdentityHashMap<MediaController, Boolean>())
    private var debounce: Runnable? = null
    private var lastEmitted: String? = null
    private var started = false

    fun hasNotificationAccess(): Boolean =
        NotificationManagerCompat.getEnabledListenerPackages(context).contains(context.packageName)

    fun start() {
        started = true
        if (hasNotificationAccess()) {
            try {
                sessionManager.addOnActiveSessionsChangedListener(sessionsListener, listenerComponent, handler)
            } catch (_: SecurityException) {
                // Permission was revoked; fall back to the media key.
            }
        }
        attachCallbacks()
        scheduleEmit()
    }

    fun stop() {
        started = false
        debounce?.let { handler.removeCallbacks(it) }
        debounce = null
        try {
            sessionManager.removeOnActiveSessionsChangedListener(sessionsListener)
        } catch (_: Exception) {
            // Not registered.
        }
        for (controller in attached) {
            try {
                controller.unregisterCallback(controllerCallback)
            } catch (_: Exception) {
                // Session already gone.
            }
        }
        attached.clear()
    }

    fun accessChanged() {
        if (!started) return
        stop()
        start()
    }

    /** Send the current state immediately after auth_ok. */
    fun forceEmit() {
        lastEmitted = null
        scheduleEmit()
    }

    private fun activeSessions(): List<MediaController> =
        if (hasNotificationAccess()) {
            try {
                sessionManager.getActiveSessions(listenerComponent).orEmpty()
            } catch (_: SecurityException) {
                emptyList()
            }
        } else {
            emptyList()
        }

    private fun attachCallbacks() {
        if (!hasNotificationAccess()) return
        for (controller in activeSessions()) {
            if (attached.add(controller)) {
                try {
                    controller.registerCallback(controllerCallback, handler)
                } catch (_: Exception) {
                    attached.remove(controller)
                }
            }
        }
    }

    fun currentStatus(): String {
        if (!hasNotificationAccess()) return if (audioManager.isMusicActive) "playing" else "paused"
        val sessions = activeSessions()
        if (sessions.isEmpty()) return "none"
        val playing = sessions.any { controller ->
            val state = controller.playbackState?.state ?: android.media.session.PlaybackState.STATE_NONE
            state == android.media.session.PlaybackState.STATE_PLAYING ||
                state == android.media.session.PlaybackState.STATE_BUFFERING
        }
        return if (playing) "playing" else "paused"
    }

    private fun scheduleEmit() {
        debounce?.let { handler.removeCallbacks(it) }
        val runnable = Runnable {
            debounce = null
            val status = currentStatus()
            if (status != lastEmitted) {
                lastEmitted = status
                onStatusChange(status)
            }
        }
        debounce = runnable
        handler.postDelayed(runnable, 300L)
    }

    /** Returns Pair(result, status) where result is one of the §6.2 ack results. */
    fun toggle(): Pair<String, String> {
        val wakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "MediaBridge:toggle")
        wakeLock.acquire(5_000L)
        try {
            val result = try {
                if (hasNotificationAccess()) {
                    val sessions = activeSessions()
                    if (sessions.isEmpty()) {
                        sendMediaKey()
                    } else {
                        val playing = sessions.firstOrNull { controller ->
                            val state = controller.playbackState?.state ?: android.media.session.PlaybackState.STATE_NONE
                            state == android.media.session.PlaybackState.STATE_PLAYING ||
                                state == android.media.session.PlaybackState.STATE_BUFFERING
                        }
                        val target = playing ?: sessions.first()
                        val controls = target.transportControls
                        if (playing != null) {
                            controls.pause()
                            "paused"
                        } else {
                            controls.play()
                            "played"
                        }
                    }
                } else {
                    sendMediaKey()
                }
            } catch (_: Exception) {
                // Locked-screen media sessions can reject transport controls; fall back to a media key.
                runCatching { sendMediaKey() }.getOrDefault("error")
            }
            val status = currentStatus()
            if (status != lastEmitted) {
                lastEmitted = status
                onStatusChange(status)
            }
            // Media sessions update asynchronously; make sure the website sees the settled state.
            handler.postDelayed({ forceEmit() }, 700L)
            return result to status
        } finally {
            if (wakeLock.isHeld) wakeLock.release()
        }
    }

    private fun sendMediaKey(): String {
        audioManager.dispatchMediaKeyEvent(KeyEvent(KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE))
        audioManager.dispatchMediaKeyEvent(KeyEvent(KeyEvent.ACTION_UP, KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE))
        return "key_sent"
    }
}
