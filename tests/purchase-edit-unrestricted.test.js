'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { browserHarness, memoryApi, connectOperations, clone } = require('./helpers');
const { executeOperation } = require('../lib/operations');
const { coreValidation, finalizeState } = require('../lib/financial-validation');
const I = require('../js/safety');
const L = require('../js/ledger');
const { publicState } = require('../lib/state-api');

function seed() {
  const s = browserHarness().seed;
  for (const k of [
    'products', 'purchases', 'recentTransactions', 'customerCredits',
    'supplierCredits', 'abonosVentas', 'abonosCompras', 'financialLedger',
    'accountAdjustments', 'expenses', 'cashShiftsHistory'
  ]) {
    s[k] = [];
  }
  s.categories.push(
    { id: 'esmeraldas', name: 'ESMERALDAS', type: 'gold', measureType: 'Unidades' },
    { id: 'fotograbados', name: 'FOTO GRABADOS', type: 'extras', isExtra: true, measureType: 'Unidades' }
  );
  s.suppliers = [
    { id: 'SUP-1', name: 'Proveedor Uno', creditBalance: 0 },
    { id: 'SUP-2', name: 'Proveedor Dos', creditBalance: 0 }
  ];
  s.customers = [
    { id: 'CUST-1', name: 'Cliente Test', creditBalance: 0, creditLimit: 5000000, allowedPaymentMethods: ['Efectivo'] }
  ];
  s.cashShiftLog = { shiftId: 'UNRES-1', status: 'Abierto', openingCash: 1000000, openedTimestamp: Date.now() };
  return s;
}

function receive(s, args) {
  const res = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'createPurchase',
    args: {
      supplier: 'Proveedor Uno',
      category: 'oro18k',
      sku: '1188',
      name: 'ANILLO SOLITARIO DAMA',
      measureType: 'Unidades',
      quantity: 1,
      pieceWeight: 2,
      unitCost: 250000,
      paid: false,
      reason: 'Compra inicial',
      ...args
    }
  }, s.users[0]);
  coreValidation(res.state, s);
  return finalizeState(res.state);
}

test('editPurchase updates product SKU across product, active purchases, and historical sales for safe future reversal', async () => {
  let s = receive(seed(), { sku: '1188' });
  const poId = s.purchases[0].id;
  // Sell 1 unit? Add second unit first so we can test historical sale item SKU sync + reversal
  s = receive(s, { sku: '1188', quantity: 1 });
  const tx = {
    id: 'SALE-SKU-1',
    shiftId: 'UNRES-1',
    status: 'completed',
    customer: 'Cliente Test',
    date: '03/12/2026',
    timestamp: Date.now(),
    subtotal: 700000,
    tax: 0,
    total: 700000,
    paymentMethod: 'Efectivo',
    items: [{
      id: s.products[0].id,
      sku: '1188',
      name: 'ANILLO SOLITARIO DAMA',
      qty: 2,
      quantity: 2,
      unit: 'g',
      measureType: 'Unidades',
      pieceWeight: 2,
      price: 350000,
      total: 700000
    }]
  };
  s.recentTransactions.push(tx);
  s.products[0].stock = 1;

  const before = clone(s);
  const edited = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'editPurchase',
    args: {
      purchaseId: poId,
      productSku: '1188-NEW',
      productName: 'ANILLO SOLITARIO ESMERALDA',
      reason: 'Cambio de código desde OC'
    }
  }, s.users[0]);
  coreValidation(edited.state, before);

  assert.equal(edited.state.products[0].sku, '1188-NEW');
  assert.equal(edited.state.purchases[0].productSku, '1188-NEW');
  assert.equal(edited.state.purchases[1].productSku, '1188-NEW');
  assert.equal(edited.state.recentTransactions[0].items[0].sku, '1188-NEW');
  assert.equal(edited.state.recentTransactions[0].items[0].originalSku, '1188');

  // Reversing the sale afterward must succeed cleanly
  const reversed = executeOperation(edited.state, {
    operationId: crypto.randomUUID(),
    type: 'reverseSale',
    args: { saleId: 'SALE-SKU-1', reason: 'Verificar reversión tras cambio de SKU' }
  }, s.users[0]);
  coreValidation(reversed.state, edited.state);
  assert.equal(reversed.state.products[0].stock, 2);
});

test('editPurchase rejects duplicate SKU already used by an active product', () => {
  let s = receive(seed(), { sku: '1188' });
  s = receive(s, { sku: '1189', name: 'Otra joya' });
  const po1 = s.purchases.find(p => p.productSku === '1188');
  assert.throws(() => executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'editPurchase',
    args: { purchaseId: po1.id, productSku: '1189', reason: 'Duplicado' }
  }, s.users[0]), /ya está en uso por el producto activo/);
});

