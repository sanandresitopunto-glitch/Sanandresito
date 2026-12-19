/* CRM & WhatsApp AI client module — Designed for zero learning curve */
(function () {
  'use strict';

  const STAGE_ORDER = ['nuevo', 'cotizando', 'separe', 'cerrado', 'perdido'];
  const STAGE_LABELS = {
    nuevo: '1. Nuevo',
    cotizando: '2. Cotizando',
    separe: '3. Plan Separe',
    cerrado: '4. Vendido',
    perdido: 'No concretado'
  };

  const state = {
    app: null,
    subTab: 'inbox',
    quickFilter: 'all',
    searchQuery: '',
    overview: null,
    selectedId: null,
    detail: null,
    catalogResults: [],
    catalogPickerOpen: false,
    catalogSearchTimer: null,
    catalogReqSeq: 0,
    threadSearchTimer: null,
    usedServerSearch: false,
    drawerOpen: typeof window !== 'undefined' ? window.innerWidth >= 1360 : true,
    mobileView: 'list',
    pollTimer: null,
    bgTimer: null,
    lastSignature: '',
    drafts: {},
    noteDrafts: {},
    pendingMedia: null,
    busy: { sending: false, simulating: false, drafting: false, savingSettings: false, creatingChat: false }
  };

  const esc = v => (state.app ? state.app.escapeHtml(String(v ?? '')) : String(v ?? ''));
  const fmtMoney = v => (state.app ? state.app.formatCurrency(Number(v) || 0) : `$ ${Math.round(Number(v) || 0)}`);

  function initials(name) {
    const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }

  function fmtTime(ts) {
    if (!ts) return '';
    try {
      return new Intl.DateTimeFormat('es-CO', { hour: '2-digit', minute: '2-digit' }).format(new Date(ts));
    } catch (_) {
      return '';
    }
  }

  function phoneTail(raw) {
    const digits = String(raw || '').replace(/\D+/g, '');
    if (!digits) return '';
    const norm = (digits.length === 10 && digits.startsWith('3')) ? `57${digits}` : digits;
    return norm.length >= 10 ? norm.slice(-10) : norm;
  }

  function syncNavBadge(unreadTotal) {
    if (typeof document === 'undefined') return;
    const badge = document.getElementById('crm-nav-unread-badge');
    if (!badge) return;
    const n = Math.max(0, Number(unreadTotal) || 0);
    badge.hidden = n <= 0;
    badge.textContent = String(n);
  }

  function snapshotSignature(overview, detail) {
    const convs = (overview?.conversations || []).map(c => `${c.id}:${c.lastMessageAt}:${c.unreadCount}:${c.stage}:${c.botEnabled}:${c.customerMatch?.id || ''}:${c.customerMatch?.creditBalance || 0}:${c.customerMatch?.activeCreditsCount || 0}:${c.customerMatch?.totalPurchasesCount || 0}:${(c.quotedItems || []).length}:${(c.tags || []).join(',')}`).join('|');
    const msgs = (detail?.messages || []).map(m => `${m.id}:${m.deliveryStatus}`).join('|');
    const cfg = overview?.settings ? `${overview.settings.updatedAt}:${overview.settings.botEnabled}:${overview.settings.sandboxMode}:${overview.settings.metaConfigured}` : '';
    return `${convs}#${msgs}#${cfg}`;
  }

  function canRecordCustomerAbono() {
    return Boolean(state.app && (state.app.isAdminUser?.() || state.app.canPerformAction?.('create', 'customer_payment')));
  }

  function isUserEditing() {
    const root = document.getElementById('crm-root');
    const active = document.activeElement;
    if (!root || !active || !root.contains(active)) return false;
    return /^(INPUT|TEXTAREA|SELECT)$/i.test(active.tagName);
  }

  async function api(url, options = {}) {
    const res = await fetch(url, {
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        'x-nexus-client': 'stabilized-v1',
        ...(options.headers || {})
      },
      ...options
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Error CRM (${res.status})`);
    return body;
  }

  function startPolling() {
    stopPolling();
    state.pollTimer = setInterval(() => {
      if (state.app?.currentParentView === 'crm' && document.visibilityState === 'visible') {
        refresh(true);
      }
    }, 5000);
  }

  function stopPolling() {
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function startBackgroundUnreadPolling() {
    if (state.bgTimer || typeof setInterval !== 'function') return;
    state.bgTimer = setInterval(async () => {
      const app = state.app;
      if (!app?.currentUser || !app.hasPermission?.('crm', null)) return;
      if (app.currentParentView === 'crm' || document.visibilityState !== 'visible') return;
      try {
        const overview = await api('/api/crm/overview');
        syncNavBadge(overview.metrics?.unreadTotal || 0);
      } catch (_) {}
    }, 15000);
  }

  function stopBackgroundUnreadPolling() {
    if (state.bgTimer) {
      clearInterval(state.bgTimer);
      state.bgTimer = null;
    }
  }

  function captureActiveDrafts() {
    if (!state.selectedId) return;
    const replyEl = document.getElementById('crm-reply-input');
    if (replyEl) state.drafts[state.selectedId] = replyEl.value;
    const notesEl = document.getElementById('crm-notes-input');
    if (notesEl) state.noteDrafts[state.selectedId] = notesEl.value;
  }

  async function refresh(silent = false) {
    if (!state.app?.currentUser) return;
    if (silent && state.busy.sending) return;
    try {
      const trimmedSearch = state.searchQuery.trim();
      const useServerQuery = Boolean(trimmedSearch && (state.overview?.hasMore || state.usedServerSearch));
      const overviewUrl = useServerQuery
        ? `/api/crm/overview?q=${encodeURIComponent(trimmedSearch)}`
        : '/api/crm/overview';
      const overview = await api(overviewUrl);
      state.usedServerSearch = useServerQuery;
      state.overview = overview;
      if (!state.selectedId && overview.conversations.length) {
        state.selectedId = overview.conversations[0].id;
      }
      let detail = null;
      if (state.selectedId) {
        try {
          detail = await api(`/api/crm/conversations/${encodeURIComponent(state.selectedId)}`);
          const targetConv = overview.conversations.find(c => c.id === state.selectedId);
          if (targetConv && targetConv.unreadCount > 0) {
            overview.metrics.unreadTotal = Math.max(0, (overview.metrics?.unreadTotal || 0) - targetConv.unreadCount);
            targetConv.unreadCount = 0;
          }
        } catch (_) {
          detail = null;
        }
      }
      syncNavBadge(overview.metrics?.unreadTotal || 0);
      state.detail = detail;
      const sig = snapshotSignature(overview, detail);
      if (silent && sig === state.lastSignature) return;
      if (silent && (state.subTab === 'settings' || state.catalogPickerOpen)) {
        state.lastSignature = sig;
        return;
      }
      state.lastSignature = sig;

      if (silent && isUserEditing() && state.subTab === 'inbox') {
        patchInboxLive(overview, detail);
        return;
      }
      captureActiveDrafts();
      render();
    } catch (err) {
      if (!silent) state.app?.showToast(err.message, 'warning');
    }
  }

  function patchInboxLive(overview, detail) {
    const listEl = document.getElementById('crm-thread-list');
    if (listEl) listEl.innerHTML = renderThreadItems(filteredConversations());
    const msgEl = document.getElementById('crm-messages-scroll');
    if (msgEl && detail?.messages) {
      const nearBottom = (msgEl.scrollHeight - msgEl.scrollTop - msgEl.clientHeight) < 80;
      msgEl.innerHTML = renderMessageRows(detail.messages);
      if (nearBottom) msgEl.scrollTop = msgEl.scrollHeight;
    }
    const custEl = document.getElementById('crm-customer-card');
    if (custEl && detail?.conversation) {
      custEl.innerHTML = renderCustomerCardInner(detail.conversation);
    }
  }

  function filteredConversations() {
    const list = state.overview?.conversations || [];
    const q = state.searchQuery.trim().toLowerCase();
    return list.filter(c => {
      if (state.quickFilter === 'unread' && !(Number(c.unreadCount) > 0)) return false;
      if (state.quickFilter === 'bot' && c.botEnabled === false) return false;
      if (q && ![c.contactName, c.phone, c.lastMessagePreview, c.customerMatch?.name].some(v => String(v || '').toLowerCase().includes(q))) {
        return false;
      }
      return true;
    });
  }

  function render() {
    const root = document.getElementById('crm-root');
    if (!root) return;
    const overview = state.overview;
    if (!overview) {
      root.innerHTML = '<div class="crm-empty">Cargando CRM & WhatsApp...</div>';
      return;
    }
    const m = overview.metrics || { total: 0, unreadTotal: 0, botActiveCount: 0, negotiatingCount: 0 };
    const settings = overview.settings || {};

    root.innerHTML = `
      <div class="crm-shell">
        <div class="crm-header-bar">
          <div class="crm-header-title">
            <h1>CRM & WhatsApp</h1>
            <span class="crm-status-chip">
              ${settings.metaConfigured ? '🟢 WhatsApp Meta activo' : '🧪 Modo pruebas local'}
              · ${m.unreadTotal > 0 ? `<strong>${m.unreadTotal} sin leer</strong>` : 'Al día'}
            </span>
          </div>
          <div class="crm-header-actions">
            <div class="crm-tabs" role="tablist">
              <button type="button" class="crm-tab-btn ${state.subTab === 'inbox' ? 'active' : ''}" onclick="NexusCrm.setSubTab('inbox')">💬 Chats (${m.total})</button>
              <button type="button" class="crm-tab-btn ${state.subTab === 'pipeline' ? 'active' : ''}" onclick="NexusCrm.setSubTab('pipeline')">📊 Embudo</button>
              <button type="button" class="crm-tab-btn ${state.subTab === 'settings' ? 'active' : ''}" onclick="NexusCrm.setSubTab('settings')">⚙️ Configurar</button>
            </div>
            ${settings.sandboxMode ? `<button type="button" class="btn btn-primary text-sm" onclick="NexusCrm.openSimulator()">📲 Probar mensaje</button>` : ''}
            <button type="button" class="btn btn-secondary text-sm" onclick="NexusCrm.refresh()" title="Actualizar mensajes">↻</button>
          </div>
        </div>

        ${state.subTab === 'inbox' ? renderInbox(overview) : state.subTab === 'pipeline' ? renderPipeline(overview) : renderSettings(settings)}
      </div>
    `;

    const msgBox = document.getElementById('crm-messages-scroll');
    if (msgBox) msgBox.scrollTop = msgBox.scrollHeight;
  }

  function renderThreadItems(items) {
    if (!items.length) {
      return '<div class="crm-empty">Sin chats con este filtro.<br><br>Usa <strong>+ Chat</strong> o <strong>📲 Probar mensaje</strong> para empezar.</div>';
    }
    const rowsHtml = items.map(c => {
      const needsAdvisor = (c.tags || []).includes('requiere_asesor');
      return `
      <button type="button" class="crm-thread-item ${c.id === state.selectedId ? 'active' : ''}" onclick="NexusCrm.selectConversation('${esc(c.id)}')">
        <span class="crm-avatar">${esc(initials(c.contactName || c.phone))}</span>
        <div class="crm-thread-body">
          <div class="crm-thread-top">
            <span class="crm-thread-name">${esc(c.contactName || c.phone)}</span>
            <span class="crm-thread-time">${esc(fmtTime(c.lastMessageAt))}</span>
          </div>
          <div class="crm-thread-preview">${esc(c.lastMessagePreview || 'Sin mensajes')}</div>
          <div class="crm-thread-bottom">
            <span style="display:inline-flex; gap:0.25rem; align-items:center; flex-wrap:wrap;">
              <span class="crm-badge stage-${esc(c.stage)}">${esc(STAGE_LABELS[c.stage] || c.stage)}</span>
              ${needsAdvisor ? '<span class="crm-badge alert-advisor">⚠️ Pide asesor</span>' : ''}
            </span>
            <span style="display:inline-flex; align-items:center; gap:0.3rem; font-size:0.74rem;">
              <span title="${c.botEnabled !== false ? 'Bot IA activo' : 'Atención manual'}">${c.botEnabled !== false ? '🤖' : '👤'}</span>
              ${c.unreadCount > 0 ? `<span class="crm-unread-dot">${c.unreadCount}</span>` : ''}
            </span>
          </div>
        </div>
      </button>`;
    }).join('');
    const footerHtml = (state.overview?.hasMore && !state.searchQuery.trim())
      ? `<div style="padding:0.55rem; text-align:center; font-size:0.73rem; color:var(--text-subtle);">Mostrando los ${items.length} chats más recientes de ${state.overview.metrics?.total || items.length}. Usa el buscador para consultar anteriores.</div>`
      : '';
    return rowsHtml + footerHtml;
  }

  function renderMessageMedia(m) {
    if (!m?.mediaId) return '';
    const url = `/api/crm/media/${encodeURIComponent(m.mediaId)}`;
    if (m.mediaType === 'image' || m.mediaType === 'sticker') {
      return `
        <div class="crm-media-wrap">
          <img src="${url}" alt="Imagen adjunta" title="Clic para ampliar" class="crm-msg-image ${m.mediaType === 'sticker' ? 'is-sticker' : ''}" loading="lazy"
            onclick="NexusCrm.openImagePreview(this.src)"
            onerror="this.style.display='none';this.nextElementSibling.hidden=false;">
          <div class="crm-media-fallback" hidden>⚠️ No se pudo cargar la imagen (archivo expirado o sin token).</div>
        </div>
      `;
    }
    if (m.mediaType === 'audio') {
      return `<div class="crm-media-wrap"><audio controls preload="metadata" src="${url}" style="max-width:250px;height:36px;"></audio></div>`;
    }
    if (m.mediaType === 'video') {
      return `<div class="crm-media-wrap"><video controls preload="metadata" src="${url}" class="crm-msg-video"></video></div>`;
    }
    if (m.mediaType === 'document') {
      const fname = m.mediaFilename || 'documento';
      return `<div class="crm-media-wrap"><a href="${url}" target="_blank" rel="noopener" download="${esc(fname)}" class="crm-doc-link">📄 Descargar ${esc(fname)}</a></div>`;
    }
    return `<div class="crm-media-wrap"><a href="${url}" target="_blank" rel="noopener" class="crm-doc-link">📎 Abrir archivo</a></div>`;
  }

  function renderMessageRows(messages) {
    if (!messages.length) return '<div class="crm-empty">Aún no hay mensajes en este chat.</div>';
    return messages.map(m => `
      <div class="crm-msg-row ${esc(m.direction)} ${m.senderType === 'bot' ? 'bot' : ''}">
        <div class="crm-msg-bubble">${renderMessageMedia(m)}${esc(m.text)}</div>
        <div class="crm-msg-meta">
          <span>${m.senderType === 'bot' ? '🤖 Bot IA' : m.direction === 'inbound' ? esc(m.senderName || 'Cliente') : `👤 ${esc(m.senderName || 'Tú')}`}</span>
          <span>· ${esc(fmtTime(m.timestamp))}</span>
          ${m.direction === 'outbound' ? `<span>· ${m.deliveryStatus === 'simulated' ? '🧪 Prueba' : m.deliveryStatus === 'failed' ? '⚠️ Error envío' : esc(m.deliveryStatus || 'enviado')}</span>` : ''}
        </div>
      </div>
    `).join('');
  }

  function renderInbox(overview) {
    const items = filteredConversations();
    const conv = state.detail?.conversation || null;
    const messages = state.detail?.messages || [];
    const unreadChats = (overview.conversations || []).filter(c => Number(c.unreadCount) > 0).length;
    const botChats = (overview.conversations || []).filter(c => c.botEnabled !== false).length;

    const mobileModeClass = state.mobileView === 'chat' && conv ? 'mobile-show-chat' : 'mobile-show-list';
    return `
      <div class="crm-workspace ${state.drawerOpen ? '' : 'drawer-closed'} ${mobileModeClass}">
        <div class="crm-panel crm-list-panel">
          <div class="crm-list-head">
            <div style="display:flex; gap:0.4rem;">
              <input type="text" class="form-input" style="flex:1;" placeholder="Buscar nombre o teléfono..." value="${esc(state.searchQuery)}" oninput="NexusCrm.setSearch(this.value)">
              <button type="button" class="btn btn-secondary text-xs" onclick="NexusCrm.openNewChatModal()" title="Iniciar chat con cliente">+ Chat</button>
            </div>
            <div class="crm-filter-row">
              <button type="button" class="crm-filter-btn ${state.quickFilter === 'all' ? 'active' : ''}" onclick="NexusCrm.setQuickFilter('all')">Todos (${overview.metrics?.total ?? overview.conversations.length})</button>
              <button type="button" class="crm-filter-btn ${state.quickFilter === 'unread' ? 'active' : ''}" onclick="NexusCrm.setQuickFilter('unread')">Sin leer (${unreadChats})</button>
              <button type="button" class="crm-filter-btn ${state.quickFilter === 'bot' ? 'active' : ''}" onclick="NexusCrm.setQuickFilter('bot')">🤖 Bot (${botChats})</button>
            </div>
          </div>
          <div class="crm-thread-list" id="crm-thread-list">
            ${renderThreadItems(items)}
          </div>
        </div>

        <div class="crm-panel crm-chat-panel">
          ${conv ? renderChatPane(conv, messages) : '<div class="crm-empty">Elige una conversación de la izquierda o pulsa <strong>+ Chat</strong> para iniciar una.</div>'}
        </div>

        <div class="crm-panel crm-context-panel">
          ${conv ? renderContextPane(conv) : '<div class="crm-empty">Selecciona un chat para ver los datos del cliente y cotizar al POS.</div>'}
        </div>
      </div>
    `;
  }

  function renderChatPane(conv, messages) {
    const quoteCount = (conv.quotedItems || []).length;
    const botOn = conv.botEnabled !== false;
    const needsAdvisor = (conv.tags || []).includes('requiere_asesor');
    const draft = state.drafts[conv.id] ?? '';
    const custHint = conv.customerMatch
      ? (conv.customerMatch.creditBalance > 0
        ? `✓ Cliente POS · ${conv.customerMatch.hasOverdue ? `⚠️ Mora (${conv.customerMatch.maxDaysOverdue}d): ` : (conv.customerMatch.separeCount > 0 ? '📦 Separe/Saldo: ' : '💳 Saldo: ')}${fmtMoney(conv.customerMatch.creditBalance)}`
        : '✓ Cliente POS · Al día')
      : 'Prospecto nuevo';

    return `
      <div class="crm-chat-head">
        <div class="crm-chat-contact">
          <button type="button" class="btn btn-secondary text-xs crm-mobile-back-btn" onclick="NexusCrm.backToThreadList()" title="Volver a chats">← Chats</button>
          <span class="crm-avatar">${esc(initials(conv.contactName || conv.phone))}</span>
          <div class="crm-chat-contact-meta">
            <div class="crm-chat-contact-name">${esc(conv.contactName)} ${needsAdvisor ? '<span class="crm-badge alert-advisor" style="margin-left:4px;">⚠️ Pide asesor</span>' : ''}</div>
            <div class="crm-chat-contact-sub">+${esc(conv.phone)} · ${esc(custHint)}</div>
          </div>
        </div>
        <div class="crm-chat-controls">
          <select class="form-select text-xs" style="width:auto; padding:0.35rem 0.55rem;" title="Etapa de la venta" onchange="NexusCrm.updateStage('${esc(conv.id)}', this.value)">
            ${STAGE_ORDER.map(k => `<option value="${k}" ${conv.stage === k ? 'selected' : ''}>${esc(STAGE_LABELS[k])}</option>`).join('')}
          </select>
          <button type="button" class="crm-bot-pill ${botOn ? 'is-on' : 'is-off'}" onclick="NexusCrm.toggleBot('${esc(conv.id)}', ${!botOn})" title="Clic para activar o pausar respuestas automáticas del Bot IA">
            ${botOn ? '🤖 Bot activo · Pausar' : '👤 Manual · Activar Bot'}
          </button>
          <button type="button" class="btn btn-secondary text-xs" onclick="NexusCrm.toggleDrawer()" title="Ver cliente y cotización POS">
            🛒 Ficha & POS${quoteCount > 0 ? ` (${quoteCount})` : ''}
          </button>
        </div>
      </div>

      <div class="crm-messages" id="crm-messages-scroll">
        ${renderMessageRows(messages)}
      </div>

      <div class="crm-composer">
        <div class="crm-quick-chips">
          <button type="button" class="crm-chip" onclick="NexusCrm.pickMedia()">📷 Foto / PDF</button>
          <button type="button" class="crm-chip" onclick="NexusCrm.toggleCatalogPicker()">💎 Enviar joya / precio</button>
          <button type="button" class="crm-chip" id="crm-draft-btn" ${state.busy.drafting ? 'disabled' : ''} onclick="NexusCrm.suggestDraft('${esc(conv.id)}')">${state.busy.drafting ? '⏳ Redactando...' : '✨ Redactar con IA'}</button>
          <button type="button" class="crm-chip" onclick="NexusCrm.insertQuickText('separe')">💳 Info Plan Separe</button>
          <button type="button" class="crm-chip" onclick="NexusCrm.insertQuickText('ubicacion')">📍 Dirección tienda</button>
        </div>
        <input type="file" id="crm-media-file" accept="image/jpeg,image/png,image/webp,application/pdf" hidden onchange="NexusCrm.handleMediaPicked(this)">
        ${state.catalogPickerOpen ? renderCatalogPicker(conv.id) : ''}
        ${state.pendingMedia ? `
          <div class="crm-pending-media">
            ${state.pendingMedia.previewUrl ? `<img src="${state.pendingMedia.previewUrl}" alt="Adjunto" class="crm-pending-thumb">` : `<span class="crm-pending-pdf">📄 PDF</span>`}
            <div class="crm-pending-info">
              <strong>${esc(state.pendingMedia.filename)}</strong>
              <small>${esc(state.pendingMedia.sizeLabel)} · Listo para enviar (escribe un texto opcional abajo)</small>
            </div>
            <button type="button" class="btn btn-secondary text-xs" onclick="NexusCrm.clearPendingMedia()">✕ Quitar</button>
          </div>
        ` : ''}
        <div class="crm-composer-row">
          <textarea id="crm-reply-input" class="form-input" placeholder="${state.pendingMedia ? 'Escribe un comentario opcional para la foto/PDF... (Enter para enviar)' : 'Escribe tu mensaje o pega una imagen (Ctrl+V)... (Enter para enviar)'}" oninput="NexusCrm.saveLocalDraft('${esc(conv.id)}', this.value)" onpaste="NexusCrm.handlePaste(event)" onkeydown="if(event.key==='Enter' && !event.shiftKey){ event.preventDefault(); NexusCrm.sendMessage('${esc(conv.id)}'); }">${esc(draft)}</textarea>
          <button type="button" id="crm-send-btn" class="btn btn-primary" ${state.busy.sending ? 'disabled' : ''} onclick="NexusCrm.sendMessage('${esc(conv.id)}')">${state.busy.sending ? 'Enviando...' : 'Enviar ➤'}</button>
        </div>
      </div>
    `;
  }

  function renderCatalogItemsHtml(convId) {
    if (!(state.catalogResults || []).length) {
      return '<small style="color:var(--text-muted);">Sin resultados en inventario activo.</small>';
    }
    return (state.catalogResults || []).map(p => {
      const qtyLabel = p.stockSummary || (p.inventoryMode === 'chainLot'
        ? `${p.stockUnits} u. (${p.stock} g)`
        : p.isUnitWithWeight
          ? `${p.stock} u. (${p.pieceWeight} g/u)`
          : `${p.stock} ${p.weightUnit}`);
      const refPrice = Number(p.suggestedUnitPrice ?? p.price) || 0;
      const priceHint = p.price > 0
        ? fmtMoney(p.price)
        : (refPrice > 0 ? `Cotiz. día: ${fmtMoney(refPrice)}/g` : 'Precio variable');
      const stockBadge = p.stock <= 0 ? ' · <span style="color:#ef4444;">Agotado</span>' : '';
      return `
      <div class="crm-quote-item" style="background:var(--bg-surface);">
        <div style="min-width:0;">
          <strong>${esc(p.name)}</strong> <small style="color:var(--text-muted);">[${esc(p.sku)}]</small><br>
          <small style="color:var(--text-muted);">Disp: ${esc(qtyLabel)} · ${priceHint}${stockBadge}</small>
        </div>
        <div style="display:flex; gap:0.3rem; flex-shrink:0;">
          <button type="button" class="btn btn-secondary text-xs" onclick="NexusCrm.insertProductQuote('${esc(p.id)}')">Enviar texto</button>
          <button type="button" class="btn btn-primary text-xs" ${p.stock <= 0 ? 'disabled' : ''} onclick="NexusCrm.addProductToQuote('${esc(convId)}', '${esc(p.id)}')">+ Al POS</button>
        </div>
      </div>`;
    }).join('');
  }

  function renderCatalogPicker(convId) {
    return `
      <div class="crm-catalog-popover">
        <div style="display:flex; gap:0.4rem; align-items:center;">
          <input type="text" id="crm-catalog-q" class="form-input text-xs" placeholder="Escribe nombre o código SKU de la joya..." oninput="NexusCrm.searchCatalog(this.value)">
          <button type="button" class="btn btn-secondary text-xs" onclick="NexusCrm.toggleCatalogPicker(false)">Cerrar</button>
        </div>
        <div id="crm-catalog-results" style="max-height:145px; overflow-y:auto; display:flex; flex-direction:column; gap:0.35rem;">
          ${renderCatalogItemsHtml(convId)}
        </div>
      </div>
    `;
  }

  function renderCustomerCreditRow(credit, custId, canAbono) {
    const isSepare = credit.operationType === 'Plan Separe';
    let dueText = '';
    let dueClass = 'is-ok';
    if (credit.dueStatus === 'overdue') {
      dueText = `Vencido ${credit.daysOverdue}d`;
      dueClass = 'is-overdue';
    } else if (credit.dueStatus === 'near_due') {
      dueText = credit.daysUntilDue === 0 ? 'Vence hoy' : `Vence en ${credit.daysUntilDue}d`;
      dueClass = 'is-near';
    } else if (credit.dueDate) {
      dueText = `Vence ${credit.dueDate}`;
    }
    const pct = Math.max(0, Math.min(100, Number(credit.amortizedPct) || 0));
    const footLeft = credit.lastAbonoAmount > 0 && credit.lastAbonoDate
      ? `Últ. abono: ${esc(credit.lastAbonoDate)}`
      : `Total: ${fmtMoney(credit.totalGranted)}`;

    return `
      <div class="crm-credit-item ${credit.dueStatus === 'overdue' ? 'is-overdue' : ''}">
        <div class="crm-credit-top">
          <strong>${isSepare ? '📦 Plan Separe' : '💳 Crédito'}</strong>
          ${dueText ? `<span class="crm-due-pill ${dueClass}">${esc(dueText)}</span>` : ''}
        </div>
        ${credit.itemsSummary ? `<div class="crm-credit-joya">💍 ${esc(credit.itemsSummary)}</div>` : ''}
        <div class="crm-credit-bar">
          <div class="crm-credit-bar-fill ${isSepare ? '' : 'is-credit'}" style="width:${pct}%;"></div>
        </div>
        <div class="crm-credit-amounts">
          <span>Abonado: <strong>${fmtMoney(credit.paidAmount)}</strong> (${pct}%)</span>
          <span>Resta: <strong style="color:${credit.dueStatus === 'overdue' ? '#ef4444' : '#f59e0b'};">${fmtMoney(credit.currentBalance)}</strong></span>
        </div>
        <div class="crm-credit-foot">
          <span>${footLeft}</span>
          ${canAbono ? `<button type="button" class="btn btn-primary text-xs" style="padding:2px 8px;" onclick="NexusCrm.openCreditAbono('${esc(credit.id)}', '${esc(custId)}')">💳 Abonar</button>` : ''}
        </div>
      </div>
    `;
  }

  function renderCustomerCardInner(conv) {
    const cust = conv.customerMatch;
    if (!cust) {
      return `
        <div class="crm-box-header">
          <span class="crm-box-title">1. Cliente</span>
          <span class="crm-badge stage-nuevo">Nuevo</span>
        </div>
        <div style="font-size:0.79rem; color:var(--text-muted);">Aún no está en tu directorio de clientes.</div>
        <button type="button" class="btn btn-secondary text-xs" onclick="NexusCrm.createCustomerFromLead('${esc(conv.id)}')">➕ Guardar como Cliente</button>
      `;
    }

    const canAbono = canRecordCustomerAbono();
    const activeCredits = Array.isArray(cust.activeCredits) ? cust.activeCredits : [];
    const recentOrders = Array.isArray(cust.recentOrders) ? cust.recentOrders.slice(0, 3) : [];
    const balColor = cust.hasOverdue ? '#ef4444' : (cust.creditBalance > 0 ? '#f59e0b' : '#10b981');
    const balSub = cust.creditBalance > 0
      ? `${activeCredits.length || cust.activeCreditsCount || 1} obligación(es) activa(s)`
      : 'Sin pendientes';
    const secondKpi = cust.creditLimit > 0
      ? { label: 'Cupo disponible', val: fmtMoney(cust.availableCredit), sub: `de ${fmtMoney(cust.creditLimit)}` }
      : { label: 'Compras POS', val: String(cust.totalPurchasesCount || 0), sub: fmtMoney(cust.totalPurchasedAmount || 0) };

    let statusBadge = '<span class="crm-badge stage-cerrado">Vinculado</span>';
    if (cust.hasOverdue) {
      statusBadge = `<span class="crm-badge alert-advisor">⚠️ Mora ${cust.maxDaysOverdue}d</span>`;
    } else if ((cust.separeCount || 0) > 0) {
      statusBadge = `<span class="crm-badge stage-separe">📦 Separe (${cust.separeCount})</span>`;
    }

    return `
      <div class="crm-box-header">
        <span class="crm-box-title">1. Cliente</span>
        ${statusBadge}
      </div>
      <div style="font-weight:700; font-size:0.92rem;">${esc(cust.name)}</div>
      <div style="font-size:0.78rem; color:var(--text-muted);">${esc(cust.docType)}: ${esc(cust.document || 'N/A')} · ${esc(cust.phone || '—')}</div>
      <div class="crm-cust-kpis">
        <div class="crm-cust-kpi">
          <div class="crm-cust-kpi-label">Saldo / Separe</div>
          <div class="crm-cust-kpi-val" style="color:${balColor};">${cust.creditBalance > 0 ? fmtMoney(cust.creditBalance) : 'Al día ($ 0)'}</div>
          <div class="crm-cust-kpi-sub">${esc(balSub)}</div>
        </div>
        <div class="crm-cust-kpi">
          <div class="crm-cust-kpi-label">${esc(secondKpi.label)}</div>
          <div class="crm-cust-kpi-val">${esc(secondKpi.val)}</div>
          <div class="crm-cust-kpi-sub">${esc(secondKpi.sub)}</div>
        </div>
      </div>
      ${cust.creditLimit > 0 && cust.totalPurchasesCount > 0 ? `
        <div style="font-size:0.74rem; color:var(--text-muted);">🛍️ Compras históricas: <strong>${cust.totalPurchasesCount}</strong> · ${fmtMoney(cust.totalPurchasedAmount)}</div>
      ` : ''}
      ${activeCredits.length ? `
        <div class="crm-credit-list">
          ${activeCredits.map(c => renderCustomerCreditRow(c, cust.id, canAbono)).join('')}
        </div>
      ` : (cust.creditBalance > 0 && canAbono ? `
        <button type="button" class="btn btn-primary text-xs" onclick="NexusCrm.openCreditAbono('', '${esc(cust.id)}')">💳 Registrar Abono</button>
      ` : '')}
      ${recentOrders.length ? `
        <div class="crm-recent-orders">
          <div class="crm-recent-orders-title">Últimas compras POS</div>
          ${recentOrders.map(o => `
            <div class="crm-recent-order-row">
              <div style="min-width:0; flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;" title="${esc(o.itemsSummary || o.paymentMethod || 'Venta POS')}">
                <span style="color:var(--text-muted);">${esc(o.date || '')}</span> · ${esc(o.itemsSummary || o.paymentMethod || 'Venta POS')}
              </div>
              <strong style="white-space:nowrap;">${fmtMoney(o.total)}</strong>
            </div>
          `).join('')}
        </div>
      ` : ''}
    `;
  }

  function renderContextPane(conv) {
    const quoted = Array.isArray(conv.quotedItems) ? conv.quotedItems : [];
    const quoteTotal = quoted.reduce((sum, item) => sum + (Number(item.qty) || 1) * (Number(item.unitPrice) || 0), 0);
    const notesVal = state.noteDrafts[conv.id] ?? (conv.notes || '');

    return `
      <div class="crm-context-head">
        <strong style="font-size:0.9rem;">Ficha & Paso a Venta</strong>
        <button type="button" class="btn btn-secondary text-xs" style="padding:2px 8px;" onclick="NexusCrm.toggleDrawer(false)" title="Ocultar panel">✕</button>
      </div>
      <div class="crm-context-body">
        <div class="crm-box" id="crm-customer-card">
          ${renderCustomerCardInner(conv)}
        </div>

        <div class="crm-box">
          <div class="crm-box-header">
            <span class="crm-box-title">2. Cotización para POS</span>
            <button type="button" class="btn btn-secondary text-xs" style="padding:2px 8px;" onclick="NexusCrm.openQuotePicker()">+ Añadir joya</button>
          </div>
          ${quoted.length ? quoted.map((item, idx) => `
            <div class="crm-quote-item">
              <div style="min-width:0; flex:1;">
                <div style="font-weight:700; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${esc(item.name)}</div>
                <div style="display:flex; align-items:center; gap:0.3rem; margin-top:3px; flex-wrap:wrap;">
                  <input type="number" step="any" min="0.000001" class="form-input text-xs" style="width:60px; padding:2px 5px;" title="Cantidad / gramos" value="${esc(item.qty)}" onchange="NexusCrm.updateQuotedItem('${esc(conv.id)}', ${idx}, 'qty', this.value)">
                  <small style="color:var(--text-muted);">${esc(item.weightUnit || 'g')} × $</small>
                  <input type="number" step="100" min="0" class="form-input text-xs" style="width:82px; padding:2px 5px;" title="Precio unitario / por gramo" value="${esc(item.unitPrice)}" onchange="NexusCrm.updateQuotedItem('${esc(conv.id)}', ${idx}, 'price', this.value)">
                </div>
              </div>
              <button type="button" class="btn btn-secondary text-xs" style="padding:2px 6px;" onclick="NexusCrm.removeQuotedItem('${esc(conv.id)}', ${idx})">×</button>
            </div>
          `).join('') : '<div style="font-size:0.78rem; color:var(--text-muted);">Añade joyas aquí para mandarlas directo a caja sin volver a buscarlas.</div>'}
          ${quoted.length ? `
            <div style="display:flex; justify-content:space-between; font-size:0.86rem; font-weight:800; padding-top:4px;">
              <span>Estimado:</span><span>${fmtMoney(quoteTotal)}</span>
            </div>
            <button type="button" class="btn btn-primary" style="width:100%;" onclick="NexusCrm.sendQuoteToPos('${esc(conv.id)}')">🛒 Pasar al POS</button>
          ` : ''}
        </div>

        <div class="crm-box">
          <div class="crm-box-header">
            <span class="crm-box-title">3. Nota rápida</span>
          </div>
          <textarea id="crm-notes-input" class="form-input text-xs" rows="2" placeholder="Ej. Busca cadena de 5g, pasa el sábado..." oninput="NexusCrm.saveLocalNote('${esc(conv.id)}', this.value)">${esc(notesVal)}</textarea>
          <button type="button" class="btn btn-secondary text-xs" onclick="NexusCrm.saveNotes('${esc(conv.id)}')">Guardar nota</button>
        </div>
      </div>
    `;
  }

  function renderPipeline(overview) {
    const m = overview.metrics || { total: 0, unreadTotal: 0, botActiveCount: 0, negotiatingCount: 0 };
    const columns = ['nuevo', 'cotizando', 'separe', 'cerrado'];
    return `
      <div class="crm-kpi-strip">
        <div class="crm-kpi-card"><div class="crm-kpi-label">Total Chats</div><div class="crm-kpi-value">${m.total}</div></div>
        <div class="crm-kpi-card"><div class="crm-kpi-label">Sin Leer</div><div class="crm-kpi-value">${m.unreadTotal}</div></div>
        <div class="crm-kpi-card"><div class="crm-kpi-label">En Negociación</div><div class="crm-kpi-value">${m.negotiatingCount}</div></div>
        <div class="crm-kpi-card"><div class="crm-kpi-label">Bot IA Activo</div><div class="crm-kpi-value">${m.botActiveCount}</div></div>
      </div>
      <div class="crm-pipeline-board">
        ${columns.map((stage, colIdx) => {
          const cards = (overview.conversations || []).filter(c => c.stage === stage);
          const prevStage = colIdx > 0 ? columns[colIdx - 1] : null;
          const nextStage = colIdx < columns.length - 1 ? columns[colIdx + 1] : null;
          return `
            <div class="crm-pipeline-col">
              <div style="display:flex; justify-content:space-between; align-items:center;">
                <span class="crm-badge stage-${stage}">${esc(STAGE_LABELS[stage])}</span>
                <strong>${cards.length}</strong>
              </div>
              ${cards.map(c => `
                <div class="crm-pipeline-card">
                  <div style="font-weight:700; font-size:0.88rem;">${esc(c.contactName)}</div>
                  <div style="font-size:0.74rem; color:var(--text-muted);">+${esc(c.phone)}</div>
                  <div style="font-size:0.78rem; color:var(--text-muted);">${esc(c.lastMessagePreview || '')}</div>
                  <div style="display:flex; gap:0.3rem; margin-top:0.25rem;">
                    ${prevStage ? `<button type="button" class="btn btn-secondary text-xs" style="padding:3px 8px;" title="Mover atrás" onclick="NexusCrm.updateStage('${esc(c.id)}', '${prevStage}')">←</button>` : ''}
                    <button type="button" class="btn btn-primary text-xs" style="flex:1;" onclick="NexusCrm.openFromPipeline('${esc(c.id)}')">Abrir chat</button>
                    ${nextStage ? `<button type="button" class="btn btn-secondary text-xs" style="padding:3px 8px;" title="Avanzar etapa" onclick="NexusCrm.updateStage('${esc(c.id)}', '${nextStage}')">→</button>` : ''}
                  </div>
                </div>
              `).join('') || '<div class="crm-empty" style="padding:1rem 0;">Sin clientes en esta etapa</div>'}
            </div>
          `;
        }).join('')}
      </div>
    `;
  }

  function renderSettings(settings) {
    const webhookUrl = `${window.location.origin}/api/crm/whatsapp-webhook`;
    return `
      <form onsubmit="event.preventDefault(); NexusCrm.saveSettings();" class="crm-settings-grid">
        <div class="card" style="display:grid; gap:0.8rem; align-content:start;">
          <h3 style="margin:0;">1. Conectar WhatsApp (Meta Cloud API)</h3>
          <p style="margin:0; font-size:0.82rem; color:var(--text-muted);">
            <strong>Paso 1:</strong> Pega esta URL en Meta Developers → WhatsApp → Configuración:<br>
            <code style="display:inline-block; margin-top:4px; user-select:all; padding:4px 8px; border-radius:6px; background:var(--bg-surface-hover);">${esc(webhookUrl)}</code>
          </p>
          <div>
            <label class="form-label"><strong>Paso 2:</strong> Phone Number ID</label>
            <input type="text" id="crm-cfg-phone-id" class="form-input" value="${esc(settings.phoneNumberId || '')}" placeholder="ej. 123456789012345">
          </div>
          <div>
            <label class="form-label">Token Permanente de Meta ${settings.hasAccessToken ? `(${esc(settings.accessTokenPreview)})` : ''}</label>
            <input type="password" id="crm-cfg-token" class="form-input" placeholder="${settings.hasAccessToken ? 'Dejar vacío para conservar el actual' : 'EAA...'}">
          </div>
          <div>
            <label class="form-label">Verify Token del Webhook ${settings.hasVerifyToken ? `(${esc(settings.verifyTokenPreview)})` : ''}</label>
            <input type="text" id="crm-cfg-verify" class="form-input" placeholder="${settings.hasVerifyToken ? 'Dejar vacío para conservar el actual' : 'charles-joyas-verify'}">
          </div>
          <details>
            <summary style="cursor:pointer; font-size:0.82rem; font-weight:700; color:var(--text-muted);">Opciones avanzadas (App Secret / WABA ID)</summary>
            <div style="display:grid; gap:0.65rem; margin-top:0.65rem;">
              <div>
                <label class="form-label">WhatsApp Business Account ID</label>
                <input type="text" id="crm-cfg-waba-id" class="form-input" value="${esc(settings.wabaId || '')}" placeholder="Opcional">
              </div>
              <div>
                <label class="form-label">App Secret de Meta (seguridad SHA256)</label>
                <input type="password" id="crm-cfg-secret" class="form-input" placeholder="${settings.hasAppSecret ? 'Configurado (vacío para conservar)' : 'Opcional'}">
              </div>
            </div>
          </details>
        </div>

        <div class="card" style="display:grid; gap:0.8rem; align-content:start;">
          <h3 style="margin:0;">2. Comportamiento del Bot IA</h3>
          <label style="display:flex; align-items:center; gap:0.45rem; font-weight:700; font-size:0.86rem;">
            <input type="checkbox" id="crm-cfg-bot-enabled" ${settings.botEnabled ? 'checked' : ''}> Responder automáticamente con Bot IA al recibir un mensaje nuevo
          </label>
          <label style="display:flex; align-items:center; gap:0.45rem; font-weight:700; font-size:0.86rem;">
            <input type="checkbox" id="crm-cfg-sandbox" ${settings.sandboxMode ? 'checked' : ''}> Activar botón "📲 Probar mensaje" (simulador local)
          </label>
          <div>
            <label class="form-label">Nombre del Asistente</label>
            <input type="text" id="crm-cfg-bot-name" class="form-input" value="${esc(settings.botName || '')}">
          </div>
          <div>
            <label class="form-label">Saludo inicial</label>
            <input type="text" id="crm-cfg-bot-greeting" class="form-input" value="${esc(settings.botGreeting || '')}">
          </div>
          <div>
            <label class="form-label">Instrucciones para vender (tono, horarios, garantías)</label>
            <textarea id="crm-cfg-bot-instructions" class="form-input" rows="3">${esc(settings.botInstructions || '')}</textarea>
          </div>
          <div>
            <button type="submit" class="btn btn-primary" ${state.busy.savingSettings ? 'disabled' : ''} style="width:100%;">${state.busy.savingSettings ? 'Guardando...' : '💾 Guardar configuración'}</button>
          </div>
        </div>
      </form>
    `;
  }

  async function initFeatureGate() {
    try {
      const res = await fetch('/api/health', { cache: 'no-store' });
      const health = await res.json();
      if (res.ok && health.features?.crm === false) {
        document.querySelectorAll('.sidebar .nav-item').forEach(el => {
          if ((el.getAttribute('onclick') || '').includes("switchView('crm')")) {
            el.style.display = 'none';
          }
        });
      }
    } catch (_) {}
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initFeatureGate, { once: true });
    else initFeatureGate();
  }

  window.NexusCrm = {
    onShow(app) {
      state.app = app;
      if (typeof document !== 'undefined') document.body?.classList?.add('crm-view-active');
      refresh();
      startPolling();
      startBackgroundUnreadPolling();
    },
    onHide() {
      captureActiveDrafts();
      if (typeof document !== 'undefined') document.body?.classList?.remove('crm-view-active');
      stopPolling();
    },
    async syncSession(app) {
      state.app = app;
      if (!app?.currentUser || !app.hasPermission?.('crm', null)) {
        stopBackgroundUnreadPolling();
        syncNavBadge(0);
        return;
      }
      startBackgroundUnreadPolling();
      try {
        const overview = await api('/api/crm/overview');
        state.overview = overview;
        syncNavBadge(overview.metrics?.unreadTotal || 0);
      } catch (_) {}
    },
    reset() {
      stopPolling();
      stopBackgroundUnreadPolling();
      if (state.catalogSearchTimer) {
        clearTimeout(state.catalogSearchTimer);
        state.catalogSearchTimer = null;
      }
      if (state.threadSearchTimer) {
        clearTimeout(state.threadSearchTimer);
        state.threadSearchTimer = null;
      }
      state.usedServerSearch = false;
      state.overview = null;
      state.detail = null;
      state.selectedId = null;
      state.drafts = {};
      state.noteDrafts = {};
      state.catalogResults = [];
      state.catalogPickerOpen = false;
      state.lastSignature = '';
      state.subTab = 'inbox';
      state.busy = { sending: false, simulating: false, drafting: false, savingSettings: false, creatingChat: false };
      syncNavBadge(0);
      if (typeof document !== 'undefined') {
        document.body?.classList?.remove('crm-view-active');
        const root = document.getElementById('crm-root');
        if (root) root.innerHTML = '';
      }
    },
    hasUnsavedWork() {
      if (state.pendingMedia || state.busy.sending || state.busy.simulating || state.busy.savingSettings || state.busy.creatingChat) return true;
      return Boolean(state.selectedId && String(state.drafts[state.selectedId] || '').trim());
    },
    onCustomerSaved() {
      if (state.app?.currentParentView === 'crm') refresh(true);
    },
    async openForCustomer(customerId) {
      if (!customerId) return;
      try {
        const res = await api('/api/crm/conversations', {
          method: 'POST',
          body: JSON.stringify({ customerId })
        });
        if (res.conversation?.id) {
          state.selectedId = res.conversation.id;
          state.subTab = 'inbox';
          state.mobileView = 'chat';
          if (typeof window !== 'undefined' && window.innerWidth <= 960) state.drawerOpen = false;
        }
        await refresh();
      } catch (err) {
        state.app?.showToast(err.message, 'warning');
      }
    },
    async onPosSaleCompleted({ convId, customerPhone, payMethod } = {}) {
      const app = state.app || (typeof window !== 'undefined' ? window.app : null);
      if (!app?.currentUser || !app.hasPermission?.('crm', null)) return;
      try {
        let targetId = convId;
        if (!targetId && customerPhone) {
          const tail = phoneTail(customerPhone);
          const overview = state.overview || await api('/api/crm/overview');
          const match = (overview.conversations || []).find(c => phoneTail(c.phone) === tail);
          if (match) targetId = match.id;
        }
        if (!targetId) return;
        const nextStage = payMethod === 'separe' ? 'separe' : 'cerrado';
        await api(`/api/crm/conversations/${encodeURIComponent(targetId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ stage: nextStage, quotedItems: [] })
        });
        if (app.currentParentView === 'crm') await refresh(true);
      } catch (_) {}
    },
    refresh,
    saveLocalDraft(id, value) {
      state.drafts[id] = value;
    },
    saveLocalNote(id, value) {
      state.noteDrafts[id] = value;
    },
    setSubTab(tab) {
      captureActiveDrafts();
      state.subTab = tab;
      render();
    },
    setQuickFilter(filter) {
      state.quickFilter = filter;
      render();
    },
    setSearch(q) {
      state.searchQuery = q;
      const listEl = document.getElementById('crm-thread-list');
      if (listEl) listEl.innerHTML = renderThreadItems(filteredConversations());
      else render();
      if (state.overview?.hasMore || state.usedServerSearch) {
        if (state.threadSearchTimer) clearTimeout(state.threadSearchTimer);
        state.threadSearchTimer = setTimeout(() => { refresh(true); }, 250);
      }
    },
    toggleDrawer(force) {
      captureActiveDrafts();
      state.drawerOpen = force !== undefined ? force : !state.drawerOpen;
      render();
    },
    async openQuotePicker() {
      if (typeof window !== 'undefined' && window.innerWidth < 1360) state.drawerOpen = false;
      await this.toggleCatalogPicker(true);
    },
    async selectConversation(id) {
      captureActiveDrafts();
      state.selectedId = id;
      state.catalogPickerOpen = false;
      state.pendingMedia = null;
      state.mobileView = 'chat';
      if (typeof window !== 'undefined' && window.innerWidth <= 960) state.drawerOpen = false;
      await refresh();
    },
    backToThreadList() {
      captureActiveDrafts();
      state.mobileView = 'list';
      state.drawerOpen = false;
      render();
    },
    openFromPipeline(id) {
      state.selectedId = id;
      state.subTab = 'inbox';
      state.mobileView = 'chat';
      if (typeof window !== 'undefined' && window.innerWidth <= 960) state.drawerOpen = false;
      refresh();
    },
    async updateStage(id, stage) {
      try {
        await api(`/api/crm/conversations/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ stage })
        });
        await refresh();
        state.app?.showToast(`Movido a ${STAGE_LABELS[stage] || stage}`, 'success');
      } catch (err) {
        state.app?.showToast(err.message, 'danger');
      }
    },
    async toggleBot(id, nextState) {
      try {
        await api(`/api/crm/conversations/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          body: JSON.stringify({ botEnabled: Boolean(nextState) })
        });
        await refresh();
      } catch (err) {
        state.app?.showToast(err.message, 'danger');
      }
    },
    async sendMessage(id) {
      if (state.busy.sending) return;
      const input = document.getElementById('crm-reply-input');
      const text = input?.value?.trim() || '';
      const media = state.pendingMedia;
      if (!text && !media) return;
      state.busy.sending = true;
      const btn = document.getElementById('crm-send-btn');
      if (btn) { btn.disabled = true; btn.textContent = media ? 'Subiendo...' : 'Enviando...'; }
      try {
        if (media) {
          await api(`/api/crm/conversations/${encodeURIComponent(id)}/media`, {
            method: 'POST',
            body: JSON.stringify({
              dataBase64: media.dataBase64,
              mimeType: media.mimeType,
              filename: media.filename,
              caption: text,
              pauseBot: true
            })
          });
          state.pendingMedia = null;
        } else {
          await api(`/api/crm/conversations/${encodeURIComponent(id)}/messages`, {
            method: 'POST',
            body: JSON.stringify({ text, pauseBot: true })
          });
        }
        delete state.drafts[id];
        if (input) input.value = '';
        await refresh();
      } catch (err) {
        state.app?.showToast(err.message, 'danger');
      } finally {
        state.busy.sending = false;
        const nextBtn = document.getElementById('crm-send-btn');
        if (nextBtn) { nextBtn.disabled = false; nextBtn.textContent = 'Enviar ➤'; }
      }
    },
    pickMedia() {
      document.getElementById('crm-media-file')?.click();
    },
    clearPendingMedia() {
      state.pendingMedia = null;
      render();
    },
    async handleMediaPicked(inputEl) {
      const file = inputEl?.files?.[0];
      if (inputEl) inputEl.value = '';
      if (file) await this.stageMediaFile(file);
    },
    async handlePaste(event) {
      const items = Array.from(event?.clipboardData?.items || []);
      const imgItem = items.find(it => it.kind === 'file' && String(it.type || '').startsWith('image/'));
      if (!imgItem) return;
      event.preventDefault();
      const file = imgItem.getAsFile();
      if (file) await this.stageMediaFile(file);
    },
    async stageMediaFile(file) {
      try {
        const mime = String(file.type || '').toLowerCase();
        const isPdf = mime === 'application/pdf';
        const isImg = /^image\/(jpeg|jpg|png|webp|gif)$/.test(mime);
        if (!isPdf && !isImg) {
          state.app?.showToast('Solo se admiten imágenes (JPG, PNG, WEBP) o PDF.', 'warning');
          return;
        }
        const readAsDataUrl = f => new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ''));
          reader.onerror = () => reject(new Error('No se pudo leer el archivo.'));
          reader.readAsDataURL(f);
        });
        let dataUrl = await readAsDataUrl(file);
        let finalMime = mime === 'image/jpg' ? 'image/jpeg' : mime;
        let finalName = file.name || (isPdf ? 'documento.pdf' : 'imagen.jpg');
        if (isImg && (file.size > 1400 * 1024 || mime === 'image/gif')) {
          dataUrl = await new Promise((resolve, reject) => {
            const img = new Image();
            img.onload = () => {
              const maxSide = 1400;
              const scale = Math.min(1, maxSide / Math.max(img.width || 1, img.height || 1));
              const w = Math.max(1, Math.round(img.width * scale));
              const h = Math.max(1, Math.round(img.height * scale));
              const canvas = document.createElement('canvas');
              canvas.width = w;
              canvas.height = h;
              canvas.getContext('2d').drawImage(img, 0, 0, w, h);
              resolve(canvas.toDataURL('image/jpeg', 0.82));
            };
            img.onerror = () => reject(new Error('No se pudo procesar la imagen.'));
            img.src = dataUrl;
          });
          finalMime = 'image/jpeg';
          finalName = finalName.replace(/\.[^.]+$/, '') + '.jpg';
        }
        if (dataUrl.length > 4.2 * 1024 * 1024) {
          state.app?.showToast('El archivo es demasiado pesado (máx. 3 MB).', 'warning');
          return;
        }
        const approxBytes = Math.round((dataUrl.length * 3) / 4);
        state.pendingMedia = {
          dataBase64: dataUrl,
          mimeType: finalMime,
          filename: finalName,
          previewUrl: isImg ? dataUrl : null,
          sizeLabel: approxBytes >= 1024 * 1024 ? `${(approxBytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(approxBytes / 1024))} KB`
        };
        render();
        document.getElementById('crm-reply-input')?.focus();
      } catch (err) {
        state.app?.showToast(err.message || 'Error cargando archivo.', 'danger');
      }
    },
    async suggestDraft(id) {
      if (state.busy.drafting) return;
      const input = document.getElementById('crm-reply-input');
      state.busy.drafting = true;
      const btn = document.getElementById('crm-draft-btn');
      if (btn) { btn.disabled = true; btn.textContent = '⏳ Redactando...'; }
      try {
        const res = await api(`/api/crm/conversations/${encodeURIComponent(id)}/ai-draft`, {
          method: 'POST',
          body: JSON.stringify({ instruction: input?.value?.trim() || '' })
        });
        state.drafts[id] = res.draft || '';
        const liveInput = document.getElementById('crm-reply-input');
        if (liveInput) {
          liveInput.value = res.draft || '';
          liveInput.focus();
        }
        state.app?.showToast(
          res.fallbackReason ? 'Sugerencia generada con catálogo local.' : `Sugerencia lista (${res.model}).`,
          'info'
        );
      } catch (err) {
        state.app?.showToast(err.message, 'danger');
      } finally {
        state.busy.drafting = false;
        const nextBtn = document.getElementById('crm-draft-btn');
        if (nextBtn) { nextBtn.disabled = false; nextBtn.textContent = '✨ Redactar con IA'; }
      }
    },
    insertQuickText(kind) {
      const input = document.getElementById('crm-reply-input');
      if (!input) return;
      const store = state.app?.data?.store || {};
      const addr = [store.address, store.addressExtra].filter(Boolean).join(' · ') || 'nuestra sede principal';
      const templates = {
        separe: '¡Claro! Manejamos Plan Separe: puedes apartar tu pieza con un abono inicial y pagar el saldo por cuotas.',
        ubicacion: `Estamos ubicados en ${addr}${store.phone ? ` (Tel: ${store.phone})` : ''}. ¡Te esperamos!`
      };
      const text = templates[kind] || '';
      if (text) {
        input.value = input.value ? `${input.value}\n${text}` : text;
        if (state.selectedId) state.drafts[state.selectedId] = input.value;
        input.focus();
      }
    },
    async toggleCatalogPicker(force) {
      captureActiveDrafts();
      state.catalogPickerOpen = force !== undefined ? force : !state.catalogPickerOpen;
      if (state.catalogPickerOpen) {
        try {
          const res = await api('/api/crm/catalog?q=');
          state.catalogResults = res.products || [];
        } catch (err) {
          state.app?.showToast(err.message, 'warning');
        }
      }
      render();
      if (state.catalogPickerOpen) {
        document.getElementById('crm-catalog-q')?.focus();
      }
    },
    searchCatalog(q) {
      if (state.catalogSearchTimer) clearTimeout(state.catalogSearchTimer);
      const seq = ++state.catalogReqSeq;
      state.catalogSearchTimer = setTimeout(async () => {
        try {
          const res = await api(`/api/crm/catalog?q=${encodeURIComponent(q || '')}`);
          if (seq !== state.catalogReqSeq) return;
          state.catalogResults = res.products || [];
          const resultsEl = document.getElementById('crm-catalog-results');
          if (resultsEl) {
            resultsEl.innerHTML = renderCatalogItemsHtml(state.selectedId);
          } else {
            render();
          }
        } catch (err) {
          if (seq === state.catalogReqSeq) state.app?.showToast(err.message, 'warning');
        }
      }, 180);
    },
    insertProductQuote(productId) {
      const p = state.catalogResults.find(item => item.id === productId);
      if (!p) return;
      const qtyLabel = p.stockSummary || (p.inventoryMode === 'chainLot'
        ? `${p.stockUnits} cadenas (${p.stock} g)`
        : p.isUnitWithWeight
          ? `${p.stock} u. (${p.pieceWeight} g/u)`
          : `${p.stock} ${p.weightUnit}`);
      const refPrice = Number(p.suggestedUnitPrice ?? p.price) || 0;
      const priceLabel = p.price > 0 ? ` · ${fmtMoney(p.price)}` : (refPrice > 0 ? ` · Ref: ${fmtMoney(refPrice)}/g` : '');
      const line = `${p.name} — Disponible: ${qtyLabel}${priceLabel}`;
      const prev = state.selectedId ? (state.drafts[state.selectedId] || '') : '';
      const nextVal = prev ? `${prev}\n${line}` : line;
      if (state.selectedId) state.drafts[state.selectedId] = nextVal;
      state.catalogPickerOpen = false;
      render();
      const input = document.getElementById('crm-reply-input');
      if (input) {
        input.value = nextVal;
        input.focus();
      }
    },
    async addProductToQuote(convId, productId) {
      const p = state.catalogResults.find(item => item.id === productId);
      const conv = state.detail?.conversation;
      if (!p || !conv) return;
      if (p.stock <= 0) {
        state.app?.showToast('Producto agotado.', 'warning');
        return;
      }
      const qty = p.measureType === 'Pesaje'
        ? Math.min(Number(p.stock) || 1, 1)
        : (p.isUnitWithWeight ? p.pieceWeight : 1);
      const unitPrice = Number(p.suggestedUnitPrice ?? p.price) || 0;
      const nextItems = [...(conv.quotedItems || []), {
        productId: p.id,
        sku: p.sku,
        name: p.name,
        qty,
        unitPrice,
        unitCount: p.inventoryMode === 'chainLot' ? 1 : null,
        measureType: p.measureType,
        weightUnit: p.isUnitWithWeight ? 'g' : p.weightUnit
      }];
      try {
        await api(`/api/crm/conversations/${encodeURIComponent(convId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ quotedItems: nextItems, stage: conv.stage === 'nuevo' ? 'cotizando' : conv.stage })
        });
        state.catalogPickerOpen = false;
        state.drawerOpen = true;
        await refresh();
        state.app?.showToast(`"${p.name}" añadido a la cotización POS.`, 'success');
      } catch (err) {
        state.app?.showToast(err.message, 'danger');
      }
    },
    async updateQuotedItem(convId, index, field, rawValue) {
      const conv = state.detail?.conversation;
      const val = Number(rawValue);
      const isPrice = field === 'price';
      if (!conv || !Number.isFinite(val) || (isPrice ? val < 0 : val <= 0)) {
        state.app?.showToast(isPrice ? 'Ingresa un precio válido.' : 'Ingresa una cantidad mayor a 0.', 'warning');
        render();
        return;
      }
      const nextItems = (conv.quotedItems || []).map((item, idx) => idx === index
        ? { ...item, [isPrice ? 'unitPrice' : 'qty']: val }
        : item);
      try {
        await api(`/api/crm/conversations/${encodeURIComponent(convId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ quotedItems: nextItems })
        });
        await refresh();
      } catch (err) {
        state.app?.showToast(err.message, 'danger');
      }
    },
    async removeQuotedItem(convId, index) {
      const conv = state.detail?.conversation;
      if (!conv) return;
      const nextItems = (conv.quotedItems || []).filter((_item, idx) => idx !== index);
      await api(`/api/crm/conversations/${encodeURIComponent(convId)}`, {
        method: 'PATCH',
        body: JSON.stringify({ quotedItems: nextItems })
      });
      await refresh();
    },
    sendQuoteToPos(convId) {
      const app = state.app;
      const conv = state.detail?.conversation;
      if (!app || !conv) return;
      if (!app.hasPermission('pos', null)) {
        app.showToast('Tu rol no tiene acceso al Punto de Venta (POS).', 'warning');
        return;
      }
      const items = conv.quotedItems || [];
      if (!items.length) return;
      if (app.cart.length > 0 && typeof confirm === 'function') {
        if (confirm('Ya hay productos en el carrito POS. ¿Deseas vaciar el carrito actual y cargar solo esta cotización?')) {
          app.cart = [];
        }
      }
      app._activeCrmQuoteConvId = convId;
      app.pendingPosCustomerName = conv.customerMatch?.name || null;
      app.switchView('pos');
      let added = 0;
      let needsManualPrice = null;
      for (const item of items) {
        const product = app.data.products.find(p => p.id === item.productId);
        if (!product) continue;
        const unitPrice = Number(item.unitPrice) || 0;
        if (unitPrice <= 0 && !(Number(product.price) > 0)) {
          needsManualPrice = product.id;
          continue;
        }
        const ok = app.addToCart(
          product.id,
          item.qty,
          unitPrice > 0 ? unitPrice : null,
          NexusSafety.isChainLot(product) ? (item.unitCount || 1) : null
        );
        if (ok) added++;
      }
      if (needsManualPrice) {
        app.openAddToCartModal(needsManualPrice);
        return;
      }
      if (added > 0) {
        app.showToast(`Se cargaron ${added} ítem(s) al carrito POS${app.pendingPosCustomerName ? ` para ${app.pendingPosCustomerName}` : ''}.`, 'success');
      }
    },
    createCustomerFromLead(convId) {
      const app = state.app;
      const conv = state.detail?.conversation;
      if (!app || !conv) return;
      app.openCustomerModal();
      const nameEl = document.getElementById('cust-name-input');
      const phoneEl = document.getElementById('cust-phone-input');
      if (nameEl && conv.contactName && !conv.contactName.startsWith('+')) nameEl.value = conv.contactName;
      if (phoneEl) phoneEl.value = conv.phone || '';
      app.showToast(`Completa el documento y guarda al cliente (${conv.phone}).`, 'info');
    },
    openCreditAbono(creditId, customerId) {
      const app = state.app;
      if (!app) return;
      const existsInApp = creditId && Array.isArray(app.data?.customerCredits) && app.data.customerCredits.some(c => c.id === creditId);
      if (existsInApp) {
        app.openAbonoModal('customer', creditId);
      } else {
        app.openAbonoModalByEntity('customer', customerId);
      }
    },
    async onCustomerAbonoRecorded() {
      await refresh(false);
    },
    async saveNotes(convId) {
      const notes = document.getElementById('crm-notes-input')?.value || '';
      try {
        await api(`/api/crm/conversations/${encodeURIComponent(convId)}`, {
          method: 'PATCH',
          body: JSON.stringify({ notes })
        });
        delete state.noteDrafts[convId];
        state.app?.showToast('Nota guardada.', 'success');
      } catch (err) {
        state.app?.showToast(err.message, 'danger');
      }
    },
    openNewChatModal() {
      const customers = (state.app?.data?.customers || []).filter(c => c.phone && String(c.phone).replace(/\D/g, '').length >= 7);
      let modal = document.getElementById('crm-new-chat-modal');
      if (!modal) {
        modal = document.createElement('div');
        modal.id = 'crm-new-chat-modal';
        modal.className = 'modal-backdrop';
        modal.innerHTML = `
          <div class="modal-card" style="max-width:460px;">
            <div class="modal-header">
              <h3>💬 Iniciar nuevo chat</h3>
              <button type="button" class="modal-close-btn" onclick="app.closeModal('crm-new-chat-modal')">×</button>
            </div>
            <form onsubmit="event.preventDefault(); NexusCrm.submitNewChat();">
              <div class="modal-body" style="display:grid; gap:0.75rem;">
                <div>
                  <label class="form-label">Cliente registrado (opcional)</label>
                  <select id="crm-new-chat-cust" class="form-select" onchange="NexusCrm.fillNewChatCustomer(this.value)"></select>
                </div>
                <div>
                  <label class="form-label">Teléfono WhatsApp *</label>
                  <input type="text" id="crm-new-chat-phone" class="form-input" placeholder="ej. 573001234567" required>
                </div>
                <div>
                  <label class="form-label">Nombre de contacto</label>
                  <input type="text" id="crm-new-chat-name" class="form-input" placeholder="Nombre del cliente">
                </div>
              </div>
              <div class="modal-footer">
                <button type="button" class="btn btn-secondary" onclick="app.closeModal('crm-new-chat-modal')">Cancelar</button>
                <button type="submit" id="crm-new-chat-submit" class="btn btn-primary">Abrir chat</button>
              </div>
            </form>
          </div>
        `;
        document.body.appendChild(modal);
      }
      const select = document.getElementById('crm-new-chat-cust');
      if (select) {
        select.innerHTML = '<option value="">-- Escribir número manualmente --</option>' + customers.map(c =>
          `<option value="${esc(c.id)}">${esc(c.name)} (${esc(c.phone)})</option>`
        ).join('');
      }
      const phoneEl = document.getElementById('crm-new-chat-phone');
      const nameEl = document.getElementById('crm-new-chat-name');
      if (phoneEl) phoneEl.value = '';
      if (nameEl) nameEl.value = '';
      state.app?.openModal('crm-new-chat-modal');
    },
    fillNewChatCustomer(customerId) {
      const cust = (state.app?.data?.customers || []).find(c => c.id === customerId);
      const phoneEl = document.getElementById('crm-new-chat-phone');
      const nameEl = document.getElementById('crm-new-chat-name');
      if (cust) {
        if (phoneEl) phoneEl.value = cust.phone || '';
        if (nameEl) nameEl.value = cust.name || '';
      }
    },
    async submitNewChat() {
      if (state.busy.creatingChat) return;
      const customerId = document.getElementById('crm-new-chat-cust')?.value || '';
      const phone = document.getElementById('crm-new-chat-phone')?.value || '';
      const contactName = document.getElementById('crm-new-chat-name')?.value || '';
      state.busy.creatingChat = true;
      const btn = document.getElementById('crm-new-chat-submit');
      if (btn) { btn.disabled = true; btn.textContent = 'Abriendo...'; }
      try {
        const res = await api('/api/crm/conversations', {
          method: 'POST',
          body: JSON.stringify({ customerId, phone, contactName })
        });
        state.app?.closeModal('crm-new-chat-modal');
        if (res.conversation?.id) state.selectedId = res.conversation.id;
        state.subTab = 'inbox';
        await refresh();
      } catch (err) {
        state.app?.showToast(err.message, 'danger');
      } finally {
        state.busy.creatingChat = false;
        if (btn) { btn.disabled = false; btn.textContent = 'Abrir chat'; }
      }
    },
    openSimulator() {
      let modal = document.getElementById('crm-simulator-modal');
      if (!modal) {
        modal = document.createElement('div');
        modal.id = 'crm-simulator-modal';
        modal.className = 'modal-backdrop';
        modal.innerHTML = `
          <div class="modal-card" style="max-width:460px;">
            <div class="modal-header">
              <h3>📲 Simular mensaje de cliente</h3>
              <button type="button" class="modal-close-btn" onclick="app.closeModal('crm-simulator-modal')">×</button>
            </div>
            <form onsubmit="event.preventDefault(); NexusCrm.submitSimulator();">
              <div class="modal-body" style="display:grid; gap:0.75rem;">
                <div>
                  <label class="form-label">WhatsApp del cliente</label>
                  <input type="text" id="crm-sim-phone" class="form-input" value="573001112233" required>
                </div>
                <div>
                  <label class="form-label">Nombre</label>
                  <input type="text" id="crm-sim-name" class="form-input" value="Laura Gómez" required>
                </div>
                <div>
                  <label class="form-label">Mensaje</label>
                  <textarea id="crm-sim-text" class="form-input" rows="3" placeholder="Ej. Hola, ¿tienen cadena oro 18k y a cómo el gramo?" required></textarea>
                </div>
              </div>
              <div class="modal-footer">
                <button type="button" class="btn btn-secondary" onclick="app.closeModal('crm-simulator-modal')">Cancelar</button>
                <button type="submit" id="crm-sim-submit" class="btn btn-primary">Enviar prueba</button>
              </div>
            </form>
          </div>
        `;
        document.body.appendChild(modal);
      }
      state.app?.openModal('crm-simulator-modal');
    },
    async submitSimulator() {
      if (state.busy.simulating) return;
      const phone = document.getElementById('crm-sim-phone')?.value || '';
      const contactName = document.getElementById('crm-sim-name')?.value || '';
      const text = document.getElementById('crm-sim-text')?.value || '';
      state.busy.simulating = true;
      const btn = document.getElementById('crm-sim-submit');
      if (btn) { btn.disabled = true; btn.textContent = 'Procesando IA...'; }
      try {
        const res = await api('/api/crm/simulate-inbound', {
          method: 'POST',
          body: JSON.stringify({ phone, contactName, text })
        });
        state.app?.closeModal('crm-simulator-modal');
        if (res.conversation?.id) state.selectedId = res.conversation.id;
        state.subTab = 'inbox';
        await refresh();
        state.app?.showToast(res.botMessage ? 'Mensaje recibido y respondido por Bot IA.' : 'Mensaje recibido.', 'success');
      } catch (err) {
        state.app?.showToast(err.message, 'danger');
      } finally {
        state.busy.simulating = false;
        if (btn) { btn.disabled = false; btn.textContent = 'Enviar prueba'; }
      }
    },
    async saveSettings() {
      if (state.busy.savingSettings) return;
      state.busy.savingSettings = true;
      render();
      try {
        await api('/api/crm/settings', {
          method: 'POST',
          body: JSON.stringify({
            botEnabled: document.getElementById('crm-cfg-bot-enabled')?.checked,
            sandboxMode: document.getElementById('crm-cfg-sandbox')?.checked,
            phoneNumberId: document.getElementById('crm-cfg-phone-id')?.value,
            wabaId: document.getElementById('crm-cfg-waba-id')?.value,
            accessToken: document.getElementById('crm-cfg-token')?.value,
            verifyToken: document.getElementById('crm-cfg-verify')?.value,
            appSecret: document.getElementById('crm-cfg-secret')?.value,
            botName: document.getElementById('crm-cfg-bot-name')?.value,
            botGreeting: document.getElementById('crm-cfg-bot-greeting')?.value,
            botInstructions: document.getElementById('crm-cfg-bot-instructions')?.value
          })
        });
        state.busy.savingSettings = false;
        await refresh();
        state.app?.showToast('Configuración guardada.', 'success');
      } catch (err) {
        state.busy.savingSettings = false;
        render();
        state.app?.showToast(err.message, 'danger');
      }
    },
    openImagePreview(src) {
      if (!src || typeof document === 'undefined') return;
      let box = document.getElementById('crm-image-lightbox');
      if (!box) {
        box = document.createElement('div');
        box.id = 'crm-image-lightbox';
        box.className = 'crm-lightbox-backdrop';
        box.innerHTML = `
          <div class="crm-lightbox-card" onclick="event.stopPropagation()">
            <div class="crm-lightbox-bar">
              <a id="crm-lightbox-download" href="#" download="imagen-whatsapp" target="_blank" rel="noopener" class="btn btn-secondary text-xs">⬇ Descargar</a>
              <button type="button" class="btn btn-primary text-xs" onclick="document.getElementById('crm-image-lightbox').style.display='none'">Cerrar ✕</button>
            </div>
            <img id="crm-lightbox-img" src="" alt="Vista previa" class="crm-lightbox-img" />
          </div>
        `;
        box.addEventListener('click', () => { box.style.display = 'none'; });
        document.addEventListener('keydown', (ev) => {
          if (ev.key === 'Escape' && box.style.display === 'flex') box.style.display = 'none';
        });
        document.body.appendChild(box);
      }
      const img = document.getElementById('crm-lightbox-img');
      const dl = document.getElementById('crm-lightbox-download');
      if (img) img.src = src;
      if (dl) dl.href = src;
      box.style.display = 'flex';
    }
  };
})();
