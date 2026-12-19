'use strict';

const crypto = require('crypto');
const { isDeepStrictEqual } = require('util');

const clone = value => JSON.parse(JSON.stringify(value));
const money = value => `$ ${Math.round(Number(value || 0)).toLocaleString('es-CO')}`;

const GATED_OPERATIONS = new Set([
  'reverseSale',
  'reversePurchase',
  'editPurchase',
  'reverseAccountAdjustment',
  'voidExpense',
  'editExpense',
  'voidSupplierPayment',
  'adjustSupplierDebt',
  'reclassifyProduct',
  'restoreHistoricalProduct',
  'reconcileProductIdentity',
  'setMovementExclusion'
]);

const PRODUCT_IDENTITY_FIELDS = [
  'name', 'sku', 'originalSku', 'lotCode', 'originalLotCode',
  'category', 'categoryName', 'price', 'cost', 'weight', 'purity',
  'supplier', 'inventoryMode', 'materialForm', 'archived'
];

const PRODUCT_FIELD_LABELS = {
  name: 'Nombre',
  sku: 'SKU / Código',
  lotCode: 'Código de lote',
  categoryName: 'Categoría',
  price: 'Precio venta',
  cost: 'Costo',
  weight: 'Peso (g)',
  purity: 'Ley / Pureza',
  supplier: 'Proveedor',
  stock: 'Stock (g)',
  stockUnits: 'Unidades',
  status: 'Estado'
};

const SUPPLIER_FIELD_LABELS = {
  name: 'Nombre',
  phone: 'Teléfono',
  email: 'Correo',
  nit: 'NIT / Documento',
  address: 'Dirección',
  totalOwed: 'Deuda total',
  totalPaid: 'Total pagado',
  balance: 'Saldo',
  notes: 'Notas'
};

const EXPENSE_FIELD_LABELS = {
  description: 'Descripción',
  category: 'Categoría',
  amount: 'Monto',
  method: 'Método de pago',
  status: 'Estado'
};

function formatVal(key, val) {
  if (val === undefined || val === null || val === '') return '—';
  if (['price', 'cost', 'amount', 'totalOwed', 'totalPaid', 'balance'].includes(key)) {
    return money(val);
  }
  return String(val);
}

function diffFields(before, after, labels) {
  const lines = [];
  for (const [key, label] of Object.entries(labels)) {
    const a = before?.[key];
    const b = after?.[key];
    if (!isDeepStrictEqual(a, b)) {
      lines.push(`${label}: ${formatVal(key, a)} → ${formatVal(key, b)}`);
    }
  }
  return lines;
}