test('editPurchase allows changing category between jewelry categories and Extra <-> Jewelry from purchase order', () => {
  // 1) Jewelry -> another Jewelry category (same-type)
  let s = receive(seed(), { sku: '1188', category: 'oro18k' });
  let before = clone(s);
  let res = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'editPurchase',
    args: { purchaseId: s.purchases[0].id, category: 'esmeraldas', reason: 'Mover a ESMERALDAS' }
  }, s.users[0]);
  coreValidation(res.state, before);
  assert.equal(res.state.products[0].category, 'esmeraldas');
  assert.equal(res.state.purchases[0].category, 'esmeraldas');
  assert.equal(res.state.purchases[0].categoryName, 'ESMERALDAS');
  assert.equal(I.productValue(res.state.products[0]), 500000);

  // 2) Jewelry -> Extra (FOTO GRABADOS)
  before = clone(res.state);
  res = executeOperation(res.state, {
    operationId: crypto.randomUUID(),
    type: 'editPurchase',
    args: { purchaseId: res.state.purchases[0].id, category: 'fotograbados', totalGrams: 0, reason: 'Pasar a Extra' }
  }, res.state.users[0]);
  coreValidation(res.state, before);
  assert.equal(res.state.products[0].category, 'fotograbados');
  assert.equal(res.state.products[0].isExtra, true);
  assert.equal(res.state.products[0].pieceWeight, 0);
  assert.equal(res.state.purchases[0].totalGrams, 0);
  assert.equal(I.productValue(res.state.products[0]), 500000);

  // 3) Extra -> Jewelry (ESMERALDAS with grams)
  before = clone(res.state);
  res = executeOperation(res.state, {
    operationId: crypto.randomUUID(),
    type: 'editPurchase',
    args: { purchaseId: res.state.purchases[0].id, category: 'esmeraldas', totalGrams: 2.5, reason: 'Devolver a ESMERALDAS' }
  }, res.state.users[0]);
  coreValidation(res.state, before);
  assert.equal(res.state.products[0].category, 'esmeraldas');
  assert.equal(res.state.products[0].isExtra, false);
  assert.equal(res.state.products[0].pieceWeight, 2.5);
  assert.equal(res.state.purchases[0].totalGrams, 2.5);
  assert.equal(res.state.purchases[0].total, 500000);
  assert.equal(I.productValue(res.state.products[0]), 500000);
});

test('editPurchase transfers pending debt cleanly when supplier is changed from purchase order', () => {
  const s = receive(seed(), { sku: '1188', paid: false });
  const before = clone(s);
  const res = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'editPurchase',
    args: {
      purchaseId: s.purchases[0].id,
      supplier: 'Proveedor Dos',
      reason: 'Cambio de proveedor en OC'
    }
  }, s.users[0]);
  coreValidation(res.state, before);
  assert.equal(res.state.purchases[0].supplier, 'Proveedor Dos');
  assert.equal(res.state.suppliers.find(x => x.name === 'Proveedor Uno').creditBalance, 0);
  assert.equal(res.state.suppliers.find(x => x.name === 'Proveedor Dos').creditBalance, 500000);
});

test('browser PO edit modal saves SKU, category, name, supplier, grams and cost together even when reason is left blank', async () => {
  const s = receive(seed(), { sku: '1188', category: 'oro18k' });
  const h = browserHarness();
  h.app.data = publicState(s);
  h.app.currentUser = h.app.data.users[0];
  h.app._lastServerUpdatedAt = s.updatedAt;
  const api = await connectOperations(h);
  const po = h.app.data.purchases[0];

  h.inputs({
    'edit-po-id': po.id,
    'edit-po-date': po.date,
    'edit-po-supplier': 'Proveedor Dos',
    'edit-po-product-name': 'ANILLO ESMERALDA CORREGIDO',
    'edit-po-product-sku': '1188-CORR',
    'edit-po-category': 'esmeraldas',
    'edit-po-qty': 1,
    'edit-po-grams': 2.5,
    'edit-po-unit-cost': 200000,
    'edit-po-total': 500000,
    'edit-po-paid': 0,
    'edit-po-reason': ''
  });

  await h.app.runMutation(() => h.app.saveEditedPurchaseOrder({ preventDefault() {} }));

  const updatedProd = api.state.products[0];
  const updatedPo = api.state.purchases[0];
  assert.equal(updatedProd.sku, '1188-CORR', JSON.stringify(h.app.events));
  assert.equal(updatedProd.name, 'ANILLO ESMERALDA CORREGIDO');
  assert.equal(updatedProd.category, 'esmeraldas');
  assert.equal(updatedProd.pieceWeight, 2.5);
  assert.equal(updatedPo.supplier, 'Proveedor Dos');
  assert.equal(updatedPo.category, 'esmeraldas');
  assert.equal(updatedPo.productSku, '1188-CORR');
});

test('browser PO form converting Extra -> Jewelry with grams recalculates unitCost accurately and preserves inventory value', async () => {
  const s = receive(seed(), {
    sku: '1187',
    category: 'fotograbados',
    measureType: 'Unidades',
    quantity: 1,
    pieceWeight: 0,
    unitCost: 350000
  });
  const h = browserHarness();
  h.app.data = publicState(s);
  h.app.currentUser = h.app.data.users[0];
  h.app._lastServerUpdatedAt = s.updatedAt;
  const api = await connectOperations(h);
  const po = h.app.data.purchases[0];

  h.inputs({
    'edit-po-id': po.id,
    'edit-po-date': po.date,
    'edit-po-supplier': po.supplier,
    'edit-po-product-name': 'ANILLO ESMERALDA 1187',
    'edit-po-product-sku': '1187',
    'edit-po-category': 'esmeraldas',
    'edit-po-qty': 1,
    'edit-po-grams': 0,
    'edit-po-unit-cost': 350000,
    'edit-po-total': 350000,
    'edit-po-paid': 0,
    'edit-po-reason': ''
  });

  h.app.onEditPOCategoryChange();
  h.context.document.getElementById('edit-po-grams').value = 1.63;
  h.app.onEditPOGramsChange();
  await h.app.runMutation(() => h.app.saveEditedPurchaseOrder({ preventDefault() {} }));

  const updatedProd = api.state.products[0];
  assert.equal(updatedProd.category, 'esmeraldas', JSON.stringify(h.app.events));
  assert.equal(updatedProd.isExtra, false);
  assert.equal(updatedProd.pieceWeight, 1.63);
  assert.equal(api.state.purchases[0].total, 350000);
  assert.ok(Math.abs(I.productValue(updatedProd) - 350000) < 0.05);
});

