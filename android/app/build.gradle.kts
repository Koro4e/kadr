plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
}

// Bundle the built single-file UI bundle from ../ui/dist and the clean plugin
// manifests from ../plugins into the APK assets.
// The Rust host is shipped as jniLibs/<abi>/libsc.so (built by build-rust.ps1);
// the optional ua-resolver binary is jniLibs/<abi>/libua_resolver.so.
val kadrUiDist = rootProject.projectDir.parentFile.resolve("ui/dist")
val kadrRepoPlugins = rootProject.projectDir.parentFile.resolve("plugins")
val kadrGeneratedAssets = layout.buildDirectory.dir("generated/kadrAssets")

// Clean runtime subset of plugins/: only the declarative manifests plus the
// two small data files the plugins reference (archive curation, YouTube
// allowlist). No README/report/validate.py/fixtures/tools/_registry/logs.
val kadrPluginIncludes = listOf(
    "*/kadr.plugin.json",
    "org.kadr.archive-public-domain/curation.json",
    "org.kadr.youtube-official/allowlist.json",
)

// First-run plugin enable state shipped as assets/plugins/state.json. Every
// v1 declarative source that works against the on-device resolver is enabled;
// v3 registration-only manifests stay off and lampac stays off (no server).
val kadrDefaultPluginState = """
{
  "version": 1,
  "plugins": {
    "org.kadr.archive-public-domain": { "enabled": true, "quarantined": false },
    "org.kadr.dailymotion": { "enabled": false, "quarantined": false },
    "org.kadr.kinobase": { "enabled": true, "quarantined": false },
    "org.kadr.lordfilm": { "enabled": true, "quarantined": false },
    "org.kadr.rutube": { "enabled": true, "quarantined": false },
    "org.kadr.ua-official": { "enabled": true, "quarantined": false },
    "org.kadr.vidlink": { "enabled": false, "quarantined": false },
    "org.kadr.collaps": { "enabled": true, "quarantined": false },
    "org.kadr.videohub": { "enabled": true, "quarantined": false },
    "org.kadr.iptv-public": { "enabled": false, "quarantined": false },
    "org.kadr.watch-availability.tmdb": { "enabled": false, "quarantined": false },
    "org.kadr.youtube.official": { "enabled": false, "quarantined": false },
    "source.lampac.nextgen": { "enabled": false, "quarantined": false }
  }
}
""".trimIndent() + "\n"

// Shipped as assets/sources-config.json -> filesDir/sources-config.json.
// The on-device resolver listens on 127.0.0.1:8790 (same as the PC dev host).
val kadrDefaultSourcesConfig = """
{
  "base_urls": {
    "org.kadr.ua-official": "http://127.0.0.1:8790",
    "org.kadr.kinobase": "http://127.0.0.1:8790",
    "org.kadr.lordfilm": "http://127.0.0.1:8790",
    "org.kadr.rutube": "http://127.0.0.1:8790",
    "org.kadr.dailymotion": "http://127.0.0.1:8790",
    "org.kadr.vidlink": "http://127.0.0.1:8790",
    "org.kadr.archive-public-domain": "https://archive.org"
  }
}
""".trimIndent() + "\n"

// Default TMDB token baked into the APK at build time from SC_TMDB_TOKEN
// (User/process env) or -PkadrTmdbToken=... . Never printed; the user can
// override it in the app settings (SharedPreferences wins over this default).
val kadrTmdbToken: String = (System.getenv("SC_TMDB_TOKEN") ?: "")
    .ifBlank { (project.findProperty("kadrTmdbToken") as String?) ?: "" }
    .trim()
val kadrTmdbLiteral: String = buildString {
    append('"')
    for (ch in kadrTmdbToken) {
        when (ch) {
            '\\' -> append("\\\\")
            '"' -> append("\\\"")
            '\n' -> append("\\n")
            '\r' -> append("\\r")
            '\t' -> append("\\t")
            '\u0000' -> append("\\u0000")
            else -> if (ch.code < 0x20 || ch.code > 0x7e) {
                append(String.format("\\u%04x", ch.code))
            } else {
                append(ch)
            }
        }
    }
    append('"')
}

val syncKadrAssets by tasks.registering(Sync::class) {
    description = "Copies ui/dist/index.html and the clean plugin subset into generated APK assets."
    from(kadrUiDist) {
        // AAPT's asset merger rejects index.html + index.html.gz as duplicates;
        // the host serves the raw bundle over loopback without the pre-gzip copy.
        include("index.html")
        into("ui")
    }
    from(kadrRepoPlugins) {
        include(kadrPluginIncludes)
        into("plugins")
    }
    into(kadrGeneratedAssets)
    doFirst {
        val index = kadrUiDist.resolve("index.html")
        if (!index.isFile) {
            throw GradleException(
                "UI bundle not found at ${index.absolutePath}. Build it first: cd ui && npm run build"
            )
        }
        for (include in kadrPluginIncludes) {
            if (include.contains('/') && !include.startsWith("*")) {
                val file = kadrRepoPlugins.resolve(include)
                if (!file.isFile) {
                    throw GradleException("Plugin data file not found: ${file.absolutePath}")
                }
            }
        }
    }
    doLast {
        val out = kadrGeneratedAssets.get().asFile
        val pluginsOut = out.resolve("plugins")
        val manifests = pluginsOut.listFiles { f -> f.isDirectory && f.resolve("kadr.plugin.json").isFile }
            .orEmpty()
        if (manifests.size < 10) {
            throw GradleException("Expected at least 10 plugin manifests in ${pluginsOut.absolutePath}, found ${manifests.size}")
        }
        pluginsOut.resolve("state.json").writeText(kadrDefaultPluginState, Charsets.UTF_8)
        out.resolve("sources-config.json").writeText(kadrDefaultSourcesConfig, Charsets.UTF_8)
    }
}

android {
    namespace = "org.kadr.app"
    compileSdk = 35

    defaultConfig {
        applicationId = "org.kadr.app"
        minSdk = 26
        targetSdk = 35
versionCode = 23
versionName = "1.6.13"
        buildConfigField("String", "DEFAULT_TMDB_TOKEN", kadrTmdbLiteral)
    }

    buildFeatures {
        buildConfig = true
    }

    sourceSets {
        getByName("main") {
            assets.srcDir(kadrGeneratedAssets)
        }
    }

    packaging {
        jniLibs {
            // Extract native libs so libsc.so / libua_resolver.so are executable
            // from nativeLibraryDir (Android 10+ forbids executing files from
            // writable app data).
            useLegacyPackaging = true
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

tasks.named("preBuild") {
    dependsOn(syncKadrAssets)
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.appcompat)
    testImplementation(libs.junit)
    testImplementation("org.json:json:20231013")
}
