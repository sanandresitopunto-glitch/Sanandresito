/* Enabled by default via server feature flag. All receipts use the ordinary purchase order form. */
(function () {
  'use strict';
  let enabled = false;
  let selectedCategory = 'all';

  function resolveCategory(app, product) {
    const cat = typeof NexusSafety !== 'undefined' && typeof NexusSafety.categoryFor === 'function'
      ? NexusSafety.categoryFor(product, app?.data?.categories || [])
      : null;
    return {
      id: cat?.id || product?.category || 'general',
      name: cat?.name || product?.categoryName || product?.category || 'General'
    };
  }

  window.NexusChainLots = {
    get enabled() { return enabled; },
    open(app) {
      if (!enabled || !app.currentUser) return;
      let modal = document.getElementById('chain-lots-modal');
      if (!modal) {
        modal = document.createElement('div'); modal.id = 'chain-lots-modal'; modal.className = 'modal-backdrop';
        modal.innerHTML = '<div class="modal-card" style="width:min(980px,95vw);max-width:980px;max-height:90vh;overflow:auto"><div id="chain-lots-content" style="padding:1.5rem"></div></div>';
        document.body.appendChild(modal);
      }
      const canBuy = app.canPerformAction('create','purchase');
      const canSell = app.hasPermission('pos',null);
      const esc = value => app.escapeHtml(value);
      const lots = (app.data.products || []).filter(p => NexusSafety.isChainLot(p) && !NexusSafety.isArchivedProduct(p) && !(p.status === 'inactive' && Number(p.stock || 0) === 0 && Number(p.stockUnits || 0) === 0));
      const catOptionsMap = new Map();
      for (const p of lots) {
        const c = resolveCategory(app, p);
        if (!catOptionsMap.has(c.id)) catOptionsMap.set(c.id, c.name);
      }
      if (selectedCategory !== 'all' && !catOptionsMap.has(selectedCategory)) {
        selectedCategory = 'all';
      }

      const renderTable = () => {
        const filtered = selectedCategory === 'all'
          ? lots
          : lots.filter(p => resolveCategory(app, p).id === selectedCategory);
        const tbody = document.getElementById('chain-lots-tbody');
        if (!tbody) return;
        tbody.innerHTML = filtered.map(p => {
          const cat = resolveCategory(app, p);
          return `<tr><td>${esc(p.lotCode)}<br><small>${esc(p.sku)}</small></td><td>${esc(p.name)}</td><td>${esc(cat.name)}</td><td>${p.stockUnits}</td><td>${esc(p.stock)} g</td>${canBuy?`<td>${app.formatCurrency(p.cost)}</td>`:''}<td>${canSell&&p.stock>0&&p.status!=='inactive'?`<button type="button" class="btn btn-primary" data-lot-id="${esc(p.id)}">Vender</button>`:''}</td></tr>`;
        }).join('') || `<tr><td colspan="${canBuy ? 7 : 6}">Aún no hay lotes${selectedCategory === 'all' ? '' : ' en esta categoría'}.</td></tr>`;
        tbody.querySelectorAll('[data-lot-id]').forEach(button => {
          button.onclick = () => {
            app.closeModal(modal.id);
            app.switchView('pos');
            app.openAddToCartModal(button.dataset.lotId);
          };
        });
      };

      document.getElementById('chain-lots-content').innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:1rem"><h2>Lotes de inventario</h2><button type="button" class="btn btn-secondary" id="chain-lots-close">Cerrar</button></div>
        <p>Los lotes funcionan para cualquier joya o categoría por pesaje (cadenas, anillos, esmeraldas, pulseras, etc.). Cada venta descuenta piezas completas y su peso real.</p>
        <div style="display:flex;justify-content:space-between;align-items:center;gap:0.75rem;flex-wrap:wrap;margin-top:0.5rem">
          ${canBuy?'<button type="button" class="btn btn-primary" id="chain-lots-new-order">+ Nueva Orden de Compra por Lote</button>':'<div></div>'}
          <div style="display:flex;align-items:center;gap:0.5rem">
            <label for="chain-lots-cat-filter" style="font-size:0.82rem;font-weight:700;">Categoría:</label>
            <select id="chain-lots-cat-filter" class="form-control" style="width:auto;min-width:190px;">
              <option value="all">Todas las categorías (${lots.length})</option>
              ${[...catOptionsMap.entries()].map(([id, name]) => `<option value="${esc(id)}" ${selectedCategory === id ? 'selected' : ''}>${esc(name)}</option>`).join('')}
            </select>
          </div>
        </div>
        <div style="overflow:auto;margin-top:1rem"><table class="data-table" style="width:100%"><thead><tr><th>Lote / código</th><th>Referencia</th><th>Categoría</th><th>Piezas</th><th>Gramos</th>${canBuy?'<th>Costo/g</th>':''}<th></th></tr></thead><tbody id="chain-lots-tbody"></tbody></table></div>`;
      renderTable();

      const filterEl = document.getElementById('chain-lots-cat-filter');
      if (filterEl) {
        filterEl.onchange = () => {
          selectedCategory = filterEl.value || 'all';
          renderTable();
        };
      }
      document.getElementById('chain-lots-close').onclick = () => app.closeModal(modal.id);
      const newOrder = document.getElementById('chain-lots-new-order');
      if (newOrder) newOrder.onclick = () => { app.closeModal(modal.id); app.openPurchaseModal('chainLot'); };
      app.openModal(modal.id);
    }
  };
  async function init(){
    try{
      const res=await fetch('/api/health',{cache:'no-store'}),health=await res.json();
      enabled=res.ok&&health.features?.chainLots===true;
      const button=document.getElementById('chain-lots-open');if(button)button.hidden=!enabled;
      const option=document.getElementById('po-chain-lot-option');if(option){option.hidden=!enabled;option.disabled=!enabled;}
    }catch(_){}
  }
  if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',init);else init();
})();
