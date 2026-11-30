// AGP 9.5 has built-in Kotlin support. Do NOT apply org.jetbrains.kotlin.android.
// Declaring the Kotlin JVM plugin with `apply false` pins the KGP version that
// AGP aligns built-in Kotlin to (see VERSIONS.md).
plugins {
    id("com.android.application") version "9.5.3" apply false
    id("org.jetbrains.kotlin.jvm") version "2.4.21" apply false
}
