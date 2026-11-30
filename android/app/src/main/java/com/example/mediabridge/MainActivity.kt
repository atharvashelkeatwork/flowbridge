package com.example.mediabridge

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.view.View
import android.widget.Button
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import kotlin.math.max

/** Setup checklist, pairing code display and small debug panel (spec §7.3). */
class MainActivity : AppCompatActivity(), PhoneUi {
    private val handler = Handler(Looper.getMainLooper())
    private var countdown: Runnable? = null
    private var currentCode: String? = null
    private var expiresAt = 0L

    private lateinit var checklist: TextView
    private lateinit var codeView: TextView
    private lateinit var countdownView: TextView
    private lateinit var debugView: TextView
    private lateinit var notificationPermissionButton: View
    private lateinit var notificationAccessButton: View
    private lateinit var batteryButton: View
    private lateinit var pairingSection: View

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        Credentials.init(this)
        Credentials.ensure()

        checklist = findViewById(R.id.checklist)
        codeView = findViewById(R.id.code)
        countdownView = findViewById(R.id.countdown)
        debugView = findViewById(R.id.debug)
        notificationPermissionButton = findViewById(R.id.notificationPermission)
        notificationAccessButton = findViewById(R.id.notificationAccess)
        batteryButton = findViewById(R.id.battery)
        pairingSection = findViewById(R.id.pairingSection)

        findViewById<Button>(R.id.notificationPermission).setOnClickListener { requestNotifications() }
        findViewById<Button>(R.id.notificationAccess).setOnClickListener {
            runCatching { startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)) }
        }
        findViewById<Button>(R.id.battery).setOnClickListener {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
                intent.data = Uri.parse("package:$packageName")
                runCatching { startActivity(intent) }
            }
        }
        findViewById<Button>(R.id.newCode).setOnClickListener {
            ServiceBus.noteUserActivity()
            ServiceBus.relay?.sendPairStart() ?: debug("Service is connecting; try again")
        }
        findViewById<Button>(R.id.revoke).setOnClickListener {
            ServiceBus.noteUserActivity()
            ServiceBus.relay?.sendRevokeWeb() ?: debug("Service is connecting; try again")
        }
        findViewById<Button>(R.id.reset).setOnClickListener {
            ServiceBus.noteUserActivity()
            val relay = ServiceBus.relay
            if (relay == null) {
                debug("Service is connecting; try again")
                return@setOnClickListener
            }
            relay.sendRotate(Credentials.newToken())
            debug("Pairing reset requested")
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        }
        startMediaBridgeService(this)
    }

    override fun onResume() {
        super.onResume()
        BridgeBus.ui = this
        refreshChecklist()
        ServiceBus.noteUserActivity()
    }

    override fun onPause() {
        BridgeBus.ui = null
        super.onPause()
    }

    override fun onDestroy() {
        stopCountdown()
        super.onDestroy()
    }

    private fun requestNotifications() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        } else {
            val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS)
            intent.data = Uri.parse("package:$packageName")
            runCatching { startActivity(intent) }
        }
    }

    @SuppressLint("BatteryLife")
    private fun refreshChecklist() {
        val notifications = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        } else {
            true
        }
        val access = NotificationManagerCompat.getEnabledListenerPackages(this).contains(packageName)
        val power = getSystemService(Context.POWER_SERVICE) as PowerManager
        val battery = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            power.isIgnoringBatteryOptimizations(packageName)
        } else {
            true
        }
        notificationPermissionButton.visibility = if (notifications) View.GONE else View.VISIBLE
        notificationAccessButton.visibility = if (access) View.GONE else View.VISIBLE
        batteryButton.visibility = if (battery) View.GONE else View.VISIBLE
        pairingSection.visibility = if (notifications && access && battery) View.VISIBLE else View.GONE

        fun mark(ok: Boolean) = if (ok) "✓" else "○"
        checklist.text = listOf(
            "${mark(Credentials.exists())} Credentials generated",
            "${mark(notifications)} Notifications allowed",
            "${mark(access)} Notification access enabled",
            "${mark(battery)} Battery optimization disabled",
            "○ OEM autostart: check your device settings if the service stops (dontkillmyapp.com)",
        ).joinToString("\n")
    }

    override fun onConnection(connected: Boolean, authResult: String) {
        debug("Connection: ${if (connected) "online" else "offline"} ($authResult)")
    }

    override fun onPairCode(code: String, expiresInSec: Int) {
        currentCode = code
        expiresAt = System.currentTimeMillis() + expiresInSec * 1000L
        codeView.text = code.chunked(4).joinToString("-")
        startCountdown()
    }

    override fun onPairClaimed() {
        stopCountdown()
        currentCode = null
        codeView.text = "Paired"
        countdownView.text = "Browser paired successfully"
    }

    override fun onDebug(message: String) = debug(message)

    private fun startCountdown() {
        stopCountdown()
        val runnable = object : Runnable {
            override fun run() {
                val remaining = max(0, (expiresAt - System.currentTimeMillis()) / 1000)
                if (remaining == 0L) {
                    codeView.text = "Expired"
                    countdownView.text = "Tap New code for a fresh code"
                    countdown = null
                } else {
                    countdownView.text = "Expires in ${remaining}s"
                    handler.postDelayed(this, 500L)
                }
            }
        }
        countdown = runnable
        handler.post(runnable)
    }

    private fun stopCountdown() {
        countdown?.let { handler.removeCallbacks(it) }
        countdown = null
    }

    private fun debug(message: String) {
        // Never show tokens, codes in the debug panel, or the registration key.
        debugView.text = message
    }
}