test('editPurchase changing supplier and refunding a partial payment credits the receipt original supplier accurately', () => {
  let s = receive(seed(), { sku: '1188', paid: true, method: 'Efectivo', targetAccount: 'Caja Mostrador (Efectivo)' });
  // Make a 2nd unpaid purchase for Proveedor Uno to verify balances cleanly; actually partial payment test:
  s = receive(seed(), { sku: '1188', paid: false, unitCost: 250000, quantity: 1 });
  const poId = s.purchases[0].id;
  const creditId = s.supplierCredits[0].id;
  s = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'supplierPayment',
    args: { creditId, purchaseId: poId, amount: 200000, method: 'Efectivo', targetAccount: 'Caja Mostrador (Efectivo)', reason: 'Abono inicial' }
  }, s.users[0]).state;
  const paymentId = s.abonosCompras[0].id;
  const before = clone(s);

  const res = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'editPurchase',
    args: {
      purchaseId: poId,
      supplier: 'Proveedor Dos',
      paidAmount: 100000,
      refundAllocations: [{ paymentId, amount: 100000 }],
      reason: 'Cambio de proveedor + devolución parcial'
    }
  }, s.users[0]);
  coreValidation(res.state, before);
  assert.equal(res.state.purchases[0].supplier, 'Proveedor Dos');
  assert.equal(res.state.suppliers.find(x => x.name === 'Proveedor Uno').creditBalance, 0);
  assert.equal(res.state.suppliers.find(x => x.name === 'Proveedor Dos').creditBalance, 400000);
});

test('adjustSupplierDebt zeroes orphan supplier credit (not in suppliers directory) and marks linked POs Ajustado', () => {
  const s = seed();
  s.purchases = [{
    id: 'OC-ORPHAN-1',
    supplier: 'Proveedor General',
    productId: 'PRD-1',
    productSku: '100',
    quantity: 1,
    unitCost: 414150,
    total: 414150,
    paidAmount: 0,
    status: 'Recibido',
    paymentStatus: 'Pendiente',
    date: '2026-12-01'
  }];
  s.supplierCredits = [{
    id: 'CP-009',
    supplier: 'Proveedor General',
    supplierId: '',
    totalOwed: 3414150,
    paidAmount: 3000000,
    pendingAmount: 414150,
    purchaseOrderIds: ['OC-ORPHAN-1'],
    status: 'Pendiente'
  }];
  const before = clone(s);
  const res = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'adjustSupplierDebt',
    args: { creditId: 'CP-009', pendingAmount: 0, reason: 'Limpiar Proveedor General' }
  }, s.users[0]);
  coreValidation(res.state, before);
  assert.equal(res.state.supplierCredits[0].pendingAmount, 0);
  assert.equal(res.state.supplierCredits[0].totalOwed, 3000000);
  assert.equal(res.state.supplierCredits[0].status, 'Ajustado');
  assert.equal(res.state.purchases[0].paymentStatus, 'Ajustado');
});

test('adjustSupplierDebt zeroes legacy credit with mismatched totalOwed cleanly and passes coreValidation', () => {
  const s = seed();
  s.suppliers[0].creditBalance = 500000;
  s.supplierCredits = [{
    id: 'CP-DRIFT',
    supplier: 'Proveedor Uno',
    supplierId: 'SUP-1',
    totalOwed: 200000, // mismatched legacy totalOwed (< paidAmount + pendingAmount)
    paidAmount: 300000,
    pendingAmount: 500000,
    status: 'Pendiente'
  }];
  const before = clone(s);
  const res = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'adjustSupplierDebt',
    args: { creditId: 'CP-DRIFT', pendingAmount: 0, reason: 'Dejar en cero deuda legacy' }
  }, s.users[0]);
  coreValidation(res.state, before);
  assert.equal(res.state.supplierCredits[0].pendingAmount, 0);
  assert.equal(res.state.supplierCredits[0].totalOwed, 300000);
  assert.equal(res.state.suppliers[0].creditBalance, 0);
});

