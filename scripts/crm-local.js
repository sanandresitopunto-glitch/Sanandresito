'use strict';
// Isolated local sandbox for CRM & WhatsApp AI. Never touches db.json or MongoDB.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const { finalizeState, coreValidation } = require('../lib/financial-validation');
const { DEFAULT_SETTINGS } = require('../lib/crm-service');

const root = path.resolve(__dirname, '..');

function demoSeed() {
  const context = vm.createContext({});
  vm.runInContext(fs.readFileSync(path.join(root, 'js/data.js'), 'utf8') + '\nglobalThis.seed=INITIAL_DATA;', context);
  const state = JSON.parse(JSON.stringify(context.seed));
  for (const key of Object.keys(state)) {
    if (Array.isArray(state[key]) && !['perfiles', 'paymentMethods', 'categories'].includes(key)) {
      state[key] = [];
    }
  }
  state.users = [
    { id: 'CRM-ADMIN', name: 'Admin CRM Local', email: 'local@example.test', role: 'Super Admin', status: 'Active', password: 'CrmLocal2026!' },
    { id: 'CRM-MGR', name: 'Gerente CRM Local', email: 'gerente@example.test', role: 'Gerente de Tienda Regional', status: 'Active', password: 'CrmLocal2026!' },
    { id: 'CRM-CASH', name: 'Cajera Local', email: 'cajera@example.test', role: 'Cajero', status: 'Active', password: 'CrmLocal2026!' }
  ];
  state.store = {
    ...state.store,
    name: 'CHARLES JOYAS · CRM SANDBOX',
    legalName: 'DATOS FICTICIOS DE PRUEBA',
    taxId: 'PRUEBA-CRM',
    phone: '323 491 3454',
    email: 'local@example.test',
    address: 'Carrera 53 # 47 - 21, Local 109',
    addressExtra: 'Entorno aislado sin MongoDB',
    cashier: 'Admin CRM Local',
    cashInBox: 2500000,
    shiftStatus: 'Abierto',
    branding: { ...state.store.branding, appName: 'CRM SANDBOX', appBadge: 'LOCAL', logoUrl: '' }
  };
  delete state.store.deepseekApiKey;
  state.cashShiftLog = {
    shiftId: 'CRM-LOCAL-SHIFT',
    status: 'Abierto',
    openingCash: 2500000,
    openingCard: 0,
    openedTimestamp: Date.now(),
    openedDate: new Date().toISOString().slice(0, 10),
    cashier: 'Admin CRM Local'
  };
  state.customers = [
    {
      id: 'CUST-CRM-01',
      docType: 'CC',
      document: '1020304050',
      name: 'Camila Restrepo',
      phone: '+57 300 555 0199',
      email: 'camila.prueba@example.test',
      address: 'Calle 10 # 43-12',
      creditLimit: 5000000,
      creditBalance: 850000,
      allowedPaymentMethods: ['Efectivo', 'Transferencia', 'Plan Separe', 'Pago Mixto']
    },
    {
      id: 'CUST-CRM-02',
      docType: 'CC',
      document: '1035998877',
      name: 'Andrés Mejía',
      phone: '3114445566',
      email: 'andres.prueba@example.test',
      address: 'Av. El Poblado # 15-20',
      creditLimit: 3000000,
      creditBalance: 0,
      allowedPaymentMethods: ['Efectivo', 'Tarjeta', 'Transferencia', 'Pago Mixto']
    }
  ];
  state.customerCredits = [
    {
      id: 'SEP-CRM-01',
      customer: 'Camila Restrepo',
      operationType: 'Plan Separe',
      concept: 'Anillo Solitario Oro 18K + Esmeralda',
      totalGranted: 1850000,
      currentBalance: 850000,
      dueDate: new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10),
      status: 'Plan Separe',
      date: new Date().toISOString().slice(0, 10)
    }
  ];
  state.products = [
    {
      id: 'PRD-CRM-01',
      sku: 'CAD-18K-001',
      name: 'Cadena Cartier Oro 18K Italiano',
      category: 'oro18k',
      categoryName: 'Oro 18K Italiano & Ley',
      measureType: 'Pesaje',
      unit: 'g',
      weightUnit: 'g',
      pieceWeight: 0,
      weight: 0,
      stock: 18.5,
      cost: 450000,
      price: 620000,
      status: 'active',
      minStock: 2
    },
    {
      id: 'PRD-CRM-02',
      sku: 'ANI-18K-002',
      name: 'Anillo Solitario Oro 18K + Esmeralda',
      category: 'oro18k',
      categoryName: 'Oro 18K Italiano & Ley',
      measureType: 'Pesaje',
      unit: 'g',
      weightUnit: 'g',
      pieceWeight: 0,
      weight: 0,
      stock: 4.2,
      cost: 470000,
      price: 650000,
      status: 'active',
      minStock: 1
    },
    {
      id: 'PRD-CRM-03',
      sku: 'PUL-925-003',
      name: 'Pulsera Tejido Chino Plata 925',
      category: 'plata925',
      categoryName: 'Plata 925 Fina',
      measureType: 'Pesaje',
      unit: 'g',
      weightUnit: 'g',
      pieceWeight: 0,
      weight: 0,
      stock: 35,
      cost: 28000,
      price: 42000,
      status: 'active',
      minStock: 5
    }
  ];
  coreValidation(state);
  finalizeState(state);
  state.updatedAt = new Date().toISOString();
  return state;
}