function describeOperationApproval(state, type, args = {}) {
  const find = (col, id) => (state[col] || []).find(x => x && x.id === id);
  const details = [];
  if (args.reason) details.push(`Motivo: ${String(args.reason).trim()}`);

  switch (type) {
    case 'reverseSale': {
      const tx = find('recentTransactions', args.saleId);
      const code = tx?.invoiceNumber || tx?.id || args.saleId;
      if (tx) {
        if (tx.customerName) details.push(`Cliente: ${tx.customerName}`);
        details.push(`Total: ${money(tx.total)} • Pagado: ${money(tx.paidAmount ?? tx.total)}`);
      }
      return {
        actionType: type,
        title: `Reversar venta ${code}`,
        summary: tx ? `${tx.customerName || 'Cliente'} • ${money(tx.total)}` : `Venta ${code}`,
        details
      };
    }
    case 'reversePurchase': {
      const po = find('purchases', args.purchaseId);
      const label = po?.productName || po?.sku || args.purchaseId;
      if (po) {
        details.push(`Proveedor: ${po.supplier || '—'} • Total: ${money(po.totalCost ?? po.total)}`);
        if (po.sku) details.push(`SKU: ${po.sku}`);
      }
      return {
        actionType: type,
        title: `Reversar compra: ${label}`,
        summary: po ? `${po.supplier || 'Proveedor'} • ${money(po.totalCost ?? po.total)}` : `Compra ${args.purchaseId}`,
        details
      };
    }
    case 'editPurchase': {
      const po = find('purchases', args.purchaseId);
      const nextName = args.productName ?? args.name;
      const nextSku = args.productSku ?? args.sku;
      const nextTotal = args.total ?? args.totalCost;
      const label = nextName || po?.productName || po?.productSku || po?.sku || args.purchaseId;
      if (po) {
        if (nextName && nextName !== po.productName) details.push(`Nombre: ${po.productName} → ${nextName}`);
        const prevSku = po.productSku || po.sku;
        if (nextSku && nextSku !== prevSku) details.push(`SKU: ${prevSku || '—'} → ${nextSku}`);
        if (args.supplier && args.supplier !== po.supplier) details.push(`Proveedor: ${po.supplier} → ${args.supplier}`);
        const prevTotal = po.total ?? po.totalCost;
        if (nextTotal !== undefined && Number(nextTotal) !== Number(prevTotal)) {
          details.push(`Costo total: ${money(prevTotal)} → ${money(nextTotal)}`);
        }
        if (args.paidAmount !== undefined && Number(args.paidAmount) !== Number(po.paidAmount || 0)) {
          details.push(`Abonado: ${money(po.paidAmount || 0)} → ${money(args.paidAmount)}`);
        }
        if (args.totalGrams !== undefined && Number(args.totalGrams) !== Number(po.totalGrams ?? po.quantity)) {
          details.push(`Gramos: ${po.totalGrams ?? po.quantity} → ${args.totalGrams}`);
        }
      }
      return {
        actionType: type,
        title: `Editar compra: ${label}`,
        summary: po ? `Orden ${po.id} • ${po.supplier || 'Proveedor'}` : `Compra ${args.purchaseId}`,
        details
      };
    }
    case 'reverseAccountAdjustment': {
      const adj = find('accountAdjustments', args.adjustmentId);
      if (adj) {
        details.push(`Cuenta: ${adj.accountKey || adj.account || '—'} • Monto: ${money(adj.amount)}`);
        if (adj.description || adj.note) details.push(`Detalle: ${adj.description || adj.note}`);
      }
      return {
        actionType: type,
        title: `Reversar movimiento bancario`,
        summary: adj ? `${adj.accountKey || 'Cuenta'} • ${money(adj.amount)}` : `Movimiento ${args.adjustmentId}`,
        details
      };
    }
    case 'voidExpense': {
      const exp = find('expenses', args.expenseId);
      if (exp) {
        details.push(`Concepto: ${exp.description || '—'} • Monto: ${money(exp.amount)}`);
      }
      return {
        actionType: type,
        title: `Anular gasto: ${exp?.description || args.expenseId}`,
        summary: exp ? `${exp.category || 'Gasto'} • ${money(exp.amount)}` : `Gasto ${args.expenseId}`,
        details
      };
    }
    case 'editExpense': {
      const exp = find('expenses', args.expenseId);
      if (exp) {
        if (args.description && args.description !== exp.description) details.push(`Concepto: ${exp.description} → ${args.description}`);
        if (args.amount !== undefined && Number(args.amount) !== Number(exp.amount)) details.push(`Monto: ${money(exp.amount)} → ${money(args.amount)}`);
      }
      return {
        actionType: type,
        title: `Editar gasto: ${exp?.description || args.expenseId}`,
        summary: exp ? `${money(exp.amount)} → ${money(args.amount ?? exp.amount)}` : `Gasto ${args.expenseId}`,
        details
      };
    }
    case 'voidSupplierPayment': {
      const pay = find('abonosCompras', args.paymentId);
      if (pay) details.push(`Proveedor: ${pay.supplier || '—'} • Monto: ${money(pay.amount)}`);
      return {
        actionType: type,
        title: `Anular abono a proveedor`,
        summary: pay ? `${pay.supplier || 'Proveedor'} • ${money(pay.amount)}` : `Abono ${args.paymentId}`,
        details
      };
    }
    case 'adjustSupplierDebt': {
      if (args.supplierName) details.push(`Proveedor: ${args.supplierName}`);
      if (args.targetDebt !== undefined) details.push(`Deuda objetivo: ${money(args.targetDebt)}`);
      return {
        actionType: type,
        title: `Ajustar deuda de proveedor${args.supplierName ? `: ${args.supplierName}` : ''}`,
        summary: args.targetDebt !== undefined ? `Nueva deuda: ${money(args.targetDebt)}` : 'Ajuste de saldo',
        details
      };
    }
    default: {
      return {
        actionType: type,
        title: `Operación sensible (${type})`,
        summary: args.reason ? String(args.reason) : `Solicitud de ${type}`,
        details
      };
    }
  }
}

