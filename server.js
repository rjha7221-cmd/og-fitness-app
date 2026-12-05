const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;

function getLocalIpAddress() {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return 'localhost';
}

// Store active Server-Sent Events clients scoped by gymId
let sseClients = [];

function broadcastToClients(gymId, data) {
  const payload = `data: ${JSON.stringify(data)}\n\n`;
  sseClients.forEach(client => {
    if (client.gymId === gymId) {
      try {
        client.res.write(payload);
      } catch (e) {}
    }
  });
}

// ==========================================
// WhatsApp Automated Engine & Gateway Helper
// ==========================================
function sendWhatsAppViaUltraMsg(instanceId, token, phone, message) {
  return new Promise((resolve, reject) => {
    if (!instanceId || !token) {
      return reject(new Error('WhatsApp instanceId or token is missing'));
    }

    const cleanPhone = String(phone).replace(/[^0-9]/g, '');
    const formattedPhone = cleanPhone.length === 10 ? '91' + cleanPhone : cleanPhone;

    const postData = JSON.stringify({
      token: token,
      to: formattedPhone,
      body: message
    });

    const options = {
      hostname: 'api.ultramsg.com',
      port: 443,
      path: `/${instanceId}/messages/chat`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(postData)
      },
      timeout: 12000
    };

    const req = https.request(options, (res) => {
      let data = '';
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(data);
          if (parsed.sent === 'true' || parsed.id || res.statusCode === 200) {
            resolve(parsed);
          } else {
            reject(new Error(parsed.message || parsed.error || `Send failed (HTTP ${res.statusCode})`));
          }
        } catch (e) {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ raw: data });
          } else {
            reject(new Error(`HTTP ${res.statusCode}: ${data}`));
          }
        }
      });
    });

    req.on('error', (err) => reject(err));
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('WhatsApp Gateway request timed out'));
    });
    req.write(postData);
    req.end();
  });
}

// ==========================================
// Date & Time Helpers (IST)
// ==========================================
function parseTimeStrToMinutes(timeStr) {
  if (!timeStr) return null;
  const match = timeStr.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(AM|PM)?$/i);
  if (!match) return null;
  let hours = parseInt(match[1], 10);
  const minutes = parseInt(match[2], 10);
  const meridian = match[3] ? match[3].toUpperCase() : null;
  if (meridian === 'PM' && hours < 12) hours += 12;
  if (meridian === 'AM' && hours === 12) hours = 0;
  return hours * 60 + minutes;
}

function formatMinutesToTimeStr(totalMinutes) {
  let mins = ((totalMinutes % 1440) + 1440) % 1440;
  const hours = Math.floor(mins / 60);
  const remainingMins = mins % 60;
  const meridian = hours >= 12 ? 'PM' : 'AM';
  const displayHours = String(hours % 12 || 12).padStart(2, '0');
  const displayMins = String(remainingMins).padStart(2, '0');
  return `${displayHours}:${displayMins} ${meridian}`;
}

function getTodayStrIST() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
}

function addDaysToDateStr(dateStr, days) {
  const d = new Date(dateStr + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().split('T')[0];
}

function getDaysDiff(expiryDateStr) {
  if (!expiryDateStr) return 0;
  const todayStr = getTodayStrIST();
  const exp = new Date(expiryDateStr + 'T00:00:00Z');
  const today = new Date(todayStr + 'T00:00:00Z');
  return Math.ceil((exp - today) / (1000 * 60 * 60 * 24));
}

function getNowMinutesIST() {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Kolkata',
    hour: 'numeric',
    minute: 'numeric',
    hour12: false
  }).formatToParts(new Date());
  const h = parseInt(parts.find(p => p.type === 'hour').value, 10);
  const m = parseInt(parts.find(p => p.type === 'minute').value, 10);
  return h * 60 + m;
}

// ==========================================
// Multi-Tenant SaaS Storage Configuration
// ==========================================
const DATA_DIR = path.join(__dirname, 'data');
const SAAS_DIR = path.join(DATA_DIR, 'saas');
const TENANTS_DATA_DIR = path.join(DATA_DIR, 'tenants');

