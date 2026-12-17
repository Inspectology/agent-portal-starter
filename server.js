#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const {
  appendException,
  appendVendorActivity,
  appendWeeklySummary,
  readRows,
  updateExceptionStatus
} = require('./ops/google-sheets-ledger');
const {
  VENDORS,
  classifyDocument,
  classifyVendor,
  duplicateAttachment,
  extractBookingSchedules,
  extractInvoiceData,
  extractStreetCandidates,
  listSpectoraAttachmentPage,
  listSpectoraAttachments,
  resolveAttachmentType,
  searchSpectoraInspections,
  selectInspectionMatch,
  uploadSpectoraAttachment
} = require('./ops/vendor-intake');
const {
  attachmentMeta,
  downloadAttachment,
  listReceivedAttachments,
  receivedEmailToMessage,
  retrieveReceivedAttachment,
  retrieveReceivedEmail,
  verifyResendWebhook
} = require('./ops/resend-inbound');
const { sendIvyEmail } = require('./ops/ivy-email');
const {
  buildVendorPayablesReport,
  expectedVendorsForInspection
} = require('./ops/vendor-payables');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const SAMPLE_PATH = path.join(ROOT, 'data', 'sample-agent.json');
const guard = require('./ops/portal-guard');
const usage = require('./ops/spectora-usage');
const SPECTORA_ORIGIN = 'https://connect.spectora.com';
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BYTES = 1_000_000;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png'
};

const SECURITY_HEADERS = Object.freeze({
  'Content-Security-Policy': "default-src 'self'; img-src 'self' https://static.wixstatic.com; style-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'X-Frame-Options': 'DENY'
});

function loadEnvFile(filePath = path.join(ROOT, '.env'), env = process.env) {
  let content;
  try {
    content = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) throw new Error(`Invalid .env line for ${filePath}`);
    let value = match[2].trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (env[match[1]] === undefined) env[match[1]] = value;
  }
}

function validatedHttpsUrl(value, name) {
  if (!value) return value;
  let url;
  try { url = new URL(value); } catch { throw new Error(`${name} must be a valid HTTPS URL`); }
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error(`${name} must be a valid HTTPS URL`);
  return url.href;
}

function validatedOrigin(value, name) {
  if (!value) return '';
  let url;
  try { url = new URL(value); } catch { throw new Error(`${name} must be a bare HTTPS origin`); }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error(`${name} must be a bare HTTPS origin`);
  }
  return url.origin;
}

function validatedColor(value, name) {
  if (!value) return value;
  if (!/^#[0-9a-fA-F]{6}$/.test(value)) throw new Error(`${name} must be a six-digit hex color`);
  return value.toLowerCase();
}

function validatedAssetPath(value, name) {
  if (!value) return value;
  if (!/^\/assets\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) || value.includes('..')) {
    throw new Error(`${name} must be a local /assets/ path without traversal`);
  }
  return value;
}

function validatedPositiveDecimalId(value, name) {
  const text = String(value ?? '');
  if (!/^[1-9][0-9]*$/.test(text)) throw new Error(`${name} must be a positive decimal identifier`);
  return text;
}

function createConfig(env = process.env) {
  const mode = env.PORTAL_MODE || 'demo';
  if (!['demo', 'live'].includes(mode)) throw new Error('PORTAL_MODE must be either demo or live');
  if (mode === 'live') {
    const missing = ['SPECTORA_API_KEY', 'SPECTORA_COMPANY_ID', 'PORTAL_SIGNING_SECRET'].filter(name => !env[name]);
    if (missing.length) throw new Error(`Live mode is missing: ${missing.join(', ')}`);
    if (Buffer.byteLength(env.PORTAL_SIGNING_SECRET, 'utf8') < 32) throw new Error('PORTAL_SIGNING_SECRET must be at least 32 bytes');
    validatedPositiveDecimalId(env.SPECTORA_COMPANY_ID, 'SPECTORA_COMPANY_ID');
  }
  const port = Number(env.PORT || 3005);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer from 1 to 65535');
  return {
    mode,
    port,
    apiKey: String(env.SPECTORA_API_KEY || '').trim().replace(/^Bearer\s+/i, ''),
    companyId: mode === 'live' ? validatedPositiveDecimalId(env.SPECTORA_COMPANY_ID, 'SPECTORA_COMPANY_ID') : '',
    signingSecret: env.PORTAL_SIGNING_SECRET || '',
    adminAccessKey: String(env.ADMIN_ACCESS_KEY || '').trim(),
    adminAuth: {
      allowedEmails: String(
        env.ADMIN_ALLOWED_EMAILS ||
        'jordanbird@inspect-ology.com,jvandenelzen@inspect-ology.com,ndinsmore@inspect-ology.com'
      )
        .split(',')
        .map(value => value.trim().toLowerCase())
        .filter(Boolean),
      securityEmail: String(env.ADMIN_SECURITY_EMAIL_TO || 'info@inspect-ology.com').trim().toLowerCase(),
      from: String(
        env.ADMIN_AUTH_EMAIL_FROM ||
        env.PROFILE_CHANGE_EMAIL_FROM ||
        'IVY | Inspectology <ivy@inspect-ology.com>'
      ).trim(),
      resendApiKey: String(env.OPS_RESEND_API_KEY || env.RESEND_API_KEY || '').trim(),
      codeTtlSeconds: boundedInteger(env.ADMIN_CODE_TTL_SECONDS, 600, 300, 1800),
      sessionTtlSeconds: boundedInteger(env.ADMIN_SESSION_TTL_SECONDS, 43_200, 1800, 86_400),
      rateLimitMax: boundedInteger(env.ADMIN_AUTH_RATE_LIMIT_MAX, 5, 1, 20),
      rateLimitWindowMs: boundedInteger(env.ADMIN_AUTH_RATE_LIMIT_WINDOW_MS, 600_000, 60_000, 3_600_000)
    },
    ai: {
      apiKey: String(env.OPENAI_API_KEY || '').trim(),
      model: String(env.OPENAI_MODEL || 'gpt-5.6-luna').trim(),
      rateLimitMax: boundedInteger(env.AI_RATE_LIMIT_MAX, 10, 1, 100),
      rateLimitWindowMs: boundedInteger(env.AI_RATE_LIMIT_WINDOW_MS, 60_000, 1000, 3_600_000)
    },
    profileNotifications: {
      resendApiKey: String(env.RESEND_API_KEY || '').trim(),
      to: String(env.PROFILE_CHANGE_EMAIL_TO || '').trim(),
      from: String(env.PROFILE_CHANGE_EMAIL_FROM || '').trim()
    },
    operations: {
      resendApiKey: String(env.OPS_RESEND_API_KEY || env.RESEND_API_KEY || '').trim(),
      spreadsheetId: String(
        env.OPS_SPREADSHEET_ID ||
        '15zah4PYh510csoKw2BkH5p88eZmhh7qFsG1AxxdimVQ'
      ).trim(),
      ivyEmail: 'ivy@inspect-ology.com',
      ivyReplyTo: 'info@inspect-ology.com',
      resendWebhookSecret: String(env.OPS_RESEND_WEBHOOK_SECRET || '').trim(),
      autoUpload: String(env.OPS_AUTO_UPLOAD || 'false').trim().toLowerCase() === 'true',
      thankReports: String(env.OPS_THANK_REPORTS || 'true').trim().toLowerCase() === 'true',
      payablesEmailTo: String(env.OPS_PAYABLES_EMAIL_TO || 'info@inspect-ology.com').trim().toLowerCase(),
      payablesAnchorMonday: String(env.OPS_PAYABLES_ANCHOR_MONDAY || '2026-09-28').trim(),
      cronSecret: String(env.CRON_SECRET || '').trim()
    },
    googleDrive: {
      projectNumber: String(env.GOOGLE_CLOUD_PROJECT_NUMBER || '').trim(),
      poolId: String(env.GOOGLE_WORKLOAD_IDENTITY_POOL_ID || '').trim(),
      providerId: String(env.GOOGLE_WORKLOAD_IDENTITY_PROVIDER_ID || '').trim(),
      serviceAccountEmail: String(env.GOOGLE_DRIVE_SERVICE_ACCOUNT_EMAIL || '').trim(),
      backupFolderId: String(env.GOOGLE_DRIVE_BACKUP_FOLDER_ID || '').trim(),
      gmailUser: String(env.IVY_GMAIL_USER || 'info@inspect-ology.com').trim().toLowerCase()
    },
    deploymentEnvironment: String(env.VERCEL_TARGET_ENV || env.VERCEL_ENV || '').trim().toLowerCase(),
    publicOrigin: validatedOrigin(
      env.PORTAL_PUBLIC_ORIGIN || (env.VERCEL_PROJECT_PRODUCTION_URL ? `https://${env.VERCEL_PROJECT_PRODUCTION_URL}` : ''),
      'PORTAL_PUBLIC_ORIGIN'
    ),
    upstreamTimeoutMs: boundedInteger(env.UPSTREAM_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, 100, 30_000),
    upstreamMaxBytes: boundedInteger(env.UPSTREAM_MAX_BYTES, DEFAULT_MAX_BYTES, 1024, 5_000_000),
    rateLimitMax: boundedInteger(env.RATE_LIMIT_MAX, 60, 1, 1000),
    rateLimitWindowMs: boundedInteger(env.RATE_LIMIT_WINDOW_MS, 60_000, 1000, 3_600_000),
    branding: {
      appName: env.PORTAL_APP_NAME,
      name: env.COMPANY_NAME,
      tagline: env.COMPANY_TAGLINE,
      license: env.COMPANY_LICENSE,
      phone: env.COMPANY_PHONE,
      website: validatedHttpsUrl(env.COMPANY_WEBSITE, 'COMPANY_WEBSITE'),
      bookingUrl: validatedHttpsUrl(env.BOOKING_URL, 'BOOKING_URL'),
      whatsappUrl: validatedHttpsUrl(env.WHATSAPP_URL, 'WHATSAPP_URL'),
      brand: {
        primary: validatedColor(env.BRAND_PRIMARY_COLOR, 'BRAND_PRIMARY_COLOR'),
        accentText: validatedColor(env.BRAND_ACCENT_TEXT_COLOR, 'BRAND_ACCENT_TEXT_COLOR'),
        ink: validatedColor(env.BRAND_INK_COLOR, 'BRAND_INK_COLOR'),
        muted: validatedColor(env.BRAND_MUTED_COLOR, 'BRAND_MUTED_COLOR'),
        surface: validatedColor(env.BRAND_SURFACE_COLOR, 'BRAND_SURFACE_COLOR'),
        background: validatedColor(env.BRAND_BACKGROUND_COLOR, 'BRAND_BACKGROUND_COLOR'),
        border: validatedColor(env.BRAND_BORDER_COLOR, 'BRAND_BORDER_COLOR'),
        success: validatedColor(env.BRAND_SUCCESS_COLOR, 'BRAND_SUCCESS_COLOR'),
        focus: validatedColor(env.BRAND_FOCUS_COLOR, 'BRAND_FOCUS_COLOR')
      }
    },
    demoAgent: {
      firstName: env.DEMO_AGENT_FIRST_NAME,
      lastName: env.DEMO_AGENT_LAST_NAME,
      agency: env.DEMO_AGENT_AGENCY,
      city: env.DEMO_AGENT_CITY,
      state: env.DEMO_AGENT_STATE,
      photoUrl: validatedAssetPath(env.DEMO_AGENT_PHOTO_PATH, 'DEMO_AGENT_PHOTO_PATH')
    },
    demoTier: {
      label: env.DEMO_TIER_LABEL
    }
  };
}

function boundedInteger(value, fallback, min, max) {
  if (value === undefined || value === '') return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) throw new Error(`Configuration value must be an integer from ${min} to ${max}`);
  return number;
}

function authError(message, statusCode = 401) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

class UpstreamHttpError extends Error {
  constructor(upstreamStatus) {
    super(`Spectora API returned ${upstreamStatus}`);
    this.name = 'UpstreamHttpError';
    this.upstreamStatus = upstreamStatus;
  }
}

function signGrantPayload(encodedPayload, secret) {
  return crypto.createHmac('sha256', secret).update(encodedPayload).digest('base64url');
}

function createGrant(connectionId, secret, options = {}) {
  const validatedConnectionId = validatedPositiveDecimalId(connectionId, 'Spectora connection ID');
  if (Buffer.byteLength(secret || '', 'utf8') < 32) throw new Error('A signing secret of at least 32 bytes is required');
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const ttlSeconds = options.ttlSeconds ?? 2_592_000;
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds < 1 || ttlSeconds > 7_776_000) throw new Error('Grant TTL must be between 1 and 7776000 seconds');
  const payload = Buffer.from(JSON.stringify({ v: 1, connectionId: validatedConnectionId, exp: now + ttlSeconds })).toString('base64url');
  return `${payload}.${signGrantPayload(payload, secret)}`;
}

function verifyGrant(grant, requestedConnectionId, secret, options = {}) {
  const fail = () => { throw authError('Invalid or expired portal grant'); };
  validatedPositiveDecimalId(requestedConnectionId, 'Spectora connection ID');
  if (typeof grant !== 'string') fail();
  const [payloadPart, signaturePart, extra] = grant.split('.');
  if (!payloadPart || !signaturePart || extra) fail();
  const expected = Buffer.from(signGrantPayload(payloadPart, secret));
  const supplied = Buffer.from(signaturePart);
  if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) fail();
  let payload;
  try { payload = JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8')); } catch { fail(); }
  const now = options.now ?? Math.floor(Date.now() / 1000);
  if (payload.v !== 1 || !/^[1-9][0-9]*$/.test(payload.connectionId) || !Number.isSafeInteger(payload.exp) || payload.exp <= now) fail();
  if (payload.connectionId !== requestedConnectionId) throw authError('Portal grant is not valid for this connection', 403);
  return payload;
}

function readSampleAgent() {
  return JSON.parse(fs.readFileSync(SAMPLE_PATH, 'utf8'));
}

function applyCustomization(sample, branding, demoAgent, demoTier) {
  const company = { ...sample.company, brand: { ...sample.company.brand } };
  for (const [key, value] of Object.entries(branding)) {
    if (key === 'brand') {
      for (const [color, colorValue] of Object.entries(value)) if (colorValue) company.brand[color] = colorValue;
    } else if (value) {
      company[key] = value;
    }
  }
  const agent = { ...sample.agent };
  for (const [key, value] of Object.entries(demoAgent)) if (value) agent[key] = value;
  const tier = { ...sample.tier };
  for (const [key, value] of Object.entries(demoTier)) if (value) tier[key] = value;
  return { ...sample, company, agent, tier };
}

function headers(extra = {}) {
  return { ...SECURITY_HEADERS, ...extra };
}

function sendJson(res, status, payload, extraHeaders = {}) {
  res.writeHead(status, headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  }));
  res.end(JSON.stringify(payload));
}

function bearerToken(req) {
  const match = String(req.headers.authorization || '').match(/^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/);
  return match?.[1];
}

function constantTimeTextEqual(left, right) {
  const a = Buffer.from(String(left || ''), 'utf8');
  const b = Buffer.from(String(right || ''), 'utf8');
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

const ADMIN_SESSION_COOKIE = '__Host-inspectology_admin';

function adminAuthKey(config) {
  if (Buffer.byteLength(config.signingSecret || '', 'utf8') < 32) {
    throw authError('Admin email authentication is not configured', 503);
  }
  return crypto.createHmac('sha256', config.signingSecret)
    .update('inspectology-admin-auth-v1')
    .digest();
}

function adminTokenSignature(encodedPayload, config, purpose) {
  return crypto.createHmac('sha256', adminAuthKey(config))
    .update(`${purpose}.${encodedPayload}`)
    .digest('base64url');
}

function createAdminToken(payload, config, purpose) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${encoded}.${adminTokenSignature(encoded, config, purpose)}`;
}

function verifyAdminToken(token, config, purpose) {
  const fail = () => { throw authError('Invalid or expired admin authentication', 401); };
  if (typeof token !== 'string') fail();
  const [encoded, suppliedSignature, extra] = token.split('.');
  if (!encoded || !suppliedSignature || extra) fail();
  const expected = Buffer.from(adminTokenSignature(encoded, config, purpose));
  const supplied = Buffer.from(suppliedSignature);
  if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) fail();

  let payload;
  try { payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')); }
  catch { fail(); }

  const now = Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(payload?.exp) || payload.exp <= now) fail();
  return payload;
}

function normalizedAdminEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function adminEmailAllowed(config, email) {
  return config.adminAuth.allowedEmails.includes(normalizedAdminEmail(email));
}

function adminEmailAuthConfigured(config) {
  const auth = config.adminAuth || {};
  return Boolean(
    auth.resendApiKey &&
    auth.from &&
    Array.isArray(auth.allowedEmails) &&
    auth.allowedEmails.length &&
    Buffer.byteLength(config.signingSecret || '', 'utf8') >= 32
  );
}

function createAdminChallenge(config, email, code) {
  const normalizedEmail = normalizedAdminEmail(email);
  const nonce = crypto.randomBytes(18).toString('base64url');
  const codeDigest = crypto.createHmac('sha256', adminAuthKey(config))
    .update(`admin-code:${nonce}:${normalizedEmail}:${code}`)
    .digest('base64url');
  const now = Math.floor(Date.now() / 1000);
  return createAdminToken({
    v: 1,
    type: 'challenge',
    email: normalizedEmail,
    nonce,
    codeDigest,
    exp: now + config.adminAuth.codeTtlSeconds
  }, config, 'challenge');
}

function verifyAdminChallenge(config, challenge, email, code) {
  const payload = verifyAdminToken(challenge, config, 'challenge');
  const normalizedEmail = normalizedAdminEmail(email);
  if (
    payload.v !== 1 ||
    payload.type !== 'challenge' ||
    payload.email !== normalizedEmail ||
    !adminEmailAllowed(config, normalizedEmail) ||
    !/^[0-9]{6}$/.test(String(code || ''))
  ) {
    throw authError('Invalid or expired sign-in code', 401);
  }

  const expectedDigest = crypto.createHmac('sha256', adminAuthKey(config))
    .update(`admin-code:${payload.nonce}:${normalizedEmail}:${code}`)
    .digest('base64url');

  if (!constantTimeTextEqual(expectedDigest, payload.codeDigest)) {
    throw authError('Invalid or expired sign-in code', 401);
  }
  return normalizedEmail;
}

function createAdminSession(config, email) {
  const now = Math.floor(Date.now() / 1000);
  return createAdminToken({
    v: 1,
    type: 'session',
    email: normalizedAdminEmail(email),
    exp: now + config.adminAuth.sessionTtlSeconds
  }, config, 'session');
}

function cookieValue(req, name) {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    if (key === name) return part.slice(index + 1).trim();
  }
  return '';
}

function adminIdentity(req, config) {
  if (constantTimeTextEqual(req.headers['x-admin-key'], config.adminAccessKey)) {
    return { method: 'emergency-key', email: '' };
  }

  const token = cookieValue(req, ADMIN_SESSION_COOKIE);
  if (!token) return null;

  try {
    const payload = verifyAdminToken(token, config, 'session');
    if (
      payload.v !== 1 ||
      payload.type !== 'session' ||
      !adminEmailAllowed(config, payload.email)
    ) return null;
    return { method: 'email-code', email: payload.email };
  } catch {
    return null;
  }
}

function adminAuthorized(req, config) {
  return Boolean(adminIdentity(req, config));
}

function adminSessionCookie(config, token) {
  return [
    `${ADMIN_SESSION_COOKIE}=${token}`,
    'Path=/',
    'HttpOnly',
    'Secure',
    'SameSite=Strict',
    `Max-Age=${config.adminAuth.sessionTtlSeconds}`
  ].join('; ');
}

function clearAdminSessionCookie() {
  return [
    `${ADMIN_SESSION_COOKIE}=`,
    'Path=/',
    'HttpOnly',
    'Secure',
    'SameSite=Strict',
    'Max-Age=0'
  ].join('; ');
}

function readRawBody(req, maxBytes = 2_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        reject(authError('Request body too large', 413));
        req.destroy?.();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function readJsonBody(req, maxBytes = 16_384) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        reject(authError('Request body too large', 413));
        req.destroy?.();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(authError('Malformed JSON request', 400));
      }
    });
    req.on('error', reject);
  });
}

function resolvePortalOrigin(req, config) {
  const host = String(req.headers.host || '').trim();
  if (!/^[A-Za-z0-9.-]+(?::[0-9]+)?$/.test(host)) throw authError('Portal public origin is not configured', 500);

  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
  const protocol = forwardedProto === 'http' && /^localhost(?::|$)/.test(host) ? 'http' : 'https';
  const requestOrigin = `${protocol}://${host}`;

  if (config.deploymentEnvironment && config.deploymentEnvironment !== 'production') {
    return requestOrigin;
  }

  return config.publicOrigin || requestOrigin;
}

function base64UrlJson(value) {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function requestJson(url, options = {}, body = null, maxBytes = 2_000_000) {
  return new Promise((resolve, reject) => {
    const target = url instanceof URL ? url : new URL(url);
    const request = https.request(target, options, response => {
      const chunks = [];
      let bytes = 0;
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          reject(new Error('External API response exceeded size limit'));
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw || '{}'); } catch {}
        resolve({
          statusCode: Number(response.statusCode || 0),
          headers: response.headers,
          raw,
          json
        });
      });
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new Error('External API request timed out')));
    request.on('error', reject);
    if (body) request.write(body);
    request.end();
  });
}

