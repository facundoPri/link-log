package dev.linklog.app

import android.content.Intent
import android.content.ClipData
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowDialog
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URL

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "w390dp-h844dp")
class CaptureTest {
    private val link = "https://example.com/Part_(one)?a=1&b=2#section"
    private fun share(text: String) = Intent(Intent.ACTION_SEND).setType("text/plain")
        .putExtra(Intent.EXTRA_TEXT, text)

    @Test fun extractsLinksFromProse() {
        val urls = sharedLinks(share("Read ($link).\n$link and https://two.test!"))
        assertEquals(listOf(link, "https://two.test"), urls)
        assertEquals(listOf("https://example.com"), linksIn("example.com"))
        assertTrue(linksIn("https://user:pw@example.com http://localhost file:///foo").isEmpty())
        assertTrue(linksIn("javascript:alert(1)").isEmpty())
        assertTrue(sharedLinks(share(link).setAction(Intent.ACTION_VIEW)).isEmpty())
    }

    @Test fun readsClipTextOnly() {
        val send = Intent(Intent.ACTION_SEND).setType("text/uri-list")
        send.clipData = ClipData.newPlainText("", link)
        assertEquals(listOf(link), sharedLinks(send))
    }

    private class Reply(val status: Int, val data: String) : HttpURLConnection(URL(IMPORT)) {
        val body = ByteArrayOutputStream()
        override fun getOutputStream() = body
        override fun getResponseCode() = status
        override fun getInputStream() = data.byteInputStream()
        override fun getErrorStream() = data.byteInputStream()
        override fun disconnect() {}
        override fun connect() {}
        override fun usingProxy() = false
    }

    @Test fun usesLibraryImportWithoutForwardingCookies() {
        val connection = Reply(200, """{"imported":0,"duplicates":1}""")
        val payload = importBody(listOf(link), " code, design, code , ")
        assertEquals(Result.Saved(0, 1), save("session=test", payload) { connection })
        assertFalse(connection.instanceFollowRedirects)
        assertEquals("POST", connection.requestMethod)
        assertEquals(ORIGIN, connection.getRequestProperty("Origin"))
        assertEquals("session=test", connection.getRequestProperty("Cookie"))
        val json = JSONObject(connection.body.toString("UTF-8"))
        assertEquals(link, json.getJSONArray("urls").getString(0))
        assertEquals(2, json.getJSONArray("tags").length())
    }

    @Test fun reportsExpiredSessionAndNetworkErrors() {
        assertEquals(Result.SignIn, save(null, "") { error("no request") })
        assertEquals(Result.SignIn, save("expired", "") { Reply(401, "") })
        assertEquals(Result.Failed("Quota"), save("test", "") { Reply(403, """{"error":"Quota"}""") })
        assertTrue(save("test", "") { throw java.io.IOException() } is Result.Failed)
        assertTrue(save("test", "") { Reply(200, "<html>") } is Result.Failed)
    }

    private fun View.texts(): List<String> = when (this) {
        is TextView -> listOf(text.toString())
        is ViewGroup -> (0 until childCount).flatMap { getChildAt(it).texts() }
        else -> emptyList()
    }

    @Test fun coldAndWarmSharesRequireConfirmation() {
        val controller = Robolectric.buildActivity(MainActivity::class.java, share("Private caption $link")).setup()
        val dialog = ShadowDialog.getLatestDialog()
        assertTrue(dialog.isShowing)
        val fields = dialog.window!!.decorView.texts()
        assertTrue(link in fields)
        assertTrue("Save link" in fields)
        assertFalse(fields.any { "Private caption" in it })
        dialog.cancel()
        android.os.Looper.getMainLooper().let { org.robolectric.Shadows.shadowOf(it).idle() }
        controller.newIntent(share("$link https://two.test"))
        assertTrue("Save 2 links" in ShadowDialog.getLatestDialog().window!!.decorView.texts())
        controller.pause().stop().destroy()
    }
}