[DATA_DIR, SAAS_DIR, TENANTS_DATA_DIR].forEach(dir => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

const SAAS_CONFIG_FILE = path.join(SAAS_DIR, 'config.json');
const SAAS_TENANTS_FILE = path.join(SAAS_DIR, 'tenants.json');
const SAAS_LEADS_FILE = path.join(SAAS_DIR, 'leads.json');

const DEFAULT_SAAS_CONFIG = {
  brandName: 'GymDesk',
  tagline: 'Smart Gym CRM & Auto-WhatsApp Platform',
  superAdminPin: process.env.SUPERADMIN_PIN || '744085',
  sellerName: 'Rishi Jha',
  sellerPhone: '7440858141',
  sellerUpi: 'gymdesk@upi',
  yearlyPrice: 4000,
  trialDays: 14
};

function getSaasConfig() {
  if (fs.existsSync(SAAS_CONFIG_FILE)) {
    try {
      return { ...DEFAULT_SAAS_CONFIG, ...JSON.parse(fs.readFileSync(SAAS_CONFIG_FILE, 'utf8')) };
    } catch (e) {}
  }
  fs.writeFileSync(SAAS_CONFIG_FILE, JSON.stringify(DEFAULT_SAAS_CONFIG, null, 2), 'utf8');
  return DEFAULT_SAAS_CONFIG;
}

function saveSaasConfig(cfg) {
  fs.writeFileSync(SAAS_CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
}

function getPublicSellerInfo() {
  const cfg = getSaasConfig();
  return {
    brandName: cfg.brandName,
    tagline: cfg.tagline,
    sellerName: cfg.sellerName,
    sellerPhone: cfg.sellerPhone,
    sellerUpi: cfg.sellerUpi,
    yearlyPrice: cfg.yearlyPrice,
    trialDays: cfg.trialDays
  };
}

function getTenants() {
  if (fs.existsSync(SAAS_TENANTS_FILE)) {
    try { return JSON.parse(fs.readFileSync(SAAS_TENANTS_FILE, 'utf8')); } catch (e) {}
  }
  return [];
}

function saveTenants(tenants) {
  fs.writeFileSync(SAAS_TENANTS_FILE, JSON.stringify(tenants, null, 2), 'utf8');
}

function getLeads() {
  if (fs.existsSync(SAAS_LEADS_FILE)) {
    try { return JSON.parse(fs.readFileSync(SAAS_LEADS_FILE, 'utf8')); } catch (e) {}
  }
  return [];
}

function saveLeads(leads) {
  fs.writeFileSync(SAAS_LEADS_FILE, JSON.stringify(leads, null, 2), 'utf8');
}

function sanitizeGymId(rawId) {
  const cleaned = String(rawId || 'demo').toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return cleaned || 'demo';
}

function getDefaultSettingsForTenant(tenant) {
  const gymId = tenant ? tenant.gymId : 'demo';
  const gymName = tenant ? tenant.gymName : 'Demo Fitness Club';
  const ownerName = tenant ? tenant.ownerName : 'Gym Owner';
  const phone = tenant ? tenant.phone : '9876543210';
  const email = tenant ? tenant.email : 'owner@gymdesk.in';

  return {
    ownerName,
    gymName,
    phone,
    email,
    address: tenant?.city ? `${tenant.city}, India` : 'City Center, Main Road',
    profileImage: '',
    morningTiming: '06:00 AM - 11:30 AM',
    eveningTiming: '04:30 PM - 10:00 PM',
    upiId: 'gym@upi',
    standeeUrl: '',
    autoCheckoutMinutes: 90,
    whatsapp: {
      autoSendEnabled: true,
      sendHour: 9,
      instanceId: '',
      token: '',
      testPhone: phone
    },
    plans: [
      { id: 'p1', name: '1 Month Essential', price: 1499, durationDays: 30 },
      { id: 'p2', name: '3 Months Strength', price: 3999, durationDays: 90 },
      { id: 'p3', name: '6 Months Pro Athlete', price: 6999, durationDays: 180 },
      { id: 'p4', name: '12 Months Elite VIP', price: 11999, durationDays: 365 }
    ],
    gymId
  };
}

function getTenantPaths(gymId) {
  const safeId = sanitizeGymId(gymId);
  const dir = path.join(TENANTS_DATA_DIR, safeId);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return {
    gymId: safeId,
    dir,
    membersFile: path.join(dir, 'members.json'),
    attendanceFile: path.join(dir, 'attendance.json'),
    expensesFile: path.join(dir, 'expenses.json'),
    settingsFile: path.join(dir, 'settings.json')
  };
}

// Bootstrap SaaS config & migrate legacy single-tenant data into 'demo' tenant seamlessly
function bootstrapSaasDatabase() {
  getSaasConfig();
  let tenants = getTenants();

  if (tenants.length === 0) {
    const demoTenant = {
      gymId: 'demo',
      gymName: 'Demo Fitness Club',
      ownerName: 'Rishi Jha',
      phone: '7440858141',
      email: 'demo@gymdesk.in',
      city: 'Indore',
      planType: 'Yearly',
      yearlyFee: 4000,
      totalRevenuePaid: 4000,
      licenseKey: 'GD-DEMO-2027',
      pin: '1234',
      status: 'Active',
      createdAt: getTodayStrIST(),
      expiryDate: '2030-12-31',
      isDemo: true
    };
    tenants = [demoTenant];
    saveTenants(tenants);
  }

  const demoPaths = getTenantPaths('demo');
  const legacyMap = [
    { legacy: path.join(DATA_DIR, 'members.json'), target: demoPaths.membersFile, fallback: [] },
    { legacy: path.join(DATA_DIR, 'attendance.json'), target: demoPaths.attendanceFile, fallback: [] },
    { legacy: path.join(DATA_DIR, 'expenses.json'), target: demoPaths.expensesFile, fallback: [] },
    { legacy: path.join(DATA_DIR, 'settings.json'), target: demoPaths.settingsFile, fallback: getDefaultSettingsForTenant(tenants[0]) }
  ];

  legacyMap.forEach(({ legacy, target, fallback }) => {
    if (!fs.existsSync(target)) {
      if (fs.existsSync(legacy)) {
        try {
          fs.copyFileSync(legacy, target);
          return;
        } catch (e) {}
      }
      fs.writeFileSync(target, JSON.stringify(fallback, null, 2), 'utf8');
    }
  });

  if (!fs.existsSync(SAAS_LEADS_FILE)) {
    saveLeads([]);
  }
}

bootstrapSaasDatabase();

function resolveTenantId(req, parsedUrl) {
  const headerGym = req.headers['x-gym-id'];
  const queryGym = parsedUrl.searchParams.get('gym');
  return sanitizeGymId(headerGym || queryGym || 'demo');
}

function getTenantRecord(gymId) {
  const safeId = sanitizeGymId(gymId);
  const tenants = getTenants();
  return tenants.find(t => t.gymId === safeId) || null;
}

function isTenantAccessAllowed(gymId) {
  const tenant = getTenantRecord(gymId);
  if (!tenant) return { allowed: false, reason: 'NOT_FOUND', message: 'Gym account nahi mila.' };
  if (tenant.status === 'Suspended') {
    return { allowed: false, reason: 'SUSPENDED', tenant, message: 'Aapka GymDesk account suspend kiya gaya hai.' };
  }
  const daysLeft = getDaysDiff(tenant.expiryDate);
  if (!tenant.isDemo && daysLeft < 0) {
    return { allowed: false, reason: 'EXPIRED', tenant, daysLeft, message: 'Aapka ₹4,000 Yearly Plan expire ho chuka hai.' };
  }
  return { allowed: true, tenant, daysLeft };
}

// Tenant-Scoped Data Getters & Savers
function getStoredMembers(gymId) {
  const p = getTenantPaths(gymId);
  if (fs.existsSync(p.membersFile)) {
    try { return JSON.parse(fs.readFileSync(p.membersFile, 'utf8')); } catch (e) {}
  }
  return [];
}
function saveStoredMembers(gymId, members) {
  const p = getTenantPaths(gymId);
  fs.writeFileSync(p.membersFile, JSON.stringify(members, null, 2), 'utf8');
}

function autoResolveFloorAttendance(gymId, attendance) {
  const settings = getStoredSettings(gymId);
  const autoCheckoutMins = parseInt(settings.autoCheckoutMinutes) || 90;
  const todayStr = getTodayStrIST();
  const nowMins = getNowMinutesIST();
  let updated = false;

  attendance.forEach(rec => {
    if (!rec.checkOutTime) {
      if (rec.date && rec.date < todayStr) {
        rec.checkOutTime = rec.checkInTime || 'Completed';
        rec.status = 'Completed (Auto)';
        updated = true;
        return;
      }
      if (rec.date === todayStr && rec.checkInTime) {
        const inMins = parseTimeStrToMinutes(rec.checkInTime);
        if (inMins !== null) {
          const elapsedMins = nowMins - inMins;
          if (elapsedMins >= autoCheckoutMins) {
            rec.checkOutTime = formatMinutesToTimeStr(inMins + autoCheckoutMins);
            rec.status = 'Completed (Auto)';
            updated = true;
          }
        }
      }
    }
  });

  if (updated) {
    saveStoredAttendance(gymId, attendance);
  }
  return attendance;
}

function getStoredAttendance(gymId) {
  const p = getTenantPaths(gymId);
  let list = [];
  if (fs.existsSync(p.attendanceFile)) {
    try { list = JSON.parse(fs.readFileSync(p.attendanceFile, 'utf8')); } catch (e) {}
  }
  return autoResolveFloorAttendance(gymId, list);
}
function saveStoredAttendance(gymId, att) {
  const p = getTenantPaths(gymId);
  fs.writeFileSync(p.attendanceFile, JSON.stringify(att, null, 2), 'utf8');
}

function getStoredSettings(gymId) {
  const p = getTenantPaths(gymId);
  const tenant = getTenantRecord(gymId);
  const defaults = getDefaultSettingsForTenant(tenant);
  if (fs.existsSync(p.settingsFile)) {
    try { return { ...defaults, ...JSON.parse(fs.readFileSync(p.settingsFile, 'utf8')) }; } catch (e) {}
  }
  return defaults;
}
function saveStoredSettings(gymId, settings) {
  const p = getTenantPaths(gymId);
  fs.writeFileSync(p.settingsFile, JSON.stringify(settings, null, 2), 'utf8');
}

function getStoredExpenses(gymId) {
  const p = getTenantPaths(gymId);
  if (fs.existsSync(p.expensesFile)) {
    try { return JSON.parse(fs.readFileSync(p.expensesFile, 'utf8')); } catch (e) {}
  }
  return [];
}
function saveStoredExpenses(gymId, expenses) {
  const p = getTenantPaths(gymId);
  fs.writeFileSync(p.expensesFile, JSON.stringify(expenses, null, 2), 'utf8');
}

// ==========================================
// Automated WhatsApp Reminder & Birthday Engines (Multi-Tenant)
// ==========================================
function generateExpiryReminderText(member, gymName, gymPhone, daysRemaining) {
  let urgency = 'khatam ho chuki hai';
  if (daysRemaining === 2) urgency = '2 din me';
  else if (daysRemaining === 1) urgency = 'kal (1 din me)';
  else if (daysRemaining > 0) urgency = `${daysRemaining} din me`;

  return (
    `💪 *${gymName || 'GYMDESK FITNESS'} - MEMBERSHIP ALERT*\n\n` +
    `Namaste *${member.name}* Ji,\n` +
    `Aapki gym membership (${member.planName || 'Workout Plan'}) *${urgency} (${member.expiryDate})* ko expire ho rahi hai.\n\n` +
    `Apni transformation progress continue rakhne ke liye kripya reception desk par jakar ya online apna plan renew karwayein.\n\n` +
    `📍 ${gymName || 'Gym Reception'}\n` +
    `📞 Helpline: +91 ${gymPhone || '9876543210'}\n` +
    `Stay Hard & Keep Grinding! 🏋️‍♂️`
  );
}

async function processDailyWhatsAppReminders(gymId, forceAll = false) {
  const settings = getStoredSettings(gymId);
  const wa = settings.whatsapp || {};

  if (!wa.instanceId || !wa.token) {
    return { success: false, error: 'WhatsApp Gateway instanceId or token not configured' };
  }

  const members = getStoredMembers(gymId);
  const todayStr = getTodayStrIST();

  const results = {
    totalChecked: members.length,
    sentCount: 0,
    skippedCount: 0,
    errors: []
  };

  for (const m of members) {
    if (!m.expiryDate || !m.phone) {
      results.skippedCount++;
      continue;
    }

    if (!forceAll && m.lastReminderDate === todayStr) {
      results.skippedCount++;
      continue;
    }

    const expDate = new Date(m.expiryDate);
    const diffTime = expDate - new Date(todayStr);
    const daysRemaining = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    const isTarget = (daysRemaining <= 2 && daysRemaining >= -7);

    if (!isTarget) {
      results.skippedCount++;
      continue;
    }

    const message = generateExpiryReminderText(m, settings.gymName, settings.phone, daysRemaining);

    try {
      await sendWhatsAppViaUltraMsg(wa.instanceId, wa.token, m.phone, message);
      m.lastReminderDate = todayStr;
      results.sentCount++;

      broadcastToClients(gymId, {
        type: 'WHATSAPP_AUTO_SENT',
        data: {
          memberId: m.id,
          memberName: m.name,
          phone: m.phone,
          expiryDate: m.expiryDate,
          sentTime: new Date().toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })
        }
      });
    } catch (err) {
      results.errors.push({ memberId: m.id, name: m.name, error: err.message });
    }
  }

  if (results.sentCount > 0) {
    saveStoredMembers(gymId, members);
  }

  return { success: true, ...results };
}

