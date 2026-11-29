import * as DocumentPicker from 'expo-document-picker';

export interface EntityVerificationResult {
  entity: string;
  domain: string;
  scamType: string;
  verdict: 'WEB_PRESENCE_FOUND' | 'CAUTION' | 'HIGH_SCAM_MENTIONS';
  scamMentionsCount: number;
  webEvidence: Array<{ title: string; snippet: string; url: string }>;
  verificationGuidance: string[];
}

export async function pickAndUploadVoiceRecording(
  backendUrl: string,
  callerNumber = 'unknown'
) {
  const picked = await DocumentPicker.getDocumentAsync({
    type: ['audio/*'],
    copyToCacheDirectory: true,
  });

  if (picked.canceled || !picked.assets?.length) {
    return null;
  }

  const asset = picked.assets[0];
  const formData = new FormData();
  formData.append('callerNumber', callerNumber);
  formData.append('file', {
    uri: asset.uri,
    name: asset.name || 'call_recording.m4a',
    type: asset.mimeType || 'audio/mp4',
  } as unknown as Blob);

  const res = await fetch(`${backendUrl}/predict/vishing/audio`, {
    method: 'POST',
    body: formData,
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(errText || `Audio audit failed (HTTP ${res.status})`);
  }

  return res.json();
}

export async function verifyEntityOnWeb(
  backendUrl: string,
  payload: { text: string; sender?: string; url?: string }
): Promise<EntityVerificationResult> {
  const res = await fetch(`${backendUrl}/verify/entity`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(errText || `Entity check failed (HTTP ${res.status})`);
  }

  return res.json();
}