test('browser supplier debt controls allow zeroing with empty reason via edit modal and supplier modal', async () => {
  let s = receive(seed(), { sku: '1188', paid: false });
  const h = browserHarness();
  h.app.data = publicState(s);
  h.app.currentUser = h.app.data.users[0];
  h.app._lastServerUpdatedAt = s.updatedAt;
  const api = await connectOperations(h);
  const cp = h.app.data.supplierCredits[0];

  h.inputs({
    'edit-sc-id': cp.id,
    'edit-sc-pending-amount': cp.pendingAmount,
    'edit-sc-paid-amount': cp.paidAmount || 0,
    'edit-sc-total-owed': cp.totalOwed,
    'edit-sc-reason': ''
  });
  h.app.setEditSCPendingZero();
  await h.app.runMutation(() => h.app.saveEditedSupplierCredit({ preventDefault() {} }));

  assert.equal(api.state.supplierCredits[0].pendingAmount, 0, JSON.stringify(h.app.events));
  assert.equal(api.state.suppliers[0].creditBalance, 0);

  // Now create another debt and test zeroSupplierDebtFromModal directly from Proveedores modal
  let s2 = receive(seed(), { sku: '1189', paid: false });
  const h2 = browserHarness();
  h2.app.data = publicState(s2);
  h2.app.currentUser = h2.app.data.users[0];
  h2.app._lastServerUpdatedAt = s2.updatedAt;
  h2.context.confirm = () => true;
  const api2 = await connectOperations(h2);
  h2.inputs({ 'edit-supp-id': s2.suppliers[0].id });
  await h2.app.zeroSupplierDebtFromModal();

  assert.equal(api2.state.supplierCredits[0].pendingAmount, 0, JSON.stringify(h2.app.events));
  assert.equal(api2.state.suppliers[0].creditBalance, 0);
});

test('onEditPOQtyOrCostChange after switching Extra -> Jewelry preserves grams and recalculates total = grams * unitCost', () => {
  const s = receive(seed(), {
    sku: '1187',
    category: 'fotograbados',
    measureType: 'Unidades',
    quantity: 1,
    pieceWeight: 0,
    unitCost: 350000
  });
  const h = browserHarness();
  h.app.data = publicState(s);
  h.app.currentUser = h.app.data.users[0];
  const po = h.app.data.purchases[0];
  const doc = h.context.document;

  h.inputs({
    'edit-po-id': po.id,
    'edit-po-category': 'esmeraldas',
    'edit-po-qty': 1,
    'edit-po-grams': 0,
    'edit-po-unit-cost': 350000,
    'edit-po-total': 350000,
    'edit-po-paid': 0,
    'edit-po-pending': 350000,
    'edit-po-payment-status': 'Pendiente'
  });

  h.app.onEditPOCategoryChange();
  doc.getElementById('edit-po-grams').value = 2;
  h.app.onEditPOGramsChange();
  doc.getElementById('edit-po-unit-cost').value = 200000;
  h.app.onEditPOQtyOrCostChange();

  assert.equal(Number(doc.getElementById('edit-po-grams').value), 2);
  assert.equal(Number(doc.getElementById('edit-po-total').value), 400000);
});

test('editPurchase allows reusing SKU of a reversed purchase and keeps subsequent POS sales valid', async () => {
  let s = receive(seed(), {
    sku: '1187',
    name: 'PULSERA FOTOGRABADA',
    category: 'fotograbados',
    measureType: 'Unidades',
    quantity: 1,
    pieceWeight: 0,
    unitCost: 300000
  });
  const revPo = s.purchases[0];
  s = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'reversePurchase',
    args: { purchaseId: revPo.id, reason: 'Ingreso errado' }
  }, s.users[0]).state;
  s = receive(s, {
    sku: '1188',
    name: 'ANILLO ESMERALDA',
    category: 'esmeraldas',
    measureType: 'Unidades',
    quantity: 2,
    pieceWeight: 2,
    unitCost: 250000
  });
  const activePo = s.purchases.find(p => p.productSku === '1188');
  const before = clone(s);
  const edited = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'editPurchase',
    args: { purchaseId: activePo.id, productSku: '1187', reason: 'Reasignar código de compra reversada' }
  }, s.users[0]);
  coreValidation(edited.state, before);

  const deadProd = edited.state.products.find(p => p.id === revPo.productId);
  const movedProd = edited.state.products.find(p => p.id === activePo.productId);
  assert.equal(deadProd.originalSku, '1187');
  assert.equal(deadProd.sku, '1187-ARCH-1');
  assert.equal(deadProd.status, 'inactive');
  assert.equal(movedProd.sku, '1187');
  assert.equal(edited.state.purchases.find(p => p.id === activePo.id).productSku, '1187');

  // Verify global SKU uniqueness in state-api POST (POS sale) passes with HTTP 200
  const mem = memoryApi(edited.state);
  const cookie = await mem.login('admin');
  const next = clone(mem.state);
  const saleProd = next.products.find(p => p.id === movedProd.id);
  saleProd.stock = 1;
  saleProd.status = 'low_stock';
  next.cashShiftLog.cashInBox = (next.cashShiftLog.cashInBox || 0) + 1200000;
  next.recentTransactions.unshift({
    id: 'SALE-REUSED-1187',
    shiftId: next.cashShiftLog.shiftId,
    date: '2026-12-04',
    timestamp: Date.now(),
    status: 'completed',
    customer: 'Cliente Test',
    paymentMethod: 'Efectivo',
    subtotal: 1200000,
    tax: 0,
    total: 1200000,
    items: [{
      id: saleProd.id,
      sku: saleProd.sku,
      name: saleProd.name,
      measureType: 'Unidades',
      unit: 'g',
      pieceWeight: 2,
      qty: 2,
      quantity: 2,
      price: 600000,
      total: 1200000
    }]
  });
  const postRes = await mem.request('post', { data: next, baseUpdatedAt: mem.state.updatedAt }, cookie);
  assert.equal(postRes.statusCode, 200, JSON.stringify(postRes.body));
  assert.equal(postRes.body.success, true);
});

