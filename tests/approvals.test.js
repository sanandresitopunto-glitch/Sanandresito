'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { browserHarness, memoryApi, clone, product } = require('./helpers');
const { publicState } = require('../lib/state-api');

function buildFixture() {
  const h = browserHarness();
  const seed = clone(h.seed);
  seed.users = [
    { id: 'USR-001', name: 'Super Jefe', email: 'admin@example.test', role: 'Super Admin', status: 'Active', password: 'audit-admin-password' },
    { id: 'USR-002', name: 'Admin Tienda', email: 'manager@example.test', role: 'Administrador', status: 'Active', password: 'audit-manager-password', customPermissions: ['*'] }
  ];
  seed.products = [product({ id: 'P-100', sku: '100', originalSku: '100', name: 'Cadena Oro 45cm', stock: 10, price: 500000, cost: 300000 })];
  seed.suppliers = [{ id: 'SUP-1', name: 'Proveedor Oro SA', phone: '3001112233', totalOwed: 1000000, totalPaid: 0 }];
  seed.expenses = [{ id: 'EXP-1', description: 'Domicilio', category: 'Operativo', amount: 25000, method: 'Efectivo', targetAccount: 'efectivo_caja', isBank: false, status: 'Activo', date: '2026-12-12T10:00:00.000Z', timestamp: Date.parse('2026-12-12T10:00:00.000Z') }];
  seed.cashShiftLog = { status: 'Abierto', shiftId: 'SHF-1', openedAt: '2026-12-12T08:00:00.000Z', openedDate: '2026-12-12', openedTimestamp: Date.parse('2026-12-12T08:00:00.000Z'), openingCash: 1000000 };
  seed.recentTransactions = [{
    id: 'V-100',
    invoiceNumber: 'FAC-100',
    customerName: 'Cliente Prueba',
    total: 500000,
    paidAmount: 500000,
    paymentMethod: 'Efectivo',
    targetAccount: 'efectivo_caja',
    shiftId: 'SHF-1',
    status: 'Completada',
    date: '2026-12-12T10:00:00.000Z',
    items: [{ id: 'P-100', sku: '100', name: 'Cadena Oro 45cm', qty: 1, grams: 2, price: 500000, cost: 300000 }]
  }];
  seed.accountInitialBalances = { ...(seed.accountInitialBalances || {}), efectivo_caja: 1000000 };
  if (seed.paymentMethods) {
    for (const pm of seed.paymentMethods) {
      if (pm.key === 'efectivo_caja' || pm.accountKey === 'efectivo_caja') pm.balance = 1000000;
    }
  }
  const api = memoryApi(seed);
  const requestWithParams = async (fnName, params, body, session) => {
    const { createStateApi } = require('../lib/state-api');
    // memoryApi doesn't pass req.params, so test via state-api directly when params are needed
    return { fnName, params, body, session };
  };
  void requestWithParams;
  return { seed, api };
}

function createParamApi(seed) {
  let state = clone(seed);
  const { createStateApi } = require('../lib/state-api');
  const { stateUpdate } = require('../lib/state-update');
  const { applyUpdate } = require('./update-fixture');
  const api = createStateApi({
    read: async () => clone(state),
    compareAndSwap: async (base, next, previous, writeOptions) => {
      if (base !== state.updatedAt) return false;
      state = clone(applyUpdate({ content: state }, stateUpdate(previous || state, next, writeOptions)).content);
      return true;
    },
    secret: 'test-only-signing-secret-more-than-32-characters'
  });
  const call = async (name, { body = {}, params = {}, session = '', extra = {} } = {}) => {
    const response = {
      statusCode: 200,
      headers: {},
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.body = clone(payload); return this; }
    };
    await api[name]({
      method: name === 'get' ? 'GET' : 'POST',
      headers: { 'x-nexus-client': 'stabilized-v1', cookie: session, ...extra },
      body: clone(body),
      params,
      query: {}
    }, response);
    response.cookie = response.headers['set-cookie']?.split(';')[0];
    return response;
  };
  const login = async (email, password) => {
    const res = await call('login', { body: { email, password } });
    assert.equal(res.statusCode, 200);
    return res.cookie;
  };
  return { call, login, get state() { return clone(state); } };
}