async function processDailyBirthdayWishes(gymId) {
  const settings = getStoredSettings(gymId);
  const wa = settings.whatsapp || {};
  if (!wa.instanceId || !wa.token) return { success: false, sent: 0 };

  const members = getStoredMembers(gymId);
  const todayStr = getTodayStrIST();
  const currentMonthDay = todayStr.slice(5);
  const currentYear = todayStr.slice(0, 4);

  let sent = 0;
  for (const m of members) {
    if (!m.dob || !m.phone) continue;
    const memberMonthDay = m.dob.slice(5);
    if (memberMonthDay === currentMonthDay && m.lastBirthdayWishYear !== currentYear) {
      const wishText =
        `🎉 *HAPPY BIRTHDAY ${m.name.toUpperCase()} JI!* 🎂\n\n` +
        `${settings.gymName || 'Gym'} family ki taraf se aapko janamdin ki dher saari shubhkamnayein!\n\n` +
        `Bhagwan aapko hamesha fit, healthy aur strong rakhe. Apne transformation goals achieve karte rahiye! 💪\n\n` +
        `Stay Hard & Keep Grinding! 🏋️‍♂️\n` +
        `— *${settings.gymName || 'Team'}*`;

      try {
        await sendWhatsAppViaUltraMsg(wa.instanceId, wa.token, m.phone, wishText);
        m.lastBirthdayWishYear = currentYear;
        sent++;
        broadcastToClients(gymId, {
          type: 'WHATSAPP_AUTO_SENT',
          data: {
            memberId: m.id,
            memberName: m.name,
            phone: m.phone,
            note: 'Birthday Wish Sent 🎂',
            sentTime: new Date().toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })
          }
        });
      } catch (e) {
        console.error(`[Birthday Engine][${gymId}] Error:`, e.message);
      }
    }
  }

  if (sent > 0) {
    saveStoredMembers(gymId, members);
  }
  return { success: true, sent };
}

