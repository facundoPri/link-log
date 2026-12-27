package dev.linklog.app

import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.graphics.Bitmap
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.*
import android.view.WindowInsets
import android.webkit.*
import android.widget.*
import android.window.OnBackInvokedDispatcher
import kotlin.concurrent.thread

class MainActivity : Activity() {
    private lateinit var web: WebView
    private lateinit var resumeShare: Button
    private var sheet: ShareSheet? = null
    private var pending = emptyList<String>()
    private var tags = ""

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        val column = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        if (Build.VERSION.SDK_INT >= 30) {
            window.setDecorFitsSystemWindows(false)
            column.setOnApplyWindowInsetsListener { v, insets ->
                val padding = insets.getInsets(WindowInsets.Type.systemBars() or
                    WindowInsets.Type.ime() or WindowInsets.Type.displayCutout())
                v.setPadding(padding.left, padding.top, padding.right, padding.bottom)
                WindowInsets.CONSUMED
            }
        }
        val frame = FrameLayout(this)
        column.addView(frame, LinearLayout.LayoutParams(MATCH_PARENT, 0, 1f))
        resumeShare = action("After sign-in · Review shared links").apply {
            visibility = View.GONE
            setOnClickListener { review() }
        }
        column.addView(resumeShare, MATCH_PARENT, WRAP_CONTENT)
        setContentView(column)
        loadLibrary(frame)
        if (Build.VERSION.SDK_INT >= 33) {
            onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT) { back() }
        }
        if (state == null) receive(intent) else {
            pending = state.getStringArrayList("links").orEmpty()
            tags = state.getString("tags").orEmpty()
            if (pending.isNotEmpty()) {
                if (state.getBoolean("review")) review() else resumeShare.visibility = View.VISIBLE
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun loadLibrary(frame: FrameLayout) {
        web = WebView(this)
        frame.addView(web)
        val progress = ProgressBar(this)
        frame.addView(progress, FrameLayout.LayoutParams(dp(36), dp(36), Gravity.CENTER))
        val retry = action("Couldn’t load Linklog · Retry").apply {
            visibility = View.GONE
            setOnClickListener { web.loadUrl("$ORIGIN/") }
        }
        frame.addView(retry, FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.CENTER))
        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }
        web.setOnLongClickListener {
            val hit = web.hitTestResult
            val link = hit.extra
            if (hit.type !in setOf(WebView.HitTestResult.SRC_ANCHOR_TYPE, WebView.HitTestResult.SRC_IMAGE_ANCHOR_TYPE)
                || link == null || !(link.startsWith("https://") || link.startsWith("http://"))) {
                false
            } else {
                val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, link)
                startActivity(Intent.createChooser(send, null))
                true
            }
        }
        web.webChromeClient = WebChromeClient()
        web.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (!request.isForMainFrame) return false
                val url = request.url
                if (url.toString().startsWith("$ORIGIN/")) return false
                if (url.scheme in setOf("http", "https")) {
                    try {
                        startActivity(Intent(Intent.ACTION_VIEW, url).addCategory(Intent.CATEGORY_BROWSABLE))
                    } catch (_: ActivityNotFoundException) {
                        toast("No browser available.")
                    }
                }
                return true
            }
            override fun onPageStarted(view: WebView, url: String, favicon: Bitmap?) {
                retry.visibility = View.GONE
                progress.visibility = View.VISIBLE
            }
            override fun onPageFinished(view: WebView, url: String) {
                progress.visibility = View.GONE
                CookieManager.getInstance().flush()
            }
            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                if (request.isForMainFrame) failed()
            }
            override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, error: WebResourceResponse) {
                if (request.isForMainFrame && error.statusCode >= 500) failed()
            }
            private fun failed() {
                progress.visibility = View.GONE
                retry.visibility = View.VISIBLE
            }
        }
        web.loadUrl("$ORIGIN/")
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        receive(intent)
    }

    private fun receive(intent: Intent) {
        if (intent.action != Intent.ACTION_SEND) return
        val links = sharedLinks(intent)
        when {
            links.isEmpty() -> toast("Share a public http or https link.")
            links.size > 100 -> toast("Share up to 100 links at a time.")
            pending.isNotEmpty() -> toast("Finish the previous share first.")
            else -> {
                pending = links
                review()
            }
        }
    }

    private fun review() {
        resumeShare.visibility = View.GONE
        val dialog = ShareSheet(this, pending, tags, ::submit)
        sheet = dialog
        dialog.setOnCancelListener { clearShare() }
        dialog.show()
    }

    private fun submit(names: String) {
        val current = sheet ?: return
        tags = names
        current.busy(true)
        val body = importBody(pending, tags)
        val cookie = CookieManager.getInstance().getCookie(IMPORT)
        thread {
            val result = save(cookie, body)
            runOnUiThread {
                if (isDestroyed || isFinishing || sheet !== current) return@runOnUiThread
                when (result) {
                    Result.SignIn -> {
                        current.dismiss()
                        sheet = null
                        resumeShare.visibility = View.VISIBLE
                        toast("Sign in with your email and password, then review your links.")
                        web.loadUrl("$ORIGIN/")
                    }
                    is Result.Failed -> current.failure(result.message)
                    is Result.Saved -> {
                        clearShare()
                        toast(when {
                            result.added == 0 -> "Already in your Library"
                            result.duplicates == 0 -> "Saved to Library"
                            else -> "${result.added} saved · ${result.duplicates} already in Library"
                        })
                        web.loadUrl("$ORIGIN/")
                    }
                }
            }
        }
    }

    private fun clearShare() {
        sheet?.dismiss()
        sheet = null
        tags = ""
        pending = emptyList()
        resumeShare.visibility = View.GONE
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putStringArrayList("links", ArrayList(pending))
        outState.putString("tags", sheet?.tags ?: tags)
        outState.putBoolean("review", sheet != null)
    }

    @Deprecated("For Android 12 and earlier")
    override fun onBackPressed() = back()

    private fun back() {
        // The web inspector, sheets and menus close on Escape without adding history entries.
        web.evaluateJavascript("""
            (() => {
                if (!document.querySelector('[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"]'))
                    return false;
                (document.activeElement || document.body).dispatchEvent(
                    new KeyboardEvent('keydown', {key:'Escape', code:'Escape', bubbles:true, cancelable:true}));
                return true;
            })()
        """.trimIndent()) { handled ->
            if (!isDestroyed && handled != "true") {
                if (web.canGoBack()) web.goBack() else finish()
            }
        }
    }

    private fun toast(message: String) = Toast.makeText(this, message, Toast.LENGTH_LONG).show()

    override fun onDestroy() {
        sheet?.dismiss()
        (web.parent as FrameLayout).removeView(web)
        web.destroy()
        super.onDestroy()
    }
}