function normalizeShiftCloseRecord(prevRec, nextRec, previous, next) {
  const a = clone(prevRec);
  const b = clone(nextRec);
  const openShiftId = previous.cashShiftLog?.shiftId;
  if (openShiftId && a.closedShiftId === undefined && b.closedShiftId === openShiftId) {
    delete b.closedShiftId;
  }
  if (openShiftId && !a.shiftId && b.shiftId === openShiftId && next.cashShiftLog?.status === 'Cerrado') {
    delete b.shiftId;
  }
  return { a, b };
}

function detectGatedStateChanges(previous, next) {
  const patches = [];
  const details = [];
  const titles = [];

  const prevTxIds = new Set((previous.recentTransactions || []).map(t => t?.id).filter(Boolean));
  const hasNewTransaction = (next.recentTransactions || []).some(t => t?.id && !prevTxIds.has(t.id));

  // 1. Products: edits or deletions (normal POS sales only reduce stock when hasNewTransaction is true)
  const prevProducts = new Map((previous.products || []).filter(p => p?.id).map(p => [p.id, p]));
  const nextProducts = new Map((next.products || []).filter(p => p?.id).map(p => [p.id, p]));

  for (const [id, prevP] of prevProducts.entries()) {
    const nextP = nextProducts.get(id);
    if (!nextP) {
      patches.push({ collection: 'products', action: 'delete', id, before: clone(prevP), after: null });
      titles.push(`Eliminar producto: ${prevP.name || prevP.sku || id}`);
      details.push(`Eliminar producto "${prevP.name || id}" (SKU: ${prevP.sku || '—'})`);
      continue;
    }
    if (isDeepStrictEqual(prevP, nextP)) continue;
    const identityChanged = PRODUCT_IDENTITY_FIELDS.some(f => !isDeepStrictEqual(prevP[f], nextP[f]));
    const stockOrStatusChanged = !isDeepStrictEqual(prevP.stock, nextP.stock)
      || !isDeepStrictEqual(prevP.stockUnits, nextP.stockUnits)
      || !isDeepStrictEqual(prevP.status, nextP.status);

    if (identityChanged || (stockOrStatusChanged && !hasNewTransaction)) {
      patches.push({ collection: 'products', action: 'update', id, before: clone(prevP), after: clone(nextP) });
      titles.push(`Editar producto: ${prevP.name || prevP.sku || id}`);
      const fieldLines = diffFields(prevP, nextP, PRODUCT_FIELD_LABELS);
      details.push(...(fieldLines.length ? fieldLines.map(l => `${prevP.name || prevP.sku}: ${l}`) : [`Cambios en producto ${prevP.name || id}`]));
    }
  }

  // 2. Suppliers: edits or deletions (plus propagated supplierCredits / abonosCompras renames)
  const prevSuppliers = new Map((previous.suppliers || []).filter(s => s?.id).map(s => [s.id, s]));
  const nextSuppliers = new Map((next.suppliers || []).filter(s => s?.id).map(s => [s.id, s]));
  let supplierChanged = false;
  for (const [id, prevS] of prevSuppliers.entries()) {
    const nextS = nextSuppliers.get(id);
    if (!nextS) {
      supplierChanged = true;
      patches.push({ collection: 'suppliers', action: 'delete', id, before: clone(prevS), after: null });
      titles.push(`Eliminar proveedor: ${prevS.name || id}`);
      details.push(`Eliminar proveedor "${prevS.name || id}"`);
    } else if (!isDeepStrictEqual(prevS, nextS)) {
      supplierChanged = true;
      patches.push({ collection: 'suppliers', action: 'update', id, before: clone(prevS), after: clone(nextS) });
      titles.push(`Editar proveedor: ${prevS.name || id}`);
      const fieldLines = diffFields(prevS, nextS, SUPPLIER_FIELD_LABELS);
      details.push(...(fieldLines.length ? fieldLines.map(l => `${prevS.name || id}: ${l}`) : [`Cambios en proveedor ${prevS.name || id}`]));
    }
  }
  if (supplierChanged) {
    for (const col of ['supplierCredits', 'abonosCompras']) {
      const prevMap = new Map((previous[col] || []).filter(x => x?.id).map(x => [x.id, x]));
      const nextMap = new Map((next[col] || []).filter(x => x?.id).map(x => [x.id, x]));
      for (const [id, prevItem] of prevMap.entries()) {
        const nextItem = nextMap.get(id);
        if (nextItem && !isDeepStrictEqual(prevItem, nextItem)) {
          patches.push({ collection: col, action: 'update', id, before: clone(prevItem), after: clone(nextItem) });
        }
      }
    }
  }

  // 3. Expenses: edits or deletions (allow shift-close closedShiftId/shiftId tagging)
  const prevExpenses = new Map((previous.expenses || []).filter(e => e?.id).map(e => [e.id, e]));
  const nextExpenses = new Map((next.expenses || []).filter(e => e?.id).map(e => [e.id, e]));
  for (const [id, prevE] of prevExpenses.entries()) {
    const nextE = nextExpenses.get(id);
    if (!nextE) {
      patches.push({ collection: 'expenses', action: 'delete', id, before: clone(prevE), after: null });
      titles.push(`Eliminar gasto: ${prevE.description || id}`);
      details.push(`Eliminar gasto "${prevE.description || id}" (${money(prevE.amount)})`);
    } else {
      const { a, b } = normalizeShiftCloseRecord(prevE, nextE, previous, next);
      if (!isDeepStrictEqual(a, b)) {
        patches.push({ collection: 'expenses', action: 'update', id, before: clone(prevE), after: clone(nextE) });
        titles.push(`Editar gasto: ${prevE.description || id}`);
        const fieldLines = diffFields(prevE, nextE, EXPENSE_FIELD_LABELS);
        details.push(...(fieldLines.length ? fieldLines : [`Cambios en gasto ${prevE.description || id}`]));
      }
    }
  }

  // 4. Purchases: edits or deletions via direct state save (allow shift-close closedShiftId/shiftId tagging)
  const prevPurchases = new Map((previous.purchases || []).filter(p => p?.id).map(p => [p.id, p]));
  const nextPurchases = new Map((next.purchases || []).filter(p => p?.id).map(p => [p.id, p]));
  for (const [id, prevPo] of prevPurchases.entries()) {
    const nextPo = nextPurchases.get(id);
    if (!nextPo) {
      patches.push({ collection: 'purchases', action: 'delete', id, before: clone(prevPo), after: null });
      titles.push(`Eliminar compra: ${prevPo.productName || id}`);
      details.push(`Eliminar compra ${prevPo.id} (${prevPo.productName || ''})`);
    } else {
      const { a, b } = normalizeShiftCloseRecord(prevPo, nextPo, previous, next);
      if (!isDeepStrictEqual(a, b)) {
        patches.push({ collection: 'purchases', action: 'update', id, before: clone(prevPo), after: clone(nextPo) });
        titles.push(`Editar compra: ${prevPo.productName || id}`);
        details.push(`Editar compra ${prevPo.id} (${prevPo.productName || ''})`);
      }
    }
  }

  // 5. Recent transactions: edits or deletions via direct state save
  // Allow legitimate cash shift closing (closedShiftId) and customer directory rename propagation.
  const prevTxs = new Map((previous.recentTransactions || []).filter(t => t?.id).map(t => [t.id, t]));
  const nextTxs = new Map((next.recentTransactions || []).filter(t => t?.id).map(t => [t.id, t]));
  for (const [id, prevTx] of prevTxs.entries()) {
    const nextTx = nextTxs.get(id);
    if (!nextTx) {
      patches.push({ collection: 'recentTransactions', action: 'delete', id, before: clone(prevTx), after: null });
      titles.push(`Eliminar venta: ${prevTx.invoiceNumber || id}`);
      details.push(`Eliminar venta ${prevTx.invoiceNumber || id} (${money(prevTx.total)})`);
    } else {
      const { a, b } = normalizeShiftCloseRecord(prevTx, nextTx, previous, next);
      if (a.customer !== b.customer && (previous.customers || []).some(c => c.name === a.customer && (next.customers || []).some(n => n.id === c.id && n.name === b.customer))) {
        a.customer = b.customer;
      }
      if (!isDeepStrictEqual(a, b)) {
        patches.push({ collection: 'recentTransactions', action: 'update', id, before: clone(prevTx), after: clone(nextTx) });
        titles.push(`Modificar venta: ${prevTx.invoiceNumber || id}`);
        details.push(`Modificar venta ${prevTx.invoiceNumber || id} (${money(prevTx.total)})`);
      }
    }
  }

  if (!patches.length) return null;

  const firstTitle = titles[0];
  const title = titles.length > 1 ? `${firstTitle} (+${titles.length - 1} más)` : firstTitle;
  const actionType = `${patches[0].collection}.${patches[0].action}`;
  return {
    actionType,
    title,
    summary: details.slice(0, 2).join(' • ') || title,
    details: details.slice(0, 10),
    patches
  };
}