async function googleWorkspaceAccessToken(config, runtimeOidcToken = '', scopes = [
  'https://www.googleapis.com/auth/drive.readonly'
]) {
  const drive = config.googleDrive || {};
  const oidcToken = String(runtimeOidcToken || process.env.VERCEL_OIDC_TOKEN || '').trim();

  const missingDriveConfig = [
    ['GOOGLE_CLOUD_PROJECT_NUMBER', drive.projectNumber],
    ['GOOGLE_WORKLOAD_IDENTITY_POOL_ID', drive.poolId],
    ['GOOGLE_WORKLOAD_IDENTITY_PROVIDER_ID', drive.providerId],
    ['GOOGLE_DRIVE_SERVICE_ACCOUNT_EMAIL', drive.serviceAccountEmail],
    ['GOOGLE_DRIVE_BACKUP_FOLDER_ID', drive.backupFolderId]
  ].filter(([, value]) => !value).map(([name]) => name);

  if (missingDriveConfig.length) {
    throw authError(`Google Drive Workload Identity is missing: ${missingDriveConfig.join(', ')}`, 503);
  }
  if (!oidcToken) {
    throw authError('Vercel OIDC token is unavailable in this deployment', 503);
  }

  const audience = `//iam.googleapis.com/projects/${drive.projectNumber}/locations/global/workloadIdentityPools/${drive.poolId}/providers/${drive.providerId}`;
  const exchangeForm = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    audience,
    scope: 'https://www.googleapis.com/auth/cloud-platform',
    requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    subject_token: oidcToken,
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt'
  }).toString();

  const exchange = await requestJson(
    'https://sts.googleapis.com/v1/token',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(exchangeForm)
      },
      timeout: 15_000
    },
    exchangeForm,
    300_000
  );

  if (exchange.statusCode < 200 || exchange.statusCode > 299 || !exchange.json?.access_token) {
    const message = exchange.json?.error_description || exchange.json?.error || `Google STS returned HTTP ${exchange.statusCode}`;
    throw new Error(message);
  }

  const impersonationBody = JSON.stringify({
    scope: scopes,
    lifetime: '3600s'
  });
  const serviceAccount = encodeURIComponent(drive.serviceAccountEmail);
  const impersonationUrl =
    `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${serviceAccount}:generateAccessToken`;

  const impersonation = await requestJson(
    impersonationUrl,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${exchange.json.access_token}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(impersonationBody)
      },
      timeout: 15_000
    },
    impersonationBody,
    300_000
  );

  if (
    impersonation.statusCode < 200 ||
    impersonation.statusCode > 299 ||
    !impersonation.json?.accessToken
  ) {
    const message = impersonation.json?.error?.message || `Google IAM Credentials returned HTTP ${impersonation.statusCode}`;
    throw new Error(message);
  }

  return impersonation.json.accessToken;
}

function googleDriveAccessToken(config, runtimeOidcToken = '') {
  return googleWorkspaceAccessToken(config, runtimeOidcToken, [
    'https://www.googleapis.com/auth/drive.readonly'
  ]);
}

function googleSheetsAccessToken(config, runtimeOidcToken = '') {
  return googleWorkspaceAccessToken(config, runtimeOidcToken, [
    'https://www.googleapis.com/auth/spreadsheets'
  ]);
}

async function googleDelegatedGmailAccessToken(config, runtimeOidcToken = '', userEmail = '') {
  const drive = config.googleDrive || {};
  const oidcToken = String(runtimeOidcToken || process.env.VERCEL_OIDC_TOKEN || '').trim();
  const delegatedUser = String(userEmail || drive.gmailUser || 'info@inspect-ology.com').trim().toLowerCase();

  const missing = [
    ['GOOGLE_CLOUD_PROJECT_NUMBER', drive.projectNumber],
    ['GOOGLE_WORKLOAD_IDENTITY_POOL_ID', drive.poolId],
    ['GOOGLE_WORKLOAD_IDENTITY_PROVIDER_ID', drive.providerId],
    ['GOOGLE_DRIVE_SERVICE_ACCOUNT_EMAIL', drive.serviceAccountEmail]
  ].filter(([, value]) => !value).map(([name]) => name);

  if (missing.length) {
    throw authError(`Google Workspace identity is missing: ${missing.join(', ')}`, 503);
  }
  if (!oidcToken) throw authError('Vercel OIDC token is unavailable in this deployment', 503);
  if (!delegatedUser) throw authError('IVY Gmail mailbox is not configured', 503);

  const audience = `//iam.googleapis.com/projects/${drive.projectNumber}/locations/global/workloadIdentityPools/${drive.poolId}/providers/${drive.providerId}`;
  const exchangeForm = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange',
    audience,
    scope: 'https://www.googleapis.com/auth/cloud-platform',
    requested_token_type: 'urn:ietf:params:oauth:token-type:access_token',
    subject_token: oidcToken,
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt'
  }).toString();

  const exchange = await requestJson(
    'https://sts.googleapis.com/v1/token',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(exchangeForm)
      },
      timeout: 15_000
    },
    exchangeForm,
    300_000
  );

  if (exchange.statusCode < 200 || exchange.statusCode > 299 || !exchange.json?.access_token) {
    const message = exchange.json?.error_description || exchange.json?.error ||
      `Google STS returned HTTP ${exchange.statusCode}`;
    throw new Error(message);
  }

  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: drive.serviceAccountEmail,
    sub: delegatedUser,
    scope: 'https://www.googleapis.com/auth/gmail.readonly',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  };
  const signBody = JSON.stringify({ payload: JSON.stringify(claims) });
  const serviceAccount = encodeURIComponent(drive.serviceAccountEmail);
  const signUrl =
    `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${serviceAccount}:signJwt`;

  const signed = await requestJson(
    signUrl,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${exchange.json.access_token}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(signBody)
      },
      timeout: 15_000
    },
    signBody,
    500_000
  );

  if (signed.statusCode < 200 || signed.statusCode > 299 || !signed.json?.signedJwt) {
    const message = signed.json?.error?.message || `Google IAM signJwt returned HTTP ${signed.statusCode}`;
    throw new Error(message);
  }

  const tokenForm = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion: signed.json.signedJwt
  }).toString();

  const delegated = await requestJson(
    'https://oauth2.googleapis.com/token',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(tokenForm)
      },
      timeout: 15_000
    },
    tokenForm,
    500_000
  );

  if (delegated.statusCode < 200 || delegated.statusCode > 299 || !delegated.json?.access_token) {
    const message = delegated.json?.error_description || delegated.json?.error ||
      `Google delegated Gmail token returned HTTP ${delegated.statusCode}`;
    throw new Error(message);
  }

  return delegated.json.access_token;
}

async function gmailApiJson(accessToken, pathname, params = {}) {
  const url = new URL('https://gmail.googleapis.com/gmail/v1/users/me/' + pathname);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    if (Array.isArray(value)) {
      for (const item of value) url.searchParams.append(key, String(item));
    } else {
      url.searchParams.set(key, String(value));
    }
  }
  const response = await requestJson(
    url,
    {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: 'application/json'
      },
      timeout: 20_000
    },
    null,
    2_000_000
  );
  if (response.statusCode < 200 || response.statusCode > 299 || !response.json) {
    const message = response.json?.error?.message || `Gmail API returned HTTP ${response.statusCode}`;
    throw new Error(message);
  }
  return response.json;
}

function gmailHeader(headers = [], name = '') {
  const target = String(name || '').toLowerCase();
  const item = (headers || []).find(entry => String(entry?.name || '').toLowerCase() === target);
  return String(item?.value || '');
}

function gmailDecodeBase64Url(value = '') {
  const text = String(value || '').replace(/-/g, '+').replace(/_/g, '/');
  if (!text) return '';
  try {
    return Buffer.from(text, 'base64').toString('utf8');
  } catch {
    return '';
  }
}

function gmailPlainText(payload = {}) {
  if (!payload || typeof payload !== 'object') return '';
  if (/^text\/plain/i.test(String(payload.mimeType || '')) && payload.body?.data) {
    return gmailDecodeBase64Url(payload.body.data);
  }

  const parts = Array.isArray(payload.parts) ? payload.parts : [];
  for (const part of parts) {
    const text = gmailPlainText(part);
    if (text) return text;
  }

  if (payload.body?.data && !parts.length) {
    const decoded = gmailDecodeBase64Url(payload.body.data);
    if (decoded && !/<html[\s>]/i.test(decoded)) return decoded;
  }
  return '';
}

function gmailMessageSummary(message = {}, mailbox = '') {
  const payload = message.payload || {};
  const headers = payload.headers || [];
  const from = gmailHeader(headers, 'From');
  const to = gmailHeader(headers, 'To');
  const subject = gmailHeader(headers, 'Subject');
  const date = gmailHeader(headers, 'Date');
  const body = gmailPlainText(payload)
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 6000);
  const mailboxLower = String(mailbox || '').toLowerCase();
  const fromLower = from.toLowerCase();

  return {
    id: String(message.id || ''),
    threadId: String(message.threadId || ''),
    internalDate: Number(message.internalDate || 0),
    from,
    to,
    subject,
    date,
    body,
    snippet: String(message.snippet || '').slice(0, 1200),
    fromInspectology: Boolean(mailboxLower && fromLower.includes(mailboxLower)),
    labelIds: Array.isArray(message.labelIds) ? message.labelIds : []
  };
}

async function ivyGmailThreads(config, runtimeOidcToken = '', options = {}) {
  const mailbox = String(config.googleDrive?.gmailUser || 'info@inspect-ology.com').trim().toLowerCase();
  const token = await googleDelegatedGmailAccessToken(config, runtimeOidcToken, mailbox);
  const maxResults = Math.max(1, Math.min(Number(options.maxResults || 15), 25));
  const list = await gmailApiJson(token, 'threads', {
    q: String(options.query || 'in:inbox newer_than:7d -in:spam -in:trash'),
    maxResults
  });

  const threadRefs = Array.isArray(list.threads) ? list.threads.slice(0, maxResults) : [];
  const threads = [];
  for (let index = 0; index < threadRefs.length; index += 5) {
    const batch = threadRefs.slice(index, index + 5);
    const results = await Promise.all(batch.map(ref =>
      gmailApiJson(token, 'threads/' + encodeURIComponent(ref.id), { format: 'full' })
    ));
    for (const thread of results) {
      const messages = (Array.isArray(thread.messages) ? thread.messages : [])
        .map(item => gmailMessageSummary(item, mailbox))
        .sort((a, b) => a.internalDate - b.internalDate);
      const latest = messages[messages.length - 1] || null;
      if (!latest) continue;
      threads.push({
        id: String(thread.id || ''),
        messages,
        latest,
        alreadyReplied: Boolean(latest.fromInspectology),
        messageCount: messages.length
      });
    }
  }

  return {
    mailbox,
    threads: threads.sort((a, b) =>
      Number(b.latest?.internalDate || 0) - Number(a.latest?.internalDate || 0)
    )
  };
}

async function ivyAnalyzeInboxThreads(config, gmailData) {
  if (!config.ai.apiKey) throw authError('IVY AI is not configured yet', 503);

  const compactThreads = (gmailData.threads || []).slice(0, 15).map(thread => {
    const latest = thread.latest || {};
    const previousOutbound = [...(thread.messages || [])].reverse()
      .find(message => message.fromInspectology);
    return {
      threadId: thread.id,
      subject: latest.subject,
      from: latest.from,
      date: latest.date,
      latestBody: latest.body || latest.snippet,
      alreadyReplied: thread.alreadyReplied,
      messageCount: thread.messageCount,
      previousInspectologyReply: previousOutbound
        ? (previousOutbound.body || previousOutbound.snippet).slice(0, 2200)
        : ''
    };
  });

  const instructions = [
    'You are IVY, Inspectology Virtual Operations Assistant, operating in Gmail Shadow Mode.',
    'Analyze inbox threads only. You cannot send, modify, archive, label, delete, or otherwise change Gmail.',
    'Return one JSON array only, with no markdown or commentary.',
    'Return one object for each supplied thread, preserving threadId.',
    'Use keys exactly: threadId, category, actionNeeded, priority, summary, suggestedReply, confidence, rationale.',
    'Allowed category values: Scheduling / Access, Cancellation, Payment / Billing, Quote / Availability, Vendor Coordination, Vendor Document, Client / Agent Question, Complaint / Issue, System Notification, Marketing / Junk, Other.',
    'actionNeeded must be true only when Inspectology staff should reasonably do something based on the latest message.',
    'If alreadyReplied is true and the latest message is from Inspectology, actionNeeded should normally be false.',
    'Vendor reports, invoices, booking confirmations, automated vendor notices, system notifications, marketing, and junk normally do not need an administrative reply.',
    'For cancellations, complaints, refunds, legal issues, inspection findings, pricing exceptions, or ambiguous situations: never recommend auto-send. Provide a cautious suggestedReply only if a staff-reviewed reply would help.',
    'suggestedReply must be an empty string when no reply is needed.',
    'Do not invent policies, prices, availability, appointment times, inspection findings, payment methods, or facts not present in the supplied thread.',
    'Use confidence as a number from 0 to 1.',
    'Keep summary and rationale concise.'
  ].join(' ');

  const body = JSON.stringify({
    model: config.ai.model,
    store: false,
    max_output_tokens: 2600,
    instructions,
    input: [{
      role: 'user',
      content: [{
        type: 'input_text',
        text: JSON.stringify({
          mailbox: gmailData.mailbox,
          threads: compactThreads
        })
      }]
    }]
  });

  const response = await requestJson(
    'https://api.openai.com/v1/responses',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.ai.apiKey}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      },
      timeout: 45_000
    },
    body,
    2_000_000
  );

  if (response.statusCode < 200 || response.statusCode > 299 || !response.json) {
    const message = response.json?.error?.message || `OpenAI returned HTTP ${response.statusCode}`;
    throw new Error(message);
  }

  const output = openAiOutputText(response.json).trim();
  const arrayText = output.match(/\[[\s\S]*\]/)?.[0] || '';
  if (!arrayText) throw new Error('IVY inbox analysis returned no JSON array');

  let analysis;
  try {
    analysis = JSON.parse(arrayText);
  } catch {
    throw new Error('IVY inbox analysis returned invalid JSON');
  }

  const byThread = new Map(
    (Array.isArray(analysis) ? analysis : [])
      .filter(item => item && item.threadId)
      .map(item => [String(item.threadId), item])
  );

  return (gmailData.threads || []).map(thread => {
    const item = byThread.get(thread.id) || {};
    const latest = thread.latest || {};
    return {
      threadId: thread.id,
      messageId: latest.id || '',
      from: latest.from || '',
      subject: latest.subject || '',
      receivedAt: latest.internalDate ? new Date(latest.internalDate).toISOString() : '',
      category: String(item.category || 'Other'),
      actionNeeded: Boolean(item.actionNeeded),
      priority: String(item.priority || 'Normal'),
      summary: String(item.summary || latest.snippet || '').slice(0, 1200),
      suggestedReply: String(item.suggestedReply || '').slice(0, 4000),
      confidence: Math.max(0, Math.min(1, Number(item.confidence || 0))),
      rationale: String(item.rationale || '').slice(0, 1200),
      alreadyReplied: Boolean(thread.alreadyReplied),
      messageCount: thread.messageCount
    };
  });
}

async function googleDriveListChildren(accessToken, parentId) {
  const params = new URLSearchParams({
    q: `'${parentId}' in parents and trashed = false`,
    pageSize: '1000',
    fields: 'files(id,name,mimeType,size,createdTime,modifiedTime,webViewLink)',
    supportsAllDrives: 'true',
    includeItemsFromAllDrives: 'true'
  });
  const url = new URL(`https://www.googleapis.com/drive/v3/files?${params.toString()}`);
  const response = await requestJson(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${accessToken}`, Accept: 'application/json' },
    timeout: 15_000
  });
  if (response.statusCode < 200 || response.statusCode > 299 || !Array.isArray(response.json?.files)) {
    const message = response.json?.error?.message || `Google Drive returned HTTP ${response.statusCode}`;
    throw new Error(message);
  }
  return response.json.files;
}

function normalizeDriveMatchText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function dateToBackupLabels(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ''))) return [];
  const [year, month, day] = String(value).split('-');
  const m = String(Number(month));
  const d = String(Number(day));
  return [
    `${month}/${day}/${year}`,
    `${m}/${d}/${year}`,
    `${year}-${month}-${day}`
  ];
}

async function findGoogleDriveBackup(config, runtimeOidcToken, address, date) {
  const token = await googleDriveAccessToken(config, runtimeOidcToken);
  const rootFiles = await googleDriveListChildren(token, config.googleDrive.backupFolderId);
  const street = String(address || '').split(',')[0].trim();
  const normalizedStreet = normalizeDriveMatchText(street);
  const dateLabels = dateToBackupLabels(date);

  const folders = rootFiles.filter(file =>
    file.mimeType === 'application/vnd.google-apps.folder'
  );

  const folder = folders.find(file => {
    const name = String(file.name || '');
    return normalizeDriveMatchText(name).includes(normalizedStreet) &&
      dateLabels.some(label => name.includes(label));
  }) || null;

  if (!folder) return { token, folder: null, files: [], pdfs: [], fullReport: null, summaryReport: null };

  const files = await googleDriveListChildren(token, folder.id);
  const pdfs = files.filter(file => file.mimeType === 'application/pdf');
  const fullReport = pdfs.find(file =>
    /inspectology home inspection report/i.test(file.name || '') &&
    !/-summary\.pdf$/i.test(file.name || '')
  ) || null;
  const summaryReport = pdfs.find(file => /-summary\.pdf$/i.test(file.name || '')) || null;

  return { token, folder, files, pdfs, fullReport, summaryReport };
}

function googleDriveDownloadFile(accessToken, fileId, maxBytes = 30_000_000) {
  const id = encodeURIComponent(String(fileId || ''));
  const url = new URL(`https://www.googleapis.com/drive/v3/files/${id}?alt=media&supportsAllDrives=true`);

  return new Promise((resolve, reject) => {
    const request = https.get(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      timeout: 30_000
    }, response => {
      if (response.statusCode < 200 || response.statusCode > 299) {
        const statusCode = Number(response.statusCode || 0);
        response.resume();
        reject(new Error(`Google Drive file download returned HTTP ${statusCode}`));
        return;
      }

      const chunks = [];
      let bytes = 0;
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          reject(new Error('Inspection report PDF exceeded the AI file size limit'));
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => resolve(Buffer.concat(chunks)));
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new Error('Google Drive file download timed out')));
    request.on('error', reject);
  });
}

async function sendResendTextEmail({ apiKey, from, to, subject, text }) {
  if (!apiKey || !from || !to) return { sent: false, reason: 'not_configured' };

  const requestBody = JSON.stringify({
    from,
    to: [to],
    subject,
    text
  });

  const response = await requestJson(
    'https://api.resend.com/emails',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(requestBody)
      },
      timeout: 15_000
    },
    requestBody,
    300_000
  );

  if (response.statusCode < 200 || response.statusCode > 299) {
    return { sent: false, reason: 'provider_error' };
  }

  return { sent: true };
}

async function sendAdminSignInCode(config, email, code) {
  const auth = config.adminAuth || {};
  try {
    await sendIvyEmail(config.operations, {
      to: email,
      subject: 'Your IVY sign-in code',
      text: [
        'Use this code to sign in to IVY:',
        '',
        code,
        '',
        `This code expires in ${Math.round(auth.codeTtlSeconds / 60)} minutes.`,
        'If you did not request this code, you can ignore this email.'
      ].join('\n')
    });
    return { sent: true };
  } catch (error) {
    return { sent: false, reason: 'provider_error' };
  }
}

async function sendAdminSecurityNotice(config, email) {
  const auth = config.adminAuth || {};
  if (!auth.securityEmail) return { sent: false, reason: 'not_configured' };
  return sendResendTextEmail({
    apiKey: auth.resendApiKey,
    from: auth.from,
    to: auth.securityEmail,
    subject: 'Inspectology Admin sign-in',
    text: [
      'An administrator signed in to the Inspectology Agent Dashboard.',
      '',
      `Admin: ${email}`,
      `Time: ${new Date().toISOString()}`,
      '',
      'If this was unexpected, review admin access immediately.'
    ].join('\n')
  });
}

async function sendProfileChangeNotification(config, connectionId, agent, changes) {
  const email = config.profileNotifications || {};
  if (!email.resendApiKey || !email.to || !email.from) {
    return { sent: false, reason: 'not_configured' };
  }

  const labels = {
    firstName: 'First name',
    lastName: 'Last name',
    agency: 'Brokerage / agency',
    phone: 'Phone',
    email: 'Email',
    city: 'City',
    state: 'State'
  };

  const changedLines = changes.map(change =>
    `${labels[change.field] || change.field}: "${change.oldValue || '(blank)'}" → "${change.newValue || '(blank)'}"`
  );

  const agentName = [agent.firstName, agent.lastName].filter(Boolean).join(' ') || 'Agent';
  const message = [
    'An agent updated information in the Inspectology Agent Dashboard.',
    '',
    `Agent: ${agentName}`,
    `Spectora connection ID: ${connectionId}`,
    `Current Spectora email: ${agent.email || '(none)'}`,
    '',
    'Requested profile updates:',
    ...changedLines,
    '',
    'Please review and update the agent record in Spectora as appropriate.'
  ].join('\n');

  const requestBody = JSON.stringify({
    from: email.from,
    to: [email.to],
    subject: `Agent profile update requested: ${agentName}`,
    text: message
  });

  const response = await requestJson(
    'https://api.resend.com/emails',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${email.resendApiKey}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(requestBody)
      },
      timeout: 15_000
    },
    requestBody,
    300_000
  );

  if (response.statusCode < 200 || response.statusCode > 299) {
    return { sent: false, reason: 'provider_error' };
  }

  return { sent: true };
}

function openAiOutputText(payload) {
  const parts = [];
  for (const item of payload?.output || []) {
    if (item?.type !== 'message') continue;
    for (const content of item.content || []) {
      if (content?.type === 'output_text' && content.text) parts.push(content.text);
    }
  }
  return parts.join('\n').trim();
}

