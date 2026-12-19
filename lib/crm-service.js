'use strict';

const crypto = require('crypto');

const STAGES = ['nuevo', 'cotizando', 'separe', 'cerrado', 'perdido'];
const STAGE_LABELS = {
  nuevo: 'Nuevo Lead',
  cotizando: 'Cotizando',
  separe: 'Separe / Reserva',
  cerrado: 'Cerrado',
  perdido: 'Perdido'
};

const DEFAULT_SETTINGS = {
  id: 'default',
  botEnabled: true,
  sandboxMode: true,
  phoneNumberId: '',
  wabaId: '',
  verifyToken: '',
  accessToken: '',
  appSecret: '',
  igEnabled: true,
  igAccountId: '',
  igAccessToken: '',
  igVerifyToken: '',
  igAppSecret: '',
  botName: 'Asesor Virtual Charles Joyas',
  botGreeting: '¡Hola! Bienvenido a Charles Joyas SAS. ¿En qué joya o peso estás interesado hoy?',
  botInstructions: 'Responde con amabilidad, elegancia y brevedad. Muestra referencias y pesos disponibles sin dar precios por defecto; solo si el cliente pregunta por precio o valor, da un estimado aproximado.',
  botGramRates: {},
  lastAiAudit: null,
  updatedAt: null
};

function sanitizeBotGramRates(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim().slice(0, 80);
    const num = Math.round(Number(v) || 0);
    if (key && num > 0 && Number.isFinite(num)) out[key] = num;
  }
  return out;
}

function fail(status, message, code) {
  return Object.assign(new Error(message), { status, code });
}

function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D+/g, '');
  if (!digits) return '';
  if (digits.length === 10 && digits.startsWith('3')) return `57${digits}`;
  return digits;
}

function phoneTail(raw) {
  const digits = normalizePhone(raw);
  return digits.length >= 10 ? digits.slice(-10) : digits;
}

function maskSecret(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (raw.length <= 6) return '••••••';
  return `${raw.slice(0, 3)}••••${raw.slice(-4)}`;
}

function sanitizeSettings(settings = {}, env = process.env) {
  const accessToken = String(settings.accessToken || env.WHATSAPP_ACCESS_TOKEN || '').trim();
  const verifyToken = String(settings.verifyToken || env.WHATSAPP_VERIFY_TOKEN || '').trim();
  const appSecret = String(settings.appSecret || env.WHATSAPP_APP_SECRET || '').trim();
  const phoneNumberId = String(settings.phoneNumberId || env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
  const wabaId = String(settings.wabaId || env.WHATSAPP_WABA_ID || '').trim();
  const igAccessToken = String(settings.igAccessToken || env.INSTAGRAM_ACCESS_TOKEN || '').trim();
  const igVerifyToken = String(settings.igVerifyToken || env.INSTAGRAM_VERIFY_TOKEN || verifyToken).trim();
  const igAppSecret = String(settings.igAppSecret || env.INSTAGRAM_APP_SECRET || appSecret).trim();
  const igAccountId = String(settings.igAccountId || env.INSTAGRAM_ACCOUNT_ID || '').trim();
  return {
    botEnabled: settings.botEnabled !== false,
    sandboxMode: settings.sandboxMode !== false,
    phoneNumberId,
    wabaId,
    hasAccessToken: Boolean(accessToken),
    accessTokenPreview: maskSecret(accessToken),
    hasVerifyToken: Boolean(verifyToken),
    verifyTokenPreview: maskSecret(verifyToken),
    hasAppSecret: Boolean(appSecret),
    metaConfigured: Boolean(accessToken && phoneNumberId),
    igEnabled: settings.igEnabled !== false,
    igAccountId,
    hasIgAccessToken: Boolean(igAccessToken),
    igAccessTokenPreview: maskSecret(igAccessToken),
    hasIgVerifyToken: Boolean(igVerifyToken),
    igVerifyTokenPreview: maskSecret(igVerifyToken),
    hasIgAppSecret: Boolean(igAppSecret),
    igConfigured: Boolean(igAccessToken),
    botName: String(settings.botName || DEFAULT_SETTINGS.botName),
    botGreeting: String(settings.botGreeting || DEFAULT_SETTINGS.botGreeting),
    botInstructions: String(settings.botInstructions || DEFAULT_SETTINGS.botInstructions),
    botGramRates: sanitizeBotGramRates(settings.botGramRates),
    lastAiAudit: settings.lastAiAudit || null,
    updatedAt: settings.updatedAt || null
  };
}

function parseDateOnlyEndOfDay(raw) {
  const s = String(raw || '').trim();
  if (!s || /^sin fecha|n\/a$/i.test(s)) return null;
  let match = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) {
    const dt = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 23, 59, 59, 999);
    return Number.isNaN(dt.getTime()) ? null : dt;
  }
  match = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (match) {
    const dt = new Date(Number(match[3]), Number(match[2]) - 1, Number(match[1]), 23, 59, 59, 999);
    return Number.isNaN(dt.getTime()) ? null : dt;
  }
  const dt = new Date(s);
  return Number.isNaN(dt.getTime()) ? null : dt;
}

function summarizeCreditItems(linkedTxs, cc) {
  const names = [];
  const seen = new Set();
  for (const tx of linkedTxs) {
    for (const item of tx?.items || []) {
      const n = String(item?.name || '').trim();
      if (!n || seen.has(n.toLowerCase())) continue;
      seen.add(n.toLowerCase());
      names.push(n);
    }
  }
  if (names.length) {
    return names.length > 3 ? `${names.slice(0, 3).join(', ')} (+${names.length - 3})` : names.join(', ');
  }
  return String(cc?.concept || cc?.notes || cc?.description || '').trim();
}

function matchCustomer(state, phone, explicitCustomerId = '') {
  const customers = Array.isArray(state?.customers) ? state.customers : [];
  let customer = explicitCustomerId ? customers.find(c => c.id === explicitCustomerId) : null;
  const tail = phoneTail(phone);
  if (!customer && tail) {
    customer = customers.find(c => phoneTail(c.phone) === tail) || null;
  }
  if (!customer) return null;

  const custNameKey = String(customer.name || '').trim().toLowerCase();
  const custDoc = String(customer.document || '').trim();
  const allTxs = Array.isArray(state.recentTransactions) ? state.recentTransactions : [];
  const custTxs = allTxs.filter(t => {
    if (!t || /reversad|anulad/i.test(t.status || '')) return false;
    const txNameKey = String(t.customer || '').trim().toLowerCase();
    const txDoc = String(t.customerDoc || '').trim();
    return txNameKey === custNameKey || Boolean(custDoc && txDoc && txDoc === custDoc);
  });

  const abonosVentas = (state.abonosVentas || []).filter(ab => ab && !/reversad|anulad/i.test(ab.status || ''));
  const rawActiveCredits = (state.customerCredits || []).filter(cc =>
    cc &&
    String(cc.customer || '').trim().toLowerCase() === custNameKey &&
    !/anulad|saldad/i.test(cc.status || '') &&
    Number(cc.currentBalance) > 0
  );

  const nowMs = Date.now();
  const activeCredits = rawActiveCredits.map(cc => {
    const isSepare = cc.status === 'Plan Separe' || cc.operationType === 'Plan Separe' || /^SEP/i.test(String(cc.id || ''));
    const operationType = isSepare ? 'Plan Separe' : 'Crédito Directo';
    const currentBalance = Math.max(0, Number(cc.currentBalance) || 0);
    const totalGranted = Math.max(0, Number(cc.totalGranted) || currentBalance);

    const txIdSet = new Set();
    if (cc.txId) txIdSet.add(cc.txId);
    for (const id of cc.mergedTxIds || []) {
      if (id) txIdSet.add(id);
    }
    const txIds = [...txIdSet];
    const linkedTxs = allTxs.filter(t => t && txIds.includes(t.id) && !/reversad|anulad/i.test(t.status || ''));
    const itemsSummary = summarizeCreditItems(linkedTxs, cc);

    const custAbonos = abonosVentas.filter(ab => {
      if (ab.creditId) return ab.creditId === cc.id;
      if (txIds.length > 0) return Boolean(ab.invoiceId && (ab.invoiceId === cc.id || txIds.includes(ab.invoiceId)));
      return String(ab.customer || '').trim().toLowerCase() === custNameKey;
    });
    const linkedTx = cc.txId ? linkedTxs.find(t => t.id === cc.txId) : null;
    const initialSepareAbono = isSepare && linkedTx ? (Number(linkedTx.separeAbono) || 0) : 0;

    const abonosSum = custAbonos.reduce((sum, a) => sum + (Number(a.amount) || 0), 0);
    let paidAmount = abonosSum + initialSepareAbono;
    if (totalGranted > currentBalance && paidAmount < (totalGranted - currentBalance)) {
      paidAmount = totalGranted - currentBalance;
    }
    if (totalGranted > 0 && paidAmount > totalGranted) {
      paidAmount = totalGranted;
    }
    const amortizedPct = totalGranted > 0 ? Math.min(100, Math.round((paidAmount / totalGranted) * 100)) : 0;

    const sortedAbonos = [...custAbonos].sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    const latestAbono = sortedAbonos[0] || null;
    let lastAbonoDate = latestAbono ? String(latestAbono.date || '').slice(0, 10) : '';
    let lastAbonoAmount = latestAbono ? (Number(latestAbono.amount) || 0) : 0;
    if (!latestAbono && initialSepareAbono > 0) {
      lastAbonoDate = String(linkedTx?.isoDate || linkedTx?.date || cc.date || '').slice(0, 10);
      lastAbonoAmount = initialSepareAbono;
    }

    const due = parseDateOnlyEndOfDay(cc.dueDate);
    let dueStatus = 'no_date';
    let daysUntilDue = null;
    let daysOverdue = 0;
    if (due) {
      const diffDays = Math.ceil((due.getTime() - nowMs) / 86400000);
      daysUntilDue = diffDays;
      if (diffDays < 0) {
        dueStatus = 'overdue';
        daysOverdue = Math.abs(diffDays);
      } else if (diffDays <= 7) {
        dueStatus = 'near_due';
      } else {
        dueStatus = 'on_time';
      }
    }

    return {
      id: cc.id,
      operationType,
      status: cc.status || operationType,
      totalGranted,
      currentBalance,
      paidAmount,
      amortizedPct,
      dueDate: cc.dueDate || '',
      dueStatus,
      daysUntilDue,
      daysOverdue,
      itemsSummary,
      lastAbonoDate,
      lastAbonoAmount
    };
  });

  const dueOrder = { overdue: 0, near_due: 1, on_time: 2, no_date: 3 };
  activeCredits.sort((a, b) => {
    const oa = dueOrder[a.dueStatus] ?? 3;
    const ob = dueOrder[b.dueStatus] ?? 3;
    if (oa !== ob) return oa - ob;
    if (b.daysOverdue !== a.daysOverdue) return b.daysOverdue - a.daysOverdue;
    return b.currentBalance - a.currentBalance;
  });

  const activeCreditsSum = activeCredits.reduce((s, c) => s + c.currentBalance, 0);
  const creditBalance = Math.max(Number(customer.creditBalance) || 0, activeCreditsSum);
  const creditLimit = Number(customer.creditLimit) || 0;
  const availableCredit = Math.max(0, creditLimit - creditBalance);
  const separeCount = activeCredits.filter(c => c.operationType === 'Plan Separe').length;
  const creditCount = activeCredits.filter(c => c.operationType !== 'Plan Separe').length;
  const hasOverdue = activeCredits.some(c => c.dueStatus === 'overdue');
  const maxDaysOverdue = activeCredits.reduce((m, c) => Math.max(m, c.daysOverdue || 0), 0);
  const totalPurchasesCount = custTxs.length;
  const totalPurchasedAmount = custTxs.reduce((s, t) => s + (Number(t.total) || 0), 0);

  const recentOrders = custTxs
    .slice(0, 5)
    .map(t => ({
      id: t.id,
      date: t.date || t.isoDate || '',
      total: Number(t.total) || 0,
      paymentMethod: t.paymentMethod || '',
      itemsSummary: (t.items || []).map(i => i.name).filter(Boolean).slice(0, 2).join(', ')
    }));

  return {
    id: customer.id,
    name: customer.name,
    phone: customer.phone || '',
    email: customer.email || '',
    address: customer.address || '',
    document: customer.document || '',
    docType: customer.docType || 'CC',
    creditBalance,
    creditLimit,
    availableCredit,
    allowedPaymentMethods: customer.allowedPaymentMethods || [],
    activeCreditsCount: activeCredits.length,
    separeCount,
    creditCount,
    hasOverdue,
    maxDaysOverdue,
    activeCredits,
    totalPurchasesCount,
    totalPurchasedAmount,
    recentOrders
  };
}

function normalizeText(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

function searchVariants(token) {
  const raw = normalizeText(token).replace(/[^a-z0-9-]/g, '');
  const clean = raw.replace(/-/g, '');
  if (!clean && !raw) return [];
  const variants = [];
  if (raw) variants.push(raw);
  if (clean) {
    variants.push(clean);
    if (clean.length > 4 && clean.endsWith('es')) variants.push(clean.slice(0, -2));
    if (clean.length > 3 && clean.endsWith('s')) variants.push(clean.slice(0, -1));
  }
  return [...new Set(variants)];
}

function searchCatalog(state, query = '', limit = 15) {
  const products = Array.isArray(state?.products) ? state.products : [];
  const categories = Array.isArray(state?.categories) ? state.categories : [];
  const rates = state?.store?.metalRates || {};
  const terms = normalizeText(query).trim().split(/\s+/).filter(Boolean);
  const matches = [];
  for (const p of products) {
    if (!p || p.status === 'inactive' || p.archived === true || /-ARCH-\d+$/i.test(String(p.sku || ''))) continue;
    const cat = categories.find(c => String(c.id).toLowerCase() === String(p.category).toLowerCase());
    const catName = p.categoryName || cat?.name || p.category || '';
    const baseText = normalizeText([p.sku, p.name, catName, p.lotCode, p.scrapOrigin, p.goldPurity].filter(Boolean).join(' '));
    const haystack = `${baseText} ${baseText.replace(/-/g, '')}`;
    if (terms.length && !terms.every(t => searchVariants(t).some(v => haystack.includes(v)))) continue;
    const measureType = p.measureType || 'Pesaje';
    const pieceWeight = Number(p.pieceWeight ?? p.weight ?? 0);
    const isUnitWithWeight = measureType !== 'Pesaje' && pieceWeight > 0;
    const weightUnit = p.weightUnit || p.unit || 'g';
    const stock = Number(p.stock) || 0;
    const stockUnits = p.inventoryMode === 'chainLot' ? Number(p.stockUnits || 0) : null;
    let suggestedUnitPrice = 0;
    if (Number(p.price) > 0) {
      suggestedUnitPrice = isUnitWithWeight
        ? Math.round((Number(p.price) / pieceWeight) * 100) / 100
        : Number(p.price);
    } else if (measureType === 'Pesaje') {
      const catKey = normalizeText(`${p.category || ''} ${catName}`);
      if (/nacional|14k/.test(catKey)) suggestedUnitPrice = Number(rates.oro14k || rates.oro18kNacional || 0);
      else if (/925|plata|baliner/.test(catKey)) suggestedUnitPrice = Number(rates.plata925 || rates.balineria || 0);
      else if (/18k|italiano|oro/.test(catKey)) suggestedUnitPrice = Number(rates.oro18k || rates.oro18kItaliano || 0);
    }
    const stockSummary = p.inventoryMode === 'chainLot'
      ? `${stockUnits} cadenas (${stock} g)`
      : isUnitWithWeight
        ? `${stock} u. (${pieceWeight} g/u)`
        : `${stock} ${weightUnit}`;
    matches.push({
      id: p.id,
      sku: p.sku || '',
      name: p.name || '',
      category: p.category || '',
      categoryName: catName,
      measureType,
      weightUnit,
      pieceWeight,
      isUnitWithWeight,
      stock,
      stockUnits,
      stockSummary,
      inventoryMode: p.inventoryMode || 'standard',
      lotCode: p.lotCode || '',
      imageUrl: p.imageUrl || '',
      price: Number(p.price) || 0,
      suggestedUnitPrice,
      available: stock > 0,
      isExtra: Boolean(p.isExtra || cat?.isExtra || cat?.inventoryScope === 'extra')
    });
  }
  matches.sort((a, b) => (b.stock > 0 ? 1 : 0) - (a.stock > 0 ? 1 : 0) || a.name.localeCompare(b.name));
  return matches.slice(0, limit);
}

function toPublicProduct(item, botGramRates = {}) {
  const rates = sanitizeBotGramRates(botGramRates);
  const botRate = Number(rates[item.category] || rates[item.categoryName] || 0);
  const hasGrams = item.measureType === 'Pesaje' || (item.isUnitWithWeight && Number(item.pieceWeight || 0) > 0);
  const hasBotRate = botRate > 0;
  const useBotRate = hasBotRate && hasGrams;
  const unitPrice = useBotRate ? botRate : (hasBotRate && Number(item.price) > 0 ? Number(item.price) : 0);
  const byGram = useBotRate || item.measureType === 'Pesaje' || item.isUnitWithWeight;
  const refWeight = item.measureType === 'Pesaje' ? Number(item.stock || 0) : (item.isUnitWithWeight ? Number(item.pieceWeight || 0) : 1);
  const isLot = item.inventoryMode === 'chainLot';
  const estimatedTotalCop = !isLot && unitPrice > 0 && refWeight > 0 ? Math.round(unitPrice * refWeight) : 0;
  return {
    name: item.name,
    categoryName: item.categoryName,
    measureType: item.measureType,
    availability: item.stock > 0 ? item.stockSummary : 'Agotado',
    stock: item.stock,
    weightUnit: item.isUnitWithWeight ? 'g' : item.weightUnit,
    pieceWeight: item.pieceWeight,
    isUnitWithWeight: item.isUnitWithWeight,
    stockUnits: item.stockUnits,
    price: hasBotRate && !hasGrams ? Number(item.price || 0) : 0,
    suggestedUnitPrice: useBotRate ? botRate : 0,
    priceUnit: byGram ? 'por gramo (/g)' : 'por unidad (/u.)',
    estimatedTotalCop,
    ...(useBotRate ? { botGramRateApplied: botRate } : {}),
    ...(item.imageUrl ? { photoUrl: item.imageUrl } : {})
  };
}

function extractPhotoTags(text, validUrls) {
  const validSet = validUrls instanceof Set ? validUrls : new Set(validUrls || []);
  const photoUrls = [];
  const cleaned = String(text || '').replace(/\[\[FOTO:\s*(https:\/\/[^\s\]]+)\s*\]\]/gi, (_, url) => {
    const cleanUrl = String(url || '').trim();
    if (validSet.has(cleanUrl) && !photoUrls.includes(cleanUrl) && photoUrls.length < 2) {
      photoUrls.push(cleanUrl);
    }
    return '';
  }).replace(/\n{3,}/g, '\n\n').trim();
  return { text: cleaned, photoUrls };
}

