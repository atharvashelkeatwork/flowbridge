package com.example.mediabridge

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.view.View
import android.widget.Button
import android.widget.ImageView
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import kotlin.math.max

/** Setup checklist, pairing code display and compact telemetry footer (spec §7.3). */
class MainActivity : AppCompatActivity(), PhoneUi {
    private val handler = Handler(Looper.getMainLooper())
    private var countdown: Runnable? = null
    private var currentCode: String? = null
    private var expiresAt = 0L

    private lateinit var codeView: TextView
    private lateinit var countdownView: TextView
    private lateinit var debugView: TextView
    private lateinit var connectionDot: View
    private lateinit var connectionLabel: TextView
    private lateinit var telemetryDot: View
    private lateinit var pairAccent: View
    private lateinit var notificationPermissionButton: View
    private lateinit var notificationAccessButton: View
    private lateinit var batteryButton: View
    private lateinit var pairingSection: View
    private lateinit var checkCredentials: ImageView
    private lateinit var checkNotifications: ImageView
    private lateinit var checkAccess: ImageView
    private lateinit var checkBattery: ImageView
    private lateinit var checkAutostart: ImageView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        setContentView(R.layout.activity_main)
        configureEdgeToEdge()
        Credentials.init(this)
        Credentials.ensure()

        codeView = findViewById(R.id.code)
        countdownView = findViewById(R.id.countdown)
        debugView = findViewById(R.id.debug)
        connectionDot = findViewById(R.id.connectionDot)
        connectionLabel = findViewById(R.id.connectionLabel)
        telemetryDot = findViewById(R.id.telemetryDot)
        pairAccent = findViewById(R.id.pairAccent)
        notificationPermissionButton = findViewById(R.id.notificationPermission)
        notificationAccessButton = findViewById(R.id.notificationAccess)
        batteryButton = findViewById(R.id.battery)
        pairingSection = findViewById(R.id.pairingSection)
        checkCredentials = findViewById(R.id.checkCredentials)
        checkNotifications = findViewById(R.id.checkNotifications)
        checkAccess = findViewById(R.id.checkAccess)
        checkBattery = findViewById(R.id.checkBattery)
        checkAutostart = findViewById(R.id.checkAutostart)

        applyChamfer(findViewById(R.id.pairingStatus), cutDp = 12f)
        for (button in listOf(
            R.id.notificationPermission,
            R.id.notificationAccess,
            R.id.battery,
            R.id.newCode,
            R.id.revoke,
            R.id.reset,
        )) {
            applyChamfer(findViewById(button), cutDp = 10f)
        }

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

    @Suppress("DEPRECATION")
    private fun configureEdgeToEdge() {
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
        }
        WindowInsetsControllerCompat(window, window.decorView).apply {
            isAppearanceLightStatusBars = false
            isAppearanceLightNavigationBars = false
        }
        val root = findViewById<View>(R.id.rootScroll)
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout(),
            )
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }
        ViewCompat.requestApplyInsets(root)
    }

    private fun applyChamfer(view: View, cutDp: Float) {
        val density = resources.displayMetrics.density
        view.background = ChamferedDrawable(
            fillColor = ContextCompat.getColor(this, R.color.panel),
            borderColor = ContextCompat.getColor(this, R.color.line_active),
            cutPx = cutDp * density,
            borderPx = density,
            pressedColor = ContextCompat.getColor(this, R.color.accent_tint),
        )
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

        checkCredentials.setImageResource(if (Credentials.exists()) R.drawable.ic_check_box else R.drawable.ic_check_empty)
        checkNotifications.setImageResource(if (notifications) R.drawable.ic_check_box else R.drawable.ic_check_empty)
        checkAccess.setImageResource(if (access) R.drawable.ic_check_box else R.drawable.ic_check_empty)
        checkBattery.setImageResource(if (battery) R.drawable.ic_check_box else R.drawable.ic_check_empty)
        checkAutostart.setImageResource(R.drawable.ic_check_pending)
    }

    override fun onConnection(connected: Boolean, authResult: String) {
        val color = ContextCompat.getColor(this, if (connected) R.color.accent else R.color.muted_text)
        connectionDot.setBackgroundColor(color)
        telemetryDot.setBackgroundColor(color)
        connectionLabel.text = if (connected) "ONLINE" else "OFFLINE"
        debug("Connection: ${if (connected) "online" else "offline"} ($authResult)")
    }

    override fun onPairCode(code: String, expiresInSec: Int) {
        currentCode = code
        expiresAt = System.currentTimeMillis() + expiresInSec * 1000L
        codeView.text = code.chunked(4).joinToString("-")
        pairAccent.visibility = View.VISIBLE
        startCountdown()
    }

    override fun onPairClaimed() {
        stopCountdown()
        currentCode = null
        codeView.text = "Paired"
        countdownView.text = "Browser paired successfully"
        pairAccent.visibility = View.GONE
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
                    pairAccent.visibility = View.GONE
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
