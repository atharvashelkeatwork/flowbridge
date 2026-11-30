package com.example.mediabridge

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import org.json.JSONObject
import java.io.File
import java.security.KeyStore
import java.security.SecureRandom
import java.util.Base64
import java.util.UUID
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * App-private credentials encrypted with an Android Keystore AES-GCM key (spec §4.1).
 * The file is in filesDir, backups are disabled in the manifest, and device
 * transfer excludes app data via res/xml/data_extraction_rules.xml.
 */
object Credentials {
    data class Values(
        val deviceId: String,
        val phoneToken: String,
        val pendingToken: String? = null,
    )

    private const val KEY_ALIAS = "mediabridge_credentials_key"
    private const val FILE_NAME = "credentials.bin"
    private const val TAG_BITS = 128
    private const val IV_BYTES = 12

    @Volatile
    private var appContext: Context? = null

    fun init(context: Context) {
        appContext = context.applicationContext
    }

    fun exists(): Boolean = dataFile().exists()

    @Synchronized
    fun ensure(): Values = read() ?: Values(UUID.randomUUID().toString(), newToken()).also { write(it) }

    @Synchronized
    fun read(): Values? {
        val file = dataFile()
        if (!file.exists()) return null
        val bytes = file.readBytes()
        if (bytes.size <= IV_BYTES) return null
        return try {
            val cipher = Cipher.getInstance("AES/${KeyProperties.KEY_ALGORITHM_AES}/${KeyProperties.BLOCK_MODE_GCM}/${KeyProperties.ENCRYPTION_PADDING_NONE}")
            cipher.init(Cipher.DECRYPT_MODE, keystoreKey(), GCMParameterSpec(TAG_BITS, bytes.copyOfRange(0, IV_BYTES)))
            val json = JSONObject(String(cipher.doFinal(bytes.copyOfRange(IV_BYTES, bytes.size)), Charsets.UTF_8))
            Values(
                deviceId = json.getString("deviceId"),
                phoneToken = json.getString("phoneToken"),
                pendingToken = if (json.has("pendingToken")) json.getString("pendingToken") else null,
            )
        } catch (_: Exception) {
            null
        }
    }

    @Synchronized
    fun write(values: Values) {
        val json = JSONObject().apply {
            put("deviceId", values.deviceId)
            put("phoneToken", values.phoneToken)
            values.pendingToken?.let { put("pendingToken", it) }
        }
        val iv = SecureRandom().generateSeed(IV_BYTES)
        val cipher = Cipher.getInstance("AES/${KeyProperties.KEY_ALGORITHM_AES}/${KeyProperties.BLOCK_MODE_GCM}/${KeyProperties.ENCRYPTION_PADDING_NONE}")
        cipher.init(Cipher.ENCRYPT_MODE, keystoreKey(), GCMParameterSpec(TAG_BITS, iv))
        val ciphertext = cipher.doFinal(json.toString().toByteArray(Charsets.UTF_8))
        dataFile().writeBytes(iv + ciphertext)
    }

    @Synchronized
    fun setPending(token: String) {
        read()?.copy(pendingToken = token)?.let { write(it) }
    }

    @Synchronized
    fun promotePending() {
        val values = read() ?: return
        val pending = values.pendingToken ?: return
        write(values.copy(phoneToken = pending, pendingToken = null))
    }

    @Synchronized
    fun clearPending() {
        read()?.copy(pendingToken = null)?.let { write(it) }
    }

    @Synchronized
    fun clear() {
        if (dataFile().exists()) dataFile().delete()
    }

    fun newToken(): String {
        val bytes = ByteArray(32)
        SecureRandom().nextBytes(bytes)
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
    }

    private fun dataFile(): File = File(requireContext().filesDir, FILE_NAME)

    private fun requireContext(): Context = appContext ?: error("Credentials.init() was not called")

    private fun keystoreKey(): SecretKey {
        val keyStore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        val existing = keyStore.getKey(KEY_ALIAS, null)
        if (existing is SecretKey) return existing
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setInvalidatedByBiometricEnrollment(false)
            .build()
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(spec)
        return generator.generateKey()
    }
}