function guardUnbackedPhotoPromise(text, { availablePhotosCount = 0 } = {}) {
  const raw = String(text || '').trim();
  if (!raw) return { text: raw, forcedHandoff: false };
  const norm = normalizeText(raw);
  const promisesPhoto = /\b(aqui\s+(tienes|te\s+dejo|lo\s+puedes\s+ver|la\s+puedes\s+ver|los\s+puedes\s+ver|las\s+puedes\s+ver)|te\s+(envio|comparto|mando|muestro)\s+(las?|el|los|unas?|estas?|esas?)?\s*(fotos?|imagenes?)|ya\s+te\s+(las?|lo)\s+(envio|mando)|en\s+un\s+momento\s+te\s+(envi|mand)\w*\s+(las?|unas?|estas?|esas?)?\s*(fotos?|imagenes?)|te\s+voy\s+a\s+(enviar|mandar|mostrar)\s+(las?|unas?|estas?|esas?)?\s*(fotos?|imagenes?))\b/i.test(norm);
  if (promisesPhoto) {
    return {
      text: '¡Con gusto! Ya le pasamos tu consulta a un asesor para que te comparta las fotos y detalles por aquí en un momento ✨',
      forcedHandoff: true
    };
  }
  if (availablePhotosCount === 0 && /\b(te\s+gustaria|quieres|deseas)\s+(que\s+te\s+(envie|mande|muestre|comparta)\s+|ver\s+)?(algun[oa]?s?\s+)?(en\s+)?(fotos?|imagenes?)\b/i.test(norm)) {
    const sanitized = raw
      .replace(/¿?\s*(?:te\s+gustar[ií]a|quieres|deseas)\s+(?:que\s+te\s+(?:env[ií]e|mande|muestre|comparta)\s+|ver\s+)?(?:algun[oa]?s?\s+)?(?:en\s+)?(?:fotos?|im[aá]genes?)[^?\n]*\??/gi, '¿Te gustaría saber más detalles de alguna referencia en particular?')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return { text: sanitized, forcedHandoff: false };
  }
  return { text: raw, forcedHandoff: false };
}

function stripInternalCodes(text) {
  return String(text || '')
    .replace(/\s*\((?:SKU|C[oó]d\.?)[:\s]+[^)]+\)/gi, '')
    .replace(/\s*\[[A-Z0-9-]{4,}\]/g, '')
    .trim();
}

function extractQueryTokens(text) {
  const stopWords = new Set([
    'hola', 'buenas', 'buenos', 'tardes', 'dias', 'noches', 'quiero', 'tiene', 'tienen',
    'precio', 'cuanto', 'vale', 'para', 'como', 'esta', 'favor', 'saber', 'sobre',
    'info', 'otros', 'otras', 'alguno', 'alguna', 'algunos', 'algunas', 'busco', 'con', 'sin',
    'ejemplo', 'cuales', 'bueno', 'pues', 'algo', 'solo', 'unas', 'unos', 'eso', 'esa', 'ese', 'cm',
    'gracias', 'muchas', 'lindo', 'linda', 'hermoso', 'hermosa', 'bello', 'bella', 'bonito', 'bonita',
    'saludos', 'excelente', 'perfecto', 'listo', 'amable', 'numero', 'talla', 'medida', 'foto', 'imagen',
    'historia', 'publicacion', 'disponible', 'disponibles', 'quedo', 'atento', 'atenta',
    'sii', 'si', 'dale', 'muestrame', 'mostrame', 'ver', 'quiero', 'ensename', 'pasame', 'manda', 'mandame'
  ]);
  return normalizeText(text)
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => (w.length >= 3 || /^\d{2,3}$/.test(w) || ['18k', '14k', '925'].includes(w)) && !stopWords.has(w));
}

function classifyGreetingOrCourtesy(text) {
  const norm = normalizeText(text).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!norm || norm.length > 60) return null;
  if (/^(muchas gracias|mil gracias|gracias|ok gracias|vale gracias|listo muchas gracias|vale muchas gracias|ok quedo atento|ok quedo atenta|quedo atento|quedo atenta|ok|okay|listo|perfecto|excelente|genial|super|bendiciones|feliz dia|feliz tarde|feliz noche|muy amable|entendido|de acuerdo)(\s+(muchas gracias|mil gracias|gracias|quedo atento|quedo atenta|bendiciones|feliz dia|feliz tarde|feliz noche))?$/.test(norm)) {
    return 'courtesy';
  }
  if (/^(hola|buenas|buen dia|buenos dias|buenas tardes|buenas noches|saludos|que tal|como estas|como estan)(\s+(hola|como estas|como estan|que tal|buen dia|bendiciones|por favor|gracias))?$/.test(norm)) {
    return 'greeting';
  }
  return null;
}

function stripMarkdownFormatting(text) {
  return String(text || '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .trim();
}

function diverseSample(items, limit = 5) {
  if (items.length <= limit) return items.slice(0, limit);
  const groups = new Map();
  for (const item of items) {
    const key = item.categoryName || 'Joyería';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  const picked = [];
  const iterators = [...groups.values()];
  let round = 0;
  while (picked.length < limit) {
    let addedInRound = false;
    for (const bucket of iterators) {
      if (round < bucket.length) {
        picked.push(bucket[round]);
        addedInRound = true;
        if (picked.length >= limit) break;
      }
    }
    if (!addedInRound) break;
    round++;
  }
  return picked;
}

// Exposes ONLY public sales catalog and store contact details; never exposes costs, suppliers, SKUs or ledger data.
function buildPublicCatalogSummary(state, queryText = '', recentInboundTexts = [], botGramRates = {}) {
  const store = state?.store || {};
  const currentTokens = extractQueryTokens(queryText);
  const historyTokens = extractQueryTokens((recentInboundTexts || []).slice(-2).join(' '))
    .filter(t => !currentTokens.includes(t));

  const allActive = searchCatalog(state, '', 5000).filter(p => p.stock > 0);
  const matchesToken = (item, token) => {
    const commercial = normalizeText([item.name, item.categoryName].filter(Boolean).join(' '));
    const haystack = `${commercial} ${commercial.replace(/-/g, '')}`;
    return searchVariants(token).some(v => haystack.includes(v));
  };

  let matched = [];
  const shortTokens = normalizeText(queryText).replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(w => w.length >= 1 && w.length <= 2 && !['el', 'la', 'lo', 'un', 'de', 'al', 'en', 'es', 'si', 'no', 'y', 'o', 'a', 'e', 'u'].includes(w));
  const combinedExactTokens = [...new Set([...currentTokens, ...shortTokens])];
  if (combinedExactTokens.length >= 2 && shortTokens.length > 0) {
    const exactWordMatches = allActive.filter(p => {
      const commercialWords = normalizeText([p.name, p.categoryName].filter(Boolean).join(' ')).replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
      return combinedExactTokens.every(rw => commercialWords.includes(rw) || (rw.length >= 3 && searchVariants(rw).some(v => commercialWords.some(cw => cw.includes(v)))));
    });
    if (exactWordMatches.length > 0 && exactWordMatches.length <= 6) {
      matched = exactWordMatches;
    }
  }
  if (!matched.length && currentTokens.length > 0 && historyTokens.length > 0) {
    const narrowed = allActive.filter(p =>
      currentTokens.every(t => matchesToken(p, t)) && historyTokens.some(t => matchesToken(p, t))
    );
    if (narrowed.length > 0) matched = narrowed;
  }
  if (!matched.length && currentTokens.length > 0) {
    const strictCurrent = allActive.filter(p => currentTokens.every(t => matchesToken(p, t)));
    if (strictCurrent.length > 0) {
      matched = strictCurrent;
    } else {
      matched = allActive
        .map(p => {
          const curHits = currentTokens.filter(t => matchesToken(p, t)).length;
          const histHits = historyTokens.filter(t => matchesToken(p, t)).length;
          return { p, score: curHits * 3 + histHits };
        })
        .filter(x => x.score > 0)
        .sort((a, b) => b.score - a.score || a.p.name.localeCompare(b.p.name))
        .map(x => x.p);
    }
  }
  let noExactOrPartialMatch = false;
  if (!matched.length && historyTokens.length > 0) {
    matched = allActive.filter(p => historyTokens.some(t => matchesToken(p, t)));
  }
  if (!matched.length) {
    if (currentTokens.length > 0) noExactOrPartialMatch = true;
    matched = noExactOrPartialMatch ? [] : allActive;
  }

  const categoryCounts = new Map();
  let minPrice = Infinity;
  let maxPrice = 0;
  const botRatesClean = sanitizeBotGramRates(botGramRates);
  for (const item of matched) {
    const cat = item.categoryName || 'Joyería';
    categoryCounts.set(cat, (categoryCounts.get(cat) || 0) + 1);
    const botRate = Number(botRatesClean[item.category] || botRatesClean[item.categoryName] || 0);
    const hasGrams = item.measureType === 'Pesaje' || (item.isUnitWithWeight && Number(item.pieceWeight || 0) > 0);
    const refPrice = botRate > 0
      ? (hasGrams ? botRate : Number(item.price || 0))
      : 0;
    if (refPrice > 0) {
      if (refPrice < minPrice) minPrice = refPrice;
      if (refPrice > maxPrice) maxPrice = refPrice;
    }
  }
  const byCategory = [...categoryCounts.entries()]
    .map(([category, count]) => ({ category, count }))
    .sort((a, b) => b.count - a.count);

  const isBroadQuery = matched.length > 6 && (currentTokens.length > 0 || historyTokens.length > 0);
  const sampleProducts = matched.length > 6 ? diverseSample(matched, 5) : matched;

  const publicProducts = sampleProducts.map(item => {
    const pub = toPublicProduct(item, botGramRates);
    if (isBroadQuery) delete pub.photoUrl;
    pub.hasPhoto = Boolean(pub.photoUrl);
    return pub;
  });

  return {
    store: {
      name: store.name || 'Charles Joyas',
      legalName: store.legalName || 'Inversiones Charles Joyas S.A.S',
      city: store.city || 'Medellín, Colombia',
      phone: store.phone || '',
      address: store.address || '',
      addressExtra: store.addressExtra || ''
    },
    catalogStats: {
      totalMatchingProducts: matched.length,
      isBroadQuery,
      availablePhotosCount: publicProducts.filter(p => Boolean(p.photoUrl)).length,
      byCategory,
      priceRange: maxPrice > 0 ? { min: minPrice, max: maxPrice } : null
    },
    products: publicProducts
  };
}

function formatCop(value) {
  const n = Math.round(Number(value) || 0);
  return `$ ${n.toLocaleString('es-CO')} COP`;
}

function formatPublicProductLine(p, includeEstimate = false) {
  const qtyLabel = p.availability || (p.stockSummary || (p.isUnitWithWeight
    ? `${p.stock} u. (${p.pieceWeight} g/u)`
    : `${p.stock} ${p.weightUnit}`));
  if (!includeEstimate) return `• ${p.name} — ${qtyLabel}`;
  const est = Number(p.estimatedTotalCop || 0);
  const priceLabel = est > 0
    ? ` · Estimado aprox.: ${formatCop(est)} (sujeto a confirmación)`
    : ' · Valor estimado sujeto a confirmación con asesor';
  return `• ${p.name} — ${qtyLabel}${priceLabel}`;
}

function generateDeterministicBotReply({ messageText, catalogSummary, settings, conversation }) {
  const text = String(messageText || '').toLowerCase();
  const store = catalogSummary.store || {};
  const products = (catalogSummary.products || []).filter(p => p.stock > 0);
  const stats = catalogSummary.catalogStats || {};
  const rates = store.metalRates || {};

  if (/asesor|humano|persona|vendedor|llamar|queja|garantia|garantía|reclamo/.test(text)) {
    return `Con mucho gusto. Voy a notificar a un asesor de **${store.name}** para que te atienda personalmente por este mismo chat. Mientras tanto, indícame qué referencia o peso te interesa.`;
  }

  if (/ubicaci|direcci|donde quedan|dónde quedan|local|horario|tienda/.test(text)) {
    const addr = [store.address, store.addressExtra, store.city].filter(Boolean).join(' · ') || 'nuestra sede principal';
    return `Nos encuentras en **${addr}**${store.phone ? ` (Tel: ${store.phone})` : ''}. También podemos cotizarte y apartar por Plan Separe directamente por aquí. ¿Buscas alguna joya en especial?`;
  }

  if (/gramo|oro 18|18k|14k|plata|cotizaci/.test(text) && !products.some(p => text.includes(p.name.toLowerCase()))) {
    const rateLines = [];
    if (rates.oro18k) rateLines.push(`• Oro 18K Italiano: ${formatCop(rates.oro18k)} / g`);
    if (rates.oro14k) rateLines.push(`• Oro 18K Nacional / 14K: ${formatCop(rates.oro14k)} / g`);
    if (rates.plata925) rateLines.push(`• Plata / Balinería: ${formatCop(rates.plata925)} / g`);
    const sample = products.slice(0, 3).map(p => {
      const qtyLabel = p.availability || `${p.stock} ${p.weightUnit}`;
      const unitPrice = p.price > 0 ? p.price : (p.suggestedUnitPrice || 0);
      const priceSuffix = unitPrice > 0 ? ` · Ref: ${formatCop(unitPrice)}/${p.measureType === 'Pesaje' || p.isUnitWithWeight ? 'g' : 'u.'}` : '';
      return `• ${p.name} — ${qtyLabel}${priceSuffix}`;
    }).join('\n');
    return `¡Hola${conversation?.contactName ? ` ${conversation.contactName}` : ''}! Estas son nuestras referencias de cotización hoy:\n${rateLines.join('\n')}${sample ? `\n\nPiezas disponibles en inventario:\n${sample}` : ''}\n\n¿Qué estilo o peso estás buscando?`;
  }

  if (/separe|credito|crédito|abono|cuota|pago/.test(text)) {
    return `En **${store.name}** manejamos **Plan Separe**, efectivo, tarjeta débito/crédito, transferencia bancaria y pago mixto. Si me indicas qué joya te gusta, un asesor te confirma el valor y las condiciones para separarla hoy.`;
  }

  const asksPrice = /precio|valor|cu[aá]nto\s+(vale|cuesta|saldr[ií]a|sale)|cotiz/i.test(text);

  if (stats.isBroadQuery && products.length) {
    const catSummary = (stats.byCategory || []).slice(0, 4).map(c => `• ${c.category}: ${c.count} opciones`).join('\n');
    const examples = products.slice(0, 3).map(p => formatPublicProductLine(p, asksPrice)).join('\n');
    return `¡Hola${conversation?.contactName ? ` ${conversation.contactName}` : ''}! Contamos con **${stats.totalMatchingProducts} referencias disponibles** para tu búsqueda:\n${catSummary}\n\nAlgunos ejemplos:\n${examples}\n\n¿Buscas algún estilo en especial (dama, caballero, con piedra), material o peso para mostrarte las opciones ideales?`;
  }

  if (products.length) {
    const top = products.slice(0, 4).map(p => formatPublicProductLine(p, asksPrice)).join('\n');
    return `¡Hola${conversation?.contactName ? ` ${conversation.contactName}` : ''}! Esto tenemos disponible relacionado con tu consulta:\n${top}\n\n¿Te gustaría ver más detalles o que un asesor te confirme la cotización por aquí?`;
  }

  if (catalogSummary?.catalogStats?.totalMatchingProducts === 0 && !classifyGreetingOrCourtesy(messageText)) {
    return 'En este momento no tengo esa referencia confirmada por aquí, pero ya le pasamos tu consulta a un asesor de nuestro equipo para confirmarte disponibilidad en un momento 🙌';
  }

  return settings.botGreeting || DEFAULT_SETTINGS.botGreeting;
}

async function generateAiReply({ messageText, history = [], catalogSummary, settings, conversation = null, aiKey, fetchImpl = global.fetch }) {
  const resolvedKey = String(aiKey || '').trim();
  if (!resolvedKey || typeof fetchImpl !== 'function') {
    return {
      text: stripInternalCodes(generateDeterministicBotReply({ messageText, catalogSummary, settings, conversation })),
      model: 'nexus-crm-catalog-fallback',
      simulated: true
    };
  }

  const systemPrompt = `${settings.botInstructions || DEFAULT_SETTINGS.botInstructions}
Eres "${settings.botName || DEFAULT_SETTINGS.botName}", asistente comercial de ${catalogSummary.store.name}.
Cliente actual: ${conversation?.contactName || 'Visitante'}
Reglas estrictas:
1. Responde en español cercano, amable y natural (máximo 80 palabras), sin sonar robótico ni corporativo. Evita frases rígidas como "asesor humano", "catálogo disponible", "Le comento que contamos con..." o "sujeto a confirmación".
2. Usa ÚNICAMENTE los productos, pesos, unidades, precios y ubicación (store.city, store.address, store.addressExtra) que aparecen abajo. Nunca inventes existencias, precios ni ciudad (siempre usa store.city, nunca digas otra ciudad distinta).
3. Si el cliente pide un producto o medida que no figura en el inventario entregado abajo (o "catalogStats.totalMatchingProducts" es 0), NO menciones ni rellenes con otros productos distintos que no pidió; dile amablemente que ya le pasamos su consulta a un asesor de nuestro equipo para confirmarle disponibilidad por aquí en un momento. El cliente YA está escribiendo al canal oficial de la tienda: NUNCA le pidas escribir a otro número ni envíes el teléfono de la tienda.
4. Nunca menciones costos internos de compra ni márgenes.
5. NUNCA menciones códigos internos, SKUs ni identificadores técnicos al cliente; usa solo el nombre comercial, material, peso y precio.
6. Si "catalogStats.isBroadQuery" es true (hay más de 6 opciones disponibles), NO envíes una lista larga: indica cuántas opciones tenemos en total, resume los materiales/categorías disponibles en "catalogStats.byCategory", menciona máximo 2 o 3 ejemplos representativos y haz una pregunta breve para filtrar (estilo, material o peso).
7. NO des precios ni valores por defecto al mostrar joyas o responder dudas generales. SOLO si el cliente pregunta explícitamente por el precio, valor o cuánto cuesta, Y además el producto tiene "estimatedTotalCop" mayor a 0 (o "suggestedUnitPrice" mayor a 0), da únicamente ese estimado aproximado aclarando de forma natural que es aproximado mientras un asesor lo confirma. Si "estimatedTotalCop" y "suggestedUnitPrice" son 0 (categoría sin tarifa del bot configurada), NUNCA des ni calcules ningún precio: muestra solo el gramaje/peso disponible y dile que un asesor le confirma el valor por aquí.
8. FOTOS DE CATÁLOGO (REGLA ESTRICTA): Revisa "catalogStats.availablePhotosCount" y "hasPhoto" de cada producto. Si "catalogStats.availablePhotosCount" es 0 o el producto consultado tiene "hasPhoto: false" (no tiene "photoUrl"), TIENES PROHIBIDO decir que tú vas a enviar, mostrar o compartir fotos, y NUNCA preguntes si quiere ver fotos. Si el cliente pide fotos de un producto con "hasPhoto: false", nunca digas que no hay fotos en sistema; simplemente dile con amabilidad que ya pasas su consulta a un asesor para que le comparta las fotos por aquí en un momento. ÚNICAMENTE cuando un producto concreto tenga "hasPhoto: true" y "photoUrl" (y "catalogStats.isBroadQuery" sea false) y el cliente pregunte por él o pida verlo, adjunta HASTA 1 o 2 fotos reales escribiendo al final una línea exacta por cada foto: [[FOTO:URL_EXACTA]]. Nunca inventes URLs.

[DATOS DE LA TIENDA Y CATÁLOGO DISPONIBLE]
${JSON.stringify(catalogSummary, null, 2)}`;

  const messages = [
    { role: 'system', content: systemPrompt },
    ...history.slice(-8).map(m => ({
      role: m.direction === 'inbound' ? 'user' : 'assistant',
      content: String(m.text || '')
    })),
    { role: 'user', content: String(messageText || '') }
  ];

  try {
    const response = await fetchImpl('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${resolvedKey}`
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages,
        temperature: 0.48,
        max_tokens: 350
      }),
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(20000) : undefined
    });

    if (!response.ok) {
      return {
        text: stripInternalCodes(generateDeterministicBotReply({ messageText, catalogSummary, settings, conversation })),
        model: 'nexus-crm-catalog-fallback',
        simulated: true,
        fallbackReason: `deepseek_http_${response.status}`
      };
    }
    const data = await response.json();
    const reply = data?.choices?.[0]?.message?.content?.trim();
    if (!reply) {
      return {
        text: stripInternalCodes(generateDeterministicBotReply({ messageText, catalogSummary, settings, conversation })),
        model: 'nexus-crm-catalog-fallback',
        simulated: true,
        fallbackReason: 'deepseek_empty_reply'
      };
    }
    return {
      text: stripInternalCodes(reply),
      model: data.model || 'deepseek-chat',
      simulated: false
    };
  } catch (err) {
    return {
      text: stripInternalCodes(generateDeterministicBotReply({ messageText, catalogSummary, settings, conversation })),
      model: 'nexus-crm-catalog-fallback',
      simulated: true,
      fallbackReason: err?.name || 'deepseek_network_error'
    };
  }
}

