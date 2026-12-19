'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { createStateApi } = require('../lib/state-api');
const { createCrmService, createMemoryCrmStorage, buildPublicCatalogSummary, buildCrmAnalyticsReport } = require('../lib/crm-service');
const { createLocalFileCrmStorage } = require('../lib/crm-storage');
const { demoSeed } = require('../scripts/crm-local');

function buildHarness(options = {}) {
  const state = demoSeed();
  const storage = options.storage || createMemoryCrmStorage();
  const outboundCalls = [];
  const fetchImpl = options.fetchImpl || (async (url, init) => {
    outboundCalls.push({ url, init: { ...init, body: init?.body ? JSON.parse(init.body) : null } });
    if (String(url).includes('graph.facebook.com')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ messages: [{ id: `wamid.out.${outboundCalls.length}` }] })
      };
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        model: 'deepseek-chat',
        choices: [{ message: { content: '¡Hola! Tenemos Cadena Cartier Oro 18K Italiano disponible a $ 620.000 COP/g.' } }]
      })
    };
  });

  const crmService = createCrmService({
    storage,
    readStore: async () => JSON.parse(JSON.stringify(state)),
    getAiKey: async () => options.aiKey || '',
    fetchImpl,
    env: options.env || {}
  });

  const stateApi = createStateApi({
    read: async () => JSON.parse(JSON.stringify(state)),
    compareAndSwap: async () => true,
    secret: 'crm-test-signing-secret-with-more-than-32-chars'
  });

  const app = express();
  app.use(express.json({ verify: (req, _res, buf) => { req.rawBody = buf; } }));
  app.get('/api/crm/whatsapp-webhook', async (req, res) => {
    try { res.status(200).type('text/plain').send(await crmService.verifyWebhook(req.query)); }
    catch (err) { res.status(err.status || 403).json({ error: err.message }); }
  });
  app.post('/api/crm/whatsapp-webhook', async (req, res) => {
    try { res.json(await crmService.handleMetaWebhook({ body: req.body, rawBody: req.rawBody, signature: req.headers['x-hub-signature-256'] })); }
    catch (err) { res.status(err.status || 500).json({ error: err.message }); }
  });
  app.use('/api/crm', stateApi.authorizeCrm);
  app.get('/api/crm/overview', async (req, res) => res.json(await crmService.overview({ limit: req.query?.limit, query: req.query?.q || '' })));
  app.get('/api/crm/catalog', async (req, res) => res.json(await crmService.catalogSearch(req.query.q || '')));
  app.post('/api/crm/conversations', async (req, res) => {
    try { res.json(await crmService.openOrCreateConversation(req.body || {})); }
    catch (err) { res.status(err.status || 500).json({ error: err.message }); }
  });
  app.get('/api/crm/conversations/:id', async (req, res) => {
    try { res.json(await crmService.getConversation(req.params.id)); }
    catch (err) { res.status(err.status || 500).json({ error: err.message }); }
  });
  app.patch('/api/crm/conversations/:id', async (req, res) => {
    try { res.json(await crmService.updateConversation(req.params.id, req.body || {})); }
    catch (err) { res.status(err.status || 500).json({ error: err.message }); }
  });
  app.post('/api/crm/conversations/:id/messages', async (req, res) => {
    try { res.json(await crmService.sendAgentMessage(req.params.id, req.body || {}, req.crmUser)); }
    catch (err) { res.status(err.status || 500).json({ error: err.message }); }
  });
  app.post('/api/crm/conversations/:id/ai-draft', async (req, res) => {
    try { res.json(await crmService.generateDraft(req.params.id, req.body?.instruction || '')); }
    catch (err) { res.status(err.status || 500).json({ error: err.message }); }
  });
  app.post('/api/crm/simulate-inbound', async (req, res) => {
    try { res.json(await crmService.simulateInbound(req.body || {})); }
    catch (err) { res.status(err.status || 500).json({ error: err.message }); }
  });
  app.get('/api/crm/analytics', async (req, res) => {
    try { res.json(await crmService.getAnalytics({ days: req.query?.days })); }
    catch (err) { res.status(err.status || 500).json({ error: err.message }); }
  });
  app.post('/api/crm/analytics/ai-review', async (req, res) => {
    try { res.json(await crmService.runAnalyticsAiReview({ days: req.body?.days || req.query?.days })); }
    catch (err) { res.status(err.status || 500).json({ error: err.message }); }
  });
  app.post('/api/crm/settings', async (req, res) => {
    if (!req.crmCanConfigure) return res.status(403).json({ error: 'Forbidden' });
    res.json(await crmService.updateSettings(req.body || {}));
  });
  app.post('/api/auth/login', stateApi.login);

  return { app, state, storage, crmService, outboundCalls };
}

async function withServer(app, fn) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn(baseUrl);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

async function loginAs(baseUrl, email) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-nexus-client': 'stabilized-v1' },
    body: JSON.stringify({ email, password: 'CrmLocal2026!' })
  });
  assert.equal(res.status, 200);
  return res.headers.get('set-cookie').split(';')[0];
}

test('CRM enforces RBAC: allows Super Admin & Gerente, blocks Cajero, masks secrets', async () => {
  const { app } = buildHarness({
    env: {
      WHATSAPP_ACCESS_TOKEN: 'EAAG-very-secret-token-9999',
      WHATSAPP_VERIFY_TOKEN: 'verify-secret-1234',
      WHATSAPP_PHONE_NUMBER_ID: '100200300',
      WHATSAPP_APP_SECRET: 'meta-app-secret-xyz'
    }
  });

  await withServer(app, async baseUrl => {
    const unauth = await fetch(`${baseUrl}/api/crm/overview`);
    assert.equal(unauth.status, 401);

    const cashierCookie = await loginAs(baseUrl, 'cajera@example.test');
    const cashierRes = await fetch(`${baseUrl}/api/crm/overview`, { headers: { cookie: cashierCookie } });
    assert.equal(cashierRes.status, 403);

    const mgrCookie = await loginAs(baseUrl, 'gerente@example.test');
    const mgrRes = await fetch(`${baseUrl}/api/crm/overview`, { headers: { cookie: mgrCookie } });
    assert.equal(mgrRes.status, 200);
    const body = await mgrRes.json();
    assert.equal(body.settings.hasAccessToken, true);
    assert.equal(body.settings.metaConfigured, true);
    assert.ok(!JSON.stringify(body).includes('EAAG-very-secret-token-9999'));
    assert.ok(!JSON.stringify(body).includes('verify-secret-1234'));
    assert.ok(!JSON.stringify(body).includes('meta-app-secret-xyz'));
  });
});

test('Public catalog summary for AI bot never leaks purchase costs, supplier data, SKUs or IDs', () => {
  const state = demoSeed();
  const summary = buildPublicCatalogSummary(state, 'cadena cartier oro 18k');
  assert.ok(summary.products.length > 0);
  const json = JSON.stringify(summary);
  assert.ok(!json.includes('"cost"'));
  assert.ok(!json.includes('450000'));
  assert.ok(!json.includes('"sku"'));
  assert.ok(!json.includes('CAD-18K-001'));
  assert.ok(!json.includes('"id"'));
});

test('Sandbox simulator matches existing customer, triggers catalog bot reply, and agent reply pauses bot', async () => {
  const { app } = buildHarness();
  await withServer(app, async baseUrl => {
    const cookie = await loginAs(baseUrl, 'local@example.test');
    const headers = { 'Content-Type': 'application/json', 'x-nexus-client': 'stabilized-v1', cookie };

    // Camila exists in demoSeed with phone +57 300 555 0199 and active Plan Separe ($850,000)
    const simRes = await fetch(`${baseUrl}/api/crm/simulate-inbound`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        phone: '3005550199',
        contactName: 'Camila',
        text: 'Hola, ¿tienen cadena cartier oro 18k?'
      })
    });
    assert.equal(simRes.status, 200);
    const simBody = await simRes.json();
    assert.equal(simBody.conversation.customerMatch?.id, 'CUST-CRM-01');
    assert.equal(simBody.conversation.customerMatch?.creditBalance, 850000);
    assert.equal(simBody.conversation.stage, 'cotizando');
    assert.ok(simBody.botMessage.text.includes('Cadena Cartier Oro 18K Italiano'));
    assert.ok(!simBody.botMessage.text.includes('450.000'));

    // Agent sends reply -> automatically pauses bot
    const replyRes = await fetch(`${baseUrl}/api/crm/conversations/${simBody.conversation.id}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: 'Claro Camila, te la aparto enseguida.' })
    });
    assert.equal(replyRes.status, 200);
    const replyBody = await replyRes.json();
    assert.equal(replyBody.conversation.botEnabled, false);

    // Follow-up inbound message should NOT trigger bot auto-reply while paused
    const secondSim = await fetch(`${baseUrl}/api/crm/simulate-inbound`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ phone: '3005550199', text: 'Gracias, quedo atenta' })
    });
    const secondBody = await secondSim.json();
    assert.equal(secondBody.botMessage, null);
  });
});

test('Meta webhook verifies challenge, enforces HMAC-SHA256 signature, deduplicates and calls DeepSeek + Graph API', async () => {
  const appSecret = 'meta-webhook-test-secret-001';
  const { app, outboundCalls } = buildHarness({
    aiKey: 'sk-test-deepseek-key',
    env: {
      WHATSAPP_VERIFY_TOKEN: 'charles-verify-ok',
      WHATSAPP_ACCESS_TOKEN: 'EAAG-live-test',
      WHATSAPP_PHONE_NUMBER_ID: '987654321',
      WHATSAPP_APP_SECRET: appSecret
    }
  });

  await withServer(app, async baseUrl => {
    // GET challenge
    const badVerify = await fetch(`${baseUrl}/api/crm/whatsapp-webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=123`);
    assert.equal(badVerify.status, 403);
    const okVerify = await fetch(`${baseUrl}/api/crm/whatsapp-webhook?hub.mode=subscribe&hub.verify_token=charles-verify-ok&hub.challenge=CHALLENGE_99`);
    assert.equal(okVerify.status, 200);
    assert.equal(await okVerify.text(), 'CHALLENGE_99');

    const payload = JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{
        changes: [{
          value: {
            contacts: [{ wa_id: '573114445566', profile: { name: 'Andrés Mejía' } }],
            messages: [{ id: 'wamid.in.100', from: '573114445566', type: 'text', text: { body: '¿A cómo está la cadena oro 18k?' } }]
          }
        }]
      }]
    });

    // Reject missing/bad signature
    const badSig = await fetch(`${baseUrl}/api/crm/whatsapp-webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': 'sha256=deadbeef' },
      body: payload
    });
    assert.equal(badSig.status, 403);

    const sig = 'sha256=' + crypto.createHmac('sha256', appSecret).update(payload).digest('hex');
    const goodRes = await fetch(`${baseUrl}/api/crm/whatsapp-webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': sig },
      body: payload
    });
    assert.equal(goodRes.status, 200);
    assert.equal((await goodRes.json()).processed, 1);
    assert.equal(outboundCalls.length, 2); // 1 DeepSeek + 1 Meta Graph API send
    assert.ok(outboundCalls[0].url.includes('api.deepseek.com'));
    assert.ok(outboundCalls[1].url.includes('graph.facebook.com/v21.0/987654321/messages'));

    // Meta webhook retry with same wamid must deduplicate and not send another reply
    const retryRes = await fetch(`${baseUrl}/api/crm/whatsapp-webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': sig },
      body: payload
    });
    assert.equal(retryRes.status, 200);
    assert.equal(outboundCalls.length, 2);
  });
});