test('editPurchase allows reusing SKU and lotCode of a reversed chainLot through state-api operation', async () => {
  let s = seed();
  s = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'createPurchase',
    args: {
      supplier: 'Proveedor Uno',
      category: 'oro18k',
      sku: 'LOT 300',
      name: 'LOTE CADENAS REVERSADO',
      measureType: 'Pesaje',
      inventoryMode: 'chainLot',
      lotCode: 'LOTE-300',
      unitCount: 5,
      quantity: 25,
      pieceWeight: 0,
      unitCost: 200000,
      paid: true,
      method: 'Efectivo',
      reason: 'Ingreso inicial lote'
    }
  }, s.users[0]).state;
  const revLotPo = s.purchases[0];
  s = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'reversePurchase',
    args: { purchaseId: revLotPo.id, reason: 'Reversar lote' }
  }, s.users[0]).state;
  s = receive(s, { sku: '1190', name: 'ANILLO NUEVO' });
  const activePo = s.purchases.find(p => p.productSku === '1190');

  const mem = memoryApi(s, { chainLotsEnabled: true });
  const cookie = await mem.login('admin');
  const opRes = await mem.request('operation', {
    type: 'editPurchase',
    operationId: crypto.randomUUID(),
    baseUpdatedAt: mem.state.updatedAt,
    args: { purchaseId: activePo.id, productSku: 'LOT 300', reason: 'Reusar SKU de lote reversado' }
  }, cookie);
  assert.equal(opRes.statusCode, 200, JSON.stringify(opRes.body));
  const deadLot = mem.state.products.find(p => p.id === revLotPo.productId);
  assert.equal(deadLot.originalSku, 'LOT 300');
  assert.equal(deadLot.sku, 'LOT 300-ARCH-1');
  assert.equal(deadLot.originalLotCode, 'LOTE-300');
  assert.equal(deadLot.lotCode, 'LOTE-300-ARCH-1');
  assert.equal(deadLot.status, 'inactive');
  assert.equal(mem.state.products.find(p => p.id === activePo.productId).sku, 'LOT 300');
});

test('editPurchase allows reusing SKU of an inactive zero-stock manual product without purchases', () => {
  let s = seed();
  s.products.push({
    id: 'PRD-DEAD-MAN',
    sku: '1195',
    name: 'PRODUCTO INACTIVO',
    measureType: 'Unidades',
    weightUnit: 'u.',
    unit: 'u.',
    pieceWeight: 1,
    weight: 1,
    category: 'oro18k',
    categoryName: 'ORO 18K',
    cost: 100000,
    stock: 0,
    price: 0,
    minStock: 1,
    status: 'inactive'
  });
  s = receive(s, { sku: '1196' });
  const po = s.purchases[0];
  const edited = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'editPurchase',
    args: { purchaseId: po.id, productSku: '1195', reason: 'Reusar código inactivo' }
  }, s.users[0]);
  coreValidation(edited.state, s);
  assert.equal(edited.state.products.find(p => p.id === 'PRD-DEAD-MAN').sku, '1195-ARCH-1');
  assert.equal(edited.state.products.find(p => p.id === po.productId).sku, '1195');
});

test('editPurchase blocks reusing SKU of a sold-out product that still has an active purchase', () => {
  let s = receive(seed(), { sku: '1191', name: 'AGOTADO CON COMPRA ACTIVA' });
  s.products[0].stock = 0;
  s.products[0].status = 'out_of_stock';
  s = receive(s, { sku: '1192', name: 'OTRA JOYA' });
  const po2 = s.purchases.find(p => p.productSku === '1192');
  assert.throws(() => executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'editPurchase',
    args: { purchaseId: po2.id, productSku: '1191', reason: 'Debe bloquear por compra activa' }
  }, s.users[0]), /ya está en uso por la compra activa/);
});

test('createPurchase allows reusing SKU of a reversed purchase in a different category', () => {
  let s = receive(seed(), {
    sku: '1187',
    name: 'PULSERA FOTOGRABADA',
    category: 'fotograbados',
    measureType: 'Unidades',
    quantity: 1,
    pieceWeight: 0,
    unitCost: 300000
  });
  const revPo = s.purchases[0];
  s = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'reversePurchase',
    args: { purchaseId: revPo.id, reason: 'Ingreso errado' }
  }, s.users[0]).state;
  const created = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'createPurchase',
    args: {
      supplier: 'Proveedor Uno',
      category: 'esmeraldas',
      sku: '1187',
      name: 'ANILLO ESMERALDA REUSADO',
      measureType: 'Unidades',
      quantity: 1,
      pieceWeight: 3,
      unitCost: 400000,
      paid: true,
      method: 'Efectivo',
      reason: 'Reusar SKU en categoría distinta'
    }
  }, s.users[0]);
  coreValidation(created.state, s);
  const dead = created.state.products.find(p => p.id === revPo.productId);
  const fresh = created.state.products.find(p => p.id !== revPo.productId && p.sku === '1187');
  assert.equal(dead.sku, '1187-ARCH-1');
  assert.equal(dead.status, 'inactive');
  assert.equal(fresh.category, 'esmeraldas');
  assert.equal(fresh.stock, 1);
});

