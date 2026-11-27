package com.aishield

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
