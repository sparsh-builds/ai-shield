import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Clipboard,
  Linking,
  NativeModules,
  PermissionsAndroid,
  Platform,
  SafeAreaView,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as DocumentPicker from 'expo-document-picker';

const { ShieldBridge } = NativeModules;
const BACKEND_URL = 'https://ai-shield-backend-6o9v.onrender.com';

const STORAGE_KEYS = {
  HISTORY: '@aishield_audit_history_v1',
  GUARDIAN_PHONE: '@aishield_guardian_phone_v1',
};

type ScanMode = 'email' | 'sms' | 'voice';

interface ThreatUrl {
  url: string;
  hostname: string;
  riskScore: number;
  threatLevel: string;
  indicators: string[];
}

interface AuditResult {
  riskScore: number;
  riskLevel: 'HIGH' | 'MEDIUM' | 'LOW';
  category: string;
  mlProbability: number;
  reasons: string[];
  sortedThreatUrls: ThreatUrl[];
  modelVersion?: string;
}

interface HistoryItem {
  id: string;
  mode: ScanMode;
  preview: string;
  score: number;
  category: string;
  time: string;
}

interface EntityVerification {
  entity: string;
  domain: string;
  scamType: string;
  verdict: string;
  scamMentionsCount: number;
  webEvidence: Array<{ title: string; snippet: string; url: string }>;
  advice: string[];
}

const PRESETS: Array<{
  label: string;
  mode: ScanMode;
  sender: string;
  subject: string;
  text: string;
}> = [
  {
    label: 'Phishing',
    mode: 'email',
    sender: 'HDFC Security <alert@hdfc-update.xyz>',
    subject: 'Urgent: Account Suspended - KYC Required',
    text: 'Immediate action required. Your account is blocked. Verify PAN via http://192.168.1.1/login',
  },
  {
    label: 'Smishing',
    mode: 'sms',
    sender: '',
    subject: '',
    text: 'Dear Customer, your KYC has expired! Update immediately at bit.ly/kyc-verify or SIM will be blocked.',
  },
  {
    label: 'Vishing',
    mode: 'voice',
    sender: '+91-98110XXXXX',
    subject: '',
    text: 'Hello sir, I am calling from TRAI and Mumbai Cyber Crime branch. Your Aadhaar number is linked to an illegal parcel. Stay on call for digital arrest verification and share your OTP.',
  },
  {
    label: 'Safe',
    mode: 'email',
    sender: 'IIT Bombay Techfest <team@techfest.org>',
    subject: 'Weekend Workshop Schedule',
    text: 'Quick update from the Techfest team; we have uploaded the weekend workshop schedule on ca.techfest.org.',
  },
];