test('createPurchase with reversed SKU in same category and new name archives dead product', () => {
  let s = receive(seed(), { sku: '1197', name: 'DIJE VIEJO', category: 'oro18k' });
  const revPo = s.purchases[0];
  s = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'reversePurchase',
    args: { purchaseId: revPo.id, reason: 'Reversar para crear otro nombre' }
  }, s.users[0]).state;

  const created = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'createPurchase',
    args: {
      supplier: 'Proveedor Uno',
      category: 'oro18k',
      sku: '1197',
      name: 'ANILLO NUEVO MISMA CAT',
      measureType: 'Unidades',
      quantity: 1,
      pieceWeight: 2,
      unitCost: 300000,
      paid: true,
      method: 'Efectivo',
      reason: 'Reusar SKU con nombre nuevo en misma categoría'
    }
  }, s.users[0]);
  coreValidation(created.state, s);
  const dead = created.state.products.find(p => p.id === revPo.productId);
  const fresh = created.state.products.find(p => p.id !== revPo.productId && p.sku === '1197');
  assert.equal(dead.sku, '1197-ARCH-1');
  assert.equal(dead.status, 'inactive');
  assert.equal(fresh.name, 'ANILLO NUEVO MISMA CAT');
  assert.equal(fresh.category, 'oro18k');
});

test('editPurchase on orphan PO without SKU change succeeds even if active product owns that SKU', () => {
  let s = receive(seed(), { sku: '1198', name: 'ORPHAN ORIGINAL' });
  const orphanPo = s.purchases[0];
  // Simulate manual catalog deletion leaving an active PO whose SKU is owned by another product ID
  s.products = [{ ...clone(s.products[0]), id: 'PRD-OTHER-ACTIVE', name: 'ACTIVO DUENO ACTUAL' }];

  const edited = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'editPurchase',
    args: {
      purchaseId: orphanPo.id,
      date: '2026-12-03',
      productSku: '1198',
      productName: 'ORPHAN RENOMBRADO',
      reason: 'Corregir fecha y nombre sin cambiar SKU'
    }
  }, s.users[0]);
  coreValidation(edited.state, s);
  const updatedPo = edited.state.purchases.find(p => p.id === orphanPo.id);
  assert.equal(updatedPo.date, '2026-12-03');
  assert.equal(updatedPo.productName, 'ORPHAN RENOMBRADO');
  assert.equal(updatedPo.productSku, '1198');
});

test('editPurchase blocks changing SKU on a scrapGold purchase order', () => {
  let s = seed();
  s = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'createPurchase',
    args: {
      supplier: 'Proveedor Uno',
      category: 'chatarra',
      scrapOrigin: 'nacional',
      materialForm: 'scrapGold',
      sku: 'CHAT-10',
      name: 'CHATARRA 18K',
      measureType: 'Pesaje',
      quantity: 5,
      pieceWeight: 0,
      unitCost: 250000,
      paid: true,
      method: 'Efectivo',
      reason: 'Ingreso chatarra'
    }
  }, s.users[0]).state;
  const scrapPo = s.purchases[0];
  assert.throws(() => executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'editPurchase',
    args: { purchaseId: scrapPo.id, productSku: 'CHAT-99', reason: 'Intentar cambiar SKU chatarra' }
  }, s.users[0]), /código de Chatarra conserva su identidad original/);
});

test('createPurchase for ordinary jewelry reusing dead reversed scrapGold SKU succeeds when scrapGoldEnabled is false', async () => {
  let s = seed();
  s = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'createPurchase',
    args: {
      supplier: 'Proveedor Uno',
      category: 'chatarra',
      scrapOrigin: 'italiano',
      materialForm: 'scrapGold',
      sku: 'CHAT-REV-1',
      name: 'CHATARRA REVERSADA',
      measureType: 'Pesaje',
      quantity: 4,
      pieceWeight: 0,
      unitCost: 260000,
      paid: true,
      method: 'Efectivo',
      reason: 'Compra chatarra'
    }
  }, s.users[0]).state;
  s = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'reversePurchase',
    args: { purchaseId: s.purchases[0].id, reason: 'Reversar chatarra' }
  }, s.users[0]).state;

  const mem = memoryApi(s, { scrapGoldEnabled: false });
  const cookie = await mem.login('admin');
  const opRes = await mem.request('operation', {
    type: 'createPurchase',
    operationId: crypto.randomUUID(),
    baseUpdatedAt: mem.state.updatedAt,
    args: {
      supplier: 'Proveedor Uno',
      category: 'oro18k',
      sku: 'CHAT-REV-1',
      name: 'ARETES ORO',
      measureType: 'Unidades',
      quantity: 1,
      pieceWeight: 1.5,
      unitCost: 300000,
      paid: true,
      method: 'Efectivo',
      reason: 'Reusar SKU de chatarra reversada para joya'
    }
  }, cookie);
  assert.equal(opRes.statusCode, 200, JSON.stringify(opRes.body));
  const dead = mem.state.products.find(p => p.materialForm === 'scrapGold');
  const jewelry = mem.state.products.find(p => p.sku === 'CHAT-REV-1' && p.category === 'oro18k');
  assert.equal(dead.sku, 'CHAT-REV-1-ARCH-1');
  assert.equal(dead.status, 'inactive');
  assert.ok(jewelry);
});

