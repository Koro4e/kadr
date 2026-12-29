package org.kadr.app

import java.net.URI
import java.net.URISyntaxException
import java.util.Locale

/**
 * Normalizes the LAN gateway address entered on the setup screen.
 *
 * Only the gateway root ("/"), "/index.html" and the pairing page "/remote" are
 * accepted: the gateway routes are exact, and "/tv" belongs to the TV receiver,
 * not to the phone controller.
 */
object ServerUrl {
    enum class Error {
        EMPTY,
        MALFORMED,
        UNSUPPORTED_SCHEME,
        CREDENTIALS,
        QUERY_OR_FRAGMENT,
        TV_PAGE,
        UNSUPPORTED_PATH,
    }

    data class Address(
        val url: String,
        val scheme: String,
        val host: String,
        val port: Int,
        val authority: String,
    )

    sealed interface Result {
        data class Ok(val address: Address) : Result
        data class Invalid(val error: Error) : Result
    }

    fun normalize(raw: String): Result {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return Result.Invalid(Error.EMPTY)
        if (trimmed.any { it.isWhitespace() }) return Result.Invalid(Error.MALFORMED)

        val candidate = if (trimmed.contains("://")) trimmed else "http://$trimmed"
        val uri = try {
            URI(candidate)
        } catch (_: URISyntaxException) {
            return Result.Invalid(Error.MALFORMED)
        }

        val scheme = uri.scheme?.lowercase(Locale.ROOT)
        if (scheme != "http" && scheme != "https") {
            return Result.Invalid(Error.UNSUPPORTED_SCHEME)
        }
        if (uri.rawUserInfo != null) return Result.Invalid(Error.CREDENTIALS)

        val host = uri.host?.lowercase(Locale.ROOT)
        if (host.isNullOrEmpty()) return Result.Invalid(Error.MALFORMED)

        val explicitPort = uri.port
        if (explicitPort != -1 && explicitPort !in 1..65535) {
            return Result.Invalid(Error.MALFORMED)
        }
        if (uri.rawQuery != null || uri.rawFragment != null) {
            return Result.Invalid(Error.QUERY_OR_FRAGMENT)
        }

        val rawPath = (uri.rawPath ?: "").ifEmpty { "/" }
        val path = when {
            rawPath == "/" || rawPath == "/index.html" -> rawPath
            rawPath == "/remote" || rawPath == "/remote/" -> "/remote"
            rawPath == "/tv" || rawPath.startsWith("/tv/") -> return Result.Invalid(Error.TV_PAGE)
            else -> return Result.Invalid(Error.UNSUPPORTED_PATH)
        }

        val port = if (explicitPort != -1) explicitPort else if (scheme == "https") 443 else 80
        val authority = if (explicitPort != -1) "$host:$explicitPort" else host
        return Result.Ok(
            Address(
                url = "$scheme://$authority$path",
                scheme = scheme,
                host = host,
                port = port,
                authority = authority,
            )
        )
    }
}