test('Non-super admin reverseSale queues approval and executes only when Super Admin approves', async () => {
  const { seed } = buildFixture();
  const srv = createParamApi(seed);
  let superCookie = await srv.login('admin@example.test', 'audit-admin-password');
  let mgrCookie = await srv.login('manager@example.test', 'audit-manager-password');

  const reqRes = await srv.call('operation', {
    session: mgrCookie,
    body: {
      type: 'reverseSale',
      args: { saleId: 'V-100', reason: 'Devolución cliente', refundMethod: 'Efectivo', targetAccount: 'efectivo_caja' },
      operationId: crypto.randomUUID(),
      baseUpdatedAt: srv.state.updatedAt
    }
  });
  assert.equal(reqRes.statusCode, 202);
  assert.equal(reqRes.body.pendingApproval, true);
  assert.equal(reqRes.body.approvalRequest.status, 'pending');
  assert.equal(srv.state.recentTransactions[0].status, 'Completada');

  // Non-super admin cannot approve
  const forbid = await srv.call('approveApproval', {
    session: mgrCookie,
    params: { id: reqRes.body.approvalRequest.id },
    body: {}
  });
  assert.equal(forbid.statusCode, 403);

  // Super admin approves -> sale is reversed
  const appRes = await srv.call('approveApproval', {
    session: superCookie,
    params: { id: reqRes.body.approvalRequest.id },
    body: {}
  });
  assert.equal(appRes.statusCode, 200);
  assert.equal(appRes.body.approvalRequest.status, 'approved');
  assert.equal(srv.state.recentTransactions[0].status, 'Reversada');
});

test('Non-super admin product edit & deletion via /api/data require approval; normal POS sale does not', async () => {
  const { seed } = buildFixture();
  const srv = createParamApi(seed);
  let superCookie = await srv.login('admin@example.test', 'audit-admin-password');
  let mgrCookie = await srv.login('manager@example.test', 'audit-manager-password');

  // 1. Edit product name -> queued (202) and original name preserved
  const editData = publicState(srv.state);
  editData.products[0].name = 'Cadena Editada Sin Permiso';
  const editRes = await srv.call('post', {
    session: mgrCookie,
    body: { baseUpdatedAt: srv.state.updatedAt, data: editData }
  });
  assert.equal(editRes.statusCode, 202);
  assert.equal(editRes.body.pendingApproval, true);
  assert.equal(srv.state.products[0].name, 'Cadena Oro 45cm');

  // Super admin rejects the edit -> stays unchanged
  const rejRes = await srv.call('rejectApproval', {
    session: superCookie,
    params: { id: editRes.body.approvalRequest.id },
    body: { note: 'Nombre incorrecto' }
  });
  assert.equal(rejRes.statusCode, 200);
  assert.equal(rejRes.body.approvalRequest.status, 'rejected');
  assert.equal(srv.state.products[0].name, 'Cadena Oro 45cm');

  // 2. Delete product -> queued (202) and approved -> deleted
  const delData = publicState(srv.state);
  delData.products = [];
  const delRes = await srv.call('post', {
    session: mgrCookie,
    body: { baseUpdatedAt: srv.state.updatedAt, data: delData }
  });
  assert.equal(delRes.statusCode, 202);
  assert.equal(srv.state.products.length, 1);

  const appDel = await srv.call('approveApproval', {
    session: superCookie,
    params: { id: delRes.body.approvalRequest.id },
    body: {}
  });
  assert.equal(appDel.statusCode, 200);
  assert.equal(srv.state.products.length, 0);

  // 3. Normal POS sale (new tx + stock reduction) -> 200 immediately without approval
  // Restore product first as super admin
  superCookie = await srv.login('admin@example.test', 'audit-admin-password');
  const restoreData = clone(srv.state);
  restoreData.products = [product({ id: 'P-100', sku: '100', originalSku: '100', name: 'Cadena Oro 45cm', stock: 10, price: 500000, cost: 300000 })];
  const r2 = await srv.call('post', {
    session: superCookie,
    body: { baseUpdatedAt: srv.state.updatedAt, data: restoreData }
  });
  assert.equal(r2.statusCode, 200);

  const posData = publicState(srv.state);
  posData.products[0].stock = 8;
  const taxRate = Number(posData.store?.taxRate) || 0;
  const tax = Math.round(500000 * (taxRate / 100));
  posData.recentTransactions.unshift({
    id: 'V-101',
    invoiceNumber: 'FAC-101',
    customerName: 'Nuevo Cliente',
    subtotal: 500000,
    tax,
    total: 500000 + tax,
    paidAmount: 500000 + tax,
    paymentMethod: 'Efectivo',
    targetAccount: 'efectivo_caja',
    shiftId: 'SHF-1',
    status: 'completed',
    date: '2026-12-12T12:00:00.000Z',
    timestamp: Date.now(),
    items: [{ id: 'P-100', sku: '100', name: 'Cadena Oro 45cm', measureType: 'Pesaje', unit: 'g', pieceWeight: 0, qty: 2, price: 250000, cost: 300000, total: 500000 }]
  });
  mgrCookie = await srv.login('manager@example.test', 'audit-manager-password');
  const posRes = await srv.call('post', {
    session: mgrCookie,
    body: { baseUpdatedAt: srv.state.updatedAt, data: posData }
  });
  assert.equal(posRes.statusCode, 200);
  assert.equal(posRes.body.pendingApproval, undefined);
  assert.equal(srv.state.products[0].stock, 8);
});