export default function App() {
  const [bubbleActive, setBubbleActive] = useState(false);
  const [vishingActive, setVishingActive] = useState(false);
  const [serverOnline, setServerOnline] = useState<boolean | null>(null);
  const [loading, setLoading] = useState(false);
  const [audioLoading, setAudioLoading] = useState(false);
  const [entityLoading, setEntityLoading] = useState(false);

  const [scanMode, setScanMode] = useState<ScanMode>(PRESETS[0].mode);
  const [sender, setSender] = useState(PRESETS[0].sender);
  const [subject, setSubject] = useState(PRESETS[0].subject);
  const [bodyText, setBodyText] = useState(PRESETS[0].text);
  const [guardianPhone, setGuardianPhone] = useState('');
  const [result, setResult] = useState<AuditResult | null>(null);
  const [entityInfo, setEntityInfo] = useState<EntityVerification | null>(null);
  const [history, setHistory] = useState<HistoryItem[]>([]);

  useEffect(() => {
    loadPersistedState();
    checkServerHealth();
    runAudit(PRESETS[0].mode, PRESETS[0].sender, PRESETS[0].subject, PRESETS[0].text, false);
  }, []);

  const loadPersistedState = async () => {
    try {
      const [savedHistory, savedGuardian] = await Promise.all([
        AsyncStorage.getItem(STORAGE_KEYS.HISTORY),
        AsyncStorage.getItem(STORAGE_KEYS.GUARDIAN_PHONE),
      ]);
      if (savedHistory) {
        const parsed = JSON.parse(savedHistory);
        if (Array.isArray(parsed)) setHistory(parsed);
      }
      if (savedGuardian) {
        setGuardianPhone(savedGuardian);
      }
    } catch {
      // Ignore storage read errors in restricted environments
    }
  };

  const handleGuardianChange = async (val: string) => {
    setGuardianPhone(val);
    try {
      await AsyncStorage.setItem(STORAGE_KEYS.GUARDIAN_PHONE, val);
    } catch {
      // Ignore storage write errors
    }
  };

  const persistHistory = async (items: HistoryItem[]) => {
    setHistory(items);
    try {
      await AsyncStorage.setItem(STORAGE_KEYS.HISTORY, JSON.stringify(items));
    } catch {
      // Ignore storage write errors
    }
  };

  const checkServerHealth = async () => {
    try {
      const res = await fetch(`${BACKEND_URL}/health`);
      setServerOnline(res.ok);
    } catch {
      setServerOnline(false);
    }
  };

  const toggleFloatingBubble = async () => {
    if (!ShieldBridge) {
      Alert.alert('Native Bridge Error', 'ShieldBridge native module is not linked.');
      return;
    }

    if (bubbleActive) {
      ShieldBridge.stopFloatingBubble?.();
      setBubbleActive(false);
      return;
    }

    const hasPermission = await ShieldBridge.checkOverlayPermission();
    if (!hasPermission) {
      Alert.alert(
        'Overlay Permission Required',
        'Enable "Display over other apps" for AI Shield, then tap Enable Bubble again.',
        [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Open Settings', onPress: () => ShieldBridge.requestOverlayPermission() },
        ]
      );
      return;
    }

    ShieldBridge.startFloatingBubble?.();
    setBubbleActive(true);
  };

  const toggleVishingGuard = async () => {
    if (!ShieldBridge) {
      Alert.alert('Native Bridge Error', 'ShieldBridge native module is not linked.');
      return;
    }

    if (vishingActive) {
      ShieldBridge.stopVishingMonitor?.();
      setVishingActive(false);
      return;
    }

    if (Platform.OS === 'android') {
      const perms = await PermissionsAndroid.requestMultiple([
        PermissionsAndroid.PERMISSIONS.RECORD_AUDIO,
        PermissionsAndroid.PERMISSIONS.READ_PHONE_STATE,
      ]);
      const micGranted =
        perms[PermissionsAndroid.PERMISSIONS.RECORD_AUDIO] === PermissionsAndroid.RESULTS.GRANTED;
      const phoneGranted =
        perms[PermissionsAndroid.PERMISSIONS.READ_PHONE_STATE] === PermissionsAndroid.RESULTS.GRANTED;

      if (!micGranted || !phoneGranted) {
        Alert.alert(
          'Permissions Required',
          'Microphone and Phone State permissions are needed for live call vishing monitoring.'
        );
        return;
      }
    }

    const hasOverlay = await ShieldBridge.checkOverlayPermission();
    if (!hasOverlay) {
      Alert.alert(
        'Overlay Permission Required',
        'Enable "Display over other apps" so live call scam alerts can appear on screen.',
        [
          { text: 'Cancel', style: 'cancel' },
          { text: 'Open Settings', onPress: () => ShieldBridge.requestOverlayPermission() },
        ]
      );
      return;
    }

    ShieldBridge.startVishingMonitor?.();
    setVishingActive(true);
  };

  const openAccessibility = () => {
    if (!ShieldBridge) return;
    Alert.alert(
      'Enable Screen Reader Service',
      'Go to Downloaded Apps -> AI Shield -> Turn ON Accessibility Service to allow live Gmail & SMS scanning.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Open Accessibility', onPress: () => ShieldBridge.openAccessibilitySettings() },
      ]
    );
  };

  const applyPreset = (preset: (typeof PRESETS)[number]) => {
    setScanMode(preset.mode);
    setSender(preset.sender);
    setSubject(preset.subject);
    setBodyText(preset.text);
    setEntityInfo(null);
    runAudit(preset.mode, preset.sender, preset.subject, preset.text, true);
  };

  const recordAuditHistory = (mode: ScanMode, textValue: string, score: number, category: string) => {
    const nextEntry: HistoryItem = {
      id: `${Date.now()}`,
      mode,
      preview: textValue.trim().slice(0, 50) + (textValue.trim().length > 50 ? '...' : ''),
      score,
      category,
      time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
    };
    setHistory((prev) => {
      const updated = [nextEntry, ...prev.slice(0, 14)];
      persistHistory(updated);
      return updated;
    });
  };

  const runAudit = async (
    mode: ScanMode = scanMode,
    customSender: string = sender,
    customSubject: string = subject,
    customBody: string = bodyText,
    recordHistory: boolean = true
  ) => {
    if (!customBody.trim()) {
      Alert.alert('Empty Input', 'Enter email, SMS, or call transcript text to analyze.');
      return;
    }

    setLoading(true);
    try {
      let endpoint = `${BACKEND_URL}/predict/sms`;
      let payload: Record<string, any> = { id: 'manual_sms', text: customBody };

      if (mode === 'email') {
        endpoint = `${BACKEND_URL}/predict/email`;
        payload = {
          id: 'manual_audit',
          sender: customSender,
          subject: customSubject,
          body: customBody,
        };
      } else if (mode === 'voice') {
        endpoint = `${BACKEND_URL}/predict/vishing`;
        payload = {
          id: 'manual_call',
          transcript: customBody,
          callerNumber: customSender.trim() || 'unknown',
        };
      }

      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const data: AuditResult = await response.json();
      setResult(data);
      setServerOnline(true);

      if (recordHistory) {
        recordAuditHistory(mode, customBody, data.riskScore, data.category);
      }
    } catch (err: any) {
      Alert.alert('Engine Connection Error', err?.message || 'Unable to reach AI Shield ML Engine.');
    } finally {
      setLoading(false);
    }
  };

  const handleUploadVoiceAudio = async () => {
    const picked = await DocumentPicker.getDocumentAsync({
      type: ['audio/*'],
      copyToCacheDirectory: true,
    });

    if (picked.canceled || !picked.assets?.length) return;

    const asset = picked.assets[0];
    setAudioLoading(true);
    try {
      const normalizedUri =
        Platform.OS === 'android' && !asset.uri.startsWith('file://')
          ? `file://${asset.uri}`
          : asset.uri;

      const formData = new FormData();
      formData.append('callerNumber', sender.trim() || 'unknown');
      formData.append('file', {
        uri: normalizedUri,
        name: asset.name || 'call_recording.m4a',
        type: asset.mimeType || 'audio/mp4',
      } as any);

      const data: any = await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `${BACKEND_URL}/predict/vishing/audio`);
        xhr.timeout = 60000;
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            try {
              resolve(JSON.parse(xhr.responseText));
            } catch {
              reject(new Error('Invalid JSON response from server'));
            }
          } else {
            reject(new Error(`HTTP ${xhr.status}: ${xhr.responseText || 'Upload failed'}`));
          }
        };
        xhr.onerror = () => reject(new Error('Network error while uploading audio'));
        xhr.ontimeout = () => reject(new Error('Audio upload timed out (60s)'));
        xhr.send(formData);
      });

      const transcriptText = data.transcript || bodyText;
      if (data.transcript) setBodyText(data.transcript);
      setResult(data);
      setServerOnline(true);
      recordAuditHistory('voice', transcriptText, data.riskScore, data.category);
    } catch (err: any) {
      Alert.alert('Audio Audit Error', err?.message || 'Unable to process voice recording.');
    } finally {
      setAudioLoading(false);
    }
  };

  const handleVerifyEntity = async () => {
    if (!bodyText.trim()) {
      Alert.alert('Empty Input', 'Enter message, firm name, or call transcript to verify.');
      return;
    }

    setEntityLoading(true);
    try {
      const firstUrl = result?.sortedThreatUrls?.[0]?.url || '';
      const response = await fetch(`${BACKEND_URL}/verify/entity`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: bodyText,
          sender,
          url: firstUrl,
        }),
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const info: EntityVerification = await response.json();
      setEntityInfo(info);
    } catch (err: any) {
      Alert.alert('Entity Verification Error', err?.message || 'Unable to verify entity on web.');
    } finally {
      setEntityLoading(false);
    }
  };

  const reportScam = (data: AuditResult) => {
    const summary = `AI Shield Alert | Mode: ${scanMode.toUpperCase()} | Risk: ${data.riskScore}/100 (${data.category}) | Reasons: ${data.reasons.join('; ')} | Text: ${bodyText.trim()}`;
    Clipboard.setString(summary);
    Alert.alert(
      'Threat Summary Copied',
      'Details copied to clipboard. Call 1930 or open Sanchar Saathi Chakshu to report.',
      [
        { text: 'Call 1930', onPress: () => Linking.openURL('tel:1930') },
        { text: 'Open Chakshu', onPress: () => Linking.openURL('https://sancharsaathi.gov.in/sfc/') },
        { text: 'Cancel', style: 'cancel' },
      ]
    );
  };

  const sendGuardianSms = (data: AuditResult) => {
    if (!guardianPhone.trim()) {
      Alert.alert('Guardian Number Missing', 'Enter a trusted family contact number first.');
      return;
    }
    const msg = encodeURIComponent(
      `[AI SHIELD ALERT] High-risk ${scanMode.toUpperCase()} scam (${data.riskScore}/100, ${data.category}) detected. Reason: ${data.reasons[0] || 'Suspicious message/call'}`
    );
    Linking.openURL(`sms:${guardianPhone.trim()}?body=${msg}`);
  };

  const getScoreColor = (score: number) => {
    if (score >= 70) return '#FF2A6D';
    if (score >= 35) return '#FFB800';
    return '#00F5A0';
  };

  const scoreColor = result ? getScoreColor(result.riskScore) : '#05D9E8';

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar barStyle="light-content" backgroundColor="#0A0E17" />
      <ScrollView contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
        {/* Header */}
        <View style={styles.header}>
          <View>
            <Text style={styles.brandTitle}>AI SHIELD</Text>
            <Text style={styles.brandSub}>Real-Time Phishing, Smishing & Vishing Defense</Text>
          </View>
          <View style={styles.statusGroup}>
            <View style={[styles.badge, { borderColor: serverOnline ? '#00F5A0' : '#FFB800' }]}>
              <Text style={[styles.badgeText, { color: serverOnline ? '#00F5A0' : '#FFB800' }]}>
                {serverOnline ? 'ML ONLINE' : 'WAKING'}
              </Text>
            </View>
            {bubbleActive && (
              <View style={[styles.badge, { borderColor: '#05D9E8', marginTop: 4 }]}>
                <Text style={[styles.badgeText, { color: '#05D9E8' }]}>BUBBLE ON</Text>
              </View>
            )}
            {vishingActive && (
              <View style={[styles.badge, { borderColor: '#00F5A0', marginTop: 4 }]}>
                <Text style={[styles.badgeText, { color: '#00F5A0' }]}>VOICE GUARD ON</Text>
              </View>
            )}
          </View>
        </View>

        {/* Live Overlay & Call Guard Card */}
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>ON-SCREEN & LIVE CALL PROTECTION</Text>
          <Text style={styles.helperText}>
            Scan Gmail, SMS, WhatsApp & Telegram on-screen, or enable live call vishing monitoring for OTP and digital arrest threats.
          </Text>

          <TouchableOpacity
            style={[styles.primaryBtn, { backgroundColor: bubbleActive ? '#FF2A6D' : '#05D9E8' }]}
            onPress={toggleFloatingBubble}
          >
            <Text style={[styles.primaryBtnText, { color: bubbleActive ? '#FFFFFF' : '#0A0E17' }]}>
              {bubbleActive ? 'DISABLE FLOATING BUBBLE' : 'ENABLE FLOATING BUBBLE'}
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={[
              styles.secondaryBtn,
              vishingActive && { borderColor: '#00F5A0', backgroundColor: '#062E24' },
            ]}
            onPress={toggleVishingGuard}
          >
            <Text style={[styles.secondaryBtnText, vishingActive && { color: '#00F5A0' }]}>
              {vishingActive ? 'STOP LIVE CALL VISHING GUARD' : 'ENABLE LIVE CALL VISHING GUARD'}
            </Text>
          </TouchableOpacity>

          <TouchableOpacity style={[styles.secondaryBtn, { marginTop: 8 }]} onPress={openAccessibility}>
            <Text style={styles.secondaryBtnText}>CONFIGURE ACCESSIBILITY SERVICE</Text>
          </TouchableOpacity>

          <TextInput
            style={[styles.input, { marginTop: 10, marginBottom: 0 }]}
            placeholder="Trusted Family Guardian Number (optional, e.g. +9198...)"
            placeholderTextColor="#64748B"
            keyboardType="phone-pad"
            value={guardianPhone}
            onChangeText={handleGuardianChange}
          />
        </View>

        {/* Risk Meter */}
        <View style={styles.gaugeCard}>
          <View style={[styles.scoreRing, { borderColor: scoreColor }]}>
            {loading || audioLoading ? (
              <ActivityIndicator size="large" color="#05D9E8" />
            ) : (
              <>
                <Text style={[styles.scoreNumber, { color: scoreColor }]}>
                  {result ? result.riskScore : '--'}
                </Text>
                <Text style={styles.scoreMax}>/ 100</Text>
                <Text style={[styles.riskTier, { color: scoreColor }]}>
                  {result ? result.category : 'READY'}
                </Text>
              </>
            )}
          </View>

          {result && (
            <Text style={styles.metaLine}>
              ML Confidence: {(result.mlProbability * 100).toFixed(1)}% • Engine: {result.modelVersion || 'v4.2.0'}
            </Text>
          )}
        </View>

        {/* Reasons, Web Entity Check & Threat Breakdown */}
        {result && (
          <View style={styles.card}>
            <Text style={styles.sectionTitle}>THREAT INTELLIGENCE REPORT</Text>
            {result.reasons.map((reason, idx) => (
              <View key={idx} style={styles.reasonRow}>
                <Text style={[styles.bullet, { color: scoreColor }]}>◆</Text>
                <Text style={styles.reasonText}>{reason}</Text>
              </View>
            ))}

            {result.sortedThreatUrls && result.sortedThreatUrls.length > 0 && (
              <View style={styles.urlBox}>
                <Text style={styles.urlHeader}>EXTRACTED URL ANALYSIS ({result.sortedThreatUrls.length})</Text>
                {result.sortedThreatUrls.map((u, idx) => (
                  <View key={idx} style={styles.urlItem}>
                    <Text style={styles.urlText} numberOfLines={1}>
                      {u.url}
                    </Text>
                    <Text style={[styles.urlBadge, { color: getScoreColor(u.riskScore) }]}>
                      {u.threatLevel} ({u.riskScore}/100)
                    </Text>
                  </View>
                ))}
              </View>
            )}

            <TouchableOpacity
              style={[styles.secondaryBtn, { marginTop: 12 }]}
              onPress={handleVerifyEntity}
              disabled={entityLoading}
            >
              {entityLoading ? (
                <ActivityIndicator size="small" color="#05D9E8" />
              ) : (
                <Text style={styles.secondaryBtnText}>VERIFY FIRM & SCAM TYPE ON WEB</Text>
              )}
            </TouchableOpacity>

            {entityInfo && (
              <View style={styles.urlBox}>
                <Text style={styles.urlHeader}>
                  WEB ENTITY CHECK • {entityInfo.entity.toUpperCase()} ({entityInfo.verdict})
                </Text>
                <Text style={styles.reasonText}>Scam Pattern: {entityInfo.scamType}</Text>
                {entityInfo.domain ? (
                  <Text style={styles.metaLine}>Domain: {entityInfo.domain}</Text>
                ) : null}
                {entityInfo.advice.map((tip, i) => (
                  <Text key={i} style={[styles.reasonText, { marginTop: 6 }]}>
                    • {tip}
                  </Text>
                ))}
                {entityInfo.webEvidence.map((ev, i) => (
                  <View
                    key={i}
                    style={[styles.urlItem, { flexDirection: 'column', alignItems: 'flex-start', marginTop: 6 }]}
                  >
                    <Text style={styles.historyMeta}>{ev.title}</Text>
                    <Text style={styles.historyPreview}>{ev.snippet}</Text>
                  </View>
                ))}
              </View>
            )}

            {result.riskLevel === 'HIGH' && (
              <View style={{ marginTop: 12 }}>
                <TouchableOpacity style={styles.alertActionBtn} onPress={() => reportScam(result)}>
                  <Text style={styles.alertActionText}>REPORT SCAM (1930 / CHAKSHU)</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={[styles.secondaryBtn, { marginTop: 8 }]}
                  onPress={() => sendGuardianSms(result)}
                >
                  <Text style={styles.secondaryBtnText}>ALERT FAMILY GUARDIAN VIA SMS</Text>
                </TouchableOpacity>
              </View>
            )}
          </View>
        )}

        {/* Interactive Demo Sandbox */}
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>INTERACTIVE SANDBOX & PRESETS</Text>

          <View style={styles.presetRow}>
            {PRESETS.map((p) => (
              <TouchableOpacity key={p.label} style={styles.presetChip} onPress={() => applyPreset(p)}>
                <Text style={styles.presetText}>{p.label}</Text>
              </TouchableOpacity>
            ))}
          </View>

          <View style={styles.modeRow}>
            {(['email', 'sms', 'voice'] as ScanMode[]).map((m) => (
              <TouchableOpacity
                key={m}
                style={[styles.modeBtn, scanMode === m && styles.modeBtnActive]}
                onPress={() => setScanMode(m)}
              >
                <Text style={[styles.modeText, scanMode === m && styles.modeTextActive]}>
                  {m.toUpperCase()} MODE
                </Text>
              </TouchableOpacity>
            ))}
          </View>

          {scanMode === 'voice' && (
            <TouchableOpacity
              style={[styles.secondaryBtn, { marginBottom: 10, borderColor: '#05D9E8' }]}
              onPress={handleUploadVoiceAudio}
              disabled={audioLoading}
            >
              {audioLoading ? (
                <ActivityIndicator size="small" color="#05D9E8" />
              ) : (
                <Text style={[styles.secondaryBtnText, { color: '#05D9E8' }]}>
                  UPLOAD CALL RECORDING (.MP3 / .WAV / .M4A)
                </Text>
              )}
            </TouchableOpacity>
          )}

          {(scanMode === 'email' || scanMode === 'voice') && (
            <TextInput
              style={styles.input}
              placeholder={
                scanMode === 'email' ? 'Sender (e.g. alert@hdfc-update.xyz)' : 'Caller Number (e.g. +91-98...)'
              }
              placeholderTextColor="#64748B"
              value={sender}
              onChangeText={setSender}
            />
          )}

          {scanMode === 'email' && (
            <TextInput
              style={styles.input}
              placeholder="Subject"
              placeholderTextColor="#64748B"
              value={subject}
              onChangeText={setSubject}
            />
          )}

          <TextInput
            style={[styles.input, styles.textArea]}
            placeholder={
              scanMode === 'voice'
                ? 'Paste call transcript here or upload audio recording...'
                : 'Paste suspicious email, SMS, or chat text here...'
            }
            placeholderTextColor="#64748B"
            multiline
            value={bodyText}
            onChangeText={setBodyText}
          />

          <TouchableOpacity style={styles.auditBtn} onPress={() => runAudit()}>
            <Text style={styles.auditBtnText}>RUN DEEP THREAT AUDIT</Text>
          </TouchableOpacity>
        </View>

        {/* Recent Audit History */}
        {history.length > 0 && (
          <View style={styles.card}>
            <Text style={styles.sectionTitle}>RECENT AUDITS ({history.length})</Text>
            {history.map((item) => (
              <View key={item.id} style={styles.historyRow}>
                <View style={{ flex: 1, marginRight: 8 }}>
                  <Text style={styles.historyMeta}>
                    {item.mode.toUpperCase()} • {item.time}
                  </Text>
                  <Text style={styles.historyPreview} numberOfLines={1}>
                    {item.preview}
                  </Text>
                </View>
                <Text style={[styles.historyScore, { color: getScoreColor(item.score) }]}>
                  {item.score}/100
                </Text>
              </View>
            ))}
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0A0E17' },
  scrollContent: { padding: 18, paddingBottom: 40 },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: 18,
  },
  brandTitle: { fontSize: 24, fontWeight: '800', color: '#05D9E8', letterSpacing: 1.5 },
  brandSub: { fontSize: 12, color: '#94A3B8', marginTop: 2 },
  statusGroup: { alignItems: 'flex-end' },
  badge: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 3,
    borderRadius: 6,
    backgroundColor: '#111827',
  },
  badgeText: { fontSize: 10, fontWeight: '700', letterSpacing: 0.8 },
  card: {
    backgroundColor: '#111827',
    borderRadius: 14,
    padding: 16,
    marginBottom: 16,
    borderWidth: 1,
    borderColor: '#1E293B',
  },
  sectionTitle: {
    fontSize: 12,
    fontWeight: '700',
    color: '#05D9E8',
    letterSpacing: 1,
    marginBottom: 8,
  },
  helperText: { fontSize: 13, color: '#CBD5E1', lineHeight: 19, marginBottom: 14 },
  primaryBtn: {
    paddingVertical: 13,
    borderRadius: 10,
    alignItems: 'center',
    marginBottom: 10,
  },
  primaryBtnText: { fontSize: 13, fontWeight: '800', letterSpacing: 0.8 },
  secondaryBtn: {
    paddingVertical: 11,
    borderRadius: 10,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#334155',
  },
  secondaryBtnText: { color: '#E2E8F0', fontSize: 12, fontWeight: '700', letterSpacing: 0.6 },
  alertActionBtn: {
    backgroundColor: '#FF2A6D',
    paddingVertical: 11,
    borderRadius: 10,
    alignItems: 'center',
  },
  alertActionText: { color: '#FFFFFF', fontSize: 12, fontWeight: '800', letterSpacing: 0.6 },
  gaugeCard: { alignItems: 'center', marginVertical: 10 },
  scoreRing: {
    width: 164,
    height: 164,
    borderRadius: 82,
    borderWidth: 5,
    justifyContent: 'center',
    alignItems: 'center',
    backgroundColor: '#111827',
  },
  scoreNumber: { fontSize: 48, fontWeight: '900' },
  scoreMax: { fontSize: 13, color: '#64748B', marginTop: -4 },
  riskTier: { fontSize: 13, fontWeight: '800', letterSpacing: 1.2, marginTop: 4 },
  metaLine: { fontSize: 11, color: '#94A3B8', marginTop: 10 },
  reasonRow: { flexDirection: 'row', alignItems: 'flex-start', marginBottom: 8 },
  bullet: { fontSize: 12, marginRight: 8, marginTop: 2 },
  reasonText: { flex: 1, fontSize: 13, color: '#F1F5F9', lineHeight: 19 },
  urlBox: {
    marginTop: 10,
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: '#1E293B',
  },
  urlHeader: { fontSize: 11, fontWeight: '700', color: '#94A3B8', marginBottom: 6 },
  urlItem: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: '#0A0E17',
    padding: 8,
    borderRadius: 8,
    marginBottom: 6,
  },
  urlText: { flex: 1, fontSize: 12, color: '#CBD5E1', marginRight: 8 },
  urlBadge: { fontSize: 11, fontWeight: '700' },
  presetRow: { flexDirection: 'row', flexWrap: 'wrap', marginBottom: 12 },
  presetChip: {
    backgroundColor: '#1E293B',
    paddingVertical: 8,
    paddingHorizontal: 10,
    borderRadius: 8,
    alignItems: 'center',
    marginRight: 6,
    marginBottom: 6,
  },
  presetText: { color: '#38BDF8', fontSize: 11, fontWeight: '700' },
  modeRow: { flexDirection: 'row', marginBottom: 10 },
  modeBtn: {
    flex: 1,
    paddingVertical: 8,
    alignItems: 'center',
    borderBottomWidth: 2,
    borderBottomColor: '#1E293B',
  },
  modeBtnActive: { borderBottomColor: '#05D9E8' },
  modeText: { color: '#64748B', fontSize: 12, fontWeight: '700' },
  modeTextActive: { color: '#05D9E8' },
  input: {
    backgroundColor: '#0A0E17',
    borderWidth: 1,
    borderColor: '#1E293B',
    borderRadius: 8,
    padding: 10,
    color: '#F8FAFC',
    fontSize: 13,
    marginBottom: 10,
  },
  textArea: { height: 80, textAlignVertical: 'top' },
  auditBtn: {
    borderWidth: 1,
    borderColor: '#05D9E8',
    paddingVertical: 12,
    borderRadius: 10,
    alignItems: 'center',
    marginTop: 2,
  },
  auditBtnText: { color: '#05D9E8', fontSize: 13, fontWeight: '800', letterSpacing: 0.8 },
  historyRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 8,
    borderBottomWidth: 1,
    borderBottomColor: '#1E293B',
  },
  historyMeta: { color: '#64748B', fontSize: 10, fontWeight: '700' },
  historyPreview: { color: '#E2E8F0', fontSize: 12, marginTop: 2 },
  historyScore: { fontSize: 12, fontWeight: '800' },
});