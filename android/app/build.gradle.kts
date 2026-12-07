plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

// Checked-in debug keystore (android/gradle.properties). Not a release secret.
// Local assembleDebug and CI must share this cert so sideload updates install
// in place. Never fall back to ~/.android/debug.keystore: that file is a new
// certificate on every GitHub-hosted runner and on each developer machine.
val debugKeystoreFile =
    rootProject.file(
        (findProperty("DEBUG_STORE_FILE") as String?)
            ?: error("Set DEBUG_STORE_FILE in android/gradle.properties"),
    )
val debugStorePassword =
    (findProperty("DEBUG_STORE_PASSWORD") as String?)
        ?: error("Set DEBUG_STORE_PASSWORD in android/gradle.properties")
val debugKeyAlias =
    (findProperty("DEBUG_KEY_ALIAS") as String?)
        ?: error("Set DEBUG_KEY_ALIAS in android/gradle.properties")
val debugKeyPassword =
    (findProperty("DEBUG_KEY_PASSWORD") as String?)
        ?: error("Set DEBUG_KEY_PASSWORD in android/gradle.properties")
check(debugKeystoreFile.isFile) {
    "Debug keystore missing at $debugKeystoreFile. " +
        "Commit android/keystore/debug.keystore and do not use ~/.android/debug.keystore."
}

// Release credentials come from the local environment or GitHub Secrets, never Git.
val releaseStorePath = providers.environmentVariable("ANDROID_RELEASE_STORE_FILE").orNull
val releaseSigningValues =
    listOf(
        releaseStorePath,
        providers.environmentVariable("ANDROID_RELEASE_STORE_PASSWORD").orNull,
        providers.environmentVariable("ANDROID_RELEASE_KEY_ALIAS").orNull,
        providers.environmentVariable("ANDROID_RELEASE_KEY_PASSWORD").orNull,
    )
val hasReleaseSigning = releaseSigningValues.all { !it.isNullOrBlank() }
check(releaseSigningValues.all { it.isNullOrBlank() } || hasReleaseSigning) {
    "Incomplete ANDROID_RELEASE_* signing configuration"
}

android {
    namespace = "tech.mengfei.agentboard"
    compileSdk = 35

    defaultConfig {
        applicationId = "tech.mengfei.agentboard"
        minSdk = 26
        targetSdk = 35
        versionCode = 13
        versionName = "1.0.12"
    }

    signingConfigs {
        getByName("debug") {
            storeFile = debugKeystoreFile
            storePassword = debugStorePassword
            keyAlias = debugKeyAlias
            keyPassword = debugKeyPassword
        }
        if (hasReleaseSigning) {
            create("release") {
                storeFile = file(releaseStorePath!!)
                storePassword = releaseSigningValues[1]
                keyAlias = releaseSigningValues[2]
                keyPassword = releaseSigningValues[3]
            }
        }
    }

    buildTypes {
        debug {
            signingConfig = signingConfigs.getByName("debug")
        }
        release {
            isDebuggable = false
            isMinifyEnabled = false
            if (hasReleaseSigning) signingConfig = signingConfigs.getByName("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    buildFeatures {
        compose = true
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

// Never accidentally ship an unsigned release or fall back to the public debug key.
tasks.matching { it.name == "preReleaseBuild" }.configureEach {
    doFirst {
        check(hasReleaseSigning) {
            "Release signing required: set ANDROID_RELEASE_STORE_FILE, " +
                "ANDROID_RELEASE_STORE_PASSWORD, ANDROID_RELEASE_KEY_ALIAS and ANDROID_RELEASE_KEY_PASSWORD"
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17)
    }
}

dependencies {
    implementation(project(":protocol"))
    val composeBom = platform("androidx.compose:compose-bom:2024.12.01")
    implementation(composeBom)
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.activity:activity-compose:1.9.3")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.8.7")
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("androidx.security:security-crypto:1.0.0")
    debugImplementation("androidx.compose.ui:ui-tooling")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.9.0")
    testImplementation("org.mockito:mockito-core:5.14.2")
}