test('onPurchaseProductSkuInput ignores dead/reversed products while recognizing active ones', () => {
  let s = receive(seed(), { sku: '1199', name: 'PRODUCTO REVERSADO' });
  s = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'reversePurchase',
    args: { purchaseId: s.purchases[0].id, reason: 'Reversar para dejar muerto' }
  }, s.users[0]).state;
  s = receive(s, { sku: '1200', name: 'PRODUCTO ACTIVO' });

  const h = browserHarness();
  h.app.data = publicState(s);
  h.app.currentUser = h.app.data.users[0];
  const doc = h.context.document;
  h.inputs({
    'po-product-sku': '1199',
    'po-product-id': 'STALE-ID',
    'po-category-select': 'oro18k',
    'po-preview-cat-info': ''
  });
  h.app.onPurchaseProductSkuInput();
  assert.equal(doc.getElementById('po-product-id').value, '');
  assert.match(doc.getElementById('po-preview-cat-info').textContent, /Nuevo Producto/);

  doc.getElementById('po-product-sku').value = '1200';
  h.app.onPurchaseProductSkuInput();
  const activeProd = s.products.find(p => p.sku === '1200');
  assert.equal(doc.getElementById('po-product-id').value, activeProd.id);
  assert.match(doc.getElementById('po-preview-cat-info').innerHTML, /PRODUCTO ACTIVO/);
});

test('archived products have archived:true and are hidden from metrics, inventory table, and POS grid', () => {
  let s = receive(seed(), {
    sku: '1187',
    name: 'FANTASMA REVERSADO',
    category: 'fotograbados',
    measureType: 'Unidades',
    quantity: 1,
    pieceWeight: 0,
    unitCost: 300000
  });
  const revPo = s.purchases[0];
  s = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'reversePurchase',
    args: { purchaseId: revPo.id, reason: 'Reversar' }
  }, s.users[0]).state;
  s = receive(s, { sku: '1188', name: 'ANILLO ACTIVO', category: 'esmeraldas', quantity: 1, pieceWeight: 2, unitCost: 250000 });
  const po2 = s.purchases.find(p => p.productSku === '1188');
  s = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'editPurchase',
    args: { purchaseId: po2.id, productSku: '1187', reason: 'Reasignar SKU' }
  }, s.users[0]).state;

  const archived = s.products.find(p => p.id === revPo.productId);
  assert.equal(archived.archived, true);
  assert.ok(I.isArchivedProduct(archived));
  const metrics = I.inventoryMetrics(s.products, s.categories);
  assert.equal(metrics.skusCount, 1);
  assert.equal(metrics.extrasByCategory.find(c => c.id === 'fotograbados'), undefined);

  const h = browserHarness();
  h.app.data = publicState(s);
  h.app.currentUser = h.app.data.users[0];
  h.app.selectedCategory = 'all';
  h.app.renderInventoryTable = h.App.prototype.renderInventoryTable;
  h.app.renderPOSProducts = h.App.prototype.renderPOSProducts;
  const doc = h.context.document;
  h.inputs({
    'inventory-tbody': '',
    'inventory-search': '1187',
    'inv-count-all': '',
    'inv-count-in-stock': '',
    'inv-count-out-of-stock': '',
    'pos-products-grid': '',
    'pos-product-search': '1187'
  });

  h.app.renderInventoryTable();
  const invHtml = doc.getElementById('inventory-tbody').innerHTML;
  assert.equal(doc.getElementById('inv-count-all').textContent, 1);
  assert.ok(invHtml.includes('ANILLO ACTIVO'));
  assert.ok(!invHtml.includes('FANTASMA REVERSADO'));
  assert.ok(!invHtml.includes('1187-ARCH-1'));

  h.app.renderPOSProducts();
  const posHtml = doc.getElementById('pos-products-grid').innerHTML;
  assert.ok(posHtml.includes('ANILLO ACTIVO'));
  assert.ok(!posHtml.includes('FANTASMA REVERSADO'));
  assert.ok(!posHtml.includes('1187-ARCH-1'));
});

test('state-api snapshot POST rejects reactivating an archived product', async () => {
  let s = receive(seed(), { sku: '1187', name: 'ANILLO ARCHIVADO' });
  const revPo = s.purchases[0];
  s = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'reversePurchase',
    args: { purchaseId: revPo.id, reason: 'Reversar' }
  }, s.users[0]).state;
  s = receive(s, { sku: '1188', name: 'ANILLO ACTIVO' });
  s = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'editPurchase',
    args: { purchaseId: s.purchases.find(p => p.productSku === '1188').id, productSku: '1187', reason: 'Reasignar' }
  }, s.users[0]).state;

  const mem = memoryApi(s);
  const cookie = await mem.login('admin');
  const forged = clone(mem.state);
  const arch = forged.products.find(p => p.id === revPo.productId);
  arch.status = 'active';
  arch.stock = 5;
  delete arch.archived;
  const res = await mem.request('post', { data: forged, baseUpdatedAt: mem.state.updatedAt }, cookie);
  assert.equal(res.statusCode, 400);
  assert.match(res.body.error, /archivado/);
});

