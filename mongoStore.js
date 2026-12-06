// GymDesk - Cloud MongoDB Persistence Layer (Atlas & Local Compass Compatible)
// Hydrates local JSON cache on boot when MONGODB_URI is set, and write-through syncs every change.

const fs = require('fs');
const path = require('path');

let MongoClient = null;
try {
  ({ MongoClient } = require('mongodb'));
} catch (e) {
  MongoClient = null;
}

class MongoStore {
  constructor() {
    this.client = null;
    this.db = null;
    this.connected = false;
    this.dbName = 'gymdesk';
    this.lastError = null;
    this.writeQueue = Promise.resolve();
  }

  enqueue(label, fn) {
    if (!this.connected || !this.db) return;
    this.writeQueue = this.writeQueue
      .then(() => fn())
      .catch(err => {
        this.lastError = `${label}: ${err.message}`;
        console.error(`[MongoStore] Sync error (${label}):`, err.message);
      });
  }

  resolveDbName(uri) {
    try {
      const cleaned = uri.replace(/^mongodb(\+srv)?:\/\//i, 'http://');
      const u = new URL(cleaned);
      const pathname = (u.pathname || '').replace(/^\//, '').trim();
      if (pathname) return pathname;
    } catch (e) {}
    return process.env.MONGODB_DB_NAME || 'gymdesk';
  }

  async connect(uri) {
    if (!uri) {
      return { enabled: false, connected: false, reason: 'No MONGODB_URI configured' };
    }
    if (!MongoClient) {
      this.lastError = 'mongodb npm package not installed';
      return { enabled: true, connected: false, reason: this.lastError };
    }

    try {
      this.dbName = this.resolveDbName(uri);
      const opts = {
        serverSelectionTimeoutMS: 12000,
        connectTimeoutMS: 12000
      };
      this.client = new MongoClient(uri, opts);
      try {
        await this.client.connect();
      } catch (firstErr) {
        if (/querySrv/i.test(firstErr.message) && /^mongodb\+srv:\/\//i.test(uri)) {
          try { await this.client.close(); } catch (e) {}
          const dns = require('dns');
          dns.setServers(['8.8.8.8', '1.1.1.1']);
          this.client = new MongoClient(uri, opts);
          await this.client.connect();
        } else {
          throw firstErr;
        }
      }
      this.db = this.client.db(this.dbName);
      await this.db.command({ ping: 1 });
      this.connected = true;
      this.lastError = null;
      console.log(` ✅ MongoDB Connected! Database: "${this.dbName}"`);
      return { enabled: true, connected: true, dbName: this.dbName };
    } catch (err) {
      this.connected = false;
      this.lastError = err.message;
      console.error(` ⚠️ MongoDB connection failed (${err.message}). Falling back to local JSON storage.`);
      return { enabled: true, connected: false, reason: err.message };
    }
  }

  // Pull existing SaaS + Tenant docs from MongoDB -> write into local JSON cache before server boot
  async hydrateToLocalFiles({ saasConfigFile, saasTenantsFile, saasLeadsFile, saasResetTokensFile, tenantsDataDir }) {
    if (!this.connected || !this.db) return { hydrated: false };

    const cfgDoc = await this.db.collection('saas_config').findOne({ _id: 'global' });
    const tenantDocs = await this.db.collection('tenants').find({}).toArray();

    // Brand-new empty MongoDB -> wait for bootstrapSaasDatabase() then seedAllFromLocalFiles()
    if (!cfgDoc && tenantDocs.length === 0) {
      return { hydrated: false, emptyDb: true };
    }

    if (cfgDoc) {
      const { _id, ...cfg } = cfgDoc;
      fs.writeFileSync(saasConfigFile, JSON.stringify(cfg, null, 2), 'utf8');
    }

    const tenants = tenantDocs.map(({ _id, ...t }) => t);
    fs.writeFileSync(saasTenantsFile, JSON.stringify(tenants, null, 2), 'utf8');

    const leadDocs = await this.db.collection('leads').find({}).toArray();
    leadDocs.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    fs.writeFileSync(saasLeadsFile, JSON.stringify(leadDocs.map(({ _id, ...l }) => l), null, 2), 'utf8');

    const tokenDocs = await this.db.collection('reset_tokens').find({}).toArray();
    fs.writeFileSync(saasResetTokensFile, JSON.stringify(tokenDocs.map(({ _id, ...tk }) => tk), null, 2), 'utf8');

    // Hydrate tenant settings
    const settingsDocs = await this.db.collection('tenant_settings').find({}).toArray();
    const settingsByGym = new Map();
    settingsDocs.forEach(({ _id, ...s }) => settingsByGym.set(s.gymId || String(_id), s));

    // Hydrate tenant array collections grouped by gymId
    const arrayCollections = [
      { col: 'members', file: 'members.json' },
      { col: 'attendance', file: 'attendance.json' },
      { col: 'expenses', file: 'expenses.json' },
      { col: 'payments', file: 'payments.json' },
      { col: 'enquiries', file: 'enquiries.json' }
    ];

    const grouped = {};
    for (const ac of arrayCollections) {
      grouped[ac.col] = new Map();
      const docs = await this.db.collection(ac.col).find({}).sort({ _order: 1 }).toArray();
      docs.forEach(({ _id, gymId, _order, ...item }) => {
        if (!gymId) return;
        if (!grouped[ac.col].has(gymId)) grouped[ac.col].set(gymId, []);
        grouped[ac.col].get(gymId).push(item);
      });
    }

    tenants.forEach(t => {
      const gDir = path.join(tenantsDataDir, t.gymId);
      if (!fs.existsSync(gDir)) fs.mkdirSync(gDir, { recursive: true });

      const s = settingsByGym.get(t.gymId);
      if (s) {
        fs.writeFileSync(path.join(gDir, 'settings.json'), JSON.stringify(s, null, 2), 'utf8');
      }

      arrayCollections.forEach(ac => {
        const items = grouped[ac.col].get(t.gymId);
        if (items) {
          fs.writeFileSync(path.join(gDir, ac.file), JSON.stringify(items, null, 2), 'utf8');
        }
      });
    });

    console.log(` ☁️ Hydrated ${tenants.length} gym workspaces from MongoDB "${this.dbName}".`);
    return { hydrated: true, emptyDb: false, tenantCount: tenants.length };
  }

  // Push local bootstrapped JSON data into brand-new MongoDB cluster
  async pushAllLocalToMongo({ config, tenants, leads, getTenantFilesFn }) {
    if (!this.connected || !this.db) return;
    await this.syncSaasConfig(config);
    await this.syncTenants(tenants);
    await this.syncLeads(leads);
    for (const t of tenants) {
      const ws = getTenantFilesFn(t.gymId);
      if (ws.settings) await this.syncTenantSettings(t.gymId, ws.settings);
      if (ws.members) await this.syncTenantArray('members', t.gymId, ws.members);
      if (ws.attendance) await this.syncTenantArray('attendance', t.gymId, ws.attendance);
      if (ws.expenses) await this.syncTenantArray('expenses', t.gymId, ws.expenses);
      if (ws.payments) await this.syncTenantArray('payments', t.gymId, ws.payments);
      if (ws.enquiries) await this.syncTenantArray('enquiries', t.gymId, ws.enquiries);
    }
    console.log(` 🚀 Seeded initial ${tenants.length} gym workspaces into MongoDB "${this.dbName}".`);
  }

  async syncSaasConfig(cfg) {
    if (!this.connected || !this.db || !cfg) return;
    await this.db.collection('saas_config').replaceOne(
      { _id: 'global' },
      { _id: 'global', ...cfg },
      { upsert: true }
    );
  }

  async syncTenants(tenants) {
    if (!this.connected || !this.db) return;
    const col = this.db.collection('tenants');
    await col.deleteMany({});
    if (Array.isArray(tenants) && tenants.length > 0) {
      await col.insertMany(tenants.map(t => ({ _id: t.gymId, ...t })));
    }
  }

  async syncLeads(leads) {
    if (!this.connected || !this.db) return;
    const col = this.db.collection('leads');
    await col.deleteMany({});
    if (Array.isArray(leads) && leads.length > 0) {
      await col.insertMany(leads.map((l, idx) => ({ _id: `${l.id || 'lead'}::${idx}`, ...l })));
    }
  }

  async syncResetTokens(tokens) {
    if (!this.connected || !this.db) return;
    const col = this.db.collection('reset_tokens');
    await col.deleteMany({});
    if (Array.isArray(tokens) && tokens.length > 0) {
      await col.insertMany(tokens.map((tk, idx) => ({ _id: `${tk.email}_${tk.role}_${idx}`, ...tk })));
    }
  }

  async syncTenantSettings(gymId, settings) {
    if (!this.connected || !this.db || !settings) return;
    await this.db.collection('tenant_settings').replaceOne(
      { _id: gymId },
      { _id: gymId, gymId, ...settings },
      { upsert: true }
    );
  }

  async syncTenantArray(collectionName, gymId, items) {
    if (!this.connected || !this.db) return;
    const col = this.db.collection(collectionName);
    await col.deleteMany({ gymId });
    if (Array.isArray(items) && items.length > 0) {
      const docs = items.map((item, idx) => ({
        _id: `${gymId}::${item.id || 'item'}::${idx}`,
        gymId,
        _order: idx,
        ...item
      }));
      await col.insertMany(docs);
    }
  }

  async deleteTenantWorkspace(gymId) {
    if (!this.connected || !this.db) return;
    await this.db.collection('tenants').deleteOne({ gymId });
    await this.db.collection('tenant_settings').deleteOne({ _id: gymId });
    for (const col of ['members', 'attendance', 'expenses', 'payments', 'enquiries']) {
      await this.db.collection(col).deleteMany({ gymId });
    }
  }
}

module.exports = new MongoStore();
