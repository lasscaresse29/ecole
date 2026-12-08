import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

interface FirebaseConfigFile {
  projectId: string;
  apiKey: string;
  firestoreDatabaseId: string;
}

interface VerifiedUser {
  uid: string;
  email: string;
  role: string;
  status: string;
}

interface RecipientInput {
  name?: string;
  phone?: string;
  uid?: string;
}

interface WhatsAppRequestBody {
  idempotencyKey?: string;
  channel?: 'whatsapp_text' | 'whatsapp_voice';
  recipients?: RecipientInput[];
  title?: string;
  body?: string;
  audioDataUrl?: string;
  audioMimeType?: string;
  scheduledForIso?: string;
}

interface SmsRequestBody {
  idempotencyKey?: string;
  recipients?: RecipientInput[];
  title?: string;
  body?: string;
  scheduledForIso?: string;
}

const SUPER_ADMIN_EMAIL = 'lasscaresse294@gmail.com';
const STAFF_ROLES = new Set([
  'admin',
  'assistant_director',
  'secretary',
  'teacher',
  'accountant',
  'staff',
]);

// Recent idempotency cache (5-minute TTL) to block duplicate dispatches
const recentIdempotencyKeys = new Map<string, { timestamp: number; result: Record<string, unknown> }>();

function pruneIdempotencyCache(): void {
  const now = Date.now();
  for (const [key, entry] of recentIdempotencyKeys.entries()) {
    if (now - entry.timestamp > 5 * 60 * 1000) {
      recentIdempotencyKeys.delete(key);
    }
  }
}

function loadFirebaseConfig(): FirebaseConfigFile {
  const configPath = path.resolve(__dirname, 'firebase-applet-config.json');
  const raw = fs.readFileSync(configPath, 'utf-8');
  return JSON.parse(raw) as FirebaseConfigFile;
}

function normalizePhone(phone: string): string {
  const cleaned = phone.replace(/[\s\-().]/g, '');
  if (!cleaned) return '';
  if (cleaned.startsWith('00')) {
    return `+${cleaned.slice(2)}`;
  }
  return cleaned;
}

function isValidPhone(phone: string): boolean {
  return /^\+?[0-9]{7,16}$/.test(phone);
}

