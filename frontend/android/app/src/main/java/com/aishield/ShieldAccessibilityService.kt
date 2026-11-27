package com.aishield

import android.accessibilityservice.AccessibilityService
import android.text.Spanned
import android.text.style.URLSpan
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo

data class ScreenContent(
    val packageName: String,
    val rawText: String,
    val lines: List<String>,
    val sender: String,
    val urls: List<String>
)

class ShieldAccessibilityService : AccessibilityService() {

    companion object {
        var instance: ShieldAccessibilityService? = null
        const val GMAIL_PACKAGE = "com.google.android.gm"
        private val EMAIL_REGEX = Regex("[\\w.+-]+@[\\w.-]+\\.[a-zA-Z]{2,}")
        private val URL_REGEX = Regex("(?:https?://|www\\.)[^\\s<>\"']+", RegexOption.IGNORE_CASE)
    }

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {}

    override fun onInterrupt() {}

    override fun onDestroy() {
        super.onDestroy()
        if (instance == this) instance = null
    }

    fun captureCurrentAppText(): ScreenContent {
        val activeRoot = rootInActiveWindow
            ?: windows?.firstOrNull {
                it.type == AccessibilityWindowInfo.TYPE_APPLICATION &&
                it.root != null &&
                it.root?.packageName?.toString() != "com.aishield"
            }?.root
            ?: return ScreenContent("", "", emptyList(), "", emptyList())

        val pkg = activeRoot.packageName?.toString() ?: ""
        if (pkg == "com.android.systemui" || pkg == "com.aishield") {
            return ScreenContent(pkg, "", emptyList(), "", emptyList())
        }

        val collected = LinkedHashSet<String>()
        val urls = LinkedHashSet<String>()
        val emails = LinkedHashSet<String>()
        traverseNode(activeRoot, collected, urls, emails)

        val cleanLines = collected.toList()
        val combined = cleanLines.joinToString("\n").trim()
        val sender = if (pkg == GMAIL_PACKAGE) emails.firstOrNull() ?: "" else ""
        return ScreenContent(pkg, combined, cleanLines, sender, urls.toList())
    }

    private fun traverseNode(
        node: AccessibilityNodeInfo?,
        collected: LinkedHashSet<String>,
        urls: LinkedHashSet<String>,
        emails: LinkedHashSet<String>
    ) {
        if (node == null) return

        val textStr = node.text?.toString()?.trim()
        val descStr = node.contentDescription?.toString()?.trim()
        val raw = if (!textStr.isNullOrEmpty()) textStr else descStr

        if (!raw.isNullOrEmpty()) {
            val isUrlOrEmail = raw.contains("http://", true) || raw.contains("https://", true) || raw.contains("@") || raw.contains(".")
            val isClock = raw.matches(Regex("^\\d{1,2}:\\d{2}(\\s?[APMapm]{2})?$"))
            val isPercent = raw.matches(Regex("^\\d{1,3}%$"))

            if (!isClock && !isPercent && (raw.length > 4 || isUrlOrEmail)) {
                collected.add(raw)
            }
        }

        // Keep contentDescription too when it differs from the visible text.
        if (!descStr.isNullOrEmpty() && descStr != textStr && descStr.length > 4) {
            collected.add(descStr)
        }

        // Sender addresses and plain-text URLs from both text and contentDescription.
        for (value in listOfNotNull(textStr, descStr)) {
            EMAIL_REGEX.findAll(value).forEach { emails.add(it.value) }
            URL_REGEX.findAll(value).forEach { urls.add(it.value) }
        }

        // Hyperlinks embedded in text nodes (Gmail bodies, WebView content).
        (node.text as? Spanned)?.let { spanned ->
            spanned.getSpans(0, spanned.length, URLSpan::class.java).forEach { urls.add(it.url) }
        }

        for (i in 0 until node.childCount) {
            traverseNode(node.getChild(i), collected, urls, emails)
        }
    }
}