test('Non-super admin supplier edit and voidExpense require approval; Super Admin executes directly', async () => {
  const { seed } = buildFixture();
  const srv = createParamApi(seed);
  let superCookie = await srv.login('admin@example.test', 'audit-admin-password');
  let mgrCookie = await srv.login('manager@example.test', 'audit-manager-password');

  // Edit supplier -> 202
  const supData = publicState(srv.state);
  supData.suppliers[0].totalOwed = 0;
  const supRes = await srv.call('post', {
    session: mgrCookie,
    body: { baseUpdatedAt: srv.state.updatedAt, data: supData }
  });
  assert.equal(supRes.statusCode, 202);
  assert.equal(srv.state.suppliers[0].totalOwed, 1000000);

  // Void expense -> 202
  const expRes = await srv.call('operation', {
    session: mgrCookie,
    body: {
      type: 'voidExpense',
      args: { expenseId: 'EXP-1', reason: 'Duplicado' },
      operationId: crypto.randomUUID(),
      baseUpdatedAt: srv.state.updatedAt
    }
  });
  assert.equal(expRes.statusCode, 202);
  assert.equal(srv.state.expenses[0].status, 'Activo');

  // Super Admin voids expense directly -> 200 immediately
  const superExp = await srv.call('operation', {
    session: superCookie,
    body: {
      type: 'voidExpense',
      args: { expenseId: 'EXP-1', reason: 'Duplicado' },
      operationId: crypto.randomUUID(),
      baseUpdatedAt: srv.state.updatedAt
    }
  });
  assert.equal(superExp.statusCode, 200);
  assert.equal(srv.state.expenses[0].status, 'Anulado');
});