test('createPurchase and editPurchase reject targeting an -ARCH- SKU or archived productId directly', () => {
  let s = receive(seed(), { sku: '1187', name: 'ANILLO UNO' });
  const revPo = s.purchases[0];
  s = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'reversePurchase',
    args: { purchaseId: revPo.id, reason: 'Reversar' }
  }, s.users[0]).state;
  s = receive(s, { sku: '1188', name: 'ANILLO DOS' });
  const po2 = s.purchases.find(p => p.productSku === '1188');
  s = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'editPurchase',
    args: { purchaseId: po2.id, productSku: '1187', reason: 'Archivar 1187' }
  }, s.users[0]).state;

  assert.throws(() => executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'createPurchase',
    args: {
      supplier: 'Proveedor Uno',
      category: 'oro18k',
      sku: '1187-ARCH-1',
      name: 'INTENTO DUPLICADO ARCH',
      measureType: 'Unidades',
      quantity: 1,
      pieceWeight: 2,
      unitCost: 300000,
      paid: true,
      method: 'Efectivo',
      reason: 'Intentar usar -ARCH-1 directo'
    }
  }, s.users[0]), /registro archivado/);

  assert.throws(() => executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'createPurchase',
    args: {
      supplier: 'Proveedor Uno',
      category: 'oro18k',
      productId: revPo.productId,
      sku: '9999',
      name: 'INTENTO POR ID ARCHIVADO',
      measureType: 'Unidades',
      quantity: 1,
      pieceWeight: 2,
      unitCost: 300000,
      paid: true,
      method: 'Efectivo',
      reason: 'Intentar resucitar por ID'
    }
  }, s.users[0]), /registro archivado/);

  assert.throws(() => executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'editPurchase',
    args: { purchaseId: po2.id, productSku: '1187-ARCH-1', reason: 'No re-archivar' }
  }, s.users[0]), /registro archivado/);
});

test('multi-cycle SKU reuse creates clean -ARCH-1 and -ARCH-2 without chained suffixes', () => {
  let s = receive(seed(), { sku: '1187', name: 'CICLO 1' });
  const po1 = s.purchases[0];
  s = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'reversePurchase',
    args: { purchaseId: po1.id, reason: 'Reversar ciclo 1' }
  }, s.users[0]).state;

  s = receive(s, { sku: '1188', name: 'CICLO 2' });
  const po2 = s.purchases.find(p => p.productSku === '1188');
  s = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'editPurchase',
    args: { purchaseId: po2.id, productSku: '1187', reason: 'Tomar 1187 en ciclo 2' }
  }, s.users[0]).state;

  s = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'reversePurchase',
    args: { purchaseId: po2.id, reason: 'Reversar ciclo 2' }
  }, s.users[0]).state;

  s = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'createPurchase',
    args: {
      supplier: 'Proveedor Uno',
      category: 'esmeraldas',
      sku: '1187',
      name: 'CICLO 3 ACTIVO',
      measureType: 'Unidades',
      quantity: 1,
      pieceWeight: 2,
      unitCost: 350000,
      paid: true,
      method: 'Efectivo',
      reason: 'Crear ciclo 3'
    }
  }, s.users[0]).state;

  assert.equal(s.products.find(p => p.id === po1.productId).sku, '1187-ARCH-1');
  assert.equal(s.products.find(p => p.id === po2.productId).sku, '1187-ARCH-2');
  const active = s.products.find(p => p.sku === '1187');
  assert.equal(active.name, 'CICLO 3 ACTIVO');
  assert.equal(active.stock, 1);
  assert.equal(I.inventoryMetrics(s.products, s.categories).skusCount, 1);
});

test('reverseSale on historical sale of archived product restores stock and keeps unique -ARCH SKU', () => {
  let s = receive(seed(), { sku: '1187', name: 'VENDIDO Y AGOTADO', quantity: 1, pieceWeight: 2, unitCost: 200000 });
  const soldProd = s.products[0];
  soldProd.stock = 0;
  soldProd.status = 'out_of_stock';
  s.purchases[0].status = 'Reversada'; // simulate no active PO blocking reuse after stock hit 0
  s.recentTransactions.push({
    id: 'SALE-ARCH-HIST',
    shiftId: s.cashShiftLog.shiftId,
    date: '2026-12-01',
    timestamp: Date.now(),
    status: 'completed',
    customer: 'Cliente Test',
    paymentMethod: 'Efectivo',
    subtotal: 600000,
    tax: 0,
    total: 600000,
    items: [{
      id: soldProd.id,
      sku: '1187',
      name: soldProd.name,
      measureType: 'Unidades',
      unit: 'g',
      pieceWeight: 2,
      qty: 2,
      quantity: 2,
      price: 300000,
      total: 600000
    }]
  });

  s = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'createPurchase',
    args: {
      supplier: 'Proveedor Uno',
      category: 'esmeraldas',
      sku: '1187',
      name: 'NUEVO DUENO 1187',
      measureType: 'Unidades',
      quantity: 1,
      pieceWeight: 2,
      unitCost: 300000,
      paid: true,
      method: 'Efectivo',
      reason: 'Reusar 1187'
    }
  }, s.users[0]).state;

  const reversed = executeOperation(s, {
    operationId: crypto.randomUUID(),
    type: 'reverseSale',
    args: { saleId: 'SALE-ARCH-HIST', reason: 'Devolución de venta histórica' }
  }, s.users[0]).state;
  coreValidation(reversed, s);

  const restored = reversed.products.find(p => p.id === soldProd.id);
  const currentOwner = reversed.products.find(p => p.sku === '1187');
  assert.equal(restored.sku, '1187-ARCH-1');
  assert.equal(restored.stock, 1);
  assert.equal(restored.archived, undefined);
  assert.notEqual(restored.status, 'inactive');
  assert.ok(!I.isArchivedProduct(restored));
  assert.equal(currentOwner.name, 'NUEVO DUENO 1187');
});