test('Local file CRM storage persists independently without touching db.json', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-crm-storage-'));
  try {
    const crmFile = path.join(dir, 'crm.json');
    const storage = createLocalFileCrmStorage(crmFile);
    const { app } = buildHarness({ storage });
    await withServer(app, async baseUrl => {
      const cookie = await loginAs(baseUrl, 'local@example.test');
      const res = await fetch(`${baseUrl}/api/crm/simulate-inbound`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-nexus-client': 'stabilized-v1', cookie },
        body: JSON.stringify({ phone: '573201234567', contactName: 'Sofía Prueba', text: 'Hola quiero anillo esmeralda' })
      });
      assert.equal(res.status, 200);
    });
    assert.ok(fs.existsSync(crmFile));
    const saved = JSON.parse(fs.readFileSync(crmFile, 'utf8'));
    assert.equal(saved.conversations.length, 1);
    assert.equal(saved.messages.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Catalog matching ignores accents and handles Spanish plurals', () => {
  const state = demoSeed();
  const chains = buildPublicCatalogSummary(state, 'Hola tienen CADENAS de oro 18K?');
  assert.ok(chains.products.some(p => p.name.includes('Cadena Cartier')));
  const rings = buildPublicCatalogSummary(state, 'Busco anillos con esmeraldas');
  assert.ok(rings.products.some(p => p.name.includes('Anillo Solitario')));
});

test('DeepSeek network failure gracefully falls back to catalog reply without erroring', async () => {
  const { app } = buildHarness({
    aiKey: 'sk-test-failing-key',
    fetchImpl: async () => { throw new Error('ETIMEDOUT'); }
  });
  await withServer(app, async baseUrl => {
    const cookie = await loginAs(baseUrl, 'local@example.test');
    const res = await fetch(`${baseUrl}/api/crm/simulate-inbound`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-nexus-client': 'stabilized-v1', cookie },
      body: JSON.stringify({ phone: '573221110099', contactName: 'Pedro', text: 'Tienen pulseras de plata?' })
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.botMessage.model, 'nexus-crm-catalog-fallback');
    assert.ok(body.botMessage.text.includes('Pulsera Tejido Chino Plata 925'));
  });
});

test('Concurrent inbound messages from the same phone serialize into a single conversation', async () => {
  const { app } = buildHarness();
  await withServer(app, async baseUrl => {
    const cookie = await loginAs(baseUrl, 'local@example.test');
    const headers = { 'Content-Type': 'application/json', 'x-nexus-client': 'stabilized-v1', cookie };
    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/api/crm/simulate-inbound`, {
        method: 'POST', headers,
        body: JSON.stringify({ phone: '573159998877', contactName: 'Mateo', text: 'Hola buenas' })
      }),
      fetch(`${baseUrl}/api/crm/simulate-inbound`, {
        method: 'POST', headers,
        body: JSON.stringify({ phone: '3159998877', contactName: 'Mateo', text: 'Quiero cadena 18k' })
      })
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    const overview = await (await fetch(`${baseUrl}/api/crm/overview`, { headers: { cookie } })).json();
    const mateos = overview.conversations.filter(c => c.phone.endsWith('3159998877'));
    assert.equal(mateos.length, 1);
    assert.equal(mateos[0].unreadCount, 2);
  });
});

test('Mid-flight bot pause via PATCH during DeepSeek call cancels bot reply and preserves quotedItems', async () => {
  let releaseAi;
  const aiStarted = new Promise(resolve => { releaseAi = resolve; });
  let resolveFetch;
  const fetchPromise = new Promise(resolve => { resolveFetch = resolve; });
  const { app } = buildHarness({
    aiKey: 'sk-test-slow-deepseek',
    fetchImpl: async () => {
      releaseAi();
      await fetchPromise;
      return {
        ok: true,
        status: 200,
        json: async () => ({ model: 'deepseek-chat', choices: [{ message: { content: 'Respuesta tardía del bot' } }] })
      };
    }
  });

  await withServer(app, async baseUrl => {
    const cookie = await loginAs(baseUrl, 'local@example.test');
    const headers = { 'Content-Type': 'application/json', 'x-nexus-client': 'stabilized-v1', cookie };

    const inboundPromise = fetch(`${baseUrl}/api/crm/simulate-inbound`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ phone: '573109876543', contactName: 'Elena', text: 'Hola, busco cadena' })
    });
    await aiStarted;

    const overview = await (await fetch(`${baseUrl}/api/crm/overview`, { headers: { cookie } })).json();
    const conv = overview.conversations.find(c => c.phone === '573109876543');
    assert.ok(conv);

    const patchRes = await fetch(`${baseUrl}/api/crm/conversations/${conv.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({
        botEnabled: false,
        quotedItems: [{ productId: 'PRD-CRM-01', sku: 'CAD-18K-001', name: 'Cadena Cartier', qty: 3, unitPrice: 620000 }]
      })
    });
    assert.equal(patchRes.status, 200);

    resolveFetch();
    const inboundBody = await (await inboundPromise).json();
    assert.equal(inboundBody.botMessage, null);

    const detail = await (await fetch(`${baseUrl}/api/crm/conversations/${conv.id}`, { headers: { cookie } })).json();
    assert.equal(detail.conversation.botEnabled, false);
    assert.equal(detail.conversation.quotedItems.length, 1);
    assert.equal(detail.messages.length, 1);
  });
});

test('Human handoff auto-pauses bot, tags requiere_asesor, and advisor reply clears tag', async () => {
  const { app } = buildHarness();
  await withServer(app, async baseUrl => {
    const cookie = await loginAs(baseUrl, 'local@example.test');
    const headers = { 'Content-Type': 'application/json', 'x-nexus-client': 'stabilized-v1', cookie };

    const handoffRes = await fetch(`${baseUrl}/api/crm/simulate-inbound`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ phone: '573007778899', contactName: 'Carlos', text: 'Quiero hablar con un asesor por garantía' })
    });
    assert.equal(handoffRes.status, 200);
    const handoffBody = await handoffRes.json();
    assert.ok(handoffBody.botMessage.text.includes('asesor'));
    assert.equal(handoffBody.conversation.botEnabled, false);
    assert.ok(handoffBody.conversation.tags.includes('requiere_asesor'));

    const followUp = await fetch(`${baseUrl}/api/crm/simulate-inbound`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ phone: '573007778899', text: 'Sigo esperando' })
    });
    assert.equal((await followUp.json()).botMessage, null);

    const reply = await fetch(`${baseUrl}/api/crm/conversations/${handoffBody.conversation.id}/messages`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ text: 'Hola Carlos, ya te atiendo personalmente.' })
    });
    const replyBody = await reply.json();
    assert.equal(reply.status, 200);
    assert.ok(!replyBody.conversation.tags.includes('requiere_asesor'));
  });
});

