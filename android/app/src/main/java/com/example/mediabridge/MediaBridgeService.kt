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
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat

interface PhoneUi {
    fun onConnection(connected: Boolean, authResult: String)
    fun onPairCode(code: String, expiresInSec: Int)
    fun onPairClaimed()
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

    @Volatile
    var activity: (() -> Unit)? = null

    /** Any explicit user action resets the idle auto-stop timer. */
    fun noteUserActivity() {
        activity?.invoke()
    }
}

/** Foreground service of type specialUse; owns the relay client and media logic (§7.1). */
class MediaBridgeService : Service() {
    companion object {
        const val ACTION_START = "com.example.mediabridge.START"
        const val ACTION_RESUME = "com.example.mediabridge.RESUME"
        private const val CHANNEL_ID = "flowbridge"
        private const val NOTIFICATION_ID = 1
        private const val IDLE_NOTIFICATION_ID = 2
        private const val IDLE_TIMEOUT_MS = 30L * 60 * 1000
        private const val IDLE_CHECK_MS = 60L * 1000
    }

    private val handler = Handler(Looper.getMainLooper())
    private lateinit var relay: RelayClient
    private lateinit var observer: MediaStateObserver
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var idleRunnable: Runnable? = null
    private var lastActivityMs = System.currentTimeMillis()
    private var stopping = false

    override fun onCreate() {
        super.onCreate()
        stopping = false
        Credentials.init(this)
        val values = Credentials.ensure()

        observer = MediaStateObserver(this) { status ->
            relay.sendState(status)
            markActivity()
        }
        relay = RelayClient(values.deviceId, object : RelayCallbacks {
            override fun onAuthOk(serverTime: Long) {
                BridgeBus.post { it.onConnection(true, "ok") }
                observer.forceEmit()
                // A successful reconnect is activity; failed attempts are not.
                markActivity()
            }

            override fun onAuthError(reason: String) {
                BridgeBus.post { it.onConnection(false, reason) }
            }

            override fun onPairCode(code: String, expiresInSec: Int) {
                BridgeBus.post { it.onPairCode(code, expiresInSec) }
                markActivity()
            }

            override fun onPairClaimed() {
                BridgeBus.post { it.onPairClaimed() }
                markActivity()
            }

            override fun onToggle(id: String, issuedAt: Long) {
                markActivity()
                val (result, status) = observer.toggle()
                relay.sendAck(id, result, status)
                BridgeBus.post { it.onDebug("toggle $id -> $result") }
            }

            override fun onRotateOk() {
                BridgeBus.post { it.onDebug("Pairing reset") }
                markActivity()
            }

            override fun onRevokeWebOk() {
                BridgeBus.post { it.onDebug("Web sessions revoked") }
                markActivity()
            }

            override fun onError(reason: String) {
                BridgeBus.post { it.onDebug("Relay error: $reason") }
            }

            override fun onSocketClosed(code: Int) {
                BridgeBus.post { it.onConnection(false, "closed:$code") }
            }
        })

        ServiceBus.relay = relay
        ServiceBus.activity = ::markActivity
        createChannel()
        startAsForeground()
        observer.start()
        registerNetworkCallback()
        ListenerRegistry.setOnChanged { observer.accessChanged() }
        relay.start()
        scheduleIdleCheck()
        acquireLocks()
    }

    @Suppress("DEPRECATION")
    private fun acquireLocks() {
        if (wakeLock == null) {
            val power = getSystemService(Context.POWER_SERVICE) as PowerManager
            wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "FlowBridge:Relay").apply {
                setReferenceCounted(false)
                if (!isHeld) acquire()
            }
        }
        if (wifiLock == null) {
            val wifi = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                WifiManager.WIFI_MODE_FULL_LOW_LATENCY
            } else {
                WifiManager.WIFI_MODE_FULL_HIGH_PERF
            }
            wifiLock = wifi?.createWifiLock(mode, "FlowBridge:Relay")?.apply {
                setReferenceCounted(false)
                if (!isHeld) acquire()
            }
        }
    }

    private fun releaseLocks() {
        wakeLock?.let { if (it.isHeld) it.release() }
        wakeLock = null
        wifiLock?.let { if (it.isHeld) it.release() }
        wifiLock = null
    }

    private fun createChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val channel = NotificationChannel(CHANNEL_ID, "FlowBridge", NotificationManager.IMPORTANCE_LOW)
        getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }

    private fun startAsForeground() {
        val intent = Intent(this, MainActivity::class.java)
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val pending = PendingIntent.getActivity(this, 0, intent, flags)
        val notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("FlowBridge")
            .setContentText("Connected to the media relay")
            .setSmallIcon(R.drawable.ic_stat_notify)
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

    /** Resets the Option A idle timer and reports user activity to the relay. */
    private fun markActivity() {
        if (stopping) return
        lastActivityMs = System.currentTimeMillis()
        if (::relay.isInitialized) relay.sendActivity()
        scheduleIdleCheck()
    }

    private fun scheduleIdleCheck() {
        idleRunnable?.let { handler.removeCallbacks(it) }
        val elapsed = System.currentTimeMillis() - lastActivityMs
        val delay = if (elapsed >= IDLE_TIMEOUT_MS) IDLE_CHECK_MS else maxOf(IDLE_TIMEOUT_MS - elapsed, IDLE_CHECK_MS)
        val runnable = Runnable {
            idleRunnable = null
            checkIdle()
        }
        idleRunnable = runnable
        handler.postDelayed(runnable, delay)
    }

    private fun checkIdle() {
        if (stopping) return
        // Never stop an active audiobook. Recheck later without resetting the timer:
        // when playback becomes paused, the normal 30-minute window applies again.
        if (observer.currentStatus() == "playing") {
            scheduleIdleCheck()
            return
        }
        if (System.currentTimeMillis() - lastActivityMs >= IDLE_TIMEOUT_MS) {
            stopForIdle()
        } else {
            scheduleIdleCheck()
        }
    }

    private fun stopForIdle() {
        stopping = true
        releaseLocks()
        showIdleNotification()
        stopSelf()
    }

    private fun showIdleNotification() {
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val resume = PendingIntent.getService(
            this,
            1,
            Intent(this, MediaBridgeService::class.java).setAction(ACTION_RESUME),
            flags,
        )
        val notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("FlowBridge paused")
            .setContentText("Idle timeout — tap Resume to reconnect")
            .setSmallIcon(R.drawable.ic_stat_notify)
            .setContentIntent(resume)
            .addAction(R.drawable.ic_stat_notify, "Resume", resume)
            .setAutoCancel(true)
            .build()
        NotificationManagerCompat.from(this).notify(IDLE_NOTIFICATION_ID, notification)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_RESUME) {
            getSystemService(NotificationManager::class.java).cancel(IDLE_NOTIFICATION_ID)
        }
        acquireLocks()
        markActivity()
        return START_STICKY
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        stopping = true
        releaseLocks()
        idleRunnable?.let { handler.removeCallbacks(it) }
        idleRunnable = null
        networkCallback?.let {
            try {
                getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(it)
            } catch (_: Exception) {
                // Already unregistered.
            }
        }
        networkCallback = null
        ServiceBus.activity = null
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

fun resumeMediaBridgeService(context: Context) {
    val intent = Intent(context, MediaBridgeService::class.java).setAction(MediaBridgeService.ACTION_RESUME)
    androidx.core.content.ContextCompat.startForegroundService(context, intent)
}
