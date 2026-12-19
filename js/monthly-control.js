/* Monthly Kardex & Control Excel Export (SpreadsheetML) — works in Browser & Node */
(function (root, factory) {
  const mod = factory(typeof require === 'function' ? require('./safety.js') : root.NexusSafety);
  if (typeof module === 'object' && module.exports) module.exports = mod;
  if (root) root.NexusMonthlyControl = mod;
})(typeof window !== 'undefined' ? window : globalThis, function (NexusSafety) {
  'use strict';

  const MONTH_NAMES = [
    'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
    'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'
  ];

  const round = (v, d = 6) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0;
    const f = 10 ** d;
    return Math.round((n + Number.EPSILON) * f) / f;
  };

  function escapeXml(val) {
    return String(val ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  function parseRecordDate(rec) {
    if (!rec) return null;
    const rawIso = rec.isoDate || (typeof rec.date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(rec.date) ? rec.date.slice(0, 10) : null);
    if (rawIso) {
      const [y, m, d] = rawIso.split('-').map(Number);
      if (y && m && d) return new Date(y, m - 1, d);
    }
    if (typeof rec.date === 'string' && /^\d{1,2}\/\d{1,2}\/\d{4}/.test(rec.date.trim())) {
      const [d, m, y] = rec.date.trim().split('/').map(Number);
      if (y && m && d) return new Date(y, m - 1, d);
    }
    if (Number.isFinite(Number(rec.timestamp))) {
      const dt = new Date(Number(rec.timestamp));
      if (!isNaN(dt.getTime())) return new Date(dt.getFullYear(), dt.getMonth(), dt.getDate());
    }
    return null;
  }

  function isActivePurchase(po) {
    if (!po) return false;
    const st = String(po.status || '').trim();
    return st !== 'Reversada' && st !== 'Anulada' && st !== 'Cancelada';
  }

  function isActiveSale(tx) {
    if (!tx) return false;
    const st = String(tx.status || '').trim();
    return st !== 'Reversada' && st !== 'Anulada';
  }

  function currentPhysicalQty(product, isExtraSheet) {
    if (!product) return 0;
    if (!isExtraSheet) return NexusSafety.physicalGrams(product);
    return round(Math.max(0, Number(product.stock) || 0));
  }

  function purchaseQty(po, product, isExtraSheet) {
    if (!po) return 0;
    const q = Number(po.quantity) || 0;
    if (isExtraSheet) return round(q);
    if (Number(po.totalGrams) > 0) return round(po.totalGrams);
    const pw = Number(po.productGrams || product?.pieceWeight || product?.weight || 0);
    if ((po.measureType || product?.measureType) === 'Unidades' && pw > 0) return round(q * pw);
    return round(q * NexusSafety.factor(product?.weightUnit || product?.unit));
  }

  function saleItemQty(item, product, isExtraSheet) {
    if (!item) return 0;
    const q = Number(item.qty ?? item.quantity ?? 0) || 0;
    if (isExtraSheet) return round(q);
    const mt = item.measureType || product?.measureType || 'Pesaje';
    if (mt === 'Pesaje') {
      return round(q * NexusSafety.factor(item.unit || product?.weightUnit || 'g'));
    }
    // Unit jewelry items already store gram quantities in POS; if unit is 'u.' and pieceWeight > 0,
    // verify whether qty is grams (POS standard) or units. POS lines 28544-28551 store qty in grams.
    return round(q);
  }

  function productUnitCost(product, isExtraSheet) {
    if (!product) return 0;
    const cost = Math.max(0, Number(product.cost) || 0);
    if (isExtraSheet) return round(cost, 2);
    if (NexusSafety.isPesaje(product)) {
      const f = NexusSafety.factor(product.weightUnit || product.unit);
      return f > 0 ? round(cost / f, 2) : round(cost, 2);
    }
    return round(cost, 2);
  }

  function matchPurchaseProduct(po, productsById, productsBySku) {
    if (po.productId && productsById.has(po.productId)) return productsById.get(po.productId);
    const skuKey = NexusSafety.sku(po.productSku);
    if (skuKey && productsBySku.has(skuKey)) return productsBySku.get(skuKey);
    return null;
  }

  function matchSaleItemProduct(item, productsById, productsBySku) {
    if (item.id && productsById.has(item.id)) return productsById.get(item.id);
    const skuKey = NexusSafety.sku(item.sku);
    if (skuKey && productsBySku.has(skuKey)) return productsBySku.get(skuKey);
    return null;
  }

  function buildWeeklyBuckets(year, monthIndex) {
    const lastDay = new Date(year, monthIndex + 1, 0).getDate();
    return [
      { label: 'SEMANA 1 (1-7)', startDay: 1, endDay: 7 },
      { label: 'SEMANA 2 (8-15)', startDay: 8, endDay: 15 },
      { label: 'SEMANA 3 (16-23)', startDay: 16, endDay: 23 },
      { label: `SEMANA 4 (24-${lastDay})`, startDay: 24, endDay: lastDay }
    ];
  }

  function buildSheetModel(data, { year, monthIndex, isExtraSheet }) {
    const categories = data.categories || [];
    const allProducts = (data.products || []).filter(p => p && !NexusSafety.isArchivedProduct(p));
    const sheetProducts = allProducts.filter(p => NexusSafety.isExtraInventory(p, categories) === isExtraSheet);

    const productsById = new Map(sheetProducts.map(p => [p.id, p]));
    const productsBySku = new Map();
    for (const p of sheetProducts) {
      const k = NexusSafety.sku(p.sku);
      if (k && !productsBySku.has(k)) productsBySku.set(k, p);
    }

    const monthStart = new Date(year, monthIndex, 1);
    const monthEnd = new Date(year, monthIndex + 1, 0);
    const weeks = buildWeeklyBuckets(year, monthIndex).map(w => ({
      ...w,
      purchases: [],
      sales: []
    }));

    // Track net movements from monthStart onward to reconstruct Inv. Inicial
    const purchasesFromMonthStart = new Map();
    const salesFromMonthStart = new Map();
    const activeInMonth = new Set();

    const purchases = (data.purchases || []).filter(isActivePurchase).map(po => ({
      po,
      dt: parseRecordDate(po),
      product: matchPurchaseProduct(po, productsById, productsBySku)
    })).filter(x => x.dt && x.product && x.dt >= monthStart);

    purchases.sort((a, b) => a.dt - b.dt || String(a.po.id).localeCompare(String(b.po.id)));

    for (const entry of purchases) {
      const qty = purchaseQty(entry.po, entry.product, isExtraSheet);
      if (qty <= 0) continue;
      const pid = entry.product.id;
      purchasesFromMonthStart.set(pid, round((purchasesFromMonthStart.get(pid) || 0) + qty));
      if (entry.dt <= monthEnd) {
        activeInMonth.add(pid);
        const day = entry.dt.getDate();
        const week = weeks.find(w => day >= w.startDay && day <= w.endDay) || weeks[3];
        week.purchases.push({
          id: entry.po.id || '',
          supplier: entry.po.supplier || 'Proveedor',
          dateStr: `${String(day).padStart(2, '0')}/${String(monthIndex + 1).padStart(2, '0')}`,
          productId: pid,
          qty,
          netTotal: round(Number(entry.po.total) || 0, 2),
          paymentMethod: entry.po.paymentMethod || '',
          paymentStatus: entry.po.paymentStatus || ''
        });
      }
    }

    const sales = (data.recentTransactions || []).filter(isActiveSale).map(tx => ({
      tx,
      dt: parseRecordDate(tx)
    })).filter(x => x.dt && x.dt >= monthStart);

    sales.sort((a, b) => a.dt - b.dt || String(a.tx.id).localeCompare(String(b.tx.id)));

    for (const entry of sales) {
      const items = Array.isArray(entry.tx.items) ? entry.tx.items : [];
      const matchedItems = new Map();
      for (const item of items) {
        const prod = matchSaleItemProduct(item, productsById, productsBySku);
        if (!prod) continue;
        const qty = saleItemQty(item, prod, isExtraSheet);
        if (qty <= 0) continue;
        matchedItems.set(prod.id, round((matchedItems.get(prod.id) || 0) + qty));
        salesFromMonthStart.set(prod.id, round((salesFromMonthStart.get(prod.id) || 0) + qty));
      }
      if (matchedItems.size > 0 && entry.dt <= monthEnd) {
        for (const pid of matchedItems.keys()) activeInMonth.add(pid);
        const day = entry.dt.getDate();
        const week = weeks.find(w => day >= w.startDay && day <= w.endDay) || weeks[3];
        week.sales.push({
          id: entry.tx.id || '',
          customer: entry.tx.customer || 'Cliente',
          dateStr: `${String(day).padStart(2, '0')}/${String(monthIndex + 1).padStart(2, '0')}`,
          qtyByProduct: matchedItems,
          netTotal: round(Number(entry.tx.total) || 0, 2),
          paymentMethod: entry.tx.paymentMethod || ''
        });
      }
    }

    const rows = sheetProducts
      .filter(p => currentPhysicalQty(p, isExtraSheet) > 0 || activeInMonth.has(p.id))
      .sort((a, b) => String(a.categoryName || a.category || '').localeCompare(String(b.categoryName || b.category || '')) || String(a.sku || '').localeCompare(String(b.sku || '')))
      .map(p => {
        const curr = currentPhysicalQty(p, isExtraSheet);
        const pSince = purchasesFromMonthStart.get(p.id) || 0;
        const sSince = salesFromMonthStart.get(p.id) || 0;
        const initialQty = round(curr - pSince + sSince);
        return {
          id: p.id,
          sku: p.sku || p.id,
          name: p.name || '',
          category: p.categoryName || p.category || '',
          unitCost: productUnitCost(p, isExtraSheet),
          initialQty,
          currentQty: curr
        };
      });

    return { weeks, rows, isExtraSheet, monthName: MONTH_NAMES[monthIndex], year };
  }

  function renderWorksheetXml(sheetName, model) {
    const { weeks, rows, isExtraSheet, monthName, year } = model;
    const unitLabel = isExtraSheet ? 'u.' : 'g';
    const qtyFmt = isExtraSheet ? 'QtyInt' : 'QtyDec';

    // Build flat column descriptor so R1C1 formulas are exact
    const cols = [
      { kind: 'sku', width: 85 },
      { kind: 'name', width: 195 },
      { kind: 'cost', width: 90 },
      { kind: 'initial', width: 90 }
    ];

    const weekMeta = [];
    for (let wi = 0; wi < weeks.length; wi++) {
      const w = weeks[wi];
      const prevFinalCol = wi === 0 ? 4 : weekMeta[wi - 1].finalCol;
      const pStartCol = cols.length + 1;
      for (const po of w.purchases) cols.push({ kind: 'purchase', week: wi, po, width: 78 });
      const pEndCol = cols.length;
      const totalPurchasesCol = cols.length + 1;
      cols.push({ kind: 'totalPurchases', week: wi, pStartCol, pEndCol, width: 88 });

      const sStartCol = cols.length + 1;
      for (const tx of w.sales) cols.push({ kind: 'sale', week: wi, tx, width: 78 });
      const sEndCol = cols.length;
      const totalSalesCol = cols.length + 1;
      cols.push({ kind: 'totalSales', week: wi, sStartCol, sEndCol, width: 85 });

      const totalSalesCostCol = cols.length + 1;
      cols.push({ kind: 'totalSalesCost', week: wi, totalSalesCol, width: 95 });

      const finalCol = cols.length + 1;
      cols.push({ kind: 'final', week: wi, prevFinalCol, totalPurchasesCol, totalSalesCol, width: 90 });

      weekMeta.push({ totalPurchasesCol, totalSalesCol, totalSalesCostCol, finalCol });
    }

    const monthSalesQtyCol = cols.length + 1;
    cols.push({ kind: 'monthSalesQty', width: 95 });
    const monthSalesCostCol = cols.length + 1;
    cols.push({ kind: 'monthSalesCost', monthSalesQtyCol, width: 105 });
    const monthPurchasesQtyCol = cols.length + 1;
    cols.push({ kind: 'monthPurchasesQty', width: 95 });

    const colXml = cols.map(c => `<Column ss:AutoFitWidth="0" ss:Width="${c.width}"/>`).join('');

    // Header rows (Rows 1..5, frozen)
    const row1Cells = [
      `<Cell ss:StyleID="HdrBase"><Data ss:Type="String">COD</Data></Cell>`,
      `<Cell ss:StyleID="HdrBase"><Data ss:Type="String">CONTROL ${escapeXml(monthName.toUpperCase())} ${year} (${unitLabel})</Data></Cell>`,
      `<Cell ss:StyleID="HdrBase"><Data ss:Type="String">Costo/${unitLabel}</Data></Cell>`,
      `<Cell ss:StyleID="HdrYellow"><Data ss:Type="String">Inv. Inicial</Data></Cell>`
    ];
    const row2Cells = [
      `<Cell ss:StyleID="HdrSub"/>`,
      `<Cell ss:StyleID="HdrSub"><Data ss:Type="String">Documento / Tercero</Data></Cell>`,
      `<Cell ss:StyleID="HdrSub"/>`,
      `<Cell ss:StyleID="HdrYellowSub"><Data ss:Type="String">${unitLabel}</Data></Cell>`
    ];
    const row3Cells = [
      `<Cell ss:StyleID="HdrSub"/>`,
      `<Cell ss:StyleID="HdrSub"><Data ss:Type="String">Fecha</Data></Cell>`,
      `<Cell ss:StyleID="HdrSub"/>`,
      `<Cell ss:StyleID="HdrYellowSub"/>`
    ];
    const row4Cells = [
      `<Cell ss:StyleID="HdrSub"/>`,
      `<Cell ss:StyleID="HdrSub"><Data ss:Type="String">Producto</Data></Cell>`,
      `<Cell ss:StyleID="HdrSub"/>`,
      `<Cell ss:StyleID="HdrYellowSub"><Data ss:Type="String">${unitLabel}</Data></Cell>`
    ];

    for (let i = 4; i < cols.length; i++) {
      const c = cols[i];
      if (c.kind === 'purchase') {
        row1Cells.push(`<Cell ss:StyleID="HdrOrange"><Data ss:Type="String">${escapeXml(c.po.id)}</Data></Cell>`);
        row2Cells.push(`<Cell ss:StyleID="HdrOrangeSub"><Data ss:Type="String">${escapeXml(c.po.supplier)}</Data></Cell>`);
        row3Cells.push(`<Cell ss:StyleID="HdrOrangeSub"><Data ss:Type="String">${escapeXml(c.po.dateStr)}</Data></Cell>`);
        row4Cells.push(`<Cell ss:StyleID="HdrOrangeSub"><Data ss:Type="String">Compra (${unitLabel})</Data></Cell>`);
      } else if (c.kind === 'totalPurchases') {
        row1Cells.push(`<Cell ss:StyleID="HdrOrangeBold"><Data ss:Type="String">${escapeXml(weeks[c.week].label)}</Data></Cell>`);
        row2Cells.push(`<Cell ss:StyleID="HdrOrangeBold"><Data ss:Type="String">TOTAL COMPRAS</Data></Cell>`);
        row3Cells.push(`<Cell ss:StyleID="HdrOrangeSub"/>`);
        row4Cells.push(`<Cell ss:StyleID="HdrOrangeSub"><Data ss:Type="String">${unitLabel}</Data></Cell>`);
      } else if (c.kind === 'sale') {
        row1Cells.push(`<Cell ss:StyleID="HdrCyan"><Data ss:Type="String">${escapeXml(c.tx.id)}</Data></Cell>`);
        row2Cells.push(`<Cell ss:StyleID="HdrCyanSub"><Data ss:Type="String">${escapeXml(c.tx.customer)}</Data></Cell>`);
        row3Cells.push(`<Cell ss:StyleID="HdrCyanSub"><Data ss:Type="String">${escapeXml(c.tx.dateStr)}</Data></Cell>`);
        row4Cells.push(`<Cell ss:StyleID="HdrCyanSub"><Data ss:Type="String">Venta (${unitLabel})</Data></Cell>`);
      } else if (c.kind === 'totalSales') {
        row1Cells.push(`<Cell ss:StyleID="HdrCyanBold"><Data ss:Type="String">${escapeXml(weeks[c.week].label)}</Data></Cell>`);
        row2Cells.push(`<Cell ss:StyleID="HdrCyanBold"><Data ss:Type="String">TOTAL VENTAS</Data></Cell>`);
        row3Cells.push(`<Cell ss:StyleID="HdrCyanSub"/>`);
        row4Cells.push(`<Cell ss:StyleID="HdrCyanSub"><Data ss:Type="String">${unitLabel}</Data></Cell>`);
      } else if (c.kind === 'totalSalesCost') {
        row1Cells.push(`<Cell ss:StyleID="HdrCyanBold"><Data ss:Type="String">COSTO VENTA</Data></Cell>`);
        row2Cells.push(`<Cell ss:StyleID="HdrCyanSub"><Data ss:Type="String">Sem ${c.week + 1}</Data></Cell>`);
        row3Cells.push(`<Cell ss:StyleID="HdrCyanSub"/>`);
        row4Cells.push(`<Cell ss:StyleID="HdrCyanSub"><Data ss:Type="String">COP</Data></Cell>`);
      } else if (c.kind === 'final') {
        row1Cells.push(`<Cell ss:StyleID="HdrYellow"><Data ss:Type="String">INV. FINAL</Data></Cell>`);
        row2Cells.push(`<Cell ss:StyleID="HdrYellowSub"><Data ss:Type="String">Sem ${c.week + 1}</Data></Cell>`);
        row3Cells.push(`<Cell ss:StyleID="HdrYellowSub"/>`);
        row4Cells.push(`<Cell ss:StyleID="HdrYellowSub"><Data ss:Type="String">${unitLabel}</Data></Cell>`);
      } else if (c.kind === 'monthSalesQty') {
        row1Cells.push(`<Cell ss:StyleID="HdrGray"><Data ss:Type="String">RESUMEN MES</Data></Cell>`);
        row2Cells.push(`<Cell ss:StyleID="HdrGray"><Data ss:Type="String">TOTAL VENTAS</Data></Cell>`);
        row3Cells.push(`<Cell ss:StyleID="HdrGray"/>`);
        row4Cells.push(`<Cell ss:StyleID="HdrGray"><Data ss:Type="String">${unitLabel}</Data></Cell>`);
      } else if (c.kind === 'monthSalesCost') {
        row1Cells.push(`<Cell ss:StyleID="HdrGray"><Data ss:Type="String">RESUMEN MES</Data></Cell>`);
        row2Cells.push(`<Cell ss:StyleID="HdrGray"><Data ss:Type="String">COSTO TOTAL</Data></Cell>`);
        row3Cells.push(`<Cell ss:StyleID="HdrGray"/>`);
        row4Cells.push(`<Cell ss:StyleID="HdrGray"><Data ss:Type="String">COP</Data></Cell>`);
      } else if (c.kind === 'monthPurchasesQty') {
        row1Cells.push(`<Cell ss:StyleID="HdrGreen"><Data ss:Type="String">RESUMEN MES</Data></Cell>`);
        row2Cells.push(`<Cell ss:StyleID="HdrGreen"><Data ss:Type="String">TOTAL COMPRAS</Data></Cell>`);
        row3Cells.push(`<Cell ss:StyleID="HdrGreen"/>`);
        row4Cells.push(`<Cell ss:StyleID="HdrGreen"><Data ss:Type="String">${unitLabel}</Data></Cell>`);
      }
    }

    const firstDataRow = 5;
    const dataRowsXml = rows.map(p => {
      const cells = cols.map((c, idx) => {
        const colNum = idx + 1;
        if (c.kind === 'sku') return `<Cell ss:StyleID="TextCell"><Data ss:Type="String">${escapeXml(p.sku)}</Data></Cell>`;
        if (c.kind === 'name') return `<Cell ss:StyleID="TextCell"><Data ss:Type="String">${escapeXml(p.name)}</Data></Cell>`;
        if (c.kind === 'cost') return `<Cell ss:StyleID="Money"><Data ss:Type="Number">${p.unitCost}</Data></Cell>`;
        if (c.kind === 'initial') return `<Cell ss:StyleID="${qtyFmt}Yellow"><Data ss:Type="Number">${p.initialQty}</Data></Cell>`;
        if (c.kind === 'purchase') {
          const val = c.po.productId === p.id ? c.po.qty : 0;
          return val > 0 ? `<Cell ss:StyleID="${qtyFmt}"><Data ss:Type="Number">${val}</Data></Cell>` : `<Cell ss:StyleID="${qtyFmt}"/>`;
        }
        if (c.kind === 'totalPurchases') {
          if (c.pEndCol < c.pStartCol) return `<Cell ss:StyleID="${qtyFmt}Orange"><Data ss:Type="Number">0</Data></Cell>`;
          const left = c.pStartCol - colNum;
          const right = c.pEndCol - colNum;
          return `<Cell ss:StyleID="${qtyFmt}Orange" ss:Formula="=SUM(RC[${left}]:RC[${right}])"><Data ss:Type="Number">0</Data></Cell>`;
        }
        if (c.kind === 'sale') {
          const val = c.tx.qtyByProduct.get(p.id) || 0;
          return val > 0 ? `<Cell ss:StyleID="${qtyFmt}"><Data ss:Type="Number">${val}</Data></Cell>` : `<Cell ss:StyleID="${qtyFmt}"/>`;
        }
        if (c.kind === 'totalSales') {
          if (c.sEndCol < c.sStartCol) return `<Cell ss:StyleID="${qtyFmt}Cyan"><Data ss:Type="Number">0</Data></Cell>`;
          const left = c.sStartCol - colNum;
          const right = c.sEndCol - colNum;
          return `<Cell ss:StyleID="${qtyFmt}Cyan" ss:Formula="=SUM(RC[${left}]:RC[${right}])"><Data ss:Type="Number">0</Data></Cell>`;
        }
        if (c.kind === 'totalSalesCost') {
          return `<Cell ss:StyleID="Money" ss:Formula="=RC3*RC[${c.totalSalesCol - colNum}]"><Data ss:Type="Number">0</Data></Cell>`;
        }
        if (c.kind === 'final') {
          return `<Cell ss:StyleID="${qtyFmt}Yellow" ss:Formula="=RC[${c.prevFinalCol - colNum}]+RC[${c.totalPurchasesCol - colNum}]-RC[${c.totalSalesCol - colNum}]"><Data ss:Type="Number">0</Data></Cell>`;
        }
        if (c.kind === 'monthSalesQty') {
          const refs = weekMeta.map(w => `RC[${w.totalSalesCol - colNum}]`).join('+');
          return `<Cell ss:StyleID="${qtyFmt}Gray" ss:Formula="=${refs}"><Data ss:Type="Number">0</Data></Cell>`;
        }
        if (c.kind === 'monthSalesCost') {
          return `<Cell ss:StyleID="MoneyGray" ss:Formula="=RC3*RC[${c.monthSalesQtyCol - colNum}]"><Data ss:Type="Number">0</Data></Cell>`;
        }
        if (c.kind === 'monthPurchasesQty') {
          const refs = weekMeta.map(w => `RC[${w.totalPurchasesCol - colNum}]`).join('+');
          return `<Cell ss:StyleID="${qtyFmt}Green" ss:Formula="=${refs}"><Data ss:Type="Number">0</Data></Cell>`;
        }
        return `<Cell/>`;
      });
      return `<Row ss:Height="18">${cells.join('')}</Row>`;
    }).join('');

    const rowCount = rows.length;
    const sumUp = rowCount > 0 ? `=SUM(R[-${rowCount}]C:R[-1]C)` : '=0';

    // Footer rows: Total cantidades, Neto Facturas, Utilidad, Metodo de pago
    const totQtyCells = cols.map((c, idx) => {
      if (idx === 0) return `<Cell ss:StyleID="FooterBold"/>`;
      if (idx === 1) return `<Cell ss:StyleID="FooterBold"><Data ss:Type="String">TOTAL CANTIDADES (${unitLabel})</Data></Cell>`;
      if (idx === 2) return `<Cell ss:StyleID="FooterBold"/>`;
      const isMoney = c.kind === 'totalSalesCost' || c.kind === 'monthSalesCost';
      const style = isMoney ? 'MoneyBold' : `${qtyFmt}Bold`;
      return `<Cell ss:StyleID="${style}" ss:Formula="${sumUp}"><Data ss:Type="Number">0</Data></Cell>`;
    });

    const netRowCells = cols.map((c, idx) => {
      const colNum = idx + 1;
      if (idx === 0) return `<Cell ss:StyleID="FooterBlue"/>`;
      if (idx === 1) return `<Cell ss:StyleID="FooterBlue"><Data ss:Type="String">NETO FACTURAS (COP)</Data></Cell>`;
      if (c.kind === 'purchase') return `<Cell ss:StyleID="MoneyBlue"><Data ss:Type="Number">${c.po.netTotal}</Data></Cell>`;
      if (c.kind === 'totalPurchases') {
        if (c.pEndCol < c.pStartCol) return `<Cell ss:StyleID="MoneyBlue"><Data ss:Type="Number">0</Data></Cell>`;
        return `<Cell ss:StyleID="MoneyBlue" ss:Formula="=SUM(RC[${c.pStartCol - colNum}]:RC[${c.pEndCol - colNum}])"><Data ss:Type="Number">0</Data></Cell>`;
      }
      if (c.kind === 'sale') return `<Cell ss:StyleID="MoneyBlue"><Data ss:Type="Number">${c.tx.netTotal}</Data></Cell>`;
      if (c.kind === 'totalSales') {
        if (c.sEndCol < c.sStartCol) return `<Cell ss:StyleID="MoneyBlue"><Data ss:Type="Number">0</Data></Cell>`;
        return `<Cell ss:StyleID="MoneyBlue" ss:Formula="=SUM(RC[${c.sStartCol - colNum}]:RC[${c.sEndCol - colNum}])"><Data ss:Type="Number">0</Data></Cell>`;
      }
      if (c.kind === 'totalSalesCost') return `<Cell ss:StyleID="MoneyBlue" ss:Formula="=R[-1]C"><Data ss:Type="Number">0</Data></Cell>`;
      if (c.kind === 'monthSalesQty') {
        const refs = weekMeta.map(w => `RC[${w.totalSalesCol - colNum}]`).join('+');
        return `<Cell ss:StyleID="MoneyBlue" ss:Formula="=${refs}"><Data ss:Type="Number">0</Data></Cell>`;
      }
      if (c.kind === 'monthSalesCost') return `<Cell ss:StyleID="MoneyBlue" ss:Formula="=R[-1]C"><Data ss:Type="Number">0</Data></Cell>`;
      if (c.kind === 'monthPurchasesQty') {
        const refs = weekMeta.map(w => `RC[${w.totalPurchasesCol - colNum}]`).join('+');
        return `<Cell ss:StyleID="MoneyBlue" ss:Formula="=${refs}"><Data ss:Type="Number">0</Data></Cell>`;
      }
      return `<Cell ss:StyleID="FooterBlue"/>`;
    });

    const profitRowCells = cols.map((c, idx) => {
      const colNum = idx + 1;
      if (idx === 0) return `<Cell ss:StyleID="FooterBold"/>`;
      if (idx === 1) return `<Cell ss:StyleID="FooterBold"><Data ss:Type="String">UTILIDAD BRUTA (COP)</Data></Cell>`;
      if (c.kind === 'totalSalesCost') {
        return `<Cell ss:StyleID="MoneyBold" ss:Formula="=R[-1]C[${c.totalSalesCol - colNum}]-R[-1]C"><Data ss:Type="Number">0</Data></Cell>`;
      }
      if (c.kind === 'monthSalesCost') {
        return `<Cell ss:StyleID="MoneyBold" ss:Formula="=R[-1]C[${monthSalesQtyCol - colNum}]-R[-1]C"><Data ss:Type="Number">0</Data></Cell>`;
      }
      return `<Cell ss:StyleID="FooterBold"/>`;
    });

    const payMethodCells = cols.map((c, idx) => {
      if (idx === 1) return `<Cell ss:StyleID="TextMuted"><Data ss:Type="String">FORMA DE PAGO</Data></Cell>`;
      if (c.kind === 'purchase') return `<Cell ss:StyleID="TextMuted"><Data ss:Type="String">${escapeXml(c.po.paymentMethod)}</Data></Cell>`;
      if (c.kind === 'sale') return `<Cell ss:StyleID="TextMuted"><Data ss:Type="String">${escapeXml(c.tx.paymentMethod)}</Data></Cell>`;
      return `<Cell/>`;
    });

    return ` <Worksheet ss:Name="${escapeXml(sheetName)}">
  <Table>
   ${colXml}
   <Row ss:Height="20">${row1Cells.join('')}</Row>
   <Row ss:Height="18">${row2Cells.join('')}</Row>
   <Row ss:Height="18">${row3Cells.join('')}</Row>
   <Row ss:Height="18">${row4Cells.join('')}</Row>
   ${dataRowsXml}
   <Row ss:Height="20">${totQtyCells.join('')}</Row>
   <Row ss:Height="20">${netRowCells.join('')}</Row>
   <Row ss:Height="20">${profitRowCells.join('')}</Row>
   <Row ss:Height="18">${payMethodCells.join('')}</Row>
  </Table>
  <WorksheetOptions xmlns="urn:schemas-microsoft-com:office:excel">
   <FreezePanes/><FrozenNoSplit/>
   <SplitHorizontal>4</SplitHorizontal><TopRowBottomPane>${firstDataRow - 1}</TopRowBottomPane>
   <SplitVertical>3</SplitVertical><LeftColumnRightPane>3</LeftColumnRightPane>
   <ActivePane>0</ActivePane>
  </WorksheetOptions>
 </Worksheet>`;
  }

  function buildMonthlyControlWorkbook(data, { year, monthIndex }) {
    const generalModel = buildSheetModel(data || {}, { year, monthIndex, isExtraSheet: false });
    const extrasModel = buildSheetModel(data || {}, { year, monthIndex, isExtraSheet: true });

    const xml = `<?xml version="1.0"?>
<?mso-application progid="Excel.Sheet"?>
<Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet"
 xmlns:o="urn:schemas-microsoft-com:office:office"
 xmlns:x="urn:schemas-microsoft-com:office:excel"
 xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet">
 <Styles>
  <Style ss:ID="Default" ss:Name="Normal"><Alignment ss:Vertical="Center"/><Font ss:FontName="Calibri" ss:Size="10"/></Style>
  <Style ss:ID="HdrBase"><Alignment ss:Horizontal="Center" ss:Vertical="Center" ss:WrapText="1"/><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1"/></Borders><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1"/><Interior ss:Color="#E2E8F0" ss:Pattern="Solid"/></Style>
  <Style ss:ID="HdrSub"><Alignment ss:Horizontal="Center" ss:Vertical="Center"/><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1"/></Borders><Font ss:FontName="Calibri" ss:Size="9" ss:Bold="1"/><Interior ss:Color="#F1F5F9" ss:Pattern="Solid"/></Style>
  <Style ss:ID="HdrYellow"><Alignment ss:Horizontal="Center" ss:Vertical="Center"/><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1"/></Borders><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1"/><Interior ss:Color="#FFFFCC" ss:Pattern="Solid"/></Style>
  <Style ss:ID="HdrYellowSub"><Alignment ss:Horizontal="Center" ss:Vertical="Center"/><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1"/></Borders><Font ss:FontName="Calibri" ss:Size="9" ss:Bold="1"/><Interior ss:Color="#FFFFCC" ss:Pattern="Solid"/></Style>
  <Style ss:ID="HdrOrange"><Alignment ss:Horizontal="Center" ss:Vertical="Center"/><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1"/></Borders><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1"/><Interior ss:Color="#FF9900" ss:Pattern="Solid"/></Style>
  <Style ss:ID="HdrOrangeSub"><Alignment ss:Horizontal="Center" ss:Vertical="Center" ss:WrapText="1"/><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1"/></Borders><Font ss:FontName="Calibri" ss:Size="9"/><Interior ss:Color="#FDE68A" ss:Pattern="Solid"/></Style>
  <Style ss:ID="HdrOrangeBold"><Alignment ss:Horizontal="Center" ss:Vertical="Center"/><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1"/></Borders><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1"/><Interior ss:Color="#FF9900" ss:Pattern="Solid"/></Style>
  <Style ss:ID="HdrCyan"><Alignment ss:Horizontal="Center" ss:Vertical="Center"/><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1"/></Borders><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1"/><Interior ss:Color="#CCFFFF" ss:Pattern="Solid"/></Style>
  <Style ss:ID="HdrCyanSub"><Alignment ss:Horizontal="Center" ss:Vertical="Center" ss:WrapText="1"/><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1"/></Borders><Font ss:FontName="Calibri" ss:Size="9"/><Interior ss:Color="#E0F2FE" ss:Pattern="Solid"/></Style>
  <Style ss:ID="HdrCyanBold"><Alignment ss:Horizontal="Center" ss:Vertical="Center"/><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1"/></Borders><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1"/><Interior ss:Color="#00B0F0" ss:Pattern="Solid"/></Style>
  <Style ss:ID="HdrGray"><Alignment ss:Horizontal="Center" ss:Vertical="Center"/><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1"/></Borders><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1"/><Interior ss:Color="#C0C0C0" ss:Pattern="Solid"/></Style>
  <Style ss:ID="HdrGreen"><Alignment ss:Horizontal="Center" ss:Vertical="Center"/><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1"/></Borders><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1"/><Interior ss:Color="#CCFFCC" ss:Pattern="Solid"/></Style>
  <Style ss:ID="TextCell"><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/></Borders></Style>
  <Style ss:ID="TextMuted"><Font ss:FontName="Calibri" ss:Size="9" ss:Color="#475569"/></Style>
  <Style ss:ID="Money"><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/></Borders><NumberFormat ss:Format="#,##0"/></Style>
  <Style ss:ID="MoneyGray"><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#CBD5E1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#CBD5E1"/></Borders><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1"/><Interior ss:Color="#E2E8F0" ss:Pattern="Solid"/><NumberFormat ss:Format="#,##0"/></Style>
  <Style ss:ID="MoneyBold"><Borders><Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/></Borders><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1"/><NumberFormat ss:Format="#,##0"/></Style>
  <Style ss:ID="MoneyBlue"><Borders><Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/></Borders><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1"/><Interior ss:Color="#00B0F0" ss:Pattern="Solid"/><NumberFormat ss:Format="#,##0"/></Style>
  <Style ss:ID="QtyDec"><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/></Borders><NumberFormat ss:Format="#,##0.00"/></Style>
  <Style ss:ID="QtyDecYellow"><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#CBD5E1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#CBD5E1"/></Borders><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1"/><Interior ss:Color="#FFFFCC" ss:Pattern="Solid"/><NumberFormat ss:Format="#,##0.00"/></Style>
  <Style ss:ID="QtyDecOrange"><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#CBD5E1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#CBD5E1"/></Borders><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1"/><Interior ss:Color="#FDE68A" ss:Pattern="Solid"/><NumberFormat ss:Format="#,##0.00"/></Style>
  <Style ss:ID="QtyDecCyan"><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#CBD5E1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#CBD5E1"/></Borders><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1"/><Interior ss:Color="#CCFFFF" ss:Pattern="Solid"/><NumberFormat ss:Format="#,##0.00"/></Style>
  <Style ss:ID="QtyDecGray"><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#CBD5E1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#CBD5E1"/></Borders><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1"/><Interior ss:Color="#E2E8F0" ss:Pattern="Solid"/><NumberFormat ss:Format="#,##0.00"/></Style>
  <Style ss:ID="QtyDecGreen"><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#CBD5E1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#CBD5E1"/></Borders><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1"/><Interior ss:Color="#CCFFCC" ss:Pattern="Solid"/><NumberFormat ss:Format="#,##0.00"/></Style>
  <Style ss:ID="QtyDecBold"><Borders><Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/></Borders><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1"/><NumberFormat ss:Format="#,##0.00"/></Style>
  <Style ss:ID="QtyInt"><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#E2E8F0"/></Borders><NumberFormat ss:Format="#,##0"/></Style>
  <Style ss:ID="QtyIntYellow"><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#CBD5E1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#CBD5E1"/></Borders><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1"/><Interior ss:Color="#FFFFCC" ss:Pattern="Solid"/><NumberFormat ss:Format="#,##0"/></Style>
  <Style ss:ID="QtyIntOrange"><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#CBD5E1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#CBD5E1"/></Borders><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1"/><Interior ss:Color="#FDE68A" ss:Pattern="Solid"/><NumberFormat ss:Format="#,##0"/></Style>
  <Style ss:ID="QtyIntCyan"><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#CBD5E1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#CBD5E1"/></Borders><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1"/><Interior ss:Color="#CCFFFF" ss:Pattern="Solid"/><NumberFormat ss:Format="#,##0"/></Style>
  <Style ss:ID="QtyIntGray"><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#CBD5E1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#CBD5E1"/></Borders><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1"/><Interior ss:Color="#E2E8F0" ss:Pattern="Solid"/><NumberFormat ss:Format="#,##0"/></Style>
  <Style ss:ID="QtyIntGreen"><Borders><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#CBD5E1"/><Border ss:Position="Right" ss:LineStyle="Continuous" ss:Weight="1" ss:Color="#CBD5E1"/></Borders><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1"/><Interior ss:Color="#CCFFCC" ss:Pattern="Solid"/><NumberFormat ss:Format="#,##0"/></Style>
  <Style ss:ID="QtyIntBold"><Borders><Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/></Borders><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1"/><NumberFormat ss:Format="#,##0"/></Style>
  <Style ss:ID="FooterBold"><Borders><Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/></Borders><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1"/></Style>
  <Style ss:ID="FooterBlue"><Borders><Border ss:Position="Top" ss:LineStyle="Continuous" ss:Weight="1"/><Border ss:Position="Bottom" ss:LineStyle="Continuous" ss:Weight="1"/></Borders><Font ss:FontName="Calibri" ss:Size="10" ss:Bold="1"/><Interior ss:Color="#00B0F0" ss:Pattern="Solid"/></Style>
 </Styles>
${renderWorksheetXml('Control Inventario (g)', generalModel)}
${renderWorksheetXml('Control Extras (u)', extrasModel)}
</Workbook>`;

    return {
      xml,
      filename: `Control_Mensual_${MONTH_NAMES[monthIndex]}_${year}_CharlesJoyas`,
      generalRows: generalModel.rows.length,
      extrasRows: extrasModel.rows.length,
      generalModel,
      extrasModel
    };
  }

  return { MONTH_NAMES, buildWeeklyBuckets, buildSheetModel, buildMonthlyControlWorkbook };
});