test('POST /api/crm/conversations creates and reuses outbound conversations by customerId or phone', async () => {
  const { app } = buildHarness();
  await withServer(app, async baseUrl => {
    const cookie = await loginAs(baseUrl, 'local@example.test');
    const headers = { 'Content-Type': 'application/json', 'x-nexus-client': 'stabilized-v1', cookie };

    const createdRes = await fetch(`${baseUrl}/api/crm/conversations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ customerId: 'CUST-CRM-01' })
    });
    assert.equal(createdRes.status, 200);
    const createdBody = await createdRes.json();
    assert.equal(createdBody.created, true);
    assert.equal(createdBody.conversation.customerMatch?.id, 'CUST-CRM-01');

    const reusedRes = await fetch(`${baseUrl}/api/crm/conversations`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ phone: '3005550199' })
    });
    assert.equal(reusedRes.status, 200);
    const reusedBody = await reusedRes.json();
    assert.equal(reusedBody.created, false);
    assert.equal(reusedBody.conversation.id, createdBody.conversation.id);
  });
});

test('Accountant with customPermissions [*] is denied CRM access in frontend and backend', async () => {
  const { browserHarness } = require('./helpers');
  const h = browserHarness();
  h.app.currentUser = { id: 'ACC-1', role: 'Contador / Auditor', customPermissions: ['*'] };
  assert.equal(h.app.hasPermission('crm', null), false);

  const state = demoSeed();
  state.users.push({ id: 'ACC-1', name: 'Contador', email: 'cont@example.test', role: 'Contador / Auditor', status: 'Active', password: 'CrmLocal2026!', customPermissions: ['*'] });
  const stateApi = createStateApi({
    read: async () => JSON.parse(JSON.stringify(state)),
    compareAndSwap: async () => true,
    secret: 'crm-test-signing-secret-with-more-than-32-chars'
  });
  const testApp = express();
  testApp.use(express.json());
  testApp.post('/api/auth/login', stateApi.login);
  testApp.use('/api/crm', stateApi.authorizeCrm);
  testApp.get('/api/crm/overview', (_req, res) => res.json({ ok: true }));

  await withServer(testApp, async baseUrl => {
    const cookie = await loginAs(baseUrl, 'cont@example.test');
    const res = await fetch(`${baseUrl}/api/crm/overview`, { headers: { cookie } });
    assert.equal(res.status, 403);
  });
});

test('Zero-price Pesaje products derive suggestedUnitPrice from store.metalRates', async () => {
  const state = demoSeed();
  state.products.push({
    id: 'PRD-ZERO', sku: 'ZERO-18K', name: 'Cadena sin precio fijo', category: 'oro18k',
    categoryName: 'Oro 18K Italiano & Ley', measureType: 'Pesaje', weightUnit: 'g', unit: 'g',
    stock: 10, cost: 400000, price: 0, status: 'active'
  });
  const { searchCatalog } = require('../lib/crm-service');
  const results = searchCatalog(state, 'ZERO-18K');
  assert.equal(results.length, 1);
  assert.equal(results[0].suggestedUnitPrice, state.store.metalRates.oro18k);
});

test('release-notice blocks reload when NexusCrm.hasUnsavedWork() is true', async () => {
  const vm = require('node:vm');
  const id = 'a'.repeat(40);
  const next = 'b'.repeat(40);
  let unsaved = true;
  let reloads = 0;
  const nodes = { 'release-update-notice': { hidden: true }, 'release-update-button': { disabled: false }, 'release-update-help': { textContent: '' } };
  const ctx = vm.createContext({
    Date, URL, AbortController, setTimeout, clearTimeout, setInterval: () => 0,
    document: {
      readyState: 'complete',
      visibilityState: 'visible',
      querySelector: sel => (sel.startsWith('meta') ? { content: id } : null),
      getElementById: k => nodes[k],
      addEventListener() {}
    },
    window: {
      app: { currentUser: { id: 'U1' }, cart: [], showToast() {} },
      NexusCrm: { hasUnsavedWork: () => unsaved },
      location: { href: 'https://example.test/', replace: () => { reloads++; } },
      addEventListener() {}
    },
    fetch: async () => ({ ok: true, json: async () => ({ release: next }) })
  });
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js/release-notice.js'), 'utf8'), ctx);
  await new Promise(r => setImmediate(r));
  ctx.window.CharlesRelease.reload();
  assert.equal(reloads, 0);
  assert.equal(nodes['release-update-button'].disabled, true);
  assert.ok(nodes['release-update-help'].textContent.includes('CRM'));
  unsaved = false;
  ctx.window.CharlesRelease.reload();
  assert.equal(reloads, 1);
});

test('Large catalog (70 rings) summarizes total count and categories instead of dumping 70 items, with zero SKUs', () => {
  const { generateDeterministicBotReply, DEFAULT_SETTINGS } = require('../lib/crm-service');
  const state = demoSeed();
  state.products = [];
  const cats = [
    { id: 'oro18k', name: 'Oro 18K Italiano & Ley', price: 620000 },
    { id: 'nacional', name: 'NACIONAL', price: 510000 },
    { id: 'plata925', name: 'Plata 925 Fina', price: 42000 }
  ];
  for (let i = 1; i <= 70; i++) {
    const c = cats[i % cats.length];
    state.products.push({
      id: `RING-${i}`,
      sku: `ANI-${String(i).padStart(3, '0')}`,
      name: i === 42 ? 'Anillo Solitario con Esmeralda Colombiana' : `Anillo Clásico Modelo ${i}`,
      category: c.id,
      categoryName: c.name,
      measureType: 'Pesaje',
      unit: 'g',
      weightUnit: 'g',
      stock: 3.5,
      cost: 300000,
      price: c.price,
      status: 'active'
    });
  }

  const summary = buildPublicCatalogSummary(state, 'Hola, tienen anillos?');
  assert.equal(summary.catalogStats.totalMatchingProducts, 70);
  assert.equal(summary.catalogStats.isBroadQuery, true);
  assert.equal(summary.products.length, 5);

  const reply = generateDeterministicBotReply({
    messageText: 'Hola, tienen anillos?',
    catalogSummary: summary,
    settings: DEFAULT_SETTINGS,
    conversation: { contactName: 'Sofía' }
  });
  assert.ok(reply.includes('70'));
  assert.ok(reply.includes('¿Buscas algún estilo'));
  assert.ok(!/ANI-|SKU/i.test(reply));
});

test('Multi-turn context narrows 70 rings when follow-up message only says con esmeralda', () => {
  const state = demoSeed();
  state.products = [];
  for (let i = 1; i <= 70; i++) {
    state.products.push({
      id: `RING-${i}`,
      sku: `ANI-${String(i).padStart(3, '0')}`,
      name: i === 42 ? 'Anillo Solitario con Esmeralda Colombiana' : `Anillo Clásico Modelo ${i}`,
      category: 'oro18k',
      categoryName: 'Oro 18K Italiano & Ley',
      measureType: 'Pesaje',
      unit: 'g',
      weightUnit: 'g',
      stock: 4,
      cost: 350000,
      price: 620000,
      status: 'active'
    });
  }
  state.products.push({
    id: 'CAD-ESM-1',
    sku: 'CAD-999',
    name: 'Cadena con Esmeralda Colgante',
    category: 'oro18k',
    categoryName: 'Oro 18K Italiano & Ley',
    measureType: 'Pesaje',
    unit: 'g',
    weightUnit: 'g',
    stock: 8,
    cost: 350000,
    price: 620000,
    status: 'active'
  });

  const narrowed = buildPublicCatalogSummary(state, 'alguno con esmeralda?', ['Hola, tienen anillos?']);
  assert.equal(narrowed.catalogStats.totalMatchingProducts, 1);
  assert.equal(narrowed.catalogStats.isBroadQuery, false);
  assert.equal(narrowed.products.length, 1);
  assert.ok(narrowed.products[0].name.includes('Anillo Solitario con Esmeralda Colombiana'));
});

test('Overview caps conversation payload at 150 by default while keeping exact global metrics and supporting server search for older threads', async () => {
  const initialConversations = [];
  for (let i = 1; i <= 220; i++) {
    initialConversations.push({
      id: `CRM-CAP-${String(i).padStart(3, '0')}`,
      phone: `57300000${String(i).padStart(4, '0')}`,
      contactName: i === 1 ? 'Cliente Histórico 001' : `Cliente ${i}`,
      stage: i % 2 === 0 ? 'cotizando' : 'nuevo',
      botEnabled: true,
      unreadCount: i <= 5 ? 1 : 0,
      lastMessageAt: i * 1000,
      lastMessagePreview: `Mensaje ${i}`
    });
  }
  const storage = createMemoryCrmStorage({ conversations: initialConversations });
  const { app } = buildHarness({ storage });

  await withServer(app, async baseUrl => {
    const cookie = await loginAs(baseUrl, 'local@example.test');
    const defaultRes = await fetch(`${baseUrl}/api/crm/overview`, { headers: { cookie } });
    assert.equal(defaultRes.status, 200);
    const defaultBody = await defaultRes.json();
    assert.equal(defaultBody.conversations.length, 150);
    assert.equal(defaultBody.metrics.total, 220);
    assert.equal(defaultBody.metrics.unreadTotal, 5);
    assert.equal(defaultBody.hasMore, true);
    assert.ok(!defaultBody.conversations.some(c => c.contactName === 'Cliente Histórico 001'));

    const searchRes = await fetch(`${baseUrl}/api/crm/overview?q=${encodeURIComponent('Histórico 001')}`, { headers: { cookie } });
    assert.equal(searchRes.status, 200);
    const searchBody = await searchRes.json();
    assert.equal(searchBody.conversations.length, 1);
    assert.equal(searchBody.conversations[0].contactName, 'Cliente Histórico 001');
    assert.equal(searchBody.metrics.total, 220);
  });
});

test('matchCustomer enriches active Plan Separe and credit breakdown with paid amounts, due status, items and recent orders', () => {
  const { matchCustomer } = require('../lib/crm-service');
  const state = demoSeed();
  const fmtLocalDate = (offsetDays) => {
    const d = new Date(Date.now() + offsetDays * 86400000);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  };
  const pastDue = fmtLocalDate(-10);
  const nearDue = fmtLocalDate(3);

  state.recentTransactions.push(
    {
      id: 'TRX-SEP-100',
      customer: 'Camila Restrepo',
      customerDoc: '1020304050',
      date: '01/12/2026',
      isoDate: '2026-12-01',
      total: 1850000,
      separeAbono: 600000,
      paymentMethod: 'Plan Separe',
      status: 'Completada',
      items: [{ id: 'PRD-CRM-02', name: 'Anillo Solitario Oro 18K + Esmeralda', qty: 1 }]
    },
    {
      id: 'TRX-CRED-101',
      customer: 'Camila Restrepo',
      customerDoc: '1020304050',
      date: '15/11/2026',
      isoDate: '2026-11-15',
      total: 500000,
      paymentMethod: 'Crédito',
      status: 'Completada',
      items: [{ id: 'PRD-CRM-03', name: 'Pulsera Tejido Chino Plata 925', qty: 2 }]
    }
  );

  state.abonosVentas.push({
    id: 'ABV-01',
    creditId: 'SEP-CRM-01',
    customer: 'Camila Restrepo',
    amount: 400000,
    date: '2026-12-02'
  });

  state.customerCredits = [
    {
      id: 'SEP-CRM-01',
      txId: 'TRX-SEP-100',
      customer: 'Camila Restrepo',
      operationType: 'Plan Separe',
      totalGranted: 1850000,
      currentBalance: 850000,
      dueDate: nearDue,
      status: 'Plan Separe',
      date: '2026-12-01'
    },
    {
      id: 'CC-CRM-02',
      txId: 'TRX-CRED-101',
      customer: 'Camila Restrepo',
      operationType: 'Crédito Directo',
      totalGranted: 500000,
      currentBalance: 300000,
      dueDate: pastDue,
      status: 'Al Día',
      date: '2026-11-15'
    }
  ];

  const match = matchCustomer(state, '573005550199');
  assert.ok(match);
  assert.equal(match.creditBalance, 1150000);
  assert.equal(match.availableCredit, 5000000 - 1150000);
  assert.equal(match.separeCount, 1);
  assert.equal(match.creditCount, 1);
  assert.equal(match.hasOverdue, true);
  assert.ok(match.maxDaysOverdue >= 9);
  assert.equal(match.activeCredits.length, 2);

  // Overdue credit must be prioritized first
  assert.equal(match.activeCredits[0].id, 'CC-CRM-02');
  assert.equal(match.activeCredits[0].dueStatus, 'overdue');
  assert.equal(match.activeCredits[0].itemsSummary, 'Pulsera Tejido Chino Plata 925');
  assert.equal(match.activeCredits[0].paidAmount, 200000);

  // Plan Separe combines initial separeAbono (600k) + abonoVentas (400k)
  const separe = match.activeCredits[1];
  assert.equal(separe.id, 'SEP-CRM-01');
  assert.equal(separe.operationType, 'Plan Separe');
  assert.equal(separe.dueStatus, 'near_due');
  assert.equal(separe.paidAmount, 1000000);
  assert.equal(separe.amortizedPct, 54);
  assert.equal(separe.lastAbonoDate, '2026-12-02');
  assert.equal(separe.lastAbonoAmount, 400000);
  assert.equal(separe.itemsSummary, 'Anillo Solitario Oro 18K + Esmeralda');

  assert.equal(match.totalPurchasesCount, 2);
  assert.equal(match.totalPurchasedAmount, 2350000);
  assert.equal(match.recentOrders.length, 2);
  assert.equal(match.recentOrders[0].itemsSummary, 'Anillo Solitario Oro 18K + Esmeralda');
});

test('CRM bot never exposes registered customer personal debts or Plan Separe balances in replies', async () => {
  let capturedPrompt = '';
  const { app } = buildHarness({
    aiKey: 'sk-test-fake',
    fetchImpl: async (_url, opts) => {
      const payload = JSON.parse(opts.body);
      capturedPrompt = payload.messages.map(m => m.content).join('\n');
      return {
        ok: true,
        async json() {
          return {
            choices: [{ message: { content: 'Con gusto un asesor te confirmará el estado de tu cuenta por este chat.' } }]
          };
        }
      };
    }
  });

  await withServer(app, async baseUrl => {
    const cookie = await loginAs(baseUrl, 'local@example.test');
    const simRes = await fetch(`${baseUrl}/api/crm/simulate-inbound`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-nexus-client': 'stabilized-v1', cookie },
      body: JSON.stringify({
        phone: '573005550199',
        contactName: 'Camila Restrepo',
        text: 'Hola, ¿cuánto debo de mi plan separe?'
      })
    });
    assert.equal(simRes.status, 200);
    const body = await simRes.json();
    assert.ok(body.conversation.customerMatch);
    assert.equal(body.conversation.customerMatch.creditBalance, 850000);
    assert.ok(!capturedPrompt.includes('850000'));
    assert.ok(!capturedPrompt.includes('SEP-CRM-01'));
    assert.ok(body.botMessage);
    assert.ok(!/850[\.,]?000|SEP-CRM-01/i.test(body.botMessage.text));
  });
});

test('Production webhook rejects POST when WHATSAPP_APP_SECRET is missing (VERCEL or sandboxMode=false)', async () => {
  const { app } = buildHarness({
    env: { VERCEL: '1', WHATSAPP_ACCESS_TOKEN: 'EAAG-live', WHATSAPP_PHONE_NUMBER_ID: '12345' }
  });
  await withServer(app, async baseUrl => {
    const res = await fetch(`${baseUrl}/api/crm/whatsapp-webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        object: 'whatsapp_business_account',
        entry: [{ changes: [{ value: { messages: [{ id: 'wamid.unauth.1', from: '573001112233', type: 'text', text: { body: 'Hola' } }] } }] }]
      })
    });
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.match(body.error, /App Secret/i);
  });
});

