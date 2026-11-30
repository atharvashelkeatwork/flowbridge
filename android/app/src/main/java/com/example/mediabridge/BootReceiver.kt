package com.example.mediabridge

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Starts the specialUse foreground service after reboot (spec §16). */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Intent.ACTION_BOOT_COMPLETED) return
        Credentials.init(context)
        if (!Credentials.exists()) return
        startMediaBridgeService(context.applicationContext)
    }
}