async function verifyFirebaseStaffCaller(authHeader: string | undefined): Promise<VerifiedUser | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  const idToken = authHeader.slice('Bearer '.length).trim();
  if (!idToken || idToken.length < 20) {
    return null;
  }

  const fbConfig = loadFirebaseConfig();
  const lookupRes = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(fbConfig.apiKey)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ idToken }),
    }
  );
  if (!lookupRes.ok) {
    return null;
  }
  const lookupData = (await lookupRes.json()) as {
    users?: Array<{
      localId?: string;
      email?: string;
      emailVerified?: boolean;
      disabled?: boolean;
    }>;
  };
  const authUser = lookupData.users?.[0];
  if (!authUser?.localId || authUser.disabled || !authUser.emailVerified) {
    return null;
  }

  const uid = authUser.localId;
  const email = (authUser.email ?? '').toLowerCase();

  if (email === SUPER_ADMIN_EMAIL) {
    return { uid, email, role: 'admin', status: 'approved' };
  }

  // Verify approved staff role in Firestore using caller's Bearer token
  const dbId = fbConfig.firestoreDatabaseId || '(default)';
  const userDocUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(
    fbConfig.projectId
  )}/databases/${encodeURIComponent(dbId)}/documents/users/${encodeURIComponent(uid)}`;

  const docRes = await fetch(userDocUrl, {
    headers: { Authorization: `Bearer ${idToken}` },
  });
  if (!docRes.ok) {
    return null;
  }
  const docJson = (await docRes.json()) as {
    fields?: {
      role?: { stringValue?: string };
      status?: { stringValue?: string };
    };
  };
  const role = docJson.fields?.role?.stringValue ?? 'pending';
  const status = docJson.fields?.status?.stringValue ?? 'pending';
  if (status !== 'approved' || !STAFF_ROLES.has(role)) {
    return null;
  }

  return { uid, email, role, status };
}

function getProviderConfigStatus() {
  const whatsappConfigured = Boolean(
    process.env.WHATSAPP_ACCESS_TOKEN?.trim() && process.env.WHATSAPP_PHONE_NUMBER_ID?.trim()
  );
  const smsConfigured = Boolean(
    process.env.TWILIO_ACCOUNT_SID?.trim() &&
      process.env.TWILIO_AUTH_TOKEN?.trim() &&
      process.env.TWILIO_FROM_NUMBER?.trim()
  );
  return { whatsappConfigured, smsConfigured };
}

function parseAudioDataUrl(dataUrl: string, fallbackMime = 'audio/ogg'): { buffer: Buffer; mimeType: string } | null {
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (!match) {
    return null;
  }
  const mimeType = match[1] || fallbackMime;
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.byteLength === 0 || buffer.byteLength > 12 * 1024 * 1024) {
    return null;
  }
  return { buffer, mimeType };
}

async function dispatchWhatsAppCloud(payload: {
  channel: 'whatsapp_text' | 'whatsapp_voice';
  phones: string[];
  textBody: string;
  audioDataUrl?: string;
  audioMimeType?: string;
}): Promise<{ status: 'sent' | 'partial' | 'failed'; sentCount: number; failedCount: number; details: string }> {
  const token = process.env.WHATSAPP_ACCESS_TOKEN!.trim();
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID!.trim();
  const apiVersion = (process.env.WHATSAPP_API_VERSION || 'v21.0').trim();

  let uploadedMediaId: string | null = null;
  if (payload.channel === 'whatsapp_voice') {
    if (!payload.audioDataUrl) {
      return { status: 'failed', sentCount: 0, failedCount: payload.phones.length, details: 'Missing voice audio payload.' };
    }
    const parsed = parseAudioDataUrl(payload.audioDataUrl, payload.audioMimeType || 'audio/ogg');
    if (!parsed) {
      return { status: 'failed', sentCount: 0, failedCount: payload.phones.length, details: 'Invalid audio data URL.' };
    }
    const form = new FormData();
    const ext = parsed.mimeType.includes('mp4') ? 'm4a' : parsed.mimeType.includes('mpeg') ? 'mp3' : 'ogg';
    const blob = new Blob([new Uint8Array(parsed.buffer)], { type: parsed.mimeType });
    form.append('messaging_product', 'whatsapp');
    form.append('file', blob, `manar-voice.${ext}`);

    const mediaRes = await fetch(`https://graph.facebook.com/${apiVersion}/${phoneNumberId}/media`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    if (!mediaRes.ok) {
      const errText = await mediaRes.text();
      return { status: 'failed', sentCount: 0, failedCount: payload.phones.length, details: errText.slice(0, 240) };
    }
    const mediaJson = (await mediaRes.json()) as { id?: string };
    if (!mediaJson.id) {
      return { status: 'failed', sentCount: 0, failedCount: payload.phones.length, details: 'WhatsApp media upload did not return an ID.' };
    }
    uploadedMediaId = mediaJson.id;
  }

  let sentCount = 0;
  let failedCount = 0;
  const errors: string[] = [];

  for (const rawPhone of payload.phones) {
    const to = rawPhone.replace(/^\+/, '');
    const messageBody =
      payload.channel === 'whatsapp_voice' && uploadedMediaId
        ? {
            messaging_product: 'whatsapp',
            to,
            type: 'audio',
            audio: { id: uploadedMediaId },
          }
        : {
            messaging_product: 'whatsapp',
            to,
            type: 'text',
            text: { preview_url: false, body: payload.textBody },
          };

    try {
      const res = await fetch(`https://graph.facebook.com/${apiVersion}/${phoneNumberId}/messages`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(messageBody),
      });
      if (res.ok) {
        sentCount += 1;
      } else {
        failedCount += 1;
        const msg = await res.text();
        if (errors.length < 3) errors.push(msg.slice(0, 120));
      }
    } catch (err) {
      failedCount += 1;
      if (errors.length < 3) errors.push(err instanceof Error ? err.message : 'Network error');
    }
  }

  const status = failedCount === 0 ? 'sent' : sentCount > 0 ? 'partial' : 'failed';
  return { status, sentCount, failedCount, details: errors.join(' | ') || 'OK' };
}

async function dispatchTwilioSms(payload: {
  phones: string[];
  textBody: string;
}): Promise<{ status: 'sent' | 'partial' | 'failed'; sentCount: number; failedCount: number; details: string }> {
  const sid = process.env.TWILIO_ACCOUNT_SID!.trim();
  const authToken = process.env.TWILIO_AUTH_TOKEN!.trim();
  const from = process.env.TWILIO_FROM_NUMBER!.trim();
  const basicAuth = Buffer.from(`${sid}:${authToken}`).toString('base64');

  let sentCount = 0;
  let failedCount = 0;
  const errors: string[] = [];

  for (const phone of payload.phones) {
    const to = phone.startsWith('+') ? phone : `+${phone}`;
    const form = new URLSearchParams({ To: to, From: from, Body: payload.textBody });
    try {
      const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basicAuth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
      });
      if (res.ok) {
        sentCount += 1;
      } else {
        failedCount += 1;
        const msg = await res.text();
        if (errors.length < 3) errors.push(msg.slice(0, 120));
      }
    } catch (err) {
      failedCount += 1;
      if (errors.length < 3) errors.push(err instanceof Error ? err.message : 'Network error');
    }
  }

  const status = failedCount === 0 ? 'sent' : sentCount > 0 ? 'partial' : 'failed';
  return { status, sentCount, failedCount, details: errors.join(' | ') || 'OK' };
}

