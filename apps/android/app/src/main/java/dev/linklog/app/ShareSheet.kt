package dev.linklog.app

import android.app.Dialog
import android.content.Context
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.Window
import android.view.WindowManager
import android.widget.*

internal fun Context.dp(value: Int) = (value * resources.displayMetrics.density + .5f).toInt()
private const val ink = 0xff18191d.toInt()
private const val muted = 0xff646870.toInt()
private const val green = 0xff18744f.toInt()

internal fun Context.rounded(color: Int, radius: Int) = GradientDrawable().apply {
    setColor(color)
    cornerRadius = dp(radius).toFloat()
}

internal fun Context.action(label: String) = Button(this).apply {
    text = label
    isAllCaps = false
    textSize = 15f
    minHeight = dp(48)
    setTextColor(Color.WHITE)
    background = rounded(ink, 12)
}

internal class ShareSheet(
    context: Context, private val links: List<String>, tags: String,
    private val onSave: (String) -> Unit
) : Dialog(context) {
    private val submit = context.action(if (links.size == 1) "Save link" else "Save ${links.size} links")
    private val cancelLabel = TextView(context)
    private val error = TextView(context)
    private val input = EditText(context)
    val tags get() = input.text.toString()

    init {
        requestWindowFeature(Window.FEATURE_NO_TITLE)
        window!!.apply {
            setBackgroundDrawableResource(android.R.color.transparent)
            setGravity(Gravity.BOTTOM)
            setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE)
        }
        val content = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(context.dp(22), context.dp(22), context.dp(22), context.dp(20))
            background = context.rounded(Color.WHITE, 24)
        }
        fun label(value: String, size: Int, color: Int = ink) = TextView(context).apply {
            text = value
            textSize = size.toFloat()
            setTextColor(color)
        }
        fun add(view: View, gap: Int = 0) {
            content.addView(view, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
                topMargin = context.dp(gap)
            })
        }
        val header = LinearLayout(context).apply {
            gravity = Gravity.CENTER_VERTICAL
            addView(ImageView(context).apply { setImageResource(R.drawable.linklog) }, context.dp(26), context.dp(26))
            addView(label("  Linklog", 17).apply { typeface = android.graphics.Typeface.DEFAULT_BOLD },
                LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
            addView(cancelLabel.apply {
                text = "Cancel"
                textSize = 15f
                setTextColor(muted)
                gravity = Gravity.CENTER
                minHeight = context.dp(48)
                setOnClickListener { cancel() }
            })
        }
        add(header)
        add(label("Save to Library", 24).apply { typeface = android.graphics.Typeface.DEFAULT_BOLD }, 12)
        val list = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            background = context.rounded(0xfff5f6f7.toInt(), 12)
            setPadding(context.dp(14), 0, context.dp(14), context.dp(14))
        }
        links.forEach { url ->
            list.addView(label(java.net.URI(url).host, 15, green).apply { setPadding(0, context.dp(14), 0, 0) })
            list.addView(label(url, 13, muted).apply { setTextIsSelectable(true) })
        }
        add(list, 16)
        add(label("Tags", 14), 18)
        add(input.apply {
            hint = "Add tags, separated by commas"
            textSize = 15f
            setTextColor(ink)
            setHintTextColor(muted)
            setSingleLine()
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            setText(tags)
            background = context.rounded(Color.WHITE, 10).apply { setStroke(context.dp(1), 0xffd8dade.toInt()) }
            setPadding(context.dp(12), 0, context.dp(12), 0)
            minHeight = context.dp(48)
        }, 6)
        add(error.apply { visibility = View.GONE; setTextColor(0xffb22222.toInt()) }, 8)
        add(submit.apply { setOnClickListener { onSave(this@ShareSheet.tags) } }, 18)
        setContentView(ScrollView(context).apply { addView(content) })
        window!!.setLayout(MATCH_PARENT, WRAP_CONTENT)
    }

    fun busy(value: Boolean) {
        setCancelable(!value)
        cancelLabel.isEnabled = !value
        submit.isEnabled = !value
        submit.text = when {
            value -> "Saving…"
            links.size == 1 -> "Save link"
            else -> "Save ${links.size} links"
        }
        input.isEnabled = !value
        submit.alpha = if (value) .5f else 1f
        if (value) error.visibility = View.GONE
    }

    fun failure(message: String) {
        busy(false)
        error.text = message
        error.visibility = View.VISIBLE
        error.announceForAccessibility(message)
    }
}
