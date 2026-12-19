'use strict';

const crypto = require('crypto');
const { isDeepStrictEqual } = require('util');
const inventory = require('../js/safety');
const ledger = require('../js/ledger');
const {executeOperation,operationHash}=require('./operations');
const {coreValidation,validateSnapshotFinance,finalizeState}=require('./financial-validation');
const {syncCatalogNameChanges}=require('./product-names');
const {wantsCompact,compactState,hydrateCompactState,inlineLogo,logoHash,logoUrl}=require('./compact-state');
const {
  GATED_OPERATIONS,
  describeOperationApproval,
  detectGatedStateChanges,
  applyStatePatch,
  findDuplicatePendingApproval,
  createApprovalRecord,
  pruneApprovalRequests
} = require('./approvals');

const clone = value => JSON.parse(JSON.stringify(value));
const isSuper = user => /^(super admin|superadmin|super administrador)$/i.test(user?.role || '');
const safeUser = user => {
  const result = { ...user };
  delete result.password;
  delete result.passwordHash;
  return result;
};
const publicState = (state, user = null) => {
  const result = clone(state);
  result.users = (result.users || []).map(safeUser);
  if (result.store) delete result.store.deepseekApiKey;
  if (Array.isArray(result.approvalRequests) && user && !isSuper(user)) {
    result.approvalRequests = result.approvalRequests.filter(r => r?.requestedBy?.id === user.id);
  }
  return result;
};
const fail = (status, message) => Object.assign(new Error(message), { status });
const credentialVersion = (user, secret) => crypto.createHmac('sha256', secret).update(JSON.stringify([
  user.id, user.passwordHash || user.password, user.role, user.customPermissions, user.status
])).digest('hex');

function pushEventsFor(user,state) {
  const permissions=Array.isArray(user.customPermissions)?user.customPermissions:state.perfiles?.find(p=>p.name?.toLowerCase()===user.role?.toLowerCase())?.allowedModules||[];
  const can=names=>isSuper(user)||permissions.includes('*')||names.some(n=>permissions.includes(n));
  return Object.entries({sales:['pos','ventas'],purchases:['comprar'],cash:['cuadre_caja','formas_pago']}).filter(([,names])=>can(names)).map(([event])=>event);
}

