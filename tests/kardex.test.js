'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { browserHarness, product } = require('./helpers');

function createDomStubs(h, ids = {}) {
  const map = {};
  for (const [id, init] of Object.entries(ids)) {
    map[id] = {
      value: '',
      textContent: '',
      innerHTML: '',
      style: {},
      classList: { add() {}, remove() {}, contains: () => false },
      ...init
    };
  }
  const origGetById = h.context.document.getElementById;
  h.context.document.getElementById = id => map[id] || origGetById(id) || null;
  return map;
}

test('Kardex routing and permissions allow productos role and block cashier', () => {
  const h = browserHarness();
  assert.equal(h.app.findParentView('kardex'), 'inventory');

  // Super Admin
  assert.equal(h.app.hasPermission('inventory', 'kardex'), true);

  // Supervisor / Inventario with productos
  h.app.currentUser = { id: 'USR-3', role: 'Inventario', customPermissions: ['productos'] };
  assert.equal(h.app.hasPermission('inventory', 'kardex'), true);

  // Cashier without productos
  h.app.currentUser = h.app.data.users[1];
  assert.equal(h.app.hasPermission('inventory', 'kardex'), false);
});

test('Kardex timeline computes weighted average balance across purchases, reversals, and sales', () => {
  const h = browserHarness();
  const prod = product({
    id: 'PRD-K1',
    sku: '101',
    name: 'Cadena Tejido Lazo 18K',
    measureType: 'Pesaje',
    weightUnit: 'g',
    unit: 'g',
    stock: 15,
    cost: 445000,
    price: 580000
  });
  h.app.data.products = [prod];
  h.app.data.purchases = [
    {
      id: 'PO-1',
      productId: 'PRD-K1',
      productSku: '101',
      productName: prod.name,
      supplier: 'Fundición Oro',
      date: '2026-12-01',
      timestamp: Date.parse('2026-12-01T09:00:00Z'),
      quantity: 20,
      unitCost: 400000,
      total: 8000000,
      status: 'Completado'
    },
    {
      id: 'PO-2',
      productId: 'PRD-K1',
      productSku: '101',
      productName: prod.name,
      supplier: 'Fundición Oro',
      date: '2026-12-02',
      timestamp: Date.parse('2026-12-02T09:00:00Z'),
      quantity: 10,
      unitCost: 460000,
      total: 4600000,
      status: 'Reversada',
      reversedAt: '2026-12-02T17:00:00.000Z',
      reversalReason: 'Error de gramaje'
    }
  ];
  h.app.data.recentTransactions = [
    {
      id: 'VTA-1',
      date: '2026-12-03',
      timestamp: Date.parse('2026-12-03T11:00:00Z'),
      customer: 'Camila',
      paymentMethod: 'Efectivo',
      status: 'Completado',
      items: [
        { id: 'PRD-K1', sku: '101', name: prod.name, measureType: 'Pesaje', unit: 'g', qty: 5, price: 580000, total: 2900000, cogsTotal: 2000000 }
      ]
    },
    {
      id: 'VTA-2',
      date: '2026-12-04',
      timestamp: Date.parse('2026-12-04T10:00:00Z'),
      customer: 'Juan',
      paymentMethod: 'Efectivo',
      status: 'Reversada',
      revertedAt: '2026-12-04T16:00:00.000Z',
      reversalReason: 'Cambio de talla',
      items: [
        { id: 'PRD-K1', sku: '101', name: prod.name, measureType: 'Pesaje', unit: 'g', qty: 3, price: 580000, total: 1740000, cogsTotal: 1200000 }
      ]
    }
  ];

  const { events } = h.app.buildKardexTimeline(prod);
  assert.equal(events.length, 6);
  assert.deepEqual(
    JSON.parse(JSON.stringify(events.map(e => [e.kind, e.balanceQty]))),
    [
      ['in', 20],
      ['in', 30],
      ['purchase_reversal', 20],
      ['out', 15],
      ['out', 12],
      ['sale_reversal', 15]
    ]
  );
  // Gross margin on VTA-1: 2,900,000 - 2,000,000 = 900,000
  assert.equal(events[3].margin, 900000);
  // Final running balance matches product.stock (15 g)
  assert.equal(events[5].balanceQty, 15);
  assert.equal(events[5].balanceTotalValue, 6000000);
  assert.equal(events[5].balanceAvgCost, 400000);
});

