const { withMainApplication, withAndroidManifest, withDangerousMod, withStringsXml } = require('@expo/config-plugins');
const fs = require('fs');
const path = require('path');

module.exports = function withShieldBridge(config) {
  config = withMainApplication(config, (config) => {
    let contents = config.modResults.contents;
    if (!contents.includes('ShieldBridgePackage')) {
      contents = contents.replace(
        'PackageList(this).packages.apply {',
        'PackageList(this).packages.apply {\n              add(ShieldBridgePackage())'
      );
      config.modResults.contents = contents;
    }
    return config;
  });

  config = withStringsXml(config, (config) => {
    const strings = config.modResults.resources.string || [];
    if (!strings.some((s) => s.$.name === 'accessibility_service_description')) {
      strings.push({
        $: { name: 'accessibility_service_description' },
        _: 'AI Shield scans on-screen email and SMS text for phishing and scam indicators.',
      });
    }
    config.modResults.resources.string = strings;
    return config;
  });

  config = withDangerousMod(config, [
    'android',
    async (config) => {
      const root = config.modRequest.platformProjectRoot;

      const xmlDir = path.join(root, 'app', 'src', 'main', 'res', 'xml');
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(
        path.join(xmlDir, 'accessibility_service_config.xml'),
        `<?xml version="1.0" encoding="utf-8"?>
<accessibility-service xmlns:android="http://schemas.android.com/apk/res/android"
    android:description="@string/accessibility_service_description"
    android:accessibilityEventTypes="typeWindowStateChanged|typeWindowContentChanged"
    android:accessibilityFeedbackType="feedbackGeneric"
    android:accessibilityFlags="flagDefault|flagRetrieveInteractiveWindows|flagReportViewIds"
    android:canRetrieveWindowContent="true"
    android:packageNames="com.google.android.gm,com.google.android.apps.messaging,com.samsung.android.messaging,com.whatsapp,com.whatsapp.w4b,org.telegram.messenger"
    android:notificationTimeout="100" />
`,
        'utf8'
      );

      const javaDir = path.join(root, 'app', 'src', 'main', 'java', 'com', 'aishield');
      fs.mkdirSync(javaDir, { recursive: true });

      const accessibilityKt = `package com.aishield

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
        private val EMAIL_REGEX = Regex("[\\\\w.+-]+@[\\\\w.-]+\\\\.[a-zA-Z]{2,}")
        private val URL_REGEX = Regex("(?:https?://|www\\\\.)[^\\\\s<>\\"']+", RegexOption.IGNORE_CASE)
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
        val combined = cleanLines.joinToString("\\n").trim()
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
            val isClock = raw.matches(Regex("^\\\\d{1,2}:\\\\d{2}(\\\\s?[APMapm]{2})?$"))
            val isPercent = raw.matches(Regex("^\\\\d{1,3}%$"))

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
`;
      fs.writeFileSync(path.join(javaDir, 'ShieldAccessibilityService.kt'), accessibilityKt, 'utf8');

      const bubbleKt = `package com.aishield

import android.app.Service
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.VibrationEffect
import android.os.Vibrator
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

class FloatingBubbleService : Service() {

    private lateinit var windowManager: WindowManager
    private lateinit var bubbleView: View
    private val serviceScope = CoroutineScope(Dispatchers.Main + Job())

    private val BACKEND_URL = "https://ai-shield-backend-6o9v.onrender.com"
    private var resultCard: View? = null

    private val autoDismissHandler = Handler(Looper.getMainLooper())
    private var dismissRunnable: Runnable? = null
    private val autoDismissDelayMs = 5000L

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        windowManager = getSystemService(Context.WINDOW_SERVICE) as WindowManager

        val layoutType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
            WindowManager.LayoutParams.TYPE_PHONE
        }

        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            layoutType,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.TOP or Gravity.START
            x = 100
            y = 250
        }

        val button = ImageView(this).apply {
            setImageResource(android.R.drawable.ic_dialog_info)
            setBackgroundColor(0xFF05D9E8.toInt())
            setPadding(28, 28, 28, 28)
        }
        bubbleView = button

        var initialX = 0
        var initialY = 0
        var initialTouchX = 0f
        var initialTouchY = 0f

        button.setOnTouchListener { _, event ->
            when (event.action) {
                MotionEvent.ACTION_DOWN -> {
                    initialX = params.x
                    initialY = params.y
                    initialTouchX = event.rawX
                    initialTouchY = event.rawY
                    true
                }
                MotionEvent.ACTION_MOVE -> {
                    params.x = initialX + (event.rawX - initialTouchX).toInt()
                    params.y = initialY + (event.rawY - initialTouchY).toInt()
                    windowManager.updateViewLayout(bubbleView, params)
                    true
                }
                MotionEvent.ACTION_UP -> {
                    val dx = Math.abs(event.rawX - initialTouchX)
                    val dy = Math.abs(event.rawY - initialTouchY)
                    if (dx < 15 && dy < 15) {
                        triggerLiveAudit()
                    }
                    true
                }
                else -> false
            }
        }

        windowManager.addView(bubbleView, params)
    }

    private fun extractUrls(text: String): JSONArray {
        val urlRegex = Regex(
            "(?:https?://)?(?:www\\\\.)?(?:\\\\d{1,3}(?:\\\\.\\\\d{1,3}){3}|bit\\\\.ly|tinyurl\\\\.com|t\\\\.co|goo\\\\.gl|is\\\\.gd|cutt\\\\.ly|ow\\\\.ly|[a-zA-Z0-9-]+\\\\.(?:com|in|xyz|top|click|tk|ml|ga|cf|gq|work|zip|net|org|co\\\\.in))(?:/[^\\\\s\\"'>)]*)?",
            RegexOption.IGNORE_CASE
        )
        val urls = JSONArray()
        urlRegex.findAll(text).map { it.value }.distinct().forEach { urls.put(it) }
        return urls
    }

    private fun extractSender(text: String): String {
        val emailRegex = Regex("[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\\\.[a-zA-Z]{2,}")
        return emailRegex.find(text)?.value ?: ""
    }

    private fun triggerLiveAudit() {
        val accessibility = ShieldAccessibilityService.instance
        if (accessibility == null) {
            Toast.makeText(this, "Enable AI Shield Accessibility in Settings!", Toast.LENGTH_SHORT).show()
            return
        }

        playTone(ToneGenerator.TONE_PROP_BEEP, 90)
        Toast.makeText(this, "Scanning screen...", Toast.LENGTH_SHORT).show()

        val screenData = accessibility.captureCurrentAppText()
        val textToScan = screenData.rawText

        if (textToScan.isBlank()) {
            Toast.makeText(this, "No readable text found — scroll email slightly & tap again", Toast.LENGTH_SHORT).show()
            return
        }

        serviceScope.launch(Dispatchers.IO) {
            try {
                // Gmail is scanned as email; WhatsApp and Telegram chats are scanned as SMS-style text.
                val isGmail = screenData.packageName == ShieldAccessibilityService.GMAIL_PACKAGE
                val endpoint = if (isGmail) "$BACKEND_URL/predict/email" else "$BACKEND_URL/predict/sms"

                // Accessibility-captured sender and hyperlinks come first; regex on the text fills any gaps.
                val mergedUrls = LinkedHashSet<String>(screenData.urls)
                val regexUrls = extractUrls(textToScan)
                for (i in 0 until regexUrls.length()) mergedUrls.add(regexUrls.getString(i))
                val sender = screenData.sender.ifEmpty { extractSender(textToScan) }
                val extractedSubject = screenData.lines.firstOrNull { !it.contains("@") && !it.startsWith("http") } ?: "On-Screen Email"

                val payload = JSONObject().apply {
                    put("id", "overlay_scan")
                    if (isGmail) {
                        put("subject", extractedSubject)
                        put("sender", sender)
                        put("body", textToScan)
                        put("urls", JSONArray(mergedUrls.toList()))
                    } else {
                        put("text", textToScan)
                    }
                }

                val conn = (URL(endpoint).openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    setRequestProperty("Content-Type", "application/json")
                    doOutput = true
                    connectTimeout = 45000
                    readTimeout = 45000
                    outputStream.use { it.write(payload.toString().toByteArray()) }
                }

                if (conn.responseCode == 200) {
                    val responseText = conn.inputStream.bufferedReader().use { it.readText() }
                    val jsonResponse = JSONObject(responseText)
                    val riskScore = jsonResponse.getInt("riskScore")
                    val category = jsonResponse.getString("category")
                    val reasons = jsonResponse.getJSONArray("reasons")

                    withContext(Dispatchers.Main) {
                        displayMiniReport(riskScore, category, reasons)
                    }
                } else {
                    withContext(Dispatchers.Main) {
                        Toast.makeText(applicationContext, "Server error: HTTP \${conn.responseCode}", Toast.LENGTH_SHORT).show()
                    }
                }
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    Toast.makeText(applicationContext, "Scan Failed: \${e.message}", Toast.LENGTH_LONG).show()
                }
            }
        }
    }

    private fun playTone(toneType: Int, durationMs: Int) {
        try {
            val tg = ToneGenerator(AudioManager.STREAM_NOTIFICATION, 95)
            tg.startTone(toneType, durationMs)
            Handler(mainLooper).postDelayed({ tg.release() }, (durationMs + 100).toLong())
        } catch (_: Exception) {}
    }

    @Suppress("DEPRECATION")
    private fun triggerHaptic(durationMs: Long) {
        try {
            val vibrator = getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                vibrator?.vibrate(VibrationEffect.createOneShot(durationMs, VibrationEffect.DEFAULT_AMPLITUDE))
            } else {
                vibrator?.vibrate(durationMs)
            }
        } catch (_: Exception) {}
    }

    private fun displayMiniReport(score: Int, category: String, reasons: JSONArray) {
        val (badge, badgeColor) = when {
            score >= 70 -> {
                playTone(ToneGenerator.TONE_CDMA_EMERGENCY_RINGBACK, 450)
                triggerHaptic(400)
                "HIGH RISK" to Color.parseColor("#FF2E63")
            }
            score >= 35 -> {
                playTone(ToneGenerator.TONE_PROP_BEEP2, 250)
                triggerHaptic(180)
                "SUSPICIOUS" to Color.parseColor("#F59E0B")
            }
            else -> {
                playTone(ToneGenerator.TONE_PROP_ACK, 180)
                "SAFE" to Color.parseColor("#10B981")
            }
        }

        val badgeView = TextView(this).apply {
            text = badge
            setTextColor(if (score in 35..69) Color.BLACK else Color.WHITE)
            setBackgroundColor(badgeColor)
            setTypeface(null, Typeface.BOLD)
            textSize = 14f
            setPadding(24, 8, 24, 8)
        }

        val scoreView = TextView(this).apply {
            text = "$score / 100"
            setTextColor(Color.WHITE)
            setTypeface(null, Typeface.BOLD)
            textSize = 28f
            setPadding(0, 16, 0, 0)
        }

        val categoryView = TextView(this).apply {
            text = category.uppercase()
            setTextColor(Color.parseColor("#9CA3AF"))
            textSize = 12f
        }

        val reasonViews = mutableListOf<TextView>()
        for (i in 0 until minOf(reasons.length(), 4)) {
            reasonViews.add(TextView(this).apply {
                text = "• " + reasons.getString(i)
                setTextColor(Color.parseColor("#E5E7EB"))
                textSize = 13f
                setPadding(0, 8, 0, 0)
            })
        }
        if (reasonViews.isEmpty()) {
            reasonViews.add(TextView(this).apply {
                text = "• No suspicious indicators"
                setTextColor(Color.parseColor("#E5E7EB"))
                textSize = 13f
                setPadding(0, 8, 0, 0)
            })
        }

        val closeButton = Button(this).apply {
            text = "CLOSE"
            setOnClickListener { removeResultCard() }
        }

        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#1F2937"))
            setPadding(40, 40, 40, 32)
            addView(badgeView)
            addView(scoreView)
            addView(categoryView)
            reasonViews.forEach { addView(it) }
            addView(closeButton)
        }

        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
            } else {
                WindowManager.LayoutParams.TYPE_PHONE
            },
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.CENTER
        }

        removeResultCard()
        try {
            windowManager.addView(card, params)
            resultCard = card
            scheduleAutoDismiss()
        } catch (_: Exception) {
            resultCard = null
            cancelAutoDismiss()
        }
    }

    private fun scheduleAutoDismiss(delayMs: Long = autoDismissDelayMs) {
        cancelAutoDismiss()
        val runnable = Runnable {
            removeResultCard()
        }
        dismissRunnable = runnable
        autoDismissHandler.postDelayed(runnable, delayMs)
    }

    private fun cancelAutoDismiss() {
        dismissRunnable?.let { autoDismissHandler.removeCallbacks(it) }
        dismissRunnable = null
    }

    private fun removeResultCard() {
        cancelAutoDismiss()
        resultCard?.let { card ->
            try {
                windowManager.removeView(card)
            } catch (_: Exception) {
            }
        }
        resultCard = null
    }

    override fun onDestroy() {
        super.onDestroy()
        serviceScope.cancel()
        cancelAutoDismiss()
        autoDismissHandler.removeCallbacksAndMessages(null)
        removeResultCard()
        if (::bubbleView.isInitialized) windowManager.removeView(bubbleView)
    }
}
`;
      fs.writeFileSync(path.join(javaDir, 'FloatingBubbleService.kt'), bubbleKt, 'utf8');

      const moduleKt = `package com.aishield

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod

class ShieldBridgeModule(private val reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "ShieldBridge"

    @ReactMethod
    fun checkOverlayPermission(promise: Promise) {
        try {
            val canDraw = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                Settings.canDrawOverlays(reactContext)
            } else {
                true
            }
            promise.resolve(canDraw)
        } catch (e: Exception) {
            promise.reject("ERR_CHECK_OVERLAY", e)
        }
    }

    @ReactMethod
    fun requestOverlayPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            val intent = Intent(
                Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                Uri.parse("package:" + reactContext.packageName)
            ).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            reactContext.startActivity(intent)
        }
    }

    @ReactMethod
    fun startFloatingBubble() {
        val intent = Intent(reactContext, FloatingBubbleService::class.java)
        reactContext.startService(intent)
    }

    @ReactMethod
    fun stopFloatingBubble() {
        val intent = Intent(reactContext, FloatingBubbleService::class.java)
        reactContext.stopService(intent)
    }

    @ReactMethod
    fun openAccessibilitySettings() {
        val intent = Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        reactContext.startActivity(intent)
    }

    @ReactMethod
    fun startVishingMonitor() {
        val intent = Intent(reactContext, VishingMonitorService::class.java)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            reactContext.startForegroundService(intent)
        } else {
            reactContext.startService(intent)
        }
    }

    @ReactMethod
    fun stopVishingMonitor() {
        reactContext.stopService(Intent(reactContext, VishingMonitorService::class.java))
    }
}
`;
      fs.writeFileSync(path.join(javaDir, 'ShieldBridgeModule.kt'), moduleKt, 'utf8');

      const packageKt = `package com.aishield

import com.facebook.react.ReactPackage
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.uimanager.ViewManager

class ShieldBridgePackage : ReactPackage {
    override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> {
        return listOf(ShieldBridgeModule(reactContext))
    }

    override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> {
        return emptyList()
    }
}
`;
      fs.writeFileSync(path.join(javaDir, 'ShieldBridgePackage.kt'), packageKt, 'utf8');

      const vishingKt = `package com.aishield

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.provider.Settings
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.telephony.PhoneStateListener
import android.telephony.TelephonyCallback
import android.telephony.TelephonyManager
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

class VishingMonitorService : Service() {

    companion object {
        const val CHANNEL_ID = "vishing_monitor"
        const val NOTIFICATION_ID = 4107
        // Same host as src/config.ts API_URL; keep the two in sync.
        private const val API_BASE_URL = "https://ai-shield-backend-6o9v.onrender.com"
        private const val RESTART_DELAY_MS = 400L
        private const val ERROR_RESTART_DELAY_MS = 1500L
        private const val MIN_UTTERANCE_MS = 5000L
        private const val END_SILENCE_MS = 1200L
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val serviceScope = CoroutineScope(Dispatchers.Main + Job())

    private lateinit var telephonyManager: TelephonyManager
    private lateinit var windowManager: WindowManager

    private var telephonyCallback: TelephonyCallback? = null
    private var legacyPhoneListener: PhoneStateListener? = null

    private var recognizer: SpeechRecognizer? = null
    private var inCall = false
    private var banner: View? = null

    // Android third-party apps cannot read the active call's number without extra privileges.
    private val callerNumber = "unknown"

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        telephonyManager = getSystemService(Context.TELEPHONY_SERVICE) as TelephonyManager
        windowManager = getSystemService(Context.WINDOW_SERVICE) as WindowManager
        createNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        // startForeground must run before anything else, otherwise Android kills the service.
        try {
            startInForeground()
        } catch (_: SecurityException) {
            stopSelf()
            return START_NOT_STICKY
        }

        if (!hasPermission(Manifest.permission.RECORD_AUDIO) ||
            !hasPermission(Manifest.permission.READ_PHONE_STATE)
        ) {
            stopSelf()
            return START_NOT_STICKY
        }

        registerCallStateListener()
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        unregisterCallStateListener()
        inCall = false
        mainHandler.removeCallbacksAndMessages(null)
        recognizer?.destroy()
        recognizer = null
        removeBanner()
        serviceScope.cancel()
        super.onDestroy()
    }

    private fun hasPermission(permission: String): Boolean =
        ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "Call monitoring",
            NotificationManager.IMPORTANCE_LOW
        )
        getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }

    private fun startInForeground() {
        val notification = NotificationCompat.Builder(this, CHANNEL_ID)
            .setContentTitle("AI Shield is monitoring calls")
            .setContentText("Live call scam detection is active")
            .setSmallIcon(android.R.drawable.ic_btn_speak_now)
            .setOngoing(true)
            .build()

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    // ---- Call state -------------------------------------------------------

    private fun registerCallStateListener() {
        unregisterCallStateListener()
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                val callback = object : TelephonyCallback(), TelephonyCallback.CallStateListener {
                    override fun onCallStateChanged(state: Int) {
                        handleCallState(state)
                    }
                }
                telephonyManager.registerTelephonyCallback(ContextCompat.getMainExecutor(this), callback)
                telephonyCallback = callback
            } else {
                @Suppress("DEPRECATION")
                val listener = object : PhoneStateListener() {
                    @Deprecated("Deprecated in Java")
                    override fun onCallStateChanged(state: Int, phoneNumber: String?) {
                        handleCallState(state)
                    }
                }
                @Suppress("DEPRECATION")
                telephonyManager.listen(listener, PhoneStateListener.LISTEN_CALL_STATE)
                legacyPhoneListener = listener
            }
        } catch (_: SecurityException) {
            stopSelf()
        }
    }

    @Suppress("DEPRECATION")
    private fun unregisterCallStateListener() {
        telephonyCallback?.let {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                telephonyManager.unregisterTelephonyCallback(it)
            }
        }
        telephonyCallback = null

        legacyPhoneListener?.let { telephonyManager.listen(it, PhoneStateListener.LISTEN_NONE) }
        legacyPhoneListener = null
    }

    private fun handleCallState(state: Int) {
        when (state) {
            TelephonyManager.CALL_STATE_OFFHOOK -> {
                inCall = true
                startListeningLoop()
            }
            TelephonyManager.CALL_STATE_IDLE -> {
                inCall = false
                stopListening()
                removeBanner()
            }
        }
    }

    // ---- Speech capture loop ---------------------------------------------

    private fun startListeningLoop() {
        if (recognizer == null) {
            if (!SpeechRecognizer.isRecognitionAvailable(this)) return
            recognizer = SpeechRecognizer.createSpeechRecognizer(this).apply {
                setRecognitionListener(recognitionListener)
            }
        }
        listenOnce()
    }

    private fun listenOnce() {
        if (!inCall) return
        val speechRecognizer = recognizer ?: return
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, false)
            putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, packageName)
            // Hints only: the recognizer decides where an utterance ends.
            putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_MINIMUM_LENGTH_MILLIS, MIN_UTTERANCE_MS)
            putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, END_SILENCE_MS)
        }
        speechRecognizer.startListening(intent)
    }

    private fun restartListening(delayMs: Long) {
        mainHandler.removeCallbacksAndMessages(null)
        mainHandler.postDelayed({ listenOnce() }, delayMs)
    }

    private fun stopListening() {
        mainHandler.removeCallbacksAndMessages(null)
        recognizer?.cancel()
    }

    private val recognitionListener = object : RecognitionListener {
        override fun onResults(results: Bundle?) {
            val transcript = results
                ?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                ?.firstOrNull()
                ?.trim()
                .orEmpty()
            if (transcript.isNotEmpty()) analyzeTranscript(transcript)
            restartListening(RESTART_DELAY_MS)
        }

        override fun onError(error: Int) {
            if (error == SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS) {
                stopSelf()
                return
            }
            val delay = when (error) {
                SpeechRecognizer.ERROR_NO_MATCH,
                SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> RESTART_DELAY_MS
                else -> ERROR_RESTART_DELAY_MS
            }
            restartListening(delay)
        }

        override fun onReadyForSpeech(params: Bundle?) {}
        override fun onBeginningOfSpeech() {}
        override fun onRmsChanged(rmsdB: Float) {}
        override fun onBufferReceived(buffer: ByteArray?) {}
        override fun onEndOfSpeech() {}
        override fun onPartialResults(partialResults: Bundle?) {}
        override fun onEvent(eventType: Int, params: Bundle?) {}
    }

    // ---- Backend audit ---------------------------------------------------

    private fun analyzeTranscript(transcript: String) {
        serviceScope.launch(Dispatchers.IO) {
            try {
                val payload = JSONObject().apply {
                    put("transcript", transcript)
                    put("callerNumber", callerNumber)
                }

                val conn = (URL("$API_BASE_URL/predict/vishing").openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    setRequestProperty("Content-Type", "application/json")
                    doOutput = true
                    connectTimeout = 45000
                    readTimeout = 45000
                    outputStream.use { it.write(payload.toString().toByteArray(Charsets.UTF_8)) }
                }

                try {
                    if (conn.responseCode != 200) return@launch
                    val body = conn.inputStream.bufferedReader().use { it.readText() }
                    val json = JSONObject(body)
                    val score = json.optInt("riskScore", 0)
                    val level = json.optString("riskLevel", "LOW")
                    val reasonsArray = json.optJSONArray("reasons")
                    val reasons = mutableListOf<String>()
                    if (reasonsArray != null) {
                        for (i in 0 until reasonsArray.length()) {
                            reasons.add(reasonsArray.optString(i))
                        }
                    }

                    if ((level == "HIGH" || level == "MEDIUM") && inCall) {
                        withContext(Dispatchers.Main) {
                            showBanner(score, level, reasons)
                        }
                    }
                } finally {
                    conn.disconnect()
                }
            } catch (_: Exception) {
                // A failed chunk is skipped; the loop keeps listening.
            }
        }
    }

    // ---- Overlay banner --------------------------------------------------

    @Suppress("DEPRECATION")
    private fun showBanner(score: Int, level: String, reasons: List<String>) {
        if (!Settings.canDrawOverlays(this)) return
        removeBanner()

        val isHigh = level == "HIGH"
        val background = if (isHigh) Color.parseColor("#FF2E63") else Color.parseColor("#F59E0B")
        val foreground = if (isHigh) Color.WHITE else Color.BLACK

        val title = TextView(this).apply {
            text = "LIVE CALL SCAM ALERT ($score/100)"
            setTextColor(foreground)
            textSize = 18f
            setTypeface(typeface, Typeface.BOLD)
        }

        val reasonViews = reasons.take(2).map { reason ->
            TextView(this).apply {
                text = "- $reason"
                setTextColor(foreground)
                textSize = 14f
            }
        }

        val dismiss = Button(this).apply {
            text = "DISMISS"
            setOnClickListener { removeBanner() }
        }

        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(background)
            setPadding(32, 48, 32, 32)
            addView(title)
            reasonViews.forEach { addView(it) }
            addView(dismiss)
        }

        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
        } else {
            WindowManager.LayoutParams.TYPE_PHONE
        }

        val params = WindowManager.LayoutParams(
            WindowManager.LayoutParams.MATCH_PARENT,
            WindowManager.LayoutParams.WRAP_CONTENT,
            type,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
            PixelFormat.TRANSLUCENT
        ).apply {
            gravity = Gravity.TOP
        }

        try {
            windowManager.addView(container, params)
            banner = container
        } catch (_: Exception) {
            banner = null
        }
    }

    private fun removeBanner() {
        banner?.let { view ->
            try {
                windowManager.removeView(view)
            } catch (_: Exception) {
            }
        }
        banner = null
    }
}
`;
      fs.writeFileSync(path.join(javaDir, 'VishingMonitorService.kt'), vishingKt, 'utf8');

      return config;
    },
  ]);

  config = withAndroidManifest(config, (config) => {
    const manifest = config.modResults.manifest;
    const app = manifest.application[0];

    manifest['uses-permission'] = manifest['uses-permission'] || [];
    const perms = [
      'android.permission.SYSTEM_ALERT_WINDOW',
      'android.permission.INTERNET',
      'android.permission.VIBRATE',
      'android.permission.RECORD_AUDIO',
      'android.permission.READ_PHONE_STATE',
      'android.permission.FOREGROUND_SERVICE_MICROPHONE',
    ];
    perms.forEach((perm) => {
      if (!manifest['uses-permission'].some((p) => p.$['android:name'] === perm)) {
        manifest['uses-permission'].push({ $: { 'android:name': perm } });
      }
    });

    app.service = app.service || [];
    if (!app.service.some((s) => s.$['android:name'] === 'com.aishield.FloatingBubbleService')) {
      app.service.push({
        $: { 'android:name': 'com.aishield.FloatingBubbleService', 'android:exported': 'false' },
      });
    }

    if (!app.service.some((s) => s.$['android:name'] === 'com.aishield.VishingMonitorService')) {
      app.service.push({
        $: {
          'android:name': 'com.aishield.VishingMonitorService',
          'android:enabled': 'true',
          'android:exported': 'false',
          'android:foregroundServiceType': 'microphone',
        },
      });
    }

    if (!app.service.some((s) => s.$['android:name'] === 'com.aishield.ShieldAccessibilityService')) {
      app.service.push({
        $: {
          'android:name': 'com.aishield.ShieldAccessibilityService',
          'android:permission': 'android.permission.BIND_ACCESSIBILITY_SERVICE',
          'android:exported': 'true',
        },
        'intent-filter': [
          {
            action: [{ $: { 'android:name': 'android.accessibilityservice.AccessibilityService' } }],
          },
        ],
        'meta-data': [
          {
            $: {
              'android:name': 'android.accessibilityservice',
              'android:resource': '@xml/accessibility_service_config',
            },
          },
        ],
      });
    }

    return config;
  });

  return config;
};
```[cite: 6, 7]

Dono files update karke APK build kar lo—ab result card 5 seconds baad apne aap dismiss ho jayega, aur agar pehle hi `CLOSE` daba diya ya naya scan aaya toh timer clean tarike se reset/cancel ho jayega[cite: 6, 7].