function applyStatePatch(state, patches) {
  const next = clone(state);
  for (const patch of patches || []) {
    const list = next[patch.collection];
    if (!Array.isArray(list)) {
      throw Object.assign(new Error(`Colección inválida: ${patch.collection}`), { status: 400 });
    }
    const idx = list.findIndex(item => item && item.id === patch.id);
    if (patch.action === 'delete') {
      if (idx === -1) {
        throw Object.assign(new Error('El registro ya fue eliminado anteriormente.'), { status: 409 });
      }
      list.splice(idx, 1);
    } else if (patch.action === 'update') {
      if (idx === -1) {
        throw Object.assign(new Error('El registro ya no existe en el sistema.'), { status: 409 });
      }
      const current = list[idx];
      const before = patch.before || {};
      const after = patch.after || {};
      const updated = clone(current);
      const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
      for (const k of keys) {
        if (isDeepStrictEqual(before[k], after[k])) continue;
        if (!isDeepStrictEqual(current[k], before[k])) {
          throw Object.assign(new Error('El registro cambió en otro dispositivo desde que se solicitó la aprobación. Rechaza esta solicitud y crea una nueva si aún aplica.'), { status: 409 });
        }
        if (!Object.prototype.hasOwnProperty.call(after, k)) {
          delete updated[k];
        } else {
          updated[k] = clone(after[k]);
        }
      }
      list[idx] = updated;
    }
  }
  return next;
}

