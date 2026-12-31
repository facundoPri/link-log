package dev.linklog.app

import android.content.Intent
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL

const val ORIGIN = "https://linklog.facundopri.com"
const val IMPORT = "$ORIGIN/api/import"

// Follow src/url.ts scanUrls for prose. The server still normalizes, checks quotas and merges duplicates.
private val pattern = Regex("""(?i)(?<![a-z\d+.-])https?://[^\s<>"\[\]`]+""")
fun linksIn(text: String): List<String> {
    val matches = pattern.findAll(text).map { it.value }.toList()
    val candidates = matches.ifEmpty {
        val bare = text.trim()
        if (bare.any { it.isWhitespace() } || ":" in bare) emptyList() else listOf("https://$bare")
    }
    return candidates.mapNotNull { candidate ->
        var extra = candidate.count { it == ')' } - candidate.count { it == '(' }
        val link = candidate.trimEnd { it in ".,;:!?'*_" || (it == ')' && extra-- > 0) }
        val uri = runCatching { URI(link) }.getOrNull() ?: return@mapNotNull null
        link.takeIf { it.length <= 4096 && uri.rawUserInfo == null && uri.host?.contains('.') == true }
    }.distinct()
}

fun sharedLinks(intent: Intent): List<String> {
    if (intent.action != Intent.ACTION_SEND || intent.type?.startsWith("text/") != true) return emptyList()
    val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)
        ?: intent.clipData?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.text
        ?: return emptyList()
    return linksIn(text.toString())
}

fun importBody(links: List<String>, tags: String): String {
    val names = tags.split(',').map { it.trim() }.filter { it.isNotBlank() }.distinct()
    return JSONObject().put("urls", JSONArray(links)).put("tags", JSONArray(names)).toString()
}

sealed interface Result {
    data class Saved(val added: Int, val duplicates: Int) : Result
    data class Failed(val message: String) : Result
    data object SignIn : Result
}

fun save(cookie: String?, body: String, connect: () -> HttpURLConnection = {
    URL(IMPORT).openConnection() as HttpURLConnection
}): Result {
    if (cookie.isNullOrBlank()) return Result.SignIn
    return try {
        val http = connect()
        try {
            http.apply {
                instanceFollowRedirects = false
                connectTimeout = 10000
                readTimeout = 30000
                requestMethod = "POST"
                doOutput = true
                setRequestProperty("Origin", ORIGIN)
                setRequestProperty("Cookie", cookie)
                setRequestProperty("Content-Type", "application/json")
                setRequestProperty("x-linklog-rows", "compact")
                setRequestProperty("x-linklog-usage", "runs")
                setRequestProperty("x-linklog-patch", "1")
                outputStream.use { it.write(body.toByteArray()) }
            }
            when (http.responseCode) {
                401 -> Result.SignIn
                in 200..299 -> {
                    val data = JSONObject(http.inputStream.bufferedReader().use { it.readText() })
                    Result.Saved(data.getInt("imported"), data.getInt("duplicates"))
                }
                else -> {
                    val error = http.errorStream?.bufferedReader()?.use { it.readText() }
                    val message = error?.let { JSONObject(it).optString("error") }
                    Result.Failed(message?.takeIf { it.isNotBlank() } ?: "Couldn’t save. Try again.")
                }
            }
        } finally {
            http.disconnect()
        }
    } catch (_: Exception) {
        Result.Failed("Couldn’t confirm the save. Check your connection and try again.")
    }
}