function verifyMetaSignature(rawBody, signatureHeader, appSecret) {
  const secret = String(appSecret || '').trim();
  if (!secret) return true;
  if (!rawBody || !signatureHeader || !String(signatureHeader).startsWith('sha256=')) return false;
  const expected = Buffer.from('sha256=' + crypto.createHmac('sha256', secret).update(rawBody).digest('hex'));
  const received = Buffer.from(String(signatureHeader));
  return expected.length === received.length && crypto.timingSafeEqual(expected, received);
}

function createMemoryCrmStorage(initial = {}) {
  const conversations = new Map((initial.conversations || []).map(c => [c.id, { ...c }]));
  const messages = new Map((initial.messages || []).map(m => [m.id, { ...m }]));
  let settings = { ...DEFAULT_SETTINGS, ...(initial.settings || {}) };
  return {
    async listConversations({ limit = 150, query = '', phones = [] } = {}) {
      const safeLimit = Math.min(500, Math.max(1, Number(limit) || 150));
      const sorted = [...conversations.values()].sort((a, b) => (b.lastMessageAt || 0) - (a.lastMessageAt || 0));
      const cleanQuery = String(query || '').trim().toLowerCase();
      if (!cleanQuery) return sorted.slice(0, safeLimit);
      const phoneSet = new Set(phones || []);
      return sorted.filter(c =>
        phoneSet.has(c.phone) ||
        [c.contactName, c.phone, c.lastMessagePreview].some(v => String(v || '').toLowerCase().includes(cleanQuery))
      ).slice(0, safeLimit);
    },
    async conversationStats() {
      const counts = Object.fromEntries(STAGES.map(s => [s, 0]));
      let unreadTotal = 0;
      let botActiveCount = 0;
      for (const c of conversations.values()) {
        const stage = counts[c.stage] !== undefined ? c.stage : 'nuevo';
        counts[stage] += 1;
        if (Number(c.unreadCount) > 0) unreadTotal += Number(c.unreadCount);
        if (c.botEnabled !== false) botActiveCount += 1;
      }
      return { total: conversations.size, unreadTotal, botActiveCount, counts };
    },
    async getConversation(id) {
      const c = conversations.get(id);
      return c ? { ...c } : null;
    },
    async findConversationByPhone(phone) {
      const tail = phoneTail(phone);
      for (const c of conversations.values()) {
        if (tail && phoneTail(c.phone) === tail) return { ...c };
      }
      return null;
    },
    async findConversationByChannelUser(channel, externalUserId) {
      const cleanChan = String(channel || '').trim();
      const cleanExt = String(externalUserId || '').trim();
      if (!cleanChan || !cleanExt) return null;
      for (const c of conversations.values()) {
        if ((c.channel || 'whatsapp') === cleanChan && String(c.externalUserId || '') === cleanExt) return { ...c };
      }
      return null;
    },
    async saveConversation(conv) {
      const copy = { ...conv };
      conversations.set(copy.id, copy);
      return copy;
    },
    async listMessages(conversationId, limit = 100) {
      return [...messages.values()]
        .filter(m => m.conversationId === conversationId)
        .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))
        .slice(-limit);
    },
    async listRecentMessages({ sinceTs = 0, limit = 5000 } = {}) {
      const safeLimit = Math.min(8000, Math.max(1, Number(limit) || 5000));
      const minTs = Number(sinceTs) || 0;
      return [...messages.values()]
        .filter(m => !minTs || (Number(m.timestamp) || 0) >= minTs)
        .sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))
        .slice(-safeLimit);
    },
    async findMessageByExternalId(waMessageId) {
      if (!waMessageId) return null;
      for (const m of messages.values()) {
        if (m.waMessageId === waMessageId) return { ...m };
      }
      return null;
    },
    async saveMessage(msg) {
      const copy = { ...msg };
      messages.set(copy.id, copy);
      return copy;
    },
    async updateMessageStatusByExternalId(waMessageId, status) {
      for (const [id, msg] of messages.entries()) {
        if (msg.waMessageId === waMessageId) {
          const updated = { ...msg, deliveryStatus: status };
          messages.set(id, updated);
          return updated;
        }
      }
      return null;
    },
    async getSettings() {
      return { ...settings };
    },
    async saveSettings(next) {
      settings = { ...DEFAULT_SETTINGS, ...next };
      return { ...settings };
    }
  };
}

