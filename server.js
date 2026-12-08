const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

// Lightweight .env loader (for local MONGODB_URI / RESEND_API_KEY without extra packages)
(() => {
  try {
    const envPath = path.join(__dirname, '.env');
    if (fs.existsSync(envPath)) {
      fs.readFileSync(envPath, 'utf8').split(/\r?\n/).forEach(line => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) return;
        const eq = trimmed.indexOf('=');
        if (eq > 0) {
          const k = trimmed.slice(0, eq).trim();
          let v = trimmed.slice(eq + 1).trim();
          if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
            v = v.slice(1, -1);
          }
          if (process.env[k] === undefined) process.env[k] = v;
        }
      });
    }
  } catch (e) {}
})();

const mongoStore = require('./mongoStore');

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

// ==========================================
// Security: Password Hashing & Signed Tokens
// ==========================================
function hashPassword(plainText) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(plainText), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyPassword(plainText, storedHash) {
  if (!plainText || !storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  try {
    const keyBuf = Buffer.from(keyHex, 'hex');
    const derivedBuf = crypto.scryptSync(String(plainText), salt, 64);
    if (keyBuf.length !== derivedBuf.length) return false;
    return crypto.timingSafeEqual(keyBuf, derivedBuf);
  } catch (e) {
    return false;
  }
}

function toBase64Url(str) {
  return Buffer.from(str, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(b64) {
  let s = b64.replace(/-/g, '+').replace(/_/g, '/');
  while (s.length % 4) s += '=';
  return Buffer.from(s, 'base64').toString('utf8');
}

function createAuthToken(payload, secret, ttlDays = 7) {
  const fullPayload = {
    ...payload,
    iat: Date.now(),
    exp: Date.now() + ttlDays * 24 * 60 * 60 * 1000
  };
  const encoded = toBase64Url(JSON.stringify(fullPayload));
  const sig = crypto.createHmac('sha256', secret).update(encoded).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${encoded}.${sig}`;
}

function verifyAuthToken(token, secret) {
  if (!token || !secret || !token.includes('.')) return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [encoded, sig] = parts;
  try {
    const expectedSig = crypto.createHmac('sha256', secret).update(encoded).digest('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
    const payload = JSON.parse(fromBase64Url(encoded));
    if (payload.exp && Date.now() > payload.exp) return null;
    return payload;
  } catch (e) {
    return null;
  }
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
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const SAAS_DIR = path.join(DATA_DIR, 'saas');
const TENANTS_DATA_DIR = path.join(DATA_DIR, 'tenants');

[DATA_DIR, SAAS_DIR, TENANTS_DATA_DIR].forEach(dir => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

const SAAS_CONFIG_FILE = path.join(SAAS_DIR, 'config.json');
const SAAS_TENANTS_FILE = path.join(SAAS_DIR, 'tenants.json');
const SAAS_LEADS_FILE = path.join(SAAS_DIR, 'leads.json');
const SAAS_RESET_TOKENS_FILE = path.join(SAAS_DIR, 'reset_tokens.json');

function getSaasConfig() {
  let cfg = null;
  if (fs.existsSync(SAAS_CONFIG_FILE)) {
    try {
      cfg = JSON.parse(fs.readFileSync(SAAS_CONFIG_FILE, 'utf8'));
    } catch (e) {}
  }

  if (!cfg) cfg = {};
  let dirty = false;

  if (!cfg.brandName) { cfg.brandName = 'GymDesk'; dirty = true; }
  if (!cfg.tagline) { cfg.tagline = 'Smart Gym CRM & Auto-WhatsApp Platform'; dirty = true; }
  if (!cfg.sellerName) { cfg.sellerName = 'Rishi Jha'; dirty = true; }
  if (!cfg.sellerPhone) { cfg.sellerPhone = '7440858141'; dirty = true; }
  if (!cfg.sellerUpi) { cfg.sellerUpi = 'gymdesk@upi'; dirty = true; }
  if (!cfg.yearlyPrice) { cfg.yearlyPrice = 4000; dirty = true; }
  if (!cfg.trialDays || cfg.trialDays === 14) { cfg.trialDays = 7; dirty = true; }
  if (!cfg.jwtSecret) { cfg.jwtSecret = crypto.randomBytes(32).toString('hex'); dirty = true; }
  if (!cfg.superAdminUsername) { cfg.superAdminUsername = 'rishi'; dirty = true; }
  if (!cfg.superAdminEmail) { cfg.superAdminEmail = 'rjha7221@gmail.com'; dirty = true; }
  if (!cfg.superAdminPasswordHash) {
    const defaultPass = process.env.SUPERADMIN_PASSWORD || 'Rishi@123';
    cfg.superAdminPasswordHash = hashPassword(defaultPass);
    dirty = true;
  }

  if (dirty) {
    fs.writeFileSync(SAAS_CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
  }
  return cfg;
}

function saveSaasConfig(cfg) {
  fs.writeFileSync(SAAS_CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
  mongoStore.enqueue('saas_config', () => mongoStore.syncSaasConfig(cfg));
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
  mongoStore.enqueue('tenants', () => mongoStore.syncTenants(tenants));
}

function getLeads() {
  if (fs.existsSync(SAAS_LEADS_FILE)) {
    try { return JSON.parse(fs.readFileSync(SAAS_LEADS_FILE, 'utf8')); } catch (e) {}
  }
  return [];
}

function saveLeads(leads) {
  fs.writeFileSync(SAAS_LEADS_FILE, JSON.stringify(leads, null, 2), 'utf8');
  mongoStore.enqueue('leads', () => mongoStore.syncLeads(leads));
}

function sanitizeGymId(rawId) {
  const cleaned = String(rawId || 'demo').toLowerCase().replace(/[^a-z0-9_-]/g, '');
  return cleaned || 'demo';
}

function getDefaultSettingsForTenant(tenant) {
  const gymId = tenant ? tenant.gymId : 'demo';
  const gymName = tenant ? tenant.gymName : 'Apex Demo Fitness';
  const ownerName = tenant ? tenant.ownerName : 'Demo Owner';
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
    settingsFile: path.join(dir, 'settings.json'),
    paymentsFile: path.join(dir, 'payments.json'),
    enquiriesFile: path.join(dir, 'enquiries.json'),
    staffFile: path.join(dir, 'staff.json'),
    auditLogsFile: path.join(dir, 'audit_logs.json')
  };
}

function seedFreshDemoWorkspace() {
  const todayStr = getTodayStrIST();
  const inTwoDays = addDaysToDateStr(todayStr, 2);
  const sixDaysAgo = addDaysToDateStr(todayStr, -6);
  const monthAgo = addDaysToDateStr(todayStr, -28);

  const demoMembers = [
    {
      id: 'GD-1001',
      name: 'Rahul Sharma',
      phone: '9811223344',
      gender: 'Male',
      age: 26,
      dob: '1999-' + todayStr.slice(5), // Today birthday for live demo showcase!
      paymentMode: 'UPI',
      planId: 'p2',
      planName: '3 Months Strength',
      joinDate: todayStr,
      expiryDate: addDaysToDateStr(todayStr, 90),
      feesTotal: 3999,
      feesPaid: 3999,
      status: 'Active',
      notes: 'Demo active member'
    },
    {
      id: 'GD-1002',
      name: 'Priya Patel',
      phone: '9822334455',
      gender: 'Female',
      age: 24,
      dob: '2001-05-14',
      paymentMode: 'Cash',
      planId: 'p1',
      planName: '1 Month Essential',
      joinDate: monthAgo,
      expiryDate: inTwoDays,
      feesTotal: 1499,
      feesPaid: 1499,
      status: 'Active',
      notes: 'Expiring in 2 days demo'
    },
    {
      id: 'GD-1003',
      name: 'Amit Verma',
      phone: '9833445566',
      gender: 'Male',
      age: 29,
      dob: '1997-08-20',
      paymentMode: 'UPI',
      planId: 'p3',
      planName: '6 Months Pro Athlete',
      joinDate: sixDaysAgo,
      expiryDate: addDaysToDateStr(todayStr, 174),
      feesTotal: 6999,
      feesPaid: 5000,
      status: 'Active',
      notes: 'Demo absent 6 days'
    }
  ];

  const demoAttendance = [
    {
      id: 'att-demo-1',
      date: todayStr,
      memberId: 'GD-1001',
      memberName: 'Rahul Sharma',
      checkInTime: '07:15 AM',
      checkOutTime: null,
      status: 'On Floor'
    },
    {
      id: 'att-demo-2',
      date: sixDaysAgo,
      memberId: 'GD-1003',
      memberName: 'Amit Verma',
      checkInTime: '06:30 PM',
      checkOutTime: '07:45 PM',
      status: 'Completed'
    }
  ];

  const demoExpenses = [
    {
      id: 'exp-demo-1',
      title: 'Gym Rent (Demo)',
      category: 'Rent',
      amount: 18000,
      date: todayStr,
      paymentMode: 'Bank Transfer',
      notes: 'Monthly hall rent'
    },
    {
      id: 'exp-demo-2',
      title: 'Electricity Bill (Demo)',
      category: 'Electricity',
      amount: 3200,
      date: todayStr,
      paymentMode: 'UPI',
      notes: 'AC & lighting'
    }
  ];

  const demoSettings = getDefaultSettingsForTenant({
    gymId: 'demo',
    gymName: 'Apex Demo Fitness',
    ownerName: 'Demo Owner',
    phone: '9876543210',
    email: 'demo@gymdesk.in',
    city: 'Indore'
  });

  const demoPayments = [
    { id: 'pay-demo-1', memberId: 'GD-1001', memberName: 'Rahul Sharma', type: 'Admission', planName: '3 Months Strength', amount: 3999, mode: 'UPI', date: todayStr },
    { id: 'pay-demo-2', memberId: 'GD-1002', memberName: 'Priya Patel', type: 'Admission', planName: '1 Month Essential', amount: 1499, mode: 'Cash', date: monthAgo },
    { id: 'pay-demo-3', memberId: 'GD-1003', memberName: 'Amit Verma', type: 'Admission', planName: '6 Months Pro Athlete', amount: 5000, mode: 'UPI', date: sixDaysAgo }
  ];

  const demoEnquiries = [
    {
      id: 'enq-demo-1',
      name: 'Rohan Malhotra',
      phone: '9893011223',
      goal: 'Fat Loss & Conditioning',
      quotedPlan: '3 Months Strength (₹3,999)',
      followUpDate: todayStr,
      status: 'Trial Booked',
      notes: 'Evening 7 PM trial visit'
    },
    {
      id: 'enq-demo-2',
      name: 'Neha Joshi',
      phone: '9826044556',
      goal: 'Weight Gain & Strength',
      quotedPlan: '1 Month Essential (₹1,499)',
      followUpDate: todayStr,
      status: 'New',
      notes: 'Asked for female batch timings'
    }
  ];

  saveStoredMembers('demo', demoMembers);
  saveStoredAttendance('demo', demoAttendance);
  saveStoredExpenses('demo', demoExpenses);
  saveStoredSettings('demo', demoSettings);
  saveStoredPayments('demo', demoPayments);
  saveStoredEnquiries('demo', demoEnquiries);
}

// Bootstrap SaaS config, separate Rishi's real gym from demo, and create real hashed credentials
function bootstrapSaasDatabase() {
  getSaasConfig();
  let tenants = getTenants();

  // Check if Rishi's private gym ('og-fitness') exists yet
  let rishiTenant = tenants.find(t => t.gymId === 'og-fitness');
  if (!rishiTenant) {
    rishiTenant = {
      gymId: 'og-fitness',
      gymName: 'GymDesk',
      ownerName: 'Rishi Jha',
      username: 'rishi',
      phone: '7440858141',
      email: 'rjha7221@gmail.com',
      city: 'Indore',
      planType: 'Yearly',
      yearlyFee: 4000,
      totalRevenuePaid: 4000,
      licenseKey: 'GD-OGF-2027',
      passwordHash: hashPassword('Rishi@123'),
      status: 'Active',
      createdAt: getTodayStrIST(),
      expiryDate: '2027-12-31',
      isDemo: false
    };
    tenants.push(rishiTenant);

    // Migrate Rishi's real data from legacy root data/*.json into data/tenants/og-fitness/
    const rishiPaths = getTenantPaths('og-fitness');
    const legacyMap = [
      { legacy: path.join(DATA_DIR, 'members.json'), target: rishiPaths.membersFile, fallback: [] },
      { legacy: path.join(DATA_DIR, 'attendance.json'), target: rishiPaths.attendanceFile, fallback: [] },
      { legacy: path.join(DATA_DIR, 'expenses.json'), target: rishiPaths.expensesFile, fallback: [] },
      { legacy: path.join(DATA_DIR, 'settings.json'), target: rishiPaths.settingsFile, fallback: getDefaultSettingsForTenant(rishiTenant) }
    ];
    legacyMap.forEach(({ legacy, target, fallback }) => {
      if (!fs.existsSync(target)) {
        if (fs.existsSync(legacy)) {
          try { fs.copyFileSync(legacy, target); return; } catch (e) {}
        }
        fs.writeFileSync(target, JSON.stringify(fallback, null, 2), 'utf8');
      }
    });
  }

  // Normalize legacy 'OG Fitness' / 'OG Fitness Elite' brand name to 'GymDesk'
  if (rishiTenant.gymName === 'OG Fitness Elite' || rishiTenant.gymName === 'OG Fitness') {
    rishiTenant.gymName = 'GymDesk';
  }
  try {
    const ogSettings = getStoredSettings('og-fitness');
    if (ogSettings && (ogSettings.gymName === 'OG Fitness Elite' || ogSettings.gymName === 'OG Fitness' || ogSettings.upiId === 'ogfitness@upi')) {
      if (ogSettings.gymName === 'OG Fitness Elite' || ogSettings.gymName === 'OG Fitness') ogSettings.gymName = 'GymDesk';
      if (ogSettings.upiId === 'ogfitness@upi') ogSettings.upiId = 'gymdesk@upi';
      saveStoredSettings('og-fitness', ogSettings);
    }
  } catch (e) {}

  // Ensure demo tenant exists with clean sample data (NOT Rishi's private data!)
  let demoTenant = tenants.find(t => t.gymId === 'demo');
  const demoNeedsCleanSeed = !demoTenant || demoTenant.ownerName === 'Rishi Jha' || !demoTenant.passwordHash;
  if (!demoTenant) {
    demoTenant = {
      gymId: 'demo',
      gymName: 'Apex Demo Fitness',
      ownerName: 'Demo Owner',
      username: 'demo',
      phone: '9876543210',
      email: 'demo@gymdesk.in',
      city: 'Indore',
      planType: 'Demo',
      yearlyFee: 0,
      totalRevenuePaid: 0,
      licenseKey: 'GD-DEMO-2027',
      passwordHash: hashPassword('demo123'),
      status: 'Active',
      createdAt: getTodayStrIST(),
      expiryDate: '2030-12-31',
      isDemo: true
    };
    tenants.unshift(demoTenant);
  } else if (demoNeedsCleanSeed) {
    demoTenant.gymName = 'Apex Demo Fitness';
    demoTenant.ownerName = 'Demo Owner';
    demoTenant.username = 'demo';
    demoTenant.phone = '9876543210';
    demoTenant.email = 'demo@gymdesk.in';
    demoTenant.planType = 'Demo';
    demoTenant.yearlyFee = 0;
    demoTenant.totalRevenuePaid = 0;
    if (!demoTenant.passwordHash) demoTenant.passwordHash = hashPassword('demo123');
  }

  // Ensure every existing tenant has username & passwordHash
  tenants.forEach(t => {
    if (!t.username) t.username = t.gymId;
    if (!t.passwordHash) {
      t.passwordHash = hashPassword(t.pin || '1234');
    }
  });

  saveTenants(tenants);

  if (demoNeedsCleanSeed) {
    seedFreshDemoWorkspace();
  }

  if (!fs.existsSync(SAAS_LEADS_FILE)) {
    saveLeads([]);
  }
}

function resolveTenantId(req, parsedUrl) {
  const headerGym = req.headers['x-gym-id'];
  const queryGym = parsedUrl.searchParams.get('gym');
  if (headerGym || queryGym) {
    return sanitizeGymId(headerGym || queryGym);
  }
  const token = extractToken(req, parsedUrl);
  if (token) {
    const payload = verifyAuthToken(token, getSaasConfig().jwtSecret);
    if (payload && (payload.role === 'owner' || payload.role === 'staff') && payload.gymId) {
      return sanitizeGymId(payload.gymId);
    }
  }
  return 'demo';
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
    const expiredMsg = tenant.planType === 'Trial'
      ? 'Aapka 7-Day Free Trial khatam ho chuka hai! Continue karne ke liye ₹4,000 Yearly Plan activate karein.'
      : 'Aapka ₹4,000 Yearly Plan expire ho chuka hai.';
    return { allowed: false, reason: 'EXPIRED', tenant, daysLeft, message: expiredMsg };
  }
  return { allowed: true, tenant, daysLeft };
}

function sanitizeTenantForPublicResponse(t) {
  if (!t) return null;
  const { passwordHash, pin, ...safe } = t;
  return safe;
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
  mongoStore.enqueue(`members:${p.gymId}`, () => mongoStore.syncTenantArray('members', p.gymId, members));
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
  mongoStore.enqueue(`attendance:${p.gymId}`, () => mongoStore.syncTenantArray('attendance', p.gymId, att));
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
  mongoStore.enqueue(`settings:${p.gymId}`, () => mongoStore.syncTenantSettings(p.gymId, settings));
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
  mongoStore.enqueue(`expenses:${p.gymId}`, () => mongoStore.syncTenantArray('expenses', p.gymId, expenses));
}

function getStoredPayments(gymId) {
  const p = getTenantPaths(gymId);
  if (fs.existsSync(p.paymentsFile)) {
    try { return JSON.parse(fs.readFileSync(p.paymentsFile, 'utf8')); } catch (e) {}
  }
  // Bootstrap from existing members' joinDate feesPaid once if paymentsFile doesn't exist
  const members = getStoredMembers(gymId);
  if (members.length > 0) {
    const seeded = members
      .filter(m => (parseFloat(m.feesPaid) || 0) > 0)
      .map((m, idx) => ({
        id: `pay-init-${m.id}-${idx}`,
        memberId: m.id,
        memberName: m.name,
        type: 'Admission',
        planName: m.planName || 'Membership',
        amount: parseFloat(m.feesPaid) || 0,
        mode: m.paymentMode || 'UPI',
        date: m.joinDate || getTodayStrIST()
      }));
    saveStoredPayments(gymId, seeded);
    return seeded;
  }
  return [];
}
function saveStoredPayments(gymId, payments) {
  const p = getTenantPaths(gymId);
  fs.writeFileSync(p.paymentsFile, JSON.stringify(payments, null, 2), 'utf8');
  mongoStore.enqueue(`payments:${p.gymId}`, () => mongoStore.syncTenantArray('payments', p.gymId, payments));
}

function getStoredEnquiries(gymId) {
  const p = getTenantPaths(gymId);
  if (fs.existsSync(p.enquiriesFile)) {
    try { return JSON.parse(fs.readFileSync(p.enquiriesFile, 'utf8')); } catch (e) {}
  }
  return [];
}
function saveStoredEnquiries(gymId, enquiries) {
  const p = getTenantPaths(gymId);
  fs.writeFileSync(p.enquiriesFile, JSON.stringify(enquiries, null, 2), 'utf8');
  mongoStore.enqueue(`enquiries:${p.gymId}`, () => mongoStore.syncTenantArray('enquiries', p.gymId, enquiries));
}

// Role Presets & Per-Tenant Staff Users (RBAC)
const ROLE_PRESETS = {
  owner: {
    label: 'Owner (Full Access)',
    permissions: {
      viewDashboardRevenue: true,
      viewMembers: true,
      addEditMembers: true,
      deleteMembers: true,
      collectFees: true,
      manageAttendance: true,
      manageEnquiries: true,
      manageDietPlans: true,
      viewDailyReports: true,
      manageExpenses: true,
      manageSettings: true,
      manageStaff: true
    }
  },
  manager: {
    label: 'Gym Manager',
    permissions: {
      viewDashboardRevenue: true,
      viewMembers: true,
      addEditMembers: true,
      deleteMembers: false,
      collectFees: true,
      manageAttendance: true,
      manageEnquiries: true,
      manageDietPlans: true,
      viewDailyReports: true,
      manageExpenses: false,
      manageSettings: false,
      manageStaff: false
    }
  },
  receptionist: {
    label: 'Receptionist / Front Desk',
    permissions: {
      viewDashboardRevenue: false,
      viewMembers: true,
      addEditMembers: true,
      deleteMembers: false,
      collectFees: true,
      manageAttendance: true,
      manageEnquiries: true,
      manageDietPlans: false,
      viewDailyReports: false,
      manageExpenses: false,
      manageSettings: false,
      manageStaff: false
    }
  },
  trainer: {
    label: 'Trainer / Coach',
    permissions: {
      viewDashboardRevenue: false,
      viewMembers: true,
      addEditMembers: false,
      deleteMembers: false,
      collectFees: false,
      manageAttendance: true,
      manageEnquiries: false,
      manageDietPlans: true,
      viewDailyReports: false,
      manageExpenses: false,
      manageSettings: false,
      manageStaff: false
    }
  },
  accountant: {
    label: 'Accountant (Audit & Reports)',
    permissions: {
      viewDashboardRevenue: true,
      viewMembers: true,
      addEditMembers: false,
      deleteMembers: false,
      collectFees: false,
      manageAttendance: false,
      manageEnquiries: false,
      manageDietPlans: false,
      viewDailyReports: true,
      manageExpenses: true,
      manageSettings: false,
      manageStaff: false
    }
  }
};

function normalizePermissionsForRole(roleKey, customPermissions) {
  const safeRole = ROLE_PRESETS[roleKey] ? roleKey : 'receptionist';
  const base = { ...ROLE_PRESETS[safeRole].permissions };
  if (customPermissions && typeof customPermissions === 'object') {
    Object.keys(ROLE_PRESETS.owner.permissions).forEach(k => {
      if (typeof customPermissions[k] === 'boolean') base[k] = customPermissions[k];
    });
  }
  return base;
}

function getStoredStaff(gymId) {
  const p = getTenantPaths(gymId);
  if (fs.existsSync(p.staffFile)) {
    try { return JSON.parse(fs.readFileSync(p.staffFile, 'utf8')); } catch (e) {}
  }
  return [];
}

function saveStoredStaff(gymId, staffList) {
  const p = getTenantPaths(gymId);
  fs.writeFileSync(p.staffFile, JSON.stringify(staffList, null, 2), 'utf8');
  mongoStore.enqueue(`staff:${p.gymId}`, () => mongoStore.syncTenantArray('staff', p.gymId, staffList));
}

function sanitizeStaffForPublic(s) {
  if (!s) return null;
  const { passwordHash, ...safe } = s;
  return safe;
}

function getStoredAuditLogs(gymId) {
  const p = getTenantPaths(gymId);
  if (fs.existsSync(p.auditLogsFile)) {
    try { return JSON.parse(fs.readFileSync(p.auditLogsFile, 'utf8')); } catch (e) {}
  }
  return [];
}

function saveStoredAuditLogs(gymId, logs) {
  const p = getTenantPaths(gymId);
  const trimmed = Array.isArray(logs) ? logs.slice(0, 500) : [];
  fs.writeFileSync(p.auditLogsFile, JSON.stringify(trimmed, null, 2), 'utf8');
  mongoStore.enqueue(`audit_logs:${p.gymId}`, () => mongoStore.syncTenantArray('audit_logs', p.gymId, trimmed));
}

function recordAuditLog(gymId, authOrActor, entry) {
  try {
    const actorName = typeof authOrActor === 'string'
      ? authOrActor
      : (authOrActor?.actorName || 'Owner');
    const actorRole = typeof authOrActor === 'string'
      ? 'system'
      : (authOrActor?.staffRole || authOrActor?.role || 'owner');
    const logs = getStoredAuditLogs(gymId);
    logs.unshift({
      id: 'aud-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
      date: getTodayStrIST(),
      time: new Date().toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true }),
      actorName,
      actorRole,
      action: entry.action || 'Activity',
      target: entry.target || '',
      amount: entry.amount !== undefined && entry.amount !== null ? Number(entry.amount) : null,
      details: entry.details || ''
    });
    saveStoredAuditLogs(gymId, logs);
  } catch (e) {}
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
  const results = { totalChecked: members.length, sentCount: 0, skippedCount: 0, errors: [] };

  for (const m of members) {
    if (!m.expiryDate || !m.phone) { results.skippedCount++; continue; }
    if (!forceAll && m.lastReminderDate === todayStr) { results.skippedCount++; continue; }

    const expDate = new Date(m.expiryDate);
    const daysRemaining = Math.ceil((expDate - new Date(todayStr)) / (1000 * 60 * 60 * 24));
    if (!(daysRemaining <= 2 && daysRemaining >= -7)) { results.skippedCount++; continue; }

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

  if (results.sentCount > 0) saveStoredMembers(gymId, members);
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
    if (m.dob.slice(5) === currentMonthDay && m.lastBirthdayWishYear !== currentYear) {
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
      } catch (e) {}
    }
  }

  if (sent > 0) saveStoredMembers(gymId, members);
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
          if (t.status !== 'Active' || t.isDemo) continue;
          if (getDaysDiff(t.expiryDate) < 0) continue;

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
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Gym-Id',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  });
  res.end(JSON.stringify(data));
}

function extractToken(req, parsedUrl) {
  const auth = req.headers['authorization'] || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  if (parsedUrl && parsedUrl.searchParams.get('token')) return parsedUrl.searchParams.get('token');
  return '';
}

function verifyAdminRequest(req, parsedUrl) {
  const cfg = getSaasConfig();
  const token = extractToken(req, parsedUrl);
  const payload = verifyAuthToken(token, cfg.jwtSecret);
  return (payload && payload.role === 'superadmin') ? payload : null;
}

function verifyTenantAuth(req, parsedUrl, gymId) {
  if (gymId === 'demo') return null;
  const cfg = getSaasConfig();
  const token = extractToken(req, parsedUrl);
  const payload = verifyAuthToken(token, cfg.jwtSecret);
  if (!payload || payload.gymId !== gymId || payload.isDemo) return null;

  if (payload.role === 'owner') {
    const tenant = getTenantRecord(gymId);
    return {
      ...payload,
      isOwner: true,
      staffRole: 'owner',
      actorName: tenant ? tenant.ownerName : 'Owner',
      permissions: { ...ROLE_PRESETS.owner.permissions }
    };
  }

  if (payload.role === 'staff' && payload.staffId) {
    const staffUser = getStoredStaff(gymId).find(s => s.id === payload.staffId);
    if (!staffUser || staffUser.status === 'Disabled') return null;
    return {
      ...payload,
      isOwner: false,
      staffRole: staffUser.role || 'receptionist',
      actorName: staffUser.name || 'Staff',
      permissions: normalizePermissionsForRole(staffUser.role, staffUser.permissions)
    };
  }

  return null;
}

function hasPermission(auth, permKey) {
  if (!auth) return false;
  if (auth.isOwner || auth.role === 'owner') return true;
  return !!(auth.permissions && auth.permissions[permKey]);
}

function requirePermission(res, auth, permKeys, customMsg) {
  const keys = Array.isArray(permKeys) ? permKeys : [permKeys];
  if (keys.some(k => hasPermission(auth, k))) return true;
  sendJson(res, 403, {
    success: false,
    code: 'FORBIDDEN',
    error: customMsg || '⛔ Aapke role ko is action ki permission nahi hai. Owner se contact karein.'
  });
  return false;
}

function generateLicenseKey() {
  const part1 = crypto.randomBytes(2).toString('hex').toUpperCase();
  const part2 = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `GD-${part1}-${part2}`;
}

function generateUsername(gymName, tenants) {
  const base = String(gymName || 'gym')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 10) || 'gym';
  let candidate = base + Math.floor(10 + Math.random() * 89);
  while (tenants.some(t => (t.username || '').toLowerCase() === candidate)) {
    candidate = base + Math.floor(100 + Math.random() * 899);
  }
  return candidate;
}

function generateStrongPassword() {
  return 'GD@' + Math.floor(1000 + Math.random() * 8999);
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
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Gym-Id',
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
        email: String(payload.email || '').trim(),
        city: String(payload.city || '').trim(),
        preferredPassword: String(payload.preferredPassword || '').trim(),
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

  // Self-Serve 7-Day Free Trial Account Signup (Auto-creates account & logs owner in)
  if (pathname === '/api/saas/register-trial' && req.method === 'POST') {
    try {
      const payload = await readJsonBody(req);
      const cfg = getSaasConfig();
      const tenants = getTenants();

      const gymName = String(payload.gymName || '').trim();
      const ownerName = String(payload.ownerName || 'Gym Owner').trim();
      const city = String(payload.city || '').trim();
      const email = String(payload.email || '').trim().toLowerCase();
      const rawPhone = String(payload.phone || '').replace(/\D/g, '');
      const normalizedPhone = rawPhone.length > 10 ? rawPhone.slice(-10) : rawPhone;
      const password = String(payload.password || '').trim();
      const rawUsername = String(payload.username || '').trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '');

      if (!gymName || normalizedPhone.length < 10) {
        return sendJson(res, 400, { success: false, error: 'Gym ka naam aur valid 10-digit mobile number zaroori hai.' });
      }
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return sendJson(res, 400, { success: false, error: 'Valid Email Address daalna zaroori hai (Login aur Password Reset ke liye).' });
      }
      if (!password || password.length < 4) {
        return sendJson(res, 400, { success: false, error: 'Kam se kam 4 characters ka Password set karein.' });
      }

      // Prevent repeat free trials on same Email or Mobile Number
      const existingByEmail = tenants.find(t => !t.isDemo && t.email && t.email.toLowerCase() === email);
      if (existingByEmail) {
        return sendJson(res, 409, {
          success: false,
          error: 'Is Email Address par pehle se account ya Free Trial bana hua hai. Kripya login karein ya Password Reset use karein.'
        });
      }

      const existingByPhone = tenants.find(t => {
        if (t.isDemo) return false;
        const tDigits = String(t.phone || '').replace(/\D/g, '');
        const tLast10 = tDigits.length > 10 ? tDigits.slice(-10) : tDigits;
        return tLast10 && tLast10 === normalizedPhone;
      });
      if (existingByPhone) {
        return sendJson(res, 409, {
          success: false,
          error: 'Is mobile number par pehle se GymDesk account/trial bana hua hai. Apne registered Email ID se login karein.'
        });
      }

      let username = rawUsername;
      if (username) {
        if (username.length < 3) {
          return sendJson(res, 400, { success: false, error: 'Username kam se kam 3 letters ka hona chahiye.' });
        }
        if (tenants.some(t => (t.username || '').toLowerCase() === username)) {
          return sendJson(res, 409, { success: false, error: `Username "${username}" pehle se registered hai. Koi aur username chunein.` });
        }
      } else {
        username = generateUsername(email.split('@')[0] || gymName, tenants);
      }

      let gymId = generateGymSlug(gymName);
      while (tenants.some(t => t.gymId === gymId)) {
        gymId = generateGymSlug(gymName);
      }

      const trialDays = parseInt(cfg.trialDays) || 7;
      const todayStr = getTodayStrIST();
      const expiryDate = addDaysToDateStr(todayStr, trialDays);

      const newTenant = {
        gymId,
        gymName,
        ownerName,
        username,
        phone: normalizedPhone,
        email,
        city,
        planType: 'Trial',
        yearlyFee: 0,
        totalRevenuePaid: 0,
        startDate: todayStr,
        expiryDate,
        status: 'Active',
        licenseKey: generateLicenseKey(),
        passwordHash: hashPassword(password),
        createdAt: new Date().toISOString(),
        isDemo: false,
        selfRegistered: true
      };

      tenants.unshift(newTenant);
      saveTenants(tenants);

      // Clean starter CRM workspace (no fake demo clutter)
      saveStoredMembers(gymId, []);
      saveStoredAttendance(gymId, []);
      saveStoredExpenses(gymId, []);
      saveStoredPayments(gymId, []);
      saveStoredEnquiries(gymId, []);
      saveStoredSettings(gymId, getDefaultSettingsForTenant(newTenant));

      // Record lead in SuperAdmin CRM for seller follow-up before trial ends
      const leads = getLeads();
      leads.unshift({
        id: 'lead-' + Date.now(),
        gymName,
        ownerName,
        phone: normalizedPhone,
        email: String(payload.email || '').trim(),
        city,
        planInterest: `${trialDays}-Day Free Trial (Self-Signup)`,
        status: 'Converted',
        createdAt: new Date().toISOString(),
        notes: `Auto trial started till ${expiryDate} (Username: ${username})`
      });
      saveLeads(leads);

      const token = createAuthToken({
        role: 'owner',
        gymId: newTenant.gymId,
        username: newTenant.username,
        isDemo: false
      }, cfg.jwtSecret, 7);

      return sendJson(res, 200, {
        success: true,
        token,
        tenant: sanitizeTenantForPublicResponse(newTenant),
        trialDays,
        credentials: {
          email,
          username,
          licenseKey: newTenant.licenseKey,
          gymId: newTenant.gymId,
          expiryDate
        },
        sellerInfo: getPublicSellerInfo()
      });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  // Real Gym Owner & Staff Login (Email/Username + Password)
  if (pathname === '/api/auth/gym-login' && req.method === 'POST') {
    try {
      const { email, identifier, password, isDemoLaunch } = await readJsonBody(req);
      if (isDemoLaunch) {
        return sendJson(res, 403, { success: false, error: 'Public Live Demo disable kar diya gaya hai. Kripya apna Email & Password daalein ya 7-Day Free Trial start karein.' });
      }
      const cfg = getSaasConfig();
      const tenants = getTenants();

      const loginId = email || identifier;
      const cleanId = String(loginId || '').trim().toLowerCase();
      const cleanDigits = cleanId.replace(/\D/g, '');

      let tenant = null;
      if (cleanId) {
        tenant = tenants.find(t =>
          (t.email && t.email.toLowerCase() === cleanId) ||
          (t.username && t.username.toLowerCase() === cleanId) ||
          t.gymId.toLowerCase() === cleanId ||
          (t.licenseKey && t.licenseKey.toLowerCase() === cleanId) ||
          (cleanDigits && cleanDigits.length >= 8 && t.phone && t.phone.replace(/\D/g, '') === cleanDigits)
        );
      }

      if (tenant) {
        if (tenant.isDemo) {
          return sendJson(res, 403, { success: false, error: 'Public Demo disable hai. 7-Day Free Trial ya apna Gym Account ID use karein.' });
        }
        if (!password || !verifyPassword(password, tenant.passwordHash)) {
          return sendJson(res, 401, { success: false, error: 'Galat Password! Kripya sahi password daalein.' });
        }

        const token = createAuthToken({
          role: 'owner',
          gymId: tenant.gymId,
          username: tenant.username || tenant.gymId,
          isDemo: !!tenant.isDemo
        }, cfg.jwtSecret, 7);

        const daysRemaining = getDaysDiff(tenant.expiryDate);
        const isExpired = !tenant.isDemo && daysRemaining < 0;

        return sendJson(res, 200, {
          success: true,
          token,
          tenant: sanitizeTenantForPublicResponse(tenant),
          user: {
            isOwner: true,
            name: tenant.ownerName,
            email: tenant.email,
            role: 'owner',
            roleLabel: ROLE_PRESETS.owner.label,
            permissions: { ...ROLE_PRESETS.owner.permissions }
          },
          daysRemaining,
          isExpired,
          isSuspended: tenant.status === 'Suspended',
          sellerInfo: getPublicSellerInfo()
        });
      }

      // Check Staff Sub-Accounts across non-demo gyms
      let matchedStaff = null;
      let matchedGym = null;
      if (cleanId) {
        for (const t of tenants) {
          if (t.isDemo) continue;
          const staffList = getStoredStaff(t.gymId);
          const found = staffList.find(s =>
            (s.email && s.email.toLowerCase() === cleanId) ||
            (s.username && s.username.toLowerCase() === cleanId)
          );
          if (found) {
            matchedStaff = found;
            matchedGym = t;
            break;
          }
        }
      }

      if (!matchedStaff || !matchedGym) {
        return sendJson(res, 401, { success: false, error: 'Invalid Email ID! Registered Email check karein ya naya Trial account banayein.' });
      }
      if (matchedStaff.status === 'Disabled') {
        return sendJson(res, 403, { success: false, error: 'Aapka staff account disable kar diya gaya hai. Gym Owner se contact karein.' });
      }
      if (!password || !verifyPassword(password, matchedStaff.passwordHash)) {
        return sendJson(res, 401, { success: false, error: 'Galat Password! Kripya sahi password daalein.' });
      }

      const staffPerms = normalizePermissionsForRole(matchedStaff.role, matchedStaff.permissions);
      const token = createAuthToken({
        role: 'staff',
        gymId: matchedGym.gymId,
        staffId: matchedStaff.id,
        staffRole: matchedStaff.role || 'receptionist',
        staffName: matchedStaff.name,
        username: matchedStaff.username || matchedStaff.email,
        isDemo: false
      }, cfg.jwtSecret, 7);

      const daysRemaining = getDaysDiff(matchedGym.expiryDate);
      const isExpired = daysRemaining < 0;

      return sendJson(res, 200, {
        success: true,
        token,
        tenant: sanitizeTenantForPublicResponse(matchedGym),
        user: {
          isOwner: false,
          staffId: matchedStaff.id,
          name: matchedStaff.name,
          email: matchedStaff.email,
          role: matchedStaff.role || 'receptionist',
          roleLabel: (ROLE_PRESETS[matchedStaff.role] || ROLE_PRESETS.receptionist).label,
          permissions: staffPerms
        },
        daysRemaining,
        isExpired,
        isSuspended: matchedGym.status === 'Suspended',
        sellerInfo: getPublicSellerInfo()
      });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  // Get live authenticated user profile & permissions
  if (pathname === '/api/auth/me' && req.method === 'GET') {
    const auth = verifyTenantAuth(req, parsedUrl, gymId);
    if (!auth) return sendJson(res, 401, { success: false, error: 'Unauthorized' });
    return sendJson(res, 200, {
      success: true,
      user: {
        isOwner: !!auth.isOwner,
        staffId: auth.staffId || null,
        name: auth.actorName || 'User',
        role: auth.staffRole || 'owner',
        roleLabel: (ROLE_PRESETS[auth.staffRole] || ROLE_PRESETS.owner).label,
        permissions: auth.permissions || ROLE_PRESETS.owner.permissions
      }
    });
  }

  // Change Gym Owner Username / Password inside CRM Settings
  if (pathname === '/api/auth/change-password' && req.method === 'POST') {
    const auth = verifyTenantAuth(req, parsedUrl, gymId);
    if (!auth || !auth.isOwner || auth.isDemo) {
      return sendJson(res, 403, { success: false, error: 'Sirf registered gym owners apna password badal sakte hain.' });
    }
    try {
      const { currentPassword, newPassword, newUsername, newEmail } = await readJsonBody(req);
      const tenants = getTenants();
      const tenant = tenants.find(t => t.gymId === gymId);
      if (!tenant) return sendJson(res, 404, { success: false, error: 'Account not found' });

      if (!verifyPassword(currentPassword, tenant.passwordHash)) {
        return sendJson(res, 401, { success: false, error: 'Purana password galat hai!' });
      }
      if (!newPassword || String(newPassword).length < 4) {
        return sendJson(res, 400, { success: false, error: 'Naya password kam se kam 4 characters ka hona chahiye.' });
      }

      if (newEmail && String(newEmail).trim()) {
        const cleanEmail = String(newEmail).trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
          return sendJson(res, 400, { success: false, error: 'Valid Email Address daalein.' });
        }
        if (tenants.some(t => !t.isDemo && t.gymId !== gymId && (t.email || '').toLowerCase() === cleanEmail)) {
          return sendJson(res, 400, { success: false, error: 'Ye Email Address kisi aur gym ke paas registered hai.' });
        }
        tenant.email = cleanEmail;
      }

      if (newUsername && String(newUsername).trim()) {
        const cleanUser = String(newUsername).trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '');
        if (tenants.some(t => t.gymId !== gymId && (t.username || '').toLowerCase() === cleanUser)) {
          return sendJson(res, 400, { success: false, error: 'Ye Username kisi aur ne liya hua hai.' });
        }
        tenant.username = cleanUser;
      }

      tenant.passwordHash = hashPassword(newPassword);
      saveTenants(tenants);
      return sendJson(res, 200, { success: true, email: tenant.email, username: tenant.username, message: 'Login Email & Password successfully updated!' });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  // Forgot Password Step 1: Request OTP (via Resend Email API) or Identity Verification mode
  if (pathname === '/api/auth/forgot-password' && req.method === 'POST') {
    try {
      const { email, role } = await readJsonBody(req);
      const cleanEmail = String(email || '').trim().toLowerCase();
      if (!cleanEmail) {
        return sendJson(res, 400, { success: false, error: 'Apna registered Email Address daalein.' });
      }

      const cfg = getSaasConfig();
      const targetRole = role === 'admin' ? 'admin' : 'owner';

      if (targetRole === 'admin') {
        const adminEmail = String(cfg.superAdminEmail || '').trim().toLowerCase();
        const adminUser = String(cfg.superAdminUsername || '').trim().toLowerCase();
        if (cleanEmail !== adminEmail && cleanEmail !== adminUser) {
          return sendJson(res, 404, { success: false, error: 'Is Email par koi SuperAdmin account nahi mila.' });
        }
      } else {
        const tenants = getTenants();
        const tenant = tenants.find(t => !t.isDemo && (t.email || '').toLowerCase() === cleanEmail);
        if (!tenant) {
          return sendJson(res, 404, { success: false, error: 'Is Email Address par koi Gym CRM account registered nahi mila.' });
        }
      }

      const resendKey = process.env.RESEND_API_KEY || cfg.resendApiKey || '';
      if (resendKey) {
        const otp = String(crypto.randomInt(100000, 999999));
        const otpHash = crypto.createHash('sha256').update(otp).digest('hex');
        let tokens = [];
        try { tokens = JSON.parse(fs.readFileSync(SAAS_RESET_TOKENS_FILE, 'utf8')); } catch (e) {}
        tokens = tokens.filter(tk => tk.email !== cleanEmail && tk.expiresAt > Date.now());
        tokens.push({ email: cleanEmail, role: targetRole, otpHash, expiresAt: Date.now() + 15 * 60 * 1000 });
        fs.writeFileSync(SAAS_RESET_TOKENS_FILE, JSON.stringify(tokens, null, 2), 'utf8');
        mongoStore.enqueue('reset_tokens', () => mongoStore.syncResetTokens(tokens));

        const toEmail = targetRole === 'admin' ? (cfg.superAdminEmail || cleanEmail) : cleanEmail;
        const emailRes = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${resendKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            from: cfg.emailFrom || 'GymDesk Security <onboarding@resend.dev>',
            to: [toEmail],
            subject: `GymDesk Password Reset OTP: ${otp}`,
            html: `<div style="font-family:sans-serif;padding:20px"><h2>GymDesk Password Reset</h2><p>Aapka 6-digit password reset OTP hai:</p><h1 style="letter-spacing:6px;color:#ea580c">${otp}</h1><p>Ye code 15 minutes me expire ho jayega.</p></div>`
          })
        });
        if (!emailRes.ok) {
          return sendJson(res, 502, { success: false, error: 'Email send karne me dikkat aayi. Backup mobile/license verification use karein.' });
        }
        return sendJson(res, 200, {
          success: true,
          method: 'email_otp',
          message: '6-digit verification OTP aapke registered email par bhej diya gaya hai.'
        });
      }

      return sendJson(res, 200, {
        success: true,
        method: 'identity_verify',
        message: targetRole === 'admin'
          ? 'Email verified! Security ke liye SuperAdmin Recovery PIN (ya Seller Phone) aur Naya Password daalein.'
          : 'Email verified! Security ke liye apna Registered Mobile Number (ya License Key) aur Naya Password daalein.'
      });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  // Forgot Password Step 2: Verify OTP OR Registered Secondary Proof & Reset Password
  if (pathname === '/api/auth/reset-password' && req.method === 'POST') {
    try {
      const { email, role, otp, phone, licenseKey, recoveryPin, newPassword } = await readJsonBody(req);
      const cleanEmail = String(email || '').trim().toLowerCase();
      const targetRole = role === 'admin' ? 'admin' : 'owner';

      if (!cleanEmail || !newPassword || String(newPassword).length < 4) {
        return sendJson(res, 400, { success: false, error: 'Registered Email aur kam se kam 4 character ka Naya Password zaroori hai.' });
      }

      const cfg = getSaasConfig();
      let otpVerified = false;
      if (otp && String(otp).trim()) {
        const otpHash = crypto.createHash('sha256').update(String(otp).trim()).digest('hex');
        let tokens = [];
        try { tokens = JSON.parse(fs.readFileSync(SAAS_RESET_TOKENS_FILE, 'utf8')); } catch (e) {}
        const idx = tokens.findIndex(tk => tk.email === cleanEmail && tk.role === targetRole && tk.otpHash === otpHash && tk.expiresAt > Date.now());
        if (idx !== -1) {
          otpVerified = true;
          tokens.splice(idx, 1);
          fs.writeFileSync(SAAS_RESET_TOKENS_FILE, JSON.stringify(tokens, null, 2), 'utf8');
          mongoStore.enqueue('reset_tokens', () => mongoStore.syncResetTokens(tokens));
        }
      }

      if (targetRole === 'admin') {
        const adminEmail = String(cfg.superAdminEmail || '').trim().toLowerCase();
        const adminUser = String(cfg.superAdminUsername || '').trim().toLowerCase();
        if (cleanEmail !== adminEmail && cleanEmail !== adminUser) {
          return sendJson(res, 404, { success: false, error: 'SuperAdmin account nahi mila.' });
        }
        const pinInput = String(recoveryPin || '').trim();
        const phoneDigits = String(phone || '').replace(/\D/g, '');
        const cleanPhone10 = phoneDigits.length > 10 ? phoneDigits.slice(-10) : phoneDigits;
        const sellerDigits = String(cfg.sellerPhone || '').replace(/\D/g, '');
        const seller10 = sellerDigits.length > 10 ? sellerDigits.slice(-10) : sellerDigits;
        const pinOk = pinInput && cfg.superAdminPin && pinInput === String(cfg.superAdminPin);
        const phoneOk = cleanPhone10 && seller10 && cleanPhone10 === seller10;

        if (!otpVerified && !pinOk && !phoneOk) {
          return sendJson(res, 401, { success: false, error: 'Galat OTP / Recovery PIN / Seller Mobile Number!' });
        }
        cfg.superAdminPasswordHash = hashPassword(String(newPassword));
        saveSaasConfig(cfg);
        return sendJson(res, 200, { success: true, message: '✅ SuperAdmin password reset ho gaya! Ab naye password se login karein.' });
      }

      const tenants = getTenants();
      const tenant = tenants.find(t => !t.isDemo && (t.email || '').toLowerCase() === cleanEmail);
      if (!tenant) {
        return sendJson(res, 404, { success: false, error: 'Is Email par koi Gym account nahi mila.' });
      }

      const phoneDigits = String(phone || '').replace(/\D/g, '');
      const cleanPhone10 = phoneDigits.length > 10 ? phoneDigits.slice(-10) : phoneDigits;
      const tDigits = String(tenant.phone || '').replace(/\D/g, '');
      const tLast10 = tDigits.length > 10 ? tDigits.slice(-10) : tDigits;
      const phoneOk = cleanPhone10 && tLast10 && cleanPhone10 === tLast10;
      const licenseOk = licenseKey && tenant.licenseKey && String(licenseKey).trim().toLowerCase() === tenant.licenseKey.toLowerCase();

      if (!otpVerified && !phoneOk && !licenseOk) {
        return sendJson(res, 401, { success: false, error: 'Galat OTP / Registered Mobile Number / License Key! Sahi details daalein.' });
      }

      tenant.passwordHash = hashPassword(String(newPassword));
      saveTenants(tenants);
      return sendJson(res, 200, {
        success: true,
        gymName: tenant.gymName,
        email: tenant.email,
        message: '✅ Password successfully reset ho gaya! Ab Email aur naye Password se login karein.'
      });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/tenant/status' && req.method === 'GET') {
    const auth = verifyTenantAuth(req, parsedUrl, gymId);
    if (!auth) return sendJson(res, 401, { success: false, error: 'Unauthorized: Please login again' });

    const check = isTenantAccessAllowed(gymId);
    if (!check.tenant) {
      return sendJson(res, 404, { success: false, error: 'Tenant not found', sellerInfo: getPublicSellerInfo() });
    }
    return sendJson(res, 200, {
      success: true,
      allowed: check.allowed,
      reason: check.reason || 'ACTIVE',
      tenant: sanitizeTenantForPublicResponse(check.tenant),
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
      const { email, username, identifier, password } = await readJsonBody(req);
      const cfg = getSaasConfig();
      const loginId = String(email || username || identifier || '').trim().toLowerCase();
      const validUser = loginId && (
        (cfg.superAdminEmail && loginId === String(cfg.superAdminEmail).trim().toLowerCase()) ||
        loginId === String(cfg.superAdminUsername || '').trim().toLowerCase() ||
        loginId === 'admin'
      );
      if (!validUser || !verifyPassword(password, cfg.superAdminPasswordHash)) {
        return sendJson(res, 401, { success: false, error: 'Galat SuperAdmin Email / Username ya Password!' });
      }

      const token = createAuthToken({
        role: 'superadmin',
        username: cfg.superAdminUsername,
        email: cfg.superAdminEmail
      }, cfg.jwtSecret, 7);

      return sendJson(res, 200, {
        success: true,
        token,
        admin: {
          username: cfg.superAdminUsername,
          email: cfg.superAdminEmail,
          sellerName: cfg.sellerName
        }
      });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/admin/dashboard' && req.method === 'GET') {
    if (!verifyAdminRequest(req, parsedUrl)) return sendJson(res, 401, { success: false, error: 'Unauthorized SuperAdmin' });

    const cfg = getSaasConfig();
    const { superAdminPasswordHash, jwtSecret, resendApiKey, ...safeConfig } = cfg;
    safeConfig.emailResetConfigured = !!(process.env.RESEND_API_KEY || resendApiKey);
    const tenants = getTenants().map(t => {
      const members = getStoredMembers(t.gymId);
      const daysRemaining = getDaysDiff(t.expiryDate);
      const isExpired = !t.isDemo && daysRemaining < 0;
      return {
        ...sanitizeTenantForPublicResponse(t),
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
      config: safeConfig,
      tenants,
      leads,
      stats: {
        totalGyms: soldTenants.length,
        activeYearlyGyms,
        activeTrials,
        expiredOrSuspended,
        totalRevenue,
        newLeadsCount
      },
      storageInfo: {
        dataDir: DATA_DIR,
        isPersistentEnv: !!process.env.DATA_DIR,
        isMongoConnected: mongoStore.connected,
        mongoDbName: mongoStore.dbName,
        mongoLastError: mongoStore.lastError
      }
    });
  }

  if (pathname === '/api/admin/tenants' && req.method === 'POST') {
    if (!verifyAdminRequest(req, parsedUrl)) return sendJson(res, 401, { success: false, error: 'Unauthorized SuperAdmin' });
    try {
      const payload = await readJsonBody(req);
      const cfg = getSaasConfig();
      const tenants = getTenants();

      const gymName = String(payload.gymName || '').trim();
      const ownerName = String(payload.ownerName || 'Gym Owner').trim();
      const phone = String(payload.phone || '').replace(/\D/g, '');
      const email = String(payload.email || '').trim().toLowerCase();
      const city = String(payload.city || '').trim();
      const planType = payload.planType || 'Yearly';
      const durationDays = parseInt(payload.durationDays) || (planType === 'Trial' ? (cfg.trialDays || 7) : 365);
      const fee = planType === 'Trial' ? 0 : (parseFloat(payload.yearlyFee) || cfg.yearlyPrice || 4000);

      if (!gymName || !phone) {
        return sendJson(res, 400, { success: false, error: 'Gym Name aur Phone Number required hain.' });
      }
      if (email && tenants.some(t => !t.isDemo && (t.email || '').toLowerCase() === email)) {
        return sendJson(res, 400, { success: false, error: `Email "${email}" pehle se registered hai.` });
      }

      let username = String(payload.username || '').trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '');
      if (!username) {
        username = generateUsername(gymName, tenants);
      } else if (tenants.some(t => (t.username || '').toLowerCase() === username)) {
        return sendJson(res, 400, { success: false, error: `Username "${username}" pehle se registered hai.` });
      }

      const plainPassword = String(payload.password || '').trim() || generateStrongPassword();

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
        username,
        phone,
        email,
        city,
        planType,
        yearlyFee: fee,
        totalRevenuePaid: fee,
        licenseKey: generateLicenseKey(),
        passwordHash: hashPassword(plainPassword),
        status: 'Active',
        createdAt: todayStr,
        expiryDate,
        isDemo: false
      };

      tenants.unshift(newTenant);
      saveTenants(tenants);

      saveStoredMembers(gymId, []);
      saveStoredAttendance(gymId, []);
      saveStoredExpenses(gymId, []);
      saveStoredPayments(gymId, []);
      saveStoredEnquiries(gymId, []);
      saveStoredSettings(gymId, getDefaultSettingsForTenant(newTenant));

      if (payload.leadId) {
        const leads = getLeads();
        const lead = leads.find(l => l.id === payload.leadId);
        if (lead) {
          lead.status = 'Converted';
          saveLeads(leads);
        }
      }

      return sendJson(res, 200, {
        success: true,
        tenant: sanitizeTenantForPublicResponse(newTenant),
        generatedCredentials: {
          username,
          password: plainPassword,
          licenseKey: newTenant.licenseKey,
          gymId: newTenant.gymId
        }
      });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/admin/tenants/reset-password' && req.method === 'POST') {
    if (!verifyAdminRequest(req, parsedUrl)) return sendJson(res, 401, { success: false, error: 'Unauthorized SuperAdmin' });
    try {
      const { gymId: targetId, newPassword } = await readJsonBody(req);
      const tenants = getTenants();
      const tenant = tenants.find(t => t.gymId === targetId);
      if (!tenant) return sendJson(res, 404, { success: false, error: 'Gym tenant nahi mila' });

      const plainPassword = String(newPassword || '').trim() || generateStrongPassword();
      tenant.passwordHash = hashPassword(plainPassword);
      saveTenants(tenants);
      return sendJson(res, 200, { success: true, username: tenant.username, password: plainPassword, licenseKey: tenant.licenseKey });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/admin/tenants/renew' && req.method === 'POST') {
    if (!verifyAdminRequest(req, parsedUrl)) return sendJson(res, 401, { success: false, error: 'Unauthorized SuperAdmin' });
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
      return sendJson(res, 200, { success: true, tenant: sanitizeTenantForPublicResponse(tenant) });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/admin/tenants/toggle-status' && req.method === 'POST') {
    if (!verifyAdminRequest(req, parsedUrl)) return sendJson(res, 401, { success: false, error: 'Unauthorized SuperAdmin' });
    try {
      const { gymId: targetId } = await readJsonBody(req);
      const tenants = getTenants();
      const tenant = tenants.find(t => t.gymId === targetId);
      if (!tenant) return sendJson(res, 404, { success: false, error: 'Gym tenant nahi mila' });
      if (tenant.isDemo) return sendJson(res, 400, { success: false, error: 'Demo gym ko suspend nahi kiya ja sakta.' });

      tenant.status = tenant.status === 'Suspended' ? 'Active' : 'Suspended';
      saveTenants(tenants);
      return sendJson(res, 200, { success: true, tenant: sanitizeTenantForPublicResponse(tenant) });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/admin/tenants/delete' && req.method === 'POST') {
    if (!verifyAdminRequest(req, parsedUrl)) return sendJson(res, 401, { success: false, error: 'Unauthorized SuperAdmin' });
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
      mongoStore.enqueue(`deleteTenant:${targetId}`, () => mongoStore.deleteTenantWorkspace(sanitizeGymId(targetId)));
      return sendJson(res, 200, { success: true });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/admin/leads/delete' && req.method === 'POST') {
    if (!verifyAdminRequest(req, parsedUrl)) return sendJson(res, 401, { success: false, error: 'Unauthorized SuperAdmin' });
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
    if (!verifyAdminRequest(req, parsedUrl)) return sendJson(res, 401, { success: false, error: 'Unauthorized SuperAdmin' });
    try {
      const payload = await readJsonBody(req);
      const current = getSaasConfig();
      const updated = {
        ...current,
        sellerName: payload.sellerName || current.sellerName,
        sellerPhone: payload.sellerPhone || current.sellerPhone,
        sellerUpi: payload.sellerUpi || current.sellerUpi,
        yearlyPrice: parseFloat(payload.yearlyPrice) || current.yearlyPrice,
        superAdminUsername: payload.superAdminUsername ? String(payload.superAdminUsername).trim().toLowerCase() : current.superAdminUsername,
        superAdminEmail: payload.superAdminEmail ? String(payload.superAdminEmail).trim().toLowerCase() : current.superAdminEmail,
        superAdminPin: payload.superAdminPin ? String(payload.superAdminPin).trim() : current.superAdminPin,
        resendApiKey: payload.resendApiKey !== undefined ? String(payload.resendApiKey).trim() : current.resendApiKey,
        superAdminPasswordHash: payload.newPassword ? hashPassword(payload.newPassword) : current.superAdminPasswordHash
      };
      saveSaasConfig(updated);
      const { superAdminPasswordHash, jwtSecret, resendApiKey, ...safeConfig } = updated;
      safeConfig.emailResetConfigured = !!(process.env.RESEND_API_KEY || resendApiKey);
      return sendJson(res, 200, { success: true, config: safeConfig });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  // Full SaaS Data Backup Export & Restore (SuperAdmin Only)
  if (pathname === '/api/admin/backup' && req.method === 'GET') {
    if (!verifyAdminRequest(req, parsedUrl)) return sendJson(res, 401, { success: false, error: 'Unauthorized SuperAdmin' });
    const cfg = getSaasConfig();
    const tenants = getTenants();
    const leads = getLeads();
    const tenantWorkspaces = {};
    tenants.forEach(t => {
      tenantWorkspaces[t.gymId] = {
        members: getStoredMembers(t.gymId),
        attendance: getStoredAttendance(t.gymId),
        expenses: getStoredExpenses(t.gymId),
        payments: getStoredPayments(t.gymId),
        enquiries: getStoredEnquiries(t.gymId),
        settings: getStoredSettings(t.gymId)
      };
    });
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="gymdesk-backup-${getTodayStrIST()}.json"`
    });
    return res.end(JSON.stringify({
      exportedAt: new Date().toISOString(),
      dataDir: DATA_DIR,
      saasConfig: cfg,
      tenants,
      leads,
      tenantWorkspaces
    }, null, 2));
  }

  if (pathname === '/api/admin/restore' && req.method === 'POST') {
    if (!verifyAdminRequest(req, parsedUrl)) return sendJson(res, 401, { success: false, error: 'Unauthorized SuperAdmin' });
    try {
      const bundle = await readJsonBody(req);
      if (!bundle || !Array.isArray(bundle.tenants) || typeof bundle.tenantWorkspaces !== 'object') {
        return sendJson(res, 400, { success: false, error: 'Invalid backup JSON structure.' });
      }
      if (bundle.saasConfig && bundle.saasConfig.superAdminPasswordHash) {
        saveSaasConfig(bundle.saasConfig);
      }
      saveTenants(bundle.tenants);
      if (Array.isArray(bundle.leads)) saveLeads(bundle.leads);
      Object.entries(bundle.tenantWorkspaces).forEach(([id, ws]) => {
        if (!ws) return;
        if (Array.isArray(ws.members)) saveStoredMembers(id, ws.members);
        if (Array.isArray(ws.attendance)) saveStoredAttendance(id, ws.attendance);
        if (Array.isArray(ws.expenses)) saveStoredExpenses(id, ws.expenses);
        if (Array.isArray(ws.payments)) saveStoredPayments(id, ws.payments);
        if (Array.isArray(ws.enquiries)) saveStoredEnquiries(id, ws.enquiries);
        if (ws.settings && typeof ws.settings === 'object') saveStoredSettings(id, ws.settings);
      });
      return sendJson(res, 200, { success: true, restoredGyms: bundle.tenants.length });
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

    return sendJson(res, 200, {
      localIp,
      port: PORT,
      gymId,
      deskPunchUrl: autoPunchUrl,
      standeeUrl: autoPunchUrl,
      localhostPunchUrl: `http://localhost:${PORT}/punch.html?gym=${gymId}`
    });
  }

  if (pathname === '/api/events' && req.method === 'GET') {
    const auth = verifyTenantAuth(req, parsedUrl, gymId);
    if (!auth) return sendJson(res, 401, { success: false, error: 'Unauthorized SSE' });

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

  // Public Standee Punch & Safe Read Endpoints vs Authenticated Owner Endpoints
  if (pathname === '/api/members' && req.method === 'GET') {
    const auth = verifyTenantAuth(req, parsedUrl, gymId);
    const members = getStoredMembers(gymId);
    if (!auth) {
      // Unauthenticated: allow safe public standee punch lookup (only id, name, planName, expiryDate)
      if (parsedUrl.searchParams.get('mode') === 'standee') {
        return sendJson(res, 200, members.map(m => ({
          id: m.id,
          name: m.name,
          planName: m.planName,
          expiryDate: m.expiryDate
        })));
      }
      return sendJson(res, 401, { success: false, error: 'Unauthorized: Login required' });
    }
    if (!requirePermission(res, auth, ['viewMembers', 'addEditMembers', 'collectFees', 'manageAttendance', 'manageDietPlans', 'viewDailyReports'])) return;
    return sendJson(res, 200, members);
  }

  if (pathname === '/api/settings' && req.method === 'GET') {
    const auth = verifyTenantAuth(req, parsedUrl, gymId);
    const settings = getStoredSettings(gymId);
    if (!auth) {
      if (parsedUrl.searchParams.get('mode') === 'standee') {
        return sendJson(res, 200, { gymName: settings.gymName, address: settings.address });
      }
      return sendJson(res, 401, { success: false, error: 'Unauthorized: Login required' });
    }
    if (!hasPermission(auth, 'manageSettings')) {
      const safeWa = settings.whatsapp ? { autoSendEnabled: settings.whatsapp.autoSendEnabled, sendHour: settings.whatsapp.sendHour } : {};
      return sendJson(res, 200, { ...settings, privacyPin: '', whatsapp: safeWa });
    }
    return sendJson(res, 200, settings);
  }

  if (pathname === '/api/punch' && req.method === 'POST') {
    const access = isTenantAccessAllowed(gymId);
    if (!access.allowed) {
      return sendJson(res, 403, { success: false, code: access.reason, error: access.message });
    }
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
      broadcastToClients(gymId, { type: 'MEMBER_PUNCH', data: payload, timestamp: new Date().toISOString() });
      return sendJson(res, 200, { success: true, message: 'Punch recorded and broadcasted' });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  // Public Member Self-Portal Lookup (Single member by ID or exact 10-digit phone, tenant-scoped)
  if (pathname === '/api/member-portal/lookup' && req.method === 'POST') {
    const access = isTenantAccessAllowed(gymId);
    if (!access.allowed) {
      return sendJson(res, 403, { success: false, code: access.reason, error: access.message });
    }
    try {
      const payload = await readJsonBody(req);
      const clean = String(payload.query || '').trim();
      const digits = clean.replace(/\D/g, '').slice(-10);
      if (!clean) return sendJson(res, 400, { success: false, error: 'Member ID ya Registered Mobile Number daalein.' });

      const members = getStoredMembers(gymId);
      const member = members.find(m => {
        const idOk = String(m.id || '').toLowerCase() === clean.toLowerCase();
        const mDigits = String(m.phone || '').replace(/\D/g, '').slice(-10);
        return idOk || (digits.length === 10 && mDigits === digits);
      });

      if (!member) {
        return sendJson(res, 404, { success: false, error: 'Is ID ya Mobile number se koi member nahi mila.' });
      }

      const settings = getStoredSettings(gymId);
      const attendance = getStoredAttendance(gymId)
        .filter(a => a.memberId === member.id)
        .slice(0, 20);
      const payments = getStoredPayments(gymId)
        .filter(p => p.memberId === member.id)
        .slice(0, 20);

      const safeMember = {
        id: member.id,
        name: member.name,
        phone: member.phone,
        photo: member.photo || '',
        planName: member.planName,
        joinDate: member.joinDate,
        expiryDate: member.expiryDate,
        feesTotal: member.feesTotal || 0,
        feesPaid: member.feesPaid || 0,
        status: member.status || 'Active',
        frozenAt: member.frozenAt || '',
        freezeReason: member.freezeReason || '',
        assignedTrainerName: member.assignedTrainerName || '',
        isPtMember: !!member.isPtMember,
        dietPlanKey: member.dietPlanKey || 'fat-loss',
        progressLogs: Array.isArray(member.progressLogs) ? member.progressLogs.slice(0, 20) : []
      };

      return sendJson(res, 200, {
        success: true,
        gym: {
          gymId,
          gymName: settings.gymName || 'GymDesk',
          phone: settings.phone || '',
          address: settings.address || '',
          morningTiming: settings.morningTiming || '',
          eveningTiming: settings.eveningTiming || ''
        },
        member: safeMember,
        attendance,
        payments
      });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  // All remaining tenant CRM routes require Owner/Staff Auth + Active Subscription
  const isProtectedTenantRoute =
    pathname.startsWith('/api/members') ||
    pathname.startsWith('/api/attendance') ||
    pathname.startsWith('/api/expenses') ||
    pathname.startsWith('/api/payments') ||
    pathname.startsWith('/api/enquiries') ||
    pathname.startsWith('/api/settings') ||
    pathname.startsWith('/api/whatsapp') ||
    pathname.startsWith('/api/staff') ||
    pathname.startsWith('/api/trainers') ||
    pathname.startsWith('/api/audit-logs');

  let tenantAuth = null;
  if (isProtectedTenantRoute) {
    tenantAuth = verifyTenantAuth(req, parsedUrl, gymId);
    if (!tenantAuth) {
      return sendJson(res, 401, { success: false, error: 'Session invalid ya expired. Kripya login karein.' });
    }
    const access = isTenantAccessAllowed(gymId);
    if (!access.allowed) {
      return sendJson(res, 403, { success: false, code: access.reason, error: access.message });
    }
  }

  // Trainers list & Audit Logs endpoints
  if (pathname === '/api/trainers' && req.method === 'GET') {
    if (!requirePermission(res, tenantAuth, ['viewMembers', 'addEditMembers', 'manageDietPlans', 'manageStaff'])) return;
    const tenant = getTenantRecord(gymId);
    const staffTrainers = getStoredStaff(gymId)
      .filter(s => s.status !== 'Disabled' && (s.role === 'trainer' || s.role === 'manager'))
      .map(s => ({ id: s.id, name: s.name, role: s.role }));
    if (tenant) {
      staffTrainers.unshift({ id: 'owner', name: `${tenant.ownerName || 'Owner'} (Head Coach)`, role: 'owner' });
    }
    return sendJson(res, 200, { success: true, trainers: staffTrainers });
  }

  if (pathname === '/api/audit-logs' && req.method === 'GET') {
    if (!requirePermission(res, tenantAuth, ['manageStaff', 'viewDailyReports'])) return;
    return sendJson(res, 200, { success: true, logs: getStoredAuditLogs(gymId) });
  }

  // Staff Users & Role Permissions CRUD (Owner / manageStaff only)
  if (pathname === '/api/staff' && req.method === 'GET') {
    if (!requirePermission(res, tenantAuth, 'manageStaff')) return;
    return sendJson(res, 200, {
      success: true,
      staff: getStoredStaff(gymId).map(sanitizeStaffForPublic),
      rolePresets: ROLE_PRESETS
    });
  }

  if (pathname === '/api/staff' && req.method === 'POST') {
    if (!requirePermission(res, tenantAuth, 'manageStaff')) return;
    try {
      const payload = await readJsonBody(req);
      const name = String(payload.name || '').trim();
      const email = String(payload.email || '').trim().toLowerCase();
      const phone = String(payload.phone || '').replace(/\D/g, '').slice(-10);
      const password = String(payload.password || '').trim();
      const role = ROLE_PRESETS[payload.role] && payload.role !== 'owner' ? payload.role : 'receptionist';

      if (!name || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return sendJson(res, 400, { success: false, error: 'Staff ka naam aur valid Email Address zaroori hai.' });
      }
      if (!password || password.length < 4) {
        return sendJson(res, 400, { success: false, error: 'Password kam se kam 4 characters ka hona chahiye.' });
      }

      // Check duplicate email against all gym owners and all staff accounts
      const allTenants = getTenants();
      if (allTenants.some(t => (t.email || '').toLowerCase() === email)) {
        return sendJson(res, 409, { success: false, error: 'Ye email kisi Gym Owner account me registered hai.' });
      }
      for (const t of allTenants) {
        if (getStoredStaff(t.gymId).some(s => (s.email || '').toLowerCase() === email)) {
          return sendJson(res, 409, { success: false, error: 'Ye email pehle se kisi staff account me registered hai.' });
        }
      }

      const staffList = getStoredStaff(gymId);
      const newStaff = {
        id: 'st-' + Date.now(),
        name,
        email,
        username: email,
        phone,
        role,
        permissions: normalizePermissionsForRole(role, payload.permissions),
        passwordHash: hashPassword(password),
        status: 'Active',
        createdAt: getTodayStrIST()
      };
      staffList.unshift(newStaff);
      saveStoredStaff(gymId, staffList);
      recordAuditLog(gymId, tenantAuth, {
        action: 'Staff Added',
        target: `${name} (${role})`,
        details: email
      });
      return sendJson(res, 200, { success: true, staff: sanitizeStaffForPublic(newStaff) });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/staff/update' && req.method === 'POST') {
    if (!requirePermission(res, tenantAuth, 'manageStaff')) return;
    try {
      const payload = await readJsonBody(req);
      const staffList = getStoredStaff(gymId);
      const idx = staffList.findIndex(s => s.id === payload.id);
      if (idx === -1) return sendJson(res, 404, { success: false, error: 'Staff user nahi mila.' });

      const current = staffList[idx];
      const nextEmail = payload.email !== undefined ? String(payload.email).trim().toLowerCase() : current.email;
      if (!nextEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(nextEmail)) {
        return sendJson(res, 400, { success: false, error: 'Valid Email Address daalein.' });
      }
      if (nextEmail !== current.email) {
        const allTenants = getTenants();
        if (allTenants.some(t => (t.email || '').toLowerCase() === nextEmail)) {
          return sendJson(res, 409, { success: false, error: 'Ye email kisi Gym Owner account me registered hai.' });
        }
        for (const t of allTenants) {
          if (getStoredStaff(t.gymId).some(s => s.id !== current.id && (s.email || '').toLowerCase() === nextEmail)) {
            return sendJson(res, 409, { success: false, error: 'Ye email pehle se registered hai.' });
          }
        }
      }

      const nextRole = payload.role && ROLE_PRESETS[payload.role] && payload.role !== 'owner' ? payload.role : current.role;
      const updated = {
        ...current,
        name: payload.name !== undefined ? String(payload.name).trim() || current.name : current.name,
        email: nextEmail,
        username: nextEmail,
        phone: payload.phone !== undefined ? String(payload.phone).replace(/\D/g, '').slice(-10) : current.phone,
        role: nextRole,
        permissions: payload.permissions !== undefined
          ? normalizePermissionsForRole(nextRole, payload.permissions)
          : normalizePermissionsForRole(nextRole, current.permissions),
        status: payload.status === 'Disabled' ? 'Disabled' : 'Active'
      };
      if (payload.password && String(payload.password).trim().length >= 4) {
        updated.passwordHash = hashPassword(String(payload.password).trim());
      }
      staffList[idx] = updated;
      saveStoredStaff(gymId, staffList);
      recordAuditLog(gymId, tenantAuth, {
        action: 'Staff Updated',
        target: `${updated.name} (${updated.role})`,
        details: `Status: ${updated.status}`
      });
      return sendJson(res, 200, { success: true, staff: sanitizeStaffForPublic(updated) });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/staff/delete' && req.method === 'POST') {
    if (!requirePermission(res, tenantAuth, 'manageStaff')) return;
    try {
      const { id } = await readJsonBody(req);
      const updated = getStoredStaff(gymId).filter(s => s.id !== id);
      saveStoredStaff(gymId, updated);
      return sendJson(res, 200, { success: true });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/members' && req.method === 'POST') {
    if (!requirePermission(res, tenantAuth, 'addEditMembers')) return;
    try {
      const member = await readJsonBody(req);
      member.createdBy = member.createdBy || tenantAuth.actorName || 'Owner';
      const members = getStoredMembers(gymId);
      const isNew = !members.some(m => m.id === member.id);
      const filtered = members.filter(m => m.id !== member.id);
      filtered.unshift(member);
      saveStoredMembers(gymId, filtered);

      if (isNew && (parseFloat(member.feesPaid) || 0) > 0) {
        const payments = getStoredPayments(gymId);
        payments.unshift({
          id: 'pay-' + Date.now(),
          memberId: member.id,
          memberName: member.name,
          type: 'Admission',
          planName: member.planName || 'Membership',
          amount: parseFloat(member.feesPaid) || 0,
          mode: member.paymentMode || 'UPI',
          date: member.joinDate || getTodayStrIST(),
          collectedBy: tenantAuth.actorName || 'Owner'
        });
        saveStoredPayments(gymId, payments);
      }

      broadcastToClients(gymId, { type: 'MEMBER_ADDED', data: member, timestamp: new Date().toISOString() });
      recordAuditLog(gymId, tenantAuth, {
        action: isNew ? 'New Admission' : 'Member Saved',
        target: `${member.name} (${member.id})`,
        amount: parseFloat(member.feesPaid) || 0,
        details: `${member.planName || 'Plan'} • ${member.paymentMode || 'UPI'}`
      });
      return sendJson(res, 200, { success: true, member });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/members/update' && req.method === 'POST') {
    if (!requirePermission(res, tenantAuth, 'addEditMembers')) return;
    try {
      const payload = await readJsonBody(req);
      const members = getStoredMembers(gymId);
      const idx = members.findIndex(m => m.id === payload.id);
      if (idx === -1) return sendJson(res, 404, { success: false, error: 'Member nahi mila' });

      const updated = {
        ...members[idx],
        name: payload.name !== undefined ? String(payload.name).trim() : members[idx].name,
        phone: payload.phone !== undefined ? String(payload.phone).trim() : members[idx].phone,
        gender: payload.gender !== undefined ? payload.gender : members[idx].gender,
        age: payload.age !== undefined ? (parseInt(payload.age) || members[idx].age) : members[idx].age,
        dob: payload.dob !== undefined ? payload.dob : members[idx].dob,
        notes: payload.notes !== undefined ? payload.notes : members[idx].notes,
        photo: payload.photo !== undefined ? String(payload.photo || '') : (members[idx].photo || ''),
        assignedTrainerId: payload.assignedTrainerId !== undefined ? payload.assignedTrainerId : (members[idx].assignedTrainerId || ''),
        assignedTrainerName: payload.assignedTrainerName !== undefined ? payload.assignedTrainerName : (members[idx].assignedTrainerName || ''),
        isPtMember: payload.isPtMember !== undefined ? !!payload.isPtMember : !!members[idx].isPtMember,
        ptFee: payload.ptFee !== undefined ? (parseFloat(payload.ptFee) || 0) : (members[idx].ptFee || 0)
      };
      members[idx] = updated;
      saveStoredMembers(gymId, members);
      recordAuditLog(gymId, tenantAuth, {
        action: 'Member Edited',
        target: `${updated.name} (${updated.id})`
      });
      return sendJson(res, 200, { success: true, member: updated });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/members/renew' && req.method === 'POST') {
    if (!requirePermission(res, tenantAuth, 'collectFees')) return;
    try {
      const { memberId, planId, planName, newExpiryDate, feesTotal, amountPaid, paymentMode, payDate } = await readJsonBody(req);
      const members = getStoredMembers(gymId);
      const member = members.find(m => m.id === memberId);
      if (!member) return sendJson(res, 404, { success: false, error: 'Member nahi mila' });

      const payments = getStoredPayments(gymId);
      const totalNum = parseFloat(feesTotal) || 0;
      const paidNum = Math.max(0, parseFloat(amountPaid) || 0);
      member.planId = planId || member.planId;
      member.planName = planName || member.planName;
      member.expiryDate = newExpiryDate || member.expiryDate;
      member.feesTotal = totalNum;
      member.feesPaid = paidNum;
      member.paymentMode = paymentMode || member.paymentMode || 'UPI';
      member.status = 'Active';
      member.lastReminderDate = '';
      saveStoredMembers(gymId, members);

      let paymentRecord = null;
      if (paidNum > 0) {
        paymentRecord = {
          id: 'pay-' + Date.now(),
          memberId: member.id,
          memberName: member.name,
          type: 'Renewal',
          planName: member.planName,
          amount: paidNum,
          mode: member.paymentMode,
          date: payDate || getTodayStrIST(),
          collectedBy: tenantAuth.actorName || 'Owner'
        };
        payments.unshift(paymentRecord);
        saveStoredPayments(gymId, payments);
      }

      recordAuditLog(gymId, tenantAuth, {
        action: 'Plan Renewed',
        target: `${member.name} (${member.id})`,
        amount: paidNum,
        details: `${member.planName} • Valid till ${member.expiryDate}`
      });
      return sendJson(res, 200, { success: true, member, payment: paymentRecord });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/members/pay-due' && req.method === 'POST') {
    if (!requirePermission(res, tenantAuth, 'collectFees')) return;
    try {
      const { memberId, amountPaid, paymentMode, payDate } = await readJsonBody(req);
      const members = getStoredMembers(gymId);
      const member = members.find(m => m.id === memberId);
      if (!member) return sendJson(res, 404, { success: false, error: 'Member nahi mila' });

      const amt = Math.max(0, parseFloat(amountPaid) || 0);
      if (amt <= 0) return sendJson(res, 400, { success: false, error: 'Valid payment amount daalein.' });

      const payments = getStoredPayments(gymId);
      member.feesPaid = (parseFloat(member.feesPaid) || 0) + amt;
      if (paymentMode) member.paymentMode = paymentMode;
      saveStoredMembers(gymId, members);

      const paymentRecord = {
        id: 'pay-' + Date.now(),
        memberId: member.id,
        memberName: member.name,
        type: 'Due Collection',
        planName: member.planName,
        amount: amt,
        mode: paymentMode || 'UPI',
        date: payDate || getTodayStrIST(),
        collectedBy: tenantAuth.actorName || 'Owner'
      };
      payments.unshift(paymentRecord);
      saveStoredPayments(gymId, payments);

      recordAuditLog(gymId, tenantAuth, {
        action: 'Due Collected',
        target: `${member.name} (${member.id})`,
        amount: amt,
        details: paymentMode || 'UPI'
      });
      return sendJson(res, 200, { success: true, member, payment: paymentRecord });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  // Freeze / Unfreeze Membership (auto-extends expiry date by frozen days)
  if (pathname === '/api/members/freeze' && req.method === 'POST') {
    if (!requirePermission(res, tenantAuth, ['addEditMembers', 'collectFees'])) return;
    try {
      const { memberId, action, reason, extraDays } = await readJsonBody(req);
      const members = getStoredMembers(gymId);
      const member = members.find(m => m.id === memberId);
      if (!member) return sendJson(res, 404, { success: false, error: 'Member nahi mila' });

      const todayStr = getTodayStrIST();
      let daysExtended = 0;

      if (action === 'unfreeze') {
        const autoDays = member.frozenAt ? Math.max(1, getDaysDiff(todayStr, member.frozenAt) * -1) : 1;
        daysExtended = (extraDays !== undefined && Number(extraDays) >= 0) ? parseInt(extraDays, 10) : autoDays;
        const baseExp = member.expiryDate && member.expiryDate >= todayStr ? member.expiryDate : todayStr;
        member.expiryDate = addDaysToDateStr(baseExp, daysExtended);
        member.status = 'Active';
        if (!Array.isArray(member.freezeHistory)) member.freezeHistory = [];
        member.freezeHistory.unshift({
          frozenAt: member.frozenAt || todayStr,
          unfrozenAt: todayStr,
          daysExtended,
          reason: member.freezeReason || ''
        });
        member.frozenAt = '';
        member.freezeReason = '';
      } else {
        member.status = 'Frozen';
        member.frozenAt = todayStr;
        member.freezeReason = reason ? String(reason).trim() : 'Out of station / Hold';
      }

      saveStoredMembers(gymId, members);
      recordAuditLog(gymId, tenantAuth, {
        action: action === 'unfreeze' ? 'Membership Resumed' : 'Membership Frozen',
        target: `${member.name} (${member.id})`,
        details: action === 'unfreeze' ? `Extended +${daysExtended}d -> ${member.expiryDate}` : (member.freezeReason || 'Paused')
      });
      return sendJson(res, 200, { success: true, member, daysExtended });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  // Body Measurements & Transformation Progress Log
  if (pathname === '/api/members/progress' && req.method === 'POST') {
    if (!requirePermission(res, tenantAuth, ['addEditMembers', 'manageDietPlans'])) return;
    try {
      const payload = await readJsonBody(req);
      const { memberId } = payload;
      const members = getStoredMembers(gymId);
      const member = members.find(m => m.id === memberId);
      if (!member) return sendJson(res, 404, { success: false, error: 'Member nahi mila' });

      const weightKg = parseFloat(payload.weightKg);
      if (isNaN(weightKg) || weightKg <= 0) {
        return sendJson(res, 400, { success: false, error: 'Valid Weight (kg) daalein.' });
      }
      const heightCm = parseFloat(payload.heightCm) || 0;
      const bmi = heightCm > 0 ? Number((weightKg / Math.pow(heightCm / 100, 2)).toFixed(1)) : null;

      const entry = {
        id: 'prog-' + Date.now(),
        date: payload.date || getTodayStrIST(),
        weightKg,
        heightCm: heightCm || null,
        bmi,
        bodyFatPct: payload.bodyFatPct ? parseFloat(payload.bodyFatPct) : null,
        chestIn: payload.chestIn ? parseFloat(payload.chestIn) : null,
        waistIn: payload.waistIn ? parseFloat(payload.waistIn) : null,
        armsIn: payload.armsIn ? parseFloat(payload.armsIn) : null,
        notes: payload.notes ? String(payload.notes).trim() : '',
        loggedBy: tenantAuth.actorName || 'Owner'
      };

      if (!Array.isArray(member.progressLogs)) member.progressLogs = [];
      member.progressLogs.unshift(entry);
      saveStoredMembers(gymId, members);

      recordAuditLog(gymId, tenantAuth, {
        action: 'Body Progress Logged',
        target: `${member.name} (${member.id})`,
        details: `${weightKg} kg${bmi ? ' • BMI ' + bmi : ''}`
      });
      return sendJson(res, 200, { success: true, member, entry });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  // Assign Diet/Workout Plan Key to Member (visible in Member Self-Portal)
  if (pathname === '/api/members/assign-diet' && req.method === 'POST') {
    if (!requirePermission(res, tenantAuth, ['manageDietPlans', 'addEditMembers'])) return;
    try {
      const { memberId, dietPlanKey } = await readJsonBody(req);
      const members = getStoredMembers(gymId);
      const member = members.find(m => m.id === memberId);
      if (!member) return sendJson(res, 404, { success: false, error: 'Member nahi mila' });

      member.dietPlanKey = dietPlanKey || 'fat-loss';
      saveStoredMembers(gymId, members);
      recordAuditLog(gymId, tenantAuth, {
        action: 'Diet Plan Assigned',
        target: `${member.name} (${member.id})`,
        details: member.dietPlanKey
      });
      return sendJson(res, 200, { success: true, member });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  // Payments History Ledger
  if (pathname === '/api/payments' && req.method === 'GET') {
    if (!requirePermission(res, tenantAuth, ['viewDashboardRevenue', 'viewDailyReports', 'collectFees', 'manageExpenses'])) return;
    return sendJson(res, 200, getStoredPayments(gymId));
  }

  // Walk-In Enquiries CRM CRUD
  if (pathname === '/api/enquiries' && req.method === 'GET') {
    if (!requirePermission(res, tenantAuth, ['manageEnquiries', 'viewMembers'])) return;
    return sendJson(res, 200, getStoredEnquiries(gymId));
  }

  if (pathname === '/api/enquiries' && req.method === 'POST') {
    if (!requirePermission(res, tenantAuth, 'manageEnquiries')) return;
    try {
      const payload = await readJsonBody(req);
      if (!payload.name || !payload.phone) {
        return sendJson(res, 400, { success: false, error: 'Visitor ka naam aur phone number zaroori hai.' });
      }
      const enquiries = getStoredEnquiries(gymId);
      const item = {
        id: payload.id || 'enq-' + Date.now(),
        name: String(payload.name).trim(),
        phone: String(payload.phone).replace(/\D/g, ''),
        goal: payload.goal || 'General Fitness',
        quotedPlan: payload.quotedPlan || '3 Months Strength',
        followUpDate: payload.followUpDate || getTodayStrIST(),
        status: payload.status || 'New',
        notes: payload.notes ? String(payload.notes).trim() : '',
        createdAt: getTodayStrIST()
      };
      enquiries.unshift(item);
      saveStoredEnquiries(gymId, enquiries);
      return sendJson(res, 200, { success: true, enquiry: item });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/enquiries/update' && req.method === 'POST') {
    if (!requirePermission(res, tenantAuth, 'manageEnquiries')) return;
    try {
      const { id, status, followUpDate, notes } = await readJsonBody(req);
      const enquiries = getStoredEnquiries(gymId);
      const item = enquiries.find(e => e.id === id);
      if (!item) return sendJson(res, 404, { success: false, error: 'Enquiry nahi mili' });
      if (status) item.status = status;
      if (followUpDate) item.followUpDate = followUpDate;
      if (notes !== undefined) item.notes = notes;
      saveStoredEnquiries(gymId, enquiries);
      return sendJson(res, 200, { success: true, enquiry: item });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/enquiries/delete' && req.method === 'POST') {
    if (!requirePermission(res, tenantAuth, 'manageEnquiries')) return;
    try {
      const { id } = await readJsonBody(req);
      const updated = getStoredEnquiries(gymId).filter(e => e.id !== id);
      saveStoredEnquiries(gymId, updated);
      return sendJson(res, 200, { success: true });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/members/clear' && req.method === 'POST') {
    if (!requirePermission(res, tenantAuth, 'deleteMembers')) return;
    saveStoredMembers(gymId, []);
    saveStoredAttendance(gymId, []);
    broadcastToClients(gymId, { type: 'DATABASE_CLEARED', timestamp: new Date().toISOString() });
    return sendJson(res, 200, { success: true, message: 'All gym members cleared' });
  }

  if (pathname === '/api/members/delete' && req.method === 'POST') {
    if (!requirePermission(res, tenantAuth, 'deleteMembers')) return;
    try {
      const { memberId } = await readJsonBody(req);
      if (!memberId) return sendJson(res, 400, { success: false, error: 'memberId required' });
      const members = getStoredMembers(gymId);
      const targetMember = members.find(m => m.id === memberId);
      const updated = members.filter(m => m.id !== memberId);
      saveStoredMembers(gymId, updated);
      recordAuditLog(gymId, tenantAuth, {
        action: 'Member Deleted',
        target: `${targetMember ? targetMember.name : memberId} (${memberId})`
      });
      broadcastToClients(gymId, { type: 'MEMBER_DELETED', data: { memberId }, timestamp: new Date().toISOString() });
      return sendJson(res, 200, { success: true, message: 'Member deleted successfully' });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/settings' && req.method === 'POST') {
    if (!requirePermission(res, tenantAuth, 'manageSettings')) return;
    try {
      const payload = await readJsonBody(req);
      const current = getStoredSettings(gymId);
      const updated = { ...current, ...payload };
      saveStoredSettings(gymId, updated);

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

  if (pathname === '/api/attendance' && req.method === 'GET') {
    return sendJson(res, 200, getStoredAttendance(gymId));
  }

  if (pathname === '/api/attendance/clear-floor' && req.method === 'POST') {
    if (!requirePermission(res, tenantAuth, 'manageAttendance')) return;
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
    if (!requirePermission(res, tenantAuth, 'manageSettings')) return;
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
    if (!requirePermission(res, tenantAuth, ['addEditMembers', 'collectFees', 'manageEnquiries', 'manageSettings'])) return;
    try {
      const summary = await processDailyWhatsAppReminders(gymId, true);
      return sendJson(res, 200, summary);
    } catch (err) {
      return sendJson(res, 500, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/whatsapp/send-single' && req.method === 'POST') {
    if (!requirePermission(res, tenantAuth, ['addEditMembers', 'collectFees', 'manageEnquiries'])) return;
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
      const daysRemaining = Math.ceil((new Date(member.expiryDate) - new Date(todayStr)) / (1000 * 60 * 60 * 24));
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
    if (!requirePermission(res, tenantAuth, ['addEditMembers', 'collectFees', 'manageEnquiries', 'manageDietPlans'])) return;
    try {
      const { phone, message, title } = await readJsonBody(req);
      const settings = getStoredSettings(gymId);
      const wa = settings.whatsapp || {};
      if (!phone || !message) return sendJson(res, 400, { success: false, error: 'Phone number aur message required hain.' });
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
    if (!requirePermission(res, tenantAuth, ['manageExpenses', 'viewDailyReports'])) return;
    return sendJson(res, 200, getStoredExpenses(gymId));
  }

  if (pathname === '/api/expenses' && req.method === 'POST') {
    if (!requirePermission(res, tenantAuth, 'manageExpenses')) return;
    try {
      const expense = await readJsonBody(req);
      expense.createdBy = expense.createdBy || tenantAuth.actorName || 'Owner';
      if (!expense.id) expense.id = 'exp-' + Date.now();
      if (!expense.date) expense.date = getTodayStrIST();
      const expenses = getStoredExpenses(gymId);
      expenses.unshift(expense);
      saveStoredExpenses(gymId, expenses);
      recordAuditLog(gymId, tenantAuth, {
        action: 'Expense Added',
        target: expense.title || 'Expense',
        amount: parseFloat(expense.amount) || 0,
        details: expense.category || 'Other'
      });
      broadcastToClients(gymId, { type: 'EXPENSE_ADDED', data: expense });
      return sendJson(res, 200, { success: true, expense });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/expenses/delete' && req.method === 'POST') {
    if (!requirePermission(res, tenantAuth, 'manageExpenses')) return;
    try {
      const { expenseId } = await readJsonBody(req);
      const existingExp = getStoredExpenses(gymId).find(e => e.id === expenseId);
      const updated = getStoredExpenses(gymId).filter(e => e.id !== expenseId);
      saveStoredExpenses(gymId, updated);
      recordAuditLog(gymId, tenantAuth, {
        action: 'Expense Deleted',
        target: existingExp ? existingExp.title : expenseId,
        amount: existingExp ? (parseFloat(existingExp.amount) || 0) : null
      });
      broadcastToClients(gymId, { type: 'EXPENSE_DELETED', data: { expenseId } });
      return sendJson(res, 200, { success: true, message: 'Expense deleted successfully' });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  if (pathname === '/api/expenses/bulk-import' && req.method === 'POST') {
    if (!requirePermission(res, tenantAuth, 'manageExpenses')) return;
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
      saveStoredExpenses(gymId, [...validExpenses, ...expenses]);
      broadcastToClients(gymId, { type: 'EXPENSES_BULK_IMPORTED', data: { count: validExpenses.length, totalAmount } });
      return sendJson(res, 200, { success: true, count: validExpenses.length, totalAmount, expenses: validExpenses });
    } catch (err) {
      return sendJson(res, 400, { success: false, error: err.message });
    }
  }

  // ------------------------------------------
  // D. STATIC FILE SERVING & CLEAN SAAS ROUTES
  // ------------------------------------------
  let safePath = path.posix.normalize(String(pathname || '/').replace(/\\/g, '/')).replace(/^(\.\.\/)+/, '');
  if (safePath === '/') {
    safePath = '/index.html';
  } else if (safePath === '/login' || safePath === '/signin') {
    safePath = '/login.html';
  } else if (safePath === '/crm' || safePath === '/app') {
    safePath = '/crm.html';
  } else if (safePath === '/admin' || safePath === '/superadmin') {
    safePath = '/admin.html';
  } else if (safePath === '/punch') {
    safePath = '/punch.html';
  } else if (safePath === '/member') {
    safePath = '/member.html';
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
      const headers = { 'Content-Type': contentType };
      if (ext === '.html' || safePath === '/sw.js' || safePath === '/manifest.json') {
        headers['Cache-Control'] = 'no-cache, no-store, must-revalidate';
      } else if (ext === '.css' || ext === '.js') {
        headers['Cache-Control'] = 'no-cache';
      }
      res.writeHead(200, headers);
      res.end(content, 'utf-8');
    }
  });
});

async function startGymDeskServer() {
  const mongoUri = process.env.MONGODB_URI || process.env.MONGO_URL || '';
  let hydrateResult = { hydrated: false, emptyDb: false };
  if (mongoUri) {
    const conn = await mongoStore.connect(mongoUri);
    if (conn.connected) {
      hydrateResult = await mongoStore.hydrateToLocalFiles({
        saasConfigFile: SAAS_CONFIG_FILE,
        saasTenantsFile: SAAS_TENANTS_FILE,
        saasLeadsFile: SAAS_LEADS_FILE,
        saasResetTokensFile: SAAS_RESET_TOKENS_FILE,
        tenantsDataDir: TENANTS_DATA_DIR
      });
    }
  }

  bootstrapSaasDatabase();

  if (mongoStore.connected && hydrateResult.emptyDb) {
    await mongoStore.pushAllLocalToMongo({
      config: getSaasConfig(),
      tenants: getTenants(),
      leads: getLeads(),
      getTenantFilesFn: (id) => ({
        settings: getStoredSettings(id),
        members: getStoredMembers(id),
        attendance: getStoredAttendance(id),
        expenses: getStoredExpenses(id),
        payments: getStoredPayments(id),
        enquiries: getStoredEnquiries(id),
        staff: getStoredStaff(id),
        auditLogs: getStoredAuditLogs(id)
      })
    });
  }

  server.listen(PORT, '0.0.0.0', () => {
    const localIp = getLocalIpAddress();
    const dbStatus = mongoStore.connected
      ? `MongoDB Atlas/Compass ("${mongoStore.dbName}")`
      : `Local JSON (${DATA_DIR})`;
    console.log('\n======================================================');
    console.log(' 🚀 GYMDESK SAAS - MULTI-TENANT GYM CRM PLATFORM');
    console.log('======================================================');
    console.log(` 🌐 SaaS Landing Page:  http://localhost:${PORT}/`);
    console.log(` 💻 Owner CRM Portal:   http://localhost:${PORT}/crm.html`);
    console.log(` 👑 SuperAdmin Panel:   http://localhost:${PORT}/admin.html`);
    console.log(` 📱 Member Punch Desk:  http://${localIp}:${PORT}/punch.html`);
    console.log(` 💾 Storage Engine:     ${dbStatus}`);
    console.log('======================================================\n');
  });
}

startGymDeskServer().catch(err => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});

module.exports = server;
