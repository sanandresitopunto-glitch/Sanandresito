'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const mongoose = require('mongoose');

// Load .env if present
try {
  const envPath = path.join(__dirname, '..', '.env');
  if (fs.existsSync(envPath)) {
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([\w.-]+)\s*=\s*(.*)?\s*$/);
      if (m && !process.env[m[1]]) {
        process.env[m[1]] = (m[2] || '').trim().replace(/^["']|["']$/g, '');
      }
    }
  }
} catch (_) {}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(String(password), salt, 64).toString('hex')}`;
}

function buildCleanInitialState({
  storeName = process.env.STORE_NAME || 'Mi Joyería',
  adminName = process.env.ADMIN_NAME || 'Super Administrador',
  adminEmail = process.env.ADMIN_EMAIL || 'admin@mijoyeria.com',
  adminPassword = process.env.ADMIN_PASSWORD || 'Admin1234!'
} = {}) {
  const dataPath = path.join(__dirname, '..', 'public', 'js', 'data.js');
  const src = fs.readFileSync(dataPath, 'utf8');
  const ctx = vm.createContext({});
  vm.runInContext(`${src}\nglobalThis.INITIAL_DATA = INITIAL_DATA;`, ctx);
  const state = JSON.parse(JSON.stringify(ctx.INITIAL_DATA));

  state.store.name = storeName;
  state.store.legalName = storeName;
  state.store.branding = {
    ...(state.store.branding || {}),
    appName: storeName.toUpperCase(),
    appBadge: 'POS'
  };
  state.users = [
    {
      id: 'USR-001',
      name: adminName,
      email: adminEmail.toLowerCase(),
      role: 'Super Admin',
      status: 'Active',
      passwordHash: hashPassword(adminPassword),
      customPermissions: ['*']
    }
  ];
  state.approvalRequests = [];
  state.accountInitialBalances = {};
  state.updatedAt = new Date().toISOString();
  return state;
}

async function main() {
  const force = process.argv.includes('--force');
  const localOnly = process.argv.includes('--local-only');
  const state = buildCleanInitialState();

  const dbJsonPath = path.join(__dirname, '..', 'db.json');
  if (localOnly || !process.env.MONGO_URI) {
    if (fs.existsSync(dbJsonPath) && !force) {
      console.log('[init-client-db] db.json ya existe (usa --force para sobrescribir).');
    } else {
      fs.writeFileSync(dbJsonPath, JSON.stringify(state, null, 2), 'utf8');
      console.log(`[init-client-db] db.json limpio creado para "${state.store.name}" (${state.users[0].email}).`);
    }
    if (!process.env.MONGO_URI) {
      console.log('[init-client-db] MONGO_URI no está definida en .env; solo se inicializó db.json local.');
      return;
    }
  }

  await mongoose.connect(process.env.MONGO_URI, { serverSelectionTimeoutMS: 10000 });
  const DataSchema = new mongoose.Schema({
    key: { type: String, default: 'main_store', unique: true },
    content: mongoose.Schema.Types.Mixed
  }, { timestamps: true, minimize: false });
  const DataModel = mongoose.models.NexusData || mongoose.model('NexusData', DataSchema);

  const existing = await DataModel.findOne({ key: 'main_store' }).lean();
  if (existing && !force) {
    console.log('[init-client-db] La base de datos MongoDB ya tiene un documento main_store (usa --force si realmente deseas reiniciarla).');
    await mongoose.disconnect();
    return;
  }

  await DataModel.findOneAndUpdate(
    { key: 'main_store' },
    { $set: { key: 'main_store', content: state } },
    { upsert: true }
  );
  console.log(`[init-client-db] MongoDB inicializado correctamente para "${state.store.name}".`);
  console.log(`Super Admin inicial: ${state.users[0].email} (cambia la contraseña apenas ingreses).`);
  await mongoose.disconnect();
}

if (require.main === module) {
  main().catch(err => {
    console.error('[init-client-db] Error:', err.message);
    process.exit(1);
  });
}

module.exports = { buildCleanInitialState };