async function askIvyOperations(config, prompt, identity, activity, exceptions) {
  if (!config.ai.apiKey) throw authError('IVY AI is not configured yet', 503);

  const cleanPrompt = String(prompt || '').trim().slice(0, 800);
  if (!cleanPrompt) throw authError('Enter a command for IVY', 400);

  const operationalContext = {
    currentTime: new Date().toISOString(),
    staffEmail: String(identity?.email || ''),
    recentVendorActivity: activity.slice(0, 40),
    openExceptions: exceptions.slice(0, 40)
  };

  const instructions = [
    'You are IVY, the Inspectology Virtual Operations Assistant.',
    'This is the staff mobile command center.',
    'Answer only from the operational context supplied in this request.',
    'Be concise, practical, and conversational.',
    'Use plain text only. Do not use Markdown formatting, asterisks, headings, tables, or code fences.',
    'You can answer questions about recent vendor reports, vendor activity, statuses, property addresses, and open exceptions.',
    'This first mobile command version is read-only.',
    'Do not claim that you sent an email, replied to a message, changed Spectora, uploaded a file, resolved an exception, scheduled anything, or took another external action.',
    'If the staff member asks you to perform an action, clearly say that action commands are not enabled in the mobile command center yet and that no action was taken.',
    'Do not invent missing report, email, client, inspection, or vendor information.',
    'If the requested information is outside the supplied context, say what is missing.'
  ].join(' ');

  const requestBody = JSON.stringify({
    model: config.ai.model,
    store: false,
    max_output_tokens: 650,
    instructions,
    input: [{
      role: 'user',
      content: [{
        type: 'input_text',
        text: [
          'Operational context:',
          JSON.stringify(operationalContext),
          '',
          'Staff command:',
          cleanPrompt
        ].join('\n')
      }]
    }]
  });

  const response = await requestJson(
    'https://api.openai.com/v1/responses',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.ai.apiKey}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(requestBody)
      },
      timeout: 45_000
    },
    requestBody,
    1_000_000
  );

  if (response.statusCode < 200 || response.statusCode > 299 || !response.json) {
    const message = response.json?.error?.message || `OpenAI returned HTTP ${response.statusCode}`;
    throw new Error(message);
  }

  const answer = openAiOutputText(response.json);
  if (!answer) throw new Error('IVY returned an empty answer');

  return {
    answer,
    model: response.json.model || config.ai.model
  };
}

async function askOpenAiAboutReport(config, pdfBuffer, filename, question, history, inspection) {
  if (!config.ai.apiKey) throw authError('Inspectology AI is not configured yet', 503);

  const recentHistory = (Array.isArray(history) ? history : [])
    .slice(-6)
    .map(item => ({
      role: item?.role === 'assistant' ? 'assistant' : 'user',
      text: String(item?.text || '').slice(0, 2000)
    }))
    .filter(item => item.text);

  const context = recentHistory.length
    ? recentHistory.map(item => `${item.role === 'assistant' ? 'Previous answer' : 'Previous question'}: ${item.text}`).join('\n\n')
    : 'No previous conversation context.';

  const instructions = [
    'You are Inspectology AI, a report-grounded assistant for a real estate agent.',
    'Use only the attached Inspectology inspection report as the factual source for property-specific answers.',
    'If the report does not state something, say that it is not stated in the report. Never guess.',
    'Do not advise whether a buyer should purchase, cancel, renegotiate, or make a legal or contractual decision.',
    'Do not invent repair prices, urgency, code violations, diagnoses, contractor conclusions, or severity labels that are not supported by the report.',
    'Clearly distinguish the inspector\'s written observation or recommendation from your own plain-language explanation.',
    'Whenever possible, cite the exact report section number and heading, such as "12.2.1 Attic - Structure & Sheathing".',
    'For broad questions such as major concerns, key findings, biggest issues, or summary: group related findings into short categories that fit the actual report, such as Water / Moisture, Electrical / Safety, Roof / Exterior, Plumbing, HVAC, or Other Notable Findings. Only include categories that are relevant.',
    'Within those grouped summaries, place first the findings that the report itself describes with stronger safety, active leak, fire, shock, moisture, inoperable safety mechanism, missing safety device, or similar language. Do not independently label an item major or severe if the report does not support that characterization.',
    'Avoid repeating the same defect in multiple places unless the different locations materially matter.',
    'Keep grouped summaries concise. Prefer the most useful 6 to 10 findings, then mention that additional documented items are available in the full report if relevant.',
    'Use simple plain-text headings and bullet points. Do not use markdown bold markers, tables, or code formatting.',
    'Keep answers useful to an agent, concise, and easy to relay to a client.',
    'End broad summaries with a brief reminder that the listed items come from the inspector\'s report and that the complete report, photos, limitations, and recommendations should be reviewed for context.'
  ].join(' ');

  const requestBody = JSON.stringify({
    model: config.ai.model,
    store: false,
    max_output_tokens: 1100,
    instructions,
    input: [{
      role: 'user',
      content: [
        {
          type: 'input_file',
          filename: String(filename || 'inspection-report.pdf').slice(0, 180),
          file_data: `data:application/pdf;base64,${pdfBuffer.toString('base64')}`
        },
        {
          type: 'input_text',
          text: [
            `Inspection: ${inspection.location || 'Property'}`,
            `Inspection date: ${inspection.date || ''}`,
            context,
            `Current question: ${question}`
          ].join('\n\n')
        }
      ]
    }]
  });

  const response = await requestJson(
    'https://api.openai.com/v1/responses',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.ai.apiKey}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(requestBody)
      },
      timeout: 45_000
    },
    requestBody,
    2_000_000
  );

  if (response.statusCode < 200 || response.statusCode > 299 || !response.json) {
    const message = response.json?.error?.message || `OpenAI returned HTTP ${response.statusCode}`;
    throw new Error(message);
  }

  const answer = openAiOutputText(response.json);
  if (!answer) throw new Error('Inspectology AI returned an empty answer');

  return {
    answer,
    model: response.json.model || config.ai.model,
    usage: response.json.usage || null
  };
}

async function extractIvyPdfFacts(config, pdfBuffer, filename, vendorName = '') {
  if (!config.ai.apiKey || !pdfBuffer?.length) return null;

  const instructions = [
    'Extract operational facts from this vendor PDF for Inspectology.',
    'Use only information explicitly printed in the PDF. Never infer or guess.',
    'Return one JSON object only, with no markdown and no surrounding commentary.',
    'Use these keys exactly: propertyAddress, projectName, invoiceNumber, totalDue, completedDate, reportType.',
    'propertyAddress should be the job, service, or property address, including city, state, and ZIP when printed.',
    'Do not use Inspectology billing or mailing addresses as propertyAddress.',
    'projectName should preserve the printed project or job name when present.',
    'invoiceNumber should preserve the printed invoice number.',
    'totalDue should be a number without a dollar sign when explicitly shown, otherwise null.',
    'completedDate should preserve the printed completed or report date when present.',
    'reportType should be a short factual label from the document, such as Well Yield, Water Test Results, Septic Inspection, or Environmental Lab Report.',
    'Use an empty string for unavailable text fields and null for unavailable totalDue.'
  ].join(' ');

  const requestBody = JSON.stringify({
    model: config.ai.model,
    store: false,
    max_output_tokens: 450,
    instructions,
    input: [{
      role: 'user',
      content: [
        {
          type: 'input_file',
          filename: String(filename || 'vendor-document.pdf').slice(0, 180),
          file_data: `data:application/pdf;base64,${pdfBuffer.toString('base64')}`
        },
        {
          type: 'input_text',
          text: `Vendor: ${String(vendorName || '').slice(0, 120)}`
        }
      ]
    }]
  });

  const response = await requestJson(
    'https://api.openai.com/v1/responses',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.ai.apiKey}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(requestBody)
      },
      timeout: 45_000
    },
    requestBody,
    2_000_000
  );

  if (response.statusCode < 200 || response.statusCode > 299 || !response.json) {
    const message = response.json?.error?.message || `OpenAI returned HTTP ${response.statusCode}`;
    throw new Error(message);
  }

  const output = openAiOutputText(response.json).trim();
  const objectText = output.match(/\{[\s\S]*\}/)?.[0] || '';
  if (!objectText) throw new Error('IVY PDF fact extraction returned no JSON object');

  let parsed;
  try {
    parsed = JSON.parse(objectText);
  } catch {
    throw new Error('IVY PDF fact extraction returned invalid JSON');
  }

  const hasTotalDue = parsed?.totalDue !== null && parsed?.totalDue !== undefined && parsed?.totalDue !== '';
  const totalDue = hasTotalDue ? Number(parsed.totalDue) : null;
  return {
    propertyAddress: String(parsed?.propertyAddress || '').trim().slice(0, 300),
    projectName: String(parsed?.projectName || '').trim().slice(0, 240),
    invoiceNumber: String(parsed?.invoiceNumber || '').trim().slice(0, 120),
    totalDue: Number.isFinite(totalDue) ? totalDue : null,
    completedDate: String(parsed?.completedDate || '').trim().slice(0, 80),
    reportType: String(parsed?.reportType || '').trim().slice(0, 120)
  };
}

function assertCompanyScope(records, companyId) {
  for (const record of records) {
    const attributeId = record?.attributes?.company_id;
    if (String(attributeId ?? '') !== String(companyId)) {
      throw authError('Upstream company scope mismatch', 403);
    }
    if (record.relationships && Object.hasOwn(record.relationships, 'company')) {
      const relationship = record.relationships.company;
      const resource = relationship?.data;
      if (!resource || Array.isArray(resource) || typeof resource !== 'object' || resource.type !== 'company' || String(resource.id ?? '') !== String(companyId)) {
        throw authError('Upstream company relationship mismatch', 403);
      }
    }
  }
}

function assertRecordId(record, expectedId, label) {
  if (!record || String(record.id ?? '') !== expectedId) throw authError(`Upstream ${label} identifier mismatch`, 403);
}

function relationshipId(record, name, expectedType, allowNull = false) {
  const relationship = record?.relationships?.[name];
  if (!relationship || !Object.hasOwn(relationship, 'data')) throw authError(`Upstream ${name} relationship missing`, 403);
  if (relationship.data === null && allowNull) return null;
  if (!relationship.data || Array.isArray(relationship.data) || typeof relationship.data !== 'object') {
    throw authError(`Upstream ${name} relationship ambiguous`, 403);
  }
  const { id, type } = relationship.data;
  if (type !== expectedType) throw authError(`Upstream ${name} relationship type mismatch`, 403);
  if (typeof id !== 'string' || id === '') throw authError(`Upstream ${name} relationship identifier missing`, 403);
  return id;
}

// Spectora may include unrelated connections in a filtered collection.
// Validate company and relationship structure before selecting either agent role.
function inspectionsForAgent(records, companyId, connectionId) {
  validatedPositiveDecimalId(connectionId, 'Spectora connection ID');
  return records.filter(record => {
    if (Object.hasOwn(record?.attributes || {}, 'company_id') && String(record.attributes.company_id ?? '') !== String(companyId)) {
      throw authError('Upstream inspection company attribute mismatch', 403);
    }
    if (String(relationshipId(record, 'company', 'company') ?? '') !== String(companyId)) throw authError('Upstream inspection company scope mismatch', 403);
    const buyingAgentId = relationshipId(record, 'buying_agent', 'connection', true);
    const sellingAgentId = relationshipId(record, 'selling_agent', 'connection', true);
    return buyingAgentId === connectionId || sellingAgentId === connectionId;
  });
}

function mapInspection(insp) {
  const attrs = insp.attributes || {};
  const parsedDate = attrs.datetime ? new Date(attrs.datetime) : null;
  const date = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate.toISOString().slice(0, 10) : '';

  const fullAddress = [
    attrs.property_address,
    attrs.property_full_address,
    attrs.address
  ].find(value => typeof value === 'string' && value.trim());

  const street = [
    attrs.property_street,
    attrs.property_street_address,
    attrs.street_address,
    attrs.address_line_1
  ].find(value => typeof value === 'string' && value.trim());

  const city = attrs.property_city || attrs.city || '';
  const state = attrs.property_state || attrs.state || '';
  const zip = attrs.property_zip || attrs.property_zip_code || attrs.zip || '';

  const locality = [
    [city, state].filter(Boolean).join(', '),
    zip
  ].filter(Boolean).join(' ');

  const location = fullAddress
    ? fullAddress.trim()
    : [street, locality].filter(Boolean).join(', ') || 'Location unavailable';

  return {
    id: String(insp.id || ''),
    date,
    datetime: attrs.datetime || '',
    location,
    services: [attrs.service_names, attrs.service_add_on_names].filter(Boolean).join(' + '),
    inspector: attrs.inspector_name || '',
    status: attrs.canceled_at ? 'Canceled' : (attrs.published_at ? 'Report Published' : 'Scheduled'),
    published: Boolean(attrs.published_at),
    canceled: Boolean(attrs.canceled_at),
    spectoraUrl: attrs.slug
      ? `https://portal.spectora.com/inspection/${encodeURIComponent(String(attrs.slug))}`
      : ''
  };
}

function validEmail(value) {
  const email = String(value || '').trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : '';
}

function collectStringFields(value, prefix = '', depth = 0, output = []) {
  if (depth > 4 || value == null) return output;

  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    output.push({ path: prefix, value: String(value) });
    return output;
  }

  if (Array.isArray(value)) {
    value.slice(0, 20).forEach((item, index) =>
      collectStringFields(item, `${prefix}[${index}]`, depth + 1, output)
    );
    return output;
  }

  if (typeof value === 'object') {
    Object.entries(value).slice(0, 80).forEach(([key, child]) => {
      const path = prefix ? `${prefix}.${key}` : key;
      collectStringFields(child, path, depth + 1, output);
    });
  }

  return output;
}

function resourceDisplayName(resource, fallback = '') {
  const attrs = resource?.attributes || {};
  const direct = [
    attrs.inspector_name,
    attrs.full_name,
    attrs.name,
    [attrs.first_name, attrs.last_name].filter(Boolean).join(' ')
  ].find(value => typeof value === 'string' && value.trim());

  return String(direct || fallback || '').trim();
}

const INSPECTOR_EMAIL_DIRECTORY = Object.freeze({
  'tiffany mercer': { name: 'Tiffany Mercer', email: 'tmercer@inspect-ology.com' },
  'joe heyne': { name: 'Joe Heyne', email: 'jheyne@inspect-ology.com' },
  'gregg rhodes': { name: 'Gregg Rhodes', email: 'grhodes@inspect-ology.com' },
  'mark kahan': { name: 'Mark Kahan', email: 'mkahan@inspect-ology.com' },
  'nick dinsmore': { name: 'Nick Dinsmore', email: 'ndinsmore@inspect-ology.com' },
  'jordan bird': { name: 'Jordan Bird', email: 'jordanbird@inspect-ology.com' }
});

function fallbackInspectorContacts(detail) {
  const inspectorName = String(detail?.data?.attributes?.inspector_name || '').trim().toLowerCase();
  if (!inspectorName) return [];

  return Object.entries(INSPECTOR_EMAIL_DIRECTORY)
    .filter(([name]) => inspectorName.includes(name))
    .map(([, contact]) => ({ ...contact }));
}

function mergeInspectorContacts(primary, fallback) {
  const merged = [];
  const seen = new Set();

  for (const contact of [...(primary || []), ...(fallback || [])]) {
    const email = validEmail(contact?.email);
    if (!email) continue;
    const key = email.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push({
      name: String(contact?.name || '').trim(),
      email
    });
  }

  return merged.slice(0, 8);
}

function inspectorContactsFromDetail(detail) {
  const inspection = detail?.data || {};
  const fallbackName = String(inspection.attributes?.inspector_name || '').trim();
  const contacts = [];
  const seenEmails = new Set();

  const addFromFields = (fields, name, requireInspectorPath = false) => {
    for (const field of fields) {
      if (!/email/i.test(field.path)) continue;
      if (requireInspectorPath && !/inspector/i.test(field.path)) continue;
      const email = validEmail(field.value);
      if (!email || seenEmails.has(email.toLowerCase())) continue;
      seenEmails.add(email.toLowerCase());
      contacts.push({ name: name || fallbackName, email });
    }
  };

  addFromFields(
    collectStringFields(inspection.attributes || {}),
    fallbackName,
    true
  );

  const assignmentRefs = Array.isArray(inspection.relationships?.assignments?.data)
    ? inspection.relationships.assignments.data
    : [];
  const assignmentKeys = new Set(
    assignmentRefs.map(ref => `${String(ref?.type || '')}:${String(ref?.id || '')}`)
  );
  const included = Array.isArray(detail?.included) ? detail.included : [];
  const byKey = new Map(included.map(resource => [
    `${String(resource?.type || '')}:${String(resource?.id || '')}`,
    resource
  ]));

  const assignments = included.filter(resource =>
    resource?.type === 'assignment' &&
    assignmentKeys.has(`assignment:${String(resource.id || '')}`)
  );

  for (const assignment of assignments) {
    const assignmentName = resourceDisplayName(assignment, fallbackName);
    addFromFields(
      collectStringFields(assignment.attributes || {}),
      assignmentName,
      false
    );

    for (const relationship of Object.values(assignment.relationships || {})) {
      const data = relationship?.data;
      const refs = Array.isArray(data) ? data : (data ? [data] : []);

      for (const ref of refs) {
        const type = String(ref?.type || '');
        if (!/(inspector|user|profile|employee|staff)/i.test(type)) continue;
        const related = byKey.get(`${type}:${String(ref?.id || '')}`);
        if (!related) continue;
        addFromFields(
          collectStringFields(related.attributes || {}),
          resourceDisplayName(related, assignmentName),
          false
        );
      }
    }
  }

  return contacts.slice(0, 8);
}

function readUpstreamJson(response, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let exceeded = false;
    response.on('data', chunk => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        exceeded = true;
        reject(new Error('Spectora API response exceeded size limit'));
        response.destroy();
      } else {
        chunks.push(chunk);
      }
    });
    response.on('end', () => {
      if (exceeded) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(new Error('Spectora API returned malformed JSON')); }
    });
    response.on('error', reject);
  });
}

function createHttpsUpstream(config, transport = https) {
  return async (endpoint,stage) => {
    const source=usage.label(stage);
    await guard.reserve(source);
    let received;
    try { return await new Promise((resolve, reject) => {
    const url = new URL(endpoint, SPECTORA_ORIGIN);
    if (url.origin !== SPECTORA_ORIGIN) return reject(new Error('Unapproved upstream origin'));
    const request = transport.get(url, {
      headers: { 'User-Agent': 'Inspectology/'+source.replaceAll(' ','-'), Authorization: `Bearer ${config.apiKey}`, Accept: 'application/json' },
      timeout: config.upstreamTimeoutMs
    }, response => {
      received=response;
      if (response.statusCode < 200 || response.statusCode > 299) {
        response.resume();
        if(response.statusCode===429 && !source.startsWith('IVY ')){
          guard.pause('*',900000);
          reject(guard.limitError());
        } else reject(new UpstreamHttpError(response.statusCode));
        return;
      }
      readUpstreamJson(response, config.upstreamMaxBytes).then(resolve, reject);
    });
    request.on('timeout', () => request.destroy(new Error('Spectora API timeout')));
    request.on('error', reject);
  }); } finally {
      await usage.count(usage.label(stage),received?.statusCode||0,received?.headers);
    }
  };
}

function query(pathname, filters) {
  const params = new URLSearchParams(filters);
  return `${pathname}?${params.toString().replace(/%5B/g, '[').replace(/%5D/g, ']')}`;
}
function fetchPublishedSpectoraReport(reportUrl, options = {}) {
  const maxBytes = options.maxBytes || 2_000_000;
  let url;
  try { url = new URL(reportUrl); }
  catch { return Promise.reject(authError('Invalid Spectora report URL', 400)); }

  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'reports.spectora.com' ||
    !/^\/v\/reports\/[0-9a-fA-F-]{36}$/.test(url.pathname)
  ) {
    return Promise.reject(authError('Only published reports.spectora.com report links are allowed', 400));
  }

  return new Promise((resolve, reject) => {
    const request = https.get(url, {
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        'User-Agent': 'Inspectology-Agent-Dashboard/1.0'
      },
      timeout: 15_000
    }, response => {
      const statusCode = Number(response.statusCode || 0);

      if (statusCode >= 300 && statusCode < 400 && response.headers.location) {
        response.resume();
        let next;
        try { next = new URL(response.headers.location, url); }
        catch { reject(new Error('Published report returned an invalid redirect')); return; }

        if (next.protocol !== 'https:' || next.hostname !== 'reports.spectora.com') {
          reject(new Error('Published report redirected outside reports.spectora.com'));
          return;
        }
        fetchPublishedSpectoraReport(next.href, options).then(resolve, reject);
        return;
      }

      const chunks = [];
      let bytes = 0;
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          reject(new Error('Published report page exceeded size limit'));
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        resolve({
          statusCode,
          contentType: String(response.headers['content-type'] || ''),
          body,
          finalUrl: url.href
        });
      });
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new Error('Published report request timed out')));
    request.on('error', reject);
  });
}

function htmlToPlainText(html) {
  return String(html || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}
function reportUuidFromPublishedUrl(reportUrl) {
  let url;
  try { url = new URL(reportUrl); }
  catch { throw authError('Invalid Spectora report URL', 400); }

  if (url.protocol !== 'https:' || url.hostname !== 'reports.spectora.com') {
    throw authError('Only reports.spectora.com URLs are allowed', 400);
  }

  const match = url.pathname.match(/^\/v\/reports\/([0-9a-fA-F-]{36})$/);
  if (!match) throw authError('Spectora report URL does not contain a valid report UUID', 400);
  return match[1];
}

function fetchHermesPublicReport(reportUrl, options = {}) {
  const reportUuid = reportUuidFromPublishedUrl(reportUrl);
  const maxBytes = options.maxBytes || 8_000_000;
  const url = new URL(`https://changeset-api.hermes.prod.spectora.com/api/v1/public/reports/${encodeURIComponent(reportUuid)}`);

  return new Promise((resolve, reject) => {
    const request = https.get(url, {
      headers: {
        Accept: 'application/json,text/plain,*/*',
        Origin: 'https://reports.spectora.com',
        Referer: reportUrl,
        'User-Agent': 'Inspectology-Agent-Dashboard/1.0'
      },
      timeout: 20_000
    }, response => {
      const chunks = [];
      let bytes = 0;
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          reject(new Error('Hermes public report response exceeded size limit'));
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(body); } catch {}
        resolve({
          reportUuid,
          statusCode: Number(response.statusCode || 0),
          contentType: String(response.headers['content-type'] || ''),
          body,
          json
        });
      });
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new Error('Hermes public report request timed out')));
    request.on('error', reject);
  });
}