let lastAutoSendDate = '';
function startDailyReminderScheduler() {
  setInterval(async () => {
    try {
      const todayStr = getTodayStrIST();
      const nowMins = getNowMinutesIST();
      const currentHour = Math.floor(nowMins / 60);

      if (currentHour >= 9 && lastAutoSendDate !== todayStr) {
        lastAutoSendDate = todayStr;
        const tenants = getTenants();
        for (const t of tenants) {
          if (t.status !== 'Active') continue;
          if (!t.isDemo && getDaysDiff(t.expiryDate) < 0) continue;

          const settings = getStoredSettings(t.gymId);
          const wa = settings.whatsapp || {};
          if (!wa.autoSendEnabled || !wa.instanceId || !wa.token) continue;

          await processDailyWhatsAppReminders(t.gymId, false);
          await processDailyBirthdayWishes(t.gymId);
        }
      }
    } catch (e) {
      console.error('[WhatsApp Auto-Scheduler] Error:', e.message);
    }
  }, 15 * 60 * 1000);
}

startDailyReminderScheduler();

// ==========================================
// Helper Utilities for HTTP Request Parsing
// ==========================================
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (e) {
        reject(new Error('Invalid JSON payload'));
      }
    });
  });
}

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, X-Gym-Id, X-Admin-Pin',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  });
  res.end(JSON.stringify(data));
}

function verifySuperAdmin(req) {
  const cfg = getSaasConfig();
  const provided = req.headers['x-admin-pin'] || '';
  return provided && String(provided) === String(cfg.superAdminPin);
}

function generateLicenseKey() {
  const part1 = crypto.randomBytes(2).toString('hex').toUpperCase();
  const part2 = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `GD-${part1}-${part2}`;
}

function generateGymSlug(gymName) {
  const base = String(gymName || 'gym')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 16) || 'gym';
  const suffix = Math.floor(100 + Math.random() * 900);
  return `${base}-${suffix}`;
}