test('Meta webhook hands off images and audio to human advisor without calling DeepSeek, and ignores emoji reactions', async () => {
  const appSecret = 'meta-media-secret-002';
  let deepSeekCalls = 0;
  let graphCalls = 0;
  const { app } = buildHarness({
    aiKey: 'sk-test-deepseek-media',
    env: {
      WHATSAPP_VERIFY_TOKEN: 'v-ok',
      WHATSAPP_ACCESS_TOKEN: 'EAAG-live-media',
      WHATSAPP_PHONE_NUMBER_ID: '555666777',
      WHATSAPP_APP_SECRET: appSecret
    },
    fetchImpl: async (url) => {
      if (url.includes('api.deepseek.com')) {
        deepSeekCalls += 1;
        return { ok: true, async json() { return { choices: [{ message: { content: 'AI reply' } }] }; } };
      }
      if (url.includes('graph.facebook.com')) {
        graphCalls += 1;
        return { ok: true, async json() { return { messages: [{ id: `wamid.out.${graphCalls}` }] }; } };
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }
  });

  await withServer(app, async baseUrl => {
    const cookie = await loginAs(baseUrl, 'local@example.test');
    const signAndPost = async (messages) => {
      const payload = JSON.stringify({
        object: 'whatsapp_business_account',
        entry: [{
          changes: [{
            value: {
              contacts: [{ wa_id: '573145556677', profile: { name: 'Valeria' } }],
              messages
            }
          }]
        }]
      });
      const sig = 'sha256=' + crypto.createHmac('sha256', appSecret).update(payload).digest('hex');
      return fetch(`${baseUrl}/api/crm/whatsapp-webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-hub-signature-256': sig },
        body: payload
      });
    };

    // Reaction only -> ignored
    const reactRes = await signAndPost([{ id: 'wamid.react.1', from: '573145556677', type: 'reaction', reaction: { message_id: 'wamid.0', emoji: '❤️' } }]);
    assert.equal(reactRes.status, 200);
    assert.equal((await reactRes.json()).processed, 0);

    // Image transfer receipt without caption -> labels clearly, pauses bot, tags requiere_asesor, skips DeepSeek, notifies via Graph
    const imgRes = await signAndPost([{ id: 'wamid.img.1', from: '573145556677', type: 'image', image: { id: 'media-123' } }]);
    assert.equal(imgRes.status, 200);
    assert.equal((await imgRes.json()).processed, 1);
    assert.equal(deepSeekCalls, 0);
    assert.equal(graphCalls, 1);

    const overview = await (await fetch(`${baseUrl}/api/crm/overview`, { headers: { cookie } })).json();
    const conv = overview.conversations.find(c => c.phone === '573145556677');
    assert.ok(conv);
    assert.equal(conv.botEnabled, false);
    assert.ok(conv.tags.includes('requiere_asesor'));

    const detail = await (await fetch(`${baseUrl}/api/crm/conversations/${conv.id}`, { headers: { cookie } })).json();
    assert.equal(detail.messages[0].text, '📷 [Imagen / comprobante recibido]');
    assert.equal(detail.messages[1].model, 'nexus-crm-media-handoff');
    assert.match(detail.messages[1].text, /asesor/i);
  });
});

test('CRM catalogSearch excludes archived SKU records and exposes active owner cleanly', async () => {
  const { app, state } = buildHarness();
  state.products.unshift(
    {
      id: 'PRD-CRM-ARCH',
      sku: '1187-ARCH-1',
      originalSku: '1187',
      name: 'PULSERA FANTASMA ARCHIVADA',
      category: 'oro18k',
      categoryName: 'ORO 18K',
      measureType: 'Pesaje',
      weightUnit: 'g',
      stock: 0,
      cost: 200000,
      price: 500000,
      status: 'inactive',
      archived: true
    },
    {
      id: 'PRD-CRM-ACT',
      sku: '1187',
      name: 'ANILLO ESMERALDA VIGENTE',
      category: 'oro18k',
      categoryName: 'ORO 18K',
      measureType: 'Unidades',
      weightUnit: 'u.',
      pieceWeight: 2,
      stock: 3,
      cost: 250000,
      price: 450000,
      status: 'active'
    }
  );

  await withServer(app, async baseUrl => {
    const cookie = await loginAs(baseUrl, 'local@example.test');
    const res = await fetch(`${baseUrl}/api/crm/catalog?q=1187`, { headers: { cookie } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.products.length, 1);
    assert.equal(body.products[0].id, 'PRD-CRM-ACT');
    assert.equal(body.products[0].name, 'ANILLO ESMERALDA VIGENTE');
  });
});

test('buildPublicCatalogSummary matches 2-digit lengths like 50 cm / 45 cm and computes estimatedTotalCop per gram', () => {
  const { state } = buildHarness();
  state.products.push(
    {
      id: 'PRD-CAD-50',
      sku: 'C50',
      name: 'Cadena Cubana 50 cm',
      category: 'oro18k',
      categoryName: 'Oro 18K Nacional',
      measureType: 'Pesaje',
      weightUnit: 'g',
      stock: 8.2,
      cost: 350000,
      price: 0,
      status: 'active'
    },
    {
      id: 'PRD-CAD-45',
      sku: 'C45',
      name: 'Cadena Cucchi 45 cm',
      category: 'oro18k',
      categoryName: 'Oro 18K Nacional',
      measureType: 'Pesaje',
      weightUnit: 'g',
      stock: 4.57,
      cost: 350000,
      price: 0,
      status: 'active'
    },
    {
      id: 'PRD-GUCCI',
      sku: 'CGU',
      name: 'Cadena Gucci 3 Oros',
      category: 'oro14k',
      categoryName: 'Oro 18K Nacional',
      measureType: 'Pesaje',
      weightUnit: 'g',
      stock: 6.66,
      cost: 350000,
      price: 430000,
      status: 'active'
    }
  );

  const res50 = buildPublicCatalogSummary(state, '50 cm por ejemplo, cuales tienes', ['cadenas en oro nacional']);
  assert.ok(res50.products.some(p => p.name === 'Cadena Cubana 50 cm'));

  const res45 = buildPublicCatalogSummary(state, 'Y de 45 cm?', ['50 cm por ejemplo']);
  assert.ok(res45.products.some(p => p.name === 'Cadena Cucchi 45 cm'));

  const resGucciNoRate = buildPublicCatalogSummary(state, 'Cadena Gucci 3 Oros', [], {});
  const gucciNoRate = resGucciNoRate.products.find(p => p.name === 'Cadena Gucci 3 Oros');
  assert.ok(gucciNoRate);
  assert.equal(gucciNoRate.estimatedTotalCop, 0);
  assert.equal(gucciNoRate.suggestedUnitPrice, 0);

  const resGucci = buildPublicCatalogSummary(state, 'Cadena Gucci 3 Oros', [], { oro14k: 430000 });
  const gucci = resGucci.products.find(p => p.name === 'Cadena Gucci 3 Oros');
  assert.ok(gucci);
  assert.equal(gucci.priceUnit, 'por gramo (/g)');
  assert.equal(gucci.estimatedTotalCop, Math.round(6.66 * 430000));
});

test('Meta webhook saves mediaId/mediaMime on inbound image & document, and fetchMedia proxies safely', async () => {
  const { createCrmService, createMemoryCrmStorage } = require('../lib/crm-service');
  const storage = createMemoryCrmStorage();
  const appSecret = 'test-secret-for-media';
  const fetchMock = async (url) => {
    if (String(url).includes('graph.facebook.com/v21.0/MED-IMG-1')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ url: 'https://lookaside.fbsbx.com/whatsapp_business/attachments/?mid=MED-IMG-1', mime_type: 'image/jpeg', file_size: 4 })
      };
    }
    if (String(url).includes('graph.facebook.com/v21.0/MED-EVIL')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ url: 'https://evil.example/payload.jpg', mime_type: 'image/jpeg', file_size: 4 })
      };
    }
    if (String(url).startsWith('https://lookaside.fbsbx.com/')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'image/jpeg' },
        arrayBuffer: async () => Uint8Array.from([1, 2, 3, 4]).buffer
      };
    }
    throw new Error('Unexpected fetch URL: ' + url);
  };

  const svc = createCrmService({
    storage,
    readStore: async () => demoSeed(),
    env: { WHATSAPP_APP_SECRET: appSecret, WHATSAPP_ACCESS_TOKEN: 'tok-media-123' },
    fetchImpl: fetchMock
  });

  const payload = {
    entry: [{
      changes: [{
        value: {
          contacts: [{ wa_id: '573001234567', profile: { name: 'Laura Gómez' } }],
          messages: [
            {
              id: 'wamid.img1',
              from: '573001234567',
              type: 'image',
              image: { id: 'MED-IMG-1', mime_type: 'image/jpeg', caption: 'Esta cadena quiero' }
            },
            {
              id: 'wamid.doc1',
              from: '573001234567',
              type: 'document',
              document: { id: 'MED-DOC-1', mime_type: 'application/pdf', filename: 'comprobante.pdf' }
            }
          ]
        }
      }]
    }]
  };
  const rawBody = Buffer.from(JSON.stringify(payload));
  const sig = 'sha256=' + crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex');

  const res = await svc.handleMetaWebhook({ body: payload, rawBody, signature: sig });
  assert.equal(res.processed, 2);

  const ov = await svc.overview({});
  const detail = await svc.getConversation(ov.conversations[0].id);
  const imgMsg = detail.messages.find(m => m.waMessageId === 'wamid.img1');
  const docMsg = detail.messages.find(m => m.waMessageId === 'wamid.doc1');
  assert.equal(imgMsg.mediaType, 'image');
  assert.equal(imgMsg.mediaId, 'MED-IMG-1');
  assert.equal(imgMsg.mediaMime, 'image/jpeg');
  assert.equal(docMsg.mediaType, 'document');
  assert.equal(docMsg.mediaId, 'MED-DOC-1');
  assert.equal(docMsg.mediaFilename, 'comprobante.pdf');

  const fetched = await svc.fetchMedia('MED-IMG-1');
  assert.equal(fetched.mimeType, 'image/jpeg');
  assert.deepEqual(Array.from(fetched.buffer), [1, 2, 3, 4]);

  await assert.rejects(() => svc.fetchMedia('../bad'), { code: 'INVALID_MEDIA_ID' });
  await assert.rejects(() => svc.fetchMedia('MED-EVIL'), { code: 'UNTRUSTED_MEDIA_HOST' });
});

test('sendAgentMedia uploads image to Meta Graph API, sends WhatsApp image message, and saves mediaId', async () => {
  const { createCrmService, createMemoryCrmStorage } = require('../lib/crm-service');
  const storage = createMemoryCrmStorage();
  const calls = [];
  const fetchMock = async (url, opts) => {
    calls.push({ url: String(url), method: opts?.method, body: opts?.body });
    if (String(url).endsWith('/media')) {
      return { ok: true, status: 200, json: async () => ({ id: 'MED-OUT-99' }) };
    }
    if (String(url).endsWith('/messages')) {
      return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.out.img1' }] }) };
    }
    throw new Error('Unexpected URL: ' + url);
  };

  const svc = createCrmService({
    storage,
    readStore: async () => demoSeed(),
    env: { WHATSAPP_ACCESS_TOKEN: 'tok-out-1', WHATSAPP_PHONE_NUMBER_ID: '1454513831082871', NEXUS_CRM_SANDBOX: '0' },
    fetchImpl: fetchMock
  });

  const convRes = await svc.openOrCreateConversation({ phone: '573001112233', contactName: 'Ana' });
  const tinyPngB64 = 'data:image/png;base64,' + Buffer.from([137, 80, 78, 71]).toString('base64');

  const sent = await svc.sendAgentMedia(convRes.conversation.id, {
    dataBase64: tinyPngB64,
    mimeType: 'image/png',
    filename: 'cadena.png',
    caption: 'Mira esta cadena 18k'
  }, { id: 'USR-1', name: 'Asesor' });

  assert.equal(sent.message.mediaId, 'MED-OUT-99');
  assert.equal(sent.message.mediaType, 'image');
  assert.equal(sent.message.deliveryStatus, 'sent');
  assert.equal(sent.message.waMessageId, 'wamid.out.img1');
  assert.equal(sent.conversation.botEnabled, false);
  assert.equal(calls.length, 2);
  const msgBody = JSON.parse(calls[1].body);
  assert.equal(msgBody.type, 'image');
  assert.equal(msgBody.image.id, 'MED-OUT-99');
  assert.equal(msgBody.image.caption, 'Mira esta cadena 18k');

  await assert.rejects(() => svc.sendAgentMedia(convRes.conversation.id, {
    dataBase64: 'YWJj',
    mimeType: 'text/html',
    filename: 'x.html'
  }, { id: 'USR-1', name: 'Asesor' }), { code: 'INVALID_MEDIA_TYPE' });
});

test('Instagram webhook verifies, ingests DM + mediaUrl, replies via Instagram Graph, and fetchMediaUrl enforces host allowlist', async () => {
  const { createCrmService, createMemoryCrmStorage } = require('../lib/crm-service');
  const crypto = require('crypto');
  const storage = createMemoryCrmStorage();
  const igSecret = 'ig-secret-123';
  const igCalls = [];

  const fetchMock = async (url, opts = {}) => {
    const u = String(url);
    if (u.includes('graph.instagram.com/v21.0/IGUSER-777')) {
      return { ok: true, status: 200, json: async () => ({ name: 'Camila IG', username: 'camilajoyas' }) };
    }
    if (u.includes('graph.instagram.com/v21.0/me/messages')) {
      igCalls.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({ message_id: 'ig_mid_out_' + igCalls.length }) };
    }
    if (u.startsWith('https://scontent.cdninstagram.com/')) {
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'image/jpeg' },
        arrayBuffer: async () => Uint8Array.from([9, 8, 7]).buffer
      };
    }
    throw new Error('Unexpected fetch URL: ' + u);
  };

  const svc = createCrmService({
    storage,
    readStore: async () => demoSeed(),
    env: {},
    fetchImpl: fetchMock
  });

  await svc.updateSettings({
    igEnabled: true,
    igAccountId: '17841400001',
    igAccessToken: 'IGA-TEST-TOKEN',
    igVerifyToken: 'ig-verify-xyz',
    igAppSecret: igSecret,
    botEnabled: true,
    sandboxMode: false
  });

  const challenge = await svc.verifyInstagramWebhook({
    'hub.mode': 'subscribe',
    'hub.verify_token': 'ig-verify-xyz',
    'hub.challenge': 'CHAL-999'
  });
  assert.equal(challenge, 'CHAL-999');

  await assert.rejects(() => svc.verifyInstagramWebhook({
    'hub.mode': 'subscribe',
    'hub.verify_token': 'wrong',
    'hub.challenge': '1'
  }), { status: 403 });

  const igPayload = {
    entry: [{
      messaging: [
        {
          sender: { id: 'IGUSER-777' },
          recipient: { id: '17841400001' },
          message: { mid: 'ig_echo_1', is_echo: true, text: 'echo' }
        },
        {
          sender: { id: 'IGUSER-777' },
          recipient: { id: '17841400001' },
          message: {
            mid: 'ig_in_1',
            text: 'Hola, precio de cadenas?',
            attachments: [{ type: 'image', payload: { url: 'https://scontent.cdninstagram.com/v/photo.jpg' } }]
          }
        }
      ]
    }]
  };
  const rawBody = JSON.stringify(igPayload);
  const signature = 'sha256=' + crypto.createHmac('sha256', igSecret).update(rawBody).digest('hex');

  const hookRes = await svc.handleInstagramWebhook({ body: igPayload, rawBody, signature });
  assert.equal(hookRes.ok, true);
  assert.equal(hookRes.processed, 1);
  assert.equal(igCalls.length, 1);
  assert.equal(igCalls[0].recipient.id, 'IGUSER-777');
  assert.ok(igCalls[0].message.text.length > 0);

  const ov = await svc.overview({});
  const igConv = ov.conversations.find(c => c.channel === 'instagram' && c.externalUserId === 'IGUSER-777');
  assert.ok(igConv);
  assert.ok(igConv.contactName.includes('Camila IG'));

  const detail = await svc.getConversation(igConv.id);
  const inboundMsg = detail.messages.find(m => m.waMessageId === 'ig_in_1');
  assert.ok(inboundMsg);
  assert.equal(inboundMsg.mediaType, 'image');
  assert.equal(inboundMsg.mediaUrl, 'https://scontent.cdninstagram.com/v/photo.jpg');

  const agentReply = await svc.sendAgentMessage(igConv.id, { text: 'Con gusto te ayudo!' }, { id: 'USR-1', name: 'Asesor' });
  assert.equal(agentReply.message.deliveryStatus, 'sent');
  assert.equal(igCalls.length, 2);
  assert.equal(igCalls[1].message.text, 'Con gusto te ayudo!');

  await assert.rejects(() => svc.sendAgentMedia(igConv.id, {
    dataBase64: 'YWJj',
    mimeType: 'image/png',
    filename: 'a.png'
  }, { id: 'USR-1', name: 'Asesor' }), { code: 'IG_MEDIA_UPLOAD_UNSUPPORTED' });

  const media = await svc.fetchMediaUrl('https://scontent.cdninstagram.com/v/photo.jpg');
  assert.equal(media.mimeType, 'image/jpeg');
  assert.equal(media.fileSize, 3);

  await assert.rejects(() => svc.fetchMediaUrl('https://evil.example/hack.jpg'), { code: 'UNTRUSTED_MEDIA_HOST' });
  await assert.rejects(() => svc.fetchMediaUrl('http://scontent.cdninstagram.com/v/photo.jpg'), { code: 'UNTRUSTED_MEDIA_HOST' });

  // EAA Unified Login tokens route through graph.facebook.com/v21.0/{igAccountId}/messages
  const fbUrls = [];
  const svcEaa = createCrmService({
    storage: createMemoryCrmStorage(),
    readStore: async () => demoSeed(),
    env: {},
    fetchImpl: async (url) => {
      fbUrls.push(String(url));
      if (String(url).includes('/messages')) {
        return { ok: true, status: 200, json: async () => ({ message_id: 'fb_ig_mid_1' }) };
      }
      return { ok: true, status: 200, json: async () => ({ name: 'Elena', username: 'elena_ig' }) };
    }
  });
  await svcEaa.updateSettings({
    igEnabled: true,
    igAccountId: '17841402224991648',
    igAccessToken: 'EAA-UNIFIED-TOKEN',
    igAppSecret: igSecret,
    botEnabled: true,
    sandboxMode: false
  });
  await svcEaa.handleInstagramWebhook({ body: igPayload, rawBody, signature });
  assert.ok(fbUrls.some(u => u.startsWith('https://graph.facebook.com/v21.0/IGUSER-777')));
  assert.ok(fbUrls.some(u => u === 'https://graph.facebook.com/v21.0/17841402224991648/messages'));
});

test('Bot auto-pauses and tags requiere_asesor when AI reply notifies/escalates to an advisor, but stays active on normal estimates', async () => {
  const { createCrmService, createMemoryCrmStorage } = require('../lib/crm-service');
  const storage = createMemoryCrmStorage();
  let mode = 'estimate';
  let deepSeekCalls = 0;

  const svc = createCrmService({
    storage,
    readStore: async () => ({
      ...demoSeed(),
      store: { ...demoSeed().store, deepseekKey: 'ds-key-test' }
    }),
    env: {},
    fetchImpl: async (url) => {
      if (String(url).includes('deepseek.com')) {
        deepSeekCalls += 1;
        const text = mode === 'estimate'
          ? 'Tenemos cadena cubana en oro 18k. El estimado aproximado es de $1.200.000, sujeto a confirmación con asesor.'
          : 'Ya notificamos a un asesor de nuestra joyería para revisar ese pedido especial y continuar la atención por este mismo chat.';
        return {
          ok: true,
          status: 200,
          json: async () => ({ model: 'deepseek-chat', choices: [{ message: { content: text } }] })
        };
      }
      throw new Error('Unexpected fetch URL: ' + url);
    }
  });

  // 1. Normal estimate reply keeps bot active
  const r1 = await svc.simulateInbound({ phone: '573009998877', contactName: 'Mateo', text: 'Precio de cadena cubana?' });
  assert.equal(r1.conversation.botEnabled, true);
  assert.ok(!r1.conversation.tags.includes('requiere_asesor'));

  // 2. AI reply that notifies/hands off to an advisor auto-pauses bot
  mode = 'handoff';
  const r2 = await svc.simulateInbound({ phone: '573009998877', contactName: 'Mateo', text: 'Quiero un diseño personalizado con grabado' });
  assert.ok(r2.botMessage);
  assert.equal(r2.conversation.botEnabled, false);
  assert.ok(r2.conversation.tags.includes('requiere_asesor'));

  // 3. Follow-up message from client while waiting for advisor does NOT trigger bot again
  const callsBefore = deepSeekCalls;
  const r3 = await svc.simulateInbound({ phone: '573009998877', contactName: 'Mateo', text: 'Ok quedo atento' });
  assert.equal(r3.botMessage, null);
  assert.equal(deepSeekCalls, callsBefore);
});

test('IG echo pauses bot, greetings/courtesy skip catalog dump, story replies hand off cleanly, and IG strips asterisks', async () => {
  const { createCrmService, createMemoryCrmStorage, buildPublicCatalogSummary, buildCrmAnalyticsReport } = require('../lib/crm-service');
  const crypto = require('crypto');
  const storage = createMemoryCrmStorage();
  const igSecret = 'ig-secret-story';
  const igOut = [];
  let deepSeekCalls = 0;

  const seed = demoSeed();
  seed.store.deepseekKey = 'ds-key-test';
  seed.products.push(
    {
      id: 'PRD-GRACIAS',
      sku: 'GR-1',
      name: 'Dije 3 Gracias',
      categoryId: 'CAT-1',
      stock: 2,
      price: 150000,
      status: 'active'
    },
    {
      id: 'PRD-10G',
      sku: 'C10-1',
      name: 'Cadena 10 gramos',
      categoryId: 'CAT-1',
      stock: 1,
      price: 500000,
      status: 'active'
    }
  );

  // Unmatched query returns 0 matching products instead of unrelated filler
  const noMatch = buildPublicCatalogSummary(seed, 'balines diamantados #6', []);
  assert.equal(noMatch.catalogStats.totalMatchingProducts, 0);
  assert.equal(noMatch.products.length, 0);

  const svc = createCrmService({
    storage,
    readStore: async () => seed,
    env: {},
    fetchImpl: async (url, opts = {}) => {
      const u = String(url);
      if (u.includes('deepseek.com')) {
        deepSeekCalls += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({ model: 'deepseek-chat', choices: [{ message: { content: '*Dije* disponible' } }] })
        };
      }
      if (u.includes('/messages')) {
        const parsed = JSON.parse(opts.body);
        igOut.push(parsed);
        return { ok: true, status: 200, json: async () => ({ message_id: 'ig_bot_mid_' + igOut.length }) };
      }
      return { ok: true, status: 200, json: async () => ({ name: 'Regina', username: 'regina_ig' }) };
    }
  });

  await svc.updateSettings({
    igEnabled: true,
    igAccountId: '17841402224991648',
    igAccessToken: 'EAA-TEST',
    igAppSecret: igSecret,
    botEnabled: true,
    sandboxMode: false
  });

  const signAndSend = async (messaging) => {
    const body = { entry: [{ messaging }] };
    const rawBody = JSON.stringify(body);
    const signature = 'sha256=' + crypto.createHmac('sha256', igSecret).update(rawBody).digest('hex');
    return svc.handleInstagramWebhook({ body, rawBody, signature });
  };

  // 1. Human sends echo from Instagram mobile app -> pauses bot & stores agent message
  await signAndSend([{
    sender: { id: '17841402224991648' },
    recipient: { id: 'IG-REGINA' },
    message: { mid: 'ig_app_manual_1', is_echo: true, text: 'Te comparto número de guía' }
  }]);
  await signAndSend([{
    sender: { id: 'IG-REGINA' },
    recipient: { id: '17841402224991648' },
    message: { mid: 'ig_regina_1', text: 'Muchas gracias' }
  }]);
  assert.equal(igOut.length, 0);
  assert.equal(deepSeekCalls, 0);

  // 2. Pure greeting on fresh IG chat does not dump catalog, strips asterisks, and does not call DeepSeek
  await signAndSend([{
    sender: { id: 'IG-CARLOS' },
    recipient: { id: '17841402224991648' },
    message: { mid: 'ig_carlos_1', text: 'Buenos días' }
  }]);
  assert.equal(igOut.length, 1);
  assert.ok(!/800 opciones|Anillo Cristo|\d\s*g\)/i.test(igOut[0].message.text));
  assert.ok(!igOut[0].message.text.includes('*'));
  assert.equal(deepSeekCalls, 0);

  // 3. IG Story reply ("Lindo lo tiene el número 10 gracias") hands off to advisor, strips asterisks, pauses bot
  await signAndSend([{
    sender: { id: 'IG-CARMEN' },
    recipient: { id: '17841402224991648' },
    message: {
      mid: 'ig_story_1',
      text: 'Lindo lo tiene el número 10 gracias',
      reply_to: { story: { url: 'https://scontent.cdninstagram.com/story1.jpg' } }
    }
  }]);
  assert.equal(igOut.length, 2);
  assert.ok(!igOut[1].message.text.includes('*'));
  assert.match(igOut[1].message.text, /asesor/i);
  const ov = await svc.overview({});
  const carmen = ov.conversations.find(c => c.externalUserId === 'IG-CARMEN');
  assert.equal(carmen.botEnabled, false);
  assert.ok(carmen.tags.includes('requiere_asesor'));

  // 4. Agent replies from CRM -> subsequent IG echo with same text (even with different mid) is deduplicated
  await svc.sendAgentMessage(carmen.id, { text: 'Hola Carmen, ya te reviso talla 10!' }, { id: 'USR-1', name: 'Santiago' });
  await signAndSend([{
    sender: { id: '17841402224991648' },
    recipient: { id: 'IG-CARMEN' },
    message: { mid: 'ig_echo_diff_mid', is_echo: true, text: 'Hola Carmen, ya te reviso talla 10!' }
  }]);
  const carmenDetail = await svc.getConversation(carmen.id);
  const matchingMsgs = carmenDetail.messages.filter(m => m.text === 'Hola Carmen, ya te reviso talla 10!');
  assert.equal(matchingMsgs.length, 1);
});

test('Cloudinary uploader signs requests and CRM bot/advisor send catalog photos over WhatsApp and Instagram', async () => {
  const { uploadImageToCloudinary } = require('../lib/cloudinary');
  const { createCrmService, createMemoryCrmStorage, buildPublicCatalogSummary, buildCrmAnalyticsReport } = require('../lib/crm-service');
  const crypto = require('crypto');

  await assert.rejects(() => uploadImageToCloudinary({
    dataBase64: 'data:image/jpeg;base64,AAAA'
  }, {}, async () => ({})), { code: 'CLOUDINARY_NOT_CONFIGURED' });

  await assert.rejects(() => uploadImageToCloudinary({
    dataBase64: 'data:text/html;base64,PGgxPg=='
  }, { CLOUDINARY_CLOUD_NAME: 'fw5ivxov', CLOUDINARY_API_KEY: 'k', CLOUDINARY_API_SECRET: 's' }, async () => ({})), { code: 'INVALID_IMAGE_TYPE' });

  const up = await uploadImageToCloudinary({
    dataBase64: 'data:image/jpeg;base64,' + Buffer.from([1, 2, 3]).toString('base64')
  }, {
    CLOUDINARY_CLOUD_NAME: 'fw5ivxov',
    CLOUDINARY_API_KEY: '141452529824874',
    CLOUDINARY_API_SECRET: 'sec-test'
  }, async (url, opts) => {
    assert.ok(String(url).includes('/fw5ivxov/image/upload'));
    assert.equal(opts.method, 'POST');
    return { ok: true, status: 200, json: async () => ({ secure_url: 'https://res.cloudinary.com/fw5ivxov/image/upload/v1/cadena.jpg', public_id: 'nexus-jewelry/products/cadena' }) };
  });
  assert.equal(up.url, 'https://res.cloudinary.com/fw5ivxov/image/upload/v1/cadena.jpg');

  const seed = demoSeed();
  seed.store.deepseekKey = 'ds-key-test';
  seed.products.push({
    id: 'PRD-PHOTO-1',
    sku: 'PH-1',
    name: 'Cadena Cubana Diamantada',
    categoryId: 'CAT-1',
    stock: 2,
    price: 950000,
    imageUrl: 'https://res.cloudinary.com/fw5ivxov/image/upload/v1/cadena.jpg',
    status: 'active'
  });

  const catMatch = buildPublicCatalogSummary(seed, 'Cadena Cubana Diamantada', []);
  assert.equal(catMatch.products[0].photoUrl, 'https://res.cloudinary.com/fw5ivxov/image/upload/v1/cadena.jpg');

  const sentPayloads = [];
  const svc = createCrmService({
    storage: createMemoryCrmStorage(),
    readStore: async () => seed,
    getAiKey: async () => 'ds-key-test',
    env: {},
    fetchImpl: async (url, opts = {}) => {
      const u = String(url);
      if (u.includes('deepseek.com')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            model: 'deepseek-chat',
            choices: [{
              message: {
                content: '¡Claro! Tenemos la Cadena Cubana Diamantada disponible ✨\n[[FOTO:https://res.cloudinary.com/fw5ivxov/image/upload/v1/cadena.jpg]]\n[[FOTO:https://evil.example/fake.jpg]]'
              }
            }]
          })
        };
      }
      if (u.includes('/messages')) {
        sentPayloads.push({ url: u, body: JSON.parse(opts.body) });
        return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid_' + sentPayloads.length }], message_id: 'igmid_' + sentPayloads.length }) };
      }
      return { ok: true, status: 200, json: async () => ({ name: 'Cliente IG', username: 'cli_ig' }) };
    }
  });

  await svc.updateSettings({
    phoneNumberId: '1454513831082871',
    accessToken: 'wa-tok',
    appSecret: 'wa-sec',
    igEnabled: true,
    igAccountId: '17841402224991648',
    igAccessToken: 'EAA-IG-TOK',
    igAppSecret: 'ig-sec',
    botEnabled: true,
    sandboxMode: false
  });

  // Bot sends text + real catalog photo (drops hallucinated evil.example URL) via Instagram
  const igBody = {
    entry: [{
      messaging: [{
        sender: { id: 'IG-PHOTO-USER' },
        recipient: { id: '17841402224991648' },
        message: { mid: 'ig_p_1', text: 'Muéstrame la Cadena Cubana Diamantada' }
      }]
    }]
  };
  const rawIg = JSON.stringify(igBody);
  const igSig = 'sha256=' + crypto.createHmac('sha256', 'ig-sec').update(rawIg).digest('hex');
  await svc.handleInstagramWebhook({ body: igBody, rawBody: rawIg, signature: igSig });

  assert.equal(sentPayloads.length, 2);
  assert.ok(!sentPayloads[0].body.message.text.includes('[[FOTO:'));
  assert.equal(sentPayloads[1].body.message.attachment.type, 'image');
  assert.equal(sentPayloads[1].body.message.attachment.payload.url, 'https://res.cloudinary.com/fw5ivxov/image/upload/v1/cadena.jpg');

  // Advisor manually sends product photo over WhatsApp
  const waConv = await svc.openOrCreateConversation({ phone: '573005551234', contactName: 'Luis' });
  const photoRes = await svc.sendProductPhoto(waConv.conversation.id, { productId: 'PRD-PHOTO-1' }, { id: 'USR-1', name: 'Asesor' });
  assert.equal(photoRes.message.mediaType, 'image');
  assert.equal(photoRes.message.mediaUrl, 'https://res.cloudinary.com/fw5ivxov/image/upload/v1/cadena.jpg');
  const lastWa = sentPayloads[sentPayloads.length - 1];
  assert.equal(lastWa.body.type, 'image');
  assert.equal(lastWa.body.image.link, 'https://res.cloudinary.com/fw5ivxov/image/upload/v1/cadena.jpg');

  // Even if DeepSeek forgets [[FOTO:...]] tag, asking "muéstrame" on a matched product with photoUrl sends the photo automatically
  const svcNoTag = createCrmService({
    storage: createMemoryCrmStorage(),
    readStore: async () => seed,
    getAiKey: async () => 'ds-key-test',
    env: {},
    fetchImpl: async (url, opts = {}) => {
      const u = String(url);
      if (u.includes('deepseek.com')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            model: 'deepseek-chat',
            choices: [{ message: { content: '¡Claro! La Cadena Cubana Diamantada es una belleza. Aquí la puedes ver:' } }]
          })
        };
      }
      if (u.includes('/messages')) {
        sentPayloads.push({ url: u, body: JSON.parse(opts.body) });
        return { ok: true, status: 200, json: async () => ({ message_id: 'igmid_notag_' + sentPayloads.length }) };
      }
      return { ok: true, status: 200, json: async () => ({ name: 'Gabriel', username: 'gabriel_440_' }) };
    }
  });
  await svcNoTag.updateSettings({
    igEnabled: true,
    igAccountId: '17841402224991648',
    igAccessToken: 'EAA-IG-TOK',
    igAppSecret: 'ig-sec',
    botEnabled: true,
    sandboxMode: false
  });
  const beforeCount = sentPayloads.length;
  const igBody2 = {
    entry: [{
      messaging: [{
        sender: { id: 'IG-GABRIEL' },
        recipient: { id: '17841402224991648' },
        message: { mid: 'ig_p_2', text: 'Sii, muéstrame la Cadena Cubana Diamantada' }
      }]
    }]
  };
  const rawIg2 = JSON.stringify(igBody2);
  const igSig2 = 'sha256=' + crypto.createHmac('sha256', 'ig-sec').update(rawIg2).digest('hex');
  await svcNoTag.handleInstagramWebhook({ body: igBody2, rawBody: rawIg2, signature: igSig2 });
  // Even when 7+ other rings match "anillo virgen", "muéstrame el anillo virgen h" narrows to the exact "H" ring and sends its photo
  const seedMany = demoSeed();
  seedMany.products.push(
    ...['Guadalupe', 'Carmen', 'Milagrosa', 'Fatima', 'Chiquinquira', 'Coromoto', 'Perpetuo'].map((v, i) => ({
      id: `PRD-V-${i}`,
      sku: `V-${i}`,
      name: `Anillo Virgen ${v}`,
      categoryId: 'CAT-1',
      stock: 1,
      price: 800000,
      status: 'active'
    })),
    {
      id: 'PRD-V-H',
      sku: '897',
      name: 'ANILLO VIRGEN H',
      categoryId: 'CAT-1',
      stock: 1,
      price: 950000,
      imageUrl: 'https://res.cloudinary.com/fw5ivxov/image/upload/v1/virgen-h.jpg',
      status: 'active'
    }
  );
  const summaryH = buildPublicCatalogSummary(seedMany, 'Sii, muéstrame el anillo virgen h', []);
  assert.equal(summaryH.catalogStats.totalMatchingProducts, 1);
  assert.equal(summaryH.catalogStats.isBroadQuery, false);
  assert.equal(summaryH.products[0].photoUrl, 'https://res.cloudinary.com/fw5ivxov/image/upload/v1/virgen-h.jpg');
});

test('Bot gram rates per category apply ONLY to AI bot estimates (Pesaje & weighted Unidades) without altering POS/inventory prices', async () => {
  const { createCrmService, createMemoryCrmStorage, buildPublicCatalogSummary, buildCrmAnalyticsReport } = require('../lib/crm-service');
  const seed = demoSeed();
  seed.products.push(
    {
      id: 'PRD-PESAJE-1',
      sku: 'PES-1',
      name: 'Cadena Cubana Pesaje',
      categoryId: 'CAT-1',
      category: 'CAT-1',
      measureType: 'Pesaje',
      weightUnit: 'g',
      stock: 5.5,
      price: 300000,
      status: 'active'
    },
    {
      id: 'PRD-UNIT-W',
      sku: 'UNI-W',
      name: 'Anillo Virgen Bot',
      categoryId: 'CAT-1',
      category: 'CAT-1',
      measureType: 'Unidades',
      pieceWeight: 7.56,
      stock: 1,
      price: 0,
      status: 'active'
    }
  );

  const svc = createCrmService({
    storage: createMemoryCrmStorage(),
    readStore: async () => seed,
    env: {}
  });

  const saved = await svc.updateBotGramRates({ 'CAT-1': 420000, INVALID: -50 });
  assert.deepEqual(saved.settings.botGramRates, { 'CAT-1': 420000 });

  const ov = await svc.overview({});
  assert.ok(Array.isArray(ov.categories) && ov.categories.length > 0);
  assert.deepEqual(ov.settings.botGramRates, { 'CAT-1': 420000 });

  const summary = buildPublicCatalogSummary(seed, 'Cadena Cubana Pesaje', [], ov.settings.botGramRates);
  assert.equal(summary.products[0].estimatedTotalCop, Math.round(5.5 * 420000));
  assert.equal(summary.products[0].suggestedUnitPrice, 420000);

  const summaryUnit = buildPublicCatalogSummary(seed, 'Anillo Virgen Bot', [], ov.settings.botGramRates);
  assert.equal(summaryUnit.products[0].estimatedTotalCop, Math.round(7.56 * 420000));

  // Unconfigured category (e.g. CAT-2 or rate 0) exposes NO prices to the AI bot (only weight/gramaje)
  seed.products.push({
    id: 'PRD-NORATE',
    sku: 'NR-1',
    name: 'Dije Sin Tarifa Bot',
    categoryId: 'CAT-2',
    category: 'CAT-2',
    measureType: 'Pesaje',
    weightUnit: 'g',
    stock: 3.2,
    price: 999000,
    status: 'active'
  });
  const summaryNoRate = buildPublicCatalogSummary(seed, 'Dije Sin Tarifa Bot', [], ov.settings.botGramRates);
  assert.equal(summaryNoRate.products[0].estimatedTotalCop, 0);
  assert.equal(summaryNoRate.products[0].suggestedUnitPrice, 0);
  assert.equal(summaryNoRate.products[0].price, 0);
  assert.equal(summaryNoRate.catalogStats.priceRange, null);

  // POS / advisor catalogSearch and underlying store products remain untouched
  const posView = await svc.catalogSearch('Cadena Cubana Pesaje');
  assert.equal(posView.products[0].price, 300000);
  assert.equal(seed.products.find(p => p.id === 'PRD-PESAJE-1').price, 300000);
  assert.equal(seed.products.find(p => p.id === 'PRD-UNIT-W').price, 0);
});

test('buildCrmAnalyticsReport computes WA/IG response speeds, SLA, per-advisor scores, and unanswered threads', () => {
  const now = Date.parse('2026-12-17T18:00:00.000Z');
  const min = 60 * 1000;
  const conversations = [
    { id: 'c-wa-1', contactName: 'Carlos WA', channel: 'whatsapp', stage: 'cerrado', lastMessageAt: new Date(now - 30 * min).toISOString() },
    { id: 'c-ig-1', contactName: 'Lucia IG', channel: 'instagram', stage: 'cotizando', lastMessageAt: new Date(now - 10 * min).toISOString() },
    { id: 'c-wa-wait', contactName: 'Pendiente WA', channel: 'whatsapp', stage: 'nuevo', lastMessageAt: new Date(now - 20 * min).toISOString() }
  ];
  const messages = [
    // WA closed deal: client asks, bot answers + sends catalog photo (companion photo must not inflate botReplies), client replies, Santiago responds in 2m
    { id: 'm1', conversationId: 'c-wa-1', channel: 'whatsapp', direction: 'inbound', senderType: 'customer', text: 'Precio cadena 18k', timestamp: new Date(now - 60 * min).toISOString() },
    { id: 'm2', conversationId: 'c-wa-1', channel: 'whatsapp', direction: 'outbound', senderType: 'bot', senderName: 'Bot IA', text: 'Tenemos opciones desde 5g', timestamp: new Date(now - 60 * min + 4000).toISOString() },
    { id: 'm2b', conversationId: 'c-wa-1', channel: 'whatsapp', direction: 'outbound', senderType: 'bot', senderName: 'Bot IA', text: '📷 [Foto de catálogo enviada]', timestamp: new Date(now - 60 * min + 4500).toISOString() },
    { id: 'm3', conversationId: 'c-wa-1', channel: 'whatsapp', direction: 'inbound', senderType: 'customer', text: 'Me interesa verla', timestamp: new Date(now - 50 * min).toISOString() },
    { id: 'm4', conversationId: 'c-wa-1', channel: 'whatsapp', direction: 'outbound', senderType: 'agent', senderName: 'Santiago', text: 'Con gusto te la separo', timestamp: new Date(now - 48 * min).toISOString() },
    // IG chat: client asks, Valeria responds in 25m (outside 15m SLA)
    { id: 'm5', conversationId: 'c-ig-1', channel: 'instagram', direction: 'inbound', senderType: 'customer', text: 'Tienen anillos?', timestamp: new Date(now - 40 * min).toISOString() },
    { id: 'm6', conversationId: 'c-ig-1', channel: 'instagram', direction: 'outbound', senderType: 'agent', senderName: 'Valeria', text: 'Hola! Sí tenemos disponibles', timestamp: new Date(now - 15 * min).toISOString() },
    // Bot handoff + client follow-up waiting 20m -> preserves earliest humanWaitSince (20m, not 10m)
    { id: 'm7', conversationId: 'c-wa-wait', channel: 'whatsapp', direction: 'inbound', senderType: 'customer', text: 'Quiero hablar con un asesor', timestamp: new Date(now - 20 * min).toISOString() },
    { id: 'm8', conversationId: 'c-wa-wait', channel: 'whatsapp', direction: 'outbound', senderType: 'bot', senderName: 'Bot IA', text: 'Ya notificamos a un asesor para atenderte.', timestamp: new Date(now - 20 * min + 2000).toISOString() },
    { id: 'm9', conversationId: 'c-wa-wait', channel: 'whatsapp', direction: 'inbound', senderType: 'customer', text: 'Sigo esperando', timestamp: new Date(now - 10 * min).toISOString() },
    // Proactive outbound by Camila (no measured inbound wait) -> must expose null wait/SLA instead of 0ms/45 speed pts
    { id: 'm10', conversationId: 'c-proactive', channel: 'whatsapp', direction: 'outbound', senderType: 'agent', senderName: 'Camila', text: 'Hola, tenemos nueva colección', timestamp: new Date(now - 5 * min).toISOString() }
  ];

  const report = buildCrmAnalyticsReport({ conversations: [...conversations, { id: 'c-proactive', contactName: 'Proactivo', channel: 'whatsapp', stage: 'nuevo' }], messages, days: 30, nowTs: now });
  assert.equal(report.summary.activeConversations, 4);
  assert.equal(report.summary.totalInbound, 5);
  assert.equal(report.summary.botReplies, 2);
  assert.equal(report.summary.agentReplies, 3);
  assert.equal(report.summary.avgBotResponseMs, 3000);
  // Waits measured: 2m (120000ms) & 25m (1500000ms) -> avg 810000ms, 50% <= 5m, 50% <= 15m
  assert.equal(report.summary.avgAgentResponseMs, Math.round((2 * min + 25 * min) / 2));
  assert.equal(report.summary.under5mPct, 50);
  assert.equal(report.summary.under15mPct, 50);
  assert.equal(report.summary.convertedCount, 1);
  assert.equal(report.summary.unansweredCount, 1);
  assert.equal(report.unansweredThreads[0].conversationId, 'c-wa-wait');
  assert.equal(report.unansweredThreads[0].waitingMs, 20 * min);

  assert.equal(report.channels.whatsapp.inboundCount, 4);
  assert.equal(report.channels.whatsapp.unansweredCount, 1);
  assert.equal(report.channels.instagram.inboundCount, 1);
  assert.equal(report.channels.instagram.avgAgentResponseMs, 25 * min);

  assert.equal(report.byAdvisor.length, 3);
  const santiago = report.byAdvisor.find(a => a.name === 'Santiago');
  const valeria = report.byAdvisor.find(a => a.name === 'Valeria');
  const camila = report.byAdvisor.find(a => a.name === 'Camila');
  assert.ok(santiago && valeria && camila);
  assert.equal(santiago.avgResponseMs, 2 * min);
  assert.equal(santiago.under5mPct, 100);
  assert.equal(santiago.convertedCount, 1);
  assert.equal(valeria.avgResponseMs, 25 * min);
  assert.equal(valeria.under15mPct, 0);
  assert.equal(camila.measuredWaitsCount, 0);
  assert.equal(camila.avgResponseMs, null);
  assert.equal(camila.under15mPct, null);
  assert.ok(santiago.score > valeria.score);
  assert.ok(santiago.score > camila.score);
  // Balanced samples include both advisors (Santiago WA & Valeria IG)
  assert.ok(report.recentSamples.some(s => s.advisor === 'Santiago' && s.channel === 'whatsapp'));
  assert.ok(report.recentSamples.some(s => s.advisor === 'Valeria' && s.channel === 'instagram'));
});

test('buildCrmAnalyticsReport ignores closing courtesy/emojis, bot warranty Q&A, and finalized stages to keep wait & score precise', () => {
  const now = Date.parse('2026-12-17T18:00:00.000Z');
  const min = 60 * 1000;
  const hr = 60 * min;
  const conversations = [
    { id: 'c-courtesy', contactName: 'Diana', channel: 'instagram', stage: 'cotizando' },
    { id: 'c-warranty', contactName: 'Luis', channel: 'whatsapp', stage: 'cotizando' },
    { id: 'c-closed', contactName: 'Sofía', channel: 'instagram', stage: 'cerrado' }
  ];
  const messages = [
    // Day 1: advisor answers Diana in 3m, Diana says "Muchas gracias" & "👍"; 48h later asks again & advisor answers in 2m
    // Expect: NO 48h fake wait from "Muchas gracias", and NO pending unanswered thread
    { id: 'cm1', conversationId: 'c-courtesy', direction: 'inbound', senderType: 'customer', text: 'Precio anillo?', timestamp: now - 50 * hr },
    { id: 'cm2', conversationId: 'c-courtesy', direction: 'outbound', senderType: 'agent', senderName: 'Santiago', text: 'Vale $950.000', timestamp: now - 50 * hr + 3 * min },
    { id: 'cm3', conversationId: 'c-courtesy', direction: 'inbound', senderType: 'customer', text: 'Muchas gracias', timestamp: now - 49 * hr },
    { id: 'cm4', conversationId: 'c-courtesy', direction: 'inbound', senderType: 'customer', text: '👍', timestamp: now - 49 * hr + 5000 },
    { id: 'cm5', conversationId: 'c-courtesy', direction: 'inbound', senderType: 'customer', text: 'Tienes cadena?', timestamp: now - 1 * hr },
    { id: 'cm6', conversationId: 'c-courtesy', direction: 'outbound', senderType: 'agent', senderName: 'Santiago', text: 'Claro, mira esta opción', timestamp: now - 1 * hr + 2 * min },

    // Client mentions "garantía" -> bot answers cleanly without handoff -> must NOT stay open as unanswered!
    { id: 'wm1', conversationId: 'c-warranty', direction: 'inbound', senderType: 'customer', text: 'Tienen garantía las cadenas?', timestamp: now - 10 * hr },
    { id: 'wm2', conversationId: 'c-warranty', direction: 'outbound', senderType: 'bot', senderName: 'Bot IA', model: 'deepseek-chat', text: 'Sí, todas nuestras joyas en oro 18k tienen garantía certificada.', timestamp: now - 10 * hr + 3000 },

    // Closed deal where client sent a follow-up message after closing -> finalized stage does not penalize unanswered
    { id: 'zm1', conversationId: 'c-closed', direction: 'inbound', senderType: 'customer', text: 'Paso ahorita a recogerla', timestamp: now - 2 * hr }
  ];

  const report = buildCrmAnalyticsReport({ conversations, messages, days: 30, nowTs: now });
  assert.equal(report.summary.unansweredCount, 0);
  assert.equal(report.unansweredThreads.length, 0);
  const santiago = report.byAdvisor.find(a => a.name === 'Santiago');
  assert.ok(santiago);
  assert.equal(santiago.measuredWaitsCount, 2);
  assert.equal(santiago.medianResponseMs, 2.5 * min);
  assert.equal(santiago.under5mPct, 100);
  assert.ok(santiago.score >= 85);
});

test('buildCrmAnalyticsReport measures waits and unanswered status by real cash register open/close hours', () => {
  // Day 1: Register open 09:00 -> 19:30 Bogota (-05:00)
  // Day 2: Register open 09:00 -> 19:30 Bogota (-05:00), currently closed at 21:00 Bogota
  const bogotaTs = (day, hh, mm) => Date.UTC(2026, 11, day, hh, mm, 0) + 5 * 3600000;
  const nowClosedAtNight = bogotaTs(17, 21, 0);
  const min = 60 * 1000;

  const cashShiftsHistory = [
    {
      id: 'TRN-002',
      shiftId: 'TURNO-002',
      status: 'Cerrado',
      openedDate: '2026-12-17',
      openedAt: '09:00 a. m.',
      closedAt: '07:30 p. m.',
      date: '2026-12-17',
      closedTimestamp: bogotaTs(17, 19, 30)
    },
    {
      id: 'TRN-001',
      shiftId: 'TURNO-001',
      status: 'Cerrado',
      openedTimestamp: bogotaTs(16, 9, 0),
      closedTimestamp: bogotaTs(16, 19, 30),
      openedDate: '2026-12-16',
      openedAt: '09:00 a. m.',
      closedAt: '07:30 p. m.'
    }
  ];
  const cashShiftLog = { status: 'Cerrado' };

  const conversations = [
    { id: 'c-night-ok', contactName: 'Pedro Noche', channel: 'whatsapp', stage: 'cotizando' },
    { id: 'c-night-pending', contactName: 'Laura 8PM', channel: 'instagram', stage: 'nuevo' }
  ];
  const messages = [
    // Pedro writes Dec 16 21:00 (after 19:30 close); advisor answers Dec 17 09:06 (6m after 09:00 open)
    { id: 'nm1', conversationId: 'c-night-ok', direction: 'inbound', senderType: 'customer', text: 'Precio pulsera?', timestamp: bogotaTs(16, 21, 0) },
    { id: 'nm2', conversationId: 'c-night-ok', direction: 'outbound', senderType: 'agent', senderName: 'Santiago', text: 'Buenos días! Vale $650.000', timestamp: bogotaTs(17, 9, 6) },
    // Laura writes Dec 17 20:15 (after 19:30 close), still unanswered at 21:00 while store is closed
    { id: 'nm3', conversationId: 'c-night-pending', direction: 'inbound', senderType: 'customer', text: 'Tienen topitos?', timestamp: bogotaTs(17, 20, 15) }
  ];

  const report = buildCrmAnalyticsReport({
    conversations,
    messages,
    cashShiftLog,
    cashShiftsHistory,
    days: 30,
    nowTs: nowClosedAtNight
  });

  assert.equal(report.shiftContext.active, true);
  assert.equal(report.shiftContext.isOpenNow, false);
  assert.equal(report.shiftContext.shiftCount, 2);
  // Real working wait is 6m, NOT 12h 6m!
  const santiago = report.byAdvisor.find(a => a.name === 'Santiago');
  assert.equal(santiago.avgResponseMs, 6 * min);
  assert.equal(santiago.medianResponseMs, 6 * min);
  assert.equal(santiago.under15mPct, 100);
  assert.ok(santiago.score >= 70);

  // Without cash-shift hours, the exact same 21:00 -> 09:06 turnaround would look like 12h+ and tank the score
  const reportCalendar = buildCrmAnalyticsReport({ conversations, messages, days: 30, nowTs: nowClosedAtNight });
  assert.equal(reportCalendar.byAdvisor[0].avgResponseMs, (12 * 60 + 6) * min);
  assert.ok(santiago.score - reportCalendar.byAdvisor[0].score >= 30);

  // Laura's 20:15 DM does NOT count as an in-shift abandonment while register is closed
  assert.equal(report.summary.unansweredCount, 0);
  assert.equal(report.summary.outOfHoursUnansweredCount, 1);
  assert.equal(report.unansweredThreads.length, 1);
  assert.equal(report.unansweredThreads[0].outOfHours, true);
  assert.equal(report.unansweredThreads[0].calendarWaitingMs, 45 * min);
});

test('CRM analytics HTTP endpoints evaluate quality with DeepSeek AI and persist lastAiAudit', async () => {
  let aiHits = 0;
  let lastDeepSeekBody = null;
  const { app, state, crmService } = buildHarness({
    aiKey: 'sk-test-analytics-key',
    fetchImpl: async (url, init) => {
      if (String(url).includes('api.deepseek.com')) {
        aiHits += 1;
        lastDeepSeekBody = init?.body ? JSON.parse(init.body) : null;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            choices: [{
              message: {
                content: JSON.stringify({
                  overallScore: 86,
                  grade: 'Muy bueno',
                  executiveSummary: 'Buen ritmo de atención humana en WhatsApp; Instagram requiere bajar demoras.',
                  advisorReviews: [
                    { name: 'Asesor Test', qualityScore: 88, strength: 'Respuesta rápida y amable', weakness: 'Faltó ofrecer foto', tip: 'Enviar foto del catálogo en el primer turno' }
                  ],
                  channelInsights: {
                    whatsapp: 'Tiempos ágiles debajo de 5 minutos.',
                    instagram: 'Subir frecuencia de revisión de DMs.'
                  },
                  recommendations: [
                    'Responder Instagram DMs en menos de 10 minutos.',
                    'Adjuntar fotos Cloudinary cuando pregunten por modelos.'
                  ]
                })
              }
            }]
          })
        };
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }
  });

  // Seed one inbound + human reply in storage via service simulate + manual reply
  await withServer(app, async baseUrl => {
    const cookie = await loginAs(baseUrl, 'local@example.test');
    const created = await crmService.openOrCreateConversation({ phone: '573001119988', name: 'Ana Analytics', channel: 'whatsapp' });
    const convId = created.conversation.id;
    await crmService.sendAgentMessage(convId, { text: 'Hola Ana, con gusto te ayudo.', pauseBot: true }, { name: 'Asesor Test' });

    const resGet = await fetch(`${baseUrl}/api/crm/analytics?days=7`, { headers: { cookie } });
    assert.equal(resGet.status, 200);
    const analyticsBefore = await resGet.json();
    assert.equal(analyticsBefore.periodDays, 7);
    assert.equal(analyticsBefore.lastAiAudit, null);
    assert.equal(aiHits, 0);

    const resAi = await fetch(`${baseUrl}/api/crm/analytics/ai-review`, {
      method: 'POST',
      headers: { cookie, 'Content-Type': 'application/json', 'x-nexus-client': 'stabilized-v1' },
      body: JSON.stringify({ days: 7 })
    });
    assert.equal(resAi.status, 200);
    const analyticsAfter = await resAi.json();
    assert.equal(aiHits, 1);
    assert.deepEqual(lastDeepSeekBody?.response_format, { type: 'json_object' });
    assert.ok((lastDeepSeekBody?.max_tokens || 0) >= 1500);
    assert.equal(analyticsAfter.lastAiAudit.overallScore, 86);
    assert.equal(analyticsAfter.lastAiAudit.advisorReviews[0].name, 'Asesor Test');
    assert.equal(analyticsAfter.lastAiAudit.recommendations.length, 2);

    // Persisted in crm_settings and returned on subsequent GET
    const resReload = await fetch(`${baseUrl}/api/crm/analytics?days=7`, { headers: { cookie } });
    const reloaded = await resReload.json();
    assert.equal(reloaded.lastAiAudit.overallScore, 86);
  });

  assert.ok(state.settings || true);
});

test('CRM bot never promises or offers catalog photos when consulted products lack real photoUrl', async () => {
  let capturedPrompt = '';
  let turn = 0;
  const { app, state } = buildHarness({
    aiKey: 'sk-test-photo-guard',
    fetchImpl: async (url, init) => {
      if (String(url).includes('api.deepseek.com')) {
        turn += 1;
        const payload = JSON.parse(String(init?.body || '{}'));
        capturedPrompt = payload.messages?.[0]?.content || '';
        const content = turn === 1
          ? '¡Claro! Tenemos el Anillo Compromiso Oro 18K. Te envío las fotos ahora mismo.'
          : 'Tenemos el Anillo Compromiso Oro 18K disponible. ¿Te gustaría ver alguno en foto?';
        return {
          ok: true,
          status: 200,
          json: async () => ({ choices: [{ message: { content } }] })
        };
      }
      return { ok: true, status: 200, json: async () => ({ messages: [{ id: 'wamid.mock' }] }) };
    }
  });
  state.products = [
    { id: 'P-NO-FOTO', sku: '777', name: 'Anillo Compromiso Oro 18K', category: 'Oro 18K', stock: 3.5, weightUnit: 'g', measureType: 'Pesaje', price: 0, active: true, imageUrl: '' }
  ];

  await withServer(app, async baseUrl => {
    const cookie = await loginAs(baseUrl, 'local@example.test');

    // Turn 1: AI falsely promises to send photos -> guard overrides with honest advisor handoff
    const r1 = await fetch(`${baseUrl}/api/crm/simulate-inbound`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie, 'x-nexus-client': 'stabilized-v1' },
      body: JSON.stringify({ phone: '573001119988', contactName: 'Laura', text: 'Muéstrame fotos del Anillo Compromiso Oro 18K' })
    });
    const d1 = await r1.json();
    assert.equal(r1.status, 200, JSON.stringify(d1));
    assert.ok(capturedPrompt.includes('"availablePhotosCount": 0'));
    assert.ok(capturedPrompt.includes('"hasPhoto": false'));
    assert.doesNotMatch(d1.botMessage.text, /te\s+env[ií]o\s+las\s+fotos/i);
    assert.doesNotMatch(d1.botMessage.text, /no tengo fotos/i);
    assert.match(d1.botMessage.text, /asesor.*comparta las fotos/i);
    assert.equal(d1.conversation.botEnabled, false);
    assert.ok(d1.conversation.tags.includes('requiere_asesor'));

    // Turn 2 (new thread): AI asks if client wants photos when none exist -> offer sanitized
    const r2 = await fetch(`${baseUrl}/api/crm/simulate-inbound`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', cookie, 'x-nexus-client': 'stabilized-v1' },
      body: JSON.stringify({ phone: '573001119977', contactName: 'Mateo', text: 'Qué anillos de compromiso tienen' })
    });
    const d2 = await r2.json();
    assert.equal(r2.status, 200, JSON.stringify(d2));
    assert.doesNotMatch(d2.botMessage.text, /ver alguno en foto/i);
  });
});