test('Kardex handles opening stock, unit jewelry with pieceWeight, date range, and type filters', () => {
  const h = browserHarness();
  const ring = product({
    id: 'PRD-U1',
    sku: '202',
    name: 'Anillo Esmeralda',
    measureType: 'Unidades',
    weightUnit: 'u.',
    unit: 'u.',
    pieceWeight: 4,
    weight: 4,
    stock: 5,
    cost: 500000,
    price: 3000000
  });
  h.app.data.products = [ring];
  h.app.data.purchases = [
    {
      id: 'OC-1',
      productId: 'PRD-U1',
      productSku: '202',
      supplier: 'Taller',
      date: '2026-12-01',
      timestamp: Date.parse('2026-12-01T10:00:00Z'),
      measureType: 'Unidades',
      quantity: 4,
      totalGrams: 16,
      productGrams: 4,
      unitCost: 500000,
      total: 8000000,
      inventoryBefore: { stock: 2, cost: 450000 },
      status: 'Recibido'
    }
  ];
  h.app.data.recentTransactions = [
    {
      id: 'TX-1',
      isoDate: '2026-12-10',
      timestamp: Date.parse('2026-12-10T15:00:00Z'),
      customer: 'Cliente',
      paymentMethod: 'Efectivo',
      status: 'completed',
      items: [
        // Modern POS stores qty in grams (4 g = 1 u.) with unit: 'g'
        { id: 'PRD-U1', sku: '202', measureType: 'Unidades', unit: 'g', pieceWeight: 4, qty: 4, price: 750000, total: 3000000, cogsTotal: 2000000 }
      ]
    }
  ];

  const dom = createDomStubs(h, {
    'kardex-search-input': { value: '' },
    'kardex-product-select': { value: 'PRD-U1' },
    'kardex-type-filter': { value: 'all' },
    'kardex-date-from': { value: '2026-12-05' },
    'kardex-date-to': { value: '2026-12-15' },
    'kardex-product-meta': {},
    'kardex-kpi-stock': {},
    'kardex-kpi-stock-sub': {},
    'kardex-kpi-in': {},
    'kardex-kpi-in-sub': {},
    'kardex-kpi-out': {},
    'kardex-kpi-out-sub': {},
    'kardex-kpi-value': {},
    'kardex-kpi-value-sub': {},
    'kardex-kpi-margin': {},
    'kardex-kpi-margin-sub': {},
    'kardex-tbody': {}
  });

  h.app.populateKardexProductSelect = h.App.prototype.populateKardexProductSelect;
  h.app.renderKardexView = h.App.prototype.renderKardexView;
  h.app.renderKardexView(true);

  const report = h.app.getKardexReportData('PRD-U1');
  assert.ok(report.openingBalance);
  assert.equal(report.openingBalance.balanceQty, 6); // 2 initial + 4 purchased
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].qtyOut, 1); // 4 g / 4 g/u = 1 u.
  assert.equal(report.rows[0].balanceQty, 5);
  assert.equal(report.summary.marginTotal, 1000000);
  assert.match(dom['kardex-tbody'].innerHTML, /Saldo Anterior/);
  assert.match(dom['kardex-tbody'].innerHTML, /TX-1/);
  assert.match(dom['kardex-kpi-stock'].textContent, /5 u\./);

  // Filter only entries: no entries in 2026-12-05..2026-12-15
  dom['kardex-type-filter'].value = 'in';
  h.app.onKardexFilterChange();
  assert.match(dom['kardex-tbody'].innerHTML, /Sin movimientos registrados/);

  // Clear filters restores full history (initial + purchase + sale)
  h.app.clearKardexFilters();
  assert.equal(dom['kardex-type-filter'].value, 'all');
  assert.equal(dom['kardex-date-from'].value, '');
  assert.equal(h.app.getKardexReportData('PRD-U1').rows.length, 3);
});

test('Kardex Excel export and print report generate valid outputs', () => {
  const h = browserHarness();
  const scrap = product({
    id: 'PRD-SCRAP',
    sku: 'CH-01',
    name: 'Oro Chatarra Italiano 18K',
    category: 'chatarra',
    categoryName: 'CHATARRA',
    materialForm: 'scrapGold',
    scrapOrigin: 'italiano',
    measureType: 'Pesaje',
    weightUnit: 'g',
    unit: 'g',
    stock: 2.345678,
    cost: 350000,
    price: 0
  });
  h.app.data.products = [scrap];
  h.app.data.categories.push({ id: 'chatarra', name: 'CHATARRA', type: 'general', inventoryScope: 'extra', measureType: 'Pesaje' });
  h.app.data.purchases = [
    {
      id: 'OC-CH-1',
      productId: 'PRD-SCRAP',
      productSku: 'CH-01',
      supplier: 'Cliente Oro',
      date: '2026-12-18',
      timestamp: Date.parse('2026-12-18T12:00:00Z'),
      quantity: 2.345678,
      unitCost: 350000,
      total: 820987,
      status: 'Recibido'
    }
  ];

  createDomStubs(h, {
    'kardex-product-select': { value: 'PRD-SCRAP' },
    'kardex-type-filter': { value: 'all' },
    'kardex-date-from': { value: '' },
    'kardex-date-to': { value: '' }
  });

  let downloadedXml = '';
  let downloadedName = '';
  h.app._downloadExcelWorkbook = (xml, name) => {
    downloadedXml = xml;
    downloadedName = name;
  };
  h.app.exportKardexExcel();
  assert.equal(downloadedName, 'Kardex_CH-01');
  assert.match(downloadedXml, /KARDEX DE INVENTARIO/);
  assert.match(downloadedXml, /2\.345678/);
  assert.match(downloadedXml, /OC-CH-1/);

  let printedHtml = '';
  let printed = false;
  const iframeStub = {
    style: {},
    contentWindow: {
      document: {
        open() {},
        write(html) { printedHtml = html; },
        close() {}
      },
      focus() {},
      print() { printed = true; }
    }
  };
  const origGetById = h.context.document.getElementById;
  h.context.document.getElementById = id => (id === 'kardex-print-iframe' ? iframeStub : origGetById(id));

  h.app.printKardexReport();
  assert.equal(printed, true);
  assert.match(printedHtml, /Oro Chatarra Italiano 18K/);
  assert.match(printedHtml, /OC-CH-1/);
});