function crmSeed() {
  const now = Date.now();
  return {
    settings: { ...DEFAULT_SETTINGS, sandboxMode: true, botEnabled: true },
    conversations: [
      {
        id: 'CRM-DEMO-01',
        phone: '573005550199',
        contactName: 'Camila Restrepo',
        customerId: 'CUST-CRM-01',
        stage: 'separe',
        botEnabled: false,
        unreadCount: 1,
        tags: ['simulador', 'separe'],
        quotedItems: [],
        notes: 'Tiene Plan Separe activo. Interesada en abonar esta semana.',
        assignedTo: 'Admin CRM Local',
        channel: 'whatsapp',
        createdAt: now - 3600000,
        lastMessageAt: now - 120000,
        lastMessagePreview: 'Hola! Quiero confirmar cuánto me falta de mi Plan Separe.'
      },
      {
        id: 'CRM-DEMO-02',
        phone: '573114445566',
        contactName: 'Andrés Mejía',
        customerId: 'CUST-CRM-02',
        stage: 'cotizando',
        botEnabled: true,
        unreadCount: 0,
        tags: ['simulador', 'oro18k'],
        quotedItems: [
          { productId: 'PRD-CRM-01', sku: 'CAD-18K-001', name: 'Cadena Cartier Oro 18K Italiano', qty: 5, unitPrice: 620000, unitCount: null }
        ],
        notes: 'Busca cadena de ~5 gramos en oro 18K italiano.',
        assignedTo: '',
        channel: 'whatsapp',
        createdAt: now - 7200000,
        lastMessageAt: now - 600000,
        lastMessagePreview: 'Disponible Cadena Cartier Oro 18K Italiano...'
      }
    ],
    messages: [
      {
        id: 'MSG-DEMO-01',
        conversationId: 'CRM-DEMO-01',
        direction: 'inbound',
        senderType: 'customer',
        senderName: 'Camila Restrepo',
        text: 'Hola! Quiero confirmar cuánto me falta de mi Plan Separe.',
        timestamp: now - 120000,
        deliveryStatus: 'received',
        source: 'simulator'
      },
      {
        id: 'MSG-DEMO-02',
        conversationId: 'CRM-DEMO-02',
        direction: 'inbound',
        senderType: 'customer',
        senderName: 'Andrés Mejía',
        text: 'Buenas tardes, ¿tienen cadena cartier oro 18k disponible y a cómo el gramo?',
        timestamp: now - 620000,
        deliveryStatus: 'received',
        source: 'simulator'
      },
      {
        id: 'MSG-DEMO-03',
        conversationId: 'CRM-DEMO-02',
        direction: 'outbound',
        senderType: 'bot',
        senderName: 'Asesor Virtual Charles Joyas',
        model: 'nexus-crm-catalog-fallback',
        text: '¡Hola Andrés Mejía! Esto tenemos disponible relacionado con tu consulta:\n• Cadena Cartier Oro 18K Italiano — Disp: 18.5 g · $ 620.000 COP/g\n\n¿Deseas que te prepare una cotización exacta o reservar alguna pieza?',
        timestamp: now - 600000,
        deliveryStatus: 'simulated'
      }
    ]
  };
}

function localSessionSecret(directory) {
  const file = path.join(directory, 'session-secret.txt');
  try {
    fs.writeFileSync(file, crypto.randomBytes(48).toString('hex'), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const secret = fs.readFileSync(file, 'utf8').trim();
  if (!/^[a-f0-9]{96}$/.test(secret)) throw new Error('Secreto local inválido.');
  return secret;
}

function start() {
  if (process.env.VERCEL) throw new Error('El sandbox local no se inicia en producción.');
  const directory = path.join(root, 'scratch', 'crm-local');
  fs.mkdirSync(directory, { recursive: true });
  const dbFile = path.join(directory, 'demo-db.json');
  const crmFile = path.join(directory, 'demo-crm.json');
  if (!fs.existsSync(dbFile)) fs.writeFileSync(dbFile, JSON.stringify(demoSeed(), null, 2), { flag: 'wx' });
  if (!fs.existsSync(crmFile)) fs.writeFileSync(crmFile, JSON.stringify(crmSeed(), null, 2), { flag: 'wx' });

  process.env.NEXUS_LOCAL_ONLY = '1';
  process.env.NEXUS_DB_FILE = dbFile;
  process.env.NEXUS_CRM_FILE = crmFile;
  process.env.NEXUS_BACKUP_DIR = path.join(directory, 'backups');
  process.env.AUTH_SECRET = localSessionSecret(directory);

  const app = require('../server');
  return app.listen(43140, '127.0.0.1', () => {
    console.log('CRM Sandbox local: http://127.0.0.1:43140');
    console.log('Cuentas de prueba -> Super Admin: local@example.test | Gerente: gerente@example.test | Cajera: cajera@example.test | Clave: CrmLocal2026!');
  });
}

if (require.main === module) start();
module.exports = { demoSeed, crmSeed, start };
