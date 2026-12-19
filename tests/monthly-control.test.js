'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const MonthlyControl = require('../js/monthly-control.js');

test('buildMonthlyControlWorkbook separates general (g) and extras (u.), reconstructs initial stock, and ignores reversed records', () => {
  const data = {
    categories: [
      { id: 'oro18k', name: 'Oro 18K' },
      { id: 'manillas', name: 'Manillas', type: 'extras', isExtra: true, measureType: 'Unidades' }
    ],
    products: [
      { id: 'P1', sku: '101', name: 'Cadena Oro', category: 'oro18k', measureType: 'Pesaje', weightUnit: 'g', cost: 300000, stock: 12.5, status: 'active' },
      { id: 'P2', sku: '102', name: 'Anillo Pieza', category: 'oro18k', measureType: 'Unidades', weightUnit: 'u.', pieceWeight: 2, cost: 280000, stock: 3, status: 'active' },
      { id: 'E1', sku: '201', name: 'Manilla Roja', category: 'manillas', measureType: 'Unidades', isExtra: true, cost: 15000, stock: 8, status: 'active' },
      { id: 'P0', sku: '999', name: 'Sin Movimiento Ni Stock', category: 'oro18k', measureType: 'Pesaje', weightUnit: 'g', cost: 100000, stock: 0, status: 'out_of_stock' }
    ],
    purchases: [
      // October week 1 purchase for P1 (+5g)
      { id: 'OC-1', productId: 'P1', productSku: '101', supplier: 'Prov A', quantity: 5, totalGrams: 5, total: 1500000, date: '2026-10-03', status: 'Recibido', paymentMethod: 'Efectivo' },
      // October week 2 purchase for E1 (+10u)
      { id: 'OC-2', productId: 'E1', productSku: '201', supplier: 'Prov B', quantity: 10, totalGrams: 0, total: 150000, date: '2026-10-10', status: 'Recibido', paymentMethod: 'Transferencia' },
      // November purchase for P1 (+3g) -> must be subtracted when reconstructing Oct 1st initial stock
      { id: 'OC-3', productId: 'P1', productSku: '101', supplier: 'Prov A', quantity: 3, totalGrams: 3, total: 900000, date: '2026-11-02', status: 'Recibido', paymentMethod: 'Efectivo' },
      // Reversed purchase -> must be ignored
      { id: 'OC-4', productId: 'P1', productSku: '101', supplier: 'Prov A', quantity: 99, totalGrams: 99, total: 9900000, date: '2026-10-05', status: 'Reversada', paymentMethod: 'Efectivo' }
    ],
    recentTransactions: [
      // October week 2 sale for P1 (-2.5g) and P2 (-2g = 1 unit)
      {
        id: 'TX-1', date: '12/10/2026', customer: 'Ana', status: 'completed', paymentMethod: 'Efectivo', total: 2000000,
        items: [
          { id: 'P1', sku: '101', qty: 2.5, measureType: 'Pesaje', unit: 'g' },
          { id: 'P2', sku: '102', qty: 2, measureType: 'Unidades', pieceWeight: 2, unit: 'g' }
        ]
      },
      // October week 4 sale for E1 (-4u)
      {
        id: 'TX-2', date: '25/10/2026', customer: 'Luis', status: 'completed', paymentMethod: 'Tarjeta', total: 120000,
        items: [{ id: 'E1', sku: '201', qty: 4, measureType: 'Unidades', unit: 'u.' }]
      },
      // November sale for P1 (-1g) -> must be added back when reconstructing Oct 1st initial stock
      {
        id: 'TX-3', date: '05/11/2026', customer: 'Marta', status: 'completed', paymentMethod: 'Efectivo', total: 450000,
        items: [{ id: 'P1', sku: '101', qty: 1, measureType: 'Pesaje', unit: 'g' }]
      },
      // Reversed sale -> must be ignored
      {
        id: 'TX-4', date: '14/10/2026', customer: 'Pedro', status: 'Reversada', paymentMethod: 'Efectivo', total: 500000,
        items: [{ id: 'P1', sku: '101', qty: 50, measureType: 'Pesaje', unit: 'g' }]
      }
    ]
  };

  const res = MonthlyControl.buildMonthlyControlWorkbook(data, { year: 2026, monthIndex: 9 }); // October (0-indexed 9)

  assert.equal(res.filename, 'Control_Mensual_Octubre_2026_CharlesJoyas');
  assert.equal(res.generalRows, 2); // P1 & P2 (P0 excluded)
  assert.equal(res.extrasRows, 1);  // E1

  const p1 = res.generalModel.rows.find(r => r.id === 'P1');
  // P1 current=12.5; purchasesSinceOct1 = 5+3 = 8; salesSinceOct1 = 2.5+1 = 3.5 -> Oct1 initial = 12.5 - 8 + 3.5 = 8.0
  assert.equal(p1.initialQty, 8);
  assert.equal(p1.unitCost, 300000);

  const p2 = res.generalModel.rows.find(r => r.id === 'P2');
  // P2 current=3*2=6g; purchasesSinceOct1=0; salesSinceOct1=2g -> Oct1 initial = 8g
  assert.equal(p2.initialQty, 8);

  const e1 = res.extrasModel.rows.find(r => r.id === 'E1');
  // E1 current=8u; purchasesSinceOct1=10u; salesSinceOct1=4u -> Oct1 initial = 8 - 10 + 4 = 2u
  assert.equal(e1.initialQty, 2);

  // Weekly buckets check
  assert.equal(res.generalModel.weeks[0].purchases.length, 1); // OC-1 on Oct 3
  assert.equal(res.generalModel.weeks[1].sales.length, 1);     // TX-1 on Oct 12
  assert.equal(res.extrasModel.weeks[1].purchases.length, 1);  // OC-2 on Oct 10
  assert.equal(res.extrasModel.weeks[3].sales.length, 1);      // TX-2 on Oct 25

  // XML structure checks
  assert.ok(res.xml.includes('<Worksheet ss:Name="Control Inventario (g)">'));
  assert.ok(res.xml.includes('<Worksheet ss:Name="Control Extras (u)">'));
  assert.ok(res.xml.includes('ss:Formula="=SUM('));
  assert.ok(res.xml.includes('<FreezePanes/>'));
});

test('buildMonthlyControlWorkbook runs cleanly on db.json if present', () => {
  const dbPath = path.join(__dirname, '..', 'db.json');
  if (!fs.existsSync(dbPath)) return;
  const db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
  const res = MonthlyControl.buildMonthlyControlWorkbook(db, { year: 2026, monthIndex: 9 });
  assert.ok(res.generalRows > 0);
  assert.ok(res.xml.length > 5000);
});
