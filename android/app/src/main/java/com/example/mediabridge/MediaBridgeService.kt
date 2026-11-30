package com.example.mediabridge

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat

interface PhoneUi {
    fun onConnection(connected: Boolean, authResult: String)
    fun onPairCode(code: String, expiresInSec: Int)
    fun onDebug(message: String)
}

/** UI callbacks are installed by MainActivity while it is in the foreground. */
object BridgeBus {
    @Volatile
    var ui: PhoneUi? = null

    fun post(block: (PhoneUi) -> Unit) {
        ui?.let(block)
    }
}

/** Lets MainActivity issue phone-side commands while the service is running. */
object ServiceBus {
    @Volatile
    var relay: RelayClient? = null
}

/** Foreground service of type specialUse; owns the relay client and media logic (§7.1). */
class MediaBridgeService : Service() {
    companion object {
        const val ACTION_START = "com.example.mediabridge.START"
        private const val CHANNEL_ID = "media-bridge"
        private const val NOTIFICATION_ID = 1
    }

    private lateinit var relay: RelayClient
    private lateinit var observer: MediaStateObserver
    private var networkCallback: ConnectivityManager.NetworkCallback? = null

    override fun onCreate() {
        super.onCreate()
        Credentials.init(this)
        val values = Credentials.ensure()

        observer = MediaStateObserver(this) { status -> relay.sendState(status) }
        relay = RelayClient(values.deviceId, object : RelayCallbacks {
            override fun onAuthOk(serverTime: Long) {
                BridgeBus.post { it.onConnection(true, "ok") }
                observer.forceEmit()
            }

            override fun onAuthError(reason: String) {
                BridgeBus.post { it.onConnection(false, reason) }
            }

            override fun onPairCode(code: String, expiresInSec: Int) {
                BridgeBus.post { it.onPairCode(code, expiresInSec) }
            }

            override fun onToggle(id: String, issuedAt: Long) {
                val (result, status) = observer.toggle()
                relay.sendAck(id, result, status)
                BridgeBus.post { it.onDebug("toggle $id -> $result") }
            }

            override fun onRotateOk() {
                BridgeBus.post { it.onDebug("Pairing reset") }
            }

            override fun onRevokeWebOk() {
                BridgeBus.post { it.onDebug("Web sessions revoked") }
            }

            override fun onError(reason: String) {
                BridgeBus.post { it.onDebug("Relay error: $reason") }
            }

            override fun onSocketClosed(code: Int) {
                BridgeBus.post { it.onConnection(false, "closed:$code") }
            }
        })

        ServiceBus.relay = relay
        createChannel()
        startAsForeground()
        observer.start()
        registerNetworkCallback()
        ListenerRegistry.setOnChanged { observer.accessChanged() }
        relay.start()
    }

    private fun createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val channel = NotificationChannel(CHANNEL_ID, "Media Bridge", NotificationManager.IMPORTANCE_LOW)
        getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }

    private fun startAsForeground() {
        val intent = Intent(this, MainActivity::class.java)
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val pending = PendingIntent.getActivity(this, 0, intent, flags)
        val notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("Media Bridge")
            .setContentText("Connected to the media relay")
            .setSmallIcon(R.drawable.ic_launcher)
            .setContentIntent(pending)
            .setOngoing(true)
            .build()
        ServiceCompat.startForeground(
            this,
            NOTIFICATION_ID,
            notification,
            ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
        )
    }

    private fun registerNetworkCallback() {
        val manager = getSystemService(ConnectivityManager::class.java)
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) = relay.reconnectNow()
            override fun onLost(network: Network) = relay.reconnectNow()
            override fun onLinkPropertiesChanged(network: Network, linkProperties: android.net.LinkProperties) = relay.reconnectNow()
        }
        val request = NetworkRequest.Builder()
            .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .build()
        manager.registerNetworkCallback(request, callback)
        networkCallback = callback
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int = START_STICKY

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        networkCallback?.let {
            try {
                getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(it)
            } catch (_: Exception) {
                // Already unregistered.
            }
        }
        networkCallback = null
        ServiceBus.relay = null
        ListenerRegistry.setOnChanged(null)
        observer.stop()
        relay.stop()
        super.onDestroy()
    }
}

fun startMediaBridgeService(context: Context) {
    val intent = Intent(context, MediaBridgeService::class.java).setAction(MediaBridgeService.ACTION_START)
    androidx.core.content.ContextCompat.startForegroundService(context, intent)
}