function summarizeJsonShape(value, maxKeys = 120) {
  const found = new Set();
  const stack = [{ value, path: '$', depth: 0 }];

  while (stack.length && found.size < maxKeys) {
    const current = stack.shift();
    const item = current.value;
    if (current.depth > 4 || item == null) continue;

    if (Array.isArray(item)) {
      found.add(`${current.path}[]`);
      for (const child of item.slice(0, 3)) {
        stack.push({ value: child, path: `${current.path}[]`, depth: current.depth + 1 });
      }
      continue;
    }

    if (typeof item === 'object') {
      for (const [key, child] of Object.entries(item)) {
        const childPath = `${current.path}.${key}`;
        found.add(childPath);
        stack.push({ value: child, path: childPath, depth: current.depth + 1 });
        if (found.size >= maxKeys) break;
      }
    }
  }

  return [...found];
}

function isAllowedSpectoraAssetHost(hostname) {
  return hostname === 'reports.spectora.com' || hostname.endsWith('.spectora.com');
}

function fetchSpectoraPublicAsset(assetUrl, options = {}) {
  const maxBytes = options.maxBytes || 12_000_000;
  let url;
  try { url = new URL(assetUrl); }
  catch { return Promise.reject(authError('Invalid Spectora asset URL', 400)); }

  if (url.protocol !== 'https:' || !isAllowedSpectoraAssetHost(url.hostname)) {
    return Promise.reject(authError('Only public Spectora assets are allowed', 400));
  }

  return new Promise((resolve, reject) => {
    const request = https.get(url, {
      headers: {
        Accept: 'application/javascript,text/javascript,text/plain,*/*',
        'User-Agent': 'Inspectology-Agent-Dashboard/1.0'
      },
      timeout: 15_000
    }, response => {
      const statusCode = Number(response.statusCode || 0);

      if (statusCode >= 300 && statusCode < 400 && response.headers.location) {
        response.resume();
        let next;
        try { next = new URL(response.headers.location, url); }
        catch { reject(new Error('Spectora asset returned an invalid redirect')); return; }
        if (next.protocol !== 'https:' || !isAllowedSpectoraAssetHost(next.hostname)) {
          reject(new Error('Spectora asset redirected outside approved Spectora hosts'));
          return;
        }
        fetchSpectoraPublicAsset(next.href, options).then(resolve, reject);
        return;
      }

      const chunks = [];
      let bytes = 0;
      response.on('data', chunk => {
        bytes += chunk.length;
        if (bytes > maxBytes) {
          reject(new Error('Spectora asset exceeded size limit'));
          response.destroy();
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        resolve({
          statusCode,
          contentType: String(response.headers['content-type'] || ''),
          body: Buffer.concat(chunks).toString('utf8'),
          finalUrl: url.href
        });
      });
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new Error('Spectora asset request timed out')));
    request.on('error', reject);
  });
}

function extractScriptSources(html, baseUrl) {
  const urls = [];
  const seen = new Set();
  const regex = /<script\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi;
  let match;
  while ((match = regex.exec(String(html || ''))) !== null) {
    try {
      const resolved = new URL(match[1], baseUrl);
      if (!seen.has(resolved.href)) {
        seen.add(resolved.href);
        urls.push(resolved.href);
      }
    } catch {}
  }
  return urls;
}

function scanHermesUsage(source) {
  const text = String(source || '');
  const results = [];
  const seen = new Set();
  const needles = [
    'VITE_HERMES_API_URL',
    'changeset-api.hermes.prod.spectora.com',
    '/api/v2/',
    'sample_reports',
    'client_report',
    'user_report',
    'Authorization',
    'Bearer',
    'id_token',
    'access_token',
    'validate_access_token',
    'report_view_id',
    'report_views',
    'AUTH_MISSING'
  ];

  for (const needle of needles) {
    let from = 0;
    let hits = 0;
    while (hits < 12) {
      const index = text.indexOf(needle, from);
      if (index === -1) break;
      const start = Math.max(0, index - 1200);
      const end = Math.min(text.length, index + needle.length + 1800);
      const snippet = text.slice(start, end).replace(/\s+/g, ' ').slice(0, 3000);
      const key = snippet.slice(0, 220);
      if (!seen.has(key)) {
        seen.add(key);
        results.push({ needle, snippet });
      }
      from = index + needle.length;
      hits += 1;
    }
  }

  return results.slice(0, 40);
}

function scanBundleEndpointCandidates(source) {
  const text = String(source || '');
  const endpointCandidates = new Set();
  const likelyApiPaths = new Set();
  const callContexts = [];
  const seenContext = new Set();

  const addContext = (label, index, radius = 700) => {
    const start = Math.max(0, index - radius);
    const end = Math.min(text.length, index + radius);
    const snippet = text.slice(start, end).replace(/\s+/g, ' ').slice(0, 1800);
    const key = snippet.slice(0, 220);
    if (!seenContext.has(key)) {
      seenContext.add(key);
      callContexts.push({ label, snippet });
    }
  };

  for (const match of text.matchAll(/https:\/\/[^"'\s)]+/gi)) {
    const value = match[0].replace(/[\\,;]+$/, '');
    if (
      /changeset-api\.hermes\.prod\.spectora\.com/i.test(value) ||
      /reports?\.spectora\.com/i.test(value) ||
      /api[^/]*\.spectora\.com/i.test(value)
    ) {
      endpointCandidates.add(value.slice(0, 300));
      addContext('spectora-host', match.index || 0);
    }
  }

  const pathPatterns = [
    /["'`]((?:\/)?api\/v[0-9]+\/[^"'\`]{1,220})["'`]/gi,
    /["'`]((?:\/)?v[0-9]+\/(?:reports?|inspections?|changesets?|sections?|comments?|findings?|summaries?)[^"'\`]{0,220})["'`]/gi,
    /["'`]((?:\/)?(?:reports?|inspections?|changesets?|sections?|comments?|findings?|summaries?)[^"'\`]{0,220})["'`]/gi
  ];

  for (const regex of pathPatterns) {
    for (const match of text.matchAll(regex)) {
      const value = match[1];
      if (value && value.length < 280) {
        likelyApiPaths.add(value);
        addContext('api-path', match.index || 0, 520);
      }
      if (likelyApiPaths.size >= 160) break;
    }
  }

  const callRegexes = [
    /fetch\s*\(/gi,
    /axios\s*\./gi,
    /\.get\s*\(/gi,
    /\.post\s*\(/gi,
    /\.request\s*\(/gi
  ];

  for (const regex of callRegexes) {
    let hits = 0;
    for (const match of text.matchAll(regex)) {
      const index = match.index || 0;
      const nearby = text.slice(Math.max(0, index - 500), Math.min(text.length, index + 1200));
      if (/(VITE_HERMES_API_URL|changeset-api|api\/v[0-9]+|report|inspection|changeset)/i.test(nearby)) {
        addContext('network-call', index, 900);
        hits += 1;
      }
      if (hits >= 18) break;
    }
  }

  const configNeedles = [
    'VITE_HERMES_API_URL',
    'changeset-api.hermes.prod.spectora.com',
    'sample_reports',
    'client_report',
    'inspection.attributes.slug',
    '/api/v2/'
  ];

  for (const needle of configNeedles) {
    let from = 0;
    let hits = 0;
    while (hits < 8) {
      const index = text.indexOf(needle, from);
      if (index === -1) break;
      addContext(needle, index, 850);
      from = index + needle.length;
      hits += 1;
    }
  }

  return {
    candidates: [...endpointCandidates].slice(0, 80),
    likelyApiPaths: [...likelyApiPaths].slice(0, 160),
    contexts: callContexts.slice(0, 50)
  };
}

function createRateLimiter(config, nowMs) {
  const buckets = new Map();
  return key => {
    const now = nowMs();
    if (buckets.size > 10_000) {
      for (const [id, bucket] of buckets) if (bucket.resetAt <= now) buckets.delete(id);
      if (buckets.size > 10_000) buckets.delete(buckets.keys().next().value);
    }
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) bucket = { count: 0, resetAt: now + config.rateLimitWindowMs };
    bucket.count += 1;
    buckets.set(key, bucket);
    return bucket.count <= config.rateLimitMax;
  };
}

function loadStaticSnapshot(publicDir) {
  const rootStat = fs.lstatSync(publicDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('Public root must be a real directory');
  const publicReal = fs.realpathSync(publicDir);
  const files = new Map();

  function visit(directory, relativeDirectory = '') {
    for (const name of fs.readdirSync(directory)) {
      const absolute = path.join(directory, name);
      const relative = path.join(relativeDirectory, name);
      const stat = fs.lstatSync(absolute);
      if (stat.isSymbolicLink()) throw new Error(`Public tree contains a symlink or non-regular entry: ${relative}`);
      const real = fs.realpathSync(absolute);
      const containment = path.relative(publicReal, real);
      if (containment.startsWith('..') || path.isAbsolute(containment)) throw new Error(`Public tree entry escapes its root: ${relative}`);
      if (stat.isDirectory()) {
        visit(absolute, relative);
        continue;
      }
      if (!stat.isFile()) throw new Error(`Public tree contains a symlink or non-regular entry: ${relative}`);
      const descriptor = fs.openSync(absolute, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      try {
        const opened = fs.fstatSync(descriptor);
        if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) {
          throw new Error(`Public tree entry changed during startup: ${relative}`);
        }
        const key = `/${relative.split(path.sep).join('/')}`;
        const ext = path.extname(relative);
        files.set(key, Object.freeze({
          body: fs.readFileSync(descriptor),
          contentType: MIME_TYPES[ext] || 'application/octet-stream',
          cacheControl: ['.html', '.js', '.css', '.webmanifest'].includes(ext) ? 'no-cache' : 'public, max-age=86400'
        }));
      } finally {
        fs.closeSync(descriptor);
      }
    }
  }

  visit(publicDir);
  return files;
}

function createPortal(options = {}) {
  const config = createConfig(options.env || process.env);
  const staticFiles = loadStaticSnapshot(options.publicDir || PUBLIC_DIR);
  const nowSeconds = options.now || (() => Math.floor(Date.now() / 1000));
  const nowMs = options.nowMs || Date.now;
  const upstreamGet = options.upstreamGet || createHttpsUpstream(config);
  const log = options.log || (entry => process.stdout.write(`${JSON.stringify(entry)}\n`));
  const allowRequest = createRateLimiter(config, nowMs);
  const allowAiRequest = createRateLimiter({
    ...config,
    rateLimitMax: config.ai.rateLimitMax,
    rateLimitWindowMs: config.ai.rateLimitWindowMs
  }, nowMs);
  const allowAdminAuthRequest = createRateLimiter({
    ...config,
    rateLimitMax: config.adminAuth.rateLimitMax,
    rateLimitWindowMs: config.adminAuth.rateLimitWindowMs
  }, nowMs);

  function authorizeAgentRequest(req, connectionId, options = {}) {
    if (config.mode !== 'live') return { grant: 'demo' };

    validatedPositiveDecimalId(connectionId, 'Spectora connection ID');
    const grant = bearerToken(req);
    verifyGrant(grant, connectionId, config.signingSecret, { now: nowSeconds() });

    const key = crypto.createHash('sha256').update(`${grant}:${connectionId}`).digest('hex');
    const allowed = options.ai ? allowAiRequest(key) : allowRequest(key);
    if (!allowed) throw authError(options.ai ? 'AI request rate limit exceeded' : 'Rate limit exceeded', 429);
    return { grant };
  }

  async function fetchUpstream(stage, endpoint) {
    try {
      return await upstreamGet(endpoint,stage);
    } catch (error) {
      error.safeDetail = error instanceof UpstreamHttpError
        ? `${stage} returned HTTP ${error.upstreamStatus}`
        : `${stage} failed: ${error.message}`;
      throw error;
    }
  }

  const dashboardCache=usage.agentCache(nowMs);
  function getAgentPayload(connectionId) {
    return dashboardCache.read(connectionId,()=>guard.context.run({id:connectionId},()=>loadAgentPayload(connectionId)));
  }
  async function loadAgentPayload(connectionId) {
    const sample = applyCustomization(readSampleAgent(), config.branding, config.demoAgent, config.demoTier);
    if (config.mode === 'demo') return { ...sample, meta: { mode: 'demo' } };
    const scope = config.companyId;

    let connections;
    try {
      connections = await fetchUpstream('Connection lookup', `/v2/connections/${encodeURIComponent(connectionId)}`);
    } catch (error) {
      if (error instanceof UpstreamHttpError && error.upstreamStatus === 404) return null;
      throw error;
    }
    const connection = connections.data;
    assertRecordId(connection, connectionId, 'connection');
    assertCompanyScope([connection], scope);
    const stats = await fetchUpstream('Connection stats lookup', query('/v2/connection_stats', {
      'filter[id]': connectionId, 'page[size]': '1'
    }));
    if (!Array.isArray(stats.data) || stats.data.length !== 1) throw authError('Upstream stats record missing or ambiguous', 403);
    assertRecordId(stats.data[0], connectionId, 'stats');
    assertCompanyScope(stats.data, scope);
    const inspections = await fetchUpstream('Inspection history lookup', query('/v2/inspections', {
      'filter[connection_id]': connectionId, include: 'buying_agent,selling_agent,company', sort: '-datetime', 'page[size]': '50'
    }));
    if (!Array.isArray(inspections.data)) throw authError('Upstream inspections data missing', 403);
    const history = inspectionsForAgent(inspections.data, scope, connectionId);
    const attrs = connection.attributes || {};
    const statAttrs = stats.data?.[0]?.attributes || {};
    return {
      meta: { mode: 'live' },
      company: sample.company,
      agent: {
        firstName: attrs.first_name || '',
        lastName: attrs.last_name || '',
        email: attrs.email || '',
        phone: attrs.phone || attrs.phone_number || '',
        agency: attrs.agency_name || '',
        city: attrs.city || '',
        state: attrs.state || '',
        photoUrl: sample.agent.photoUrl
      },
      stats: {
        totalInspections: Number(statAttrs.total_inspections_count || attrs.total_inspections_count || 0),
        buyingInspections: Number(statAttrs.buying_inspections_count || 0),
        sellingInspections: Number(statAttrs.selling_inspections_count || 0),
        firstInspection: statAttrs.first_inspection_date || null,
        lastInspection: statAttrs.last_inspection_date || null,
        overallCount: Number(statAttrs.overall_inspections_count || 0)
      },
      tier: sample.tier,
      inspections: history.map(mapInspection)
    };
  }

  function sendStatic(res, pathname) {
    const requested = pathname === '/admin' || pathname.startsWith('/admin/')
      ? '/admin.html'
      : (pathname === '/ivy' || pathname.startsWith('/ivy/')
          ? '/ivy.html'
          : (pathname === '/' || pathname === '/design-preview' || pathname.startsWith('/agent/') ? '/index.html' : pathname));
    let decoded;
    try { decoded = decodeURIComponent(requested); } catch { sendJson(res, 400, { error: 'Malformed URL' }); return; }
    if (decoded.includes('\0') || decoded.includes('\\') || decoded.split('/').includes('..')) { sendJson(res, 403, { error: 'Forbidden' }); return; }
    const file = staticFiles.get(path.posix.normalize(decoded));
    if (!file) { sendJson(res, 404, { error: 'Not found' }); return; }
    res.writeHead(200, headers({
      'Content-Type': file.contentType,
      'Cache-Control': file.cacheControl
    }));
    res.end(file.body);
  }

  function inspectionAddress(inspection) {
    const attrs = inspection?.attributes || {};
    return String(attrs.full_address || attrs.property_address || '').trim();
  }

  function inspectionDateTime(inspection) {
    return String(inspection?.attributes?.datetime || '').trim();
  }

  function ivyLedgerKey(sourceEmailId, filename = '') {
    return String(sourceEmailId || '') + '|' + String(filename || '').trim().toLowerCase();
  }

  function ivyEmailAddress(value = '') {
    const text = String(value || '').trim();
    const angle = text.match(/<([^<>\s]+@[^<>\s]+)>/);
    if (angle) return angle[1].trim().toLowerCase();
    const bare = text.match(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i);
    return bare ? bare[0].trim().toLowerCase() : '';
  }

  function ivyHasProcessedEmail(existingKeys, sourceEmailId) {
    const prefix = String(sourceEmailId || '') + '|';
    for (const key of existingKeys) {
      if (String(key).startsWith(prefix)) return true;
    }
    return false;
  }

  async function ivySendReportThanks(message) {
    if (!config.operations.thankReports) return { sent: false, reason: 'disabled' };

    const recipient = ivyEmailAddress(message.replyTo) || ivyEmailAddress(message.from);
    if (!recipient) return { sent: false, reason: 'no-recipient' };
    if (recipient === 'ivy@inspect-ology.com' || recipient === 'info@inspect-ology.com') {
      return { sent: false, reason: 'self-recipient' };
    }

    const originalSubject = String(message.subject || '').trim();
    const subject = /^re:/i.test(originalSubject)
      ? originalSubject
      : 'Re: ' + (originalSubject || 'Report');

    await sendIvyEmail(
      { resendApiKey: config.operations.resendApiKey },
      {
        to: recipient,
        subject,
        text: 'Thank you for the report!'
      }
    );

    return { sent: true, recipient };
  }

  function ivyPayablesDate(value) {
    const text = String(value || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return '';
    const parsed = Date.parse(text + 'T12:00:00Z');
    return Number.isFinite(parsed) ? text : '';
  }

  function ivyPayablesDateAdd(value, days) {
    const clean = ivyPayablesDate(value);
    if (!clean) return '';
    const date = new Date(clean + 'T12:00:00Z');
    date.setUTCDate(date.getUTCDate() + Number(days || 0));
    return date.toISOString().slice(0, 10);
  }

  function ivyEasternOffset(dateOnly) {
    const clean = ivyPayablesDate(dateOnly);
    if (!clean) return '-04:00';
    const probe = new Date(clean + 'T12:00:00Z');
    const label = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      timeZoneName: 'shortOffset',
      hour: '2-digit'
    }).formatToParts(probe).find(part => part.type === 'timeZoneName')?.value || 'GMT-4';
    const match = label.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/i);
    if (!match) return '-04:00';
    return (match[1] === '-' ? '-' : '+') +
      String(Number(match[2])).padStart(2, '0') + ':' +
      String(Number(match[3] || 0)).padStart(2, '0');
  }

  async function ivySpectoraInspectionsForRange(start, end) {
    const cleanStart = ivyPayablesDate(start);
    const cleanEnd = ivyPayablesDate(end);
    if (!cleanStart || !cleanEnd || cleanStart > cleanEnd) {
      throw authError('A valid vendor payables date range is required', 400);
    }

    const startIso = cleanStart + 'T00:00:00' + ivyEasternOffset(cleanStart);
    const endIso = cleanEnd + 'T23:59:59' + ivyEasternOffset(cleanEnd);
    const records = [];

    for (let page = 1; page <= 10; page += 1) {
      const params = {
        'filter[datetime_greater_than]': startIso,
        'filter[datetime_less_than]': endIso,
        'filter[include_canceled]': 'true',
        'page[number]': String(page),
        'page[size]': '200',
        sort: 'datetime'
      };
      const fetchPage = args => fetchUpstream('Vendor payables inspection lookup', query('/v2/inspections', args));
      let response;
      try { response = await fetchPage({...params,include:'inspection_attachments'}); }
      catch (error) {
        if (![400,422].includes(error.upstreamStatus) && !/exceeded size limit/.test(error.message)) throw error;
        response = await fetchPage(params);
      }
      const data = Array.isArray(response?.data) ? response.data : [];
      if (data.length) records.push(...usage.payrollPage(response));
      const pagination = response?.meta?.pagination || {};
      if (!pagination.next || data.length < 200) break;
    }

    return records;
  }

  async function ivyAllVendorActivity(sheetsToken) {
    const rows = await readRows(
      sheetsToken,
      config.operations.spreadsheetId,
      "'Vendor Activity'!A2:O"
    );
    return rows.map(row => ({
      receivedAt: String(row[0] || ''),
      entryType: String(row[1] || ''),
      vendor: String(row[2] || ''),
      service: String(row[3] || ''),
      propertyAddress: String(row[4] || ''),
      spectoraInspectionId: String(row[5] || ''),
      inspectionDate: String(row[6] || ''),
      sourceEmailId: String(row[7] || ''),
      attachmentFilename: String(row[8] || ''),
      vendorCost: row[9] === '' || row[9] == null ? null : Number(row[9]),
      invoiceNumber: String(row[10] || ''),
      status: String(row[11] || ''),
      spectoraAttachmentId: String(row[12] || ''),
      uploadedAt: String(row[13] || ''),
      notes: String(row[14] || '')
    })).filter(item => item.receivedAt || item.vendor || item.status);
  }

  async function ivyAttachmentsForPayables(inspections) {
    const result = {};
    const relevant = inspections.filter(inspection => {
      if (!Array.isArray(inspection.preloadedReports)) return true;
      result[String(inspection.id)] = inspection.preloadedReports;
      return false;
    });

    for (let index = 0; index < relevant.length; index += 8) {
      const batch = relevant.slice(index, index + 8);
      const fetched = await Promise.all(batch.map(async inspection => {
        const response = await fetchUpstream(
          'Vendor payables attachment lookup',
          query('/v2/inspection_attachments', {
            'filter[inspection_id]': String(inspection.id || ''),
            'filter[report]': 'true',
            'page[size]': '200',
            sort: '-created_at'
          })
        );
        return [
          String(inspection.id || ''),
          Array.isArray(response?.data) ? response.data : []
        ];
      }));
      for (const [inspectionId, attachments] of fetched) {
        result[inspectionId] = attachments;
      }
    }

    return result;
  }

  async function ivyBuildPayables(sheetsToken, start, end) {
    const [inspections, activity] = await Promise.all([
      ivySpectoraInspectionsForRange(start, end),
      ivyAllVendorActivity(sheetsToken)
    ]);
    const attachmentsByInspection = await ivyAttachmentsForPayables(inspections);
    return buildVendorPayablesReport({
      inspections,
      activities: activity,
      attachmentsByInspection,
      start,
      end
    });
  }

  function ivyMoney(value) {
    return new Intl.NumberFormat('en-US', {
      style: 'currency',
      currency: 'USD'
    }).format(Number(value || 0));
  }

  function ivyVendorPayablesText(report, vendorKey) {
    const vendor = VENDORS.find(item => item.key === vendorKey);
    const group = report.groups.find(item => item.vendor === vendor?.company);
    if (!vendor || !group) {
      return [
        (vendor?.company || 'Vendor') + ' Payables',
        'Pay period: ' + report.start + ' through ' + report.end,
        '',
        'No matching vendor inspections were found in Spectora for this completed pay period.'
      ].join('\n');
    }

    const lines = [
      vendor.company + ' Payables',
      'Pay period: ' + report.start + ' through ' + report.end,
      'Inspection count: ' + group.rows.length,
      ''
    ];

    for (const row of group.rows) {
      lines.push(
        String(row.inspectionDate || '').slice(0, 10) + ' | ' +
        row.propertyAddress +
        ' | Report: ' + (row.reportReceived ? 'Received' : 'MISSING') +
        ' | Invoice: ' + (row.invoiceReceived ? 'Received' : 'MISSING') +
        ' | Amount: ' + (row.amountDue == null ? 'Needs Review' : ivyMoney(row.amountDue)) +
        ' | ' + row.status
      );
    }

    lines.push('');
    lines.push('Known payable total: ' + ivyMoney(group.payableTotal));
    lines.push('Missing reports: ' + group.missingReports);
    lines.push('Missing invoices: ' + group.missingInvoices);
    lines.push('Needs review: ' + group.needsReview);

    if (vendor.key === 'chimney' && group.needsReview > 0) {
      lines.push('');
      lines.push(
        'Cambro pricing is not treated as a fixed rate. Jobs without a matched invoice or approved price stay in Needs Review and are not counted as $0 owed.'
      );
    }

    return lines.join('\n');
  }

  function ivyPayablesText(report) {
    const lines = [
      'IVY Vendor Payables Report',
      'Pay period: ' + report.start + ' through ' + report.end,
      '',
      'Spectora inspections checked: ' + report.inspectionCount,
      'Vendor services found: ' + report.vendorServiceCount,
      ''
    ];

    for (const group of report.groups) {
      lines.push(group.vendor);
      for (const row of group.rows) {
        lines.push(
          '- ' + row.propertyAddress +
          ' | ' + String(row.inspectionDate || '').slice(0, 10) +
          ' | Report: ' + (row.reportReceived ? 'Received' : 'MISSING') +
          ' | Invoice: ' + (row.invoiceReceived ? 'Received' : 'MISSING') +
          ' | Amount: ' + (row.amountDue == null ? 'Review' : ivyMoney(row.amountDue)) +
          ' | ' + row.status
        );
      }
      lines.push('Vendor subtotal: ' + ivyMoney(group.payableTotal));
      lines.push('');
    }

    lines.push('Known payable total: ' + ivyMoney(report.payableTotal));
    lines.push('');
    lines.push('Amounts marked Needs Review are not guessed and should be confirmed before payroll.');
    return lines.join('\n');
  }

  function ivyEscapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function ivyPayablesHtml(report) {
    const vendorSections = report.groups.map(group => {
      const rows = group.rows.map(row =>
        '<tr>' +
          '<td style="padding:8px;border-bottom:1px solid #eee;">' + ivyEscapeHtml(row.propertyAddress) + '</td>' +
          '<td style="padding:8px;border-bottom:1px solid #eee;">' + ivyEscapeHtml(String(row.inspectionDate || '').slice(0, 10)) + '</td>' +
          '<td style="padding:8px;border-bottom:1px solid #eee;">' + ivyEscapeHtml(row.spectoraServices || row.service) + '</td>' +
          '<td style="padding:8px;border-bottom:1px solid #eee;">' + (row.reportReceived ? 'Received' : '<strong>MISSING</strong>') + '</td>' +
          '<td style="padding:8px;border-bottom:1px solid #eee;">' + (row.invoiceReceived ? 'Received' : '<strong>MISSING</strong>') + '</td>' +
          '<td style="padding:8px;border-bottom:1px solid #eee;text-align:right;">' + (row.amountDue == null ? 'Review' : ivyEscapeHtml(ivyMoney(row.amountDue))) + '</td>' +
          '<td style="padding:8px;border-bottom:1px solid #eee;">' + ivyEscapeHtml(row.status) + '</td>' +
        '</tr>'
      ).join('');

      return '<h3 style="margin:28px 0 8px;">' + ivyEscapeHtml(group.vendor) + '</h3>' +
        '<table cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse;font-size:13px;">' +
          '<tr style="background:#f5f5f5;">' +
            '<th align="left" style="padding:8px;">Property</th>' +
            '<th align="left" style="padding:8px;">Inspection</th>' +
            '<th align="left" style="padding:8px;">Spectora Service</th>' +
            '<th align="left" style="padding:8px;">Report</th>' +
            '<th align="left" style="padding:8px;">Invoice</th>' +
            '<th align="right" style="padding:8px;">Amount</th>' +
            '<th align="left" style="padding:8px;">Status</th>' +
          '</tr>' + rows +
        '</table>' +
        '<div style="margin-top:8px;font-weight:700;">' +
          'Vendor subtotal: ' + ivyEscapeHtml(ivyMoney(group.payableTotal)) +
          ' &nbsp; | &nbsp; Missing reports: ' + group.missingReports +
          ' &nbsp; | &nbsp; Missing invoices: ' + group.missingInvoices +
          ' &nbsp; | &nbsp; Needs review: ' + group.needsReview +
        '</div>';
    }).join('');

    return '<div style="font-family:Arial,Helvetica,sans-serif;color:#171717;max-width:980px;">' +
      '<div style="font-size:12px;text-transform:uppercase;letter-spacing:.08em;color:#b0163a;font-weight:700;">Inspectology Operations</div>' +
      '<h2 style="margin:5px 0;">IVY Vendor Payables Report</h2>' +
      '<div style="color:#666;">Pay period: ' + ivyEscapeHtml(report.start) + ' through ' + ivyEscapeHtml(report.end) + '</div>' +
      '<div style="margin:18px 0;padding:14px;border:1px solid #ddd;border-radius:10px;">' +
        '<strong>Spectora inspections checked:</strong> ' + report.inspectionCount +
        ' &nbsp; | &nbsp; <strong>Vendor services:</strong> ' + report.vendorServiceCount +
        ' &nbsp; | &nbsp; <strong>Known payable total:</strong> ' + ivyEscapeHtml(ivyMoney(report.payableTotal)) +
      '</div>' +
      vendorSections +
      '<div style="margin-top:28px;padding:12px;background:#fff8e8;border:1px solid #ead8a7;border-radius:8px;">' +
        'Anything marked Needs Review is intentionally excluded from guessed pricing and should be confirmed before payroll.' +
      '</div>' +
    '</div>';
  }

  async function ivyEmailPayables(report, recipient) {
    const to = String(recipient || config.operations.payablesEmailTo || '').trim().toLowerCase();
    if (!to) throw authError('Vendor payables email recipient is not configured', 503);
    return sendIvyEmail(
      { resendApiKey: config.operations.resendApiKey },
      {
        to,
        subject: 'IVY Vendor Payables | ' + report.start + ' - ' + report.end,
        text: ivyPayablesText(report),
        html: ivyPayablesHtml(report)
      }
    );
  }

  function ivyPayablesMonthNumber(value) {
    const key = String(value || '').trim().slice(0, 3).toLowerCase();
    const months = {
      jan: '01', feb: '02', mar: '03', apr: '04',
      may: '05', jun: '06', jul: '07', aug: '08',
      sep: '09', oct: '10', nov: '11', dec: '12'
    };
    return months[key] || '';
  }

  function ivyMostRecentCompletedPayPeriod(now = new Date()) {
    const clock = ivyNewYorkClock(now);
    const today = ivyPayablesDate(clock.date);
    const anchor = ivyPayablesDate(config.operations.payablesAnchorMonday);
    if (!today || !anchor) return null;

    let reportMonday = anchor;
    if (today >= anchor) {
      const diffDays = Math.floor(
        (Date.parse(today + 'T12:00:00Z') - Date.parse(anchor + 'T12:00:00Z')) / 86_400_000
      );
      const cycles = Math.floor(diffDays / 14);
      reportMonday = ivyPayablesDateAdd(anchor, cycles * 14);

      if (reportMonday > today) {
        reportMonday = ivyPayablesDateAdd(reportMonday, -14);
      }
    } else {
      return null;
    }

    return {
      start: ivyPayablesDateAdd(reportMonday, -14),
      end: ivyPayablesDateAdd(reportMonday, -1)
    };
  }

  function ivyPayablesRangeFromPrompt(prompt) {
    const text = String(prompt || '');

    if (
      /\b(last|previous|prior|past|recent)\s+(?:2|two)\s+weeks?\b/i.test(text) ||
      /\b(?:for|over|during)\s+(?:the\s+)?(?:last\s+|past\s+)?(?:2|two)\s+weeks?\b/i.test(text) ||
      /\b(?:2|two)[- ]week\s+(?:report|summary|payables?|period)\b/i.test(text) ||
      /\blast\s+pay\s*period\b/i.test(text) ||
      /\bprevious\s+pay\s*period\b/i.test(text) ||
      /\bmost\s+recent\s+pay\s*period\b/i.test(text)
    ) {
      return ivyMostRecentCompletedPayPeriod();
    }

    const iso = [...text.matchAll(/\b(20\d{2}-\d{2}-\d{2})\b/g)].map(match => match[1]);
    if (iso.length >= 2 && ivyPayablesDate(iso[0]) && ivyPayablesDate(iso[1])) {
      return { start: iso[0], end: iso[1] };
    }

    const numericUs = text.match(
      /\b(\d{1,2})\/(\d{1,2})\/(\d{2}|20\d{2})\s*(?:-|–|—|to|through)\s*(\d{1,2})\/(\d{1,2})\/(\d{2}|20\d{2})\b/i
    );
    if (numericUs) {
      const normalizeYear = value => {
        const year = Number(value);
        return String(year < 100 ? 2000 + year : year);
      };
      const start =
        normalizeYear(numericUs[3]) + '-' +
        String(Number(numericUs[1])).padStart(2, '0') + '-' +
        String(Number(numericUs[2])).padStart(2, '0');
      const end =
        normalizeYear(numericUs[6]) + '-' +
        String(Number(numericUs[4])).padStart(2, '0') + '-' +
        String(Number(numericUs[5])).padStart(2, '0');
      if (ivyPayablesDate(start) && ivyPayablesDate(end)) return { start, end };
    }

    const sameMonth = text.match(
      /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})\s*(?:-|–|—|to|through)\s*(\d{1,2})\s*,?\s*(20\d{2})\b/i
    );
    if (sameMonth) {
      const month = ivyPayablesMonthNumber(sameMonth[1]);
      const start = sameMonth[4] + '-' + month + '-' + String(Number(sameMonth[2])).padStart(2, '0');
      const end = sameMonth[4] + '-' + month + '-' + String(Number(sameMonth[3])).padStart(2, '0');
      if (ivyPayablesDate(start) && ivyPayablesDate(end)) return { start, end };
    }

    const crossMonth = text.match(
      /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})\s*(?:-|–|—|to|through)\s*(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})\s*,?\s*(20\d{2})\b/i
    );
    if (crossMonth) {
      const start = crossMonth[5] + '-' + ivyPayablesMonthNumber(crossMonth[1]) + '-' + String(Number(crossMonth[2])).padStart(2, '0');
      const end = crossMonth[5] + '-' + ivyPayablesMonthNumber(crossMonth[3]) + '-' + String(Number(crossMonth[4])).padStart(2, '0');
      if (ivyPayablesDate(start) && ivyPayablesDate(end)) return { start, end };
    }

    return null;
  }

  function ivyVendorKeysFromPrompt(prompt) {
    const text = String(prompt || '');
    const keys = [];
    if (/\b(cambro(?:['’]?s)?|chimney)\b/i.test(text)) keys.push('chimney');
    if (/\b(lynn\s*pest|lynn|termite|wdo)\b/i.test(text)) keys.push('termite');
    if (/\b(atlantic\s*blue|well\s*yield|well|water\s*(?:quality|test|testing)?)\b/i.test(text)) keys.push('well_water');
    if (/\b(young\s*septic|septic)\b/i.test(text)) keys.push('septic');
    return [...new Set(keys)];
  }

  function ivyVendorKeyFromPrompt(prompt) {
    return ivyVendorKeysFromPrompt(prompt)[0] || '';
  }

  function ivyExplicitSingleVendorPayablesRequest(prompt) {
    const text = String(prompt || '');
    const keys = ivyVendorKeysFromPrompt(text);
    if (keys.length !== 1) return '';
    const explicitNarrow =
      /\b(?:only|just)\b/i.test(text) ||
      /\b(?:for|show|give|get|total)\s+(?:me\s+)?(?:only\s+|just\s+)?(?:cambro|lynn|atlantic\s*blue|young\s*septic)\b/i.test(text);
    return explicitNarrow ? keys[0] : '';
  }

  function ivyLooksLikePayablesCommand(prompt) {
    const text = String(prompt || '');
    const twoWeekPhrase =
      /\b(last|previous|prior|past|recent)\s+(?:2|two)\s+weeks?\b/i.test(text) ||
      /\b(?:for|over|during)\s+(?:the\s+)?(?:last\s+|past\s+)?(?:2|two)\s+weeks?\b/i.test(text) ||
      /\b(?:2|two)[- ]week\b/i.test(text);

    const vendorSpecificOperationalRequest =
      ivyVendorKeysFromPrompt(text).length > 0 &&
      /\b(inspections?|jobs?|services?|invoice|invoices|invoiced|total|owed|due|payable|payables|amount|report|summary|payroll)\b/i.test(text);

    return /\bpayroll\b|vendor\s+payable|payables|vendor\s+payment|vendor\s+report|pay\s*period/i.test(text) ||
      (/\breport|summary\b/i.test(text) && twoWeekPhrase) ||
      vendorSpecificOperationalRequest;
  }

  function ivyNewYorkClock(now = new Date()) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      weekday: 'short',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(now);
    const get = type => parts.find(part => part.type === type)?.value || '';
    return {
      weekday: get('weekday'),
      date: get('year') + '-' + get('month') + '-' + get('day'),
      hour: Number(get('hour'))
    };
  }

  function ivyPayablesMondayIsDue(dateOnly) {
    const date = ivyPayablesDate(dateOnly);
    const anchor = ivyPayablesDate(config.operations.payablesAnchorMonday);
    if (!date || !anchor) return false;
    const diff = Math.round(
      (Date.parse(date + 'T12:00:00Z') - Date.parse(anchor + 'T12:00:00Z')) / 86_400_000
    );
    return diff >= 0 && diff % 14 === 0;
  }

  async function ivyPayablesAlreadySent(sheetsToken, periodEnd) {
    const rows = await readRows(
      sheetsToken,
      config.operations.spreadsheetId,
      "'Weekly Summary'!A2:H"
    );
    return rows.some(row =>
      String(row[0] || '') === String(periodEnd || '') &&
      /ivy payroll report sent/i.test(String(row[7] || ''))
    );
  }

  async function ivyRecordPayablesRun(sheetsToken, report, recipient) {
    const summary = report.groups.map(group => ({
      vendor: group.vendor,
      service: 'Vendor Payables',
      inspectionCount: group.rows.length,
      totalVendorCost: group.payableTotal,
      missingReports: group.missingReports,
      needsReview: group.needsReview,
      notes:
        'IVY payroll report sent to ' + recipient +
        '. Missing invoices: ' + group.missingInvoices +
        '. Pay period: ' + report.start + ' through ' + report.end + '.'
    }));
    await appendWeeklySummary(
      sheetsToken,
      config.operations,
      report.end,
      summary
    );
  }

  function ivyCronAuthorized(req) {
    const secret = String(config.operations.cronSecret || '');
    if (!secret) return false;
    const supplied = String(req.headers.authorization || '');
    const expected = 'Bearer ' + secret;
    if (supplied.length !== expected.length) return false;
    return crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(expected));
  }

  async function ivyRecentOperations(sheetsToken) {
    const activityRows = await readRows(
      sheetsToken,
      config.operations.spreadsheetId,
      "'Vendor Activity'!A2:O200"
    );
    const exceptionRows = await readRows(
      sheetsToken,
      config.operations.spreadsheetId,
      "'Exceptions'!A2:J200"
    );

    const activity = activityRows
      .map(row => ({
        receivedAt: String(row[0] || ''),
        entryType: String(row[1] || ''),
        vendor: String(row[2] || ''),
        service: String(row[3] || ''),
        propertyAddress: String(row[4] || ''),
        spectoraInspectionId: String(row[5] || ''),
        inspectionDate: String(row[6] || ''),
        sourceEmailId: String(row[7] || ''),
        attachmentFilename: String(row[8] || ''),
        vendorCost: row[9] ?? '',
        invoiceNumber: String(row[10] || ''),
        status: String(row[11] || ''),
        spectoraAttachmentId: String(row[12] || ''),
        uploadedAt: String(row[13] || ''),
        notes: String(row[14] || '')
      }))
      .filter(item => item.receivedAt || item.vendor || item.status)
      .filter(item => !['ignored', 'coordination', 'schedule', 'scheduled'].includes(
        String(item.entryType || '').toLowerCase()
      ))
      .reverse();

    const exceptions = exceptionRows
      .map(row => ({
        createdAt: String(row[0] || ''),
        vendor: String(row[1] || ''),
        propertyAddress: String(row[2] || ''),
        reason: String(row[3] || ''),
        sourceEmailId: String(row[4] || ''),
        attachmentFilename: String(row[5] || ''),
        candidateInspections: String(row[6] || ''),
        status: String(row[7] || ''),
        resolvedAt: String(row[8] || ''),
        resolutionNotes: String(row[9] || '')
      }))
      .filter(item => item.status.toLowerCase() !== 'resolved')
      .filter(item => item.createdAt || item.reason)
      .reverse();

    return { activity, exceptions };
  }

  async function ivyExistingKeys(sheetsToken, options = {}) {
    const activityRows = await readRows(
      sheetsToken,
      config.operations.spreadsheetId,
      "'Vendor Activity'!A2:O"
    );

    const keys = new Set();
    for (const row of activityRows) {
      const sourceEmailId = String(row[7] || '');
      const filename = String(row[8] || '');
      if (sourceEmailId) keys.add(ivyLedgerKey(sourceEmailId, filename));
    }

    if (options.includeExceptions !== false) {
      const exceptionRows = await readRows(
        sheetsToken,
        config.operations.spreadsheetId,
        "'Exceptions'!A2:J"
      );
      for (const row of exceptionRows) {
        const sourceEmailId = String(row[4] || '');
        const filename = String(row[5] || '');
        if (sourceEmailId) keys.add(ivyLedgerKey(sourceEmailId, filename));
      }
    }

    return keys;
  }

  function ivyCandidateSummary(candidates = []) {
    return candidates.slice(0, 5).map(item => {
      const inspection = item.inspection || {};
      return [
        String(inspection.id || ''),
        inspectionAddress(inspection),
        'score=' + String(item.score || 0)
      ].filter(Boolean).join(' | ');
    }).join('\n');
  }

  async function ivyLogException(sheetsToken, message, vendor, reason, options = {}) {
    const filename = String(options.filename || message.filenames?.[0] || '');
    await appendException(sheetsToken, config.operations, {
      createdAt: new Date().toISOString(),
      vendor: vendor?.company || '',
      propertyAddress: options.propertyAddress || '',
      reason,
      sourceEmailId: message.sourceEmailId,
      attachmentFilename: filename,
      candidateInspections: ivyCandidateSummary(options.candidates || []),
      status: 'Open'
    });
  }

  async function ivyReadPdfFacts(emailId, message, vendor) {
    const pdf = (message.attachments || []).find(item =>
      /\.pdf$/i.test(String(item.filename || '')) &&
      !/^well yield disclaimer\.pdf$/i.test(String(item.filename || '').trim())
    );
    if (!pdf || !config.ai.apiKey) return null;

    let attachment = pdf;
    if (!attachment.downloadUrl && attachment.id) {
      attachment = {
        ...attachment,
        ...attachmentMeta(
          await retrieveReceivedAttachment(
            config.operations.resendApiKey,
            emailId,
            attachment.id
          )
        )
      };
    }
    if (!attachment.downloadUrl) return null;

    const buffer = await downloadAttachment(attachment.downloadUrl);
    return extractIvyPdfFacts(
      config,
      buffer,
      attachment.filename,
      vendor?.company || ''
    );
  }

  function ivyNormalizeAddressSpacing(value) {
    return String(value || '')
      .replace(/\b(\d{1,6})(?=[A-Za-z])/g, '$1 ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function ivyAddressToken(value) {
    return String(value || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  async function ivyCorrelatePropertyFromActivity(sheetsToken, vendor, message, facts = {}) {
    const rows = await readRows(
      sheetsToken,
      config.operations.spreadsheetId,
      "'Vendor Activity'!A2:O"
    );
    const receivedAt = Date.parse(message.receivedAt || '');
    const hint = ivyAddressToken(
      ivyNormalizeAddressSpacing(facts.propertyAddress || facts.projectName || '')
    );
    const hintNumber = hint.match(/^\d{1,6}\b/)?.[0] || '';

    const candidates = rows
      .map(row => ({
        receivedAt: String(row[0] || ''),
        vendor: String(row[2] || ''),
        propertyAddress: String(row[4] || ''),
        sourceEmailId: String(row[7] || ''),
        attachmentFilename: String(row[8] || '')
      }))
      .filter(item =>
        item.propertyAddress &&
        item.vendor.toLowerCase() === String(vendor?.company || '').toLowerCase() &&
        item.sourceEmailId !== message.sourceEmailId
      )
      .map(item => {
        let score = 0;
        const candidate = ivyAddressToken(item.propertyAddress);
        const candidateNumber = candidate.match(/^\d{1,6}\b/)?.[0] || '';

        if (hint && candidate) {
          if (hint === candidate || hint.includes(candidate) || candidate.includes(hint)) score += 100;
          if (hintNumber && candidateNumber && hintNumber === candidateNumber) score += 45;

          const hintWords = hint.split(' ').filter(word => word.length >= 4 && !/^\d+$/.test(word));
          const overlap = hintWords.filter(word => candidate.includes(word)).length;
          if (overlap >= 2) score += 35;
          else if (overlap === 1) score += 15;
        }

        const candidateTime = Date.parse(item.receivedAt || '');
        if (Number.isFinite(receivedAt) && Number.isFinite(candidateTime)) {
          const deltaMinutes = Math.abs(receivedAt - candidateTime) / 60_000;
          if (deltaMinutes <= 10) score += 55;
          else if (deltaMinutes <= 60) score += 35;
          else if (deltaMinutes <= 360) score += 15;
          else if (deltaMinutes <= 1440) score += 5;
        }

        return { ...item, score };
      })
      .filter(item => item.score > 0)
      .sort((a, b) => b.score - a.score);

    if (!candidates.length) return '';
    const top = candidates[0];
    const second = candidates[1];
    const margin = second ? top.score - second.score : top.score;
    if (top.score < 55 || (second && margin < 20)) return '';
    return top.propertyAddress;
  }

  async function processIvyReceivedEmail(req, event, overrides = {}) {
    const emailId = String(event?.data?.email_id || '').trim();
    if (!emailId) throw authError('Resend received email ID is missing', 400);
    if (!config.operations.resendApiKey) {
      throw authError('Resend API is not configured', 503);
    }

    const [email, attachments] = await Promise.all([
      retrieveReceivedEmail(config.operations.resendApiKey, emailId),
      listReceivedAttachments(config.operations.resendApiKey, emailId)
    ]);
    const message = receivedEmailToMessage(event, email, attachments);
    if (overrides.propertyAddress) {
      const correctionAddress = String(overrides.propertyAddress || '').trim();
      message.body = [correctionAddress, message.body].filter(Boolean).join('\n');
    }

    const sheetsToken = await googleSheetsAccessToken(
      config,
      String(req.headers['x-vercel-oidc-token'] || '')
    );
    const existingKeys = await ivyExistingKeys(sheetsToken, {
      includeExceptions: overrides.includeExceptions !== false
    });

    const defaultFilename =
      (message.attachments || []).find(item => /\.pdf$/i.test(String(item.filename || '')))?.filename ||
      message.filenames?.[0] ||
      '';
    const defaultKey = ivyLedgerKey(message.sourceEmailId, defaultFilename);
    const isAtlanticBlueYieldDisclaimer = (message.filenames || []).some(name =>
      /^well yield disclaimer\.pdf$/i.test(String(name || '').trim())
    );
    const hasReportOrInvoiceAttachment = (message.attachments || []).some(item => {
      const filename = String(item.filename || '').trim();
      return /\.pdf$/i.test(filename) && !/^well yield disclaimer\.pdf$/i.test(filename);
    });
    const isBookingCoordination =
      /^(?:re:\s*)?booking confirmation\b/i.test(String(message.subject || '').trim()) &&
      !hasReportOrInvoiceAttachment;

    if (isBookingCoordination) {
      const schedules = extractBookingSchedules(message);

      if (!existingKeys.has(defaultKey)) {
        if (schedules.length) {
          for (const schedule of schedules) {
            const details = Array.isArray(schedule.serviceDetails) && schedule.serviceDetails.length
              ? ' Services: ' + schedule.serviceDetails.join('; ') + '.'
              : '';
            const window = schedule.arrivalWindow
              ? ' Arrival window: ' + schedule.arrivalWindow + '.'
              : '';

            await appendVendorActivity(sheetsToken, config.operations, {
              receivedAt: message.receivedAt,
              entryType: 'Schedule',
              vendor: schedule.vendor,
              service: schedule.service,
              propertyAddress: schedule.propertyAddress,
              inspectionDate: schedule.serviceDate,
              sourceEmailId: message.sourceEmailId,
              attachmentFilename: defaultFilename,
              status: schedule.status || 'Scheduled',
              notes:
                'Atlantic Blue booking schedule received. Latest schedule date controls payroll cycle.' +
                window +
                details
            });
          }
        } else {
          await appendVendorActivity(sheetsToken, config.operations, {
            receivedAt: message.receivedAt,
            entryType: 'Coordination',
            vendor: '',
            service: 'Vendor Coordination',
            sourceEmailId: message.sourceEmailId,
            attachmentFilename: defaultFilename,
            status: 'No Action',
            notes: 'Booking confirmation or reply contained no confidently parsed vendor schedule.'
          });
        }
      }

      return {
        action: 'ignore',
        reason: schedules.length
          ? 'Vendor schedule recorded for payroll timing'
          : 'Vendor coordination message; no payroll schedule parsed',
        schedules: schedules.map(item => ({
          vendor: item.vendor,
          propertyAddress: item.propertyAddress,
          serviceDate: item.serviceDate
        }))
      };
    }

    if (isAtlanticBlueYieldDisclaimer) {
      if (!existingKeys.has(defaultKey)) {
        await appendVendorActivity(sheetsToken, config.operations, {
          receivedAt: message.receivedAt,
          entryType: 'Ignored',
          vendor: 'Atlantic Blue',
          service: 'Well / Water Testing',
          sourceEmailId: message.sourceEmailId,
          attachmentFilename: defaultFilename,
          status: 'Ignored',
          notes: 'Automatic Atlantic Blue well-yield disclaimer. No action required.'
        });
      }
      return {
        action: 'ignore',
        vendor: 'Atlantic Blue',
        reason: 'Automatic Atlantic Blue well-yield disclaimer'
      };
    }

    const forcedVendor = overrides.vendorKey
      ? VENDORS.find(item => item.key === String(overrides.vendorKey))
      : null;
    const classified = forcedVendor
      ? { vendor: forcedVendor, confidence: 1, ambiguous: false, candidates: [] }
      : classifyVendor(message);

    if (!classified.vendor) {
      if (!existingKeys.has(defaultKey)) {
        await ivyLogException(
          sheetsToken,
          message,
          null,
          classified.ambiguous ? 'Vendor classification is ambiguous' : 'Vendor is not recognized'
        );
      }
      return { action: 'review', reason: 'Vendor not confidently recognized' };
    }

    const vendor = classified.vendor;
    let document = classifyDocument(message, vendor);
    let pdfFacts = null;

    const needsPdfFacts =
      document.type === 'invoice' ||
      document.type === 'review' ||
      vendor.key === 'environmental_lab' ||
      (document.type === 'report' && !extractStreetCandidates(message).length);

    if (needsPdfFacts) {
      try {
        pdfFacts = await ivyReadPdfFacts(emailId, message, vendor);
      } catch (error) {
        pdfFacts = { error: error.message };
      }

      if (pdfFacts && !pdfFacts.error) {
        message.body = [
          ivyNormalizeAddressSpacing(pdfFacts.propertyAddress),
          ivyNormalizeAddressSpacing(pdfFacts.projectName),
          pdfFacts.reportType,
          message.body
        ].filter(Boolean).join('\n');
        document = classifyDocument(message, vendor);
      }
    }

    if (document.type === 'ignore') {
      if (!existingKeys.has(defaultKey)) {
        const ignoredAddress = extractStreetCandidates(message)[0]?.raw || '';
        await appendVendorActivity(sheetsToken, config.operations, {
          receivedAt: message.receivedAt,
          entryType: 'Ignored',
          vendor: vendor.company,
          service: vendor.service,
          propertyAddress: ignoredAddress,
          sourceEmailId: message.sourceEmailId,
          attachmentFilename: defaultFilename,
          status: 'Ignored',
          notes: document.reason
        });
      }
      return { action: 'ignore', vendor: vendor.company, reason: document.reason };
    }

    if (document.type === 'invoice') {
      if (!existingKeys.has(defaultKey)) {
        const fallbackInvoice = extractInvoiceData([message.subject, message.body].join('\n'));
        const project = String(
          pdfFacts?.propertyAddress ||
          pdfFacts?.projectName ||
          fallbackInvoice.propertyAddress ||
          fallbackInvoice.project ||
          ''
        ).trim();
        const street = String(
          pdfFacts?.propertyAddress ||
          extractStreetCandidates({
            subject: project,
            body: project,
            filenames: []
          })[0]?.raw ||
          ''
        ).trim();
        const amount = pdfFacts?.totalDue !== null &&
          pdfFacts?.totalDue !== undefined &&
          Number.isFinite(Number(pdfFacts.totalDue))
          ? Number(pdfFacts.totalDue)
          : fallbackInvoice.amount;
        const invoiceNumber = String(
          pdfFacts?.invoiceNumber ||
          fallbackInvoice.invoiceNumber ||
          ''
        ).trim();

        await appendVendorActivity(sheetsToken, config.operations, {
          receivedAt: message.receivedAt,
          entryType: 'Invoice',
          vendor: vendor.company,
          service: vendor.service,
          propertyAddress: street,
          sourceEmailId: message.sourceEmailId,
          attachmentFilename: defaultFilename,
          vendorCost: amount,
          invoiceNumber,
          status: 'Received',
          notes: street
            ? 'Vendor invoice received. Property extracted from invoice PDF.'
            : 'Vendor invoice received. Property matching still needed.'
        });

        if (!street) {
          await ivyLogException(
            sheetsToken,
            message,
            vendor,
            pdfFacts?.error
              ? 'Invoice received, but IVY could not read a property address from the invoice PDF'
              : 'Invoice received, but no property address was found in the invoice PDF',
            { filename: defaultFilename }
          );
        }
      }
      return { action: 'ledger', vendor: vendor.company, documentType: 'invoice' };
    }

    if (document.type !== 'report') {
      if (!existingKeys.has(defaultKey)) {
        await ivyLogException(sheetsToken, message, vendor, document.reason);
      }
      return { action: 'review', vendor: vendor.company, reason: document.reason };
    }

    if (!overrides.skipThanks && !ivyHasProcessedEmail(existingKeys, message.sourceEmailId)) {
      try {
        await ivySendReportThanks(message);
      } catch (error) {
        await ivyLogException(
          sheetsToken,
          message,
          vendor,
          'Report received, but IVY could not send the thank-you email'
        );
      }
    }

    let streets = extractStreetCandidates(message);

    if (!streets.length) {
      const correlatedAddress = await ivyCorrelatePropertyFromActivity(
        sheetsToken,
        vendor,
        message,
        pdfFacts || {}
      );
      if (correlatedAddress) {
        message.body = [correlatedAddress, message.body].filter(Boolean).join('\n');
        streets = extractStreetCandidates(message);
      }
    }

    let inspectionSearch = null;
    if (!streets.length && /^\d{1,6}\s+/.test(String(pdfFacts?.projectName || '').trim())) {
      inspectionSearch = await searchSpectoraInspections(
        config.apiKey,
        String(pdfFacts.projectName).trim()
      );
      const projectMatches = Array.isArray(inspectionSearch?.data) ? inspectionSearch.data : [];
      if (projectMatches.length === 1) {
        const resolvedAddress = inspectionAddress(projectMatches[0]);
        if (resolvedAddress) {
          message.body = [resolvedAddress, message.body].filter(Boolean).join('\n');
          streets = extractStreetCandidates(message);
        }
      }
    }

    if (!streets.length) {
      if (!existingKeys.has(defaultKey)) {
        await ivyLogException(
          sheetsToken,
          message,
          vendor,
          'No street address found after PDF extraction and recent-job correlation',
          { filename: defaultFilename }
        );
      }
      return { action: 'review', vendor: vendor.company, reason: 'No address found' };
    }

    inspectionSearch = inspectionSearch || await searchSpectoraInspections(config.apiKey, streets[0].raw);
    const inspections = Array.isArray(inspectionSearch?.data) ? inspectionSearch.data : [];
    const match = selectInspectionMatch({ inspections, message, vendor });

    if (!match.matched) {
      if (!existingKeys.has(defaultKey)) {
        await ivyLogException(
          sheetsToken,
          message,
          vendor,
          match.reason,
          { propertyAddress: streets[0].raw, candidates: match.candidates }
        );
      }
      return { action: 'review', vendor: vendor.company, reason: match.reason };
    }

    const inspection = match.inspection;
    const existingAttachmentResponse = await listSpectoraAttachments(config.apiKey, inspection.id);
    const existingAttachments = Array.isArray(existingAttachmentResponse?.data)
      ? existingAttachmentResponse.data
      : [];
    const attachmentType = resolveAttachmentType(vendor, process.env);

    const reportFiles = message.attachments.filter(item =>
      /\.pdf$/i.test(item.filename || '') &&
      !/^well yield disclaimer\.pdf$/i.test(item.filename || '')
    );

    if (!reportFiles.length) {
      if (!existingKeys.has(defaultKey)) {
        await ivyLogException(
          sheetsToken,
          message,
          vendor,
          'No supported PDF report attachment was found',
          { propertyAddress: inspectionAddress(inspection) || streets[0].raw }
        );
      }
      return { action: 'review', vendor: vendor.company, reason: 'No PDF report found' };
    }

    const results = [];
    for (const file of reportFiles) {
      const key = ivyLedgerKey(message.sourceEmailId, file.filename);
      if (existingKeys.has(key)) {
        results.push({ filename: file.filename, action: 'already_processed' });
        continue;
      }

      const duplicate = duplicateAttachment(existingAttachments, file.filename);
      if (duplicate) {
        await appendVendorActivity(sheetsToken, config.operations, {
          receivedAt: message.receivedAt,
          entryType: 'Report',
          vendor: vendor.company,
          service: vendor.service,
          propertyAddress: inspectionAddress(inspection) || streets[0].raw,
          spectoraInspectionId: String(inspection.id || ''),
          inspectionDate: inspectionDateTime(inspection),
          sourceEmailId: message.sourceEmailId,
          attachmentFilename: file.filename,
          status: 'Duplicate',
          notes: match.canceled
            ? 'Canceled Spectora inspection; vendor service was completed before cancellation. Same filename is already attached in Spectora.'
            : 'Same filename is already attached in Spectora.'
        });
        results.push({ filename: file.filename, action: 'duplicate' });
        continue;
      }

      if (!config.operations.autoUpload) {
        await appendVendorActivity(sheetsToken, config.operations, {
          receivedAt: message.receivedAt,
          entryType: 'Report',
          vendor: vendor.company,
          service: vendor.service,
          propertyAddress: inspectionAddress(inspection) || streets[0].raw,
          spectoraInspectionId: String(inspection.id || ''),
          inspectionDate: inspectionDateTime(inspection),
          sourceEmailId: message.sourceEmailId,
          attachmentFilename: file.filename,
          status: 'Matched',
          notes: match.canceled
            ? 'Canceled Spectora inspection; vendor service was completed before cancellation. Dry run: confidently matched.'
            : (
                attachmentType
                  ? 'Dry run: confidently matched. Automatic upload is disabled.'
                  : 'Dry run: confidently matched. Spectora attachment type still needs configuration.'
              )
        });
        results.push({ filename: file.filename, action: 'matched_dry_run' });
        continue;
      }

      if (!attachmentType) {
        await ivyLogException(
          sheetsToken,
          message,
          vendor,
          'Spectora attachment type is not configured for this vendor',
          {
            filename: file.filename,
            propertyAddress: inspectionAddress(inspection) || streets[0].raw
          }
        );
        results.push({ filename: file.filename, action: 'review' });
        continue;
      }

      let attachment = file;
      if (!attachment.downloadUrl && attachment.id) {
        attachment = {
          ...attachment,
          ...require('./ops/resend-inbound').attachmentMeta(
            await retrieveReceivedAttachment(
              config.operations.resendApiKey,
              emailId,
              attachment.id
            )
          )
        };
      }
      if (!attachment.downloadUrl) {
        await ivyLogException(
          sheetsToken,
          message,
          vendor,
          'Resend did not provide a downloadable attachment URL',
          {
            filename: file.filename,
            propertyAddress: inspectionAddress(inspection) || streets[0].raw
          }
        );
        results.push({ filename: file.filename, action: 'review' });
        continue;
      }

      const fileBuffer = await downloadAttachment(attachment.downloadUrl);
      const upload = await uploadSpectoraAttachment(config.apiKey, {
        inspectionId: inspection.id,
        file: fileBuffer,
        filename: file.filename,
        mimeType: file.contentType || 'application/pdf',
        name: document.displayName || (vendor.company + ' Report'),
        description: vendor.company + ' third-party report received by Inspectology',
        attachmentType,
        report: true,
        internalOnly: false
      });
      const attachmentId = String(upload?.data?.id || upload?.id || '');

      await appendVendorActivity(sheetsToken, config.operations, {
        receivedAt: message.receivedAt,
        entryType: 'Report',
        vendor: vendor.company,
        service: vendor.service,
        propertyAddress: inspectionAddress(inspection) || streets[0].raw,
        spectoraInspectionId: String(inspection.id || ''),
        inspectionDate: inspectionDateTime(inspection),
        sourceEmailId: message.sourceEmailId,
        attachmentFilename: file.filename,
        status: 'Uploaded',
        spectoraAttachmentId: attachmentId,
        uploadedAt: new Date().toISOString(),
        notes: match.canceled
          ? 'Canceled Spectora inspection; vendor service was completed before cancellation. Uploaded automatically by IVY.'
          : 'Uploaded automatically by IVY.'
      });
      results.push({ filename: file.filename, action: 'uploaded', attachmentId });
    }

    return {
      action: config.operations.autoUpload ? 'processed' : 'dry_run',
      vendor: vendor.company,
      inspectionId: String(inspection.id || ''),
      propertyAddress: inspectionAddress(inspection) || streets[0].raw,
      results
    };
  }

  function ivyExceptionResolutionLabel(result = {}) {
    if (result.action === 'processed') return 'Processed and uploaded by IVY.';
    if (result.action === 'dry_run') return 'Retried successfully and matched in Dry Run.';
    if (result.action === 'ledger') return 'Retried successfully and added to Vendor Activity.';
    if (result.action === 'skip') return 'Retried successfully; matching file was already present.';
    if (result.action === 'ignore') return 'Retried successfully; item was intentionally ignored.';
    return '';
  }

  async function ivyRetryException(req, body) {
    const sourceEmailId = String(body.sourceEmailId || '').trim();
    const attachmentFilename = String(body.attachmentFilename || '').trim();
    const vendorKey = String(body.vendorKey || '').trim();
    const propertyAddress = String(body.propertyAddress || '').trim();

    if (!sourceEmailId) throw authError('Source email ID is required', 400);
    if (vendorKey && !VENDORS.some(item => item.key === vendorKey)) {
      throw authError('Choose a valid vendor', 400);
    }

    const result = await processIvyReceivedEmail(
      req,
      { type: 'email.received', data: { email_id: sourceEmailId } },
      {
        vendorKey,
        propertyAddress,
        skipThanks: true,
        includeExceptions: false
      }
    );

    const sheetsToken = await googleSheetsAccessToken(
      config,
      String(req.headers['x-vercel-oidc-token'] || '')
    );

    const successNote = ivyExceptionResolutionLabel(result);
    let exceptionUpdate = { updated: false, updatedCount: 0 };

    if (successNote) {
      exceptionUpdate = await updateExceptionStatus(
        sheetsToken,
        config.operations.spreadsheetId,
        {
          sourceEmailId,
          attachmentFilename,
          status: 'Resolved',
          resolutionNotes: [
            successNote,
            vendorKey ? 'Vendor override: ' + vendorKey + '.' : '',
            propertyAddress ? 'Property correction: ' + propertyAddress + '.' : ''
          ].filter(Boolean).join(' ')
        }
      );
    } else {
      exceptionUpdate = await updateExceptionStatus(
        sheetsToken,
        config.operations.spreadsheetId,
        {
          sourceEmailId,
          attachmentFilename,
          status: 'Open',
          resolutionNotes: 'Retry still needs review: ' + String(result.reason || result.action || 'Unknown reason')
        }
      );
    }

    return {
      ...result,
      exceptionResolved: Boolean(successNote && exceptionUpdate.updated),
      resolvedExceptionCount: successNote ? Number(exceptionUpdate.updatedCount || 0) : 0
    };
  }

  function handleRequest(req,res) {
    return guard.context.run({},()=>dispatch(req,res));
  }
  async function dispatch(req, res) {
    const startedAt = nowMs();
    let pathname = '<malformed>';
    let status = 500;
    try {
      let url;
      try { url = new URL(req.url, 'http://localhost'); } catch { sendJson(res, 400, { error: 'Malformed URL' }); status = 400; return; }
      pathname = url.pathname;
      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, { status: 'ok', service: 'spectora-agent-portal', mode: config.mode }); status = 200; return;
      }
      if (req.method === 'POST' && pathname === '/api/ops/resend-webhook') {
        if (!config.operations.resendWebhookSecret) {
          sendJson(res, 503, { error: 'IVY inbound webhook is not configured' });
          status = 503;
          return;
        }

        const rawBody = await readRawBody(req, 2_000_000);
        try {
          verifyResendWebhook({
            rawBody,
            headers: req.headers,
            secret: config.operations.resendWebhookSecret,
            nowMs: nowMs()
          });
        } catch {
          sendJson(res, 401, { error: 'Invalid webhook signature' });
          status = 401;
          return;
        }

        let event;
        try {
          event = JSON.parse(rawBody || '{}');
        } catch {
          sendJson(res, 400, { error: 'Malformed webhook JSON' });
          status = 400;
          return;
        }

        if (event.type !== 'email.received') {
          sendJson(res, 200, { status: 'ignored', eventType: event.type || '' });
          status = 200;
          return;
        }

        const result = await processIvyReceivedEmail(req, event);
        sendJson(res, 200, {
          status: 'ok',
          mode: config.operations.autoUpload ? 'auto-upload' : 'dry-run',
          result
        });
        status = 200;
        return;
      }

      if (req.method === 'GET' && pathname === '/api/cron/vendor-payables') {
        if (!ivyCronAuthorized(req)) {
          sendJson(res, 401, { error: 'Unauthorized' });
          status = 401;
          return;
        }

        const clock = ivyNewYorkClock();
        if (clock.weekday !== 'Mon' || clock.hour !== 8 || !ivyPayablesMondayIsDue(clock.date)) {
          sendJson(res, 200, {
            status: 'skipped',
            reason: 'Not a scheduled IVY payroll Monday at 8 AM Eastern',
            localDate: clock.date,
            localHour: clock.hour
          });
          status = 200;
          return;
        }

        const periodEnd = ivyPayablesDateAdd(clock.date, -1);
        const periodStart = ivyPayablesDateAdd(clock.date, -14);
        const token = await googleSheetsAccessToken(
          config,
          String(req.headers['x-vercel-oidc-token'] || '')
        );

        if (await ivyPayablesAlreadySent(token, periodEnd)) {
          sendJson(res, 200, {
            status: 'skipped',
            reason: 'IVY vendor payables report was already sent for this pay period',
            periodStart,
            periodEnd
          });
          status = 200;
          return;
        }

        const report = await ivyBuildPayables(token, periodStart, periodEnd);
        const recipient = config.operations.payablesEmailTo;
        await ivyEmailPayables(report, recipient);
        await ivyRecordPayablesRun(token, report, recipient);

        sendJson(res, 200, {
          status: 'sent',
          sentTo: recipient,
          periodStart,
          periodEnd,
          knownPayableTotal: report.payableTotal
        });
        status = 200;
        return;
      }

      if (req.method === 'GET' && pathname === '/api/design-preview') {
        const targetEnv = String(process.env.VERCEL_TARGET_ENV || process.env.VERCEL_ENV || '').toLowerCase();
        if (targetEnv === 'production') {
          sendJson(res, 404, { error: 'Not found' }); status = 404; return;
        }
        const sample = applyCustomization(readSampleAgent(), config.branding, config.demoAgent, config.demoTier);
        const previewUpcoming = {
          id: 'demo-upcoming-1009',
          date: '2026-09-28',
          datetime: '2026-09-28T09:00:00-04:00',
          address: '123 Main Street, Westminster, MD 21157',
          location: '123 Main Street, Westminster, MD 21157',
          services: 'Home Inspection + Radon Testing',
          inspector: 'Inspectology Team',
          status: 'Scheduled',
          published: false,
          canceled: false,
          spectoraUrl: 'https://portal.spectora.com/inspection/design-preview'
        };
        sendJson(res, 200, {
          ...sample,
          inspections: [previewUpcoming, ...(sample.inspections || [])],
          meta: { mode: 'design-preview' }
        }); status = 200; return;
      }
      if (req.method === 'POST' && pathname === '/api/admin/auth/request-code') {
        if (!adminEmailAuthConfigured(config)) {
          sendJson(res, 503, { error: 'Admin email sign-in is not configured yet' }); status = 503; return;
        }

        const body = await readJsonBody(req, 8_000);
        const email = normalizedAdminEmail(body.email);
        if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          sendJson(res, 400, { error: 'Enter a valid email address' }); status = 400; return;
        }

        const sourceIp = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '')
          .split(',')[0].trim();
        const rateKey = crypto.createHash('sha256')
          .update(`admin-code:${sourceIp}:${email}`)
          .digest('hex');

        if (!allowAdminAuthRequest(rateKey)) {
          sendJson(res, 429, { error: 'Too many sign-in attempts. Please wait a few minutes and try again.' });
          status = 429;
          return;
        }

        const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
        const challenge = createAdminChallenge(config, email, code);

        if (adminEmailAllowed(config, email)) {
          const delivery = await sendAdminSignInCode(config, email, code);
          if (!delivery.sent) {
            sendJson(res, 503, { error: 'Unable to send the sign-in code right now. Please try again.' });
            status = 503;
            return;
          }
        }

        sendJson(res, 200, {
          status: 'ok',
          challenge,
          expiresInMinutes: Math.round(config.adminAuth.codeTtlSeconds / 60),
          message: 'If this email is authorized, a sign-in code has been sent.'
        });
        status = 200;
        return;
      }

      if (req.method === 'POST' && pathname === '/api/admin/auth/verify') {
        if (!adminEmailAuthConfigured(config)) {
          sendJson(res, 503, { error: 'Admin email sign-in is not configured yet' }); status = 503; return;
        }

        const body = await readJsonBody(req, 12_000);
        const email = normalizedAdminEmail(body.email);
        const code = String(body.code || '').trim();
        const challenge = String(body.challenge || '').trim();

        const sourceIp = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '')
          .split(',')[0].trim();
        const rateKey = crypto.createHash('sha256')
          .update(`admin-verify:${sourceIp}:${email}`)
          .digest('hex');

        if (!allowAdminAuthRequest(rateKey)) {
          sendJson(res, 429, { error: 'Too many sign-in attempts. Please wait a few minutes and try again.' });
          status = 429;
          return;
        }

        let verifiedEmail;
        try {
          verifiedEmail = verifyAdminChallenge(config, challenge, email, code);
        } catch {
          sendJson(res, 401, { error: 'Invalid or expired sign-in code' }); status = 401; return;
        }

        const session = createAdminSession(config, verifiedEmail);
        try {
          await sendAdminSecurityNotice(config, verifiedEmail);
        } catch {}

        sendJson(
          res,
          200,
          { status: 'ok', email: verifiedEmail },
          { 'Set-Cookie': adminSessionCookie(config, session) }
        );
        status = 200;
        return;
      }

      if (req.method === 'POST' && pathname === '/api/admin/auth/logout') {
        sendJson(
          res,
          200,
          { status: 'ok' },
          { 'Set-Cookie': clearAdminSessionCookie() }
        );
        status = 200;
        return;
      }

      if (pathname.startsWith('/api/admin/')) {
        if (!config.adminAccessKey && !adminEmailAuthConfigured(config)) {
          sendJson(res, 503, { error: 'Admin access is not configured' }); status = 503; return;
        }
        const identity = adminIdentity(req, config);
        if (!identity) {
          sendJson(res, 401, { error: 'Admin sign-in required' }); status = 401; return;
        }
        if (req.method === 'GET' && pathname === '/api/admin/session') {
          const drive = config.googleDrive || {};
          const profileEmail = config.profileNotifications || {};
          const spectoraMissing = [];
          if (config.mode !== 'live') spectoraMissing.push('PORTAL_MODE=live');
          if (!config.apiKey) spectoraMissing.push('SPECTORA_API_KEY');
          if (!config.companyId) spectoraMissing.push('SPECTORA_COMPANY_ID');
          if (!config.signingSecret) spectoraMissing.push('PORTAL_SIGNING_SECRET');

          sendJson(res, 200, {
            status: 'ok',
            admin: {
              email: identity.email || '',
              method: identity.method
            },
            readiness: {
              environment: config.deploymentEnvironment || config.mode || 'unknown',
              spectora: spectoraMissing.length === 0,
              spectoraMissing,
              googleDrive: Boolean(
                drive.projectNumber &&
                drive.poolId &&
                drive.providerId &&
                drive.serviceAccountEmail &&
                drive.backupFolderId
              ),
              openAi: Boolean(config.ai?.apiKey),
              profileEmail: Boolean(
                profileEmail.resendApiKey &&
                profileEmail.to &&
                profileEmail.from
              ),
              adminAccess: Boolean(config.adminAccessKey || adminEmailAuthConfigured(config)),
              adminEmailLogin: adminEmailAuthConfigured(config)
            }
          });
          status = 200;
          return;
        }
        if (req.method === 'GET' && pathname === '/api/admin/agents') {
          const search = String(url.searchParams.get('q') || '').trim();
          if (search.length < 2 || search.length > 120) {
            sendJson(res, 400, { error: 'Search must be between 2 and 120 characters' }); status = 400; return;
          }
          const matches = await fetchUpstream('Agent search', query('/v2/connections', {
            'filter[fulltext]': search, 'page[size]': '20'
          }));
          if (!Array.isArray(matches.data)) throw authError('Upstream agent search data missing', 502);
          assertCompanyScope(matches.data, config.companyId);
          const agents = matches.data.map(record => {
            const attrs = record.attributes || {};
            return {
              connectionId: String(record.id || ''),
              firstName: attrs.first_name || '',
              lastName: attrs.last_name || '',
              agency: attrs.agency_name || '',
              email: attrs.email || '',
              phone: attrs.phone || attrs.phone_number || ''
            };
          }).filter(agent => /^[1-9][0-9]*$/.test(agent.connectionId));
          sendJson(res, 200, { agents }); status = 200; return;
        }
        if (req.method === 'GET' && pathname === '/api/admin/drive-backup-test') {
          const address = String(url.searchParams.get('address') || '').trim();
          const date = String(url.searchParams.get('date') || '').trim();
          if (!address || address.length > 200) {
            sendJson(res, 400, { error: 'A property address is required' }); status = 400; return;
          }
          if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            sendJson(res, 400, { error: 'Inspection date must use YYYY-MM-DD format' }); status = 400; return;
          }

          const token = await googleDriveAccessToken(
            config,
            String(req.headers['x-vercel-oidc-token'] || '')
          );
          const rootFiles = await googleDriveListChildren(token, config.googleDrive.backupFolderId);
          const street = address.split(',')[0].trim();
          const normalizedStreet = normalizeDriveMatchText(street);
          const dateLabels = dateToBackupLabels(date);

          const folders = rootFiles.filter(file =>
            file.mimeType === 'application/vnd.google-apps.folder'
          );

          const matchingFolders = folders.filter(file => {
            const name = String(file.name || '');
            const normalizedName = normalizeDriveMatchText(name);
            const streetMatches = normalizedName.includes(normalizedStreet);
            const dateMatches = dateLabels.some(label => name.includes(label));
            return streetMatches && dateMatches;
          });

          if (!matchingFolders.length) {
            sendJson(res, 404, {
              error: 'No matching Spectora backup folder found',
              expectedStreet: street,
              expectedDateFormats: dateLabels,
              folderCount: folders.length,
              sampleFolders: folders.slice(0, 20).map(file => file.name)
            });
            status = 404;
            return;
          }

          const folder = matchingFolders[0];
          const files = await googleDriveListChildren(token, folder.id);
          const pdfs = files.filter(file => file.mimeType === 'application/pdf');
          const fullReport = pdfs.find(file =>
            /inspectology home inspection report/i.test(file.name || '') &&
            !/-summary\.pdf$/i.test(file.name || '')
          ) || null;
          const summaryReport = pdfs.find(file => /-summary\.pdf$/i.test(file.name || '')) || null;

          sendJson(res, 200, {
            folder: { id: folder.id, name: folder.name, webViewLink: folder.webViewLink || '' },
            fullReport,
            summaryReport,
            pdfCount: pdfs.length,
            files: pdfs
          });
          status = 200;
          return;
        }
        if (req.method === 'GET' && pathname === '/api/admin/report-test') {
          const connectionId = validatedPositiveDecimalId(url.searchParams.get('connectionId'), 'Spectora connection ID');
          guard.context.getStore().id=connectionId;
          const address = String(url.searchParams.get('address') || '').trim();
          const date = String(url.searchParams.get('date') || '').trim();

          if (!address || address.length > 200) {
            sendJson(res, 400, { error: 'A property address is required' }); status = 400; return;
          }
          if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            sendJson(res, 400, { error: 'Date must use YYYY-MM-DD format' }); status = 400; return;
          }

          const streetAddress = address.split(',')[0].trim();
          const inspections = await fetchUpstream('Inspection lookup', query('/v2/inspections', {
            'filter[connection_id]': connectionId,
            'filter[address]': streetAddress,
            include: 'company,buying_agent,selling_agent,inspection_attachments',
            sort: '-datetime',
            'page[size]': '50'
          }));

          if (!Array.isArray(inspections.data)) throw authError('Upstream inspection lookup data missing', 502);
          const matchingInspections = inspectionsForAgent(inspections.data, config.companyId, connectionId);

          const candidates = matchingInspections.map(record => {
            const attrs = record.attributes || {};
            return {
              id: String(record.id || ''),
              datetime: attrs.datetime || '',
              fullAddress: attrs.full_address || [
                attrs.property_address,
                attrs.property_address_2,
                [attrs.property_city, attrs.property_state, attrs.property_zip].filter(Boolean).join(' ')
              ].filter(Boolean).join(', '),
              publishedAt: attrs.published_at || null,
              slug: attrs.slug || ''
            };
          });

          const selected = candidates.find(item => !date || String(item.datetime).slice(0, 10) === date) || null;
          if (!selected) {
            sendJson(res, 404, {
              error: 'Matching inspection not found',
              candidates
            });
            status = 404;
            return;
          }

          const attachmentResponse = await fetchUpstream('Inspection attachment lookup', query('/v2/inspection_attachments', {
            'filter[inspection_id]': selected.id,
            sort: '-created_at',
            'page[size]': '200'
          }));

          if (!Array.isArray(attachmentResponse.data)) throw authError('Upstream attachment data missing', 502);

          const attachments = attachmentResponse.data.map(record => {
            const attrs = record.attributes || {};
            return {
              id: String(record.id || ''),
              name: attrs.name || '',
              fileName: attrs.file_file_name || '',
              description: attrs.description || '',
              report: Boolean(attrs.report),
              internalOnly: Boolean(attrs.internal_only),
              fileUrl: attrs.file_url || '',
              attachmentType: attrs.attachment_type || '',
              createdAt: attrs.created_at || ''
            };
          });

          sendJson(res, 200, {
            inspection: selected,
            attachments,
            pdfAttachments: attachments.filter(item =>
              /\.pdf(?:$|\?)/i.test(item.fileName) ||
              /\.pdf(?:$|\?)/i.test(item.fileUrl)
            )
          });
          status = 200;
          return;
        }
        if (req.method === 'POST' && pathname === '/api/admin/report-link-test') {
          const body = await readJsonBody(req);
          const reportUrl = String(body.url || '').trim();
          const result = await fetchPublishedSpectoraReport(reportUrl);

          const plainText = htmlToPlainText(result.body);
          const titleMatch = result.body.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
          const title = titleMatch ? htmlToPlainText(titleMatch[1]) : '';

          sendJson(res, 200, {
            statusCode: result.statusCode,
            contentType: result.contentType,
            title,
            htmlBytes: Buffer.byteLength(result.body, 'utf8'),
            textCharacters: plainText.length,
            containsAddress: /948\s+Glenangus\s+Dr/i.test(plainText),
            containsInspectionTerms: /(roof|electrical|plumbing|foundation|inspection|summary|defect)/i.test(plainText),
            textPreview: plainText.slice(0, 1200)
          });
          status = 200;
          return;
        }
        if (req.method === 'POST' && pathname === '/api/admin/report-api-test') {
          const body = await readJsonBody(req);
          const reportUrl = String(body.url || '').trim();
          const result = await fetchHermesPublicReport(reportUrl);

          const jsonShape = result.json ? summarizeJsonShape(result.json) : [];
          const serialized = result.json ? JSON.stringify(result.json) : result.body;
          const textPreview = serialized.slice(0, 5000);

          sendJson(res, 200, {
            reportUuid: result.reportUuid,
            statusCode: result.statusCode,
            contentType: result.contentType,
            responseBytes: Buffer.byteLength(result.body, 'utf8'),
            json: Boolean(result.json),
            topLevelKeys: result.json && typeof result.json === 'object' && !Array.isArray(result.json)
              ? Object.keys(result.json).slice(0, 80)
              : [],
            jsonShape,
            containsAddress: /948\s+Glenangus\s+Dr/i.test(serialized),
            containsReportContent: /(section|comment|defect|finding|observation|summary|roof|electrical|plumbing)/i.test(serialized),
            preview: textPreview
          });
          status = 200;
          return;
        }
        if (req.method === 'POST' && pathname === '/api/admin/report-network-test') {
          const body = await readJsonBody(req);
          const reportUrl = String(body.url || '').trim();
          const page = await fetchPublishedSpectoraReport(reportUrl);

          const scriptSources = extractScriptSources(page.body, page.finalUrl);
          const scannedScripts = [];
          const endpointCandidates = new Set();
          const likelyApiPaths = new Set();
          const bundleContexts = [];
          const hermesContexts = [];

          for (const scriptUrl of scriptSources.slice(0, 6)) {
            let parsed;
            try { parsed = new URL(scriptUrl); }
            catch { continue; }

            if (parsed.protocol !== 'https:' || !isAllowedSpectoraAssetHost(parsed.hostname)) {
              scannedScripts.push({
                url: scriptUrl,
                scanned: false,
                reason: 'External non-Spectora script'
              });
              continue;
            }

            try {
              const asset = await fetchSpectoraPublicAsset(scriptUrl);
              const scan = scanBundleEndpointCandidates(asset.body);
              for (const candidate of scan.candidates) endpointCandidates.add(candidate);
              for (const value of scan.likelyApiPaths || []) likelyApiPaths.add(value);
              for (const item of scan.contexts) bundleContexts.push(item);
              for (const item of scanHermesUsage(asset.body)) hermesContexts.push(item);
              scannedScripts.push({
                url: scriptUrl,
                scanned: true,
                statusCode: asset.statusCode,
                contentType: asset.contentType,
                bytes: Buffer.byteLength(asset.body, 'utf8'),
                candidateCount: scan.candidates.length,
                likelyApiPathCount: (scan.likelyApiPaths || []).length,
                contextCount: scan.contexts.length
              });
            } catch (error) {
              scannedScripts.push({
                url: scriptUrl,
                scanned: false,
                reason: error.message
              });
            }
          }

          sendJson(res, 200, {
            reportStatus: page.statusCode,
            scriptSources,
            scannedScripts,
            endpointCandidates: [...endpointCandidates].slice(0, 100),
            likelyApiPaths: [...likelyApiPaths].slice(0, 160),
            bundleContexts: bundleContexts.slice(0, 50),
            hermesContexts: hermesContexts.slice(0, 40)
          });
          status = 200;
          return;
        }
        if (req.method === 'GET' && pathname === '/api/admin/ivy/inbox-review') {
          let gmailData;
          try {
            gmailData = await ivyGmailThreads(
              config,
              String(req.headers['x-vercel-oidc-token'] || ''),
              { maxResults: 15 }
            );
          } catch (error) {
            error.safeDetail = 'Gmail Shadow Mode authentication/read failed: ' +
              String(error?.message || error || 'Unknown Google error').slice(0, 700);
            throw error;
          }

          let review;
          try {
            review = await ivyAnalyzeInboxThreads(config, gmailData);
          } catch (error) {
            error.safeDetail = 'Gmail was read successfully, but IVY inbox analysis failed: ' +
              String(error?.message || error || 'Unknown analysis error').slice(0, 700);
            throw error;
          }

          sendJson(res, 200, {
            status: 'ok',
            mode: 'shadow',
            mailbox: gmailData.mailbox,
            readOnly: true,
            items: review
          });
          status = 200;
          return;
        }

        if (req.method === 'GET' && pathname === '/api/admin/ivy/payables') {
          const start = ivyPayablesDate(url.searchParams.get('start'));
          const end = ivyPayablesDate(url.searchParams.get('end'));
          if (!start || !end || start > end) {
            sendJson(res, 400, { error: 'Use start and end dates in YYYY-MM-DD format' });
            status = 400;
            return;
          }
          const token = await googleSheetsAccessToken(
            config,
            String(req.headers['x-vercel-oidc-token'] || '')
          );
          const report = await ivyBuildPayables(token, start, end);
          sendJson(res, 200, { status: 'ok', report });
          status = 200;
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/ivy/payables/email') {
          const body = await readJsonBody(req, 12_000);
          const start = ivyPayablesDate(body.start);
          const end = ivyPayablesDate(body.end);
          if (!start || !end || start > end) {
            sendJson(res, 400, { error: 'Use start and end dates in YYYY-MM-DD format' });
            status = 400;
            return;
          }
          const token = await googleSheetsAccessToken(
            config,
            String(req.headers['x-vercel-oidc-token'] || '')
          );
          const report = await ivyBuildPayables(token, start, end);
          await ivyEmailPayables(report, body.to || config.operations.payablesEmailTo);
          sendJson(res, 200, {
            status: 'ok',
            sentTo: body.to || config.operations.payablesEmailTo,
            report
          });
          status = 200;
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/ivy/exceptions/source') {
          const body = await readJsonBody(req, 8_000);
          const sourceEmailId = String(body.sourceEmailId || '').trim();
          if (!sourceEmailId) {
            sendJson(res, 400, { error: 'Source email ID is required' });
            status = 400;
            return;
          }
          if (!config.operations.resendApiKey) {
            sendJson(res, 503, { error: 'IVY email source access is not configured' });
            status = 503;
            return;
          }

          const [email, attachments] = await Promise.all([
            retrieveReceivedEmail(config.operations.resendApiKey, sourceEmailId),
            listReceivedAttachments(config.operations.resendApiKey, sourceEmailId)
          ]);

          sendJson(res, 200, {
            status: 'ok',
            source: {
              id: sourceEmailId,
              from: String(email?.from || ''),
              replyTo: String(email?.reply_to || email?.replyTo || ''),
              to: Array.isArray(email?.to) ? email.to : [],
              cc: Array.isArray(email?.cc) ? email.cc : [],
              subject: String(email?.subject || ''),
              text: String(email?.text || email?.text_body || email?.plain_text || ''),
              createdAt: String(email?.created_at || ''),
              attachments: (attachments || []).map(item => {
                const meta = attachmentMeta(item);
                return {
                  id: meta.id,
                  filename: meta.filename,
                  contentType: meta.contentType,
                  size: meta.size
                };
              })
            }
          });
          status = 200;
          return;
        }

        if (req.method === 'GET' && pathname === '/api/admin/ivy/exceptions/attachment') {
          const sourceEmailId = String(url.searchParams.get('emailId') || '').trim();
          const attachmentId = String(url.searchParams.get('attachmentId') || '').trim();
          if (!sourceEmailId || !attachmentId) {
            sendJson(res, 400, { error: 'Email and attachment IDs are required' });
            status = 400;
            return;
          }
          if (!config.operations.resendApiKey) {
            sendJson(res, 503, { error: 'IVY attachment access is not configured' });
            status = 503;
            return;
          }

          const attachments = await listReceivedAttachments(
            config.operations.resendApiKey,
            sourceEmailId
          );
          const match = (attachments || [])
            .map(attachmentMeta)
            .find(item => item.id === attachmentId);

          if (!match || !match.downloadUrl) {
            sendJson(res, 404, { error: 'Source attachment not found' });
            status = 404;
            return;
          }

          const file = await downloadAttachment(match.downloadUrl);
          const safeName = String(match.filename || 'attachment')
            .replace(/[\r\n"\\]/g, '_')
            .slice(0, 180);
          res.writeHead(200, headers({
            'Content-Type': match.contentType || 'application/octet-stream',
            'Content-Length': String(file.length),
            'Content-Disposition': 'inline; filename="' + safeName + '"',
            'Cache-Control': 'private, no-store'
          }));
          res.end(file);
          status = 200;
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/ivy/exceptions/retry') {
          const body = await readJsonBody(req, 16_000);
          const result = await ivyRetryException(req, body);
          sendJson(res, 200, { status: 'ok', result });
          status = 200;
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/ivy/exceptions/resolve') {
          const body = await readJsonBody(req, 12_000);
          const sourceEmailId = String(body.sourceEmailId || '').trim();
          const attachmentFilename = String(body.attachmentFilename || '').trim();
          const note = String(body.note || 'Manually resolved in IVY.').trim().slice(0, 1000);
          if (!sourceEmailId) {
            sendJson(res, 400, { error: 'Source email ID is required' });
            status = 400;
            return;
          }

          const token = await googleSheetsAccessToken(
            config,
            String(req.headers['x-vercel-oidc-token'] || '')
          );
          const updated = await updateExceptionStatus(
            token,
            config.operations.spreadsheetId,
            {
              sourceEmailId,
              attachmentFilename,
              status: 'Resolved',
              resolutionNotes: note
            }
          );
          if (!updated.updated) {
            sendJson(res, 404, { error: 'Exception not found' });
            status = 404;
            return;
          }

          sendJson(res, 200, { status: 'ok' });
          status = 200;
          return;
        }

        if (req.method === 'GET' && pathname === '/api/admin/ivy/activity') {
          const token = await googleSheetsAccessToken(
            config,
            String(req.headers['x-vercel-oidc-token'] || '')
          );
          const recent = await ivyRecentOperations(token);
          sendJson(res, 200, {
            status: 'ok',
            activity: recent.activity.slice(0, 25),
            exceptions: recent.exceptions.slice(0, 25)
          });
          status = 200;
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/ivy/command') {
          const body = await readJsonBody(req, 12_000);
          const prompt = String(body.prompt || '').trim();
          if (!prompt || prompt.length > 800) {
            sendJson(res, 400, { error: 'IVY commands must be between 1 and 800 characters' });
            status = 400;
            return;
          }

          const token = await googleSheetsAccessToken(
            config,
            String(req.headers['x-vercel-oidc-token'] || '')
          );

          const history = (Array.isArray(body.history) ? body.history : [])
            .slice(-10)
            .map(item => ({
              role: item?.role === 'assistant' ? 'assistant' : 'user',
              text: String(item?.text || '').trim().slice(0, 1200)
            }))
            .filter(item => item.text);
          const conversationText = history
            .map(item => item.text)
            .concat(prompt)
            .join('\n');

          const looksLikePayables =
            ivyLooksLikePayablesCommand(prompt) ||
            (ivyLooksLikePayablesCommand(conversationText) &&
              /\b(?:payroll|invoice|invoices|invoiced|vendor|payable|payables|total|amount|dates?\s+noted|period)\b/i.test(prompt));

          const payablesRange = looksLikePayables
            ? (ivyPayablesRangeFromPrompt(prompt) || ivyPayablesRangeFromPrompt(conversationText))
            : null;

          if (payablesRange) {
            const report = await ivyBuildPayables(token, payablesRange.start, payablesRange.end);
            const vendorKey = ivyExplicitSingleVendorPayablesRequest(prompt);
            sendJson(res, 200, {
              status: 'ok',
              answer: vendorKey
                ? ivyVendorPayablesText(report, vendorKey)
                : ivyPayablesText(report),
              report,
              vendorKey: vendorKey || null,
              payablesRange,
              model: 'ivy-payables'
            });
            status = 200;
            return;
          }

          if (looksLikePayables) {
            sendJson(res, 200, {
              status: 'ok',
              answer: 'I can generate the full third-party vendor payroll report for Lynn Pest Management, Cambro Services, Atlantic Blue, and Young Septic. Tell me the payroll date range, for example 9/28/26 to 10/11/26.',
              model: 'ivy-payables'
            });
            status = 200;
            return;
          }

          const recent = await ivyRecentOperations(token);
          const result = await askIvyOperations(
            config,
            prompt,
            identity,
            recent.activity,
            recent.exceptions
          );

          sendJson(res, 200, {
            status: 'ok',
            answer: result.answer,
            model: result.model
          });
          status = 200;
          return;
        }

        if (req.method === 'GET' && pathname === '/api/admin/ops/resend-key-diagnostic') {
          const key = String(config.operations.resendApiKey || '');
          const fingerprint = key
            ? crypto.createHash('sha256').update(key).digest('hex').slice(0, 12)
            : '';
          sendJson(res, 200, {
            status: 'ok',
            configured: Boolean(key),
            startsWithRe: key.startsWith('re_'),
            length: key.length,
            fingerprint
          });
          status = 200;
          return;
        }

        if (req.method === 'GET' && pathname === '/api/admin/ops/status') {
          sendJson(res, 200, {
            status: 'ok',
            ivy: {
              email: config.operations.ivyEmail,
              spreadsheetConfigured: Boolean(config.operations.spreadsheetId),
              inboundWebhookConfigured: Boolean(config.operations.resendWebhookSecret),
              resendApiConfigured: Boolean(config.operations.resendApiKey),
              autoUpload: config.operations.autoUpload,
              thankReports: config.operations.thankReports
            }
          });
          status = 200;
          return;
        }

        if (req.method === 'GET' && pathname === '/api/admin/ops/sheet-test') {
          const token = await googleSheetsAccessToken(
            config,
            String(req.headers['x-vercel-oidc-token'] || '')
          );
          const rows = await readRows(
            token,
            config.operations.spreadsheetId,
            "'Vendors'!A1:F20"
          );
          sendJson(res, 200, {
            status: 'ok',
            spreadsheetId: config.operations.spreadsheetId,
            vendorRows: Math.max(0, rows.length - 1),
            header: rows[0] || []
          });
          status = 200;
          return;
        }

        if (req.method === 'GET' && pathname === '/api/admin/ops/attachment-types') {
          const targets = [
            {
              name: 'Well Yield Report',
              patterns: [/well[^\\n]{0,40}yield/i, /yield[^\\n]{0,40}well/i]
            },
            {
              name: 'Water Quality Report',
              patterns: [
                /water[^\\n]{0,50}(quality|test|testing|potab|bacteria|lead|coliform)/i,
                /(quality|test|testing|potab|bacteria|lead|coliform)[^\\n]{0,50}water/i
              ]
            },
            {
              name: 'Termite Report',
              patterns: [/termite/i, /\\bwdi\\b/i, /\\bwdo\\b/i, /wood[- ]?destroy/i]
            },
            {
              name: 'Chimney Report',
              patterns: [/chimney/i, /chim\\s*insp/i, /fireplace/i]
            }
          ].map(item => ({
            ...item,
            attachmentTypes: new Set(),
            examples: []
          }));

          const allAttachmentTypes = new Map();
          let scanned = 0;
          let pagesScanned = 0;

          for (let page = 1; page <= 10; page += 1) {
            const response = await listSpectoraAttachmentPage(config.apiKey, page, 200);
            const items = Array.isArray(response?.data) ? response.data : [];
            pagesScanned += 1;
            scanned += items.length;

            for (const item of items) {
              const attributes = item?.attributes || {};
              const type = String(attributes.attachment_type || '').trim();
              const name = String(attributes.name || '').trim();
              const filename = String(
                attributes.file_file_name ||
                attributes.filename ||
                attributes.file_name ||
                ''
              ).trim();
              const description = String(attributes.description || '').trim();
              const haystack = [name, filename, description].filter(Boolean).join('\\n');

              if (type) allAttachmentTypes.set(type, (allAttachmentTypes.get(type) || 0) + 1);

              for (const target of targets) {
                if (!target.patterns.some(pattern => pattern.test(haystack))) continue;
                if (type) target.attachmentTypes.add(type);
                if (target.examples.length < 5) {
                  target.examples.push({
                    inspectionId: String(attributes.inspection_id || ''),
                    name,
                    filename,
                    description,
                    createdAt: String(attributes.created_at || ''),
                    attachmentType: type
                  });
                }
              }
            }

            const allFound = targets.every(item => item.attachmentTypes.size > 0);
            const pagination = response?.meta?.pagination || {};
            const lastPage = Number(pagination.last || 0);
            if (allFound || !items.length || (lastPage && page >= lastPage)) break;
          }

          sendJson(res, 200, {
            status: 'ok',
            scanned,
            pagesScanned,
            mappings: targets.map(item => ({
              name: item.name,
              attachmentTypes: [...item.attachmentTypes],
              examples: item.examples
            })),
            commonAttachmentTypes: [...allAttachmentTypes.entries()]
              .sort((a, b) => b[1] - a[1])
              .slice(0, 20)
              .map(([attachmentType, count]) => ({ attachmentType, count }))
          });
          status = 200;
          return;
        }

        if (req.method === 'POST' && pathname === '/api/admin/invite') {
          const body = await readJsonBody(req);
          const connectionId = validatedPositiveDecimalId(body.connectionId, 'Spectora connection ID');
          guard.context.getStore().id=connectionId;
          const connectionResponse = await fetchUpstream('Invite agent lookup', `/v2/connections/${encodeURIComponent(connectionId)}`);
          assertRecordId(connectionResponse.data, connectionId, 'connection');
          assertCompanyScope([connectionResponse.data], config.companyId);
          const ttlSeconds = 2_592_000;
          const grant = createGrant(connectionId, config.signingSecret, { ttlSeconds, now: nowSeconds() });
          const origin = resolvePortalOrigin(req, config);
          const inviteUrl = `${origin}/agent/${connectionId}#grant=${grant}`;
          sendJson(res, 200, { inviteUrl, expiresInDays: 30 }); status = 200; return;
        }
        sendJson(res, 405, { error: 'Admin operation not allowed' }); status = 405; return;
      }
      if (pathname.startsWith('/api/agent/')) {
        const parts = pathname.slice('/api/agent/'.length).split('/').filter(Boolean);
        const connectionId = parts[0] || '';
        guard.context.getStore().id=connectionId;
        const operation = parts[1] || '';
        if (!connectionId) { sendJson(res, 400, { error: 'Missing connection ID' }); status = 400; return; }

        try {
          authorizeAgentRequest(req, connectionId, { ai: operation === 'ask-report' });
        } catch (error) {
          status = error.statusCode || 401;
          sendJson(res, status, { error: error.message });
          return;
        }

        if (req.method === 'GET' && operation === '') {
          const payload = await getAgentPayload(connectionId);
          if (!payload) { sendJson(res, 404, { error: 'Agent not found' }); status = 404; return; }
          sendJson(res, 200, payload); status = 200; return;
        }

        if (req.method === 'GET' && operation === 'inspections-search') {
          const search = String(url.searchParams.get('q') || '').trim();
          if (search.length < 2 || search.length > 120) {
            sendJson(res, 400, { error: 'Search must be between 2 and 120 characters' }); status = 400; return;
          }

          if (config.mode === 'demo') {
            const sample = applyCustomization(readSampleAgent(), config.branding, config.demoAgent, config.demoTier);
            const normalized = search.toLowerCase();
            const matches = (sample.inspections || []).filter(item =>
              [item.address, item.location, item.city, item.state, item.date, item.inspector, item.services]
                .filter(Boolean)
                .some(value => String(value).toLowerCase().includes(normalized))
            );
            sendJson(res, 200, { inspections: matches.slice(0, 50) }); status = 200; return;
          }

          const inspections = await fetchUpstream('Inspection search', query('/v2/inspections', {
            'filter[connection_id]': connectionId,
            'filter[address]': search,
            include: 'buying_agent,selling_agent,company',
            sort: '-datetime',
            'page[size]': '50'
          }));

          if (!Array.isArray(inspections.data)) throw authError('Upstream inspection search data missing', 502);
          const matchingInspections = inspectionsForAgent(inspections.data, config.companyId, connectionId);

          sendJson(res, 200, {
            inspections: matchingInspections.map(mapInspection)
          });
          status = 200;
          return;
        }

        if (req.method === 'GET' && operation === 'inspector-contact') {
          const inspectionId = String(url.searchParams.get('inspectionId') || '').trim();
          if (!inspectionId) {
            sendJson(res, 400, { error: 'Inspection ID is required' }); status = 400; return;
          }

          if (config.mode === 'demo') {
            sendJson(res, 404, { error: 'Inspector contact is unavailable in demo mode' }); status = 404; return;
          }

          const detail = await fetchUpstream(
            'Inspection inspector lookup',
            `/v2/inspections/${encodeURIComponent(inspectionId)}?include=assignments,buying_agent,selling_agent,company`
          );

          assertRecordId(detail.data, inspectionId, 'inspection');
          if (!inspectionsForAgent([detail.data], config.companyId, connectionId).length) {
            throw authError('Inspection not found for this agent', 403);
          }

          const contacts = mergeInspectorContacts(
            inspectorContactsFromDetail(detail),
            fallbackInspectorContacts(detail)
          );
          if (!contacts.length) {
            sendJson(res, 404, {
              error: 'Inspector email is not available for this inspection',
              inspectorName: String(detail.data?.attributes?.inspector_name || '')
            });
            status = 404;
            return;
          }

          sendJson(res, 200, {
            contacts,
            inspectorName: String(detail.data?.attributes?.inspector_name || '')
          });
          status = 200;
          return;
        }

        if (req.method === 'GET' && operation === 'report-status') {
          const inspectionId = String(url.searchParams.get('inspectionId') || '').trim();
          const payload = await getAgentPayload(connectionId);
          if (!payload) { sendJson(res, 404, { error: 'Agent not found' }); status = 404; return; }

          const inspection = (payload.inspections || []).find(item => String(item.id || '') === inspectionId);
          if (!inspection || !inspection.published) {
            sendJson(res, 404, { error: 'Published inspection not found for this agent' }); status = 404; return;
          }

          if (config.mode === 'demo') {
            sendJson(res, 200, { available: true, demo: true, inspection }); status = 200; return;
          }

          const backup = await findGoogleDriveBackup(
            config,
            String(req.headers['x-vercel-oidc-token'] || ''),
            inspection.location,
            inspection.date
          );

          sendJson(res, 200, {
            available: Boolean(backup.fullReport),
            folderFound: Boolean(backup.folder),
            reportName: backup.fullReport?.name || '',
            inspection
          });
          status = 200;
          return;
        }


        if (req.method === 'POST' && operation === 'profile-change') {
          const body = await readJsonBody(req, 16_000);
          const incoming = body.profile && typeof body.profile === 'object' ? body.profile : {};
          const previous = body.previousProfile && typeof body.previousProfile === 'object'
            ? body.previousProfile
            : {};
          const payload = await getAgentPayload(connectionId);
          if (!payload) { sendJson(res, 404, { error: 'Agent not found' }); status = 404; return; }

          const allowedFields = ['firstName', 'lastName', 'agency', 'phone', 'email', 'city', 'state'];
          const changes = [];

          for (const field of allowedFields) {
            if (!Object.hasOwn(incoming, field)) continue;
            const sourceValue = Object.hasOwn(previous, field)
              ? previous[field]
              : payload.agent?.[field];
            const oldValue = String(sourceValue || '').trim().slice(0, 240);
            const newValue = String(incoming[field] || '').trim().slice(0, 240);
            if (oldValue !== newValue) changes.push({ field, oldValue, newValue });
          }

          if (!changes.length) {
            sendJson(res, 200, { notificationSent: false, noChanges: true, changedFields: [] });
            status = 200;
            return;
          }

          if (config.mode === 'demo') {
            sendJson(res, 200, {
              notificationSent: true,
              demo: true,
              changedFields: changes.map(change => change.field)
            });
            status = 200;
            return;
          }

          const notification = await sendProfileChangeNotification(
            config,
            connectionId,
            payload.agent,
            changes
          );

          sendJson(res, 200, {
            notificationSent: notification.sent,
            notificationStatus: notification.reason || 'sent',
            changedFields: changes.map(change => change.field)
          });
          status = 200;
          return;
        }

        if (req.method === 'POST' && operation === 'ask-report') {
          const body = await readJsonBody(req, 24_000);
          const inspectionId = String(body.inspectionId || '').trim();
          const question = String(body.question || '').trim();
          const history = Array.isArray(body.history) ? body.history : [];

          if (!question || question.length > 1200) {
            sendJson(res, 400, { error: 'Question must be between 1 and 1200 characters' }); status = 400; return;
          }

          const payload = await getAgentPayload(connectionId);
          if (!payload) { sendJson(res, 404, { error: 'Agent not found' }); status = 404; return; }
          const inspection = (payload.inspections || []).find(item => String(item.id || '') === inspectionId);
          if (!inspection || !inspection.published) {
            sendJson(res, 404, { error: 'Published inspection not found for this agent' }); status = 404; return;
          }

          if (config.mode === 'demo') {
            sendJson(res, 200, {
              answer: 'Demo mode confirms the Ask Inspectology AI interface is working. Live answers will be grounded only in the selected inspection report and will cite report sections when available.',
              demo: true
            });
            status = 200;
            return;
          }

          const backup = await findGoogleDriveBackup(
            config,
            String(req.headers['x-vercel-oidc-token'] || ''),
            inspection.location,
            inspection.date
          );

          if (!backup.folder) {
            sendJson(res, 404, { error: 'Spectora backup folder is not available for this inspection yet' }); status = 404; return;
          }
          if (!backup.fullReport) {
            sendJson(res, 404, { error: 'Full inspection report PDF is not available to Inspectology AI yet' }); status = 404; return;
          }

          let pdf;
          try {
            pdf = await googleDriveDownloadFile(backup.token, backup.fullReport.id);
          } catch (error) {
            error.safeDetail = `Report download failed: ${error.message}`;
            throw error;
          }

          let result;
          try {
            result = await askOpenAiAboutReport(
              config,
              pdf,
              backup.fullReport.name,
              question,
              history,
              inspection
            );
          } catch (error) {
            error.safeDetail = `OpenAI request failed: ${error.message}`;
            throw error;
          }

          sendJson(res, 200, {
            answer: result.answer,
            model: result.model,
            usage: result.usage,
            reportName: backup.fullReport.name
          });
          status = 200;
          return;
        }

        sendJson(res, 405, { error: 'Agent operation not allowed' }); status = 405; return;
      }
      if (req.method === 'GET') { sendStatic(res, pathname); status = res.statusCode || res.status || 200; return; }
      sendJson(res, 405, { error: 'Method not allowed' }); status = 405;
    } catch (error) {
      status = Number(error.statusCode) || 502;
      if (!res.headersSent) {
        const payload = { error: status === 502 ? 'Upstream service unavailable' : error.message };
        if (status === 502 && error.safeDetail) payload.detail = error.safeDetail;
        sendJson(res, status, payload);
      } else res.destroy?.();
    } finally {
      const route = pathname === '/api/health'
        ? '/api/health'
        : (pathname.startsWith('/api/admin/')
            ? '/api/admin/:operation'
            : (pathname.startsWith('/api/agent/')
                ? '/api/agent/:id'
                : (pathname.startsWith('/agent/') ? '/agent/:id' : (pathname.startsWith('/admin') ? '/admin' : '/:static-or-not-found'))));
      log({ method: req.method, route, status, durationMs: Math.max(0, nowMs() - startedAt) });
    }
  }

  return { config, handleRequest, getAgentPayload };
}

function createServer(portal) {
  const server = http.createServer((req, res) => {
    Promise.resolve(portal.handleRequest(req, res)).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
      else res.destroy();
    });
  });
  server.on('clientError', (_error, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
  });
  return server;
}

loadEnvFile();

let defaultPortal;

function getDefaultPortal() {
  if (!defaultPortal) defaultPortal = createPortal({ log: () => {} });
  return defaultPortal;
}

async function defaultHandler(req, res) {
  try {
    return await getDefaultPortal().handleRequest(req, res);
  } catch (error) {
    if (!res.headersSent) {
      sendJson(res, 500, {
        error: 'Portal configuration error',
        detail: error?.message || 'Unknown startup error'
      });
    } else {
      res.destroy?.();
    }
  }
}

if (require.main === module) {
  const portal = createPortal();
  const server = createServer(portal);
  server.listen(portal.config.port, () => console.log(`Agent Portal running at http://localhost:${portal.config.port} (${portal.config.mode} mode)`));
}

module.exports = defaultHandler;

Object.assign(module.exports, {
  SECURITY_HEADERS,
  SPECTORA_ORIGIN,
  UpstreamHttpError,
  createConfig,
  createGrant,
  verifyGrant,
  createHttpsUpstream,
  readUpstreamJson,
  createPortal,
  createServer,
  handleRequest: defaultHandler,
  readSampleAgent,
  mapInspection,
  loadEnvFile
});