// ==========================================
// HTTP Server Routes
// ==========================================
const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, X-Gym-Id, X-Admin-Pin',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
    });
    res.end();
    return;
  }

  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = parsedUrl.pathname;
  const gymId = resolveTenantId(req, parsedUrl);

  // ------------------------------------------
  // A. PUBLIC SAAS & AUTHENTICATION ENDPOINTS
  // ------------------------------------------
  if (pathname === '/api/saas/public-info' && req.method === 'GET') {
    return sendJson(res, 200, { success: true, ...getPublicSellerInfo() });
  }

  if (pathname === '/api/saas/trial-request' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req);
      if (!payload.gymName || !payload.phone) {
        return sendJson(res, 400, { success: false, error: 'Gym ka naam aur WhatsApp mobile number zaroori hai.' });
      }
      const leads = getLeads();
      const newLead = {
        id: 'lead-' + Date.now(),
        gymName: String(payload.gymName).trim(),
        ownerName: String(payload.ownerName || 'Gym Owner').trim(),
        phone: String(payload.phone).replace(/\D/g, ''),
        city: String(payload.city || '').trim(),
        planInterest: payload.planInterest || 'Yearly Plan (₹4,000/yr)',
        status: 'New',
        createdAt: new Date().toISOString(),
        notes: String(payload.notes || '').trim()
      };
      leads.unshift(newLead);
      saveLeads(leads);
      return sendJson(res, 200, { success: true, lead: newLead, sellerInfo: getPublicSellerInfo() });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/auth/gym-login' && req.method === 'POST') {
    try {
      const { identifier, pin, licenseKey } = await readJsonBody(req);
      const tenants = getTenants();

      let tenant = null;
      if (licenseKey) {
        const cleanKey = String(licenseKey).trim().toUpperCase();
        tenant = tenants.find(t => (t.licenseKey || '').toUpperCase() === cleanKey);
      } else if (identifier) {
        const cleanId = String(identifier).trim().toLowerCase();
        const cleanDigits = cleanId.replace(/\D/g, '');
        tenant = tenants.find(t =>
          t.gymId.toLowerCase() === cleanId ||
          (t.licenseKey && t.licenseKey.toLowerCase() === cleanId) ||
          (t.email && t.email.toLowerCase() === cleanId) ||
          (cleanDigits && t.phone && t.phone.replace(/\D/g, '') === cleanDigits)
        );
      }

      if (!tenant) {
        return sendJson(res, 401, { success: false, error: 'Gym account ya License Key nahi mili. Kripya details check karein.' });
      }

      // If logging in via identifier+pin, verify PIN (unless licenseKey matched directly)
      if (!licenseKey) {
        if (!pin || String(pin).trim() !== String(tenant.pin)) {
          return sendJson(res, 401, { success: false, error: 'Galat PIN / Password! Kripya dobara try karein.' });
        }
      }

      const daysRemaining = getDaysDiff(tenant.expiryDate);
      const isExpired = !tenant.isDemo && daysRemaining < 0;

      return sendJson(res, 200, {
        success: true,
        tenant,
        daysRemaining,
        isExpired,
        isSuspended: tenant.status === 'Suspended',
        sellerInfo: getPublicSellerInfo()
      });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/tenant/status' && req.method === 'GET') {
    const check = isTenantAccessAllowed(gymId);
    if (!check.tenant) {
      return sendJson(res, 404, { success: false, error: 'Tenant not found', sellerInfo: getPublicSellerInfo() });
    }
    return sendJson(res, 200, {
      success: true,
      allowed: check.allowed,
      reason: check.reason || 'ACTIVE',
      tenant: check.tenant,
      daysRemaining: check.daysLeft,
      isExpired: !check.tenant.isDemo && check.daysLeft < 0,
      isSuspended: check.tenant.status === 'Suspended',
      sellerInfo: getPublicSellerInfo()
    });
  }

  // ------------------------------------------
  // B. SUPERADMIN SAAS CONTROL ROOM APIs
  // ------------------------------------------
  if (pathname === '/api/admin/login' && req.method === 'POST') {
    try {
      const { pin } = await readJsonBody(req);
      const cfg = getSaasConfig();
      if (!pin || String(pin).trim() !== String(cfg.superAdminPin)) {
        return sendJson(res, 401, { success: false, error: 'Galat SuperAdmin Master PIN!' });
      }
      return sendJson(res, 200, { success: true, config: cfg });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/admin/dashboard' && req.method === 'GET') {
    if (!verifySuperAdmin(req)) return sendJson(res, 401, { success: false, error: 'Unauthorized SuperAdmin' });

    const cfg = getSaasConfig();
    const tenants = getTenants().map(t => {
      const members = getStoredMembers(t.gymId);
      const daysRemaining = getDaysDiff(t.expiryDate);
      const isExpired = !t.isDemo && daysRemaining < 0;
      return {
        ...t,
        memberCount: members.length,
        daysRemaining,
        isExpired
      };
    });
    const leads = getLeads();

    const soldTenants = tenants.filter(t => !t.isDemo);
    const activeYearlyGyms = soldTenants.filter(t => t.planType === 'Yearly' && t.status === 'Active' && !t.isExpired).length;
    const activeTrials = soldTenants.filter(t => t.planType === 'Trial' && t.status === 'Active' && !t.isExpired).length;
    const expiredOrSuspended = soldTenants.filter(t => t.status === 'Suspended' || t.isExpired).length;
    const totalRevenue = soldTenants.reduce((sum, t) => sum + (parseFloat(t.totalRevenuePaid) || 0), 0);
    const newLeadsCount = leads.filter(l => l.status === 'New').length;

    return sendJson(res, 200, {
      success: true,
      config: cfg,
      tenants,
      leads,
      stats: {
        totalGyms: soldTenants.length,
        activeYearlyGyms,
        activeTrials,
        expiredOrSuspended,
        totalRevenue,
        newLeadsCount
      }
    });
  }

  if (pathname === '/api/admin/tenants' && req.method === 'POST') {
    if (!verifySuperAdmin(req)) return sendJson(res, 401, { success: false, error: 'Unauthorized SuperAdmin' });
    try {
      const payload = await readJsonBody(req);
      const cfg = getSaasConfig();
      const tenants = getTenants();

      const gymName = String(payload.gymName || '').trim();
      const ownerName = String(payload.ownerName || 'Gym Owner').trim();
      const phone = String(payload.phone || '').replace(/\D/g, '');
      const email = String(payload.email || '').trim();
      const city = String(payload.city || '').trim();
      const planType = payload.planType || 'Yearly';
      const durationDays = parseInt(payload.durationDays) || (planType === 'Trial' ? (cfg.trialDays || 14) : 365);
      const fee = planType === 'Trial' ? 0 : (parseFloat(payload.yearlyFee) || cfg.yearlyPrice || 4000);
      const pin = String(payload.pin || '1234').trim();

      if (!gymName || !phone) {
        return sendJson(res, 400, { success: false, error: 'Gym Name aur Phone Number required hain.' });
      }

      let gymId = generateGymSlug(gymName);
      while (tenants.some(t => t.gymId === gymId)) {
        gymId = generateGymSlug(gymName);
      }

      const todayStr = getTodayStrIST();
      const expiryDate = addDaysToDateStr(todayStr, durationDays);

      const newTenant = {
        gymId,
        gymName,
        ownerName,
        phone,
        email,
        city,
        planType,
        yearlyFee: fee,
        totalRevenuePaid: fee,
        licenseKey: generateLicenseKey(),
        pin,
        status: 'Active',
        createdAt: todayStr,
        expiryDate,
        isDemo: false
      };

      tenants.unshift(newTenant);
      saveTenants(tenants);

      // Initialize tenant workspace files immediately
      const p = getTenantPaths(gymId);
      saveStoredMembers(gymId, []);
      saveStoredAttendance(gymId, []);
      saveStoredExpenses(gymId, []);
      saveStoredSettings(gymId, getDefaultSettingsForTenant(newTenant));

      // If created from a lead, mark lead converted
      if (payload.leadId) {
        const leads = getLeads();
        const lead = leads.find(l => l.id === payload.leadId);
        if (lead) {
          lead.status = 'Converted';
          saveLeads(leads);
        }
      }

      return sendJson(res, 200, { success: true, tenant: newTenant });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/admin/tenants/renew' && req.method === 'POST') {
    if (!verifySuperAdmin(req)) return sendJson(res, 401, { success: false, error: 'Unauthorized SuperAdmin' });
    try {
      const { gymId: targetId, days, amount } = await readJsonBody(req);
      const cfg = getSaasConfig();
      const tenants = getTenants();
      const tenant = tenants.find(t => t.gymId === targetId);
      if (!tenant) return sendJson(res, 404, { success: false, error: 'Gym tenant nahi mila' });

      const addDays = parseInt(days) || 365;
      const renewAmount = amount !== undefined ? parseFloat(amount) : (cfg.yearlyPrice || 4000);
      const todayStr = getTodayStrIST();
      const baseDate = (tenant.expiryDate && tenant.expiryDate > todayStr) ? tenant.expiryDate : todayStr;

      tenant.expiryDate = addDaysToDateStr(baseDate, addDays);
      tenant.planType = 'Yearly';
      tenant.status = 'Active';
      tenant.yearlyFee = renewAmount;
      tenant.totalRevenuePaid = (parseFloat(tenant.totalRevenuePaid) || 0) + renewAmount;

      saveTenants(tenants);
      return sendJson(res, 200, { success: true, tenant });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/admin/tenants/toggle-status' && req.method === 'POST') {
    if (!verifySuperAdmin(req)) return sendJson(res, 401, { success: false, error: 'Unauthorized SuperAdmin' });
    try {
      const { gymId: targetId } = await readJsonBody(req);
      const tenants = getTenants();
      const tenant = tenants.find(t => t.gymId === targetId);
      if (!tenant) return sendJson(res, 404, { success: false, error: 'Gym tenant nahi mila' });
      if (tenant.isDemo) return sendJson(res, 400, { success: false, error: 'Demo gym ko suspend nahi kiya ja sakta.' });

      tenant.status = tenant.status === 'Suspended' ? 'Active' : 'Suspended';
      saveTenants(tenants);
      return sendJson(res, 200, { success: true, tenant });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/admin/tenants/delete' && req.method === 'POST') {
    if (!verifySuperAdmin(req)) return sendJson(res, 401, { success: false, error: 'Unauthorized SuperAdmin' });
    try {
      const { gymId: targetId } = await readJsonBody(req);
      if (targetId === 'demo') return sendJson(res, 400, { success: false, error: 'Demo workspace delete nahi kiya ja sakta.' });

      let tenants = getTenants();
      tenants = tenants.filter(t => t.gymId !== targetId);
      saveTenants(tenants);

      const tenantDir = path.join(TENANTS_DATA_DIR, sanitizeGymId(targetId));
      if (fs.existsSync(tenantDir)) {
        fs.rmSync(tenantDir, { recursive: true, force: true });
      }
      return sendJson(res, 200, { success: true });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/admin/leads/delete' && req.method === 'POST') {
    if (!verifySuperAdmin(req)) return sendJson(res, 401, { success: false, error: 'Unauthorized SuperAdmin' });
    try {
      const { leadId } = await readJsonBody(req);
      const leads = getLeads().filter(l => l.id !== leadId);
      saveLeads(leads);
      return sendJson(res, 200, { success: true });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/admin/config' && req.method === 'POST') {
    if (!verifySuperAdmin(req)) return sendJson(res, 401, { success: false, error: 'Unauthorized SuperAdmin' });
    try {
      const payload = await readJsonBody(req);
      const current = getSaasConfig();
      const updated = {
        ...current,
        sellerName: payload.sellerName || current.sellerName,
        sellerPhone: payload.sellerPhone || current.sellerPhone,
        sellerUpi: payload.sellerUpi || current.sellerUpi,
        yearlyPrice: parseFloat(payload.yearlyPrice) || current.yearlyPrice,
        superAdminPin: payload.superAdminPin ? String(payload.superAdminPin).trim() : current.superAdminPin
      };
      saveSaasConfig(updated);
      return sendJson(res, 200, { success: true, config: updated });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  // ------------------------------------------
  // C. TENANT-SCOPED GYM CRM APIs
  // ------------------------------------------
  if (pathname === '/api/info' && req.method === 'GET') {
    const localIp = getLocalIpAddress();
    const settings = getStoredSettings(gymId);
    const hostHeader = req.headers.host || `${localIp}:${PORT}`;
    const proto = req.headers['x-forwarded-proto'] || (hostHeader.includes('onrender.com') ? 'https' : 'http');
    const autoPunchUrl = `${proto}://${hostHeader}/punch.html?gym=${gymId}`;
    const deskPunchUrl = (settings.standeeUrl && settings.standeeUrl.trim() && gymId === 'demo')
      ? settings.standeeUrl.trim()
      : autoPunchUrl;

    return sendJson(res, 200, {
      localIp,
      port: PORT,
      gymId,
      deskPunchUrl,
      standeeUrl: deskPunchUrl,
      localhostPunchUrl: `http://localhost:${PORT}/punch.html?gym=${gymId}`
    });
  }

  if (pathname === '/api/events' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*'
    });
    res.write('retry: 5000\n\n');

    const clientId = Date.now() + Math.random();
    sseClients.push({ id: clientId, gymId, res });

    req.on('close', () => {
      sseClients = sseClients.filter(c => c.id !== clientId);
    });
    return;
  }

  // Gate write/private endpoints if subscription is expired or suspended
  if (pathname.startsWith('/api/members') || pathname.startsWith('/api/attendance') || pathname.startsWith('/api/expenses') || pathname.startsWith('/api/settings') || pathname.startsWith('/api/whatsapp') || pathname === '/api/punch') {
    const access = isTenantAccessAllowed(gymId);
    if (!access.allowed && req.method === 'POST') {
      return sendJson(res, 403, { success: false, code: access.reason, error: access.message });
    }
  }

  // Members CRUD
  if (pathname === '/api/members' && req.method === 'GET') {
    return sendJson(res, 200, getStoredMembers(gymId));
  }

  if (pathname === '/api/members' && req.method === 'POST') {
    try {
      const member = await readJsonBody(req);
      const members = getStoredMembers(gymId);
      const filtered = members.filter(m => m.id !== member.id);
      filtered.unshift(member);
      saveStoredMembers(gymId, filtered);

      broadcastToClients(gymId, {
        type: 'MEMBER_ADDED',
        data: member,
        timestamp: new Date().toISOString()
      });
      return sendJson(res, 200, { success: true, member });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/members/clear' && req.method === 'POST') {
    saveStoredMembers(gymId, []);
    saveStoredAttendance(gymId, []);
    broadcastToClients(gymId, { type: 'DATABASE_CLEARED', timestamp: new Date().toISOString() });
    return sendJson(res, 200, { success: true, message: 'All gym members cleared' });
  }

  if (pathname === '/api/members/delete' && req.method === 'POST') {
    try {
      const { memberId } = await readJsonBody(req);
      if (!memberId) return sendJson(res, 400, { success: false, error: 'memberId required' });
      const updated = getStoredMembers(gymId).filter(m => m.id !== memberId);
      saveStoredMembers(gymId, updated);
      broadcastToClients(gymId, { type: 'MEMBER_DELETED', data: { memberId }, timestamp: new Date().toISOString() });
      return sendJson(res, 200, { success: true, message: 'Member deleted successfully' });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  // Settings
  if (pathname === '/api/settings' && req.method === 'GET') {
    return sendJson(res, 200, getStoredSettings(gymId));
  }

  if (pathname === '/api/settings' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req);
      const current = getStoredSettings(gymId);
      const updated = { ...current, ...payload };
      saveStoredSettings(gymId, updated);

      // Sync gymName/ownerName/phone back to tenant registry for SuperAdmin accuracy
      const tenants = getTenants();
      const t = tenants.find(item => item.gymId === gymId);
      if (t && !t.isDemo) {
        if (payload.gymName) t.gymName = payload.gymName;
        if (payload.ownerName) t.ownerName = payload.ownerName;
        if (payload.phone) t.phone = payload.phone;
        saveTenants(tenants);
      }

      broadcastToClients(gymId, { type: 'SETTINGS_UPDATED', data: updated, timestamp: new Date().toISOString() });
      return sendJson(res, 200, { success: true, settings: updated });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  // Attendance & Punch
  if (pathname === '/api/attendance' && req.method === 'GET') {
    return sendJson(res, 200, getStoredAttendance(gymId));
  }

  if (pathname === '/api/punch' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req);
      const attendance = getStoredAttendance(gymId);
      const todayStr = getTodayStrIST();
      const existing = attendance.find(a => (a.date === todayStr || a.date === payload.date) && a.memberId === payload.memberId && !a.checkOutTime);

      if (existing && payload.punchType === 'Check-Out') {
        existing.checkOutTime = payload.punchTime;
        existing.status = 'Completed';
      } else if (!existing) {
        attendance.unshift({
          id: 'att-' + Date.now(),
          date: payload.date || todayStr,
          memberId: payload.memberId,
          memberName: payload.memberName,
          checkInTime: payload.punchTime,
          checkOutTime: payload.punchType === 'Check-Out' ? payload.punchTime : null,
          status: payload.punchType === 'Check-Out' ? 'Completed' : 'On Floor'
        });
      }
      saveStoredAttendance(gymId, attendance);

      broadcastToClients(gymId, {
        type: 'MEMBER_PUNCH',
        data: payload,
        timestamp: new Date().toISOString()
      });

      return sendJson(res, 200, { success: true, message: 'Punch recorded and broadcasted' });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/attendance/clear-floor' && req.method === 'POST') {
    const attendance = getStoredAttendance(gymId);
    const todayStr = getTodayStrIST();
    const currentTimeStr = new Date().toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true });
    let clearedCount = 0;

    attendance.forEach(rec => {
      if (!rec.checkOutTime && (rec.date === todayStr || rec.date < todayStr)) {
        rec.checkOutTime = currentTimeStr;
        rec.status = 'Completed';
        clearedCount++;
      }
    });

    saveStoredAttendance(gymId, attendance);
    broadcastToClients(gymId, { type: 'FLOOR_CLEARED', data: { clearedCount, time: currentTimeStr } });
    return sendJson(res, 200, { success: true, clearedCount, message: `Floor cleared: ${clearedCount} members checked out.` });
  }

  // WhatsApp Endpoints
  if (pathname === '/api/whatsapp/send-test' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req);
      const settings = getStoredSettings(gymId);
      const wa = settings.whatsapp || {};
      const instanceId = payload.instanceId || wa.instanceId;
      const token = payload.token || wa.token;
      const phone = payload.phone || wa.testPhone || settings.phone;

      if (!instanceId || !token) {
        return sendJson(res, 400, { success: false, error: 'Instance ID aur Token zaroori hai. Settings me UltraMsg credentials bharein.' });
      }

      const testMsg = `🏋️‍♂️ *${(settings.gymName || 'GYMDESK').toUpperCase()} - TEST WHATSAPP ALERT*\n\n` +
        `Namaste *${settings.ownerName || 'Owner'}* Ji,\n` +
        `Aapka WhatsApp Gateway successfully connect ho gaya hai! 🎉\n` +
        `Ab roz subah gym members ko unki membership expiry ka reminder apne aap chala jayega.\n\n` +
        `Powered by GymDesk CRM`;

      const resp = await sendWhatsAppViaUltraMsg(instanceId, token, phone, testMsg);
      return sendJson(res, 200, { success: true, message: `Test WhatsApp message sent to ${phone}!`, data: resp });
    } catch (err) {
      return sendJson(res, 500, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/whatsapp/trigger-daily' && req.method === 'POST') {
    try {
      const summary = await processDailyWhatsAppReminders(gymId, true);
      return sendJson(res, 200, summary);
    } catch (err) {
      return sendJson(res, 500, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/whatsapp/send-single' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req);
      const settings = getStoredSettings(gymId);
      const wa = settings.whatsapp || {};

      if (!wa.instanceId || !wa.token) {
        return sendJson(res, 400, { success: false, error: 'UltraMsg Gateway connect nahi hai. Settings me Instance ID & Token fill karein.' });
      }

      const members = getStoredMembers(gymId);
      const member = members.find(m => m.id === payload.memberId);
      if (!member) return sendJson(res, 404, { success: false, error: 'Member nahi mila' });

      const todayStr = getTodayStrIST();
      const expDate = new Date(member.expiryDate);
      const daysRemaining = Math.ceil((expDate - new Date(todayStr)) / (1000 * 60 * 60 * 24));
      const message = generateExpiryReminderText(member, settings.gymName, settings.phone, daysRemaining);

      const resp = await sendWhatsAppViaUltraMsg(wa.instanceId, wa.token, member.phone, message);
      member.lastReminderDate = todayStr;
      saveStoredMembers(gymId, members);

      return sendJson(res, 200, { success: true, message: `WhatsApp reminder sent to ${member.name}!`, data: resp });
    } catch (err) {
      return sendJson(res, 500, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/whatsapp/send-custom' && req.method === 'POST') {
    try {
      const { phone, message, title } = await readJsonBody(req);
      const settings = getStoredSettings(gymId);
      const wa = settings.whatsapp || {};

      if (!phone || !message) {
        return sendJson(res, 400, { success: false, error: 'Phone number aur message required hain.' });
      }
      if (!wa.instanceId || !wa.token) {
        return sendJson(res, 400, { success: false, error: 'UltraMsg Gateway connect nahi hai. Settings me credentials save karein ya 1-Click WhatsApp use karein.' });
      }

      const resp = await sendWhatsAppViaUltraMsg(wa.instanceId, wa.token, phone, message);
      broadcastToClients(gymId, {
        type: 'WHATSAPP_AUTO_SENT',
        data: {
          phone,
          note: title || 'Custom WhatsApp Sent',
          sentTime: new Date().toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit' })
        }
      });
      return sendJson(res, 200, { success: true, message: 'WhatsApp message successfully sent!', data: resp });
    } catch (err) {
      return sendJson(res, 500, { success: false, error: err.message });
    }
  }

  // Expenses CRUD & Bulk Import
  if (pathname === '/api/expenses' && req.method === 'GET') {
    return sendJson(res, 200, getStoredExpenses(gymId));
  }

  if (pathname === '/api/expenses' && req.method === 'POST') {
    try {
      const expense = await readJsonBody(req);
      if (!expense.id) expense.id = 'exp-' + Date.now();
      if (!expense.date) expense.date = getTodayStrIST();
      const expenses = getStoredExpenses(gymId);
      expenses.unshift(expense);
      saveStoredExpenses(gymId, expenses);

      broadcastToClients(gymId, { type: 'EXPENSE_ADDED', data: expense });
      return sendJson(res, 200, { success: true, expense });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/expenses/delete' && req.method === 'POST') {
    try {
      const { expenseId } = await readJsonBody(req);
      const updated = getStoredExpenses(gymId).filter(e => e.id !== expenseId);
      saveStoredExpenses(gymId, updated);
      broadcastToClients(gymId, { type: 'EXPENSE_DELETED', data: { expenseId } });
      return sendJson(res, 200, { success: true, message: 'Expense deleted successfully' });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/expenses/bulk-import' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req);
      const incoming = Array.isArray(payload) ? payload : (payload.expenses || []);
      if (!Array.isArray(incoming) || incoming.length === 0) {
        return sendJson(res, 400, { success: false, error: 'Koi valid expense entries nahi mili.' });
      }

      const now = Date.now();
      const todayStr = getTodayStrIST();
      const validExpenses = [];
      let totalAmount = 0;

      incoming.forEach((item, index) => {
        const amount = parseFloat(item.amount) || 0;
        if (amount <= 0 || !item.title) return;

        const expense = {
          id: item.id || `exp-${now}-${index}-${Math.floor(Math.random() * 1000)}`,
          title: String(item.title).trim(),
          category: item.category || 'Other',
          amount: amount,
          date: item.date || todayStr,
          paymentMode: item.paymentMode || 'UPI',
          notes: item.notes ? String(item.notes).trim() : 'Bulk Imported'
        };
        validExpenses.push(expense);
        totalAmount += amount;
      });

      if (validExpenses.length === 0) {
        return sendJson(res, 400, { success: false, error: 'Koi valid expense record nahi mila (title aur positive amount zaroori hai).' });
      }

      const expenses = getStoredExpenses(gymId);
      const updated = [...validExpenses, ...expenses];
      saveStoredExpenses(gymId, updated);

      broadcastToClients(gymId, { type: 'EXPENSES_BULK_IMPORTED', data: { count: validExpenses.length, totalAmount } });
      return sendJson(res, 200, { success: true, count: validExpenses.length, totalAmount, expenses: validExpenses });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  // ------------------------------------------
  // D. STATIC FILE SERVING & CLEAN SAAS ROUTES
  // ------------------------------------------
  let safePath = path.normalize(pathname).replace(/^(\.\.[\/\\])+/, '');
  if (safePath === '/' || safePath === '\\') {
    safePath = '/index.html';
  } else if (safePath === '/crm' || safePath === '/app') {
    safePath = '/crm.html';
  } else if (safePath === '/admin' || safePath === '/superadmin') {
    safePath = '/admin.html';
  } else if (safePath === '/punch') {
    safePath = '/punch.html';
  }

  const filePath = path.join(__dirname, safePath);
  const ext = path.extname(filePath).toLowerCase();

  const mimeTypes = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
    '.woff': 'font/woff'
  };

  const contentType = mimeTypes[ext] || 'application/octet-stream';

  fs.readFile(filePath, (err, content) => {
    if (err) {
      if (err.code === 'ENOENT') {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 Not Found');
      } else {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`Server Error: ${err.code}`);
      }
    } else {
      res.writeHead(200, { 'Content-Type': contentType });
      res.end(content, 'utf-8');
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  const localIp = getLocalIpAddress();
  console.log('\n======================================================');
  console.log(' 🚀 GYMDESK SAAS - MULTI-TENANT GYM CRM PLATFORM');
  console.log('======================================================');
  console.log(` 🌐 SaaS Landing Page:  http://localhost:${PORT}/`);
  console.log(` 💻 Owner CRM Portal:   http://localhost:${PORT}/crm.html`);
  console.log(` 👑 SuperAdmin Panel:   http://localhost:${PORT}/admin.html`);
  console.log(` 📱 Member Punch Desk:  http://${localIp}:${PORT}/punch.html`);
  console.log('======================================================\n');
});

module.exports = server;
