package com.aishield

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
            "(?:https?://)?(?:www\\.)?(?:\\d{1,3}(?:\\.\\d{1,3}){3}|bit\\.ly|tinyurl\\.com|t\\.co|goo\\.gl|is\\.gd|cutt\\.ly|ow\\.ly|[a-zA-Z0-9-]+\\.(?:com|in|xyz|top|click|tk|ml|ga|cf|gq|work|zip|net|org|co\\.in))(?:/[^\\s\"'>)]*)?",
            RegexOption.IGNORE_CASE
        )
        val urls = JSONArray()
        urlRegex.findAll(text).map { it.value }.distinct().forEach { urls.put(it) }
        return urls
    }

    private fun extractSender(text: String): String {
        val emailRegex = Regex("[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}")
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
                val isGmail = screenData.packageName == ShieldAccessibilityService.GMAIL_PACKAGE
                val endpoint = if (isGmail) "$BACKEND_URL/predict/email" else "$BACKEND_URL/predict/sms"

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
                        Toast.makeText(applicationContext, "Server error: HTTP ${conn.responseCode}", Toast.LENGTH_SHORT).show()
                    }
                }
            } catch (e: Exception) {
                withContext(Dispatchers.Main) {
                    Toast.makeText(applicationContext, "Scan Failed: ${e.message}", Toast.LENGTH_LONG).show()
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