test('Duplicate pending request is blocked (409), shift closing passes (200), concurrent patch conflict returns 409, and visibility is isolated', async () => {
  const { seed } = buildFixture();
  seed.users.push({
    id: 'USR-003',
    name: 'Otro Admin',
    email: 'other@example.test',
    role: 'Administrador',
    status: 'Active',
    password: 'audit-other-password',
    customPermissions: ['*']
  });
  const srv = createParamApi(seed);
  let superCookie = await srv.login('admin@example.test', 'audit-admin-password');
  const mgrCookie = await srv.login('manager@example.test', 'audit-manager-password');
  const otherCookie = await srv.login('other@example.test', 'audit-other-password');

  // 1. Duplicate pending reverseSale is blocked with 409
  const opArgs = { saleId: 'V-100', reason: 'Devolución', refundMethod: 'Efectivo', targetAccount: 'efectivo_caja' };
  const first = await srv.call('operation', {
    session: mgrCookie,
    body: { type: 'reverseSale', args: opArgs, operationId: crypto.randomUUID(), baseUpdatedAt: srv.state.updatedAt }
  });
  assert.equal(first.statusCode, 202);

  const dup = await srv.call('operation', {
    session: otherCookie,
    body: { type: 'reverseSale', args: opArgs, operationId: crypto.randomUUID(), baseUpdatedAt: srv.state.updatedAt }
  });
  assert.equal(dup.statusCode, 409);

  // 2. Privacy: otherCookie does NOT see manager's approvalRequest; superCookie DOES
  const otherView = await srv.call('get', { session: otherCookie });
  assert.equal((otherView.body.approvalRequests || []).length, 0);
  const superView = await srv.call('get', { session: superCookie });
  assert.equal((superView.body.approvalRequests || []).length, 1);

  // 3. Closing cash shift (adding closedShiftId to existing tx) does NOT require approval
  const closeData = publicState(srv.state);
  const L = require('../js/ledger');
  const totals = L.shiftTotals(closeData, closeData.cashShiftLog);
  closeData.recentTransactions[0].closedShiftId = 'SHF-1';
  closeData.expenses[0].closedShiftId = 'SHF-1';
  closeData.expenses[0].shiftId = 'SHF-1';
  closeData.cashShiftLog = {
    ...closeData.cashShiftLog,
    status: 'Cerrado',
    closingCash: totals.expectedCashInDrawer,
    difference: 0,
    expectedCashInDrawer: totals.expectedCashInDrawer,
    expectedCardInAccount: totals.expectedCardInAccount,
    cashSales: totals.totalEfectivo,
    transferSales: totals.totalTransferencia,
    tarjetaSales: totals.totalTarjeta,
    totalFacturado: totals.totalFacturado,
    totalRecaudado: totals.totalRecaudado,
    cashExpenses: totals.cashExpenses,
    bankExpenses: totals.bankExpenses
  };
  closeData.cashShiftsHistory.unshift({ id: 'CSH-1', ...closeData.cashShiftLog });
  const closeRes = await srv.call('post', {
    session: mgrCookie,
    body: { baseUpdatedAt: srv.state.updatedAt, data: closeData }
  });
  assert.equal(closeRes.statusCode, 200);
  assert.equal(closeRes.body.pendingApproval, undefined);
  assert.equal(srv.state.cashShiftLog.status, 'Cerrado');

  // 4. Concurrent conflict on state_patch: manager requests rename, super admin renames first, then approve rejects 409
  const mgrEdit = publicState(srv.state);
  mgrEdit.products[0].name = 'Nombre Solicitado';
  const reqEdit = await srv.call('post', {
    session: mgrCookie,
    body: { baseUpdatedAt: srv.state.updatedAt, data: mgrEdit }
  });
  assert.equal(reqEdit.statusCode, 202);

  superCookie = await srv.login('admin@example.test', 'audit-admin-password');
  const superEdit = clone(srv.state);
  superEdit.products[0].name = 'Nombre Concurrente Super';
  const supSave = await srv.call('post', {
    session: superCookie,
    body: { baseUpdatedAt: srv.state.updatedAt, data: superEdit }
  });
  assert.equal(supSave.statusCode, 200);

  const conflictApprove = await srv.call('approveApproval', {
    session: supSave.cookie || superCookie,
    params: { id: reqEdit.body.approvalRequest.id },
    body: {}
  });
  assert.equal(conflictApprove.statusCode, 409);
  assert.equal(srv.state.products[0].name, 'Nombre Concurrente Super');
});

test('describeOperationApproval formats editPurchase productName and productSku', () => {
  const { describeOperationApproval } = require('../lib/approvals');
  const desc = describeOperationApproval(
    { purchases: [{ id: 'PO-1', productName: 'Cadena A', productSku: '101', supplier: 'Oro SA', total: 400000, paidAmount: 0 }] },
    'editPurchase',
    { purchaseId: 'PO-1', productName: 'Cadena B', productSku: '102', total: 450000, reason: 'Corrección nombre' }
  );
  assert.equal(desc.title, 'Editar compra: Cadena B');
  assert.ok(desc.details.some(d => d.includes('Cadena A → Cadena B')));
  assert.ok(desc.details.some(d => d.includes('101 → 102')));
});