function verifyPassword(user, password) {
  if (user.passwordHash) {
    const [salt, hash] = user.passwordHash.split(':');
    if (!salt || !hash) return false;
    const actual = crypto.scryptSync(String(password), salt, 64);
    const expected = Buffer.from(hash, 'hex');
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  }
  const a = Buffer.from(String(password));
  const b = Buffer.from(String(user.password || ''));
  return b.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(password, salt, 64).toString('hex')}`;
}

// Storage is injected so regression tests never connect to the business database.
function createStateApi({ read, readAuth=read, readCompact=read, readAudit, readLogo, compareAndSwap, secret, secure = false, now = Date.now, chainLotsEnabled = false, scrapGoldEnabled = false, onCommitted, onLogout }) {
  if (!secret || secret.length < 32 || secret.startsWith('replace-with-')) throw new Error('AUTH_SECRET debe ser un secreto aleatorio de al menos 32 caracteres.');
  const lifetime = 12 * 60 * 60 * 1000;
  const loginFailures = new Map();
  const sign = value => crypto.createHmac('sha256', secret).update(value).digest('base64url');
  const cookie = (res, user) => {
    const data = Buffer.from(JSON.stringify({ id: user.id, version: credentialVersion(user, secret), exp: now() + lifetime })).toString('base64url');
    res.setHeader('Set-Cookie', `nexus_session=${data}.${sign(data)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${lifetime / 1000}${secure ? '; Secure' : ''}`);
  };
  const authenticate = (req, state) => {
    const token = String(req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('nexus_session='))?.slice(14);
    if (!token) throw fail(401, 'Inicia sesión nuevamente para continuar.');
    const [payload, signature] = token.split('.');
    const expected = Buffer.from(sign(payload || ''));
    const received = Buffer.from(signature || '');
    if (received.length !== expected.length || !crypto.timingSafeEqual(received, expected)) throw fail(401, 'Sesión inválida.');
    let session;
    try { session = JSON.parse(Buffer.from(payload, 'base64url').toString()); } catch (_) { throw fail(401, 'Sesión inválida.'); }
    const user = state.users?.find(u => u.id === session.id && u.status === 'Active');
    if (!user || session.exp <= now() || session.version !== credentialVersion(user, secret)) throw fail(401, 'La sesión expiró o cambió tu cuenta.');
    return user;
  };
  const getState = async () => {
    const state = await read();
    if (!state || !Array.isArray(state.users)) throw fail(503, 'No se pudo cargar la base de datos. No se registró ningún cambio.');
    return state;
  };
  const getAuthState=async()=>{
    const state=await readAuth();
    if(!state||!Array.isArray(state.users))throw fail(503,'No se pudo consultar la base de datos. No se registró ningún cambio.');
    return state;
  };
  const responseState=(state,req,user=null)=>publicState(wantsCompact(req)?compactState(state):state,user);
  const assertChainLotInvariant = (previousState, nextState, type) => {
    if (['createPurchase','reverseSale','reversePurchase'].includes(type)) return;
    for (const p of previousState.products.filter(inventory.isChainLot)) {
      const product = nextState.products.find(n => n.id === p.id);
      if (!product) throw fail(400, 'Esta operación no puede eliminar un lote.');
      const previous = clone(p), updated = clone(product);
      if (type === 'editPurchase') {
        const deadLot = Number(p.stock) === 0 && Number(p.stockUnits || 0) === 0;
        const allowed = deadLot ? ['name','sku','originalSku','status','archived','archivedAt','lotCode','originalLotCode','supplier','category','categoryName'] : ['name','sku','supplier','category','categoryName'];
        for (const f of allowed) { delete previous[f]; delete updated[f]; }
      }
      if (!isDeepStrictEqual(previous, updated)) throw fail(400, 'Esta operación no puede modificar un lote. Usa su ingreso o reversión documentada.');
    }
  };
  const persist = async (previous, next, options={}) => {
    const timestamp = Math.max(now(), new Date(previous.updatedAt || 0).getTime() + 1);
    next.updatedAt = new Date(timestamp).toISOString();
    if (!await compareAndSwap(previous.updatedAt ?? null, next, previous, options)) {
      throw fail(409, 'Otro dispositivo actualizó los datos. Actualiza la pantalla y vuelve a intentar la operación.');
    }
    // A notification failure must never turn a committed financial save into an error.
    try { const job=onCommitted?.(previous,next); if(job?.catch)job.catch(()=>console.warn('[Push] No se pudo programar el aviso.')); } catch (_) { console.warn('[Push] No se pudo programar el aviso.'); }
    return next;
  };
  const queueApproval = async ({ req, res, state, user, recordSpec, persistOpts = {}, includeUsers = false }) => {
    const dup = findDuplicatePendingApproval(state.approvalRequests, recordSpec);
    if (dup) {
      throw fail(409, `Ya existe una solicitud pendiente idéntica (${dup.id}) esperando aprobación de un Super Administrador.`);
    }
    const approvalRequest = createApprovalRecord({ ...recordSpec, user, now: now() });
    const queuedState = clone(state);
    queuedState.approvalRequests = pruneApprovalRequests([approvalRequest, ...(queuedState.approvalRequests || [])]);
    await persist(state, queuedState, persistOpts);
    if (includeUsers) cookie(res, queuedState.users.find(u => u.id === user.id));
    res.status(202).json({
      success: true,
      pendingApproval: true,
      approvalRequest,
      updatedAt: queuedState.updatedAt,
      ...(includeUsers ? { users: queuedState.users.map(safeUser) } : {}),
      data: responseState(queuedState, req, user)
    });
  };
  const wrap = fn => async (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    try {
      // Browsers must opt in to state changes. Cross-origin forms cannot add this header.
      if (req.method !== 'GET' && req.headers['x-nexus-client'] !== 'stabilized-v1') throw fail(403, 'Actualiza la aplicación antes de continuar.');
      await fn(req, res, next);
    } catch (err) {
      const reference=err.status?undefined:crypto.randomUUID();
      // Record locations, never request contents, credentials or business records.
      if(reference)console.error('[State API]',JSON.stringify({reference,name:err.name,code:err.code,frames:String(err.stack||'').split('\n').slice(1,5).map(line=>line.trim())}));
      res.status(err.status || 503).json({ error: err.status ? err.message : 'No se pudo completar el guardado. Verifica la conexión y vuelve a intentar.', code:err.status?err.code:undefined,reference });
    }
  };
  const moduleAccess = (user, state, names) => {
    if (isSuper(user)) return true;
    const permissions = Array.isArray(user.customPermissions) ? user.customPermissions
      : state.perfiles?.find(p => p.name?.toLowerCase() === user.role?.toLowerCase())?.allowedModules || [];
    return permissions.includes('*') || names.some(name => permissions.includes(name));
  };
  const comparableUsers = users => (users || []).map(user => {
    const u = safeUser(user);
    delete u.lastLogin;
    return u;
  });
  const validateSalesStock = (next, current, user) => {
    const original = new Map(current.recentTransactions.map(t => [t.id, t]));
    const submitted = new Map(next.recentTransactions.map(t => [t.id, t]));
    const products = new Map(current.products.map(p => [p.id, p]));
    const deltas = new Map(), lotBalances = new Map();
    const addDelta = (id, amount) => deltas.set(id, inventory.round((deltas.get(id) || 0) + amount));
    const debt = method => /separe/i.test(method || '') || (/cr[eé]dito/i.test(method || '') && !/tarjeta|d[eé]bito|card/i.test(method || ''));
    const renameAllowed = (oldName, newName) => moduleAccess(user, current, ['clientes']) && !/cajer|vendedor|operad/i.test(user.role || '') && current.customers.some(c => c.name === oldName && next.customers.some(n => n.id === c.id && n.name === newName));
    for (const [id, before] of original) {
      const after = submitted.get(id);
      if (!after) throw fail(400, 'Las ventas se conservan en el historial; no pueden eliminarse.');
      const a = clone(before), b = clone(after);
      if (a.customer !== b.customer && renameAllowed(a.customer, b.customer)) a.customer = b.customer;
      if (a.closedShiftId === undefined && b.closedShiftId === current.cashShiftLog?.shiftId && moduleAccess(user, current, ['cuadre_caja'])) delete b.closedShiftId;
      if (before.status !== 'Reversada' && after.status === 'Reversada') {
        throw fail(403, 'La reversión de ventas requiere una operación documentada del servidor.');
      }
      if (!isDeepStrictEqual(a, b)) throw fail(403, 'El detalle de una venta histórica no se puede modificar.');
    }
    for (const tx of next.recentTransactions.filter(t => !original.has(t.id))) {
      if (!moduleAccess(user, current, ['pos','ventas']) || current.cashShiftLog?.status !== 'Abierto' || tx.shiftId !== current.cashShiftLog.shiftId) throw fail(403, 'Se requiere un turno abierto y permiso POS para registrar una venta.');
      if (tx.status !== 'completed' || !tx.date || !Number.isFinite(tx.timestamp) || tx.timestamp <= 0 || !Number.isFinite(tx.total) || tx.total <= 0 || !Array.isArray(tx.items) || tx.items.length === 0) throw fail(400, 'La venta no contiene fecha, importes o productos válidos.');
      let subtotal = 0;
      for (const item of tx.items) {
        const p = products.get(item.id);
        const q = Number(item.qty ?? item.quantity);
        if (!p || p.status === 'inactive' || String(p.sku) !== String(item.sku) || !Number.isFinite(q) || q <= 0 || !Number.isFinite(item.price) || item.price <= 0 || item.measureType !== (p.measureType || 'Pesaje')) throw fail(400, 'El producto, cantidad o precio de la venta no es válido.');
        const expectedUnit = inventory.isPesaje(p) ? (p.weightUnit || 'g') : (inventory.weight(p) > 0 ? 'g' : 'u.');
        if(inventory.isScrapGold(p)&&!inventory.validScrapWeight(q))throw fail(400,'El peso de Chatarra admite hasta seis decimales y debe ser al menos 0,000001 g.');
        if (item.unit !== expectedUnit || Number(item.pieceWeight || 0) !== inventory.weight(p)) throw fail(400, 'La medida de la venta no coincide con el inventario.');
        if ((item.quantity !== undefined && Number(item.quantity) !== q) || item.total !== Math.round(item.price * q)) throw fail(400, 'La cantidad o el importe del renglón no coincide con la venta.');
        addDelta(p.id, -inventory.restoreQuantity(item, p));
        if(inventory.isChainLot(p)){
          if(!chainLotsEnabled)throw fail(403,'Los lotes de inventario no están habilitados en este entorno.');
          try{const movement=inventory.lotItem(p,item);lotBalances.set(p.id,{...p,...inventory.lotMovement(lotBalances.get(p.id)||p,movement.grams,movement.units)});}catch(e){throw fail(400,e.message);}
        }else if(item.inventoryMode==='chainLot'||item.unitCount!==undefined||item.lotCode!==undefined)throw fail(400,'Un producto normal no puede descontarse como lote.');
        item.cost = Number(p.cost) || 0;
        item.costUnit = p.weightUnit || 'g';
        item.cogsTotal = Math.round(item.cost * q);
        subtotal += item.total;
      }
      subtotal = Math.round(subtotal);
      const tax = Math.round(subtotal * ((Number(current.store.taxRate) || 0) / 100));
      if (tx.total !== subtotal + tax || tx.subtotal !== subtotal || tx.tax !== tax) throw fail(400, 'El total de la venta no coincide con sus productos e impuesto.');
    }
    for (const [id, delta] of deltas) {
      const before = products.get(id), after = next.products.find(p => p.id === id);
      const expected = inventory.round(Number(before.stock) + delta);
      if (!after || expected < -0.000001 || Math.abs(Number(after.stock) - expected) > 0.000001) throw fail(400, 'El movimiento de stock no coincide con la venta o reversión.');
    }
    for(const before of current.products){
      const after=next.products.find(p=>p.id===before.id);
      if(inventory.isArchivedProduct(before)&&after&&(after.status!=='inactive'||Number(after.stock||0)>0||Number(after.stockUnits||0)>0||!inventory.isArchivedProduct(after)))throw fail(400,'Un producto archivado por reasignación de código no puede reactivarse.');
      if(after&&(before.materialForm!==after.materialForm||before.goldPurity!==after.goldPurity||before.scrapOrigin!==after.scrapOrigin))throw fail(400,'La presentación, subcategoría y pureza de un producto conservan su identidad original.');
      if(inventory.isScrapGold(before)&&(!after||['sku','category','measureType','weightUnit','unit','pieceWeight','weight','isExtra'].some(k=>!isDeepStrictEqual(before[k],after[k]))))throw fail(400,'La identidad de Chatarra se conserva; registra otra referencia para cambiarla.');
      if(inventory.isChainLot(before)){
        const expected=lotBalances.get(before.id)||before;
        const fields=['inventoryMode','lotCode','measureType','weightUnit','unit','pieceWeight','weight','category','isExtra','sku'];
        if(!after||fields.some(k=>!isDeepStrictEqual(before[k],after[k]))||after.stockUnits!==expected.stockUnits||after.stock!==expected.stock||after.cost!==before.cost)throw fail(400,'Los saldos, costo e identidad de un lote solo se modifican mediante ingresos, ventas o reversiones documentadas.');
        try{inventory.assertLot(after);}catch(e){throw fail(400,e.message);}
      }else if(inventory.isChainLot(after)||after?.stockUnits!==undefined||after?.lotCode!==undefined)throw fail(400,'No se puede convertir un producto normal en lote.');
    }
    if(next.products.some(p=>!products.has(p.id)&&(inventory.isChainLot(p)||p.stockUnits!==undefined||p.lotCode!==undefined)))throw fail(400,'Registra los lotes mediante su operación de ingreso.');
    if(next.products.some(p=>!products.has(p.id)&&(p.materialForm!==undefined||p.goldPurity!==undefined||p.scrapOrigin!==undefined)))throw fail(400,'Registra Chatarra mediante su orden de compra.');
    if (!moduleAccess(user, current, ['productos','comprar'])) {
      for (const before of current.products) {
        const after = next.products.find(p => p.id === before.id);
        if (!after || Math.abs(Number(after.stock) - inventory.round(Number(before.stock) + (deltas.get(before.id) || 0))) > 0.000001) throw fail(403, 'No puedes ajustar existencias sin una venta o permiso de inventario.');
      }
    }
  };
  const validate = (next, current, user) => {
    const required = ['products', 'users', 'perfiles', 'recentTransactions', 'purchases', 'customers', 'suppliers', 'customerCredits', 'supplierCredits', 'expenses', 'abonosVentas', 'abonosCompras', 'cashShiftsHistory', 'categories'];
    if (!next || !next.store || typeof next.store !== 'object' || Array.isArray(next.store)) throw fail(400, 'Datos incompletos.');
    for (const key of required) {
      if (!Array.isArray(next[key])) throw fail(400, `Falta la colección ${key}.`);
      const ids = new Set();
      for (const item of next[key]) {
        if (!item || !item.id || ids.has(String(item.id))) throw fail(400, `Identificador inválido o duplicado en ${key}.`);
        ids.add(String(item.id));
      }
    }
    const skus = new Set();
    for (const p of next.products) {
      const sku = String(p.sku || '').trim().toLowerCase().replace(/^0+(?=\d)/, '');
      if (!sku || skus.has(sku) || p.stock === null || p.cost === null || !Number.isFinite(Number(p.stock)) || Number(p.stock) < 0 || !Number.isFinite(Number(p.cost)) || Number(p.cost) < 0) throw fail(400, 'SKU, stock o costo de producto inválido.');
      if (p.imageUrl !== undefined && p.imageUrl !== null && p.imageUrl !== '') {
        const imgUrl = String(p.imageUrl).trim();
        if (imgUrl.length > 600 || !/^https:\/\//i.test(imgUrl)) {
          throw fail(400, 'La URL de foto del producto debe iniciar con https:// y no superar 600 caracteres.');
        }
      }
      skus.add(sku);
    }
    validateSalesStock(next, current, user);
    validateSnapshotFinance(next,current,user,names=>moduleAccess(user,current,names));
    if (!isSuper(user)) {
      if (!isDeepStrictEqual(comparableUsers(next.users), comparableUsers(current.users)) || next.users.some(u => u.password || u.passwordHash) || !isDeepStrictEqual(next.perfiles, current.perfiles)) throw fail(403, 'Solo Super Admin puede modificar usuarios o permisos.');
      const config = s => { const v = { ...s }; delete v.cashInBox; delete v.shiftStatus; delete v.cashier; delete v.deepseekApiKey; return v; };
      if (!isDeepStrictEqual(config(next.store), config(current.store)) && !moduleAccess(user, current, ['config'])) throw fail(403, 'Sin permiso para cambiar la configuración.');
      // Operational fields can be updated by POS flows; catalog edits require inventory permission.
      const catalog = list => list.map(p => { const r = { ...p }; for (const k of ['stock', 'stockUnits', 'status', 'sold30d', 'monthlySales']) delete r[k]; return r; }).sort((a,b)=>String(a.id).localeCompare(String(b.id)));
      if (!isDeepStrictEqual(catalog(next.products), catalog(current.products)) && !moduleAccess(user, current, ['productos', 'comprar'])) throw fail(403, 'Sin permiso para modificar el catálogo.');
      const categoryMetadata=xs=>(xs||[]).map(c=>{const x={...c};for(const f of ['itemsCount','availableUnits','availableGrams','totalValuation','cost'])delete x[f];return x;});
      if(!isDeepStrictEqual(categoryMetadata(next.categories),categoryMetadata(current.categories))&&!moduleAccess(user,current,['productos','categorias']))throw fail(403,'Sin permiso para modificar categorías.');
      for (const [collection, modules] of Object.entries({ purchases:['comprar'], expenses:['gastos','pos','cuadre_caja'], recentTransactions:['pos','ventas'], abonosVentas:['creditos_clientes','pos','ventas'], abonosCompras:['creditos_proveedores','comprar'], assets:['activos'], services:['servicios'], paymentMethods:['formas_pago'], accountAdjustments:['formas_pago'] })) {
        if (!isDeepStrictEqual(next[collection] || [], current[collection] || []) && !moduleAccess(user, current, modules)) throw fail(403, `Sin permiso para modificar ${collection}.`);
      }
      if (/contad|auditor/i.test(user.role || '')) throw fail(403, 'Este perfil es de solo lectura.');
    }
    next.users = next.users.map(u => {
      const previous = current.users.find(p => p.id === u.id);
      const result = { ...u };
      delete result.passwordHash;
      if (u.password !== undefined && (typeof u.password !== 'string' || u.password.length < 4)) throw fail(400, 'La contraseña debe contener al menos 4 caracteres.');
      if (typeof u.password === 'string' && u.password.length >= 4 && isSuper(user)) {
        result.passwordHash = hashPassword(u.password);
      } else if (previous) {
        if (previous.passwordHash) result.passwordHash = previous.passwordHash;
        else result.password = previous.password;
      } else throw fail(400, 'Todo usuario nuevo necesita una contraseña de al menos 4 caracteres.');
      if (result.passwordHash) delete result.password;
      return result;
    });
    if (!next.users.some(u => isSuper(u) && u.status === 'Active')) throw fail(400, 'Debe permanecer un Super Admin activo.');
    const self = next.users.find(u => u.id === user.id);
    if (!self || self.status !== 'Active' || (isSuper(user) && !isSuper(self))) throw fail(400, 'No puedes eliminar o desactivar tu propia cuenta.');
    // The API key remains server-only and never travels in a client snapshot.
    delete next.store.deepseekApiKey;
    if (current.store?.deepseekApiKey) next.store.deepseekApiKey = current.store.deepseekApiKey;
  };
  let queue = Promise.resolve();
  const serialized = fn => {
    const job = queue.then(fn, fn);
    queue = job.catch(() => {});
    return job;
  };
  return {
    login: wrap(async (req, res) => {
      const state = await getAuthState();
      const identity = String(req.body?.email || '').trim().toLowerCase();
      const attemptKey = `${req.ip || 'local'}:${identity}`;
      const failures = loginFailures.get(attemptKey);
      if (failures && failures.until > now() && failures.count >= 6) throw fail(429, 'Demasiados intentos. Espera cinco minutos antes de intentar de nuevo.');
      const matches = state.users.filter(u => [u.email, u.name].some(v => String(v || '').trim().toLowerCase() === identity));
      const user = matches.length === 1 ? matches[0] : null;
      if (!user || user.status !== 'Active' || !verifyPassword(user, String(req.body?.password || '').trim())) {
        if (loginFailures.size > 10000) for (const [key, entry] of loginFailures) if (entry.until <= now()) loginFailures.delete(key);
        loginFailures.set(attemptKey, { count: failures && failures.until > now() ? failures.count + 1 : 1, until: now() + 300000 });
        throw fail(401, 'Usuario o contraseña incorrectos.');
      }
      loginFailures.delete(attemptKey);
      cookie(res, user);
      res.json({ user: safeUser(user) });
    }),
    session: wrap(async (req, res) => { const s = await getAuthState(); res.json({ user: safeUser(authenticate(req, s)) }); }),
    logout: wrap(async (req, res) => {
      if (onLogout) try {
        const state=await getAuthState();
        const device=String(req.headers.cookie||'').split(';').map(s=>s.trim()).find(s=>s.startsWith('nexus_push_device='))?.slice(18)||req.headers['x-nexus-push-device'];
        await onLogout(authenticate(req,state),device);
      } catch (_) { /* Closing the session still works during a push outage. */ }
      res.setHeader('Set-Cookie', `nexus_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure ? '; Secure' : ''}`); res.json({ success: true });
    }),
    authorizePush: wrap(async (req,res,next) => {
      const state=await getAuthState(),user=authenticate(req,state);
      req.pushIdentity={userId:user.id,version:credentialVersion(user,secret),events:pushEventsFor(user,state)};
      next();
    }),
    authorizeCrm: wrap(async (req, res, next) => {
      const state = await getAuthState(), user = authenticate(req, state);
      const roleName = String(user.role || '').toLowerCase();
      const profile = state.perfiles?.find(p => p.name?.toLowerCase() === roleName);
      const perms = Array.isArray(user.customPermissions) ? user.customPermissions : (profile?.allowedModules || []);
      const allowed = isSuper(user) || (!/contad|auditor/i.test(roleName) && (
        perms.includes('*') || perms.includes('crm') ||
        (!Array.isArray(user.customPermissions) && !profile?.crmConfigured && (profile?.id === 'PRF-62' || profile?.id === 'PRF-02' || /gerente|supervisor/i.test(roleName)))
      ));
      if (!allowed) throw fail(403, 'Sin permiso para acceder al módulo CRM & WhatsApp.');
      req.crmUser = safeUser(user);
      req.crmCanConfigure = isSuper(user) || moduleAccess(user, state, ['config']) || /gerente|supervisor/i.test(roleName);
      next();
    }),
    authorizeMediaUpload: wrap(async (req, res, next) => {
      const state = await getAuthState(), user = authenticate(req, state);
      const allowed = isSuper(user) || moduleAccess(user, state, ['productos', 'comprar', 'crm']);
      if (!allowed) throw fail(403, 'Sin permiso para subir imágenes.');
      next();
    }),
    get: wrap(async (req, res) => {
      const auth=await getAuthState();authenticate(req,auth);
      const revision=req.headers['x-nexus-known-revision'];
      if(typeof revision==='string'&&auth.updatedAt!=null&&revision===auth.updatedAt){res.json({unchanged:true,updatedAt:auth.updatedAt});return;}
      const state = wantsCompact(req)?await readCompact():await getState();
      if(!state||!Array.isArray(state.users))throw fail(503,'No se pudo cargar la base de datos.');
      const user = authenticate(req, state); res.json(responseState(state,req,user));
    }),
    audit: wrap(async(req,res)=>{
      const state=await getAuthState(),user=authenticate(req,state);
      if(!moduleAccess(user,state,['informes','reports','config'])||!(/admin|gerente|supervisor|contad|auditor/i.test(user.role||'')))throw fail(403,'Sin permiso para consultar el detalle de auditoría.');
      const id=String(req.query?.id||'');if(!id||id.length>120)throw fail(400,'Indica el registro de auditoría.');
      const entry=readAudit?await readAudit(id):(await getState()).financialLedger?.find(e=>e.id===id);
      if(!entry)throw fail(404,'No se encontró el registro de auditoría.');
      const safe=JSON.parse(JSON.stringify(entry,(key,value)=>/^(password|passwordHash|deepseekApiKey|secret|privateKey)$/i.test(key)?undefined:value));
      res.json({entry:safe});
    }),
    logo: wrap(async(req,res)=>{
      const state=await getAuthState();authenticate(req,state);
      const source=String(readLogo?await readLogo(state.updatedAt):(await getState()).store?.branding?.logoUrl||'');
      if(!inlineLogo.test(source))throw fail(404,'No hay una imagen de marca integrada.');
      const hash=logoHash(source);
      if(!req.query?.hash){res.setHeader('Location',logoUrl(null,source));res.setHeader('Cache-Control','private, max-age=86400');res.status(302).send(Buffer.alloc(0));return;}
      if(req.query.hash!==hash)throw fail(404,'La imagen de marca cambió. Actualiza la pantalla.');
      const comma=source.indexOf(','),mime=source.slice(5,source.indexOf(';')).toLowerCase().replace('image/jpg','image/jpeg');
      const bytes=Buffer.from(source.slice(comma+1),'base64');
      res.setHeader('Content-Type',mime);res.setHeader('X-Content-Type-Options','nosniff');
      res.setHeader('Cache-Control','private, max-age=86400');res.send(bytes);
    }),
    post: wrap((req, res) => serialized(async () => {
      const state = await getState();
      const user = authenticate(req, state);
      if (!Object.prototype.hasOwnProperty.call(req.body || {}, 'baseUpdatedAt') || req.body.baseUpdatedAt !== (state.updatedAt ?? null)) throw fail(409, 'Los datos cambiaron en otro dispositivo. Actualiza y vuelve a intentar.');
      if (!req.body.data || typeof req.body.data !== 'object' || Array.isArray(req.body.data)) throw fail(400, 'Datos incompletos.');
      const next = clone(req.body.data);
      hydrateCompactState(next,state,req);
      next.approvalRequests = clone(state.approvalRequests || []);
      validate(next, state, user);
      if (!isSuper(user)) {
        const gated = detectGatedStateChanges(state, next);
        if (gated) {
          await queueApproval({
            req,
            res,
            state,
            user,
            includeUsers: true,
            recordSpec: {
              kind: 'state_patch',
              actionType: gated.actionType,
              title: gated.title,
              summary: gated.summary,
              details: gated.details,
              payload: { patches: gated.patches }
            }
          });
          return;
        }
      }
      const productNameChanges=syncCatalogNameChanges(state,next);
      finalizeState(next);
      next.financialLedger ||= [];
      const changed=['products','purchases','customers','suppliers','recentTransactions','expenses','accountAdjustments','cashShiftLog','cashShiftsHistory','users','perfiles','services','assets','categories','paymentMethods','accountInitialBalances'].filter(k=>!isDeepStrictEqual(next[k],state[k]));
      next.financialLedger.push({id:crypto.randomUUID(),type:'state.update',timestamp:now(),actorId:user.id,collections:changed,baseUpdatedAt:state.updatedAt,...(productNameChanges.length?{productNameChanges}:{})});
      await persist(state, next);
      cookie(res, next.users.find(u => u.id === user.id));
      res.json({ success: true, updatedAt: next.updatedAt, users: next.users.map(safeUser), data:responseState(next,req,user) });
    })),
    operation: wrap((req,res)=>serialized(async()=>{
      const {type,args={},operationId,baseUpdatedAt}=req.body || {},compactSource=wantsCompact(req);
      const state=compactSource?await readCompact():await getState();
      if(!state||!Array.isArray(state.users))throw fail(503,'No se pudo consultar la base de datos.');
      const user=authenticate(req,state);
      const spec={reclassifyProduct:['productos'],setCategoryInventoryScope:['categorias'],voidExpense:['gastos'],editExpense:['gastos'],reverseAccountAdjustment:['formas_pago'],createPurchase:['comprar'],supplierPayment:['creditos_proveedores','comprar'],customerPayment:['creditos_clientes','pos','ventas'],reverseSale:['pos','ventas'],reversePurchase:['comprar'],editPurchase:['comprar'],voidSupplierPayment:['creditos_proveedores','comprar'],adjustSupplierDebt:['creditos_proveedores','proveedores','comprar'],reconcileSupplierPayment:['creditos_proveedores'],reconcileCustomerPayment:['creditos_clientes'],linkCustomerCredit:['creditos_clientes'],setHistoricalCost:['informes','reports'],restoreHistoricalProduct:['productos'],reconcileProductIdentity:['productos'],setMovementExclusion:['formas_pago']}[type];
      if(!spec)throw fail(400,'Tipo de operación no admitido.');
      const activeExisting=p=>!!p&&((p.status!=='inactive'&&(Number(p.stock||0)>0.000001||Number(p.stockUnits||0)>0))||(state.purchases||[]).some(po=>!ledger.inactive(po.status)&&po.productId===p.id));
      const matched=type==='createPurchase'?state.products.find(p=>p.id===args.productId||inventory.sku(p.sku)===inventory.sku(args.sku)):null;
      if(type==='createPurchase'&&(args.category==='chatarra'||args.materialForm==='scrapGold'||(activeExisting(matched)&&inventory.isScrapGold(matched)))&&!scrapGoldEnabled)throw fail(403,'Las compras de chatarra no están habilitadas en este entorno.');
      if(type==='createPurchase'&&(args.inventoryMode==='chainLot'||(activeExisting(matched)&&inventory.isChainLot(matched)))&&!chainLotsEnabled)throw fail(403,'Los lotes de inventario no están habilitados en este entorno.');
      if(/contad|auditor/i.test(user.role || '')||!moduleAccess(user,state,spec))throw fail(403,'Tu perfil no autoriza esta operación.');
      if(!['createPurchase','supplierPayment','customerPayment'].includes(type)&&!isSuper(user)&&!/admin|gerente|supervisor/i.test(user.role||''))throw fail(403,'Esta operación requiere un administrador con permiso del módulo.');
      const existing=(state.financialLedger || []).find(e=>e.id===operationId);
      if(existing){if(existing.actorId!==user.id||existing.requestHash!==operationHash(type,args))throw fail(409,'El identificador ya corresponde a otra operación.');res.json({success:true,alreadyApplied:true,updatedAt:state.updatedAt,data:responseState(state,req,user)});return;}
      if(baseUpdatedAt!==(state.updatedAt ?? null))throw fail(409,'Otro dispositivo actualizó los datos. Actualiza antes de continuar.');
      if (!isSuper(user) && GATED_OPERATIONS.has(type)) {
        const preview = executeOperation(clone(state), { type, args, operationId: operationId || crypto.randomUUID() }, user, now());
        assertChainLotInvariant(state, preview.state, type);
        coreValidation(preview.state, state);
        const desc = describeOperationApproval(state, type, args);
        await queueApproval({
          req,
          res,
          state,
          user,
          persistOpts: { compactSource },
          recordSpec: {
            kind: 'operation',
            ...desc,
            payload: { type, args }
          }
        });
        return;
      }
      const {state:next,audit}=executeOperation(state,{type,args,operationId},user,now());
      assertChainLotInvariant(state, next, type);
      coreValidation(next,state);
      if(type==='setCategoryInventoryScope'){
        next.kpis ||= {};Object.assign(next.kpis,inventory.inventoryMetrics(next.products,next.categories));
      }else if(!audit.metadataOnly)finalizeState(next);
      await persist(state,next,{compactSource});
      res.json({success:true,updatedAt:next.updatedAt,data:responseState(next,req,user),operationId:audit.id});
    })),
    approveApproval: wrap((req, res) => serialized(async () => {
      const compactSource = wantsCompact(req);
      const state = compactSource ? await readCompact() : await getState();
      const user = authenticate(req, state);
      if (!isSuper(user)) throw fail(403, 'Solo un Super Administrador puede aprobar solicitudes.');
      const approvalId = String(req.params?.id || '').trim();
      const idx = (state.approvalRequests || []).findIndex(r => r && r.id === approvalId);
      if (idx === -1) throw fail(404, 'No se encontró la solicitud de aprobación.');
      const reqItem = state.approvalRequests[idx];
      if (reqItem.status !== 'pending') throw fail(409, `La solicitud ya fue ${reqItem.status === 'approved' ? 'aprobada' : 'rechazada'}.`);
      const note = String(req.body?.note || '').trim().slice(0, 300);

      let next, appliedOperationId = null;
      if (reqItem.kind === 'operation') {
        const { type, args } = reqItem.payload || {};
        const opRes = executeOperation(state, { type, args, operationId: crypto.randomUUID() }, user, now());
        next = opRes.state;
        opRes.audit.requestedBy = reqItem.requestedBy;
        opRes.audit.approvalId = reqItem.id;
        appliedOperationId = opRes.audit.id;
        assertChainLotInvariant(state, next, type);
        coreValidation(next, state);
        if (type === 'setCategoryInventoryScope') {
          next.kpis ||= {};
          Object.assign(next.kpis, inventory.inventoryMetrics(next.products, next.categories));
        } else if (!opRes.audit.metadataOnly) {
          finalizeState(next);
        }
      } else if (reqItem.kind === 'state_patch') {
        next = applyStatePatch(state, reqItem.payload?.patches || []);
        next.approvalRequests = clone(state.approvalRequests || []);
        validate(next, state, user);
        const productNameChanges = syncCatalogNameChanges(state, next);
        finalizeState(next);
        next.financialLedger ||= [];
        const collections = [...new Set((reqItem.payload?.patches || []).map(p => p.collection))];
        next.financialLedger.push({
          id: crypto.randomUUID(),
          type: 'state.update',
          timestamp: now(),
          actorId: user.id,
          requestedBy: reqItem.requestedBy,
          approvalId: reqItem.id,
          collections,
          baseUpdatedAt: state.updatedAt,
          ...(productNameChanges.length ? { productNameChanges } : {})
        });
      } else {
        throw fail(400, 'Tipo de solicitud no soportado.');
      }

      next.approvalRequests = clone(next.approvalRequests || []);
      const target = next.approvalRequests[idx];
      target.status = 'approved';
      target.resolvedBy = { id: user.id, name: user.name || user.email || 'Super Admin', role: user.role || '' };
      target.resolvedAt = now();
      target.resolutionNote = note;
      if (appliedOperationId) target.appliedOperationId = appliedOperationId;
      next.approvalRequests = pruneApprovalRequests(next.approvalRequests);

      await persist(state, next, { compactSource });
      res.json({ success: true, approvalRequest: target, updatedAt: next.updatedAt, data: responseState(next, req, user) });
    })),
    rejectApproval: wrap((req, res) => serialized(async () => {
      const compactSource = wantsCompact(req);
      const state = compactSource ? await readCompact() : await getState();
      const user = authenticate(req, state);
      if (!isSuper(user)) throw fail(403, 'Solo un Super Administrador puede rechazar solicitudes.');
      const approvalId = String(req.params?.id || '').trim();
      const idx = (state.approvalRequests || []).findIndex(r => r && r.id === approvalId);
      if (idx === -1) throw fail(404, 'No se encontró la solicitud de aprobación.');
      const reqItem = state.approvalRequests[idx];
      if (reqItem.status !== 'pending') throw fail(409, `La solicitud ya fue ${reqItem.status === 'approved' ? 'aprobada' : 'rechazada'}.`);

      const next = clone(state);
      next.approvalRequests = clone(next.approvalRequests || []);
      const target = next.approvalRequests[idx];
      target.status = 'rejected';
      target.resolvedBy = { id: user.id, name: user.name || user.email || 'Super Admin', role: user.role || '' };
      target.resolvedAt = now();
      target.resolutionNote = String(req.body?.note || '').trim().slice(0, 300);
      next.approvalRequests = pruneApprovalRequests(next.approvalRequests);

      await persist(state, next, { compactSource });
      res.json({ success: true, approvalRequest: target, updatedAt: next.updatedAt, data: responseState(next, req, user) });
    })),
    password: wrap((req, res) => serialized(async () => {
      const state = await getState();
      const user = authenticate(req, state);
      const target = state.users.find(u => u.id === (req.body.userId || user.id));
      if (!target || (!isSuper(user) && target.id !== user.id)) throw fail(403, 'Sin permiso para cambiar esta contraseña.');
      if (target.id === user.id && !verifyPassword(user, req.body.currentPassword || '')) throw fail(403, 'La contraseña actual no es correcta.');
      const password = String(req.body.newPassword || '');
      if (password.length < 4) throw fail(400, 'La nueva contraseña debe tener al menos 4 caracteres.');
      const next = clone(state);
      const modified = next.users.find(u => u.id === target.id);
      modified.passwordHash = hashPassword(password);
      delete modified.password;
      await persist(state, next);
      cookie(res, next.users.find(u => u.id === user.id));
      res.json({ success: true, updatedAt: next.updatedAt });
    })),
    authorizeAi: async (req, res, next) => {
      try { const state = await getAuthState(); const user = authenticate(req, state); if (!moduleAccess(user, state, ['informes','reports'])) throw fail(403, 'Sin permiso para consultar IA.'); next(); }
      catch (err) { res.status(err.status || 503).json({ error: err.status ? err.message : 'Servicio no disponible.' }); }
    }
  };
}

module.exports = { createStateApi, publicState, verifyPassword, credentialVersion, pushEventsFor };
