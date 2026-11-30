import java.util.Properties

plugins {
    id("com.android.application")
}

// Secrets and environment-specific values are gitignored (spec §7.2).
val localProperties = Properties().apply {
    rootProject.file("local.properties").takeIf { it.exists() }?.inputStream()?.use { load(it) }
}
val relayUrl = localProperties.getProperty("RELAY_URL", "")
val registrationKey = localProperties.getProperty("REGISTRATION_KEY", "")

android {
    namespace = "com.example.mediabridge"
    compileSdk = 37

    defaultConfig {
        applicationId = "com.example.mediabridge"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "1.0"

        buildConfigField("String", "RELAY_URL", "\"${relayUrl.replace("\"", "\\\"")}\"")
        buildConfigField("String", "REGISTRATION_KEY", "\"${registrationKey.replace("\"", "\\\"")}\"")
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.19.1")
    implementation("androidx.appcompat:appcompat:1.8.0")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.11.1")
    implementation("androidx.media:media:1.8.0")
    implementation("com.squareup.okhttp3:okhttp:5.5.1")
}