function createCrmService({
  storage,
  readStore,
  getAiKey = async () => '',
  fetchImpl = global.fetch,
  env = process.env,
  now = Date.now
}) {
  if (!storage) throw new Error('CRM storage is required');
  const phoneQueues = new Map();
  const enqueuePhone = (phone, fn) => {
    const key = phoneTail(phone) || normalizePhone(phone) || 'default';
    const prev = phoneQueues.get(key) || Promise.resolve();
    const job = prev.then(fn, fn);
    const cleanup = job.then(() => {
      if (phoneQueues.get(key) === cleanup) phoneQueues.delete(key);
    }, () => {
      if (phoneQueues.get(key) === cleanup) phoneQueues.delete(key);
    });
    phoneQueues.set(key, cleanup);
    return job;
  };

  const resolveSettings = async () => {
    const stored = await storage.getSettings();
    return {
      ...DEFAULT_SETTINGS,
      ...stored,
      phoneNumberId: stored.phoneNumberId || env.WHATSAPP_PHONE_NUMBER_ID || '',
      wabaId: stored.wabaId || env.WHATSAPP_WABA_ID || '',
      verifyToken: stored.verifyToken || env.WHATSAPP_VERIFY_TOKEN || '',
      accessToken: stored.accessToken || env.WHATSAPP_ACCESS_TOKEN || '',
      appSecret: stored.appSecret || env.WHATSAPP_APP_SECRET || '',
      igEnabled: stored.igEnabled !== false,
      igAccountId: stored.igAccountId || env.INSTAGRAM_ACCOUNT_ID || '',
      igAccessToken: stored.igAccessToken || env.INSTAGRAM_ACCESS_TOKEN || '',
      igVerifyToken: stored.igVerifyToken || env.INSTAGRAM_VERIFY_TOKEN || stored.verifyToken || env.WHATSAPP_VERIFY_TOKEN || '',
      igAppSecret: stored.igAppSecret || env.INSTAGRAM_APP_SECRET || stored.appSecret || env.WHATSAPP_APP_SECRET || '',
      botGramRates: sanitizeBotGramRates(stored.botGramRates),
      lastAiAudit: stored.lastAiAudit || null
    };
  };

  async function sendViaMetaPayload(settings, toPhone, messagePayload) {
    if (!settings.accessToken || !settings.phoneNumberId || typeof fetchImpl !== 'function') {
      return { sent: false, simulated: true, deliveryStatus: 'simulated', waMessageId: null };
    }
    const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(settings.phoneNumberId)}/messages`;
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.accessToken}`
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: normalizePhone(toPhone),
        ...messagePayload
      }),
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw fail(502, body?.error?.message || `Error Meta WhatsApp API (${res.status})`, 'META_API_ERROR');
    }
    return {
      sent: true,
      simulated: false,
      deliveryStatus: 'sent',
      waMessageId: body?.messages?.[0]?.id || null
    };
  }

  async function sendViaMeta(settings, toPhone, text) {
    return sendViaMetaPayload(settings, toPhone, {
      type: 'text',
      text: { preview_url: false, body: String(text) }
    });
  }

  async function sendViaMetaImageUrl(settings, toPhone, imageUrl, caption = '') {
    const node = { link: String(imageUrl) };
    if (caption) node.caption = String(caption).slice(0, 1024);
    return sendViaMetaPayload(settings, toPhone, {
      type: 'image',
      image: node
    });
  }

  async function sendViaInstagramImageUrl(settings, igUserId, imageUrl) {
    return sendViaInstagram(settings, igUserId, {
      attachment: {
        type: 'image',
        payload: { url: String(imageUrl) }
      }
    });
  }

  async function uploadMetaMedia(settings, { buffer, mimeType, filename }) {
    const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(settings.phoneNumberId)}/media`;
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', mimeType);
    form.append('file', new Blob([buffer], { type: mimeType }), filename || 'archivo');
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${settings.accessToken}` },
      body: form,
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(25000) : undefined
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body?.id) {
      throw fail(502, body?.error?.message || `Error subiendo archivo a Meta (${res.status})`, 'META_MEDIA_UPLOAD_ERROR');
    }
    return String(body.id);
  }

  function instagramGraphConfig(settings) {
    const token = String(settings.igAccessToken || '').trim();
    const isIgLoginToken = token.startsWith('IGA');
    const host = isIgLoginToken ? 'https://graph.instagram.com/v21.0' : 'https://graph.facebook.com/v21.0';
    const senderNode = !isIgLoginToken && settings.igAccountId ? encodeURIComponent(String(settings.igAccountId).trim()) : 'me';
    return { host, senderNode, token };
  }

  async function sendViaInstagram(settings, igUserId, messagePayload) {
    if (!settings.igAccessToken || !igUserId || typeof fetchImpl !== 'function') {
      return { sent: false, simulated: true, deliveryStatus: 'simulated', waMessageId: null };
    }
    const { host, senderNode, token } = instagramGraphConfig(settings);
    const url = `${host}/${senderNode}/messages`;
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({
        recipient: { id: String(igUserId) },
        message: messagePayload
      }),
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(15000) : undefined
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw fail(502, body?.error?.message || `Error Instagram API (${res.status})`, 'INSTAGRAM_API_ERROR');
    }
    return {
      sent: true,
      simulated: false,
      deliveryStatus: 'sent',
      waMessageId: body?.message_id || null
    };
  }

  async function resolveInstagramProfile(settings, igUserId) {
    if (!settings.igAccessToken || !igUserId || typeof fetchImpl !== 'function') return '';
    try {
      const { host, token } = instagramGraphConfig(settings);
      const res = await fetchImpl(`${host}/${encodeURIComponent(igUserId)}?fields=name,username`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(4000) : undefined
      });
      if (!res.ok) return '';
      const j = await res.json().catch(() => ({}));
      if (j.name && j.username) return `${j.name} (@${j.username})`;
      return j.username ? `@${j.username}` : (j.name || '');
    } catch (_) {
      return '';
    }
  }

  function extractMetaInboundPayload(msg) {
    if (!msg || msg.type === 'reaction') return null;
    const textReply = msg.text?.body || msg.button?.text || msg.interactive?.button_reply?.title || msg.interactive?.list_reply?.title;
    if (textReply && String(textReply).trim()) {
      return { text: String(textReply).trim(), mediaType: null, mediaId: null, mediaMime: null, mediaFilename: null };
    }
    if (msg.type === 'image') {
      const cap = String(msg.image?.caption || '').trim();
      return {
        text: cap ? `📷 [Imagen] ${cap}` : '📷 [Imagen / comprobante recibido]',
        mediaType: 'image',
        mediaId: msg.image?.id || null,
        mediaMime: msg.image?.mime_type || null,
        mediaFilename: null
      };
    }
    if (msg.type === 'document') {
      const fileLabel = msg.document?.filename ? `: ${msg.document.filename}` : '';
      const cap = String(msg.document?.caption || '').trim();
      return {
        text: cap ? `📄 [Documento${fileLabel}] ${cap}` : `📄 [Documento recibido${fileLabel}]`,
        mediaType: 'document',
        mediaId: msg.document?.id || null,
        mediaMime: msg.document?.mime_type || null,
        mediaFilename: msg.document?.filename || null
      };
    }
    if (msg.type === 'audio' || msg.type === 'voice') {
      const node = msg.audio || msg.voice || {};
      return {
        text: '🎤 [Nota de voz recibida]',
        mediaType: 'audio',
        mediaId: node.id || null,
        mediaMime: node.mime_type || null,
        mediaFilename: null
      };
    }
    if (msg.type === 'video') {
      const cap = String(msg.video?.caption || '').trim();
      return {
        text: cap ? `🎥 [Video] ${cap}` : '🎥 [Video recibido]',
        mediaType: 'video',
        mediaId: msg.video?.id || null,
        mediaMime: msg.video?.mime_type || null,
        mediaFilename: null
      };
    }
    if (msg.type === 'sticker') {
      return {
        text: '🏷️ [Sticker]',
        mediaType: 'sticker',
        mediaId: msg.sticker?.id || null,
        mediaMime: msg.sticker?.mime_type || null,
        mediaFilename: null
      };
    }
    if (msg.type === 'location') {
      return { text: '📍 [Ubicación compartida]', mediaType: null, mediaId: null, mediaMime: null, mediaFilename: null };
    }
    if (msg.type) {
      return { text: `📎 [${msg.type}]`, mediaType: msg.type, mediaId: msg[msg.type]?.id || null, mediaMime: msg[msg.type]?.mime_type || null, mediaFilename: null };
    }
    return null;
  }

  async function ingestInbound({ phone = '', externalUserId = '', contactName = '', text = '', waMessageId = '', channel = 'whatsapp', source = 'meta', mediaType = null, mediaId = null, mediaMime = null, mediaFilename = null, mediaUrl = null, isStoryReply = false }) {
    const isIg = channel === 'instagram';
    const normalized = isIg ? '' : normalizePhone(phone);
    const cleanExternalId = isIg ? String(externalUserId || '').trim() : '';
    if (!isIg && !normalized) throw fail(400, 'Número de teléfono inválido.', 'INVALID_PHONE');
    if (isIg && !cleanExternalId) throw fail(400, 'ID de usuario de Instagram inválido.', 'INVALID_IG_USER');
    const cleanText = String(text || '').trim();
    if (!cleanText) throw fail(400, 'El mensaje no puede estar vacío.', 'EMPTY_MESSAGE');

    const queueKey = isIg ? `ig:${cleanExternalId}` : normalized;
    return enqueuePhone(queueKey, async () => {
      if (waMessageId) {
        const duplicate = await storage.findMessageByExternalId(waMessageId);
        if (duplicate) {
          const existingConv = await storage.getConversation(duplicate.conversationId);
          return { duplicate: true, conversation: existingConv, inboundMessage: duplicate, botMessage: null };
        }
      }

      const [state, settings] = await Promise.all([readStore(), resolveSettings()]);
      const matched = isIg ? null : matchCustomer(state, normalized);
      let conv = isIg
        ? await storage.findConversationByChannelUser('instagram', cleanExternalId)
        : await storage.findConversationByPhone(normalized);
      const ts = now();
      const isStoryHandoff = Boolean(isStoryReply && !extractQueryTokens(cleanText).some(t => /[a-z]/.test(t)));
      const isMediaHandoff = !isStoryHandoff && (
        Boolean(mediaType && ['image', 'document', 'audio', 'video', 'file'].includes(mediaType)) ||
        /^\[(image|imagen|audio|voice|document|documento|video)\b/i.test(cleanText)
      );
      const handoffRequested = isStoryHandoff || isMediaHandoff || wantsHumanAdvisor(cleanText);

      if (!conv) {
        let resolvedName = contactName;
        if (isIg && !resolvedName) {
          resolvedName = await resolveInstagramProfile(settings, cleanExternalId);
        }
        conv = {
          id: `CRM-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
          phone: normalized,
          externalUserId: cleanExternalId || undefined,
          contactName: resolvedName || matched?.name || (isIg ? `IG ${cleanExternalId.slice(-6)}` : `+${normalized}`),
          customerId: matched?.id || null,
          stage: 'nuevo',
          botEnabled: settings.botEnabled !== false,
          unreadCount: 0,
          tags: source === 'simulator' ? ['simulador'] : [isIg ? 'instagram' : 'whatsapp'],
          quotedItems: [],
          notes: '',
          assignedTo: '',
          channel,
          createdAt: ts,
          lastMessageAt: ts,
          lastMessagePreview: ''
        };
      } else if (matched && !conv.customerId) {
        conv.customerId = matched.id;
        if (!conv.contactName || conv.contactName.startsWith('+')) conv.contactName = matched.name;
      } else if (contactName && (!conv.contactName || conv.contactName.startsWith('+') || conv.contactName.startsWith('IG '))) {
        conv.contactName = contactName;
      }

      if (handoffRequested) {
        conv.tags = [...new Set([...(conv.tags || []), 'requiere_asesor'])];
      }

      const inboundMessage = await storage.saveMessage({
        id: `MSG-${crypto.randomUUID()}`,
        conversationId: conv.id,
        direction: 'inbound',
        senderType: 'customer',
        senderName: conv.contactName,
        text: cleanText,
        timestamp: ts,
        deliveryStatus: 'received',
        waMessageId: waMessageId || null,
        source,
        ...(mediaType ? { mediaType } : {}),
        ...(mediaId ? { mediaId } : {}),
        ...(mediaUrl ? { mediaUrl } : {}),
        ...(mediaMime ? { mediaMime } : {}),
        ...(mediaFilename ? { mediaFilename } : {})
      });

      conv.unreadCount = (Number(conv.unreadCount) || 0) + 1;
      conv.lastMessageAt = ts;
      conv.lastMessagePreview = cleanText.slice(0, 140);
      conv.lastInboundAt = ts;
      conv.lastInboundPreview = cleanText.slice(0, 140);
      if (conv.stage === 'nuevo' && /precio|cotiz|gramo|cadena|anillo|pulsera|disponible|cuanto|vale/i.test(cleanText)) {
        conv.stage = 'cotizando';
      }
      await storage.saveConversation(conv);

      let botMessage = null;
      if (settings.botEnabled !== false && conv.botEnabled !== false) {
        let ai;
        let lastCatalogSummary = null;
        const storeName = state?.store?.name || 'nuestra joyería';
        const greetName = conv.contactName && !conv.contactName.startsWith('+') && !conv.contactName.startsWith('IG ')
          ? ` ${conv.contactName.split(/\s+/)[0]}`
          : '';
        const courtesyKind = (!isStoryHandoff && !isMediaHandoff && !handoffRequested)
          ? classifyGreetingOrCourtesy(cleanText)
          : null;

        if (isStoryHandoff) {
          ai = {
            text: `¡Hola${greetName}! Qué linda esa pieza ✨. Ya le pasamos tu consulta a un asesor de **${storeName}** para confirmarte disponibilidad por aquí en un momento.`,
            model: 'nexus-crm-story-handoff',
            simulated: true
          };
        } else if (isMediaHandoff) {
          let handoffText;
          if (mediaType === 'audio') {
            handoffText = `¡Hola${greetName}! Recibimos tu audio 🎤, en un momento lo escuchamos y te responde un asesor por aquí.`;
          } else if (mediaType === 'image' || mediaType === 'sticker') {
            handoffText = `¡Hola${greetName}! Recibimos tu imagen 📸, en un momento la revisamos y te responde un asesor por aquí.`;
          } else if (mediaType === 'video') {
            handoffText = `¡Hola${greetName}! Recibimos tu video 🎥, en un momento lo revisamos y te responde un asesor por aquí.`;
          } else {
            handoffText = `¡Hola${greetName}! Recibimos tu archivo 📎, en un momento lo revisamos y te responde un asesor por aquí.`;
          }
          ai = { text: handoffText, model: 'nexus-crm-media-handoff', simulated: true };
        } else if (courtesyKind === 'courtesy') {
          ai = {
            text: `¡Con mucho gusto${greetName}! Quedamos atentos por si necesitas algo más. 😊`,
            model: 'nexus-crm-courtesy',
            simulated: true
          };
        } else if (courtesyKind === 'greeting') {
          ai = {
            text: `¡Hola${greetName}! Qué gusto saludarte en **${storeName}** ✨ ¿Qué joya estás buscando hoy?`,
            model: 'nexus-crm-greeting',
            simulated: true
          };
        } else {
          const history = await storage.listMessages(conv.id, 12);
          const recentInbound = history.slice(0, -1).filter(m => m.direction === 'inbound').slice(-2).map(m => m.text);
          const catalogSummary = buildPublicCatalogSummary(state, cleanText, recentInbound, settings.botGramRates);
          lastCatalogSummary = catalogSummary;
          const aiKey = await getAiKey(state);
          ai = await generateAiReply({
            messageText: cleanText,
            history: history.slice(0, -1),
            catalogSummary,
            settings,
            conversation: conv,
            aiKey,
            fetchImpl
          });
        }
        const validPhotoUrls = new Set(
          (state?.products || []).map(p => String(p?.imageUrl || '').trim()).filter(u => /^https:\/\//i.test(u))
        );
        const extractedPhotos = extractPhotoTags(ai?.text || '', validPhotoUrls);
        const photoUrls = [...(extractedPhotos.photoUrls || [])];
        if (!photoUrls.length && lastCatalogSummary && !lastCatalogSummary.catalogStats?.isBroadQuery) {
          const wantsVisual = /\b(muestr|mostr|ver|foto|imagen|fotograf)\b/i.test(normalizeText(cleanText)) ||
            /aqui\s+(lo|la|los|las)\s+puedes\s+ver|te\s+comparto\s+(la\s+)?foto/i.test(normalizeText(extractedPhotos.text || ''));
          const candidatePhotos = [...new Set(
            (lastCatalogSummary.products || [])
              .map(p => String(p?.photoUrl || '').trim())
              .filter(u => validPhotoUrls.has(u))
          )];
          if (wantsVisual && candidatePhotos.length > 0) {
            photoUrls.push(...candidatePhotos.slice(0, 2));
          }
        }
        let replyText = extractedPhotos.text || (photoUrls.length ? 'Aquí tienes la foto de esta referencia ✨' : String(ai?.text || '').trim());
        let forcedPhotoHandoff = false;
        if (!photoUrls.length && replyText) {
          const guarded = guardUnbackedPhotoPromise(replyText, {
            availablePhotosCount: Number(lastCatalogSummary?.catalogStats?.availablePhotosCount || 0)
          });
          replyText = guarded.text;
          forcedPhotoHandoff = Boolean(guarded.forcedHandoff);
        }
        if (isIg && replyText) {
          replyText = stripMarkdownFormatting(replyText);
        }

        const freshConv = await storage.getConversation(conv.id);
        if (freshConv && freshConv.botEnabled === false) {
          if (handoffRequested) {
            freshConv.tags = [...new Set([...(freshConv.tags || []), 'requiere_asesor'])];
            await storage.saveConversation(freshConv);
          }
          return {
            duplicate: false,
            conversation: { ...freshConv, customerMatch: matched },
            inboundMessage,
            botMessage: null
          };
        }

        let delivery = { deliveryStatus: 'simulated', waMessageId: null };
        if (replyText) {
          if (source === 'meta' && settings.accessToken && settings.phoneNumberId) {
            try {
              delivery = await sendViaMeta(settings, conv.phone, replyText);
            } catch (err) {
              delivery = { deliveryStatus: 'failed', error: err.message, waMessageId: null };
            }
          } else if (source === 'instagram' && settings.igAccessToken && conv.externalUserId) {
            try {
              delivery = await sendViaInstagram(settings, conv.externalUserId, { text: replyText });
            } catch (err) {
              delivery = { deliveryStatus: 'failed', error: err.message, waMessageId: null };
            }
          }
        }

        const botTs = Math.max(now(), ts + 1);
        botMessage = await storage.saveMessage({
          id: `MSG-${crypto.randomUUID()}`,
          conversationId: conv.id,
          direction: 'outbound',
          senderType: 'bot',
          senderName: settings.botName || 'Bot IA',
          model: ai.model,
          text: replyText,
          timestamp: botTs,
          deliveryStatus: delivery.deliveryStatus,
          waMessageId: delivery.waMessageId || null,
          error: delivery.error || null
        });

        let lastTs = botTs;
        let lastPreview = replyText.slice(0, 140);
        for (const pUrl of photoUrls) {
          let photoDeliv = { deliveryStatus: 'simulated', waMessageId: null };
          if (source === 'meta' && settings.accessToken && settings.phoneNumberId) {
            try {
              photoDeliv = await sendViaMetaImageUrl(settings, conv.phone, pUrl);
            } catch (err) {
              photoDeliv = { deliveryStatus: 'failed', error: err.message, waMessageId: null };
            }
          } else if (source === 'instagram' && settings.igAccessToken && conv.externalUserId) {
            try {
              photoDeliv = await sendViaInstagramImageUrl(settings, conv.externalUserId, pUrl);
            } catch (err) {
              photoDeliv = { deliveryStatus: 'failed', error: err.message, waMessageId: null };
            }
          }
          lastTs = Math.max(now(), lastTs + 1);
          await storage.saveMessage({
            id: `MSG-${crypto.randomUUID()}`,
            conversationId: conv.id,
            direction: 'outbound',
            senderType: 'bot',
            senderName: settings.botName || 'Bot IA',
            model: ai.model,
            text: '📷 [Foto de catálogo enviada]',
            timestamp: lastTs,
            deliveryStatus: photoDeliv.deliveryStatus,
            waMessageId: photoDeliv.waMessageId || null,
            error: photoDeliv.error || null,
            mediaType: 'image',
            mediaUrl: pUrl
          });
          lastPreview = '📷 [Foto de catálogo enviada]';
        }

        const latestConv = (await storage.getConversation(conv.id)) || freshConv || conv;
        latestConv.lastMessageAt = lastTs;
        latestConv.lastMessagePreview = lastPreview;
        if (handoffRequested || forcedPhotoHandoff || botReplyHandsOff(replyText)) {
          latestConv.botEnabled = false;
          latestConv.tags = [...new Set([...(latestConv.tags || []), 'requiere_asesor'])];
        }
        await storage.saveConversation(latestConv);
        conv = latestConv;
      }

      return {
        duplicate: false,
        conversation: { ...conv, customerMatch: matched },
        inboundMessage,
        botMessage
      };
    });
  }

  async function recordInstagramEcho({ externalUserId = '', text = '', waMessageId = '', mediaType = '', mediaUrl = '' }) {
    const cleanExternalId = String(externalUserId || '').trim();
    if (!cleanExternalId) return { ok: false };
    return enqueuePhone(`ig:${cleanExternalId}`, async () => {
      if (waMessageId) {
        const existingMsg = await storage.findMessageByExternalId(waMessageId);
        if (existingMsg) return { duplicate: true, message: existingMsg };
      }
      const settings = await resolveSettings();
      let conv = await storage.findConversationByChannelUser('instagram', cleanExternalId);
      const isNewConv = !conv;
      const ts = now();
      if (!conv) {
        const resolvedName = await resolveInstagramProfile(settings, cleanExternalId);
        conv = {
          id: `CRM-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
          phone: '',
          externalUserId: cleanExternalId,
          contactName: resolvedName || `IG ${cleanExternalId.slice(-6)}`,
          customerId: null,
          stage: 'cotizando',
          botEnabled: false,
          unreadCount: 0,
          tags: ['instagram'],
          quotedItems: [],
          notes: '',
          assignedTo: 'Asesor (Instagram App)',
          channel: 'instagram',
          createdAt: ts,
          lastMessageAt: ts,
          lastMessagePreview: ''
        };
      }
      const cleanText = String(text || '').trim() || (mediaUrl ? '📷 [Imagen enviada desde Instagram]' : '[Mensaje enviado desde Instagram]');
      if (!isNewConv) {
        const recent = await storage.listMessages(conv.id, 10);
        const dupOutbound = recent.find(m =>
          m.direction === 'outbound' &&
          Math.abs(ts - (Number(m.timestamp) || 0)) <= 120000 &&
          (
            String(m.text || '').trim() === cleanText ||
            (mediaType === 'image' && m.mediaType === 'image' && (!mediaUrl || !m.mediaUrl || m.mediaUrl === mediaUrl))
          )
        );
        if (dupOutbound) {
          return { duplicate: true, message: dupOutbound };
        }
      }
      const savedMsg = await storage.saveMessage({
        id: `MSG-${crypto.randomUUID()}`,
        conversationId: conv.id,
        direction: 'outbound',
        senderType: 'agent',
        senderName: 'Asesor (Instagram App)',
        text: cleanText,
        timestamp: ts,
        deliveryStatus: 'sent',
        waMessageId: waMessageId || null,
        source: 'instagram_app',
        ...(mediaType ? { mediaType } : {}),
        ...(mediaUrl ? { mediaUrl } : {})
      });
      conv.botEnabled = false;
      conv.unreadCount = 0;
      conv.lastMessageAt = ts;
      conv.lastMessagePreview = cleanText.slice(0, 140);
      conv.tags = (conv.tags || []).filter(t => t !== 'requiere_asesor');
      await storage.saveConversation(conv);
      return { duplicate: false, conversation: conv, message: savedMsg };
    });
  }

  return {
    async overview({ limit = 150, query = '' } = {}) {
      const safeLimit = Math.min(500, Math.max(1, Number(limit) || 150));
      const cleanQuery = String(query || '').trim();
      const [state, settings] = await Promise.all([readStore(), resolveSettings()]);
      const matchedCustomerPhones = cleanQuery
        ? (state.customers || [])
            .filter(c => [c.name, c.document, c.phone].some(v => String(v || '').toLowerCase().includes(cleanQuery.toLowerCase())))
            .map(c => normalizePhone(c.phone))
            .filter(Boolean)
        : [];
      const [conversations, globalStats] = await Promise.all([
        storage.listConversations({ limit: safeLimit, query: cleanQuery, phones: matchedCustomerPhones }),
        storage.conversationStats ? storage.conversationStats() : Promise.resolve(null)
      ]);
      const enriched = conversations.map(c => ({
        ...c,
        customerMatch: matchCustomer(state, c.phone, c.customerId)
      }));
      const counts = globalStats?.counts || Object.fromEntries(STAGES.map(s => [s, 0]));
      let unreadTotal = globalStats?.unreadTotal ?? 0;
      let botActiveCount = globalStats?.botActiveCount ?? 0;
      const total = globalStats?.total ?? enriched.length;
      if (!globalStats) {
        for (const c of enriched) {
          counts[c.stage] = (counts[c.stage] || 0) + 1;
          unreadTotal += Number(c.unreadCount) || 0;
          if (c.botEnabled !== false) botActiveCount++;
        }
      }
      return {
        conversations: enriched,
        counts,
        metrics: {
          total,
          unreadTotal,
          botActiveCount,
          negotiatingCount: (counts.cotizando || 0) + (counts.separe || 0)
        },
        limit: safeLimit,
        hasMore: total > enriched.length,
        stages: STAGE_LABELS,
        categories: (state.categories || []).map(c => ({ id: c.id, name: c.name || c.id })),
        settings: sanitizeSettings(settings, env)
      };
    },

    async getConversation(id) {
      const [state, conv] = await Promise.all([readStore(), storage.getConversation(id)]);
      if (!conv) throw fail(404, 'Conversación no encontrada.', 'NOT_FOUND');
      if (conv.unreadCount > 0) {
        conv.unreadCount = 0;
        await storage.saveConversation(conv);
      }
      const messages = await storage.listMessages(id, 150);
      return {
        conversation: {
          ...conv,
          customerMatch: matchCustomer(state, conv.phone, conv.customerId)
        },
        messages
      };
    },

    async updateConversation(id, patch = {}) {
      const conv = await storage.getConversation(id);
      if (!conv) throw fail(404, 'Conversación no encontrada.', 'NOT_FOUND');
      if (patch.stage !== undefined) {
        if (!STAGES.includes(patch.stage)) throw fail(400, 'Etapa de embudo inválida.');
        conv.stage = patch.stage;
      }
      if (patch.botEnabled !== undefined) conv.botEnabled = Boolean(patch.botEnabled);
      if (patch.contactName !== undefined) conv.contactName = String(patch.contactName).trim().slice(0, 120) || conv.contactName;
      if (patch.customerId !== undefined) conv.customerId = patch.customerId ? String(patch.customerId) : null;
      if (patch.notes !== undefined) conv.notes = String(patch.notes).slice(0, 2000);
      if (patch.assignedTo !== undefined) conv.assignedTo = String(patch.assignedTo).slice(0, 100);
      if (Array.isArray(patch.tags)) conv.tags = patch.tags.map(t => String(t).trim()).filter(Boolean).slice(0, 12);
      if (Array.isArray(patch.quotedItems)) {
        conv.quotedItems = patch.quotedItems.slice(0, 25).map(item => ({
          productId: String(item.productId || ''),
          sku: String(item.sku || ''),
          name: String(item.name || ''),
          qty: Math.max(0.000001, Number(item.qty) || 1),
          unitPrice: Math.max(0, Number(item.unitPrice) || 0),
          unitCount: item.unitCount != null ? Math.max(1, Math.round(Number(item.unitCount) || 1)) : null,
          measureType: String(item.measureType || ''),
          weightUnit: String(item.weightUnit || 'g')
        })).filter(i => i.productId);
      }
      if (patch.unreadCount !== undefined) conv.unreadCount = Math.max(0, Number(patch.unreadCount) || 0);
      const saved = await storage.saveConversation(conv);
      const state = await readStore();
      return { conversation: { ...saved, customerMatch: matchCustomer(state, saved.phone, saved.customerId) } };
    },

    async sendAgentMessage(id, { text, pauseBot }, user) {
      const conv = await storage.getConversation(id);
      if (!conv) throw fail(404, 'Conversación no encontrada.', 'NOT_FOUND');
      const cleanText = String(text || '').trim();
      if (!cleanText || cleanText.length > 4096) throw fail(400, 'Escribe un mensaje válido (máximo 4096 caracteres).');
      const settings = await resolveSettings();

      const runSend = async () => {
        let delivery = { deliveryStatus: 'simulated', waMessageId: null };
        if (conv.channel === 'instagram') {
          if (settings.igAccessToken && conv.externalUserId) {
            delivery = await sendViaInstagram(settings, conv.externalUserId, { text: cleanText });
          }
        } else if (settings.accessToken && settings.phoneNumberId && !conv.tags?.includes('simulador')) {
          delivery = await sendViaMeta(settings, conv.phone, cleanText);
        } else if (settings.accessToken && settings.phoneNumberId && settings.sandboxMode === false) {
          delivery = await sendViaMeta(settings, conv.phone, cleanText);
        }

        const ts = now();
        const message = await storage.saveMessage({
          id: `MSG-${crypto.randomUUID()}`,
          conversationId: conv.id,
          direction: 'outbound',
          senderType: 'agent',
          senderName: user?.name || 'Asesor',
          senderUserId: user?.id || null,
          text: cleanText,
          timestamp: ts,
          deliveryStatus: delivery.deliveryStatus,
          waMessageId: delivery.waMessageId || null
        });

        const latestConv = (await storage.getConversation(id)) || conv;
        if (pauseBot !== false) latestConv.botEnabled = false;
        latestConv.tags = (latestConv.tags || []).filter(t => t !== 'requiere_asesor');
        latestConv.unreadCount = 0;
        latestConv.lastMessageAt = ts;
        latestConv.lastMessagePreview = cleanText.slice(0, 140);
        await storage.saveConversation(latestConv);

        return { message, conversation: latestConv, simulated: delivery.deliveryStatus === 'simulated' };
      };

      if (conv.channel === 'instagram' && conv.externalUserId) {
        return enqueuePhone(`ig:${conv.externalUserId}`, runSend);
      }
      return runSend();
    },

    async sendAgentMedia(id, { dataBase64, mimeType, filename = '', caption = '', pauseBot }, user) {
      const conv = await storage.getConversation(id);
      if (!conv) throw fail(404, 'Conversación no encontrada.', 'NOT_FOUND');
      if (conv.channel === 'instagram') {
        throw fail(400, 'Por ahora el envío de archivos locales solo está disponible en WhatsApp; en Instagram responde con texto.', 'IG_MEDIA_UPLOAD_UNSUPPORTED');
      }

      const cleanMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
      if (!/^(image\/(jpeg|jpg|png|webp)|application\/pdf)$/.test(cleanMime)) {
        throw fail(400, 'Formato no soportado. Envía imágenes (JPG, PNG, WEBP) o documentos PDF.', 'INVALID_MEDIA_TYPE');
      }
      const rawB64 = String(dataBase64 || '').replace(/^data:[^;]+;base64,/i, '').trim();
      if (!rawB64) throw fail(400, 'No se recibió el archivo.', 'EMPTY_MEDIA');
      const buffer = Buffer.from(rawB64, 'base64');
      if (!buffer.length || buffer.length > 3.2 * 1024 * 1024) {
        throw fail(413, 'El archivo está vacío o supera el límite permitido (3.2 MB).', 'MEDIA_TOO_LARGE');
      }

      const mediaType = cleanMime === 'application/pdf' ? 'document' : 'image';
      const cleanCaption = String(caption || '').trim().slice(0, 1024);
      const cleanName = String(filename || (mediaType === 'document' ? 'documento.pdf' : 'imagen.jpg')).replace(/[^\w.\- ()]/g, '_').slice(0, 120);
      const settings = await resolveSettings();

      let delivery = { deliveryStatus: 'simulated', waMessageId: null };
      let mediaId = null;
      const shouldSendLive = Boolean(settings.accessToken && settings.phoneNumberId && (!conv.tags?.includes('simulador') || settings.sandboxMode === false));
      if (shouldSendLive) {
        mediaId = await uploadMetaMedia(settings, { buffer, mimeType: cleanMime, filename: cleanName });
        const node = { id: mediaId };
        if (cleanCaption) node.caption = cleanCaption;
        if (mediaType === 'document' && cleanName) node.filename = cleanName;
        delivery = await sendViaMetaPayload(settings, conv.phone, {
          type: mediaType,
          [mediaType]: node
        });
      }

      const displayText = mediaType === 'document'
        ? (cleanCaption ? `📄 [${cleanName}] ${cleanCaption}` : `📄 [${cleanName}]`)
        : (cleanCaption ? `📷 [Imagen] ${cleanCaption}` : '📷 [Imagen enviada]');

      const ts = now();
      const message = await storage.saveMessage({
        id: `MSG-${crypto.randomUUID()}`,
        conversationId: conv.id,
        direction: 'outbound',
        senderType: 'agent',
        senderName: user?.name || 'Asesor',
        senderUserId: user?.id || null,
        text: displayText,
        timestamp: ts,
        deliveryStatus: delivery.deliveryStatus,
        waMessageId: delivery.waMessageId || null,
        mediaType,
        ...(mediaId ? { mediaId } : {}),
        mediaMime: cleanMime,
        ...(mediaType === 'document' ? { mediaFilename: cleanName } : {})
      });

      const latestConv = (await storage.getConversation(id)) || conv;
      if (pauseBot !== false) latestConv.botEnabled = false;
      latestConv.tags = (latestConv.tags || []).filter(t => t !== 'requiere_asesor');
      latestConv.unreadCount = 0;
      latestConv.lastMessageAt = ts;
      latestConv.lastMessagePreview = displayText.slice(0, 140);
      await storage.saveConversation(latestConv);

      return { message, conversation: latestConv, simulated: delivery.deliveryStatus === 'simulated' };
    },

    async sendProductPhoto(id, { productId = '', imageUrl = '', caption = '', pauseBot } = {}, user) {
      const conv = await storage.getConversation(id);
      if (!conv) throw fail(404, 'Conversación no encontrada.', 'NOT_FOUND');
      const state = await readStore();
      const product = productId ? (state?.products || []).find(p => String(p.id) === String(productId)) : null;
      const cleanUrl = String(imageUrl || product?.imageUrl || '').trim();
      let parsedUrl;
      try {
        parsedUrl = new URL(cleanUrl);
      } catch (_) {
        throw fail(400, 'Este producto no tiene una URL de foto válida.', 'INVALID_PRODUCT_PHOTO');
      }
      if (parsedUrl.protocol !== 'https:') {
        throw fail(400, 'Este producto no tiene una URL de foto válida.', 'INVALID_PRODUCT_PHOTO');
      }
      const allowedHost = /(^|\.)(cloudinary\.com|fbsbx\.com|fbcdn\.net|cdninstagram\.com)$/i.test(parsedUrl.hostname);
      if (!allowedHost && !product) {
        throw fail(400, 'Origen de imagen no autorizado.', 'UNTRUSTED_MEDIA_HOST');
      }
      const cleanCaption = String(caption || product?.name || '').trim().slice(0, 1024);
      const settings = await resolveSettings();

      const runSend = async () => {
        let delivery = { deliveryStatus: 'simulated', waMessageId: null };
        if (conv.channel === 'instagram') {
          if (settings.igAccessToken && conv.externalUserId) {
            delivery = await sendViaInstagramImageUrl(settings, conv.externalUserId, cleanUrl);
          }
        } else if (settings.accessToken && settings.phoneNumberId && (!conv.tags?.includes('simulador') || settings.sandboxMode === false)) {
          delivery = await sendViaMetaImageUrl(settings, conv.phone, cleanUrl, cleanCaption);
        }

        const ts = now();
        const displayText = cleanCaption ? `📷 [Foto] ${cleanCaption}` : '📷 [Foto de catálogo enviada]';
        const message = await storage.saveMessage({
          id: `MSG-${crypto.randomUUID()}`,
          conversationId: conv.id,
          direction: 'outbound',
          senderType: 'agent',
          senderName: user?.name || 'Asesor',
          senderUserId: user?.id || null,
          text: displayText,
          timestamp: ts,
          deliveryStatus: delivery.deliveryStatus,
          waMessageId: delivery.waMessageId || null,
          mediaType: 'image',
          mediaUrl: cleanUrl
        });

        const latestConv = (await storage.getConversation(id)) || conv;
        if (pauseBot !== false) latestConv.botEnabled = false;
        latestConv.tags = (latestConv.tags || []).filter(t => t !== 'requiere_asesor');
        latestConv.unreadCount = 0;
        latestConv.lastMessageAt = ts;
        latestConv.lastMessagePreview = displayText.slice(0, 140);
        await storage.saveConversation(latestConv);
        return { message, conversation: latestConv, simulated: delivery.deliveryStatus === 'simulated' };
      };

      if (conv.channel === 'instagram' && conv.externalUserId) {
        return enqueuePhone(`ig:${conv.externalUserId}`, runSend);
      }
      return runSend();
    },

    async openOrCreateConversation({ phone = '', contactName = '', customerId = '' } = {}) {
      const [state, settings] = await Promise.all([readStore(), resolveSettings()]);
      const cust = customerId ? (state.customers || []).find(c => c.id === customerId) : null;
      const targetPhone = phone || cust?.phone || '';
      const targetName = contactName || cust?.name || '';
      const normalized = normalizePhone(targetPhone);
      if (!normalized || normalized.length < 7) {
        throw fail(400, 'Ingresa un número de teléfono válido para WhatsApp.', 'INVALID_PHONE');
      }

      return enqueuePhone(normalized, async () => {
        const matched = matchCustomer(state, normalized, customerId || cust?.id || '');
        const existing = await storage.findConversationByPhone(normalized);
        if (existing) {
          let dirty = false;
          if (matched && !existing.customerId) {
            existing.customerId = matched.id;
            dirty = true;
          }
          if (targetName && (!existing.contactName || existing.contactName.startsWith('+'))) {
            existing.contactName = targetName;
            dirty = true;
          }
          if (dirty) await storage.saveConversation(existing);
          return {
            conversation: { ...existing, customerMatch: matched },
            created: false
          };
        }

        const ts = now();
        const conv = {
          id: `CRM-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
          phone: normalized,
          contactName: String(targetName || matched?.name || `+${normalized}`).trim(),
          customerId: matched?.id || null,
          stage: 'nuevo',
          botEnabled: settings.botEnabled !== false,
          unreadCount: 0,
          tags: settings.sandboxMode !== false && !settings.accessToken ? ['simulador'] : ['whatsapp'],
          quotedItems: [],
          notes: '',
          assignedTo: '',
          channel: 'whatsapp',
          createdAt: ts,
          lastMessageAt: ts,
          lastMessagePreview: 'Chat listo para escribir'
        };
        await storage.saveConversation(conv);
        return {
          conversation: { ...conv, customerMatch: matched },
          created: true
        };
      });
    },

    async generateDraft(id, customInstruction = '') {
      const [state, conv, settings] = await Promise.all([
        readStore(),
        storage.getConversation(id),
        resolveSettings()
      ]);
      if (!conv) throw fail(404, 'Conversación no encontrada.', 'NOT_FOUND');
      const history = await storage.listMessages(id, 12);
      const inboundTexts = history.filter(m => m.direction === 'inbound').slice(-3).map(m => m.text);
      const lastInboundText = inboundTexts[inboundTexts.length - 1] || '';
      const querySeed = [customInstruction, lastInboundText].filter(Boolean).join(' ');
      const catalogSummary = buildPublicCatalogSummary(state, querySeed, inboundTexts.slice(0, -1), settings.botGramRates);
      const aiKey = await getAiKey(state);
      const draft = await generateAiReply({
        messageText: customInstruction || lastInboundText || 'Saluda al cliente y ofrece ayuda con nuestro catálogo.',
        history,
        catalogSummary,
        settings,
        conversation: conv,
        aiKey,
        fetchImpl
      });
      return {
        draft: draft.text,
        model: draft.model,
        simulated: draft.simulated,
        fallbackReason: draft.fallbackReason || null,
        catalogProductsUsed: catalogSummary.products.length
      };
    },

    async catalogSearch(query = '') {
      const state = await readStore();
      return {
        products: searchCatalog(state, query, 20),
        metalRates: state?.store?.metalRates || {}
      };
    },

    async updateSettings(payload = {}) {
      const current = await storage.getSettings();
      const next = {
        ...DEFAULT_SETTINGS,
        ...current,
        botEnabled: payload.botEnabled !== undefined ? Boolean(payload.botEnabled) : current.botEnabled,
        sandboxMode: payload.sandboxMode !== undefined ? Boolean(payload.sandboxMode) : current.sandboxMode,
        phoneNumberId: payload.phoneNumberId !== undefined ? String(payload.phoneNumberId).trim() : current.phoneNumberId,
        wabaId: payload.wabaId !== undefined ? String(payload.wabaId).trim() : current.wabaId,
        igEnabled: payload.igEnabled !== undefined ? Boolean(payload.igEnabled) : Boolean(current.igEnabled),
        igAccountId: payload.igAccountId !== undefined ? String(payload.igAccountId).trim() : String(current.igAccountId || ''),
        botName: payload.botName !== undefined ? String(payload.botName).trim().slice(0, 80) || DEFAULT_SETTINGS.botName : current.botName,
        botGreeting: payload.botGreeting !== undefined ? String(payload.botGreeting).trim().slice(0, 500) || DEFAULT_SETTINGS.botGreeting : current.botGreeting,
        botInstructions: payload.botInstructions !== undefined ? String(payload.botInstructions).trim().slice(0, 2000) || DEFAULT_SETTINGS.botInstructions : current.botInstructions,
        botGramRates: payload.botGramRates !== undefined ? sanitizeBotGramRates(payload.botGramRates) : sanitizeBotGramRates(current.botGramRates),
        updatedAt: new Date(now()).toISOString()
      };
      if (payload.accessToken !== undefined && String(payload.accessToken).trim() && !String(payload.accessToken).includes('••••')) {
        next.accessToken = String(payload.accessToken).trim();
      }
      if (payload.verifyToken !== undefined && String(payload.verifyToken).trim() && !String(payload.verifyToken).includes('••••')) {
        next.verifyToken = String(payload.verifyToken).trim();
      }
      if (payload.appSecret !== undefined && String(payload.appSecret).trim() && !String(payload.appSecret).includes('••••')) {
        next.appSecret = String(payload.appSecret).trim();
      }
      if (payload.igAccessToken !== undefined && String(payload.igAccessToken).trim() && !String(payload.igAccessToken).includes('••••')) {
        next.igAccessToken = String(payload.igAccessToken).trim();
      }
      if (payload.igVerifyToken !== undefined && String(payload.igVerifyToken).trim() && !String(payload.igVerifyToken).includes('••••')) {
        next.igVerifyToken = String(payload.igVerifyToken).trim();
      }
      if (payload.igAppSecret !== undefined && String(payload.igAppSecret).trim() && !String(payload.igAppSecret).includes('••••')) {
        next.igAppSecret = String(payload.igAppSecret).trim();
      }
      await storage.saveSettings(next);
      return { settings: sanitizeSettings(next, env) };
    },

    async updateBotGramRates(rawRates = {}) {
      const current = await storage.getSettings();
      const next = {
        ...DEFAULT_SETTINGS,
        ...current,
        botGramRates: sanitizeBotGramRates(rawRates),
        updatedAt: new Date(now()).toISOString()
      };
      await storage.saveSettings(next);
      return { settings: sanitizeSettings(next, env) };
    },

    async simulateInbound({ phone, contactName, text }) {
      const settings = await resolveSettings();
      if (settings.sandboxMode === false) {
        throw fail(403, 'El simulador está desactivado en este entorno.', 'SANDBOX_DISABLED');
      }
      return ingestInbound({
        phone: phone || '573001112233',
        contactName: contactName || 'Cliente Simulado',
        text,
        source: 'simulator'
      });
    },

    async verifyWebhook(query = {}) {
      const settings = await resolveSettings();
      const expected = String(settings.verifyToken || '').trim();
      if (!expected) throw fail(503, 'Verify token no configurado.');
      if (query['hub.mode'] === 'subscribe' && query['hub.verify_token'] === expected) {
        return String(query['hub.challenge'] || '');
      }
      throw fail(403, 'Verificación de webhook inválida.');
    },

    async handleMetaWebhook({ body, rawBody, signature }) {
      const settings = await resolveSettings();
      if (!settings.appSecret && (Boolean(env.VERCEL) || settings.sandboxMode === false)) {
        throw fail(503, 'App Secret de WhatsApp no configurado para validar firmas en producción.', 'MISSING_APP_SECRET');
      }
      if (settings.appSecret && !verifyMetaSignature(rawBody, signature, settings.appSecret)) {
        throw fail(403, 'Firma de webhook inválida.', 'INVALID_SIGNATURE');
      }
      const entries = Array.isArray(body?.entry) ? body.entry : [];
      const results = [];
      for (const entry of entries) {
        for (const change of entry?.changes || []) {
          const val = change?.value || {};
          for (const st of val.statuses || []) {
            if (st.id && st.status) {
              await storage.updateMessageStatusByExternalId(st.id, st.status);
            }
          }
          const contacts = new Map((val.contacts || []).map(c => [normalizePhone(c.wa_id), c.profile?.name || '']));
          for (const msg of val.messages || []) {
            const from = normalizePhone(msg.from);
            const extracted = extractMetaInboundPayload(msg);
            if (!from || !extracted?.text) continue;
            const res = await ingestInbound({
              phone: from,
              contactName: contacts.get(from) || '',
              text: extracted.text,
              waMessageId: msg.id || '',
              source: 'meta',
              mediaType: extracted.mediaType,
              mediaId: extracted.mediaId,
              mediaMime: extracted.mediaMime,
              mediaFilename: extracted.mediaFilename
            });
            results.push(res);
          }
        }
      }
      return { ok: true, processed: results.length };
    },

    async fetchMedia(mediaId) {
      const cleanId = String(mediaId || '').trim();
      if (!/^[a-zA-Z0-9_-]{4,120}$/.test(cleanId)) {
        throw fail(400, 'Identificador de archivo inválido.', 'INVALID_MEDIA_ID');
      }
      const settings = await resolveSettings();
      if (!settings.accessToken) {
        throw fail(503, 'Token de WhatsApp Cloud API no configurado.', 'MISSING_WA_TOKEN');
      }
      const metaRes = await fetchImpl(`https://graph.facebook.com/v21.0/${encodeURIComponent(cleanId)}`, {
        headers: { Authorization: `Bearer ${settings.accessToken}` },
        signal: AbortSignal.timeout(20000)
      });
      const metaJson = await metaRes.json().catch(() => ({}));
      if (!metaRes.ok || !metaJson.url) {
        throw fail(metaRes.status === 404 ? 404 : 502, metaJson.error?.message || 'No se pudo obtener la URL del archivo en Meta.', 'META_MEDIA_LOOKUP_FAILED');
      }
      let parsed;
      try {
        parsed = new URL(metaJson.url);
      } catch (_) {
        throw fail(502, 'URL de archivo inválida devuelta por Meta.', 'INVALID_MEDIA_URL');
      }
      const allowedHost = /(^|\.)(fbsbx\.com|fbcdn\.net|whatsapp\.net|facebook\.com)$/i.test(parsed.hostname);
      if (parsed.protocol !== 'https:' || !allowedHost) {
        throw fail(502, 'Origen de archivo no autorizado.', 'UNTRUSTED_MEDIA_HOST');
      }
      const fileSize = Number(metaJson.file_size || 0);
      if (fileSize > 16 * 1024 * 1024) {
        throw fail(413, 'El archivo supera el límite permitido (16 MB).', 'MEDIA_TOO_LARGE');
      }
      const binRes = await fetchImpl(parsed.toString(), {
        headers: { Authorization: `Bearer ${settings.accessToken}` },
        signal: AbortSignal.timeout(20000)
      });
      if (!binRes.ok) {
        throw fail(502, 'No se pudo descargar el archivo desde WhatsApp.', 'META_MEDIA_DOWNLOAD_FAILED');
      }
      const ab = await binRes.arrayBuffer();
      const buffer = Buffer.from(ab);
      if (buffer.length > 16 * 1024 * 1024) {
        throw fail(413, 'El archivo supera el límite permitido (16 MB).', 'MEDIA_TOO_LARGE');
      }
      const mimeType = String(metaJson.mime_type || binRes.headers?.get?.('content-type') || 'application/octet-stream').split(';')[0].trim();
      return { buffer, mimeType, fileSize: buffer.length };
    },

    async verifyInstagramWebhook(query = {}) {
      const settings = await resolveSettings();
      const expected = String(settings.igVerifyToken || settings.verifyToken || '').trim();
      if (!expected) throw fail(503, 'Verify token de Instagram no configurado.');
      if (query['hub.mode'] === 'subscribe' && query['hub.verify_token'] === expected) {
        return String(query['hub.challenge'] || '');
      }
      throw fail(403, 'Verificación de webhook de Instagram inválida.');
    },

    async handleInstagramWebhook({ body, rawBody, signature }) {
      const settings = await resolveSettings();
      const secret = String(settings.igAppSecret || settings.appSecret || '').trim();
      if (!secret && (Boolean(env.VERCEL) || settings.sandboxMode === false)) {
        throw fail(503, 'App Secret de Instagram no configurado para validar firmas en producción.', 'MISSING_IG_APP_SECRET');
      }
      if (secret && !verifyMetaSignature(rawBody, signature, secret)) {
        throw fail(403, 'Firma de webhook de Instagram inválida.', 'INVALID_SIGNATURE');
      }
      const entries = Array.isArray(body?.entry) ? body.entry : [];
      const results = [];
      for (const entry of entries) {
        const messaging = Array.isArray(entry?.messaging) ? entry.messaging : [];
        for (const event of messaging) {
          const msg = event?.message;
          if (!msg) continue;
          const senderId = String(event?.sender?.id || '').trim();
          const recipientId = String(event?.recipient?.id || '').trim();
          let text = String(msg.text || '').trim();
          const attachments = Array.isArray(msg.attachments) ? msg.attachments : [];
          const firstAtt = attachments[0] || null;
          let mediaType = '';
          let mediaUrl = '';
          if (firstAtt) {
            const attType = String(firstAtt.type || '').toLowerCase();
            mediaUrl = String(firstAtt.payload?.url || '').trim();
            if (attType === 'image') mediaType = 'image';
            else if (attType === 'video' || attType === 'ig_reel') mediaType = 'video';
            else if (attType === 'audio') mediaType = 'audio';
            else if (attType === 'file') mediaType = 'document';
            else mediaType = attType || 'image';
            if (!text) {
              if (mediaType === 'image') text = '📷 [Imagen recibida]';
              else if (mediaType === 'video') text = '🎥 [Video recibido]';
              else if (mediaType === 'audio') text = '🎵 [Audio recibido]';
              else if (mediaType === 'document') text = '📄 [Archivo recibido]';
              else text = '📎 [Adjunto recibido]';
            }
          }
          if (msg.is_echo) {
            if (recipientId && recipientId !== senderId) {
              await recordInstagramEcho({
                externalUserId: recipientId,
                text,
                waMessageId: String(msg.mid || ''),
                mediaType,
                mediaUrl
              });
            }
            continue;
          }
          if (!senderId) continue;
          if (settings.igAccountId && senderId === String(settings.igAccountId).trim()) continue;
          const isStoryReply = Boolean(msg.reply_to?.story);
          if (isStoryReply && !mediaUrl && msg.reply_to?.story?.url) {
            mediaUrl = String(msg.reply_to.story.url).trim();
            mediaType = 'image';
          }
          if (!text && !mediaUrl) continue;
          const res = await ingestInbound({
            channel: 'instagram',
            externalUserId: senderId,
            contactName: '',
            text,
            waMessageId: String(msg.mid || ''),
            source: 'instagram',
            mediaType,
            mediaUrl,
            isStoryReply
          });
          results.push(res);
        }
      }
      return { ok: true, processed: results.length };
    },

    async fetchMediaUrl(rawUrl) {
      const clean = String(rawUrl || '').trim();
      let parsed;
      try {
        parsed = new URL(clean);
      } catch (_) {
        throw fail(400, 'URL de archivo inválida.', 'INVALID_MEDIA_URL');
      }
      const allowedHost = /(^|\.)(cloudinary\.com|fbsbx\.com|fbcdn\.net|cdninstagram\.com|instagram\.com|whatsapp\.net|facebook\.com)$/i.test(parsed.hostname);
      if (parsed.protocol !== 'https:' || !allowedHost) {
        throw fail(400, 'Origen de archivo no autorizado.', 'UNTRUSTED_MEDIA_HOST');
      }
      const binRes = await fetchImpl(parsed.toString(), {
        signal: AbortSignal.timeout(20000)
      });
      if (!binRes.ok) {
        throw fail(502, 'No se pudo descargar el archivo desde Instagram.', 'IG_MEDIA_DOWNLOAD_FAILED');
      }
      const ab = await binRes.arrayBuffer();
      const buffer = Buffer.from(ab);
      if (buffer.length > 16 * 1024 * 1024) {
        throw fail(413, 'El archivo supera el límite permitido (16 MB).', 'MEDIA_TOO_LARGE');
      }
      const mimeType = String(binRes.headers?.get?.('content-type') || 'application/octet-stream').split(';')[0].trim();
      return { buffer, mimeType, fileSize: buffer.length };
    },

    async getAnalytics({ days = 30 } = {}) {
      const periodDays = Math.min(90, Math.max(1, Math.round(Number(days) || 30)));
      const nowTs = now();
      const sinceTs = nowTs - periodDays * 24 * 60 * 60 * 1000;
      const [state, conversations, messages, settings] = await Promise.all([
        readStore(),
        storage.listConversations({ limit: 500 }),
        storage.listRecentMessages
          ? storage.listRecentMessages({ sinceTs, limit: 5000 })
          : Promise.resolve([]),
        resolveSettings()
      ]);
      const report = buildCrmAnalyticsReport({
        conversations,
        messages,
        cashShiftLog: state?.cashShiftLog || null,
        cashShiftsHistory: Array.isArray(state?.cashShiftsHistory) ? state.cashShiftsHistory : [],
        days: periodDays,
        nowTs,
        lastAiAudit: settings.lastAiAudit || null
      });
      return {
        ...report,
        recentSamples: undefined
      };
    },

    async runAnalyticsAiReview({ days = 30 } = {}) {
      const periodDays = Math.min(90, Math.max(1, Math.round(Number(days) || 30)));
      const nowTs = now();
      const sinceTs = nowTs - periodDays * 24 * 60 * 60 * 1000;
      const [state, conversations, messages, currentSettings] = await Promise.all([
        readStore(),
        storage.listConversations({ limit: 500 }),
        storage.listRecentMessages
          ? storage.listRecentMessages({ sinceTs, limit: 5000 })
          : Promise.resolve([]),
        resolveSettings()
      ]);
      const report = buildCrmAnalyticsReport({
        conversations,
        messages,
        cashShiftLog: state?.cashShiftLog || null,
        cashShiftsHistory: Array.isArray(state?.cashShiftsHistory) ? state.cashShiftsHistory : [],
        days: periodDays,
        nowTs,
        lastAiAudit: null
      });
      const aiKey = await getAiKey(state);
      const audit = await evaluateAnalyticsWithDeepSeek({
        report,
        aiKey,
        fetchImpl,
        nowTs
      });
      const persisted = await storage.getSettings();
      const nextSettings = {
        ...DEFAULT_SETTINGS,
        ...persisted,
        lastAiAudit: audit,
        updatedAt: new Date(nowTs).toISOString()
      };
      await storage.saveSettings(nextSettings);
      return {
        ...report,
        recentSamples: undefined,
        lastAiAudit: audit
      };
    }
  };
}

function percentileNumber(list, p = 0.9) {
  if (!Array.isArray(list) || !list.length) return null;
  const sorted = list.slice().sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[idx];
}

function medianNumber(list) {
  if (!Array.isArray(list) || !list.length) return null;
  const sorted = list.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function avgNumber(list) {
  if (!Array.isArray(list) || !list.length) return null;
  return Math.round(list.reduce((s, n) => s + n, 0) / list.length);
}

function formatDurationShort(ms) {
  if (ms === null || ms === undefined || Number.isNaN(Number(ms))) return '—';
  const n = Math.max(0, Number(ms) || 0);
  if (!n && ms === 0) return '0s';
  const sec = Math.round(n / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (min < 60) return remSec > 0 && min < 10 ? `${min}m ${remSec}s` : `${min}m`;
  const hrs = Math.floor(min / 60);
  const remMin = min % 60;
  if (hrs < 24) return remMin > 0 ? `${hrs}h ${remMin}m` : `${hrs}h`;
  const d = Math.floor(hrs / 24);
  return `${d}d ${hrs % 24}h`;
}

function interpolateScoreCurve(mins) {
  const anchors = [
    [2, 40],
    [5, 36],
    [10, 31],
    [15, 26],
    [30, 19],
    [60, 12],
    [240, 4]
  ];
  if (mins <= anchors[0][0]) return anchors[0][1];
  for (let i = 1; i < anchors.length; i += 1) {
    const [x0, y0] = anchors[i - 1];
    const [x1, y1] = anchors[i];
    if (mins <= x1) {
      const t = (mins - x0) / (x1 - x0);
      return Math.round(y0 + t * (y1 - y0));
    }
  }
  return 4;
}

function computeOperationalScore({
  avgWaitMs = null,
  medianWaitMs = null,
  under5Pct = null,
  under15Pct = null,
  unansweredCount = 0,
  activeConversations = 0,
  repliesCount = 0,
  conversionPct = 0
}) {
  if (!repliesCount && !activeConversations) return 0;
  const hasAvg = avgWaitMs !== null && avgWaitMs !== undefined && Number.isFinite(Number(avgWaitMs));
  const hasMed = medianWaitMs !== null && medianWaitMs !== undefined && Number.isFinite(Number(medianWaitMs));
  const cappedAvgMs = hasAvg ? Math.min(Number(avgWaitMs), 4 * 60 * 60 * 1000) : null;
  const effectiveWaitMs = cappedAvgMs !== null && hasMed
    ? Math.round(Number(medianWaitMs) * 0.70 + cappedAvgMs * 0.30)
    : (hasMed ? Number(medianWaitMs) : cappedAvgMs);

  const speedScore = effectiveWaitMs !== null
    ? interpolateScoreCurve(Math.max(0, effectiveWaitMs) / 60000)
    : 22;

  const hasU15 = under15Pct !== null && under15Pct !== undefined && Number.isFinite(Number(under15Pct));
  const hasU5 = under5Pct !== null && under5Pct !== undefined && Number.isFinite(Number(under5Pct));
  let slaScore = 15;
  if (hasU15) {
    const u15Val = Math.min(100, Math.max(0, Number(under15Pct)));
    const u5Val = hasU5 ? Math.min(100, Math.max(0, Number(under5Pct))) : u15Val;
    const blendedSla = u15Val * 0.60 + u5Val * 0.40;
    slaScore = Math.round((blendedSla / 100) * 30);
  }

  const denom = Math.max(1, Number(activeConversations) || 0);
  const unansRatio = activeConversations > 0 ? Math.min(1, Math.max(0, Number(unansweredCount) || 0) / denom) : 0;
  const attentionScore = Math.max(0, Math.round((1 - unansRatio * 1.5) * 20));
  const convScore = Math.min(10, Math.round((Math.min(25, Math.max(0, Number(conversionPct) || 0)) / 25) * 10));
  return Math.max(0, Math.min(100, speedScore + slaScore + attentionScore + convScore));
}

function isPureClosingEmojiAck(text) {
  const s = String(text || '').trim();
  if (!s || s.length > 16) return false;
  if (/[a-zA-Z0-9]/.test(s)) return false;
  return /^[\p{Emoji_Presentation}\p{Extended_Pictographic}\s.!?,👍👌🙏❤️💖👏✨🤝]+$/u.test(s);
}

function selectBalancedSamples(candidates = [], maxTotal = 24) {
  if (!candidates.length) return [];
  const byAdvisor = new Map();
  const sorted = candidates.slice().sort((a, b) => (b._ts || 0) - (a._ts || 0));
  for (const item of sorted) {
    const k = item.advisor || 'Asesor';
    if (!byAdvisor.has(k)) byAdvisor.set(k, []);
    byAdvisor.get(k).push(item);
  }
  const picked = [];
  const queues = [...byAdvisor.values()];
  let round = 0;
  while (picked.length < maxTotal && queues.some(q => q.length > round)) {
    for (const q of queues) {
      if (picked.length >= maxTotal) break;
      if (q[round]) {
        const { _ts, ...pub } = q[round];
        picked.push(pub);
      }
    }
    round += 1;
  }
  return picked;
}

const wantsHumanAdvisor = text => /asesor|humano|persona|vendedor|llamar|queja|garantia|reclamo/i.test(normalizeText(text));

const botReplyHandsOff = text => {
  const norm = normalizeText(text);
  return /(ya notificamos|hemos notificado|notificamos|notifique|derivamos|transferimos|te paso|te comunico|ya le pasamos tu (consulta|mensaje|caso)|pasamos tu (consulta|mensaje|caso)|paso tu (caso|consulta|solicitud|chat))\s+.*asesor|un asesor\s+(humano\s+|de nuestro equipo\s+)?(continuara|seguira|atendera|te respondera|te atendera|se comunicara|tomara|revisara|confirmara la disponibilidad|verificara|ya revisa)|te responde un asesor|enseguida por este chat|atenderte personalmente por este chat/i.test(norm);
};

function parseColombiaDateTimeMs(dateStr, timeStr) {
  const dRaw = String(dateStr || '').trim();
  const tRaw = String(timeStr || '').trim();
  if (!dRaw || !tRaw) return 0;
  let year;
  let month;
  let day;
  let match = dRaw.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (match) {
    year = Number(match[1]);
    month = Number(match[2]);
    day = Number(match[3]);
  } else {
    match = dRaw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (!match) return 0;
    day = Number(match[1]);
    month = Number(match[2]);
    year = Number(match[3]);
  }
  const tMatch = tRaw.match(/(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([ap]\s*\.?\s*m\.?)?/i);
  if (!tMatch) return 0;
  let hh = Number(tMatch[1]);
  const mm = Number(tMatch[2]);
  const ss = Number(tMatch[3] || 0);
  const ampm = String(tMatch[4] || '').replace(/[^ap]/gi, '').toLowerCase();
  if (ampm === 'p' && hh < 12) hh += 12;
  else if (ampm === 'a' && hh === 12) hh = 0;
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day) || hh > 23 || mm > 59 || ss > 59) return 0;
  // Colombia (America/Bogota) is fixed UTC-05:00 year-round
  return Date.UTC(year, month - 1, day, hh, mm, ss) + 5 * 60 * 60 * 1000;
}

function formatBogotaTimeShort(ts) {
  if (!ts) return '';
  try {
    return new Intl.DateTimeFormat('es-CO', {
      timeZone: 'America/Bogota',
      hour: '2-digit',
      minute: '2-digit'
    }).format(new Date(ts));
  } catch (_) {
    return '';
  }
}

function buildCashShiftWindows({ cashShiftLog = null, cashShiftsHistory = [], nowTs = Date.now() } = {}) {
  const raw = [];
  for (const h of (Array.isArray(cashShiftsHistory) ? cashShiftsHistory : [])) {
    if (!h) continue;
    const endMs = Number(h.closedTimestamp) || parseColombiaDateTimeMs(h.date, h.closedAt) || 0;
    const startMs = Number(h.openedTimestamp) ||
      (h.openedIso ? Date.parse(h.openedIso) : 0) ||
      parseColombiaDateTimeMs(h.openedDate || h.date, h.openedAt);
    if (startMs > 0 && endMs > startMs) {
      raw.push({ start: startMs, end: endMs, label: h.closedAt || '' });
    }
  }
  const activeOpen = cashShiftLog && cashShiftLog.status === 'Abierto';
  let currentShiftOpenedAt = '';
  if (activeOpen) {
    const openStart = Number(cashShiftLog.openedTimestamp) ||
      (cashShiftLog.openedIso ? Date.parse(cashShiftLog.openedIso) : 0) ||
      parseColombiaDateTimeMs(cashShiftLog.openedDate, cashShiftLog.openedAt);
    if (openStart > 0 && nowTs >= openStart) {
      raw.push({ start: openStart, end: nowTs, open: true });
      currentShiftOpenedAt = String(cashShiftLog.openedAt || '').trim() || formatBogotaTimeShort(openStart);
    }
  }
  if (!raw.length) {
    return { windows: [], earliestStartMs: 0, isOpenNow: false, shiftCount: 0, currentShiftOpenedAt: '', lastShiftClosedAt: '' };
  }
  const sorted = raw.slice().sort((a, b) => a.start - b.start);
  const windows = [];
  for (const w of sorted) {
    const prev = windows[windows.length - 1];
    if (prev && w.start <= prev.end) {
      prev.end = Math.max(prev.end, w.end);
    } else {
      windows.push({ start: w.start, end: w.end });
    }
  }
  const latestClosed = raw.filter(r => !r.open).sort((a, b) => b.end - a.end)[0];
  const lastShiftClosedAt = latestClosed
    ? (String(latestClosed.label || '').trim() || formatBogotaTimeShort(latestClosed.end))
    : '';
  return {
    windows,
    earliestStartMs: windows[0].start,
    isOpenNow: Boolean(activeOpen && windows.some(w => nowTs >= w.start && nowTs <= w.end)),
    shiftCount: raw.length,
    currentShiftOpenedAt,
    lastShiftClosedAt
  };
}

function computeEffectiveWaitMs(startMs, endMs, shiftState) {
  const calendarMs = Math.max(0, endMs - startMs);
  if (!shiftState || !shiftState.windows || !shiftState.windows.length) return calendarMs;
  if (endMs <= shiftState.earliestStartMs) return calendarMs;
  let total = startMs < shiftState.earliestStartMs ? (shiftState.earliestStartMs - startMs) : 0;
  const effStart = Math.max(startMs, shiftState.earliestStartMs);
  for (const w of shiftState.windows) {
    if (w.end <= effStart) continue;
    if (w.start >= endMs) break;
    const overlap = Math.min(endMs, w.end) - Math.max(effStart, w.start);
    if (overlap > 0) total += overlap;
  }
  return Math.max(0, total);
}

function buildCrmAnalyticsReport({
  conversations = [],
  messages = [],
  cashShiftLog = null,
  cashShiftsHistory = [],
  days = 30,
  nowTs = Date.now(),
  lastAiAudit = null
} = {}) {
  const periodDays = Math.min(90, Math.max(1, Math.round(Number(days) || 30)));
  const sinceTs = nowTs - periodDays * 24 * 60 * 60 * 1000;
  const shiftState = buildCashShiftWindows({ cashShiftLog, cashShiftsHistory, nowTs });
  const toEpochMs = v => (typeof v === 'number' && Number.isFinite(v)) ? v : (Date.parse(String(v || '')) || 0);
  const convMap = new Map((conversations || []).map(c => [c.id, c]));
  const byConv = new Map();

  for (const m of (messages || [])) {
    if (!m || !m.conversationId) continue;
    const msgTs = toEpochMs(m.timestamp);
    if (msgTs < sinceTs) continue;
    if (!byConv.has(m.conversationId)) byConv.set(m.conversationId, []);
    byConv.get(m.conversationId).push({ ...m, _epochTs: msgTs });
  }

  const channelInit = () => ({
    activeConversations: 0,
    inboundCount: 0,
    botReplies: 0,
    agentReplies: 0,
    agentWaits: [],
    botWaits: [],
    unansweredCount: 0,
    convertedCount: 0
  });
  const channels = {
    whatsapp: channelInit(),
    instagram: channelInit()
  };
  const advisorMap = new Map();
  const unansweredThreads = [];
  const sampleCandidates = [];

  for (const [convId, rawMsgs] of byConv.entries()) {
    const conv = convMap.get(convId);
    const chan = conv?.channel === 'instagram' ? 'instagram' : 'whatsapp';
    const chanBucket = channels[chan];
    chanBucket.activeConversations += 1;
    if (conv && ['separe', 'cerrado', 'vendido'].includes(conv.stage)) {
      chanBucket.convertedCount += 1;
    }

    const msgs = rawMsgs.slice().sort((a, b) => (a._epochTs || 0) - (b._epochTs || 0));
    let anyWaitSince = null;
    let humanWaitSince = null;
    let lastInboundMsg = null;
    let hadPriorOutbound = false;
    let lastAdvisorName = '';

    for (const msg of msgs) {
      const ts = msg._epochTs || toEpochMs(msg.timestamp);
      if (msg.direction === 'inbound') {
        chanBucket.inboundCount += 1;
        const isClosingAck = hadPriorOutbound &&
          anyWaitSince === null &&
          humanWaitSince === null &&
          !msg.mediaType &&
          (classifyGreetingOrCourtesy(msg.text) === 'courtesy' || isPureClosingEmojiAck(msg.text));
        if (!isClosingAck) {
          if (anyWaitSince === null) anyWaitSince = ts;
          if (humanWaitSince === null) humanWaitSince = ts;
          lastInboundMsg = msg;
        }
      } else if (msg.direction === 'outbound') {
        hadPriorOutbound = true;
        if (msg.senderType === 'bot') {
          if (msg.text === '📷 [Foto de catálogo enviada]') continue;
          chanBucket.botReplies += 1;
          if (anyWaitSince !== null) {
            chanBucket.botWaits.push(Math.max(0, ts - anyWaitSince));
            anyWaitSince = null;
          }
          const isHandoff = botReplyHandsOff(msg.text) || /-handoff$/i.test(String(msg.model || ''));
          if (!isHandoff) {
            // Bot answered cleanly; human wait only resumes if client asks again
            humanWaitSince = null;
          }
        } else {
          // Human advisor reply (CRM or Instagram App)
          chanBucket.agentReplies += 1;
          const advisorName = String(msg.senderName || 'Asesor').trim() || 'Asesor';
          lastAdvisorName = advisorName;
          if (!advisorMap.has(advisorName)) {
            advisorMap.set(advisorName, {
              name: advisorName,
              repliesCount: 0,
              whatsappReplies: 0,
              instagramReplies: 0,
              convIds: new Set(),
              convertedConvIds: new Set(),
              unansweredConvIds: new Set(),
              waits: []
            });
          }
          const adv = advisorMap.get(advisorName);
          adv.repliesCount += 1;
          if (chan === 'instagram') adv.instagramReplies += 1;
          else adv.whatsappReplies += 1;
          adv.convIds.add(convId);
          if (conv && ['separe', 'cerrado', 'vendido'].includes(conv.stage)) {
            adv.convertedConvIds.add(convId);
          }

          const waitRef = humanWaitSince !== null ? humanWaitSince : anyWaitSince;
          let waitMs = null;
          if (waitRef !== null) {
            waitMs = computeEffectiveWaitMs(waitRef, ts, shiftState);
            chanBucket.agentWaits.push(waitMs);
            adv.waits.push(waitMs);
          }
          if (lastInboundMsg) {
            sampleCandidates.push({
              _ts: ts,
              channel: chan,
              advisor: advisorName,
              contact: conv?.contactName || 'Cliente',
              waitText: waitMs !== null ? formatDurationShort(waitMs) : 'N/A',
              clientText: String(lastInboundMsg.text || '').slice(0, 140),
              replyText: String(msg.text || '').slice(0, 160),
              stage: conv?.stage || 'nuevo'
            });
          }
          anyWaitSince = null;
          humanWaitSince = null;
          lastInboundMsg = null;
        }
      }
    }

    const pendingTs = humanWaitSince !== null ? humanWaitSince : anyWaitSince;
    const isFinalizedStage = conv && ['cerrado', 'perdido'].includes(conv.stage);
    if (pendingTs !== null && lastInboundMsg && !isFinalizedStage) {
      const shiftWaitMs = computeEffectiveWaitMs(pendingTs, nowTs, shiftState);
      const calendarWaitMs = Math.max(0, nowTs - pendingTs);
      const outOfHours = Boolean(shiftState.windows.length && !shiftState.isOpenNow && shiftWaitMs === 0);
      if (!outOfHours) {
        chanBucket.unansweredCount += 1;
        const ownerName = String(conv?.assignedTo || lastAdvisorName || '').trim();
        if (ownerName && advisorMap.has(ownerName)) {
          advisorMap.get(ownerName).unansweredConvIds.add(convId);
        }
      } else {
        chanBucket.outOfHoursUnansweredCount = (chanBucket.outOfHoursUnansweredCount || 0) + 1;
      }
      unansweredThreads.push({
        conversationId: convId,
        contactName: conv?.contactName || conv?.externalUserId || conv?.phone || 'Cliente',
        channel: chan,
        waitingMs: shiftState.windows.length ? shiftWaitMs : calendarWaitMs,
        calendarWaitingMs: calendarWaitMs,
        outOfHours,
        lastText: String(lastInboundMsg.text || '').slice(0, 90)
      });
    }
  }

  const allAgentWaits = [...channels.whatsapp.agentWaits, ...channels.instagram.agentWaits];
  const allBotWaits = [...channels.whatsapp.botWaits, ...channels.instagram.botWaits];
  const totalInbound = channels.whatsapp.inboundCount + channels.instagram.inboundCount;
  const totalBotReplies = channels.whatsapp.botReplies + channels.instagram.botReplies;
  const totalAgentReplies = channels.whatsapp.agentReplies + channels.instagram.agentReplies;
  const totalActiveConvs = channels.whatsapp.activeConversations + channels.instagram.activeConversations;
  const totalConverted = channels.whatsapp.convertedCount + channels.instagram.convertedCount;
  const unansweredCount = unansweredThreads.filter(t => !t.outOfHours).length;
  const outOfHoursUnansweredCount = unansweredThreads.filter(t => t.outOfHours).length;

  const pctWithin = (arr, maxMs) => arr.length ? Math.round((arr.filter(w => w <= maxMs).length / arr.length) * 100) : null;
  const under5mPct = pctWithin(allAgentWaits, 5 * 60 * 1000);
  const under15mPct = pctWithin(allAgentWaits, 15 * 60 * 1000);
  const avgAgentWaitMs = avgNumber(allAgentWaits);
  const medianAgentWaitMs = medianNumber(allAgentWaits);
  const p90AgentWaitMs = percentileNumber(allAgentWaits, 0.9);
  const avgBotWaitMs = avgNumber(allBotWaits);
  const conversionPct = totalActiveConvs > 0 ? Math.round((totalConverted / totalActiveConvs) * 100) : 0;
  const totalReplies = totalBotReplies + totalAgentReplies;
  const botSharePct = totalReplies > 0 ? Math.round((totalBotReplies / totalReplies) * 100) : 0;

  const summarizeChannel = (b) => {
    const chUnder5 = pctWithin(b.agentWaits, 5 * 60 * 1000);
    const chUnder15 = pctWithin(b.agentWaits, 15 * 60 * 1000);
    const chAvg = avgNumber(b.agentWaits);
    const chMed = medianNumber(b.agentWaits);
    const scoreWaits = b.agentWaits.length ? b.agentWaits : b.botWaits;
    const chConvPct = b.activeConversations > 0 ? Math.round((b.convertedCount / b.activeConversations) * 100) : 0;
    return {
      activeConversations: b.activeConversations,
      inboundCount: b.inboundCount,
      botReplies: b.botReplies,
      agentReplies: b.agentReplies,
      avgAgentResponseMs: chAvg,
      medianAgentResponseMs: chMed,
      p90AgentResponseMs: percentileNumber(b.agentWaits, 0.9),
      avgBotResponseMs: avgNumber(b.botWaits),
      under5mPct: chUnder5,
      under15mPct: chUnder15,
      unansweredCount: b.unansweredCount,
      outOfHoursUnansweredCount: b.outOfHoursUnansweredCount || 0,
      convertedCount: b.convertedCount,
      score: computeOperationalScore({
        avgWaitMs: avgNumber(scoreWaits),
        medianWaitMs: medianNumber(scoreWaits),
        under5Pct: pctWithin(scoreWaits, 5 * 60 * 1000),
        under15Pct: pctWithin(scoreWaits, 15 * 60 * 1000),
        unansweredCount: b.unansweredCount,
        activeConversations: b.activeConversations,
        repliesCount: b.agentReplies + b.botReplies,
        conversionPct: chConvPct
      })
    };
  };

  const byAdvisor = [...advisorMap.values()].map(adv => {
    const avgWait = avgNumber(adv.waits);
    const medWait = medianNumber(adv.waits);
    const u5 = pctWithin(adv.waits, 5 * 60 * 1000);
    const u15 = pctWithin(adv.waits, 15 * 60 * 1000);
    const chats = adv.convIds.size;
    const convs = adv.convertedConvIds.size;
    const pendingOwned = adv.unansweredConvIds.size;
    const convPct = chats > 0 ? Math.round((convs / chats) * 100) : 0;
    return {
      name: adv.name,
      repliesCount: adv.repliesCount,
      whatsappReplies: adv.whatsappReplies,
      instagramReplies: adv.instagramReplies,
      conversationsHandled: chats,
      convertedCount: convs,
      unansweredOwnedCount: pendingOwned,
      measuredWaitsCount: adv.waits.length,
      avgResponseMs: avgWait,
      medianResponseMs: medWait,
      p90ResponseMs: percentileNumber(adv.waits, 0.9),
      fastestResponseMs: adv.waits.length ? Math.min(...adv.waits) : null,
      slowestResponseMs: adv.waits.length ? Math.max(...adv.waits) : null,
      under5mPct: u5,
      under15mPct: u15,
      score: computeOperationalScore({
        avgWaitMs: avgWait,
        medianWaitMs: medWait,
        under5Pct: u5,
        under15Pct: u15,
        unansweredCount: pendingOwned,
        activeConversations: chats,
        repliesCount: adv.repliesCount,
        conversionPct: convPct
      })
    };
  }).sort((a, b) => b.repliesCount - a.repliesCount || b.score - a.score);

  unansweredThreads.sort((a, b) => Number(a.outOfHours) - Number(b.outOfHours) || b.waitingMs - a.waitingMs || b.calendarWaitingMs - a.calendarWaitingMs);
  const recentSamples = selectBalancedSamples(sampleCandidates, 24);

  return {
    periodDays,
    generatedAt: new Date(nowTs).toISOString(),
    shiftContext: {
      active: Boolean(shiftState.windows.length),
      isOpenNow: shiftState.isOpenNow,
      shiftCount: shiftState.shiftCount,
      currentShiftOpenedAt: shiftState.currentShiftOpenedAt,
      lastShiftClosedAt: shiftState.lastShiftClosedAt
    },
    summary: {
      totalConversationsTracked: conversations.length,
      activeConversations: totalActiveConvs,
      totalInbound,
      botReplies: totalBotReplies,
      agentReplies: totalAgentReplies,
      botSharePct,
      avgBotResponseMs: avgBotWaitMs,
      avgAgentResponseMs: avgAgentWaitMs,
      medianAgentResponseMs: medianAgentWaitMs,
      p90AgentResponseMs: p90AgentWaitMs,
      under5mPct,
      under15mPct,
      unansweredCount,
      outOfHoursUnansweredCount,
      convertedCount: totalConverted,
      conversionPct,
      operationalScore: computeOperationalScore({
        avgWaitMs: avgAgentWaitMs,
        medianWaitMs: medianAgentWaitMs,
        under5Pct: under5mPct,
        under15Pct: under15mPct,
        unansweredCount,
        activeConversations: totalActiveConvs,
        repliesCount: totalAgentReplies + totalBotReplies,
        conversionPct
      })
    },
    channels: {
      whatsapp: summarizeChannel(channels.whatsapp),
      instagram: summarizeChannel(channels.instagram)
    },
    byAdvisor,
    unansweredThreads: unansweredThreads.slice(0, 15),
    recentSamples,
    lastAiAudit
  };
}

function buildDeterministicAiAudit(report, nowTs = Date.now(), reason = '') {
  const s = report.summary || {};
  const wa = report.channels?.whatsapp || {};
  const ig = report.channels?.instagram || {};
  const score = Number(s.operationalScore || 0);
  const grade = score >= 85 ? 'Excelente' : score >= 70 ? 'Bueno' : score >= 50 ? 'Mejorable' : 'Crítico';
  const recs = [];
  if (s.unansweredCount > 0) {
    recs.push(`Atender de inmediato los ${s.unansweredCount} chats pendientes sin respuesta para no perder ventas calientes.`);
  }
  if (s.avgAgentResponseMs !== null && s.avgAgentResponseMs > 15 * 60 * 1000) {
    recs.push(`El tiempo promedio de respuesta humana es ${formatDurationShort(s.avgAgentResponseMs)}; fijar meta interna menor a 10 minutos.`);
  }
  if (ig.activeConversations > 0 && ig.avgAgentResponseMs !== null && wa.avgAgentResponseMs !== null && ig.avgAgentResponseMs > wa.avgAgentResponseMs * 1.4) {
    recs.push(`Instagram Direct tarda más (${formatDurationShort(ig.avgAgentResponseMs)}) que WhatsApp (${formatDurationShort(wa.avgAgentResponseMs)}); revisar notificaciones del CRM.`);
  }
  if (s.under15mPct !== null && s.under15mPct < 75 && s.agentReplies > 0) {
    recs.push(`Solo ${s.under15mPct}% de las respuestas humanas salen en ≤ 15 min; usar respuestas rápidas y "Redactar con IA" para agilizar cotizaciones.`);
  }
  if (!recs.length) {
    recs.push('Mantener los tiempos de respuesta actuales (< 15 min) y reforzar el cierre pidiendo abono de Plan Separe cuando el cliente cotice una referencia.');
  }
  return {
    analyzedAt: new Date(nowTs).toISOString(),
    periodDays: report.periodDays,
    model: 'nexus-metrics-evaluator',
    fallbackReason: reason || undefined,
    overallScore: score,
    grade,
    executiveSummary: `En los últimos ${report.periodDays} días se registraron ${s.totalInbound} mensajes entrantes (${s.activeConversations} chats activos). Los asesores promedian ${formatDurationShort(s.avgAgentResponseMs)} por respuesta (${s.under15mPct !== null && s.under15mPct !== undefined ? `${s.under15mPct}%` : 'sin SLA'} en ≤ 15 min) y el Bot IA cubrió ${s.botSharePct}% de las respuestas.`,
    advisorReviews: (report.byAdvisor || []).map(a => ({
      name: a.name,
      qualityScore: a.score,
      strength: a.avgResponseMs !== null && a.avgResponseMs <= 10 * 60 * 1000 ? `Excelente agilidad (${formatDurationShort(a.avgResponseMs)} promedio).` : `${a.repliesCount} respuestas gestionadas en el periodo.`,
      weakness: a.under15mPct !== null && a.under15mPct < 70 && a.measuredWaitsCount > 0 ? `Baja tasa de respuesta ≤ 15 min (${a.under15mPct}%).` : 'Puede potenciar cierres haciendo seguimiento a cotizaciones abiertas.',
      tip: a.measuredWaitsCount > 0 && a.avgResponseMs !== null && a.avgResponseMs > 15 * 60 * 1000 ? 'Priorizar chats con etiqueta "Pide asesor" antes de 10 minutos.' : 'Cerrar cada cotización preguntando método de pago o Plan Separe.'
    })),
    channelInsights: {
      whatsapp: `WhatsApp: ${wa.activeConversations} chats activos, tiempo promedio humano ${formatDurationShort(wa.avgAgentResponseMs)}, pendientes: ${wa.unansweredCount}.`,
      instagram: `Instagram: ${ig.activeConversations} chats activos, tiempo promedio humano ${formatDurationShort(ig.avgAgentResponseMs)}, pendientes: ${ig.unansweredCount}.`
    },
    recommendations: recs.slice(0, 5)
  };
}

async function evaluateAnalyticsWithDeepSeek({ report, aiKey, fetchImpl = global.fetch, nowTs = Date.now() }) {
  const key = String(aiKey || '').trim();
  if (!key || typeof fetchImpl !== 'function' || !(report.summary?.totalInbound > 0 || report.byAdvisor?.length > 0)) {
    return buildDeterministicAiAudit(report, nowTs, key ? 'no_activity' : 'no_ai_key');
  }
  const compactStats = {
    periodDays: report.periodDays,
    shiftHoursMode: report.shiftContext?.active ? 'cash_shifts' : 'calendar_24h',
    storeOpenNow: Boolean(report.shiftContext?.isOpenNow),
    summary: {
      ...report.summary,
      avgAgentResponseText: formatDurationShort(report.summary.avgAgentResponseMs),
      medianAgentResponseText: formatDurationShort(report.summary.medianAgentResponseMs),
      p90AgentResponseText: formatDurationShort(report.summary.p90AgentResponseMs),
      avgBotResponseText: formatDurationShort(report.summary.avgBotResponseMs)
    },
    channels: {
      whatsapp: {
        ...report.channels.whatsapp,
        avgAgentResponseText: formatDurationShort(report.channels.whatsapp.avgAgentResponseMs),
        medianAgentResponseText: formatDurationShort(report.channels.whatsapp.medianAgentResponseMs),
        p90AgentResponseText: formatDurationShort(report.channels.whatsapp.p90AgentResponseMs)
      },
      instagram: {
        ...report.channels.instagram,
        avgAgentResponseText: formatDurationShort(report.channels.instagram.avgAgentResponseMs),
        medianAgentResponseText: formatDurationShort(report.channels.instagram.medianAgentResponseMs),
        p90AgentResponseText: formatDurationShort(report.channels.instagram.p90AgentResponseMs)
      }
    },
    advisors: (report.byAdvisor || []).map(a => ({
      name: a.name,
      repliesCount: a.repliesCount,
      whatsappReplies: a.whatsappReplies,
      instagramReplies: a.instagramReplies,
      conversationsHandled: a.conversationsHandled,
      unansweredOwnedCount: a.unansweredOwnedCount || 0,
      avgResponseText: formatDurationShort(a.avgResponseMs),
      medianResponseText: formatDurationShort(a.medianResponseMs),
      p90ResponseText: formatDurationShort(a.p90ResponseMs),
      under5mPct: a.under5mPct,
      under15mPct: a.under15mPct,
      convertedCount: a.convertedCount,
      operationalScore: a.score
    })),
    unansweredSample: (report.unansweredThreads || []).slice(0, 6).map(t => ({
      channel: t.channel,
      contactName: t.contactName,
      waitingText: formatDurationShort(t.waitingMs),
      lastText: t.lastText
    })),
    samples: report.recentSamples || []
  };

  const systemPrompt = `Eres un director comercial y de calidad de servicio al cliente para una joyería de lujo en Colombia (WhatsApp + Instagram Direct).
Analiza las métricas reales y los ejemplos de respuestas de los asesores entregados en JSON.
Nota: cuando shiftHoursMode="cash_shifts", los tiempos y el score ya descuentan horas en que la caja del local estaba cerrada (noche/cierre), y outOfHoursUnansweredCount son mensajes llegados con la tienda ya cerrada que no penalizan a los asesores.
Responde ÚNICAMENTE un JSON válido (sin texto adicional ni bloques markdown) con exactamente esta estructura:
{
  "overallScore": 0-100,
  "grade": "Excelente" | "Bueno" | "Mejorable" | "Crítico",
  "executiveSummary": "Resumen ejecutivo claro en español (máximo 55 palabras)",
  "advisorReviews": [
    { "name": "Nombre exacto del asesor", "qualityScore": 0-100, "strength": "Fortaleza breve (máx 18 palabras)", "weakness": "Aspecto a mejorar (máx 18 palabras)", "tip": "Consejo práctico (máx 18 palabras)" }
  ],
  "channelInsights": {
    "whatsapp": "Diagnóstico breve de WhatsApp (máx 25 palabras)",
    "instagram": "Diagnóstico breve de Instagram (máx 25 palabras)"
  },
  "recommendations": ["Recomendación accionable 1", "Recomendación 2", "Recomendación 3"]
}`;

  try {
    const response = await fetchImpl('https://api.deepseek.com/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: JSON.stringify({ ...compactStats, samples: (compactStats.samples || []).slice(0, 16) }) }
        ],
        response_format: { type: 'json_object' },
        temperature: 0.3,
        max_tokens: 1800
      }),
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(25000) : undefined
    });
    if (!response.ok) {
      return buildDeterministicAiAudit(report, nowTs, `deepseek_http_${response.status}`);
    }
    const data = await response.json().catch(() => ({}));
    const raw = String(data?.choices?.[0]?.message?.content || '').trim()
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```$/i, '')
      .trim();
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (_) {
      const start = raw.indexOf('{');
      const end = raw.lastIndexOf('}');
      if (start >= 0 && end > start) parsed = JSON.parse(raw.slice(start, end + 1));
      else throw new Error(data?.choices?.[0]?.finish_reason === 'length' ? 'deepseek_truncated' : 'deepseek_invalid_json');
    }
    const overallScore = Math.max(0, Math.min(100, Math.round(Number(parsed.overallScore) || report.summary.operationalScore)));
    const grade = String(parsed.grade || (overallScore >= 85 ? 'Excelente' : overallScore >= 70 ? 'Bueno' : overallScore >= 50 ? 'Mejorable' : 'Crítico')).slice(0, 30);
    return {
      analyzedAt: new Date(nowTs).toISOString(),
      periodDays: report.periodDays,
      model: data.model || 'deepseek-chat',
      overallScore,
      grade,
      executiveSummary: String(parsed.executiveSummary || '').trim().slice(0, 500),
      advisorReviews: Array.isArray(parsed.advisorReviews) ? parsed.advisorReviews.slice(0, 20).map(r => ({
        name: String(r.name || ''),
        qualityScore: Math.max(0, Math.min(100, Math.round(Number(r.qualityScore) || 70))),
        strength: String(r.strength || '').slice(0, 240),
        weakness: String(r.weakness || '').slice(0, 240),
        tip: String(r.tip || '').slice(0, 240)
      })) : [],
      channelInsights: {
        whatsapp: String(parsed.channelInsights?.whatsapp || '').slice(0, 300),
        instagram: String(parsed.channelInsights?.instagram || '').slice(0, 300)
      },
      recommendations: Array.isArray(parsed.recommendations)
        ? parsed.recommendations.slice(0, 6).map(x => String(x || '').trim()).filter(Boolean)
        : []
    };
  } catch (err) {
    const reason = (err?.name && err.name !== 'Error' ? err.name : err?.message) || 'deepseek_parse_error';
    return buildDeterministicAiAudit(report, nowTs, reason);
  }
}

module.exports = {
  STAGES,
  STAGE_LABELS,
  DEFAULT_SETTINGS,
  normalizePhone,
  phoneTail,
  sanitizeSettings,
  matchCustomer,
  searchCatalog,
  buildPublicCatalogSummary,
  generateDeterministicBotReply,
  verifyMetaSignature,
  buildCrmAnalyticsReport,
  createMemoryCrmStorage,
  createCrmService
};
