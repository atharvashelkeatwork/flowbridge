package com.example.mediabridge

import android.os.Handler
import android.os.Looper
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.ArrayDeque
import kotlin.math.abs
import kotlin.random.Random
import kotlin.time.Duration.Companion.milliseconds

interface RelayCallbacks {
    fun onAuthOk(serverTime: Long)
    fun onAuthError(reason: String)
    fun onPairCode(code: String, expiresInSec: Int)
    fun onPairClaimed()
    fun onToggle(id: String, issuedAt: Long)
    fun onRotateOk()
    fun onRevokeWebOk()
    fun onError(reason: String)
    fun onSocketClosed(code: Int)
}

/** OkHttp WebSocket client: auth, backoff, heartbeat and JSON dispatch (spec §7.6). */
class RelayClient(
    private val deviceId: String,
    private val callbacks: RelayCallbacks,
) {
    private val handler = Handler(Looper.getMainLooper())
    private fun buildClient(intervalMs: Long): OkHttpClient =
        OkHttpClient.Builder().pingInterval(intervalMs.milliseconds).build()

    private var client = buildClient(30_000L)
    private var socket: WebSocket? = null
    private var started = false
    private var backoffMs = 1_000L
    private var reconnectRunnable: Runnable? = null
    private var heartbeatRunnable: Runnable? = null
    private var heartbeatMs = 30_000L
    private var clockOffsetMs = 0L
    private var preferPending = false
    private val seenToggleIds = ArrayDeque<String>()

    fun start() {
        started = true
        connect()
    }

    fun stop() {
        started = false
        cancelReconnect()
        stopHeartbeat()
        socket?.close(1000, "app stopped")
        socket = null
    }

    /** Network change or "try now": reset backoff and reconnect immediately. */
    fun reconnectNow() {
        if (!started) return
        cancelReconnect()
        backoffMs = 1_000L
        socket?.close(1000, "reconnect")
        socket = null
        connect()
    }

    private fun connect() {
        if (!started || socket != null) return
        val separator = if (BuildConfig.RELAY_URL.contains("?")) "&" else "?"
        val url = "${BuildConfig.RELAY_URL}${separator}role=phone&deviceId=$deviceId"
        val request = Request.Builder().url(url).build()
        socket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                handler.post {
                    if (socket !== webSocket) return@post
                    val values = Credentials.read() ?: return@post
                    val authToken = if (preferPending) values.pendingToken ?: values.phoneToken else values.phoneToken
                    sendNow(webSocket, "auth", JSONObject().apply {
                        put("token", authToken)
                        // Sent on every connect: harmless once the relay has a stored hash,
                        // and required for the very first registration.
                        put("registrationKey", BuildConfig.REGISTRATION_KEY)
                    })
                }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                handler.post {
                    if (socket === webSocket) handleMessage(text)
                }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(code, reason)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                handler.post { onDisconnected(webSocket, code) }
            }

            override fun onFailure(webSocket: WebSocket, throwable: Throwable, response: Response?) {
                handler.post { onDisconnected(webSocket, 1006) }
            }
        })
    }

    private fun onDisconnected(webSocket: WebSocket, code: Int) {
        if (socket !== webSocket) return
        socket = null
        stopHeartbeat()
        callbacks.onSocketClosed(code)
        if (code == 4409) {
            // Don't fight a replacement connection in a loop.
            backoffMs = 60_000L
        }
        if (started) scheduleReconnect()
    }

    private fun scheduleReconnect() {
        if (reconnectRunnable != null || !started) return
        val delay = backoffMs + Random.nextLong(0, 500)
        backoffMs = minOf(backoffMs * 2, 60_000L)
        val runnable = Runnable {
            reconnectRunnable = null
            connect()
        }
        reconnectRunnable = runnable
        handler.postDelayed(runnable, delay)
    }

    private fun cancelReconnect() {
        reconnectRunnable?.let { handler.removeCallbacks(it) }
        reconnectRunnable = null
    }

    private fun startHeartbeat(intervalMs: Long = heartbeatMs) {
        heartbeatMs = intervalMs
        // New sockets use the current ladder interval; an existing socket keeps
        // its own ping timer until the next reconnect.
        client = buildClient(intervalMs)
        stopHeartbeat()
        val runnable = object : Runnable {
            override fun run() {
                send("hb")
                heartbeatRunnable?.let { handler.postDelayed(it, heartbeatMs) }
            }
        }
        heartbeatRunnable = runnable
        handler.postDelayed(runnable, heartbeatMs)
    }

    private fun stopHeartbeat() {
        heartbeatRunnable?.let { handler.removeCallbacks(it) }
        heartbeatRunnable = null
    }

    private fun handleMessage(text: String) {
        val msg = try {
            JSONObject(text)
        } catch (_: Exception) {
            return
        }
        if (msg.optInt("v", -1) != 1) return
        when (msg.optString("type")) {
            "auth_ok" -> {
                val serverTime = msg.optLong("serverTime", System.currentTimeMillis())
                clockOffsetMs = serverTime - System.currentTimeMillis()
                callbacks.onAuthOk(serverTime)
                startHeartbeat(10_000L)
                if (preferPending) {
                    // A pending token authenticated successfully: the relay applied
                    // the rotation even though rotate_ok may have been lost.
                    Credentials.promotePending()
                    preferPending = false
                }
            }
            "auth_error" -> {
                val reason = msg.optString("reason", "bad_token")
                if (reason == "bad_token" && !preferPending) {
                    val pending = Credentials.read()?.pendingToken
                    if (pending != null) {
                        preferPending = true
                        reconnectNow()
                        return
                    }
                }
                stopHeartbeat()
                callbacks.onAuthError(reason)
            }
            "pair:code" -> callbacks.onPairCode(msg.optString("code"), msg.optInt("expiresInSec", 300))
            "pair:claimed" -> callbacks.onPairClaimed()
            "config" -> {
                val hbMs = msg.optLong("hbMs", heartbeatMs)
                if (hbMs > 0) startHeartbeat(hbMs)
            }
            "toggle" -> {
                val id = msg.optString("id")
                val issuedAt = msg.optLong("issuedAt", 0L)
                if (id.isEmpty() || abs(issuedAt - (System.currentTimeMillis() + clockOffsetMs)) > 10_000L) return
                if (seenToggleIds.contains(id)) return
                seenToggleIds.addLast(id)
                while (seenToggleIds.size > 50) seenToggleIds.removeFirst()
                callbacks.onToggle(id, issuedAt)
            }
            "rotate_ok" -> {
                Credentials.promotePending()
                preferPending = false
                callbacks.onRotateOk()
            }
            "revoke_web_ok" -> callbacks.onRevokeWebOk()
            "error" -> callbacks.onError(msg.optString("reason", "error"))
        }
    }

    fun sendPairStart() = send("pair:start")

    fun sendActivity() = send("active")

    fun sendState(status: String) = send("state", JSONObject().put("status", status))

    fun sendAck(id: String, result: String, status: String? = null) {
        val payload = JSONObject().apply {
            put("id", id)
            put("result", result)
            status?.let { put("status", it) }
        }
        send("ack", payload)
    }

    fun sendRotate(newToken: String) {
        Credentials.setPending(newToken)
        send("rotate", JSONObject().put("newToken", newToken))
    }

    fun sendRevokeWeb() = send("revoke_web")

    private fun send(type: String, payload: JSONObject = JSONObject()) {
        handler.post {
            socket?.let { sendNow(it, type, payload) }
        }
    }

    private fun sendNow(webSocket: WebSocket, type: String, payload: JSONObject) {
        payload.put("v", 1).put("type", type)
        webSocket.send(payload.toString())
    }
}