async function startServer(): Promise<void> {
  const app = express();
  app.use(express.json({ limit: '15mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      service: 'manar-school-server',
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/api/messages/provider-status', async (req, res) => {
    const caller = await verifyFirebaseStaffCaller(req.headers.authorization);
    if (!caller) {
      res.status(401).json({ error: 'Unauthorized staff session' });
      return;
    }
    res.json(getProviderConfigStatus());
  });

  app.post('/api/messages/whatsapp', async (req, res) => {
    const caller = await verifyFirebaseStaffCaller(req.headers.authorization);
    if (!caller) {
      res.status(401).json({ error: 'Unauthorized staff session' });
      return;
    }

    const body = (req.body ?? {}) as WhatsAppRequestBody;
    const idempotencyKey = typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';
    pruneIdempotencyCache();
    if (idempotencyKey && recentIdempotencyKeys.has(idempotencyKey)) {
      const cached = recentIdempotencyKeys.get(idempotencyKey)!;
      res.json({ ...cached.result, deduplicated: true });
      return;
    }

    const channel = body.channel === 'whatsapp_voice' ? 'whatsapp_voice' : 'whatsapp_text';
    const rawRecipients = Array.isArray(body.recipients) ? body.recipients : [];
    const uniquePhones = Array.from(
      new Set(rawRecipients.map((r) => normalizePhone(String(r.phone ?? ''))).filter(isValidPhone))
    );

    if (uniquePhones.length === 0) {
      res.status(400).json({ error: 'No valid recipient phone numbers provided.' });
      return;
    }

    const textContent = [body.title?.trim(), body.body?.trim()].filter(Boolean).join('\n\n');
    if (channel === 'whatsapp_text' && !textContent) {
      res.status(400).json({ error: 'Message text cannot be empty.' });
      return;
    }
    if (channel === 'whatsapp_voice' && !body.audioDataUrl) {
      res.status(400).json({ error: 'Audio recording is required for WhatsApp voice messages.' });
      return;
    }

    const { whatsappConfigured } = getProviderConfigStatus();
    if (!whatsappConfigured) {
      const responsePayload = {
        ok: true,
        configured: false,
        status: 'api_unconfigured',
        sentCount: 0,
        failedCount: 0,
        totalRecipients: uniquePhones.length,
        providerResponse: 'WHATSAPP_ACCESS_TOKEN / WHATSAPP_PHONE_NUMBER_ID not configured on server.',
      };
      if (idempotencyKey) recentIdempotencyKeys.set(idempotencyKey, { timestamp: Date.now(), result: responsePayload });
      res.json(responsePayload);
      return;
    }

    const scheduledTimeMs = body.scheduledForIso ? Date.parse(body.scheduledForIso) : NaN;
    if (!Number.isNaN(scheduledTimeMs) && scheduledTimeMs > Date.now() + 30_000) {
      const delayMs = Math.min(scheduledTimeMs - Date.now(), 24 * 60 * 60 * 1000);
      setTimeout(() => {
        void dispatchWhatsAppCloud({
          channel,
          phones: uniquePhones,
          textBody: textContent,
          audioDataUrl: body.audioDataUrl,
          audioMimeType: body.audioMimeType,
        });
      }, delayMs);

      const responsePayload = {
        ok: true,
        configured: true,
        status: 'scheduled',
        sentCount: 0,
        failedCount: 0,
        totalRecipients: uniquePhones.length,
        providerResponse: `Scheduled for ${new Date(scheduledTimeMs).toISOString()}`,
      };
      if (idempotencyKey) recentIdempotencyKeys.set(idempotencyKey, { timestamp: Date.now(), result: responsePayload });
      res.json(responsePayload);
      return;
    }

    const dispatchResult = await dispatchWhatsAppCloud({
      channel,
      phones: uniquePhones,
      textBody: textContent,
      audioDataUrl: body.audioDataUrl,
      audioMimeType: body.audioMimeType,
    });

    const responsePayload = {
      ok: dispatchResult.status !== 'failed',
      configured: true,
      status: dispatchResult.status,
      sentCount: dispatchResult.sentCount,
      failedCount: dispatchResult.failedCount,
      totalRecipients: uniquePhones.length,
      providerResponse: dispatchResult.details,
    };
    if (idempotencyKey) recentIdempotencyKeys.set(idempotencyKey, { timestamp: Date.now(), result: responsePayload });
    res.json(responsePayload);
  });

  app.post('/api/messages/sms', async (req, res) => {
    const caller = await verifyFirebaseStaffCaller(req.headers.authorization);
    if (!caller) {
      res.status(401).json({ error: 'Unauthorized staff session' });
      return;
    }

    const body = (req.body ?? {}) as SmsRequestBody;
    const idempotencyKey = typeof body.idempotencyKey === 'string' ? body.idempotencyKey.trim() : '';
    pruneIdempotencyCache();
    if (idempotencyKey && recentIdempotencyKeys.has(idempotencyKey)) {
      const cached = recentIdempotencyKeys.get(idempotencyKey)!;
      res.json({ ...cached.result, deduplicated: true });
      return;
    }

    const rawRecipients = Array.isArray(body.recipients) ? body.recipients : [];
    const uniquePhones = Array.from(
      new Set(rawRecipients.map((r) => normalizePhone(String(r.phone ?? ''))).filter(isValidPhone))
    );
    if (uniquePhones.length === 0) {
      res.status(400).json({ error: 'No valid recipient phone numbers provided.' });
      return;
    }

    const textContent = [body.title?.trim(), body.body?.trim()].filter(Boolean).join(': ');
    if (!textContent) {
      res.status(400).json({ error: 'SMS text cannot be empty.' });
      return;
    }

    const { smsConfigured } = getProviderConfigStatus();
    if (!smsConfigured) {
      const responsePayload = {
        ok: true,
        configured: false,
        status: 'api_unconfigured',
        sentCount: 0,
        failedCount: 0,
        totalRecipients: uniquePhones.length,
        providerResponse: 'TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_FROM_NUMBER not configured on server.',
      };
      if (idempotencyKey) recentIdempotencyKeys.set(idempotencyKey, { timestamp: Date.now(), result: responsePayload });
      res.json(responsePayload);
      return;
    }

    const scheduledTimeMs = body.scheduledForIso ? Date.parse(body.scheduledForIso) : NaN;
    if (!Number.isNaN(scheduledTimeMs) && scheduledTimeMs > Date.now() + 30_000) {
      const delayMs = Math.min(scheduledTimeMs - Date.now(), 24 * 60 * 60 * 1000);
      setTimeout(() => {
        void dispatchTwilioSms({ phones: uniquePhones, textBody: textContent });
      }, delayMs);

      const responsePayload = {
        ok: true,
        configured: true,
        status: 'scheduled',
        sentCount: 0,
        failedCount: 0,
        totalRecipients: uniquePhones.length,
        providerResponse: `Scheduled for ${new Date(scheduledTimeMs).toISOString()}`,
      };
      if (idempotencyKey) recentIdempotencyKeys.set(idempotencyKey, { timestamp: Date.now(), result: responsePayload });
      res.json(responsePayload);
      return;
    }

    const dispatchResult = await dispatchTwilioSms({
      phones: uniquePhones,
      textBody: textContent,
    });

    const responsePayload = {
      ok: dispatchResult.status !== 'failed',
      configured: true,
      status: dispatchResult.status,
      sentCount: dispatchResult.sentCount,
      failedCount: dispatchResult.failedCount,
      totalRecipients: uniquePhones.length,
      providerResponse: dispatchResult.details,
    };
    if (idempotencyKey) recentIdempotencyKeys.set(idempotencyKey, { timestamp: Date.now(), result: responsePayload });
    res.json(responsePayload);
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      plugins: [
        {
          name: 'disable-hmr-ws-client',
          transform(code, id) {
            if (id.replace(/\\/g, '/').endsWith('vite/dist/client/client.mjs')) {
              const patched = code.replace(
                /const transport = normalizeModuleRunnerTransport\([\s\S]*?\}\)\(\)\);/,
                'const transport = normalizeModuleRunnerTransport({ async connect() {}, async disconnect() {}, send() {} });'
              );
              return {
                code: patched,
                map: null,
              };
            }
            return undefined;
          },
        },
      ],
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
        watch: process.env.DISABLE_HMR === 'true' ? null : {},
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      if (req.path.startsWith('/api/')) {
        res.status(404).json({ error: 'Not found' });
        return;
      }
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`MANAR server listening on http://0.0.0.0:${port}`);
  });
}

void startServer();