function findDuplicatePendingApproval(list, candidate) {
  return (list || []).find(r =>
    r &&
    r.status === 'pending' &&
    r.kind === candidate.kind &&
    r.actionType === candidate.actionType &&
    isDeepStrictEqual(r.payload, candidate.payload)
  ) || null;
}

function createApprovalRecord({ kind, actionType, title, summary, details, payload, user, now }) {
  return {
    id: `APR-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
    status: 'pending',
    kind,
    actionType,
    title,
    summary,
    details: Array.isArray(details) ? details : [],
    payload,
    requestedBy: {
      id: user.id,
      name: user.name || user.email || 'Usuario',
      role: user.role || ''
    },
    requestedAt: now,
    resolvedBy: null,
    resolvedAt: null,
    resolutionNote: ''
  };
}

function pruneApprovalRequests(list) {
  const arr = Array.isArray(list) ? list : [];
  const pending = arr.filter(r => r && r.status === 'pending');
  const resolved = arr.filter(r => r && r.status !== 'pending').slice(0, 80);
  return [...pending, ...resolved];
}

module.exports = {
  GATED_OPERATIONS,
  describeOperationApproval,
  detectGatedStateChanges,
  applyStatePatch,
  findDuplicatePendingApproval,
  createApprovalRecord,
  pruneApprovalRequests
};
