(function(){
"use strict";

/* ============ CONFIG / CLIENTE SUPABASE ============
   window.DARVIK_CONFIG vem de js/config.js (URL e chave publica "anon" do
   Supabase, ambas seguras para ficar visiveis no codigo publicado). O script
   do CDN do Supabase (carregado antes deste arquivo, em index.html) cria
   window.supabase. */
var supabaseClient = window.supabase.createClient(window.DARVIK_CONFIG.SUPABASE_URL, window.DARVIK_CONFIG.SUPABASE_ANON_KEY);
// Registrado já aqui (não só dentro de boot()) para não perder o evento:
// o Supabase processa o link de "Esqueceu a senha?" assim que a página
// carrega, antes mesmo do DOMContentLoaded rodar boot().
supabaseClient.auth.onAuthStateChange(function(event){
  if(event === 'PASSWORD_RECOVERY'){ RECOVERY_MODE = true; renderSetNewPassword(); }
});
var PAGE_TITLE = 'DARVIK';
var LOGO_URL = 'assets/logo.jpg';

/* ============ STATE ============
   Continua sendo um unico objeto em memoria, na mesma forma de sempre — so
   que agora, em vez de vir embutido no HTML, e carregado do Supabase apos o
   login (loadAllData()) e sincronizado de volta a cada alteracao
   (saveState() -> flushSave() -> syncAllToSupabase()). */
var STATE = { meta:{orgName:'DARVIK', seq:{}}, users:[], categories:[], suppliers:[], customers:[], products:[], locations:[], stock:[], stockMovements:[], purchaseOrders:[], storageTasks:[], salesOrders:[], payments:[], shipments:[], auditLog:[], alerts:[] };

/* ============ SESSAO ============
   SESSION.userId guarda o "legacy_id" do perfil (ex.: "u1") — o mesmo
   formato curto que o sistema sempre usou internamente — para que todo o
   resto do codigo (currentUser, findUser, addAudit, NAV_GROUPS, etc.)
   continue funcionando sem nenhuma mudanca. CURRENT_AUTH guarda a sessao
   real do Supabase Auth (usada para autenticacao e para assinar as
   chamadas a Edge Function). */
var SESSION = null;
var CURRENT_AUTH = null;

/* ============ UTILITIES ============ */
function uid(kind){ var k = STATE.meta.seq[kind] || 1; STATE.meta.seq[kind] = k+1; return kind+'-'+k; }
function pad4(n){ n=String(n); while(n.length<4) n='0'+n; return n; }
function esc(str){
  if(str===null||str===undefined) return '';
  return String(str).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}
function fmtDate(ts){
  if(!ts) return '—';
  var d = new Date(ts);
  return d.toLocaleDateString('pt-BR')+' '+d.toLocaleTimeString('pt-BR',{hour:'2-digit',minute:'2-digit'});
}
function fmtDateOnly(ts){ if(!ts) return '—'; return new Date(ts).toLocaleDateString('pt-BR'); }
function money(v){
  v = Number(v)||0;
  return v.toLocaleString('pt-BR', {style:'currency', currency:'BRL'});
}
function byId(arr, id){ for(var i=0;i<arr.length;i++){ if(arr[i].id===id) return arr[i]; } return null; }
function findUser(id){ return byId(STATE.users, id); }
function findProduct(id){ return byId(STATE.products, id); }
function findLocation(id){ return byId(STATE.locations, id); }
function findCategory(id){ return byId(STATE.categories, id); }
function findSupplier(id){ return byId(STATE.suppliers, id); }
function findCustomer(id){ return byId(STATE.customers, id); }
function findPO(id){ return byId(STATE.purchaseOrders, id); }
function findSO(id){ return byId(STATE.salesOrders, id); }
function variationName(product, variationId){
  if(!variationId || !product || !product.variations) return null;
  var v = byId(product.variations, variationId);
  return v ? v.name : null;
}
function productLabel(productId, variationId){
  var p = findProduct(productId);
  if(!p) return '(produto removido)';
  var lbl = p.name;
  var vn = variationName(p, variationId);
  if(vn) lbl += ' — '+vn;
  return lbl;
}
function locationLabel(locId){
  var l = findLocation(locId);
  if(!l) return '—';
  return l.code;
}
function currentUser(){ return SESSION ? findUser(SESSION.userId) : null; }

function addAudit(action, entityType, entityId, details){
  var u = currentUser();
  STATE.auditLog.unshift({
    id: uid('audit'), timestamp: Date.now(),
    userId: u? u.id: null, userName: u? u.name : 'Sistema',
    action: action, entityType: entityType, entityId: entityId, details: details||''
  });
}
function addMovement(type, productId, variationId, quantity, locationId, refType, refId, note){
  var u = currentUser();
  STATE.stockMovements.unshift({
    id: uid('mov'), type:type, productId:productId, variationId:variationId||null,
    quantity:quantity, locationId:locationId, userId:u?u.id:null, userName:u?u.name:'Sistema',
    timestamp:Date.now(), refType:refType||null, refId:refId||null, note:note||''
  });
}

/* stock helpers */
function stockRecord(productId, variationId, locationId, create){
  for(var i=0;i<STATE.stock.length;i++){
    var s = STATE.stock[i];
    if(s.productId===productId && (s.variationId||null)===(variationId||null) && s.locationId===locationId) return s;
  }
  if(create){
    var rec = { id: uid('stock'), productId:productId, variationId:variationId||null, locationId:locationId, quantity:0 };
    STATE.stock.push(rec);
    return rec;
  }
  return null;
}
function adjustStock(productId, variationId, locationId, delta){
  var rec = stockRecord(productId, variationId, locationId, true);
  rec.quantity += delta;
  if(rec.quantity <= 0 && rec.quantity >= -0.0001){
    STATE.stock = STATE.stock.filter(function(s){ return s.id!==rec.id; });
  }
}
function totalStockForProduct(productId, variationId){
  var total = 0;
  STATE.stock.forEach(function(s){
    if(s.productId===productId && (variationId===undefined || (s.variationId||null)===(variationId||null))) total += s.quantity;
  });
  return total;
}
function activeProducts(){
  return STATE.products.filter(function(p){ return p.active!==false; });
}
/* Só deixa excluir produto DE VERDADE se ele nunca teve nenhum uso real —
   sem isso, apagar destruiria rastro de pedidos/movimentações antigas (que
   não têm FK pra produto, são só texto, mas perderiam o nome do produto pra
   sempre). Fora esses casos (cadastro feito errado, por exemplo), o caminho
   é desativar — por isso o botão de excluir só aparece quando dá. */
function canDeleteProduct(id){
  if(totalStockForProduct(id) > 0) return false;
  if(STATE.stockMovements.some(function(m){ return m.productId===id; })) return false;
  if(STATE.purchaseOrders.some(function(po){ return po.items.some(function(it){ return it.productId===id; }); })) return false;
  if(STATE.salesOrders.some(function(so){ return so.items.some(function(it){ return it.productId===id; }); })) return false;
  return true;
}
function stockAtLocation(locationId){
  var total = 0;
  STATE.stock.forEach(function(s){ if(s.locationId===locationId) total += s.quantity; });
  return total;
}
function locationsForProduct(productId, variationId){
  return STATE.stock.filter(function(s){
    return s.productId===productId && (variationId===undefined || (s.variationId||null)===(variationId||null)) && s.quantity>0;
  }).sort(function(a,b){ return b.quantity-a.quantity; });
}
/* Sugere uma localização pra guardar um item recebido. Regra: só sugere um
   endereço que esteja VAZIO, ou que já tenha esse MESMO produto/variação
   guardado — nunca um endereço ocupado por um produto diferente (senão
   mistura item na mesma caixinha/posição). Entre os que passam nessa regra,
   prefere primeiro reaproveitar um local que já tem esse produto e ainda tem
   espaço; senão, o local vazio com mais capacidade livre. */
function suggestLocationForNewItem(productId, variationId){
  var bestSame = null, bestSameFree = -1;
  var bestEmpty = null, bestEmptyFree = -1;
  STATE.locations.forEach(function(l){
    var rows = STATE.stock.filter(function(s){ return s.locationId===l.id && s.quantity>0; });
    var occ = rows.reduce(function(s,r){ return s+r.quantity; }, 0);
    var free = (l.capacity||0) - occ;
    if(free <= 0) return;
    if(rows.length===0){
      if(free > bestEmptyFree){ bestEmptyFree = free; bestEmpty = l; }
    } else {
      var isSameProductOnly = productId!==undefined && rows.every(function(r){
        return r.productId===productId && (variationId===undefined || (r.variationId||null)===(variationId||null));
      });
      if(isSameProductOnly && free > bestSameFree){ bestSameFree = free; bestSame = l; }
    }
  });
  return bestSame || bestEmpty || null;
}

/* role helpers */
var ROLE_LABELS = { ADMIN:'Administrador', OPERADOR_CADASTROS:'Operador de Cadastros', COMPRADOR:'Comprador', OPERADOR_ESTOQUE:'Operador de Estoque', VENDEDOR:'Vendedor', CONFERENTE:'Conferente' };
function roleLabel(r){ return ROLE_LABELS[r] || r; }
function hasRole(){
  var u = currentUser();
  if(!u) return false;
  if(u.role==='ADMIN') return true;
  for(var i=0;i<arguments.length;i++){ if(u.role===arguments[i]) return true; }
  return false;
}

/* ============ PERSISTENCIA (Supabase) ============
   Estrategia: a cada alteracao, reenviamos o array inteiro de cada tabela
   afetada — por simplicidade e para nunca esquecer de sincronizar algo —
   via upsert, e apagamos do banco qualquer linha que nao exista mais
   localmente ("reconciliacao"). Isso e funcionalmente equivalente ao que o
   sistema ja fazia antes (republicar o documento inteiro a cada
   salvamento), so que agora so os dados via a API do Supabase, nao o HTML
   inteiro — e de fato bem mais leve que o comportamento anterior. */
function setSaveIndicator(mode){
  var el = document.getElementById('save-indicator');
  if(!el) return;
  el.classList.remove('saving','error');
  if(mode==='saving'){ el.classList.add('saving'); el.querySelector('span.txt').textContent='Salvando…'; }
  else if(mode==='error'){ el.classList.add('error'); el.querySelector('span.txt').textContent='Não sincronizado'; }
  else { el.querySelector('span.txt').textContent='Sincronizado'; }
}

var SAVE_TIMER = null;
var SAVE_PENDING = false;
function saveState(){
  SAVE_PENDING = true;
  if(SAVE_TIMER) clearTimeout(SAVE_TIMER);
  SAVE_TIMER = setTimeout(flushSave, 450);
  render(); /* re-render local otimista imediato */
}

function flushSave(){
  SAVE_TIMER = null;
  if(!SAVE_PENDING) return;
  if(SYNCING){ SAVE_PENDING = true; SAVE_TIMER = setTimeout(flushSave, 400); return; }
  SAVE_PENDING = false;
  SYNCING = true;
  setSaveIndicator('saving');
  syncAllToSupabase().then(function(){
    SYNCING = false;
    setSaveIndicator('ok');
  }).catch(function(err){
    SYNCING = false;
    console.error('Falha ao sincronizar com o Supabase:', err);
    setSaveIndicator('error');
    toast('Não foi possível salvar: ' + ((err && err.message) || 'erro desconhecido'), 'bad');
  });
}

/* Sincronizacao "diferencial": o painel guarda uma foto (SNAP) do que sabe
   que existe no banco. Ao salvar, so envia linhas novas/alteradas por ele e
   so apaga linhas que ELE conhecia e removeu. Nunca regrava a tabela inteira
   com uma copia antiga nem apaga linhas que outro sistema (o coletor) criou. */
var SNAP = {};          /* tabela -> { id: json da linha como esta no banco } */
var SYNCING = false;
function rowKey(r){ return JSON.stringify(r); }

function syncTable(table, rows){
  rows = rows || [];
  var db = supabaseClient;
  var snap = SNAP[table] = SNAP[table] || {};
  var cur = {}, changed = [];
  rows.forEach(function(r){
    cur[r.id] = 1;
    var k = rowKey(r);
    if(snap[r.id] !== k) changed.push({ row:r, key:k });
  });
  var removed = Object.keys(snap).filter(function(id){ return !cur[id]; });
  var p = changed.length
    ? db.from(table).upsert(changed.map(function(c){ return c.row; })).then(function(res){ if(res.error) throw res.error; changed.forEach(function(c){ snap[c.row.id] = c.key; }); })
    : Promise.resolve();
  return p.then(function(){
    if(!removed.length) return;
    return db.from(table).delete().in('id', removed).then(function(res){ if(res.error) throw res.error; removed.forEach(function(id){ delete snap[id]; }); });
  });
}

function mapProductOut(p){ return { id:p.id, sku:p.sku, name:p.name, category_id:p.categoryId||null, brand:p.brand||null, price:(p.price===undefined?null:p.price), variations:p.variations||[], created_at: p.createdAt? new Date(p.createdAt).toISOString(): undefined }; }
function mapLocationOut(l){ return { id:l.id, corridor:l.corridor||null, shelf:l.shelf||null, level:l.level||null, capacity:l.capacity||null, code:l.code||null, qr_payload:l.qrPayload||null }; }
function mapStockOut(s){ return { id:s.id, product_id:s.productId, variation_id:s.variationId||null, location_id:s.locationId, quantity:s.quantity }; }
function mapMovementOut(m){ return { id:m.id, type:m.type, product_id:m.productId||null, variation_id:m.variationId||null, quantity:m.quantity, location_id:m.locationId||null, user_id:m.userId||null, user_name:m.userName||null, "timestamp": m.timestamp? new Date(m.timestamp).toISOString(): undefined, ref_type:m.refType||null, ref_id:m.refId||null, note:m.note||null }; }
function mapPoOut(po){ return { id:po.id, code:po.code, supplier_id:po.supplierId||null, items:po.items||[], status:po.status, expected_date: po.expectedDate? new Date(po.expectedDate).toISOString(): null, created_at: po.createdAt? new Date(po.createdAt).toISOString(): undefined, created_by:po.createdBy||null }; }
function mapStorageTaskOut(t){ return { id:t.id, po_id:t.poId||null, po_item_id:t.poItemId||null, product_id:t.productId||null, variation_id:t.variationId||null, qty_pending:t.qtyPending, suggested_location_id:t.suggestedLocationId||null, status:t.status }; }
function mapSoOut(so){ return { id:so.id, code:so.code, channel:so.channel, customer_id:so.customerId||null, items:so.items||[], status:so.status, priority:so.priority||null, created_at: so.createdAt? new Date(so.createdAt).toISOString(): undefined, created_by:so.createdBy||null }; }
function mapPaymentOut(p){ return { id:p.id, sales_order_id:p.salesOrderId||null, amount:(p.amount===undefined?null:p.amount), method:p.method||null, note:p.note||null, created_at: p.createdAt? new Date(p.createdAt).toISOString(): undefined, created_by:p.createdBy||null }; }
function mapShipmentOut(s){ return { id:s.id, sales_order_id:s.salesOrderId||null, tracking_code:s.trackingCode||null, status:s.status||null, events:s.events||[], created_at: s.createdAt? new Date(s.createdAt).toISOString(): undefined }; }
function mapAuditOut(a){ return { id:a.id, "timestamp": a.timestamp? new Date(a.timestamp).toISOString(): undefined, user_id:a.userId||null, user_name:a.userName||null, action:a.action||null, entity_type:a.entityType||null, entity_id:a.entityId||null, details:a.details||null }; }

/* tabela -> como ler/gravar no STATE. "limited" = o carregamento traz so as
   linhas mais recentes, entao linhas ausentes na resposta NAO foram apagadas. */
var SYNC_TABLES = [
  { table:'categories',      key:'categories',     inn:null,            out:null },
  { table:'suppliers',       key:'suppliers',      inn:null,            out:null },
  { table:'customers',       key:'customers',      inn:null,            out:null },
  { table:'products',        key:'products',       inn:'mapProductIn',  out:'mapProductOut' },
  { table:'locations',       key:'locations',      inn:'mapLocationIn', out:'mapLocationOut' },
  { table:'stock',           key:'stock',          inn:'mapStockIn',    out:'mapStockOut' },
  { table:'stock_movements', key:'stockMovements', inn:'mapMovementIn', out:'mapMovementOut', order:['timestamp'], limit:2000, limited:true },
  { table:'purchase_orders', key:'purchaseOrders', inn:'mapPoIn',       out:'mapPoOut' },
  { table:'storage_tasks',   key:'storageTasks',   inn:'mapStorageTaskIn', out:'mapStorageTaskOut' },
  { table:'sales_orders',    key:'salesOrders',    inn:'mapSoIn',       out:'mapSoOut' },
  { table:'payments',        key:'payments',       inn:'mapPaymentIn',  out:'mapPaymentOut' },
  { table:'shipments',       key:'shipments',      inn:'mapShipmentIn', out:'mapShipmentOut' },
  { table:'audit_log',       key:'auditLog',       inn:'mapAuditIn',    out:'mapAuditOut', order:['timestamp'], limit:1000, limited:true }
];
function mapperOf(name){
  if(!name) return function(x){ return x; };
  return ({ mapProductIn:mapProductIn, mapProductOut:mapProductOut, mapLocationIn:mapLocationIn, mapLocationOut:mapLocationOut,
    mapStockIn:mapStockIn, mapStockOut:mapStockOut, mapMovementIn:mapMovementIn, mapMovementOut:mapMovementOut,
    mapPoIn:mapPoIn, mapPoOut:mapPoOut, mapStorageTaskIn:mapStorageTaskIn, mapStorageTaskOut:mapStorageTaskOut,
    mapSoIn:mapSoIn, mapSoOut:mapSoOut, mapPaymentIn:mapPaymentIn, mapPaymentOut:mapPaymentOut,
    mapShipmentIn:mapShipmentIn, mapShipmentOut:mapShipmentOut, mapAuditIn:mapAuditIn, mapAuditOut:mapAuditOut })[name];
}

function syncAllToSupabase(){
  var failed = [];
  var jobs = SYNC_TABLES.map(function(t){
    var out = mapperOf(t.out);
    return syncTable(t.table, (STATE[t.key]||[]).map(out)).catch(function(err){ failed.push(t.table+': '+((err&&err.message)||err)); });
  });
  jobs.push(
    supabaseClient.from('org_meta').update({ org_name: STATE.meta.orgName, seq: STATE.meta.seq }).eq('id','main')
      .then(function(res){ if(res.error) throw res.error; })
      .catch(function(err){ failed.push('org_meta: '+((err&&err.message)||err)); })
  );
  return Promise.all(jobs).then(function(){
    if(failed.length) throw new Error(failed.join(' | '));
  });
}

/* Foto inicial: tudo que acabou de ser carregado do banco. */
function resetSnapshots(){
  SNAP = {};
  SYNC_TABLES.forEach(function(t){
    var out = mapperOf(t.out), snap = SNAP[t.table] = {};
    (STATE[t.key]||[]).forEach(function(r){ snap[r.id] = rowKey(out(r)); });
  });
}

/* Traz do banco o que mudou la (ex.: o coletor guardou/separou algo) e junta
   com o que o painel ja tem na tela, linha a linha: se o usuario mexeu numa
   linha e ainda nao salvou, a versao dele vence; se nao, vale a do banco. */
var REFRESHING = false;
async function refreshRemote(){
  if(REFRESHING || SYNCING || !SESSION || !currentUser()) return false;
  REFRESHING = true;
  try{
    var db = supabaseClient;
    var res = await Promise.all(SYNC_TABLES.map(function(t){
      var q = db.from(t.table).select('*');
      if(t.order) q = q.order(t.order[0], { ascending:false });
      if(t.limit) q = q.limit(t.limit);
      return q;
    }).concat([ db.from('org_meta').select('*').eq('id','main').maybeSingle() ]));
    for(var i=0;i<res.length;i++){ if(res[i].error) throw res[i].error; }
    if(SYNCING || SAVE_TIMER) return false;   /* usuario salvou enquanto buscava: deixa pro proximo ciclo */
    var changedAny = false;
    SYNC_TABLES.forEach(function(t, idx){
      var inn = mapperOf(t.inn), out = mapperOf(t.out);
      var snap = SNAP[t.table] = SNAP[t.table] || {};
      var server = (res[idx].data||[]).map(inn);
      var serverIds = {}; server.forEach(function(r){ serverIds[r.id] = r; });
      var local = STATE[t.key]||[], localById = {};
      local.forEach(function(r){ localById[r.id] = r; });
      function dirty(r){ return snap[r.id] !== undefined && rowKey(out(r)) !== snap[r.id]; }
      var merged = [];
      if(t.limited){
        local.forEach(function(r){ if(snap[r.id]===undefined) merged.push(r); });   /* novas locais (ainda nao salvas) */
      }
      server.forEach(function(r){
        var l = localById[r.id];
        merged.push(l && dirty(l) ? l : r);
      });
      if(t.limited){
        local.forEach(function(r){ if(snap[r.id]!==undefined && !serverIds[r.id]) merged.push(r); });  /* mais antigas, fora da janela */
      } else {
        local.forEach(function(r){
          if(serverIds[r.id]) return;
          if(snap[r.id]===undefined || dirty(r)) merged.push(r);   /* criada aqui e ainda nao salva */
          else delete snap[r.id];                                  /* apagada em outro lugar */
        });
      }
      /* snapshot do que o banco tem de verdade, para linhas que o usuario alterou */
      server.forEach(function(r){ snap[r.id] = rowKey(out(r)); });
      if(JSON.stringify(merged.map(out)) !== JSON.stringify(local.map(out))){ STATE[t.key] = merged; changedAny = true; }
    });
    var meta = res[res.length-1].data;
    if(meta && meta.seq){
      var seq = STATE.meta.seq = STATE.meta.seq || {};
      Object.keys(meta.seq).forEach(function(k){ if(Number(meta.seq[k]) > Number(seq[k]||0)){ seq[k] = meta.seq[k]; changedAny = true; } });
    }
    return changedAny;
  } finally { REFRESHING = false; }
}

/* Atualiza a tela sem atrapalhar quem esta digitando ou com janela aberta. */
async function autoRefresh(){
  if(document.hidden) return;
  try{
    var changed = await refreshRemote();
    var oc0 = OCC_SIG; await refreshOccurrences(); if(OCC_SIG !== oc0) changed = true;
    if(changed){
      var ae = document.activeElement, typing = ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName);
      if(document.getElementById('active-modal') || typing){ NEEDS_RENDER = true; }
      else { NEEDS_RENDER = false; render(); }
    } else if(NEEDS_RENDER){
      var ae2 = document.activeElement, typing2 = ae2 && /^(INPUT|TEXTAREA|SELECT)$/.test(ae2.tagName);
      if(!document.getElementById('active-modal') && !typing2){ NEEDS_RENDER = false; render(); }
    }
  }catch(e){ console.warn('Atualizacao automatica falhou:', e); }
}
var NEEDS_RENDER = false;

/* ============ CARREGAR DADOS DO SUPABASE ============ */
function mapProductIn(p){ return { id:p.id, sku:p.sku, name:p.name, categoryId:p.category_id, brand:p.brand, price: p.price!=null? Number(p.price): p.price, variations:p.variations||[], createdAt: p.created_at? new Date(p.created_at).getTime(): null }; }
function mapLocationIn(l){ return { id:l.id, corridor:l.corridor, shelf:l.shelf, level:l.level, capacity:l.capacity, code:l.code, qrPayload:l.qr_payload }; }
function mapStockIn(s){ return { id:s.id, productId:s.product_id, variationId:s.variation_id, locationId:s.location_id, quantity: Number(s.quantity) }; }
function mapMovementIn(m){ return { id:m.id, type:m.type, productId:m.product_id, variationId:m.variation_id, quantity:Number(m.quantity), locationId:m.location_id, userId:m.user_id, userName:m.user_name, timestamp: m.timestamp? new Date(m.timestamp).getTime(): null, refType:m.ref_type, refId:m.ref_id, note:m.note }; }
function mapPoIn(po){ return { id:po.id, code:po.code, supplierId:po.supplier_id, items:po.items||[], status:po.status, expectedDate: po.expected_date? new Date(po.expected_date).getTime(): null, createdAt: po.created_at? new Date(po.created_at).getTime(): null, createdBy:po.created_by }; }
function mapStorageTaskIn(t){ return { id:t.id, poId:t.po_id, poItemId:t.po_item_id, productId:t.product_id, variationId:t.variation_id, qtyPending: t.qty_pending!=null? Number(t.qty_pending): t.qty_pending, suggestedLocationId:t.suggested_location_id, status:t.status }; }
function mapSoIn(so){ return { id:so.id, code:so.code, channel:so.channel, customerId:so.customer_id, items:so.items||[], status:so.status, priority:so.priority, createdAt: so.created_at? new Date(so.created_at).getTime(): null, createdBy:so.created_by }; }
function mapPaymentIn(p){ return { id:p.id, salesOrderId:p.sales_order_id, amount: p.amount!=null? Number(p.amount): p.amount, method:p.method, note:p.note, createdAt: p.created_at? new Date(p.created_at).getTime(): null, createdBy:p.created_by }; }
function mapShipmentIn(s){ return { id:s.id, salesOrderId:s.sales_order_id, trackingCode:s.tracking_code, status:s.status, events:s.events||[], createdAt: s.created_at? new Date(s.created_at).getTime(): null }; }
function mapAuditIn(a){ return { id:a.id, timestamp: a.timestamp? new Date(a.timestamp).getTime(): null, userId:a.user_id, userName:a.user_name, action:a.action, entityType:a.entity_type, entityId:a.entity_id, details:a.details }; }
function mapProfileToUser(p){ return { id:p.legacy_id, name:p.name, username:p.login, role:p.role, active:p.active, customPermissions:p.custom_permissions||null, email:p.email||'' }; }

async function loadAllData(){
  var db = supabaseClient;
  var results = await Promise.all([
    db.from('profiles').select('*'),
    db.from('categories').select('*'),
    db.from('suppliers').select('*'),
    db.from('customers').select('*'),
    db.from('products').select('*'),
    db.from('locations').select('*'),
    db.from('stock').select('*'),
    db.from('stock_movements').select('*').order('timestamp', {ascending:false}).limit(2000),
    db.from('purchase_orders').select('*'),
    db.from('storage_tasks').select('*'),
    db.from('sales_orders').select('*'),
    db.from('payments').select('*'),
    db.from('shipments').select('*'),
    db.from('audit_log').select('*').order('timestamp', {ascending:false}).limit(1000),
    db.from('org_meta').select('*').eq('id','main').maybeSingle()
  ]);
  results.forEach(function(r){ if(r.error) throw r.error; });
  var profiles=results[0], categories=results[1], suppliers=results[2], customers=results[3], products=results[4],
      locations=results[5], stock=results[6], stockMovements=results[7], purchaseOrders=results[8],
      storageTasks=results[9], salesOrders=results[10], payments=results[11], shipments=results[12],
      auditLog=results[13], orgMeta=results[14];
  STATE.users = (profiles.data||[]).map(mapProfileToUser);
  STATE.categories = categories.data||[];
  STATE.suppliers = suppliers.data||[];
  STATE.customers = customers.data||[];
  STATE.products = (products.data||[]).map(mapProductIn);
  STATE.locations = (locations.data||[]).map(mapLocationIn);
  STATE.stock = (stock.data||[]).map(mapStockIn);
  STATE.stockMovements = (stockMovements.data||[]).map(mapMovementIn);
  STATE.purchaseOrders = (purchaseOrders.data||[]).map(mapPoIn);
  STATE.storageTasks = (storageTasks.data||[]).map(mapStorageTaskIn);
  STATE.salesOrders = (salesOrders.data||[]).map(mapSoIn);
  STATE.payments = (payments.data||[]).map(mapPaymentIn);
  STATE.shipments = (shipments.data||[]).map(mapShipmentIn);
  STATE.auditLog = (auditLog.data||[]).map(mapAuditIn);
  STATE.meta.orgName = (orgMeta.data && orgMeta.data.org_name) || 'DARVIK';
  STATE.meta.seq = (orgMeta.data && orgMeta.data.seq) || {};
  resetSnapshots();
}

/* Chama a Edge Function "manage-user" (unico caminho para criar/editar login
   e senha de outra pessoa — precisa da chave de servico, que so existe do
   lado do servidor). Sempre manda o token da sessao atual, para a funcao
   confirmar que quem esta chamando tem mesmo acesso a tela "Usuarios". */
async function callManageUser(payload){
  var sessionRes = await supabaseClient.auth.getSession();
  var session = sessionRes.data && sessionRes.data.session;
  if(!session) throw new Error('Sessão expirada — faça login novamente.');
  var res = await fetch(window.DARVIK_CONFIG.SUPABASE_URL + '/functions/v1/manage-user', {
    method:'POST',
    headers:{ 'Content-Type':'application/json', 'Authorization':'Bearer '+session.access_token },
    body: JSON.stringify(payload)
  });
  var body = await res.json().catch(function(){ return {}; });
  if(!res.ok) throw new Error(body.error || 'Erro ao salvar usuário.');
  return body;
}

/* ============ SENHA: CRIAÇÃO FORÇADA (primeiro acesso), TROCA ============
   O "Esqueci a senha" por pedido ao administrador foi retirado em 29/11 —
   agora é 100% por e-mail (ver renderLogin/btn-forgot e renderSetNewPassword
   mais abaixo, que usam supabaseClient.auth.resetPasswordForEmail/updateUser
   direto no Supabase Auth). O que continua existindo aqui é só a parte
   "administrativa de verdade": quando o administrador CRIA um usuário novo ou
   gera uma senha pontualmente (tela Usuários), a pessoa é obrigada a trocar
   essa senha no primeiro acesso. Precisa do SQL de "must_change_password" já
   rodado no Supabase do painel; sem ele, o sistema continua funcionando
   normalmente (só não força a troca). */
var FORCING_PW = false;  // true enquanto a pessoa precisa criar a senha nova
var RECOVERY_MODE = false;  // true enquanto a pessoa está no link de "Esqueceu a senha?" (e-mail)
function errDetail(e){ var t=String((e&&(e.message||e.error_description||e.code))||e||'').replace(/\s+/g,' ').slice(0,140); return t ? ' (Detalhe técnico: '+t+')' : ''; }
function passwordProblem(p1, p2){
  if(!p1 || p1.length < 6) return 'A nova senha precisa ter pelo menos 6 caracteres.';
  if(p1 !== p2) return 'A confirmação não é igual à nova senha.';
  return '';
}
async function mustChangePassword(){
  try{ var r = await supabaseClient.rpc('must_change_password'); return !r.error && r.data === true; }
  catch(e){ return false; }
}
async function saveNewOwnPassword(newPass){
  var r = await supabaseClient.auth.updateUser({ password: newPass });
  if(r.error) throw r.error;
  await supabaseClient.rpc('finish_password_change');
}
/* Tela cheia "crie sua nova senha" (primeiro acesso com senha temporaria). */
function showForcePasswordChange(onDone){
  FORCING_PW = true;
  var root = document.getElementById('root');
  var html = '<div id="login-screen" class="login-light">'
    + '<img class="login-logo-top" src="assets/logo.jpg" alt="Darvik Logistics &amp; Technology">'
    + '<div class="login-system">Controle de estoque</div>'
    + '<div class="login-layout"><div class="login-brand">'
    + '<div class="login-hello">Crie</div><h1 class="login-welcome">sua nova senha</h1>'
    + '<p>Você entrou com uma senha temporária gerada pelo administrador. Por segurança, escolha agora uma senha só sua para continuar.</p>'
    + '</div><div class="login-form">'
    + '<p class="sub">Crie sua nova senha</p>'
    + '<div class="field"><label>Nova senha</label><input type="password" id="f-np1" autocomplete="new-password" placeholder="Mínimo de 6 caracteres"></div>'
    + '<div class="field"><label>Confirmar nova senha</label><input type="password" id="f-np2" autocomplete="new-password" placeholder="Digite de novo"></div>'
    + '<div id="np-error" class="login-error" style="display:none"></div>'
    + '<button class="btn btn-primary btn-login-submit" id="btn-np-save">Salvar e entrar</button>'
    + '<button type="button" class="login-forgot" id="btn-np-cancel" style="align-self:center;margin-top:14px">Cancelar e sair</button>'
    + '</div></div></div>';
  root.innerHTML = html;
  function err(m){ var e=document.getElementById('np-error'); e.textContent=m; e.style.display='block'; }
  async function save(){
    var p1=document.getElementById('f-np1').value, p2=document.getElementById('f-np2').value;
    var bad = passwordProblem(p1,p2); if(bad){ err(bad); return; }
    var btn=document.getElementById('btn-np-save'); btn.disabled=true;
    try{ await saveNewOwnPassword(p1); FORCING_PW=false; toast('Senha alterada.','good'); onDone(); }
    catch(e){ btn.disabled=false; err(/different|same/i.test(e.message||'') ? 'Escolha uma senha diferente da temporária.' : 'Não foi possível salvar a senha agora. Tente de novo.'+errDetail(e)); }
  }
  document.getElementById('btn-np-save').addEventListener('click', save);
  document.getElementById('f-np2').addEventListener('keydown', function(e){ if(e.key==='Enter'){ e.preventDefault(); save(); } });
  document.getElementById('btn-np-cancel').addEventListener('click', function(){
    FORCING_PW=false; supabaseClient.auth.signOut().then(function(){ SESSION=null; CURRENT_AUTH=null; render(); });
  });
}
/* "Trocar minha senha" (usuario logado). Confere a senha atual antes. */
function openChangePasswordModal(){
  var u = currentUser(); if(!u) return;
  var html = '<div class="modal-head"><h3>Trocar minha senha</h3><button class="modal-close" onclick="closeModal()">×</button></div>';
  html += '<div class="field"><label>Senha atual</label><input type="password" id="f-cp0" autocomplete="current-password"></div>';
  html += '<div class="field"><label>Nova senha</label><input type="password" id="f-cp1" autocomplete="new-password" placeholder="Mínimo de 6 caracteres"></div>';
  html += '<div class="field"><label>Confirmar nova senha</label><input type="password" id="f-cp2" autocomplete="new-password"></div>';
  html += '<div id="cp-error" class="login-error" style="display:none"></div>';
  html += '<div class="modal-foot"><button class="btn" onclick="closeModal()">Cancelar</button><button class="btn btn-primary" id="btn-cp-save">Salvar nova senha</button></div>';
  openModal(html);
  function err(m){ var e=document.getElementById('cp-error'); e.textContent=m; e.style.display='block'; }
  document.getElementById('btn-cp-save').addEventListener('click', async function(){
    var p0=document.getElementById('f-cp0').value, p1=document.getElementById('f-cp1').value, p2=document.getElementById('f-cp2').value;
    document.getElementById('cp-error').style.display='none';
    if(!p0){ err('Informe a senha atual.'); return; }
    var bad = passwordProblem(p1,p2); if(bad){ err(bad); return; }
    if(p1===p0){ err('A nova senha precisa ser diferente da atual.'); return; }
    var btn=this; btn.disabled=true;
    try{
      var lookup = await supabaseClient.from('login_lookup').select('email').eq('login', u.username).maybeSingle();
      if(lookup.error || !lookup.data){ throw new Error('lookup'); }
      var chk = await supabaseClient.auth.signInWithPassword({ email: lookup.data.email, password: p0 });
      if(chk.error){ btn.disabled=false; err('A senha atual está incorreta.'); return; }
      await saveNewOwnPassword(p1);
      closeModal(); toast('Senha alterada.','good');
    }catch(e){ btn.disabled=false; err('Não foi possível trocar a senha agora. Tente de novo.'+errDetail(e)); }
  });
}
/* ============ TOASTS ============ */
function toast(msg, kind){
  var root = document.getElementById('toast-root');
  if(!root) return;
  var el = document.createElement('div');
  el.className = 'toast'+(kind? ' '+kind : '');
  el.textContent = msg;
  root.appendChild(el);
  setTimeout(function(){ el.remove(); }, 3600);
}

/* ============ MODAL ============ */
function openModal(innerHtml, opts){
  closeModal();
  opts = opts || {};
  var backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.id = 'active-modal';
  backdrop.addEventListener('mousedown', function(e){ if(e.target===backdrop) closeModal(); });
  var modal = document.createElement('div');
  modal.className = 'modal'+(opts.wide? ' modal-wide':'');
  modal.innerHTML = innerHtml;
  backdrop.appendChild(modal);
  document.body.appendChild(backdrop);
}
function closeModal(){
  var m = document.getElementById('active-modal');
  if(m) m.remove();
}
window.closeModal = closeModal;

/* ============ ROUTER ============ */
var ROUTES = {}; /* path -> render function */
function setRoute(path){ location.hash = path; }
window.setRoute = setRoute;
function currentPath(){ return (location.hash||'#/dashboard').slice(1); }

window.addEventListener('hashchange', render);

/* ============ SHELL / NAV ============ */
/* cada item pode ter "roles": [...] — quem tem ADMIN sempre vê tudo; sem
   "roles" definido, o item fica visível para qualquer usuário logado
   (ex.: Dashboard). As telas de armazenagem, separação e conferência foram
   removidas deste sistema — esse trabalho passa a ser feito no sistema
   coletor; aqui só ficam os status/contadores (Dashboard) e o histórico. */
var NAV_GROUPS = [
  { label:'Visão geral', items:[
    { path:'dashboard', label:'Dashboard', icon:'📊' },
    { path:'estoque-gestao', label:'Estoque (gestão)', roles:['ADMIN'] },
    { path:'vendas-faturamento', label:'Vendas e faturamento', roles:['ADMIN'] },
    { path:'filas-pendentes', label:'Filas pendentes', roles:['ADMIN'], count:function(){
      return STATE.purchaseOrders.filter(function(p){return p.status==='AGUARDANDO_RECEBIMENTO' || p.status==='RECEBIMENTO_COM_DIVERGENCIA';}).length
        + STATE.storageTasks.filter(function(t){return t.status==='PENDENTE';}).length
        + STATE.salesOrders.filter(function(o){return o.status==='AGUARDANDO_SEPARACAO' || o.status==='EM_SEPARACAO';}).length
        + STATE.salesOrders.filter(function(o){return o.status==='EM_CONFERENCIA';}).length
        + STATE.salesOrders.filter(function(o){return o.status==='AGUARDANDO_PAGAMENTO';}).length
        + STATE.salesOrders.filter(function(o){return o.status==='AGUARDANDO_EXPEDICAO';}).length;
    } }
  ]},
  { label:'Cadastros', items:[
    { path:'localizacoes', label:'Localizações', roles:['OPERADOR_ESTOQUE','OPERADOR_CADASTROS'] },
    { path:'fornecedores', label:'Fornecedores', roles:['OPERADOR_ESTOQUE','OPERADOR_CADASTROS'] },
    { path:'categorias', label:'Categorias', roles:['OPERADOR_ESTOQUE','OPERADOR_CADASTROS'] },
    { path:'produtos', label:'Produtos', roles:['OPERADOR_ESTOQUE','OPERADOR_CADASTROS'] }
  ]},
  { label:'Compras', items:[
    { path:'compras', label:'Pedidos de compra', roles:['OPERADOR_ESTOQUE','COMPRADOR'], count:function(){ return STATE.purchaseOrders.filter(function(p){return p.status==='AGUARDANDO_RECEBIMENTO' || p.status==='RECEBIMENTO_COM_DIVERGENCIA';}).length; } },
    { path:'recebimento', label:'Recebimento', roles:['OPERADOR_ESTOQUE'], count:function(){ return STATE.purchaseOrders.filter(function(p){return p.status==='AGUARDANDO_RECEBIMENTO';}).length; } },
    { path:'divergencias', label:'Divergências', roles:['OPERADOR_ESTOQUE','COMPRADOR'], count:function(){ return occCountFor('ARMAZENAGEM'); } }
  ]},
  { label:'Vendas', items:[
    { path:'vendas', label:'Pedidos de venda', roles:['VENDEDOR'] },
    { path:'pagamento', label:'Pagamento (loja)', roles:['VENDEDOR'], count:function(){ return STATE.salesOrders.filter(function(o){return o.status==='AGUARDANDO_PAGAMENTO';}).length; } },
    { path:'clientes', label:'Clientes', roles:['VENDEDOR'] },
    { path:'ocorrencias_vendas', label:'Ocorrências', roles:['VENDEDOR'], count:function(){ return occCountFor(['SEPARACAO','CONFERENCIA'], true); } }
  ]},
  { label:'Estoque', items:[
    { path:'estoque', label:'Estoque atual', roles:['OPERADOR_ESTOQUE'] },
    { path:'consulta-estoque', label:'Consulta de estoque', roles:['OPERADOR_ESTOQUE'] },
    { path:'movimentacoes', label:'Movimentações', roles:['OPERADOR_ESTOQUE'] },
    { path:'ocorrencias', label:'Ocorrências', roles:['OPERADOR_ESTOQUE','VENDEDOR','COMPRADOR'], count:function(){ return occOpenCount(); } },
    { path:'expedicao', label:'Expedição (online)', roles:['VENDEDOR','OPERADOR_ESTOQUE'], count:function(){ return STATE.salesOrders.filter(function(o){return o.status==='AGUARDANDO_EXPEDICAO';}).length; } }
  ]},
  { label:'Administração', items:[
    { path:'usuarios', label:'Usuários', roles:['ADMIN'] },
    { path:'historico', label:'Histórico / auditoria', roles:['ADMIN'] }
  ]}
];
/* Ícones do menu lateral e dos cabeçalhos de página (Versão 20 — nova
   identidade visual). Um SVG simples por tela, no mesmo estilo (traço
   fino, sem preenchimento, currentColor). */
var NAV_ICONS = {
  dashboard: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 11 12 4l8 7"/><path d="M6 10v9a1 1 0 0 0 1 1h4v-6h2v6h4a1 1 0 0 0 1-1v-9"/></svg>',
  localizacoes: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 21s7-6.5 7-12a7 7 0 1 0-14 0c0 5.5 7 12 7 12z"/><circle cx="12" cy="9" r="2.3"/></svg>',
  fornecedores: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="2.5" y="9" width="12" height="8" rx="1.2"/><path d="M14.5 12h3.6l3.4 3v2h-1"/><circle cx="7" cy="18.5" r="1.6"/><circle cx="17" cy="18.5" r="1.6"/></svg>',
  categorias: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M20 12.5 12.5 20a1.6 1.6 0 0 1-2.3 0L4 13.8a1.6 1.6 0 0 1 0-2.3L11.5 4H18a2 2 0 0 1 2 2v6.5z"/><circle cx="14.7" cy="9.3" r="1.3"/></svg>',
  produtos: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3.5 7.5 12 3l8.5 4.5V16.5L12 21l-8.5-4.5z"/><path d="M3.5 7.5 12 12l8.5-4.5M12 12v9"/></svg>',
  compras: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="9" cy="20" r="1.3"/><circle cx="17" cy="20" r="1.3"/><path d="M2.5 3.5h2.4L7.7 15h9.9l2.4-8.4H5.9"/></svg>',
  recebimento: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3v12m0 0-4-4m4 4 4-4"/><path d="M4 15v3.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V15"/></svg>',
  estoque: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3.5 8 12 3.5 20.5 8 12 12.5 3.5 8z"/><path d="M3.5 8v8L12 20.5 20.5 16V8"/><path d="M12 12.5V20.5"/></svg>',
  'consulta-estoque': '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m20 20-4.5-4.5"/></svg>',
  movimentacoes: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 7h13M17 7l-3-3m3 3-3 3"/><path d="M20 17H7M7 17l3 3m-3-3 3-3"/></svg>',
  expedicao: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="2.5" y="9" width="12" height="8" rx="1.2"/><path d="M14.5 12h3.6l3.4 3v2h-1"/><circle cx="7" cy="18.5" r="1.6"/><circle cx="17" cy="18.5" r="1.6"/><path d="M2.5 9V6h8v3"/></svg>',
  vendas: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 3h12v18l-3-2-3 2-3-2-3 2z"/><path d="M8.5 8h7M8.5 12h7"/></svg>',
  pagamento: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="2.5" y="6" width="19" height="13" rx="2"/><path d="M2.5 10.5h19"/></svg>',
  clientes: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="9" cy="8" r="3.2"/><path d="M2.8 20c0-3.4 2.8-6 6.2-6s6.2 2.6 6.2 6"/><circle cx="17.5" cy="9" r="2.4"/><path d="M15.8 14.3c2.5.4 4.4 2.5 4.4 5.2"/></svg>',
  usuarios: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="9.5" cy="8" r="3.2"/><path d="M3.3 20c0-3.4 2.8-6.2 6.2-6.2 1 0 2 .25 2.8.68"/><circle cx="18" cy="16" r="2.6"/><path d="M18 12.8v.9M18 17.3v.9M15.6 14.6l.8.5M19.6 16.9l.8.5M15.6 17.4l.8-.5M19.6 15.1l.8-.5"/></svg>',
  historico: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>',
  'estoque-gestao': '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3.5 8 12 3.5 20.5 8 12 12.5 3.5 8z"/><path d="M3.5 8v8L12 20.5 20.5 16V8"/><path d="M8 5.8 16.5 10.5"/></svg>',
  'vendas-faturamento': '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 20V9m6 11V4m6 16v-7m6 7V11"/></svg>',
  ocorrencias: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3.5 2.8 19.5h18.4z"/><path d="M12 10v4.5M12 17.2v.1"/></svg>',
  divergencias: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3.5 2.8 19.5h18.4z"/><path d="M12 10v4.5M12 17.2v.1"/></svg>',
  ocorrencias_vendas: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3.5 2.8 19.5h18.4z"/><path d="M12 10v4.5M12 17.2v.1"/></svg>',
  'filas-pendentes': '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12h4"/></svg>',
  'dash-produtos': '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3.5 7.5 12 3l8.5 4.5V16.5L12 21l-8.5-4.5z"/><path d="M3.5 7.5 12 12l8.5-4.5M12 12v9"/></svg>',
  'dash-produto': '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3.5 7.5 12 3l8.5 4.5V16.5L12 21l-8.5-4.5z"/><path d="M3.5 7.5 12 12l8.5-4.5M12 12v9"/></svg>',
  'dash-localizacoes': '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 21s7-6.5 7-12a7 7 0 1 0-14 0c0 5.5 7 12 7 12z"/><circle cx="12" cy="9" r="2.3"/></svg>',
  'dash-sem-estoque': '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3.5 8 12 3.5 20.5 8 12 12.5 3.5 8z"/><path d="M3.5 8v8L12 20.5 20.5 16V8"/><path d="M12 12.5V20.5"/></svg>',
  'dash-vendas-ativas': '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M6 3h12v18l-3-2-3 2-3-2-3 2z"/><path d="M8.5 8h7M8.5 12h7"/></svg>'
};
function canAccessRoute(path){
  var user = currentUser();
  if(!user) return false;
  if(user.role==='ADMIN') return true;
  var item = null;
  NAV_GROUPS.forEach(function(g){ g.items.forEach(function(it){ if(it.path===path) item = it; }); });
  if(!item || !item.roles) return true;
  /* Acesso personalizado por tela (Versão 17): se o usuário tem uma lista
     explícita de permissões (definida na tela de Usuários), ela é a única
     fonte de verdade para os itens com "roles" — a função dele só serve de
     ponto de partida (marca as telas padrão ao criar/editar o usuário).
     Sem essa lista definida (todo usuário cadastrado antes desta versão),
     mantém o comportamento antigo, baseado só no papel. */
  if(user.customPermissions){ return user.customPermissions.indexOf(path) >= 0; }
  return item.roles.indexOf(user.role) >= 0;
}

function renderShell(){
  var root = document.getElementById('root');
  var html = '';
  html += '<div id="app">';
  html += '<aside id="sidebar">';
  html += '<div class="brand"><img class="brand-logo" src="assets/logo-menu-azul.png" alt="'+esc(STATE.meta.orgName)+' Logistics &amp; Technology"></div>';
  html += '<nav>';
  NAV_GROUPS.forEach(function(g){
    var visibleItems = g.items.filter(function(it){ return canAccessRoute(it.path); });
    if(!visibleItems.length) return;
    html += '<div class="nav-group"><div class="nav-group-label">'+esc(g.label)+'</div>';
    visibleItems.forEach(function(it){
      var active = currentPath()===it.path;
      var count = it.count ? it.count() : null;
      html += '<a class="nav-link'+(active?' active':'')+'" href="#/'+it.path+'"><span class="nav-left"><span class="nav-icon">'+(NAV_ICONS[it.path]||'')+'</span><span>'+esc(it.label)+'</span></span>'+(count? '<span class="nav-count">'+count+'</span>':'')+'</a>';
    });
    html += '</div>';
  });
  html += '</nav>';
  var u = currentUser();
  html += '<div class="session-box">';
  if(u){
    html += '<div class="who">'+esc(u.name)+'</div><div class="role">'+esc(roleLabel(u.role))+'</div>';
    html += '<div class="session-links"><button id="btn-change-pass">Trocar senha</button><button id="btn-logout">Trocar usuário</button></div>';
  }
  html += '</div>';
  html += '</aside>';
  html += '<div id="sidebar-backdrop"></div>';
  html += '<div id="main">';
  html += '<div id="topbar"><button id="menu-toggle" type="button" aria-label="Abrir menu">☰</button><h2 id="page-title"></h2><div id="save-indicator"><span class="dot"></span><span class="txt">Sincronizado</span></div></div>';
  html += '<div id="view"></div>';
  html += '</div>';
  html += '</div>';
  html += '<div id="toast-root"></div>';
  root.innerHTML = html;
  var cpb = document.getElementById('btn-change-pass');
  if(cpb) cpb.addEventListener('click', openChangePasswordModal);
  var lo = document.getElementById('btn-logout');
  if(lo) lo.addEventListener('click', function(){ supabaseClient.auth.signOut().then(function(){ SESSION=null; CURRENT_AUTH=null; render(); }); });
  function setSidebarOpen(open){
    var sb = document.getElementById('sidebar'), bd = document.getElementById('sidebar-backdrop');
    if(sb) sb.classList.toggle('open', open);
    if(bd) bd.classList.toggle('open', open);
  }
  var mt = document.getElementById('menu-toggle');
  if(mt) mt.addEventListener('click', function(){ setSidebarOpen(true); });
  var bd = document.getElementById('sidebar-backdrop');
  if(bd) bd.addEventListener('click', function(){ setSidebarOpen(false); });
  document.querySelectorAll('.nav-link').forEach(function(a){ a.addEventListener('click', function(){ setSidebarOpen(false); }); });
}

/* ============ LOGIN ============
   Usa o Supabase Auth de verdade: o "usuário" digitado é primeiro traduzido
   para um e-mail interno (login_lookup, view pública que só expõe essa
   tradução, nunca senha) e então autenticado via signInWithPassword. A
   mensagem de erro continua genérica de propósito (não revela se o login
   existe ou não), igual ao sistema anterior. */
// true = tela de login clara (fundo branco, letras azuis); false = escura.
var LOGIN_CLARO = true;
function renderLogin(){
  var root = document.getElementById('root');
  var ICON_USER = '<svg class="i-left" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="8" r="3.4"/><path d="M4.5 20c0-3.9 3.4-7 7.5-7s7.5 3.1 7.5 7"/></svg>';
  var ICON_LOCK = '<svg class="i-left" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><rect x="4.5" y="10.5" width="15" height="10" rx="2"/><path d="M8 10.5V7a4 4 0 0 1 8 0v3.5"/></svg>';
  var ICON_ARROW_SM = '<svg class="i-right" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M5 12h14M13 6l6 6-6 6"/></svg>';
  var ICON_EYE = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  var ICON_EYE_OFF = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M3 3l18 18"/><path d="M10.6 5.7A10.6 10.6 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a16.3 16.3 0 0 1-3.2 3.9M6.6 6.7C4 8.3 2.5 12 2.5 12s3.5 6.5 9.5 6.5c1.3 0 2.5-.3 3.5-.8"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>';
  var ICON_INFO = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.8v.1"/></svg>';

  // Tela cheia sobre a foto do estoque com película azul, sem caixa. Igual nos
  // dois sistemas; só a etiqueta .login-system muda ("Controle de estoque"
  // aqui; "Coletor" no sistema do celular).
  var html = '<div id="login-screen"'+(LOGIN_CLARO?' class="login-light"':'')+'>'
        + '<img class="login-logo-top" src="assets/'+(LOGIN_CLARO?'logo.jpg':'logo.png')+'" alt="Darvik Logistics &amp; Technology">'
        + '<div class="login-system">Controle de estoque</div>'
        + '<div class="login-layout"><div class="login-brand">'
        + '<div class="login-hello">Seja</div><h1 class="login-welcome">Bem-vindo!</h1>'
        + '<div class="login-slogan">Conectando o Micro ao Macro</div>'
        + '<p>Compras, recebimento, armazenagem, separação e expedição em um só lugar, conectado ao coletor no celular.</p>'
        + '</div>';
  html += '<div class="login-form">';
  html += '<p class="sub">Faça login para continuar</p>';
  html += '<div class="field"><label>Usuário</label><div class="input-icon">'+ICON_USER+'<input type="text" id="f-login-user" placeholder="Digite seu usuário de acesso" autocomplete="username" autocapitalize="off" autocorrect="off">'+ICON_ARROW_SM+'</div></div>';
  html += '<div class="field"><label>Senha</label><div class="input-icon">'+ICON_LOCK+'<input type="password" id="f-login-pass" placeholder="Digite sua senha de acesso" autocomplete="current-password" style="padding-right:36px"><button type="button" class="pw-toggle" id="btn-toggle-pass" aria-label="Mostrar senha">'+ICON_EYE+'</button></div></div>';
  html += '<button type="button" class="login-forgot" id="btn-forgot">Esqueceu a senha?</button>';
  html += '<div id="login-error" class="login-error" style="display:none;margin-top:12px"></div>';
  html += '<button class="btn btn-primary btn-login-submit" id="btn-login">Entrar <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 12h14M13 6l6 6-6 6"/></svg></button>';
  html += '<div class="login-form-note">'+ICON_INFO+'<div><b>Não tem um login?</b>Solicite seu acesso ao administrador do sistema.</div></div>';
  html += '</div></div></div>';
  root.innerHTML = html;

  var passVisible = false;
  document.getElementById('btn-toggle-pass').addEventListener('click', function(){
    passVisible = !passVisible;
    var input = document.getElementById('f-login-pass');
    input.type = passVisible ? 'text' : 'password';
    this.innerHTML = passVisible ? ICON_EYE_OFF : ICON_EYE;
  });

  function showLoginError(msg){
    var el = document.getElementById('login-error');
    el.textContent = msg; el.style.display = 'block';
  }
  async function doLogin(){
    var uname = document.getElementById('f-login-user').value.trim().toLowerCase();
    var pass = document.getElementById('f-login-pass').value;
    document.getElementById('login-error').style.display = 'none';
    if(!uname || !pass){ showLoginError('Informe usuário e senha.'); return; }
    var btn = document.getElementById('btn-login');
    btn.disabled = true;
    try{
      var lookup = await supabaseClient.from('login_lookup').select('email').eq('login', uname).maybeSingle();
      if(lookup.error || !lookup.data){ showLoginError('Usuário ou senha inválidos.'); btn.disabled=false; return; }
      var signIn = await supabaseClient.auth.signInWithPassword({ email: lookup.data.email, password: pass });
      if(signIn.error){ showLoginError('Usuário ou senha inválidos.'); btn.disabled=false; return; }
      CURRENT_AUTH = signIn.data.session;
      await loadAllData();
      var me = STATE.users.find(function(u){ return u.username === uname; });
      if(!me || !me.active){ showLoginError('Usuário desativado. Fale com o administrador.'); await supabaseClient.auth.signOut(); btn.disabled=false; return; }
      SESSION = { userId: me.id };
      if(await mustChangePassword()){
        showForcePasswordChange(async function(){ await refreshOccurrences(); render(); });
        return;
      }
      await refreshOccurrences();
      render();
    }catch(e){
      console.error(e);
      showLoginError('Não foi possível entrar agora. Verifique sua internet e tente de novo.');
      btn.disabled=false;
    }
  }
  // "Esqueceu a senha?": a pessoa digita o e-mail cadastrado e recebe, por
  // e-mail de verdade (Supabase Auth), um link para definir uma senha nova.
  // A resposta e sempre a mesma (nao revela se o e-mail existe no sistema).
  document.getElementById('btn-forgot').addEventListener('click', function(){
    var form = document.querySelector('.login-form');
    form.innerHTML = '<p class="sub">Esqueceu a senha?</p>'
      + '<p class="small" style="margin:-8px 0 14px;line-height:1.5;color:#51607a">Digite o e-mail cadastrado. Vamos enviar um link para você definir uma senha nova.</p>'
      + '<div class="field"><label>E-mail</label><div class="input-icon">'+ICON_USER+'<input type="email" id="f-reset-email" placeholder="seu@email.com" autocomplete="email" autocapitalize="off" autocorrect="off"></div></div>'
      + '<div id="reset-msg" class="login-error" style="display:none;margin-top:4px"></div>'
      + '<button class="btn btn-primary btn-login-submit" id="btn-send-reset">Enviar link por e-mail</button>'
      + '<button type="button" class="login-forgot" id="btn-back-login" style="align-self:center;margin-top:14px">Voltar ao login</button>';
    var inp = document.getElementById('f-reset-email'); inp.focus();
    function msg(t, ok){ var m=document.getElementById('reset-msg'); m.textContent=t; m.style.display='block'; m.classList.toggle('login-ok', !!ok); }
    async function send(){
      var email = inp.value.trim();
      if(!email || email.indexOf('@')<0){ msg('Digite um e-mail válido.', false); return; }
      var b = document.getElementById('btn-send-reset'); b.disabled = true;
      try{
        await supabaseClient.auth.resetPasswordForEmail(email, { redirectTo: window.location.origin + window.location.pathname });
        msg('Se esse e-mail estiver cadastrado, enviamos um link para redefinir a senha. Confira também a caixa de spam.', true);
      }catch(e){
        // Mesmo num erro de rede, não damos pista se o e-mail existe ou não.
        msg('Se esse e-mail estiver cadastrado, enviamos um link para redefinir a senha. Confira também a caixa de spam.', true);
      }
      b.disabled = false;
    }
    document.getElementById('btn-send-reset').addEventListener('click', send);
    inp.addEventListener('keydown', function(e){ if(e.key==='Enter'){ e.preventDefault(); send(); } });
    document.getElementById('btn-back-login').addEventListener('click', renderLogin);
  });
  document.getElementById('btn-login').addEventListener('click', doLogin);
  document.getElementById('f-login-user').addEventListener('keydown', function(e){ if(e.key==='Enter'){ e.preventDefault(); document.getElementById('f-login-pass').focus(); } });
  document.getElementById('f-login-pass').addEventListener('keydown', function(e){ if(e.key==='Enter'){ e.preventDefault(); doLogin(); } });
}

/* ============ REDEFINIR SENHA (link por e-mail) ============
   Depois que a pessoa clica no link do e-mail de "Esqueceu a senha?", o
   Supabase Auth detecta sozinho os dados na URL e dispara o evento
   'PASSWORD_RECOVERY' (ouvido logo no início deste arquivo). Esta tela
   pede a senha nova e chama updateUser — sem precisar de senha atual,
   já que a pessoa chegou aqui autenticada pelo link do e-mail. */
function renderSetNewPassword(){
  var root = document.getElementById('root');
  var html = '<div id="login-screen"'+(LOGIN_CLARO?' class="login-light"':'')+'>'
        + '<img class="login-logo-top" src="assets/'+(LOGIN_CLARO?'logo.jpg':'logo.png')+'" alt="Darvik Logistics &amp; Technology">'
        + '<div class="login-system">Controle de estoque</div>'
        + '<div class="login-layout"><div class="login-brand">'
        + '<div class="login-hello">Quase lá</div><h1 class="login-welcome">Nova senha</h1>'
        + '<div class="login-slogan">Conectando o Micro ao Macro</div>'
        + '</div>';
  html += '<div class="login-form">';
  html += '<p class="sub">Defina sua nova senha</p>';
  html += '<div class="field"><label>Nova senha</label><div class="input-icon"><input type="password" id="f-newpw-1" placeholder="Mínimo 6 caracteres" autocomplete="new-password"></div></div>';
  html += '<div class="field"><label>Confirmar nova senha</label><div class="input-icon"><input type="password" id="f-newpw-2" placeholder="Repita a senha" autocomplete="new-password"></div></div>';
  html += '<div id="newpw-msg" class="login-error" style="display:none"></div>';
  html += '<button class="btn btn-primary btn-login-submit" id="btn-save-newpw">Salvar nova senha</button>';
  html += '</div></div></div>';
  root.innerHTML = html;
  function msg(t){ var m=document.getElementById('newpw-msg'); m.textContent=t; m.style.display='block'; }
  document.getElementById('btn-save-newpw').addEventListener('click', async function(){
    var p1 = document.getElementById('f-newpw-1').value, p2 = document.getElementById('f-newpw-2').value;
    if(p1.length < 6){ msg('A senha precisa ter pelo menos 6 caracteres.'); return; }
    if(p1 !== p2){ msg('As senhas não coincidem.'); return; }
    var b = document.getElementById('btn-save-newpw'); b.disabled = true; b.textContent = 'Salvando…';
    try{
      var r = await supabaseClient.auth.updateUser({ password: p1 });
      if(r.error) throw r.error;
      RECOVERY_MODE = false;
      await supabaseClient.auth.signOut();
      SESSION = null; CURRENT_AUTH = null;
      renderLogin();
      toast('Senha redefinida! Faça login com sua nova senha.','good');
    }catch(e){
      b.disabled = false; b.textContent = 'Salvar nova senha';
      msg('Não foi possível salvar a nova senha agora.'+errDetail(e));
    }
  });
}

/* ============ MAIN RENDER DISPATCH ============ */
var PAGE_TITLES = {
  dashboard:'Dashboard', produtos:'Produtos', categorias:'Categorias', localizacoes:'Localizações',
  fornecedores:'Fornecedores', clientes:'Clientes',
  compras:'Pedidos de compra', recebimento:'Recebimento', estoque:'Estoque atual', movimentacoes:'Movimentações',
  'consulta-estoque':'Consulta de estoque',
  vendas:'Pedidos de venda',
  pagamento:'Pagamento (loja física)', expedicao:'Expedição (vendas online)', usuarios:'Usuários', historico:'Histórico / auditoria',
  'estoque-gestao':'Estoque (gestão)', 'vendas-faturamento':'Vendas e faturamento', 'filas-pendentes':'Filas pendentes', ocorrencias:'Ocorrências',
  divergencias:'Divergências', ocorrencias_vendas:'Ocorrências',
  'dash-produtos':'Produtos cadastrados', 'dash-produto':'Ficha do produto', 'dash-localizacoes':'Localizações',
  'dash-sem-estoque':'Produtos sem estoque', 'dash-vendas-ativas':'Pedidos de venda ativos'
};

function render(){
  if(FORCING_PW || RECOVERY_MODE) return;
  if(!SESSION || !currentUser()){ renderLogin(); return; }
  var path = currentPath();
  var seg = path.split('/').filter(Boolean);
  var base = seg[0] || 'dashboard';
  if(!PAGE_TITLES[base]) base = 'dashboard';

  if(!canAccessRoute(base)){
    toast('Você não tem acesso a esta área.','bad');
    if(location.hash !== '#/dashboard'){ location.hash = '#/dashboard'; return; }
    base = 'dashboard';
  }

  var needsShell = !document.getElementById('sidebar');
  if(needsShell) renderShell();
  else {
    document.querySelectorAll('.nav-link').forEach(function(a){ a.classList.remove('active'); });
    var activeLink = document.querySelector('a[href="#/'+base+'"]');
    if(activeLink) activeLink.classList.add('active');
    NAV_GROUPS.forEach(function(g){ g.items.forEach(function(it){
      if(!canAccessRoute(it.path) || !it.count) return;
      var a = document.querySelector('a[href="#/'+it.path+'"]');
      if(!a) return;
      var val = it.count();
      var badge = a.querySelector('.nav-count');
      if(val){
        if(!badge){ badge = document.createElement('span'); badge.className = 'nav-count'; a.appendChild(badge); }
        badge.textContent = val;
      } else if(badge){
        badge.remove();
      }
    });});
    var who = document.querySelector('.session-box .who');
    if(who) who.textContent = currentUser().name;
  }
  document.getElementById('page-title').innerHTML = (NAV_ICONS[base]||'') + '<span>'+esc(PAGE_TITLES[base])+'</span>';

  var view = document.getElementById('view');
  var fn = ROUTES[base];
  view.innerHTML = fn ? fn(seg.slice(1)) : '<div class="empty-state">Página não encontrada.</div>';
  var after = ROUTES[base+'__after'];
  if(after) after(seg.slice(1));
}

/* ============ GENERIC UI HELPERS ============ */
function selectOptions(items, valueKey, labelFn, selected){
  return items.map(function(it){
    var v = it[valueKey];
    return '<option value="'+esc(v)+'"'+(String(selected)===String(v)?' selected':'')+'>'+esc(labelFn(it))+'</option>';
  }).join('');
}
function statusBadge(status){
  var map = {
    AGUARDANDO_RECEBIMENTO:['warn','Aguardando recebimento'], RECEBIMENTO_COM_DIVERGENCIA:['bad','Divergência no recebimento'],
    RECEBIDO:['info','Recebido'], ARMAZENADO:['accent','Armazenado'], CONCLUIDO:['good','Concluído'], CANCELADO:['bad','Cancelado'],
    AGUARDANDO_SEPARACAO:['warn','Aguardando separação'], EM_SEPARACAO:['accent','Em separação'], SEPARADO:['info','Separado'],
    EM_CONFERENCIA:['accent','Em conferência'], CONFERIDO:['info','Conferido'],
    AGUARDANDO_PAGAMENTO:['warn','Aguardando pagamento'], PAGO:['good','Pago'],
    AGUARDANDO_EXPEDICAO:['warn','Aguardando expedição'], ENVIADO:['accent','Enviado'], ENTREGUE:['good','Entregue'],
    PENDENTE:['warn','Pendente']
  };
  var m = map[status] || ['info', status];
  return '<span class="badge badge-'+m[0]+'">'+esc(m[1])+'</span>';
}
function emptyState(msg, actionHtml){
  return '<div class="empty-state">'+esc(msg)+(actionHtml? '<div>'+actionHtml+'</div>':'')+'</div>';
}

/* ============ QR CODE ============ */
var QR_LIB_STATE = 'idle'; /* idle | loading | ready | failed */
var QR_LIB_QUEUE = [];
function ensureQrLib(cb){
  if(QR_LIB_STATE==='ready'){ cb(true); return; }
  if(QR_LIB_STATE==='failed'){ cb(false); return; }
  QR_LIB_QUEUE.push(cb);
  if(QR_LIB_STATE==='loading') return;
  QR_LIB_STATE='loading';
  var s = document.createElement('script');
  s.src = 'https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js';
  s.onload = function(){ QR_LIB_STATE='ready'; QR_LIB_QUEUE.forEach(function(f){f(true);}); QR_LIB_QUEUE=[]; };
  s.onerror = function(){ QR_LIB_STATE='failed'; QR_LIB_QUEUE.forEach(function(f){f(false);}); QR_LIB_QUEUE=[]; };
  document.head.appendChild(s);
}
function mountQr(elId, text){
  var el = document.getElementById(elId);
  if(!el) return;
  ensureQrLib(function(ok){
    el = document.getElementById(elId);
    if(!el) return;
    if(ok && window.QRCode){
      el.innerHTML='';
      try{ new QRCode(el, { text:text, width:128, height:128, correctLevel: QRCode.CorrectLevel.M }); }
      catch(e){ el.innerHTML = '<div class="small muted">QR indisponível</div>'; }
    } else {
      el.innerHTML = '<div class="small muted">QR indisponível offline — use o código abaixo</div>';
    }
  });
}
function qrBoxHtml(elId, code, displayText){
  return '<div class="qr-box"><div id="'+elId+'"></div><div class="qr-label">'+esc(displayText!==undefined&&displayText!==null?displayText:code)+'</div></div>';
}

/* ============ IMPRESSÃO DE ETIQUETAS EM PDF (visualizar/baixar/imprimir) ============
   A usuária pediu explicitamente um PDF de verdade: ao clicar em "gerar
   etiquetas", ela quer ver um PDF pronto, com a opção de baixar ou só
   visualizar para imprimir — um único caminho que funciona tanto para
   impressora comum (A4) quanto térmica.
   A solução tem duas partes que trabalham juntas:
   1) O PDF é gerado inteiramente no navegador com jsPDF (biblioteca carregada
      via CDN) e embutido diretamente no modal aberto, dentro de um <iframe>
      apontando para um Blob local (URL.createObjectURL) — o próprio
      visualizador de PDF nativo do navegador assume dali em diante, cobrindo
      sempre a opção de VISUALIZAR/IMPRIMIR (o visualizador embutido tem seus
      próprios controles de zoom/impressão). Isso não depende de
      window.print() nem de window.open(), então funciona mesmo dentro do
      sandbox do iframe do Artifact publicado, que não tem allow-modals/
      allow-popups (ver `showPrintPreview` mais abaixo para o histórico dessa
      investigação).
   2) Para BAIXAR o arquivo, um link comum <a download> não funciona dentro
      desse mesmo sandbox (falta allow-downloads — o visualizador de Artifact
      nunca concede essa permissão a links/downloads disparados por script,
      nem mesmo para Blob URLs). Por isso o botão "Baixar PDF" tenta primeiro
      a capacidade nativa `downloads` da plataforma
      (claude.use('downloads') -> downloads.save({filename, data})), que é o
      único caminho da plataforma para entregar um arquivo de verdade ao
      navegador do usuário a partir de um Artifact publicado. Se essa
      capacidade não estiver disponível nesta visualização (ex.: fora do
      Artifact publicado, ou versão antiga do app do usuário), o botão cai de
      volta no link <a download> tradicional — que pelo menos não quebra nada
      e pode funcionar em contextos sem esse sandbox.
   Só se o QR Code ou o jsPDF não carregarem (ex.: falha de rede) é que o
   sistema cai de volta no mecanismo antigo de pré-visualização em HTML com
   instrução manual de Ctrl+P/Cmd+P (`printQrLabels`/`printAllQrLabels` +
   `showPrintPreview`), para nunca deixar a usuária sem nenhuma forma de
   imprimir. */
/* Capacidade `downloads` da plataforma — resolvida uma única vez (o
   resultado fica em cache) e passada adiante para showPdfPreview() no
   momento em que o botão "Baixar PDF" é montado, para que o clique decida
   sincronamente qual caminho usar (downloads.save() vs. <a download> comum)
   em vez de descobrir isso de forma assíncrona dentro do próprio handler de
   clique (o que impediria cancelar a ação padrão do link a tempo). */
var DOWNLOADS_NS; /* undefined=não resolvido ainda, null=indisponível, objeto=pronto */
function ensureDownloadsCapability(cb){
  if(DOWNLOADS_NS !== undefined){ cb(DOWNLOADS_NS); return; }
  if(!window.claude || typeof window.claude.use !== 'function'){ DOWNLOADS_NS = null; cb(null); return; }
  window.claude.use('downloads').then(function(ns){ DOWNLOADS_NS = ns || null; cb(DOWNLOADS_NS); })
    .catch(function(){ DOWNLOADS_NS = null; cb(null); });
}
var JSPDF_LIB_STATE = 'idle'; /* idle | loading | ready | failed */
var JSPDF_LIB_QUEUE = [];
function ensureJsPdf(cb){
  if(JSPDF_LIB_STATE==='ready'){ cb(true); return; }
  if(JSPDF_LIB_STATE==='failed'){ cb(false); return; }
  JSPDF_LIB_QUEUE.push(cb);
  if(JSPDF_LIB_STATE==='loading') return;
  JSPDF_LIB_STATE='loading';
  var s = document.createElement('script');
  s.src = 'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js';
  s.onload = function(){ JSPDF_LIB_STATE='ready'; JSPDF_LIB_QUEUE.forEach(function(f){f(true);}); JSPDF_LIB_QUEUE=[]; };
  s.onerror = function(){ JSPDF_LIB_STATE='failed'; JSPDF_LIB_QUEUE.forEach(function(f){f(false);}); JSPDF_LIB_QUEUE=[]; };
  document.head.appendChild(s);
}
/* Renderiza o QR (mesmo texto/código para todas as etiquetas de um lote) uma
   única vez num canvas oculto e devolve a imagem como data URL PNG, pronta
   para ser inserida no PDF com doc.addImage(). */
function getQrDataUrl(text, sizePx, cb){
  ensureQrLib(function(ok){
    if(!ok || !window.QRCode){ cb(null); return; }
    var tmp = document.createElement('div');
    tmp.style.cssText = 'position:absolute;left:-9999px;top:-9999px;';
    document.body.appendChild(tmp);
    try{
      new QRCode(tmp, { text:text, width:sizePx, height:sizePx, correctLevel: QRCode.CorrectLevel.M });
      setTimeout(function(){
        var url = null;
        var canvas = tmp.querySelector('canvas');
        try{
          if(canvas) url = canvas.toDataURL('image/png');
          else { var img = tmp.querySelector('img'); if(img && img.src) url = img.src; }
        }catch(e){ url = null; }
        if(tmp.parentNode) tmp.parentNode.removeChild(tmp);
        cb(url);
      }, 60);
    }catch(e){
      if(tmp.parentNode) tmp.parentNode.removeChild(tmp);
      cb(null);
    }
  });
}
function sanitizeFileNamePart(s){
  return String(s||'').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g,'').replace(/[^a-z0-9]+/g,'-').replace(/(^-+|-+$)/g,'') || 'etiqueta';
}
/* Folha A4 em grade 3x7 (21 etiquetas por página), formato comum de folha de
   etiquetas adesivas — cada célula recebe o mesmo QR Code, nome e SKU. */
function buildA4LabelsPdf(qrDataUrl, qty, name, sku){
  var jsPDF = window.jspdf.jsPDF;
  var doc = new jsPDF({ unit:'mm', format:'a4' });
  var margin = 10, cols = 3, rows = 7;
  var cellW = (210 - margin*2) / cols, cellH = (297 - margin*2) / rows;
  var qrSize = Math.min(cellW, cellH) * 0.55;
  var perPage = cols*rows;
  for(var i=0;i<qty;i++){
    var pos = i % perPage;
    if(i>0 && pos===0) doc.addPage();
    var col = pos % cols, row = Math.floor(pos/cols);
    var cellX = margin + col*cellW, cellY = margin + row*cellH;
    doc.setDrawColor(210); doc.setLineWidth(0.2);
    doc.rect(cellX+1, cellY+1, cellW-2, cellH-2);
    var qrX = cellX + (cellW-qrSize)/2, qrY = cellY + 2;
    doc.addImage(qrDataUrl, 'PNG', qrX, qrY, qrSize, qrSize);
    var textY = qrY + qrSize + 4;
    doc.setFontSize(8);
    doc.text(String(name).substring(0,40), cellX+cellW/2, textY, {align:'center', maxWidth: cellW-4});
    if(sku){ doc.setFontSize(7); doc.text(String(sku), cellX+cellW/2, textY+3.6, {align:'center', maxWidth: cellW-4}); }
  }
  return doc;
}
/* Etiqueta térmica: uma página por etiqueta, no tamanho exato do rolo, para
   que a impressora térmica corte/avance corretamente entre cada uma. */
function buildThermalLabelsPdf(qrDataUrl, qty, thermalWidthMm, name, sku){
  var jsPDF = window.jspdf.jsPDF;
  var w = Number(thermalWidthMm)||58;
  var labelH = Math.round(w*0.85) + 16;
  var doc = new jsPDF({ unit:'mm', format:[w, labelH] });
  var qrSize = w*0.7;
  for(var i=0;i<qty;i++){
    if(i>0) doc.addPage([w, labelH]);
    var qrX = (w-qrSize)/2;
    doc.addImage(qrDataUrl, 'PNG', qrX, 2, qrSize, qrSize);
    doc.setFontSize(Math.max(6, Math.min(9, w/8)));
    doc.text(String(name).substring(0,40), w/2, qrSize+7, {align:'center', maxWidth: w-4});
    if(sku) doc.text(String(sku), w/2, qrSize+11.5, {align:'center', maxWidth: w-4});
  }
  return doc;
}
/* Objeto URL do PDF mostrado por último — revogado antes de criar um novo,
   para não vazar memória a cada etiqueta gerada. */
var CURRENT_PDF_URL = null;
/* Embute o PDF já gerado (objeto jsPDF) dentro do modal atualmente aberto,
   num <iframe> apontando para um Blob local — cobre sempre a opção de
   visualizar/imprimir, via os próprios controles do visualizador de PDF do
   navegador. Para a opção de baixar, o botão "Baixar PDF" usa a capacidade
   `downloads` da plataforma quando `downloadsNs` foi resolvido (ver
   ensureDownloadsCapability acima); se não, cai para um <a download>
   comum. `downloadsNs` é passado pronto pelo chamador (generateAndShow*)
   porque essa resolução é assíncrona e precisa terminar ANTES do botão ser
   montado, para o clique poder decidir de forma síncrona qual caminho usar. */
function showPdfPreview(doc, filename, qty, downloadsNs){
  var modal = document.querySelector('.modal');
  var old = document.getElementById('print-preview-inline');
  if(old) old.remove();
  if(CURRENT_PDF_URL){ try{ URL.revokeObjectURL(CURRENT_PDF_URL); }catch(e){} CURRENT_PDF_URL = null; }
  var blob = doc.output('blob');
  var url = URL.createObjectURL(blob);
  CURRENT_PDF_URL = url;
  if(!modal) return;
  var wrap = document.createElement('div');
  wrap.id = 'print-preview-inline';
  wrap.style.marginTop = '14px';
  var banner = document.createElement('div');
  banner.className = 'readonly-banner';
  banner.style.background = 'var(--accent-bg)'; banner.style.color = 'var(--accent)'; banner.style.borderColor = 'var(--accent)';
  banner.innerHTML = '<strong>PDF com '+qty+' etiqueta(s) pronto.</strong> Use o botão "Baixar PDF" abaixo para baixar o arquivo, ou os controles do próprio visualizador para imprimir — funciona tanto para impressora comum (A4) quanto térmica.';
  wrap.appendChild(banner);
  var actions = document.createElement('div');
  actions.style.cssText = 'margin:8px 0';
  var dl = document.createElement('a');
  dl.href = url; dl.download = filename; dl.className = 'btn btn-sm';
  dl.textContent = '⬇ Baixar PDF';
  if(downloadsNs){
    dl.addEventListener('click', function(e){
      e.preventDefault();
      downloadsNs.save({ filename: filename, data: blob }).then(function(){
        toast('PDF baixado — '+qty+' etiqueta(s) prontas para imprimir.','good');
      }).catch(function(err){
        var errCode = err && err.code;
        if(errCode==='declined') return; /* a usuária cancelou a caixa de confirmação — nada a fazer */
        toast('Não deu pra baixar automaticamente — use os controles do visualizador de PDF abaixo.','bad');
      });
    });
  }
  actions.appendChild(dl);
  wrap.appendChild(actions);
  var frame = document.createElement('iframe');
  frame.src = url;
  frame.title = 'Pré-visualização do PDF de etiquetas';
  frame.style.cssText = 'width:100%;height:420px;border:1px solid var(--border);border-radius:10px;background:#fff';
  wrap.appendChild(frame);
  var foot = modal.querySelector('.modal-foot');
  if(foot) modal.insertBefore(wrap, foot); else modal.appendChild(wrap);
  try{ wrap.scrollIntoView({behavior:'smooth', block:'nearest'}); }catch(e){}
}
/* Ponto de entrada principal para gerar/mostrar etiquetas de um único código
   (recebimento item a item, ou localização): monta o PDF e o embute no modal
   via showPdfPreview(); só cai para o mecanismo antigo (printQrLabels) se o
   QR Code ou o jsPDF não carregarem. Resolve a capacidade `downloads` em
   paralelo com QR/jsPDF (não depende dela para gerar o PDF em si — só o
   botão de baixar decide, depois, se usa essa capacidade ou o <a download>). */
function generateAndShowLabelsPdf(code, qty, layout, thermalWidthMm, name, sku){
  qty = Math.max(1, Math.min(500, Math.floor(Number(qty))||0));
  name = name || ''; sku = sku || '';
  ensureDownloadsCapability(function(downloadsNs){
    getQrDataUrl(code, 300, function(qrDataUrl){
      if(!qrDataUrl){ printQrLabels(code, qty, layout, thermalWidthMm, name, sku); return; }
      ensureJsPdf(function(pdfOk){
        if(!pdfOk || !window.jspdf || !window.jspdf.jsPDF){ printQrLabels(code, qty, layout, thermalWidthMm, name, sku); return; }
        var doc;
        try{
          doc = (layout==='a4') ? buildA4LabelsPdf(qrDataUrl, qty, name, sku) : buildThermalLabelsPdf(qrDataUrl, qty, thermalWidthMm, name, sku);
        }catch(e){ printQrLabels(code, qty, layout, thermalWidthMm, name, sku); return; }
        var fname = 'etiquetas-'+sanitizeFileNamePart(sku||name)+'-'+qty+'un.pdf';
        toast('PDF gerado — '+qty+' etiqueta(s).','good');
        showPdfPreview(doc, fname, qty, downloadsNs);
      });
    });
  });
}

/* ============ IMPRESSÃO EM LOTE (todos os itens de uma vez) ============
   Atalho pedido pela usuária: no recebimento, depois de conferir todos os
   itens do pedido, ela queria uma opção, no final, de imprimir de uma vez
   as etiquetas de QR Code de TODOS os itens — em vez de precisar entrar de
   novo, item por item, na etapa "Imprimir QR Codes" de cada um (que já
   existe e continua funcionando igual, caso prefira imprimir aos poucos).
   `entries`: [{code, qty, name, sku}] — um por item do pedido. Mesma lógica
   do caminho individual: gera um único PDF (via jsPDF) com as etiquetas de
   todos os itens e o embute no modal (showPdfPreview) e, só se o QR Code ou
   o jsPDF não carregarem, cai para a pré-visualização em tela com instrução
   de impressão manual (Ctrl+P/Cmd+P). */
function buildMultiLabelsPdf(layout, thermalWidthMm, entries){
  var jsPDF = window.jspdf.jsPDF;
  var doc;
  if(layout==='a4'){
    doc = new jsPDF({ unit:'mm', format:'a4' });
    var margin=10, cols=3, rows=7;
    var cellW=(210-margin*2)/cols, cellH=(297-margin*2)/rows;
    var qrSize = Math.min(cellW,cellH)*0.55;
    var perPage = cols*rows, count=0;
    entries.forEach(function(entry){
      for(var i=0;i<entry.qty;i++){
        var pos = count % perPage;
        if(count>0 && pos===0) doc.addPage();
        var col=pos%cols, row=Math.floor(pos/cols);
        var cellX=margin+col*cellW, cellY=margin+row*cellH;
        doc.setDrawColor(210); doc.setLineWidth(0.2);
        doc.rect(cellX+1, cellY+1, cellW-2, cellH-2);
        var qrX=cellX+(cellW-qrSize)/2, qrY=cellY+2;
        doc.addImage(entry.qrDataUrl, 'PNG', qrX, qrY, qrSize, qrSize);
        var textY=qrY+qrSize+4;
        doc.setFontSize(8);
        doc.text(String(entry.name).substring(0,40), cellX+cellW/2, textY, {align:'center', maxWidth:cellW-4});
        if(entry.sku){ doc.setFontSize(7); doc.text(String(entry.sku), cellX+cellW/2, textY+3.6, {align:'center', maxWidth:cellW-4}); }
        count++;
      }
    });
  } else {
    var w = Number(thermalWidthMm)||58;
    var labelH = Math.round(w*0.85)+16;
    doc = new jsPDF({ unit:'mm', format:[w,labelH] });
    var qrSize = w*0.7, first=true;
    entries.forEach(function(entry){
      for(var i=0;i<entry.qty;i++){
        if(!first) doc.addPage([w,labelH]);
        first=false;
        var qrX=(w-qrSize)/2;
        doc.addImage(entry.qrDataUrl, 'PNG', qrX, 2, qrSize, qrSize);
        doc.setFontSize(Math.max(6, Math.min(9, w/8)));
        doc.text(String(entry.name).substring(0,40), w/2, qrSize+7, {align:'center', maxWidth:w-4});
        if(entry.sku) doc.text(String(entry.sku), w/2, qrSize+11.5, {align:'center', maxWidth:w-4});
      }
    });
  }
  return doc;
}
function getQrDataUrlsForEntries(items, sizePx, cb){
  var results = [], i = 0;
  function next(){
    if(i>=items.length){ cb(results); return; }
    var it = items[i];
    getQrDataUrl(it.code, sizePx, function(url){
      results.push({ qrDataUrl:url, qty: Math.max(1,Math.min(500,Math.floor(Number(it.qty))||0)), name: it.name||'', sku: it.sku||'' });
      i++; next();
    });
  }
  next();
}
/* Fallback (pré-visualização em tela): igual ao printQrLabels de um item só,
   mas monta as etiquetas de todos os itens numa única área de impressão, com
   o QR de cada etiqueta codificando o código do respectivo item. */
function printAllQrLabels(items, layout, thermalWidthMm){
  items = items.filter(function(it){ return it.qty>0; });
  if(items.length===0){ toast('Nenhum item recebido para imprimir.','bad'); return; }
  var area = document.getElementById('print-area');
  if(!area){ area = document.createElement('div'); area.id='print-area'; document.body.appendChild(area); }
  var pageStyle = document.getElementById('print-page-style');
  if(!pageStyle){ pageStyle = document.createElement('style'); pageStyle.id='print-page-style'; document.head.appendChild(pageStyle); }
  var thermalPx = (Number(thermalWidthMm)||58) * 2;
  var labelsHtml = '', codesByIndex = [], globalIdx = 0, totalQty = 0;
  items.forEach(function(it){
    var qty = Math.max(1, Math.min(500, Math.floor(Number(it.qty))||0));
    var name = it.name||'', sku = it.sku||'';
    for(var i=0;i<qty;i++){
      labelsHtml += '<div class="label-'+(layout==='a4'?'a4':'thermal')+'"><div class="label-qr" id="print-qr-'+globalIdx+'"></div><div class="label-name">'+esc(name)+'</div>'+(sku?'<div class="label-code">'+esc(sku)+'</div>':'')+'</div>';
      codesByIndex.push(it.code);
      globalIdx++; totalQty++;
    }
  });
  area.className = layout==='a4' ? 'print-sheet-a4' : 'print-sheet-thermal';
  area.innerHTML = labelsHtml;
  pageStyle.textContent = layout==='a4' ? '@page { size: A4; margin: 10mm; }' : '@page { size: '+(Number(thermalWidthMm)||58)+'mm auto; margin: 2mm; }';
  ensureQrLib(function(ok){
    codesByIndex.forEach(function(code, i){
      var el = document.getElementById('print-qr-'+i);
      if(!el) return;
      if(ok && window.QRCode){
        try{ new QRCode(el, { text: code, width: layout==='a4'?110:thermalPx, height: layout==='a4'?110:thermalPx, correctLevel: QRCode.CorrectLevel.M }); }
        catch(e){ el.textContent = code; }
      } else { el.textContent = code; }
    });
    setTimeout(function(){ showPrintPreview(totalQty); }, 150);
  });
}
function generateAndShowBatchLabelsPdf(items, layout, thermalWidthMm){
  items = items.filter(function(it){ return it.qty>0; });
  if(items.length===0){ toast('Nenhum item recebido para imprimir.','bad'); return; }
  ensureDownloadsCapability(function(downloadsNs){
    getQrDataUrlsForEntries(items, 300, function(entries){
      if(entries.some(function(e){ return !e.qrDataUrl; })){ printAllQrLabels(items, layout, thermalWidthMm); return; }
      ensureJsPdf(function(pdfOk){
        if(!pdfOk || !window.jspdf || !window.jspdf.jsPDF){ printAllQrLabels(items, layout, thermalWidthMm); return; }
        var doc;
        try{ doc = buildMultiLabelsPdf(layout, thermalWidthMm, entries); }
        catch(e){ printAllQrLabels(items, layout, thermalWidthMm); return; }
        var totalQty = entries.reduce(function(s,e){ return s+e.qty; }, 0);
        var fname = 'etiquetas-recebimento-'+totalQty+'un.pdf';
        toast('PDF gerado — '+totalQty+' etiqueta(s).','good');
        showPdfPreview(doc, fname, totalQty, downloadsNs);
      });
    });
  });
}

/* ============ DASHBOARD ============ */
function isToday(ts){
  if(!ts) return false;
  var d = new Date(ts), now = new Date();
  return d.getFullYear()===now.getFullYear() && d.getMonth()===now.getMonth() && d.getDate()===now.getDate();
}

/* ============ VISÃO GERAL — helpers compartilhados (Versão 25) ============
   Extraídos do antigo Dashboard monolítico para serem reaproveitados tanto
   pelos KPIs clicáveis do Dashboard quanto pelas novas telas de gestão
   (Estoque (gestão), Vendas e faturamento, Filas pendentes), todas no menu
   "Visão geral". Nenhuma dessas funções muda dado nenhum — são só consultas,
   igual já valia para o Dashboard antigo. */
function outOfStockProducts(){
  var list = [];
  STATE.products.forEach(function(p){ if(totalStockForProduct(p.id)===0) list.push(p); });
  return list;
}
function activeSalesOrders(){
  return STATE.salesOrders.filter(function(o){ return o.status!=='CONCLUIDO' && o.status!=='CANCELADO'; });
}
function pendingRecebimentoList(){ return STATE.purchaseOrders.filter(function(p){return p.status==='AGUARDANDO_RECEBIMENTO' || p.status==='RECEBIMENTO_COM_DIVERGENCIA';}); }
function pendingArmazenagemList(){ return STATE.storageTasks.filter(function(t){return t.status==='PENDENTE';}); }
function pendingSeparacaoList(){ return STATE.salesOrders.filter(function(o){return o.status==='AGUARDANDO_SEPARACAO' || o.status==='EM_SEPARACAO';}); }
function pendingConferenciaList(){ return STATE.salesOrders.filter(function(o){return o.status==='EM_CONFERENCIA';}); }
function pendingPagamentoList(){ return STATE.salesOrders.filter(function(o){return o.status==='AGUARDANDO_PAGAMENTO';}); }
function pendingExpedicaoList(){ return STATE.salesOrders.filter(function(o){return o.status==='AGUARDANDO_EXPEDICAO';}); }

/* Modal genérico de "detalhe de gestão": título + corpo + só um botão de
   fechar (sem ação nenhuma — é só leitura, de propósito, para o gestor
   consultar sem poder "fazer o trabalho" do funcionário por aqui). */
function kpiModalOpen(title, bodyHtml){
  var html = '<div class="modal-head"><h3>'+esc(title)+'</h3><button class="modal-close" onclick="closeModal()">×</button></div>';
  html += bodyHtml;
  html += '<div class="modal-foot"><button class="btn" onclick="closeModal()">Fechar</button></div>';
  openModal(html, {wide:true});
}
function salesQueueModalBody(list, note){
  if(list.length===0) return null;
  var body = note ? '<p class="small muted mb0">'+esc(note)+'</p>' : '';
  body += '<div class="table-wrap mt8"><table><thead><tr><th>Código</th><th>Canal</th><th>Cliente</th><th>Prioridade</th><th></th></tr></thead><tbody>';
  list.slice().reverse().forEach(function(o){
    var cus = findCustomer(o.customerId);
    body += '<tr><td class="code-cell">'+esc(o.code)+'</td><td>'+(o.channel==='LOJA'?'Loja física':'Online')+'</td><td>'+(cus?esc(cus.name):'Consumidor')+'</td><td>'+(o.priority==='ALTA'?'<span class="badge badge-bad">Alta</span>':'<span class="badge badge-info">Normal</span>')+'</td><td class="right"><a class="btn btn-sm" href="#/vendas/'+o.id+'" onclick="closeModal()">Ver</a></td></tr>';
  });
  body += '</tbody></table></div>';
  return body;
}

/* ---- detalhe de cada fila pendente ---- */
function openFilaRecebimento(){
  var list = pendingRecebimentoList();
  var body;
  if(list.length===0) body = emptyState('Nenhum pedido de compra aguardando recebimento.');
  else {
    body = '<div class="table-wrap"><table><thead><tr><th>Código</th><th>Fornecedor</th><th>Status</th><th></th></tr></thead><tbody>';
    list.slice().reverse().forEach(function(p){
      var sup = findSupplier(p.supplierId);
      body += '<tr><td class="code-cell">'+esc(p.code)+'</td><td>'+(sup?esc(sup.name):'—')+'</td><td>'+statusBadge(p.status)+'</td><td class="right"><a class="btn btn-sm" href="#/compras/'+p.id+'" onclick="closeModal()">Ver</a></td></tr>';
    });
    body += '</tbody></table></div>';
  }
  kpiModalOpen('Aguardando recebimento ('+list.length+')', body);
}
function openFilaArmazenagem(){
  var list = pendingArmazenagemList();
  var body;
  if(list.length===0) body = emptyState('Nenhuma tarefa de armazenagem pendente.');
  else {
    body = '<p class="small muted mb0">Armazenagem é feita no sistema coletor — esta é só a visão de gestão.</p>';
    body += '<div class="table-wrap mt8"><table><thead><tr><th>Produto</th><th>Qtd. pendente</th><th>Local sugerido</th><th>Pedido de compra</th></tr></thead><tbody>';
    list.forEach(function(t){
      var po = findPO(t.poId);
      body += '<tr><td>'+esc(productLabel(t.productId,t.variationId))+'</td><td class="qty">'+t.qtyPending+'</td><td>'+(t.suggestedLocationId?esc(locationLabel(t.suggestedLocationId)):'—')+'</td><td>'+(po?'<a href="#/compras/'+po.id+'" onclick="closeModal()">'+esc(po.code)+'</a>':'—')+'</td></tr>';
    });
    body += '</tbody></table></div>';
  }
  kpiModalOpen('Aguardando armazenagem ('+list.length+')', body);
}
function openFilaSeparacao(){
  var list = pendingSeparacaoList();
  var body = salesQueueModalBody(list, 'Separação é feita no sistema coletor — esta é só a visão de gestão.') || emptyState('Nenhum pedido na fila de separação.');
  kpiModalOpen('Fila de separação ('+list.length+')', body);
}
function openFilaConferencia(){
  var list = pendingConferenciaList();
  var body = salesQueueModalBody(list, 'Conferência é feita no sistema coletor — esta é só a visão de gestão.') || emptyState('Nenhum pedido aguardando conferência.');
  kpiModalOpen('Aguardando conferência ('+list.length+')', body);
}
function openFilaPagamento(){
  var list = pendingPagamentoList();
  var body = salesQueueModalBody(list) || emptyState('Nenhum pedido aguardando pagamento.');
  kpiModalOpen('Aguardando pagamento ('+list.length+')', body);
}
function openFilaExpedicao(){
  var list = pendingExpedicaoList();
  var body = salesQueueModalBody(list) || emptyState('Nenhum pedido aguardando expedição.');
  kpiModalOpen('Aguardando expedição ('+list.length+')', body);
}

/* ============ DASHBOARD (Versão 26 — KPIs abrem tela cheia) ============
   A pedido da usuária: cada KPI agora é um link que abre uma tela cheia de
   gestão (igual às telas do menu), não mais um modal. "Vendas hoje" e
   "Faturamento hoje" saíram daqui porque já têm tela própria dedicada em
   "Vendas e faturamento" (ver ROUTES['vendas-faturamento'] abaixo, que ganhou
   o detalhe que estava nesses dois KPIs). Restam 4 KPIs + Movimentações
   recentes + Atividade recente. */
ROUTES.dashboard = function(){
  var lowStockCount = outOfStockProducts().length;
  var activeOrdersCount = activeSalesOrders().length;

  var html = '';
  html += '<div class="kpi-row">';
  html += '<a class="kpi" href="#/dash-produtos"><div class="label">Produtos cadastrados</div><div class="value">'+STATE.products.length+'</div><span class="hint">Ver lista →</span></a>';
  html += '<a class="kpi" href="#/dash-localizacoes"><div class="label">Localizações</div><div class="value">'+STATE.locations.length+'</div><span class="hint">Ver ocupação →</span></a>';
  html += '<a class="kpi warn" href="#/dash-sem-estoque"><div class="label">Produtos sem estoque</div><div class="value">'+lowStockCount+'</div><span class="hint">Ver produtos →</span></a>';
  html += '<a class="kpi accent" href="#/dash-vendas-ativas"><div class="label">Pedidos de venda ativos</div><div class="value">'+activeOrdersCount+'</div><span class="hint">Ver pedidos →</span></a>';
  html += '</div>';

  html += '<div class="detail-grid">';

  html += '<div class="card"><h3>Movimentações recentes</h3>';
  if(STATE.stockMovements.length===0){ html += emptyState('Nenhuma movimentação registrada ainda.'); }
  else {
    html += '<ul class="timeline">';
    STATE.stockMovements.slice(0,8).forEach(function(m){
      html += '<li><span class="t">'+fmtDate(m.timestamp)+' · '+esc(m.userName)+'</span>'+statusMovBadge(m.type)+' '+esc(productLabel(m.productId,m.variationId))+' — '+m.quantity+' un. · '+esc(locationLabel(m.locationId))+'</li>';
    });
    html += '</ul>';
  }
  html += '</div>';

  html += '<div class="card"><h3>Atividade recente</h3>';
  if(STATE.auditLog.length===0){ html += emptyState('Nenhuma atividade registrada ainda.'); }
  else {
    html += '<ul class="timeline">';
    STATE.auditLog.slice(0,10).forEach(function(a){
      html += '<li><span class="t">'+fmtDate(a.timestamp)+' · '+esc(a.userName)+'</span>'+esc(a.action)+(a.details? ' — '+esc(a.details):'')+'</li>';
    });
    html += '</ul>';
  }
  html += '</div></div>';
  return html;
};

/* ---- telas cheias de cada KPI do Dashboard (Versão 26) ----
   Cada uma tem um link "← Voltar ao Dashboard" e segue o mesmo layout das
   telas do menu — nada de modal. "Ver" em Produtos cadastrados e Produtos
   sem estoque abre a ficha completa do produto (mesma tela de Produtos, só
   que sem a opção de editar — ver ROUTES['dash-produto'] mais abaixo). */
ROUTES['dash-produtos'] = function(){
  var html = '<div class="toolbar"><div><a href="#/dashboard" class="small">← Voltar ao Dashboard</a></div></div>';
  if(STATE.products.length===0){ html += emptyState('Nenhum produto cadastrado ainda.'); return html; }
  html += '<div class="table-wrap"><table><thead><tr><th>SKU</th><th>Produto</th><th>Categoria</th><th>Estoque total</th><th></th></tr></thead><tbody>';
  STATE.products.forEach(function(p){
    var cat = findCategory(p.categoryId);
    html += '<tr><td class="code-cell">'+esc(p.sku||'—')+'</td><td>'+esc(p.name)+'</td><td>'+(cat?esc(cat.name):'—')+'</td><td class="qty">'+totalStockForProduct(p.id)+'</td><td class="right"><a class="btn btn-sm" href="#/dash-produto/'+p.id+'">Ver</a></td></tr>';
  });
  html += '</tbody></table></div>';
  return html;
};
ROUTES['dash-sem-estoque'] = function(){
  var list = outOfStockProducts();
  var html = '<div class="toolbar"><div><a href="#/dashboard" class="small">← Voltar ao Dashboard</a></div></div>';
  if(list.length===0){ html += emptyState('Nenhum produto zerado no momento.'); return html; }
  html += '<div class="table-wrap"><table><thead><tr><th>SKU</th><th>Produto</th><th>Categoria</th><th></th></tr></thead><tbody>';
  list.forEach(function(p){
    var cat = findCategory(p.categoryId);
    html += '<tr><td class="code-cell">'+esc(p.sku||'—')+'</td><td>'+esc(p.name)+'</td><td>'+(cat?esc(cat.name):'—')+'</td><td class="right"><a class="btn btn-sm" href="#/dash-produto/'+p.id+'">Ver</a></td></tr>';
  });
  html += '</tbody></table></div>';
  return html;
};
ROUTES['dash-produto'] = function(args){
  var id = args && args[0];
  if(!id) return emptyState('Produto não encontrado.');
  return productDetailHtml(id, {readOnly:true, backHref:'#/dash-produtos', backLabel:'Voltar'});
};
ROUTES['dash-produto__after'] = function(args){
  var id = args && args[0];
  if(id) productDetailAfter(id, true);
};
ROUTES['dash-localizacoes'] = function(){
  var html = '<div class="toolbar"><div><a href="#/dashboard" class="small">← Voltar ao Dashboard</a></div></div>';
  if(STATE.locations.length===0){ html += emptyState('Nenhuma localização cadastrada ainda.'); return html; }
  var rows = STATE.locations.map(function(l){
    var occ = stockAtLocation(l.id);
    var pct = l.capacity>0 ? Math.round((occ/l.capacity)*100) : 0;
    return {l:l, occ:occ, pct:pct};
  }).sort(function(a,b){ return b.pct - a.pct; });
  html += '<p class="small muted mb0">Ordenado por ocupação — visão de gestão, sem as ações de cadastro.</p>';
  html += '<div class="table-wrap mt8"><table><thead><tr><th>Código</th><th>Corredor</th><th>Prateleira</th><th>Nível</th><th>Ocupação</th></tr></thead><tbody>';
  rows.forEach(function(r){
    var badgeClass = r.pct>=100?'badge-bad':(r.pct>=70?'badge-warn':'badge-good');
    html += '<tr><td class="code-cell">'+esc(r.l.code)+'</td><td>'+esc(r.l.corridor)+'</td><td>'+esc(r.l.shelf)+'</td><td>'+esc(r.l.level)+'</td><td class="qty">'+r.occ+' / '+r.l.capacity+' <span class="badge '+badgeClass+'">'+r.pct+'%</span></td></tr>';
  });
  html += '</tbody></table></div>';
  return html;
};
ROUTES['dash-vendas-ativas'] = function(){
  var list = activeSalesOrders();
  var html = '<div class="toolbar"><div><a href="#/dashboard" class="small">← Voltar ao Dashboard</a></div></div>';
  html += salesQueueModalBody(list) || emptyState('Nenhum pedido de venda ativo no momento.');
  return html;
};

/* ============ ESTOQUE (GESTÃO) — menu "Visão geral" (Versão 25) ============
   Diferente da tela "Estoque atual" do menu Estoque (que lista por
   localização e tem o botão "Ajustar", operacional, para o funcionário
   corrigir contagem): esta é uma visão só de leitura, por produto —
   quantidade total somando todas as localizações/variações, mais o valor
   estimado em estoque — pensada para o gestor acompanhar, não para operar. */
ROUTES['estoque-gestao'] = function(){
  var totalUnitsInStock = 0;
  STATE.stock.forEach(function(s){ totalUnitsInStock += s.quantity; });
  var distinctProductsWithStock = {};
  STATE.stock.forEach(function(s){ distinctProductsWithStock[s.productId]=true; });
  var totalValue = 0;
  STATE.products.forEach(function(p){ if(p.price) totalValue += p.price * totalStockForProduct(p.id); });

  var html = '<p class="small muted mb0">Visão de gestão do estoque atual, por produto (soma todas as localizações e variações). Para ajustar uma quantidade específica, use "Estoque atual" no menu Estoque.</p>';
  html += '<div class="kpi-row mt14">';
  html += '<div class="kpi"><div class="label">Unidades em estoque</div><div class="value">'+totalUnitsInStock+'</div></div>';
  html += '<div class="kpi"><div class="label">Produtos com estoque</div><div class="value">'+Object.keys(distinctProductsWithStock).length+' / '+STATE.products.length+'</div></div>';
  html += '<div class="kpi good"><div class="label">Valor estimado em estoque</div><div class="value">'+money(totalValue)+'</div></div>';
  html += '</div>';

  if(STATE.products.length===0){ html += emptyState('Nenhum produto cadastrado ainda.'); return html; }
  html += '<div class="table-wrap"><table><thead><tr><th>SKU</th><th>Produto</th><th>Categoria</th><th>Qtd. total</th><th>Valor estimado</th></tr></thead><tbody>';
  STATE.products.forEach(function(p){
    var cat = findCategory(p.categoryId);
    var qty = totalStockForProduct(p.id);
    html += '<tr><td class="code-cell">'+esc(p.sku||'—')+'</td><td>'+esc(p.name)+'</td><td>'+(cat?esc(cat.name):'—')+'</td><td class="qty">'+qty+(qty===0?' <span class="badge badge-bad">0</span>':'')+'</td><td>'+(p.price?money(p.price*qty):'—')+'</td></tr>';
  });
  html += '</tbody></table></div>';
  return html;
};

/* ============ VENDAS E FATURAMENTO — menu "Visão geral" (Versão 25) ======= */
ROUTES['vendas-faturamento'] = function(){
  var salesToday = STATE.salesOrders.filter(function(o){ return isToday(o.createdAt); });
  var paysToday = STATE.payments.filter(function(p){ return isToday(p.createdAt); });
  var revenueToday = paysToday.reduce(function(sum,p){ return sum+(p.amount||0); }, 0);
  var activeOrders = activeSalesOrders();

  var html = '<div class="kpi-row">';
  html += '<div class="kpi accent"><div class="label">Vendas hoje</div><div class="value">'+salesToday.length+'</div></div>';
  html += '<div class="kpi good"><div class="label">Faturamento hoje</div><div class="value">'+money(revenueToday)+'</div></div>';
  html += '<div class="kpi"><div class="label">Pedidos ativos</div><div class="value">'+activeOrders.length+'</div></div>';
  html += '</div>';
  html += '<p class="small muted">Faturamento diário considera os pagamentos recebidos hoje na loja física. Vendas online não têm pagamento registrado neste sistema.</p>';

  html += '<div class="card"><h3>Pedidos de venda ativos</h3>';
  if(activeOrders.length===0) html += emptyState('Nenhum pedido de venda ativo no momento.');
  else {
    html += '<div class="table-wrap"><table><thead><tr><th>Código</th><th>Canal</th><th>Cliente</th><th>Status</th><th></th></tr></thead><tbody>';
    activeOrders.slice().reverse().forEach(function(o){
      var cus = findCustomer(o.customerId);
      html += '<tr><td class="code-cell">'+esc(o.code)+'</td><td>'+(o.channel==='LOJA'?'Loja física':'Online')+'</td><td>'+(cus?esc(cus.name):'Consumidor')+'</td><td>'+statusBadge(o.status)+'</td><td class="right"><a class="btn btn-sm" href="#/vendas/'+o.id+'">Ver</a></td></tr>';
    });
    html += '</tbody></table></div>';
  }
  html += '</div>';

  html += '<div class="card mt14"><h3>Vendas de hoje ('+salesToday.length+')</h3>';
  if(salesToday.length===0) html += emptyState('Nenhuma venda registrada hoje ainda.');
  else {
    salesToday.slice().reverse().forEach(function(o){
      var cus = findCustomer(o.customerId);
      html += '<div style="margin-bottom:14px">';
      html += '<div class="stat-line"><span class="k">'+esc(o.code)+' · '+(cus?esc(cus.name):'Consumidor')+' · '+(o.channel==='LOJA'?'Loja física':'Online')+'</span>'+statusBadge(o.status)+'</div>';
      html += '<ul class="timeline">';
      o.items.forEach(function(it){ html += '<li>'+esc(productLabel(it.productId,it.variationId))+' — '+it.qty+' un.</li>'; });
      html += '</ul></div>';
    });
  }
  html += '</div>';

  html += '<div class="card mt14"><h3>Faturamento por produto — hoje</h3>';
  html += '<p class="small muted mb0">Considera os pagamentos recebidos hoje na loja física — vendas online não têm pagamento registrado neste sistema.</p>';
  if(paysToday.length===0){
    html += emptyState('Nenhum pagamento recebido hoje ainda.');
  } else {
    html += '<div class="table-wrap mt8"><table><thead><tr><th>Pedido</th><th>Método</th><th>Hora</th><th>Valor</th></tr></thead><tbody>';
    paysToday.slice().reverse().forEach(function(p){
      var o = findSO(p.salesOrderId);
      html += '<tr><td class="code-cell">'+(o?esc(o.code):'—')+'</td><td>'+esc(p.method||'—')+'</td><td>'+fmtDate(p.createdAt)+'</td><td>'+money(p.amount)+'</td></tr>';
    });
    html += '</tbody></table></div>';

    var byProduct = {}, order = [];
    paysToday.forEach(function(p){
      var o = findSO(p.salesOrderId);
      if(!o) return;
      o.items.forEach(function(it){
        var prod = findProduct(it.productId);
        if(!prod) return;
        var key = it.productId+'|'+(it.variationId||'');
        if(!byProduct[key]){ byProduct[key] = {label: productLabel(it.productId,it.variationId), qty:0, value:0}; order.push(key); }
        byProduct[key].qty += it.qty;
        byProduct[key].value += (prod.price||0)*it.qty;
      });
    });
    if(order.length){
      html += '<h4 class="mt14">Por produto</h4>';
      html += '<div class="table-wrap mt8"><table><thead><tr><th>Produto</th><th>Qtd. vendida</th><th>Valor</th></tr></thead><tbody>';
      order.forEach(function(k){ var r=byProduct[k]; html += '<tr><td>'+esc(r.label)+'</td><td class="qty">'+r.qty+'</td><td>'+money(r.value)+'</td></tr>'; });
      html += '</tbody></table></div>';
    }
  }
  html += '</div>';
  return html;
};

/* ============ FILAS PENDENTES — menu "Visão geral" (Versão 25) ============
   As seis filas que antes eram só uma contagem dentro do card "Filas
   pendentes" do Dashboard agora são linhas clicáveis, cada uma abrindo um
   modal com exatamente o que está pendente nela (pedido de compra, tarefa de
   armazenagem ou pedido de venda, conforme o caso). */
ROUTES['filas-pendentes'] = function(){
  var rows = [
    {key:'recebimento', label:'Aguardando recebimento', count: pendingRecebimentoList().length},
    {key:'armazenagem', label:'Aguardando armazenagem', count: pendingArmazenagemList().length},
    {key:'separacao', label:'Fila de separação', count: pendingSeparacaoList().length},
    {key:'conferencia', label:'Aguardando conferência', count: pendingConferenciaList().length},
    {key:'pagamento', label:'Aguardando pagamento', count: pendingPagamentoList().length},
    {key:'expedicao', label:'Aguardando expedição', count: pendingExpedicaoList().length}
  ];
  var html = '<p class="small muted mb0">Clique em uma fila para ver exatamente o que está pendente nela.</p>';
  html += '<div class="card mt14">';
  rows.forEach(function(r){
    var sevClass = r.count===0 ? 'badge-good' : (r.count<5 ? 'badge-warn' : 'badge-bad');
    html += '<button type="button" class="pending-row" data-fila="'+r.key+'"><span class="k">'+esc(r.label)+'</span><span class="right"><span class="badge badge-lg '+sevClass+'">'+r.count+'</span><span class="chev">›</span></span></button>';
  });
  html += '</div>';
  return html;
};
ROUTES['filas-pendentes__after'] = function(){
  var handlers = {
    'recebimento': openFilaRecebimento, 'armazenagem': openFilaArmazenagem, 'separacao': openFilaSeparacao,
    'conferencia': openFilaConferencia, 'pagamento': openFilaPagamento, 'expedicao': openFilaExpedicao
  };
  document.querySelectorAll('[data-fila]').forEach(function(b){
    b.addEventListener('click', function(){ var fn = handlers[b.getAttribute('data-fila')]; if(fn) fn(); });
  });
};


/* ============ OCORRÊNCIAS ============
   Criadas no coletor pelo botão "Negar" (Falta, Sobra ou Outros). Ficam na
   tabela "occurrences" do Supabase do painel (SQL "6_SQL_ocorrencias").
   Armazenagem -> Compras; Separação/Conferência -> quem criou o pedido de
   venda. O estoque também pode resolver. Fluxo: Aberta -> Em análise ->
   Encaminhada -> Resolvida. */
var OCC = [], OCC_SIG = '', OCC_TAB = 'TODAS', OCC_SHOW = 'ABERTAS';
var OCC_STAGE = { ARMAZENAGEM:'Armazenagem', SEPARACAO:'Separação', CONFERENCIA:'Conferência' };
var OCC_KIND = { FALTA:'Falta', SOBRA:'Sobra', OUTROS:'Outros' };
var OCC_STATUS = { ABERTA:['warn','Aberta'], EM_ANALISE:['info','Em análise'], ENCAMINHADA:['accent','Encaminhada'], RESOLVIDA:['good','Resolvida'] };
var OCC_RES = {
  compras: ['Aguardando reenvio do fornecedor','Devolução total','Devolução do excedente','Sobra aceita','Pedido ajustado'],
  vendas: ['Aguardar reposição','Enviar parcial','Trocar produto','Cancelar item'],
  estoque: ['Resolvido no estoque (ajuste)']
};
function canSeeAnyOccScreen(){ return canAccessRoute('ocorrencias') || canAccessRoute('divergencias') || canAccessRoute('ocorrencias_vendas'); }
async function refreshOccurrences(){
  if(!SESSION || !currentUser() || !canSeeAnyOccScreen()){ OCC = []; OCC_SIG = ''; return; }
  try{
    var r = await supabaseClient.from('occurrences').select('*').order('created_at',{ascending:false}).limit(300);
    if(!r.error){ OCC = r.data || []; OCC_SIG = OCC.map(function(o){ return o.id+o.status+((o.history||[]).length); }).join('|'); }
  }catch(e){ /* tabela ainda nao criada: ignora */ }
}
function occOpenCount(){ return OCC.filter(function(o){ return o.status !== 'RESOLVIDA'; }).length; }
/* Conta ocorrências em aberto para o badge dos menus "Divergências" (Compras)
   e "Ocorrências" (Vendas). stages pode ser uma string ou lista de stages;
   mineOnly=true restringe a quem foi atribuído ao usuário atual (vendedor),
   exceto para ADMIN, que sempre vê tudo. */
function occCountFor(stages, mineOnly){
  var list = Array.isArray(stages) ? stages : [stages];
  var u = currentUser();
  return OCC.filter(function(o){
    if(list.indexOf(o.stage) < 0 || o.status === 'RESOLVIDA') return false;
    if(mineOnly && u && u.role !== 'ADMIN' && o.assigned_legacy_id !== u.id) return false;
    return true;
  }).length;
}
function occDest(o){ return o.stage==='ARMAZENAGEM' ? 'Compras' : ('Vendas'+(o.assigned_name?' · '+o.assigned_name:'')); }
function occBadge(st){ var m = OCC_STATUS[st] || ['info', st]; return '<span class="badge badge-'+m[0]+'">'+esc(m[1])+'</span>'; }
function occQty(o){
  if(o.kind==='OUTROS') return '—';
  return esc(String(o.expected_qty))+' esperado · '+esc(String(o.actual_qty))+' real';
}
/* Tabela de ocorrências compartilhada pelas 3 telas (Estoque → Ocorrências,
   completa; Compras → Divergências e Vendas → Ocorrências, cada uma já
   filtrada antes de chegar aqui). */
function occShowToggleHtml(){
  var html = '<div>';
  [['ABERTAS','Em aberto'],['RESOLVIDAS','Resolvidas']].forEach(function(t){
    html += '<button class="btn btn-sm'+(OCC_SHOW===t[0]?' btn-primary':'')+'" data-occ-show="'+t[0]+'">'+t[1]+'</button> ';
  });
  html += '</div>';
  return html;
}
function renderOccTable(list, emptyMsg){
  if(!list.length) return emptyState(emptyMsg || (OCC_SHOW==='ABERTAS' ? 'Nenhuma ocorrência em aberto.' : 'Nenhuma ocorrência resolvida.'));
  var html = '<div class="table-wrap"><table><thead><tr><th>Código</th><th>Etapa</th><th>Produto</th><th>Motivo</th><th>Quantidades</th><th>Referência</th><th>Responsável</th><th>Status</th><th></th></tr></thead><tbody>';
  list.forEach(function(o){
    var age = (Date.now() - new Date(o.created_at).getTime()) / 86400000;
    var old = o.status !== 'RESOLVIDA' && age >= 2;
    html += '<tr><td class="code-cell" style="white-space:nowrap">'+esc(o.code)+'</td><td>'+esc(OCC_STAGE[o.stage]||o.stage)+'</td><td>'+esc(o.product_label||'—')+'</td>';
    html += '<td>'+esc(OCC_KIND[o.kind]||o.kind)+'</td><td>'+occQty(o)+'</td><td class="code-cell">'+esc(o.ref_code||o.ref_id||'—')+'</td>';
    html += '<td>'+esc(occDest(o))+'</td><td>'+occBadge(o.status)+(old?' <span class="badge badge-bad" title="Aberta há mais de 2 dias">Antiga</span>':'')+'</td>';
    html += '<td class="right"><button class="btn btn-sm" data-occ-open="'+esc(o.id)+'">Abrir</button></td></tr>';
  });
  html += '</tbody></table></div>';
  return html;
}
/* Liga os botões comuns às 3 telas (toggle Abertas/Resolvidas, abrir modal)
   e atualiza os dados. path é o pathname da tela ("/ocorrencias",
   "/divergencias" ou "/ocorrencias_vendas"), só para log/depuração. */
function occScreenAfter(){
  document.querySelectorAll('[data-occ-tab]').forEach(function(b){ b.addEventListener('click', function(){ OCC_TAB = b.getAttribute('data-occ-tab'); render(); }); });
  document.querySelectorAll('[data-occ-show]').forEach(function(b){ b.addEventListener('click', function(){ OCC_SHOW = b.getAttribute('data-occ-show'); render(); }); });
  document.querySelectorAll('[data-occ-open]').forEach(function(b){ b.addEventListener('click', function(){
    var o = OCC.find(function(x){ return x.id === b.getAttribute('data-occ-open'); }); if(o) openOccurrenceModal(o);
  }); });
  refreshOccurrences();
}
ROUTES.ocorrencias = function(){
  var list = OCC.filter(function(o){
    if(OCC_TAB !== 'TODAS' && o.stage !== OCC_TAB) return false;
    return OCC_SHOW === 'ABERTAS' ? o.status !== 'RESOLVIDA' : o.status === 'RESOLVIDA';
  });
  var html = '<div class="toolbar"><div class="toolbar-left">';
  [['TODAS','Todas'],['ARMAZENAGEM','Armazenagem'],['SEPARACAO','Separação'],['CONFERENCIA','Conferência']].forEach(function(t){
    html += '<button class="btn btn-sm'+(OCC_TAB===t[0]?' btn-primary':'')+'" data-occ-tab="'+t[0]+'">'+t[1]+'</button> ';
  });
  html += '</div>'+occShowToggleHtml()+'</div>';
  html += renderOccTable(list);
  return html;
};
ROUTES.ocorrencias__after = occScreenAfter;

/* Compras → Divergências: só as ocorrências da Armazenagem (recebimento/
   guarda de pedidos de compra), em vez da tela genérica de Estoque. */
ROUTES.divergencias = function(){
  var list = OCC.filter(function(o){
    if(o.stage !== 'ARMAZENAGEM') return false;
    return OCC_SHOW === 'ABERTAS' ? o.status !== 'RESOLVIDA' : o.status === 'RESOLVIDA';
  });
  var html = '<p class="muted small mb0">Divergências de quantidade apontadas pelo coletor ao armazenar itens de pedidos de compra (botão "Negar" — Falta/Sobra). Trate com o fornecedor e marque como resolvida quando estiver certo.</p>';
  html += '<div class="toolbar"><div class="toolbar-left"></div>'+occShowToggleHtml()+'</div>';
  html += renderOccTable(list, OCC_SHOW==='ABERTAS' ? 'Nenhuma divergência em aberto.' : 'Nenhuma divergência resolvida.');
  return html;
};
ROUTES.divergencias__after = occScreenAfter;

/* Vendas → Ocorrências: só as da Separação/Conferência, e só as atribuídas
   ao vendedor logado (quem criou o pedido de venda) — admin vê todas. */
ROUTES.ocorrencias_vendas = function(){
  var u = currentUser();
  var list = OCC.filter(function(o){
    if(o.stage !== 'SEPARACAO' && o.stage !== 'CONFERENCIA') return false;
    if(u && u.role !== 'ADMIN' && o.assigned_legacy_id !== u.id) return false;
    return OCC_SHOW === 'ABERTAS' ? o.status !== 'RESOLVIDA' : o.status === 'RESOLVIDA';
  });
  var html = '<p class="muted small mb0">Pedidos de venda seus com falta/sobra na separação ou conferência. Combine com o cliente (aguardar reposição, enviar parcial, trocar produto ou cancelar o item) e marque como resolvida quando estiver certo.</p>';
  html += '<div class="toolbar"><div class="toolbar-left"></div>'+occShowToggleHtml()+'</div>';
  html += renderOccTable(list, OCC_SHOW==='ABERTAS' ? 'Nenhuma ocorrência em aberto para os seus pedidos.' : 'Nenhuma ocorrência resolvida.');
  return html;
};
ROUTES.ocorrencias_vendas__after = occScreenAfter;
function openOccurrenceModal(o){
  var open = o.status !== 'RESOLVIDA';
  var html = '<div class="modal-head"><h3>Ocorrência '+esc(o.code)+'</h3><button class="modal-close" onclick="closeModal()">×</button></div>';
  html += '<p>'+occBadge(o.status)+' <span class="muted small">'+esc(OCC_STAGE[o.stage]||o.stage)+' · '+esc(OCC_KIND[o.kind]||o.kind)+' · aberta em '+fmtDate(new Date(o.created_at).getTime())+' por '+esc(o.created_by_name||'—')+'</span></p>';
  html += '<div class="table-wrap"><table><tbody>';
  html += '<tr><th>Produto</th><td>'+esc(o.product_label||'—')+'</td></tr>';
  html += '<tr><th>Referência</th><td>'+esc((o.ref_type==='compra'?'Pedido de compra ':'Pedido de venda ')+(o.ref_code||o.ref_id||'—'))+'</td></tr>';
  html += '<tr><th>Local</th><td>'+esc(o.location_code||'—')+'</td></tr>';
  html += '<tr><th>Quantidades</th><td>'+occQty(o)+'</td></tr>';
  html += '<tr><th>Responsável</th><td>'+esc(occDest(o))+'</td></tr>';
  html += '<tr><th>Justificativa</th><td>'+esc(o.justification||'—')+'</td></tr>';
  if(o.resolution) html += '<tr><th>Resolução</th><td>'+esc(o.resolution)+' <span class="muted small">('+esc(o.resolved_by||'')+')</span></td></tr>';
  html += '</tbody></table></div>';
  html += '<h4 class="mt14">Histórico</h4><ul class="small">';
  (o.history||[]).forEach(function(h){
    html += '<li>'+fmtDate(new Date(h.at).getTime())+' · <b>'+esc(h.by||'')+'</b> · '+esc(h.action||'')+(h.resolution?' ('+esc(h.resolution)+')':'')+(h.note?' — '+esc(h.note):'')+'</li>';
  });
  html += '</ul>';
  /* Falta, de pedido de compra: o fornecedor pode mandar o restante depois.
     Isso fica disponível independente de aberta/resolvida (a ocorrência em
     si registra o que já aconteceu; "chegou o resto" é um evento novo). */
  var missingQty = o.kind==='FALTA' && o.expected_qty!=null && o.actual_qty!=null ? (Number(o.expected_qty)-Number(o.actual_qty)) : 0;
  var canRegisterArrival = o.stage==='ARMAZENAGEM' && o.ref_type==='compra' && o.kind==='FALTA' && missingQty>0;
  if(canRegisterArrival){
    html += '<div class="card mt14" style="padding:12px"><div style="font-weight:600;font-size:14px">O fornecedor mandou o restante?</div>';
    html += '<div class="small muted mt8">Faltaram '+missingQty+' unidade(s) desse item. Quando chegarem, registra aqui que cria uma armazenagem nova só com essa quantidade — sem mexer no que já foi guardado nem nessa ocorrência.</div>';
    html += '<div class="field-row mt8"><div class="field"><label>Quantas chegaram agora</label><input type="number" id="f-occ-arrival-qty" min="1" value="'+missingQty+'"></div></div>';
    html += '<button class="btn btn-primary btn-sm" id="btn-occ-arrival">Registrar chegada e criar armazenagem</button></div>';
  }
  if(open){
    var opts = [];
    var u = currentUser();
    var adm = u && u.role === 'ADMIN';
    if(adm || canAccessRoute(o.stage==='ARMAZENAGEM' ? 'compras' : 'vendas') || canAccessRoute(o.stage==='ARMAZENAGEM' ? 'divergencias' : 'ocorrencias_vendas')) opts = opts.concat(o.stage==='ARMAZENAGEM' ? OCC_RES.compras : OCC_RES.vendas);
    if(adm || canAccessRoute('estoque')) opts = opts.concat(OCC_RES.estoque);
    if(o.stage==='ARMAZENAGEM' && o.kind!=='SOBRA') opts = opts.filter(function(x){ return x !== 'Sobra aceita' && x !== 'Devolução do excedente'; });
    html += '<div class="field mt14"><label>Observação</label><textarea id="f-occ-note" rows="2" placeholder="Escreva o que foi feito ou combinado"></textarea></div>';
    html += '<div class="field"><label>Como foi resolvida (para Resolver)</label><select id="f-occ-res"><option value="">Escolha…</option>'+opts.map(function(x){ return '<option>'+esc(x)+'</option>'; }).join('')+'</select></div>';
    html += '<div id="occ-err" class="login-error" style="display:none"></div>';
    html += '<div class="modal-foot"><button class="btn" onclick="closeModal()">Fechar</button>';
    if(o.status==='ABERTA') html += '<button class="btn" id="occ-analise">Em análise</button>';
    html += '<button class="btn" id="occ-encam">Encaminhar</button><button class="btn btn-primary" id="occ-resolver">Resolver</button></div>';
  } else {
    html += '<div class="modal-foot"><button class="btn btn-primary" onclick="closeModal()">Fechar</button></div>';
  }
  openModal(html);
  var arrBtn = document.getElementById('btn-occ-arrival');
  if(arrBtn) arrBtn.addEventListener('click', async function(){
    var qty = Number(document.getElementById('f-occ-arrival-qty').value);
    if(isNaN(qty) || qty<=0){ toast('Informe uma quantidade válida.','bad'); return; }
    arrBtn.disabled = true; arrBtn.textContent = 'Registrando…';
    var r = await supabaseClient.rpc('register_occurrence_arrival', { p_id:o.id, p_qty:qty });
    if(r.error){ toast('Não foi possível registrar.'+errDetail(r.error),'bad'); arrBtn.disabled=false; arrBtn.textContent='Registrar chegada e criar armazenagem'; return; }
    addAudit('Ocorrência '+o.code+': chegada do restante registrada','ocorrencia',o.id, qty+' un.');
    saveState();
    await refreshOccurrences(); closeModal(); toast('Chegada registrada — nova armazenagem criada pro restante.','good'); render();
  });
  if(!open) return;
  function err(m){ var e=document.getElementById('occ-err'); e.textContent=m; e.style.display='block'; }
  async function go(status){
    var note = document.getElementById('f-occ-note').value.trim(), res = document.getElementById('f-occ-res').value;
    document.getElementById('occ-err').style.display = 'none';
    if(status==='ENCAMINHADA' && note.length < 2){ err('Escreva a observação do encaminhamento.'); return; }
    if(status==='RESOLVIDA' && !res){ err('Escolha como a ocorrência foi resolvida.'); return; }
    var r = await supabaseClient.rpc('update_occurrence', { p_id:o.id, p_status:status, p_note:note||null, p_resolution: status==='RESOLVIDA' ? res : null });
    if(r.error){ err('Não foi possível salvar.'+errDetail(r.error)); return; }
    addAudit('Ocorrência '+o.code+': '+(OCC_STATUS[status]||[0,status])[1],'ocorrencia',o.id,o.product_label||'');
    await refreshOccurrences();
    /* Se essa era a última divergência em aberto desse pedido de compra, o
       pedido sai de "Divergência no recebimento" pra "Recebido" sozinho —
       senão ficaria para sempre marcado como divergência mesmo depois de
       tudo resolvido, confundindo o contador de "Pedidos de compra". */
    if(status==='RESOLVIDA' && o.stage==='ARMAZENAGEM' && o.ref_type==='compra'){
      var relatedPo = findPO(o.ref_id);
      if(relatedPo && relatedPo.status==='RECEBIMENTO_COM_DIVERGENCIA'){
        var stillOpen = OCC.some(function(x){ return x.ref_id===o.ref_id && x.ref_type==='compra' && x.status!=='RESOLVIDA'; });
        if(!stillOpen){ relatedPo.status = 'RECEBIDO'; addAudit('Divergências do pedido resolvidas — pedido marcado como recebido','pedido_compra',relatedPo.id,relatedPo.code); }
      }
    }
    saveState();
    closeModal(); toast('Ocorrência atualizada.','good'); render();
  }
  var a = document.getElementById('occ-analise'); if(a) a.addEventListener('click', function(){ go('EM_ANALISE'); });
  document.getElementById('occ-encam').addEventListener('click', function(){ go('ENCAMINHADA'); });
  document.getElementById('occ-resolver').addEventListener('click', function(){ go('RESOLVIDA'); });
}

/* ============ CATEGORIAS ============ */
ROUTES.categorias = function(){
  var html = '<div class="toolbar"><div class="toolbar-left"></div><button class="btn btn-primary" id="btn-add-cat">+ Nova categoria</button></div>';
  if(STATE.categories.length===0){
    html += emptyState('Nenhuma categoria cadastrada.', '<button class="btn btn-primary" id="btn-add-cat-2">+ Nova categoria</button>');
  } else {
    html += '<div class="table-wrap"><table><thead><tr><th>Nome</th><th>Produtos</th><th></th></tr></thead><tbody>';
    STATE.categories.forEach(function(c){
      var count = STATE.products.filter(function(p){return p.categoryId===c.id;}).length;
      html += '<tr><td>'+esc(c.name)+'</td><td>'+count+'</td><td class="right">';
      html += '<button class="btn btn-sm" data-edit-cat="'+c.id+'">Editar</button> ';
      html += '<button class="btn btn-sm btn-danger" data-del-cat="'+c.id+'"'+(count>0?' disabled title="Categoria em uso"':'')+'>Excluir</button>';
      html += '</td></tr>';
    });
    html += '</tbody></table></div>';
  }
  return html;
};
ROUTES.categorias__after = function(){
  var add = document.getElementById('btn-add-cat') || document.getElementById('btn-add-cat-2');
  if(add) add.addEventListener('click', function(){ openCategoryForm(null); });
  document.querySelectorAll('[data-edit-cat]').forEach(function(b){ b.addEventListener('click', function(){ openCategoryForm(byId(STATE.categories, b.getAttribute('data-edit-cat'))); }); });
  document.querySelectorAll('[data-del-cat]').forEach(function(b){ b.addEventListener('click', function(){
    if(b.disabled) return;
    STATE.categories = STATE.categories.filter(function(c){ return c.id!==b.getAttribute('data-del-cat'); });
    addAudit('Excluiu categoria', 'categoria', b.getAttribute('data-del-cat'), '');
    toast('Categoria removida.'); saveState();
  }); });
};
function openCategoryForm(cat){
  var html = '<div class="modal-head"><h3>'+(cat?'Editar categoria':'Nova categoria')+'</h3><button class="modal-close" onclick="closeModal()">×</button></div>';
  html += '<div class="field"><label>Nome</label><input type="text" id="f-cat-name" value="'+(cat?esc(cat.name):'')+'"></div>';
  html += '<div class="modal-foot"><button class="btn" onclick="closeModal()">Cancelar</button><button class="btn btn-primary" id="save-cat">Salvar</button></div>';
  openModal(html);
  document.getElementById('save-cat').addEventListener('click', function(){
    var name = document.getElementById('f-cat-name').value.trim();
    if(!name){ toast('Informe um nome.', 'bad'); return; }
    if(cat){ cat.name=name; addAudit('Editou categoria','categoria',cat.id,name); }
    else { var id=uid('cat'); STATE.categories.push({id:id, name:name}); addAudit('Criou categoria','categoria',id,name); }
    closeModal(); toast('Categoria salva.','good'); saveState();
  });
}

/* ============ LOCALIZAÇÕES ============ */
ROUTES.localizacoes = function(){
  var html = '<div class="toolbar"><div class="toolbar-left"></div><button class="btn btn-primary" id="btn-add-loc">+ Nova localização</button></div>';
  if(STATE.locations.length===0){
    html += emptyState('Nenhuma localização cadastrada. Cadastre corredores, prateleiras e níveis para poder armazenar produtos.', '<button class="btn btn-primary" id="btn-add-loc-2">+ Nova localização</button>');
  } else {
    html += '<div class="table-wrap"><table><thead><tr><th>Código</th><th>Corredor</th><th>Prateleira</th><th>Nível</th><th>Ocupação</th><th></th></tr></thead><tbody>';
    STATE.locations.forEach(function(l){
      var occ = stockAtLocation(l.id);
      html += '<tr><td class="code-cell">'+esc(l.code)+'</td><td>'+esc(l.corridor)+'</td><td>'+esc(l.shelf)+'</td><td>'+esc(l.level)+'</td>';
      html += '<td class="qty">'+occ+' / '+l.capacity+'</td>';
      html += '<td class="right"><button class="btn btn-sm" data-view-loc="'+l.id+'">Ver</button></td></tr>';
    });
    html += '</tbody></table></div>';
  }
  return html;
};
ROUTES.localizacoes__after = function(){
  var add = document.getElementById('btn-add-loc') || document.getElementById('btn-add-loc-2');
  if(add) add.addEventListener('click', function(){ openLocationForm(); });
  document.querySelectorAll('[data-view-loc]').forEach(function(b){ b.addEventListener('click', function(){ openLocationDetail(b.getAttribute('data-view-loc')); }); });
};
function openLocationForm(){
  var html = '<div class="modal-head"><h3>Nova localização</h3><button class="modal-close" onclick="closeModal()">×</button></div>';
  html += '<div class="field-row3">';
  html += '<div class="field"><label>Corredor</label><input type="text" id="f-loc-corridor" placeholder="A"></div>';
  html += '<div class="field"><label>Prateleira</label><input type="text" id="f-loc-shelf" placeholder="03"></div>';
  html += '<div class="field"><label>Nível</label><input type="text" id="f-loc-level" placeholder="2"></div>';
  html += '</div>';
  html += '<div class="field"><label>Capacidade (unidades)</label><input type="number" id="f-loc-capacity" value="100" min="1"></div>';
  html += '<div class="modal-foot"><button class="btn" onclick="closeModal()">Cancelar</button><button class="btn btn-primary" id="save-loc">Salvar</button></div>';
  openModal(html);
  document.getElementById('save-loc').addEventListener('click', function(){
    var corridor=document.getElementById('f-loc-corridor').value.trim();
    var shelf=document.getElementById('f-loc-shelf').value.trim();
    var level=document.getElementById('f-loc-level').value.trim();
    var capacity=Number(document.getElementById('f-loc-capacity').value)||0;
    if(!corridor||!shelf||!level){ toast('Preencha corredor, prateleira e nível.','bad'); return; }
    var code = corridor+'-'+shelf+'-'+level;
    if(STATE.locations.some(function(l){return l.code===code;})){ toast('Já existe uma localização com este código.','bad'); return; }
    var id = uid('loc');
    STATE.locations.push({ id:id, corridor:corridor, shelf:shelf, level:level, capacity:capacity, code:code, qrPayload:'LOC:'+id });
    addAudit('Criou localização','localizacao',id,code);
    toast('Localização criada.','good'); saveState();
    openLocationDetail(id, true);
  });
}
function openLocationDetail(locId, justCreated){
  var l = findLocation(locId);
  if(!l) return;
  var items = STATE.stock.filter(function(s){return s.locationId===locId;});
  var html = '<div class="modal-head"><h3>Localização '+esc(l.code)+'</h3><button class="modal-close" onclick="closeModal()">×</button></div>';
  if(justCreated) html += '<div class="readonly-banner" style="background:var(--good-bg);color:var(--good);border-color:var(--good)">Localização criada. O QR Code abaixo identifica esta posição — cole uma etiqueta impressa dele na prateleira para bipar depois.</div>';
  html += '<div class="detail-grid">';
  html += qrBoxHtml('loc-qr-'+l.id, l.qrPayload, l.code);
  html += '<div><div class="stat-line"><span class="k">Capacidade</span><span>'+l.capacity+' un.</span></div>';
  html += '<div class="stat-line"><span class="k">Ocupação atual</span><span>'+stockAtLocation(l.id)+' un.</span></div></div>';
  html += '</div>';
  html += '<h4 class="mt14">Etiqueta desta localização</h4>';
  html += '<div class="field-row"><div class="field"><label>Quantidade de etiquetas</label><input type="number" id="f-loc-print-qty" min="1" value="1"></div>';
  html += '<div class="field"><label>Formato da etiqueta</label><select id="f-loc-print-layout"><option value="a4">Folha A4 (etiquetas em grade)</option><option value="thermal">Impressora térmica (rolo)</option></select></div></div>';
  html += '<div class="field" id="f-loc-thermal-width-wrap" style="display:none"><label>Largura da etiqueta térmica</label><select id="f-loc-thermal-width"><option value="40">40mm</option><option value="50">50mm</option><option value="58" selected>58mm</option><option value="80">80mm</option></select></div>';
  html += '<p class="small muted">Ao gerar, o PDF da etiqueta aparece aqui embaixo, pronto — use os botões do próprio visualizador para baixar o arquivo ou imprimir direto (funciona tanto em impressora comum A4 quanto térmica).</p>';
  html += '<div class="mb0"><button type="button" class="btn" id="btn-loc-print">Gerar etiqueta(s)</button></div>';
  html += '<h4 class="mt14">Itens guardados aqui</h4>';
  if(items.length===0) html += emptyState('Nenhum item guardado nesta posição.');
  else {
    html += '<div class="table-wrap"><table><thead><tr><th>Produto</th><th>Quantidade</th></tr></thead><tbody>';
    items.forEach(function(s){ html += '<tr><td>'+esc(productLabel(s.productId, s.variationId))+'</td><td class="qty">'+s.quantity+'</td></tr>'; });
    html += '</tbody></table></div>';
  }
  var occNow = stockAtLocation(l.id);
  html += '<div class="modal-foot"><button class="btn" onclick="closeModal()">Fechar</button>'+
    (occNow===0 ? '<button class="btn btn-danger" id="btn-del-loc">Excluir localização</button>' : '')+
    '</div>';
  openModal(html, {wide:true});
  mountQr('loc-qr-'+l.id, l.qrPayload);
  var delBtn = document.getElementById('btn-del-loc');
  if(delBtn) delBtn.addEventListener('click', function(){
    if(!confirm('Excluir a localização '+l.code+'? Essa ação não pode ser desfeita.')) return;
    STATE.locations = STATE.locations.filter(function(x){ return x.id!==l.id; });
    STATE.stock = STATE.stock.filter(function(s){ return s.locationId!==l.id; });
    addAudit('Excluiu localização','localizacao',l.id,l.code);
    closeModal(); toast('Localização excluída.','good'); saveState(); render();
  });
  var layoutSel = document.getElementById('f-loc-print-layout');
  layoutSel.addEventListener('change', function(){ document.getElementById('f-loc-thermal-width-wrap').style.display = layoutSel.value==='thermal' ? '' : 'none'; });
  document.getElementById('btn-loc-print').addEventListener('click', function(){
    var qty = Number(document.getElementById('f-loc-print-qty').value)||0;
    if(qty<=0){ toast('Informe uma quantidade válida.','bad'); return; }
    generateAndShowLabelsPdf(l.qrPayload, qty, layoutSel.value, document.getElementById('f-loc-thermal-width').value, l.code, '');
  });
}

/* ============ PRODUTOS ============ */
ROUTES.produtos = function(args){
  if(args && args[0]) return productDetailHtml(args[0]);
  var html = '<div class="toolbar"><div class="toolbar-left"><input type="search" id="f-search-prod" placeholder="Buscar por nome ou SKU…" style="width:260px"> '+
    '<label style="display:inline-flex;align-items:center;gap:6px;font-weight:400;font-size:13px;margin-left:8px"><input type="checkbox" id="f-show-active-prod" checked style="width:auto"> Mostrar ativos</label>'+
    '<label style="display:inline-flex;align-items:center;gap:6px;font-weight:400;font-size:13px;margin-left:8px"><input type="checkbox" id="f-show-inactive-prod" style="width:auto"> Mostrar inativos</label>'+
    '<label style="display:inline-flex;align-items:center;gap:6px;font-weight:400;font-size:13px;margin-left:16px"><input type="checkbox" id="f-show-instock-prod" checked style="width:auto"> Com estoque</label>'+
    '<label style="display:inline-flex;align-items:center;gap:6px;font-weight:400;font-size:13px;margin-left:8px"><input type="checkbox" id="f-show-outstock-prod" checked style="width:auto"> Sem estoque</label>'+
    '</div><button class="btn btn-primary" id="btn-add-prod">+ Novo produto</button></div>';
  if(STATE.products.length===0){
    html += emptyState('Nenhum produto cadastrado. Cadastre pelo recebimento de um pedido de compra ou diretamente aqui.', '<button class="btn btn-primary" id="btn-add-prod-2">+ Novo produto</button>');
  } else {
    html += '<div class="table-wrap"><table><thead><tr><th>SKU</th><th>Produto</th><th>Categoria</th><th>Estoque total</th><th>Status</th><th></th></tr></thead><tbody id="prod-tbody"></tbody></table></div>';
  }
  return html;
};
function renderProdRows(filter, showActive, showInactive, showInStock, showOutStock){
  var tbody = document.getElementById('prod-tbody');
  if(!tbody) return;
  var f = (filter||'').toLowerCase();
  var rows = STATE.products.filter(function(p){
    var isActive = p.active!==false;
    if(isActive && !showActive) return false;
    if(!isActive && !showInactive) return false;
    var hasStock = totalStockForProduct(p.id) > 0;
    if(hasStock && !showInStock) return false;
    if(!hasStock && !showOutStock) return false;
    return !f || p.name.toLowerCase().indexOf(f)>=0 || p.sku.toLowerCase().indexOf(f)>=0;
  });
  if(rows.length===0){
    var msg = 'Nenhum produto encontrado.';
    if(!showActive && !showInactive) msg = 'Marque "Mostrar ativos" ou "Mostrar inativos" pra ver algum produto.';
    else if(!showInStock && !showOutStock) msg = 'Marque "Com estoque" ou "Sem estoque" pra ver algum produto.';
    tbody.innerHTML = '<tr><td colspan="6" class="empty-state">'+msg+'</td></tr>';
    return;
  }
  tbody.innerHTML = rows.map(function(p){
    var cat = findCategory(p.categoryId);
    var total = totalStockForProduct(p.id);
    var isActive = p.active!==false;
    return '<tr><td class="code-cell">'+esc(p.sku)+'</td><td><a href="#/produtos/'+p.id+'">'+esc(p.name)+'</a></td><td>'+(cat?esc(cat.name):'—')+'</td><td class="qty">'+total+(total===0?' <span class="badge badge-warn">sem estoque</span>':'')+'</td><td>'+(isActive?'<span class="badge badge-good">Ativo</span>':'<span class="badge badge-warn">Inativo</span>')+'</td><td class="right"><a class="btn btn-sm" href="#/produtos/'+p.id+'">Ver</a></td></tr>';
  }).join('');
}
ROUTES.produtos__after = function(args){
  if(args && args[0]) { productDetailAfter(args[0]); return; }
  var search = document.getElementById('f-search-prod');
  var showActive = document.getElementById('f-show-active-prod');
  var showInactive = document.getElementById('f-show-inactive-prod');
  var showInStock = document.getElementById('f-show-instock-prod');
  var showOutStock = document.getElementById('f-show-outstock-prod');
  function refresh(){ renderProdRows(search.value, showActive.checked, showInactive.checked, showInStock.checked, showOutStock.checked); }
  refresh();
  var add = document.getElementById('btn-add-prod') || document.getElementById('btn-add-prod-2');
  if(add) add.addEventListener('click', function(){ openProductForm(null); });
  if(search) search.addEventListener('input', refresh);
  showActive.addEventListener('change', refresh);
  showInactive.addEventListener('change', refresh);
  showInStock.addEventListener('change', refresh);
  showOutStock.addEventListener('change', refresh);
};

function productDetailHtml(id, opts){
  opts = opts || {};
  var p = findProduct(id);
  if(!p) return emptyState('Produto não encontrado.');
  var cat = findCategory(p.categoryId);
  var stockRows = STATE.stock.filter(function(s){return s.productId===id;});
  var movs = STATE.stockMovements.filter(function(m){return m.productId===id;}).slice(0,20);
  var isActive = p.active!==false;
  var canDel = canDeleteProduct(id);
  var html = '<div class="toolbar"><div><a href="'+(opts.backHref||'#/produtos')+'" class="small">← '+(opts.backLabel||'Voltar para produtos')+'</a></div>';
  html += '<div class="toolbar-left">'+(opts.readOnly?'':'<button class="btn btn-sm" id="btn-edit-prod">Editar</button> <button class="btn btn-sm" id="btn-toggle-active-prod">'+(isActive?'Desativar':'Reativar')+'</button>'+(canDel?' <button class="btn btn-sm btn-danger" id="btn-del-prod">Excluir</button>':''))+'</div></div>';
  html += '<div class="detail-grid">';
  html += '<div class="card"><h3>'+esc(p.name)+' '+(isActive?'<span class="badge badge-good">Ativo</span>':'<span class="badge badge-warn">Inativo</span>')+'</h3><div class="muted small mt8">SKU '+esc(p.sku)+(cat?' · '+esc(cat.name):'')+(p.brand? ' · '+esc(p.brand):'')+'</div>';
  if(!isActive) html += '<div class="readonly-banner mt8" style="background:var(--warn-bg);color:var(--warn);border-color:var(--warn)">Produto desativado — não aparece mais pra escolher em novos pedidos de compra ou venda. O histórico e o estoque já existente continuam normais.</div>';
  if(p.variations && p.variations.length){
    html += '<h4 class="mt14">Variações e estoque</h4>';
    html += '<div class="table-wrap"><table><thead><tr><th>Variação</th><th>Total</th></tr></thead><tbody>';
    p.variations.forEach(function(v){ html += '<tr><td>'+esc(v.name)+'</td><td class="qty">'+totalStockForProduct(id, v.id)+'</td></tr>'; });
    html += '</tbody></table></div>';
  } else {
    html += '<div class="stat-line mt14"><span class="k">Estoque total</span><span class="qty">'+totalStockForProduct(id)+'</span></div>';
  }
  html += '<h4 class="mt14">Por localização</h4>';
  if(stockRows.length===0) html += emptyState('Sem estoque em nenhuma localização.');
  else {
    html += '<div class="table-wrap"><table><thead><tr><th>Local</th>'+(p.variations&&p.variations.length?'<th>Variação</th>':'')+'<th>Qtd.</th></tr></thead><tbody>';
    stockRows.forEach(function(s){ html += '<tr><td>'+esc(locationLabel(s.locationId))+'</td>'+(p.variations&&p.variations.length? '<td>'+esc(variationName(p,s.variationId)||'—')+'</td>':'')+'<td class="qty">'+s.quantity+'</td></tr>'; });
    html += '</tbody></table></div>';
  }
  html += '</div>';
  html += '<div>'+qrBoxHtml('prod-qr-'+p.id, 'PRD:'+p.id)+'<div class="card mt14"><h4>Histórico recente</h4>';
  if(movs.length===0) html += emptyState('Sem movimentações registradas.');
  else {
    html += '<ul class="timeline">';
    movs.forEach(function(m){ html += '<li><span class="t">'+fmtDate(m.timestamp)+' · '+esc(m.userName)+'</span>'+esc(movTypeLabel(m.type))+' de '+m.quantity+' em '+esc(locationLabel(m.locationId))+(m.note?' — '+esc(m.note):'')+'</li>'; });
    html += '</ul>';
  }
  html += '</div></div>';
  html += '</div>';
  return html;
}
function movTypeLabel(t){ return { entrada:'Entrada', saida:'Saída', ajuste:'Ajuste', transferencia:'Transferência' }[t] || t; }
function productDetailAfter(id, readOnly){
  mountQr('prod-qr-'+id, 'PRD:'+id);
  if(readOnly) return;
  var btn = document.getElementById('btn-edit-prod');
  if(btn) btn.addEventListener('click', function(){ openProductForm(findProduct(id)); });
  var tog = document.getElementById('btn-toggle-active-prod');
  if(tog) tog.addEventListener('click', function(){
    var p = findProduct(id);
    if(!p) return;
    var wasActive = p.active!==false;
    p.active = wasActive ? false : true;
    addAudit(wasActive?'Desativou produto':'Reativou produto','produto',p.id,p.name);
    toast(wasActive?'Produto desativado.':'Produto reativado.','good'); saveState();
    render();
  });
  var delBtn = document.getElementById('btn-del-prod');
  if(delBtn) delBtn.addEventListener('click', function(){
    var p = findProduct(id);
    if(!p) return;
    if(!confirm('Excluir o produto '+p.name+'? Essa ação não pode ser desfeita.')) return;
    STATE.products = STATE.products.filter(function(x){ return x.id!==id; });
    addAudit('Excluiu produto','produto',id,p.name);
    toast('Produto excluído.','good'); saveState();
    setRoute('/produtos');
  });
}

var TEMP_VARIATIONS = [];
function openProductForm(product, prefill, onSaved){
  TEMP_VARIATIONS = product && product.variations ? product.variations.slice() : [];
  var html = '<div class="modal-head"><h3>'+(product?'Editar produto':'Novo produto')+'</h3><button class="modal-close" onclick="closeModal()">×</button></div>';
  html += '<div class="field-row">';
  html += '<div class="field"><label>Nome</label><input type="text" id="f-prod-name" value="'+esc(product?product.name:(prefill&&prefill.name)||'')+'"></div>';
  html += '<div class="field"><label>SKU</label><input type="text" id="f-prod-sku" value="'+esc(product?product.sku:'')+'" placeholder="gerado automaticamente se vazio"></div>';
  html += '</div>';
  html += '<div class="field-row">';
  html += '<div class="field"><label>Categoria</label><select id="f-prod-cat"><option value="">—</option>'+selectOptions(STATE.categories,'id',function(c){return c.name;}, product?product.categoryId:(prefill&&prefill.categoryId))+'</select></div>';
  html += '<div class="field"><label>Marca</label><input type="text" id="f-prod-brand" value="'+esc(product?product.brand||'':'')+'"></div>';
  html += '</div>';
  html += '<div class="field"><label>Preço de venda (opcional, R$)</label><input type="number" step="0.01" min="0" id="f-prod-price" value="'+(product&&product.price?product.price:'')+'"></div>';
  html += '<div class="field"><label>Variações (tamanho, cor, etc. — opcional)</label><div id="var-list"></div>';
  html += '<div class="flex gap8 mt8"><input type="text" id="f-var-new" placeholder="ex: Azul / P" style="flex:1"><button class="btn btn-sm" id="btn-add-var" type="button">+ Adicionar</button></div></div>';
  html += '<div class="modal-foot"><button class="btn" onclick="closeModal()">Cancelar</button><button class="btn btn-primary" id="save-prod">Salvar</button></div>';
  openModal(html);
  function renderVarList(){
    document.getElementById('var-list').innerHTML = TEMP_VARIATIONS.length===0 ? '<div class="small muted">Nenhuma variação — produto simples.</div>' :
      TEMP_VARIATIONS.map(function(v,i){ return '<span class="badge badge-info" style="margin:2px 4px 2px 0">'+esc(v.name)+' <button type="button" data-rmvar="'+i+'" style="background:none;border:none;color:inherit;cursor:pointer">×</button></span>'; }).join('');
    document.querySelectorAll('[data-rmvar]').forEach(function(b){ b.addEventListener('click', function(){ TEMP_VARIATIONS.splice(Number(b.getAttribute('data-rmvar')),1); renderVarList(); }); });
  }
  renderVarList();
  document.getElementById('btn-add-var').addEventListener('click', function(){
    var inp = document.getElementById('f-var-new');
    var name = inp.value.trim();
    if(name){
      if(TEMP_VARIATIONS.some(function(v){return v.name.toLowerCase()===name.toLowerCase();})){ toast('Já existe uma variação com esse nome.','bad'); return; }
      TEMP_VARIATIONS.push({id:'var-'+Math.random().toString(36).slice(2,9), name:name});
      inp.value=''; renderVarList();
    }
  });
  document.getElementById('save-prod').addEventListener('click', function(){
    var name = document.getElementById('f-prod-name').value.trim();
    if(!name){ toast('Informe o nome do produto.','bad'); return; }
    var sku = document.getElementById('f-prod-sku').value.trim();
    var catId = document.getElementById('f-prod-cat').value || null;
    var brand = document.getElementById('f-prod-brand').value.trim();
    var price = Number(document.getElementById('f-prod-price').value)||0;
    if(product){
      product.name=name; product.categoryId=catId; product.brand=brand; product.variations=TEMP_VARIATIONS; product.price=price;
      if(sku) product.sku=sku;
      addAudit('Editou produto','produto',product.id,name);
      closeModal(); toast('Produto atualizado.','good'); saveState();
      if(onSaved) onSaved(product);
    } else {
      var id = uid('prod');
      if(!sku) sku = 'SKU-'+pad4(STATE.meta.seq.prod-1);
      var p = { id:id, sku:sku, name:name, categoryId:catId, brand:brand, price:price, variations:TEMP_VARIATIONS, createdAt:Date.now() };
      STATE.products.push(p);
      addAudit('Cadastrou produto','produto',id,name);
      closeModal(); toast('Produto cadastrado.','good'); saveState();
      if(onSaved) onSaved(p);
    }
  });
}

/* ============ FORNECEDORES / CLIENTES (genérico) ============ */
function partyModule(kind){ /* kind: 'suppliers' | 'customers' */
  var conf = kind==='suppliers'
    ? {list:STATE.suppliers, uidKind:'sup', noun:'fornecedor', orders:STATE.purchaseOrders, orderKey:'supplierId'}
    : {list:STATE.customers, uidKind:'cus', noun:'cliente', orders:STATE.salesOrders, orderKey:'customerId'};
  return conf;
}
function partyOrderCount(conf, id){ return conf.orders.filter(function(o){ return o[conf.orderKey]===id; }).length; }
ROUTES.fornecedores = function(){ return partyListHtml('suppliers'); };
ROUTES.clientes = function(){ return partyListHtml('customers'); };
function partyListHtml(kind){
  var conf = partyModule(kind);
  var html = '<div class="toolbar"><div></div><button class="btn btn-primary" id="btn-add-party">+ Novo '+conf.noun+'</button></div>';
  if(conf.list.length===0) html += emptyState('Nenhum '+conf.noun+' cadastrado.', '<button class="btn btn-primary" id="btn-add-party-2">+ Novo '+conf.noun+'</button>');
  else {
    html += '<div class="table-wrap"><table><thead><tr><th>Nome</th><th>Contato</th><th>Telefone</th><th></th></tr></thead><tbody>';
    conf.list.forEach(function(c){
      html += '<tr><td>'+esc(c.name)+'</td><td>'+esc(c.contact||'—')+'</td><td>'+esc(c.phone||'—')+'</td><td class="right"><button class="btn btn-sm" data-edit-party="'+c.id+'">Editar</button> <button class="btn btn-sm btn-danger" data-del-party="'+c.id+'">Excluir</button></td></tr>';
    });
    html += '</tbody></table></div>';
  }
  return html;
}
ROUTES.fornecedores__after = function(){ partyAfter('suppliers'); };
ROUTES.clientes__after = function(){ partyAfter('customers'); };
function partyAfter(kind){
  var conf = partyModule(kind);
  var add = document.getElementById('btn-add-party') || document.getElementById('btn-add-party-2');
  if(add) add.addEventListener('click', function(){ openPartyForm(kind, null); });
  document.querySelectorAll('[data-edit-party]').forEach(function(b){ b.addEventListener('click', function(){ openPartyForm(kind, byId(conf.list, b.getAttribute('data-edit-party'))); }); });
  document.querySelectorAll('[data-del-party]').forEach(function(b){ b.addEventListener('click', function(){
    var item = byId(conf.list, b.getAttribute('data-del-party'));
    if(!item) return;
    var n = partyOrderCount(conf, item.id);
    var msg = 'Excluir '+(conf.noun==='fornecedor'?'o fornecedor':'o cliente')+' '+item.name+'?'+(n>0 ? ' Ele está em '+n+' pedido(s) — eles continuam no histórico, só ficam sem '+conf.noun+' identificado.' : '')+' Essa ação não pode ser desfeita.';
    if(!confirm(msg)) return;
    conf.list.splice(conf.list.indexOf(item), 1);
    addAudit('Excluiu '+conf.noun, conf.noun, item.id, item.name);
    toast('Excluído.','good'); saveState(); render();
  }); });
}
function openPartyForm(kind, item, onSaved){
  var conf = partyModule(kind);
  var html = '<div class="modal-head"><h3>'+(item?'Editar ':'Novo ')+conf.noun+'</h3><button class="modal-close" onclick="closeModal()">×</button></div>';
  html += '<div class="field"><label>Nome</label><input type="text" id="f-party-name" value="'+(item?esc(item.name):'')+'"></div>';
  html += '<div class="field-row"><div class="field"><label>Contato</label><input type="text" id="f-party-contact" value="'+(item?esc(item.contact||''):'')+'"></div>';
  html += '<div class="field"><label>Telefone</label><input type="text" id="f-party-phone" value="'+(item?esc(item.phone||''):'')+'"></div></div>';
  html += '<div class="modal-foot"><button class="btn" onclick="closeModal()">Cancelar</button><button class="btn btn-primary" id="save-party">Salvar</button></div>';
  openModal(html);
  document.getElementById('save-party').addEventListener('click', function(){
    var name = document.getElementById('f-party-name').value.trim();
    if(!name){ toast('Informe o nome.','bad'); return; }
    var contact = document.getElementById('f-party-contact').value.trim();
    var phone = document.getElementById('f-party-phone').value.trim();
    if(item){ item.name=name; item.contact=contact; item.phone=phone; addAudit('Editou '+conf.noun, conf.noun, item.id, name); closeModal(); toast('Salvo.','good'); saveState(); if(onSaved) onSaved(item); }
    else {
      var id = uid(conf.uidKind);
      var obj = { id:id, name:name, contact:contact, phone:phone };
      conf.list.push(obj);
      addAudit('Cadastrou '+conf.noun, conf.noun, id, name);
      closeModal(); toast('Cadastrado.','good'); saveState();
      if(onSaved) onSaved(obj);
    }
  });
}

/* ============ COMPRAS ============ */
ROUTES.compras = function(args){
  if(args && args[0]) return purchaseOrderDetailHtml(args[0]);
  var html = '<div class="toolbar"><div></div><button class="btn btn-primary" id="btn-add-po">+ Novo pedido de compra</button></div>';
  if(STATE.purchaseOrders.length===0) html += emptyState('Nenhum pedido de compra registrado.', '<button class="btn btn-primary" id="btn-add-po-2">+ Novo pedido de compra</button>');
  else {
    html += '<div class="table-wrap"><table><thead><tr><th>Código</th><th>Fornecedor</th><th>Itens</th><th>Previsão</th><th>Status</th><th></th></tr></thead><tbody>';
    STATE.purchaseOrders.slice().reverse().forEach(function(po){
      var sup = findSupplier(po.supplierId);
      html += '<tr><td class="code-cell">'+esc(po.code)+'</td><td>'+(sup?esc(sup.name):'—')+'</td><td>'+po.items.length+'</td><td>'+fmtDateOnly(po.expectedDate)+'</td><td>'+statusBadge(po.status)+'</td><td class="right"><a class="btn btn-sm" href="#/compras/'+po.id+'">Ver</a></td></tr>';
    });
    html += '</tbody></table></div>';
  }
  return html;
};
ROUTES.compras__after = function(args){
  if(args && args[0]){ purchaseOrderDetailAfter(args[0]); return; }
  var add = document.getElementById('btn-add-po') || document.getElementById('btn-add-po-2');
  if(add) add.addEventListener('click', openPurchaseOrderForm);
};

var TEMP_PO_ITEMS = [];
function openPurchaseOrderForm(){
  TEMP_PO_ITEMS = [];
  renderPOModal();
}
function renderPOModal(){
  var html = '<div class="modal-head"><h3>Novo pedido de compra</h3><button class="modal-close" onclick="closeModal()">×</button></div>';
  html += '<div class="field-row">';
  html += '<div class="field"><label>Fornecedor</label><div class="flex gap8"><select id="f-po-supplier" style="flex:1"><option value="">Selecione…</option>'+selectOptions(STATE.suppliers,'id',function(s){return s.name;})+'</select><button class="btn btn-sm" type="button" id="btn-quick-sup">+ Novo</button></div></div>';
  html += '<div class="field"><label>Data prevista</label><input type="date" id="f-po-date"></div>';
  html += '</div>';
  html += '<h4>Itens</h4><div id="po-items"></div>';
  html += '<button class="btn btn-sm" type="button" id="btn-po-add-item">+ Adicionar item</button>';
  html += '<div class="modal-foot"><button class="btn" onclick="closeModal()">Cancelar</button><button class="btn btn-primary" id="save-po">Criar pedido</button></div>';
  openModal(html, {wide:true});
  document.getElementById('btn-quick-sup').addEventListener('click', function(){ openPartyForm('suppliers', null, function(s){ renderPOModal(); setTimeout(function(){ document.getElementById('f-po-supplier').value = s.id; },0); }); });
  document.getElementById('btn-po-add-item').addEventListener('click', function(){ TEMP_PO_ITEMS.push({key:Math.random().toString(36).slice(2,8), mode:'existing', productId:'', variationId:'', newName:'', qty:1}); renderPoItemRows(); });
  document.getElementById('save-po').addEventListener('click', submitPurchaseOrder);
  renderPoItemRows();
}
function renderPoItemRows(){
  var wrap = document.getElementById('po-items');
  if(!wrap) return;
  if(TEMP_PO_ITEMS.length===0){ wrap.innerHTML = '<div class="small muted mt8">Nenhum item adicionado ainda.</div>'; return; }
  wrap.innerHTML = TEMP_PO_ITEMS.map(function(it, idx){
    var row = '<div class="card" style="padding:12px;margin-bottom:8px;">';
    row += '<div class="flex gap8 items-center mb0"><label class="mb0" style="flex:1">Item '+(idx+1)+'</label><button type="button" class="btn btn-sm btn-ghost" data-rm-item="'+idx+'">Remover</button></div>';
    row += '<div class="pill-tabs" style="margin:8px 0"><button type="button" class="pill-tab'+(it.mode==='existing'?' active':'')+'" data-mode="existing" data-idx="'+idx+'">Produto existente</button><button type="button" class="pill-tab'+(it.mode==='new'?' active':'')+'" data-mode="new" data-idx="'+idx+'">Produto novo</button></div>';
    if(it.mode==='existing'){
      var p = findProduct(it.productId);
      row += '<div class="field-row"><div class="field"><label>Produto</label><select data-f="productId" data-idx="'+idx+'"><option value="">Selecione…</option>'+selectOptions(activeProducts(),'id',function(pp){return pp.sku+' — '+pp.name;}, it.productId)+'</select></div>';
      if(p && p.variations && p.variations.length){
        row += '<div class="field"><label>Variação</label><select data-f="variationId" data-idx="'+idx+'"><option value="">—</option>'+selectOptions(p.variations,'id',function(v){return v.name;}, it.variationId)+'</select></div>';
      } else { row += '<div class="field"><label>Quantidade</label><input type="number" min="1" value="'+it.qty+'" data-f="qty" data-idx="'+idx+'"></div>'; }
      row += '</div>';
      if(p && p.variations && p.variations.length) row += '<div class="field"><label>Quantidade</label><input type="number" min="1" value="'+it.qty+'" data-f="qty" data-idx="'+idx+'"></div>';
    } else {
      row += '<div class="field-row"><div class="field"><label>Nome do produto novo</label><input type="text" data-f="newName" data-idx="'+idx+'" value="'+esc(it.newName)+'"></div>';
      row += '<div class="field"><label>Categoria</label><select data-f="newCategoryId" data-idx="'+idx+'"><option value="">—</option>'+selectOptions(STATE.categories,'id',function(c){return c.name;}, it.newCategoryId)+'</select></div></div>';
      row += '<div class="field"><label>Quantidade</label><input type="number" min="1" value="'+it.qty+'" data-f="qty" data-idx="'+idx+'"></div>';
    }
    row += '</div>';
    return row;
  }).join('');
  wrap.querySelectorAll('[data-mode]').forEach(function(b){ b.addEventListener('click', function(){ TEMP_PO_ITEMS[Number(b.getAttribute('data-idx'))].mode = b.getAttribute('data-mode'); renderPoItemRows(); }); });
  wrap.querySelectorAll('[data-rm-item]').forEach(function(b){ b.addEventListener('click', function(){ TEMP_PO_ITEMS.splice(Number(b.getAttribute('data-rm-item')),1); renderPoItemRows(); }); });
  wrap.querySelectorAll('[data-f]').forEach(function(el){
    el.addEventListener('change', function(){
      var idx = Number(el.getAttribute('data-idx')); var f = el.getAttribute('data-f');
      TEMP_PO_ITEMS[idx][f] = (f==='qty') ? Number(el.value) : el.value;
      if(f==='productId') renderPoItemRows();
    });
  });
}
function submitPurchaseOrder(){
  var supplierId = document.getElementById('f-po-supplier').value;
  var date = document.getElementById('f-po-date').value;
  if(!supplierId){ toast('Selecione um fornecedor.','bad'); return; }
  if(TEMP_PO_ITEMS.length===0){ toast('Adicione ao menos um item.','bad'); return; }
  for(var i=0;i<TEMP_PO_ITEMS.length;i++){
    var it = TEMP_PO_ITEMS[i];
    if(it.mode==='existing' && !it.productId){ toast('Selecione o produto do item '+(i+1)+'.','bad'); return; }
    if(it.mode==='new' && !it.newName){ toast('Informe o nome do produto novo no item '+(i+1)+'.','bad'); return; }
    if(!it.qty || it.qty<=0){ toast('Informe a quantidade do item '+(i+1)+'.','bad'); return; }
  }
  var id = uid('po');
  var code = 'OC-'+pad4(STATE.meta.seq.po-1);
  var items = TEMP_PO_ITEMS.map(function(it){
    return { id:uid('poi'), isNew: it.mode==='new', productId: it.mode==='existing'? it.productId : null,
      variationId: it.variationId||null, newName: it.newName||'', newCategoryId: it.newCategoryId||null,
      qtyOrdered: it.qty, qtyReceived: 0 };
  });
  STATE.purchaseOrders.push({ id:id, code:code, supplierId:supplierId, items:items, status:'AGUARDANDO_RECEBIMENTO', expectedDate: date? new Date(date).getTime(): null, createdAt: Date.now(), createdBy: currentUser()? currentUser().id : null });
  addAudit('Criou pedido de compra','pedido_compra',id,code);
  closeModal(); toast('Pedido de compra criado.','good'); saveState();
  setRoute('/compras/'+id);
}

function purchaseOrderDetailHtml(id){
  var po = findPO(id);
  if(!po) return emptyState('Pedido não encontrado.');
  var sup = findSupplier(po.supplierId);
  var html = '<div class="toolbar"><a href="#/compras" class="small">← Voltar</a></div>';
  html += '<div class="card"><div class="flex" style="justify-content:space-between"><div><h3>'+esc(po.code)+'</h3><div class="muted small">Fornecedor: '+(sup?esc(sup.name):'—')+' · Previsão: '+fmtDateOnly(po.expectedDate)+'</div></div>'+statusBadge(po.status)+'</div>';
  html += '<div class="table-wrap mt14"><table><thead><tr><th>Produto</th><th>Pedido</th><th>Recebido</th></tr></thead><tbody>';
  po.items.forEach(function(it){
    var label = it.isNew ? esc(it.newName)+' <span class="badge badge-accent">produto novo</span>' : esc(productLabel(it.productId, it.variationId));
    html += '<tr><td>'+label+'</td><td class="qty">'+it.qtyOrdered+'</td><td class="qty">'+it.qtyReceived+'</td></tr>';
  });
  html += '</tbody></table></div>';
  if(po.status==='AGUARDANDO_RECEBIMENTO'){
    html += '<div class="mt14"><button class="btn btn-primary" id="btn-confirm-recv">Iniciar recebimento</button></div>';
  }
  if(po.status==='RECEBIMENTO_COM_DIVERGENCIA' || po.status==='RECEBIDO'){
    var pend = STATE.storageTasks.filter(function(t){return t.poId===po.id && t.status==='PENDENTE';}).length;
    html += '<div class="readonly-banner" style="background:var(--info-bg);color:var(--text);border-color:var(--border)" class="mt14">'+(pend>0? pend+' item(ns) aguardando armazenagem (armazenamento é feito no sistema coletor).' : 'Recebimento confirmado.')+'</div>';
  }
  if(po.status==='ARMAZENADO'){
    html += '<div class="mt14"><button class="btn btn-primary" id="btn-conclude-po">Concluir pedido</button></div>';
  }
  html += '</div>';
  return html;
}
function purchaseOrderDetailAfter(id){
  var po = findPO(id);
  if(!po) return;
  var confirmBtn = document.getElementById('btn-confirm-recv');
  if(confirmBtn) confirmBtn.addEventListener('click', function(){ openReceivingWizard(po); });
  var concludeBtn = document.getElementById('btn-conclude-po');
  if(concludeBtn) concludeBtn.addEventListener('click', function(){ po.status='CONCLUIDO'; addAudit('Concluiu pedido de compra','pedido_compra',po.id,po.code); toast('Pedido concluído.','good'); saveState(); });
}

/* ============ RECEBIMENTO — tela dedicada (lista) ============
   Tela própria no menu (grupo "Compras" → "Recebimento"), separada da tela
   "Pedidos de compra": reúne, num só lugar, todos os pedidos aguardando
   recebimento e dá o botão "Iniciar recebimento" direto na linha, sem
   precisar abrir o pedido primeiro. Ao lado, mantém uma lista de referência
   dos pedidos recebidos recentemente (com link para o pedido, caso seja
   preciso reimprimir etiquetas ou conferir o que já foi recebido).
   De propósito, esta tela NÃO tem nenhum atalho para criar um pedido de
   compra novo — cada função fica isolada na sua própria tela; criar pedido
   de compra é só em "Pedidos de compra". */
ROUTES.recebimento = function(){
  var pending = STATE.purchaseOrders.filter(function(p){ return p.status==='AGUARDANDO_RECEBIMENTO'; });
  var concluded = STATE.purchaseOrders.filter(function(p){ return p.status==='RECEBIMENTO_COM_DIVERGENCIA' || p.status==='RECEBIDO' || p.status==='ARMAZENADO' || p.status==='CONCLUIDO'; }).slice().reverse().slice(0,10);
  var html = '<p class="muted small mb0">Para cada item do pedido, em três passos separados: 1) confirme se ele chegou ou não; 2) confira a quantidade e a variedade recebidas; 3) imprima o QR Code de cada unidade — o mesmo código já cadastrado no produto — para colar antes de guardar. Ao final do pedido, dá pra imprimir de uma vez as etiquetas de todos os itens.</p>';
  html += '<h3 class="mt14">Aguardando recebimento</h3>';
  if(pending.length===0){
    html += emptyState('Nenhum pedido de compra aguardando recebimento no momento. Para criar um novo pedido de compra, use a tela "Pedidos de compra".');
  } else {
    html += '<div class="table-wrap"><table><thead><tr><th>Código</th><th>Fornecedor</th><th>Itens</th><th>Previsão</th><th></th></tr></thead><tbody>';
    pending.forEach(function(po){
      var sup = findSupplier(po.supplierId);
      html += '<tr><td class="code-cell">'+esc(po.code)+'</td><td>'+(sup?esc(sup.name):'—')+'</td><td>'+po.items.length+'</td><td>'+fmtDateOnly(po.expectedDate)+'</td><td class="right"><button class="btn btn-sm btn-primary" data-recv-po="'+po.id+'">Iniciar recebimento</button></td></tr>';
    });
    html += '</tbody></table></div>';
  }
  if(concluded.length>0){
    html += '<h3 class="mt14">Recebimentos concluídos</h3>';
    html += '<div class="table-wrap"><table><thead><tr><th>Código</th><th>Fornecedor</th><th>Status</th><th></th></tr></thead><tbody>';
    concluded.forEach(function(po){
      var sup = findSupplier(po.supplierId);
      html += '<tr><td class="code-cell">'+esc(po.code)+'</td><td>'+(sup?esc(sup.name):'—')+'</td><td>'+statusBadge(po.status)+'</td><td class="right"><a class="btn btn-sm" href="#/compras/'+po.id+'">Ver pedido</a></td></tr>';
    });
    html += '</tbody></table></div>';
  }
  return html;
};
ROUTES.recebimento__after = function(){
  document.querySelectorAll('[data-recv-po]').forEach(function(b){ b.addEventListener('click', function(){
    var po = findPO(b.getAttribute('data-recv-po'));
    if(po) openReceivingWizard(po);
  }); });
};

/* ============ RECEBIMENTO — assistente item a item + impressão de QR Codes ============
   Tela dedicada (modal em três abas separadas por item, uma atividade por
   aba): (1) "Confirmar chegada" — Sim/Não; se "Não", o item fica com 0
   unidades recebidas, sem impressão, e o pedido segue como divergência; só
   com "Sim" a aba 2 libera. (2) "Conferir quantidade" — confere/ajusta a
   quantidade recebida (comparando com a pedida) e confirma que a variedade
   bate com o pedido; só então a aba 3 libera. (3) "Imprimir QR Codes" — na
   quantidade exata confirmada, em folha A4 ou impressora térmica (a escolha
   da impressora em si é feita na janela nativa de impressão do navegador,
   então funciona com qualquer impressora instalada no computador/celular,
   inclusive "Salvar como PDF"). O mesmo código ('PRD:'+id do produto) já é o
   que o sistema coletor usa para bipagem de separação/armazenagem, então a
   etiqueta impressa aqui funciona sem nenhuma mudança nesse outro sistema.
   Depois do último item, uma tela final (renderReceivingFinish) reúne todos
   os itens recebidos e oferece um atalho para imprimir de uma vez as
   etiquetas de todos eles — só aí "Concluir recebimento" fecha o pedido. */
var RECV_WIZ = null; /* { po, idx, tab: 'arrival'|'confirm'|'print', arrived } */
function openReceivingWizard(po){
  var pendingNewProducts = po.items.filter(function(it){ return it.isNew && !it.productId; });
  if(pendingNewProducts.length>0){
    var pit = pendingNewProducts[0];
    openProductForm(null, {name:pit.newName, categoryId:pit.newCategoryId}, function(newProduct){
      pit.productId = newProduct.id;
      setTimeout(function(){ openReceivingWizard(po); }, 0);
    });
    return;
  }
  po.items.forEach(function(it){ it.qtyReceived = it.qtyOrdered; });
  RECV_WIZ = { po: po, idx: 0, tab: 'arrival', arrived: true, forceDeny: false };
  renderReceivingStep();
}
function finalizeReceiving(po){
  var anyDivergence = false;
  po.items.forEach(function(it){
    var qty = it.qtyReceived||0;
    if(qty !== it.qtyOrdered) anyDivergence = true;
    if(qty > 0){
      /* Só reaproveita um local onde o produto já está se ainda sobra espaço
         lá; senão cai no sugeridor geral (que também nunca mistura produto
         diferente no mesmo endereço). */
      var existingWithSpace = locationsForProduct(it.productId, it.variationId)
        .map(function(s){ return findLocation(s.locationId); })
        .find(function(l){ return l && ((l.capacity||0) - stockAtLocation(l.id)) > 0; });
      var suggestion = existingWithSpace || suggestLocationForNewItem(it.productId, it.variationId);
      STATE.storageTasks.push({ id:uid('storage'), poId:po.id, poItemId:it.id, productId:it.productId, variationId:it.variationId,
        qtyPending: qty, suggestedLocationId: suggestion? suggestion.id : null, status:'PENDENTE' });
    }
  });
  po.status = anyDivergence ? 'RECEBIMENTO_COM_DIVERGENCIA' : 'RECEBIDO';
  addAudit('Confirmou recebimento','pedido_compra',po.id, po.code+(anyDivergence?' (com divergência)':''));
  RECV_WIZ = null;
  closeModal(); toast('Recebimento confirmado.','good'); saveState();
}
/* Tela final do assistente, depois do último item: reúne os itens com
   alguma quantidade recebida e oferece um atalho para imprimir de uma vez
   as etiquetas de QR Code de TODOS eles (em vez de precisar repetir a etapa
   "Imprimir QR Codes" item por item — que continua disponível durante o
   assistente, para quem preferir ir imprimindo aos poucos). Só depois de
   passar por aqui (imprimindo tudo ou não) é que "Concluir recebimento"
   fecha o pedido de verdade. */
function renderReceivingFinish(po){
  var itemsToLabel = po.items.filter(function(it){ return (it.qtyReceived||0) > 0; });
  var totalQty = itemsToLabel.reduce(function(s,it){ return s + (it.qtyReceived||0); }, 0);
  var html = '<div class="modal-head"><h3>Recebimento — '+esc(po.code)+' · imprimir etiquetas</h3><button class="modal-close" onclick="closeModal()">×</button></div>';
  html += '<p class="small muted">Todos os itens deste pedido já foram conferidos. Antes de concluir, você pode imprimir de uma vez as etiquetas de QR Code de todos os itens recebidos.</p>';
  if(itemsToLabel.length===0){
    html += '<div class="readonly-banner" style="background:var(--info-bg);color:var(--text);border-color:var(--border)">Nenhum item foi recebido neste pedido — não há etiquetas para imprimir.</div>';
  } else {
    html += '<div class="table-wrap"><table><thead><tr><th>Item</th><th>Etiquetas</th></tr></thead><tbody>';
    itemsToLabel.forEach(function(it){
      var label = it.isNew ? it.newName : productLabel(it.productId, it.variationId);
      html += '<tr><td>'+esc(label)+'</td><td class="qty">'+it.qtyReceived+'</td></tr>';
    });
    html += '</tbody></table></div>';
    html += '<p class="small muted mt14">Total: '+totalQty+' etiqueta(s).</p>';
    html += '<div class="field-row"><div class="field"><label>Formato da etiqueta</label><select id="f-print-all-layout"><option value="a4">Folha A4 (etiquetas em grade)</option><option value="thermal">Impressora térmica (rolo)</option></select></div>';
    html += '<div class="field" id="f-print-all-thermal-wrap" style="display:none"><label>Largura da etiqueta térmica</label><select id="f-print-all-thermal-width"><option value="40">40mm</option><option value="50">50mm</option><option value="58" selected>58mm</option><option value="80">80mm</option><option value="100">100mm</option></select></div></div>';
    html += '<p class="small muted">Ao clicar em gerar, o PDF com as etiquetas aparece aqui embaixo, pronto — use os botões do próprio visualizador de PDF para baixar o arquivo ou imprimir direto (funciona tanto em impressora comum A4 quanto térmica).</p>';
    html += '<div class="mb0"><button type="button" class="btn btn-primary" id="btn-recv-print-all">Imprimir todas as etiquetas ('+totalQty+')</button></div>';
  }
  html += '<div class="modal-foot"><button class="btn" id="btn-recv-finish-back">← Voltar ao último item</button><button class="btn'+(itemsToLabel.length===0?' btn-primary':'')+'" id="btn-recv-finish-conclude">Concluir recebimento</button></div>';
  openModal(html, {wide:true});

  if(itemsToLabel.length>0){
    var layoutSel = document.getElementById('f-print-all-layout');
    layoutSel.addEventListener('change', function(){ document.getElementById('f-print-all-thermal-wrap').style.display = layoutSel.value==='thermal' ? '' : 'none'; });
    document.getElementById('btn-recv-print-all').addEventListener('click', function(){
      var entries = itemsToLabel.map(function(it){
        var product = it.productId ? findProduct(it.productId) : null;
        var label = it.isNew ? it.newName : productLabel(it.productId, it.variationId);
        return { code: 'PRD:'+it.productId, qty: it.qtyReceived, name: label, sku: product?product.sku:'' };
      });
      generateAndShowBatchLabelsPdf(entries, layoutSel.value, document.getElementById('f-print-all-thermal-width').value);
    });
  }
  document.getElementById('btn-recv-finish-back').addEventListener('click', function(){
    var w = RECV_WIZ; if(!w) return;
    w.idx = Math.max(0, po.items.length-1); w.tab = 'print'; w.arrived = true;
    renderReceivingStep();
  });
  document.getElementById('btn-recv-finish-conclude').addEventListener('click', function(){ finalizeReceiving(po); });
}
function renderReceivingStep(){
  var w = RECV_WIZ; if(!w) return;
  var po = w.po;
  if(w.idx >= po.items.length){ renderReceivingFinish(po); return; }
  var it = po.items[w.idx];
  var product = it.productId ? findProduct(it.productId) : null;
  var label = it.isNew ? it.newName : productLabel(it.productId, it.variationId);
  if(it.qtyReceived===undefined || it.qtyReceived===null) it.qtyReceived = it.qtyOrdered;
  if(w.arrived===undefined) w.arrived = true;
  /* passo "Conferir quantidade" e "Imprimir QR Codes" só fazem sentido depois
     de confirmada a chegada — se por algum motivo a tela ficar num desses
     passos sem chegada confirmada como "sim", volta pro passo 1 (segurança). */
  if((w.tab==='confirm' || w.tab==='print') && !w.arrived) w.tab = 'arrival';

  var html = '<div class="modal-head"><h3>Recebimento — '+esc(po.code)+' · item '+(w.idx+1)+'/'+po.items.length+'</h3><button class="modal-close" onclick="closeModal()">×</button></div>';
  html += '<div class="card" style="padding:12px"><div style="font-weight:600;font-size:15px">'+esc(label)+'</div>';
  if(product) html += '<div class="small muted">SKU: '+esc(product.sku)+'</div>';
  html += '<div class="small muted mt8">Quantidade pedida: <strong class="qty">'+it.qtyOrdered+'</strong></div></div>';

  html += '<div class="pill-tabs" style="margin:12px 0">';
  html += '<button type="button" class="pill-tab'+(w.tab==='arrival'?' active':'')+'" data-tab="arrival">1. Confirmar chegada</button>';
  html += '<button type="button" class="pill-tab'+(w.tab==='confirm'?' active':'')+'" data-tab="confirm">2. Conferir quantidade</button>';
  html += '<button type="button" class="pill-tab'+(w.tab==='print'?' active':'')+'" data-tab="print">3. Imprimir QR Codes</button>';
  html += '</div>';

  if(w.tab==='arrival'){
    html += '<div class="field"><label>Este item do pedido chegou?</label><div class="pill-tabs" style="margin:0">';
    html += '<button type="button" class="pill-tab'+(w.arrived?' active':'')+'" data-arrived="yes">Sim, chegou</button>';
    html += '<button type="button" class="pill-tab'+(!w.arrived?' active':'')+'" data-arrived="no">Não chegou</button>';
    html += '</div></div>';
    if(!w.arrived) html += '<div class="readonly-banner mt14" style="background:var(--warn-bg);color:var(--warn);border-color:var(--warn)">Este item vai ficar marcado como não recebido (0 unidades) — o pedido ficará com divergência e nenhum QR Code será impresso para ele agora. Dá pra voltar aqui depois quando o item chegar.</div>';
    html += '<div class="modal-foot"><button class="btn" onclick="closeModal()">Cancelar</button><button class="btn btn-primary" id="btn-recv-confirm-arrival">'+(w.arrived?'Confirmar chegada →':'Confirmar que não chegou →')+'</button></div>';
  } else if(w.tab==='confirm'){
    var vn = variationName(product, it.variationId);
    var mism = Number(it.qtyReceived) !== Number(it.qtyOrdered);
    var showPanel = mism || w.forceDeny;
    var defaultKind = mism ? (Number(it.qtyReceived) < Number(it.qtyOrdered) ? 'FALTA' : 'SOBRA') : 'OUTROS';
    html += '<div class="field"><label>Quantidade recebida agora</label><input type="number" id="f-recv-qty" min="0" value="'+it.qtyReceived+'"></div>';
    html += '<div class="field"><label style="display:flex;align-items:center;gap:8px;font-weight:400;cursor:pointer"><input type="checkbox" id="f-recv-variety-ok" checked style="width:auto"> Confirmo que a variedade recebida'+(vn?' — <strong>'+esc(vn)+'</strong>':'')+' — bate com o que foi pedido</label></div>';
    html += '<div id="recv-mism-wrap" style="display:'+(showPanel?'block':'none')+'">';
    html += '<div class="readonly-banner" style="background:var(--bad-bg);color:var(--bad);border-color:var(--bad)">Isso vai abrir uma divergência na tela de Compras → Divergências, pro escritório tratar com o fornecedor.</div>';
    html += '<div class="field"><label>Tipo de divergência</label><select id="f-recv-kind">'+
      '<option value="FALTA"'+(defaultKind==='FALTA'?' selected':'')+'>Falta — recebido a menos que o pedido ('+it.qtyOrdered+')</option>'+
      '<option value="SOBRA"'+(defaultKind==='SOBRA'?' selected':'')+'>Sobra — recebido a mais que o pedido ('+it.qtyOrdered+')</option>'+
      '<option value="OUTROS"'+(defaultKind==='OUTROS'?' selected':'')+'>Outros — quantidade bate, mas tem outro problema (item errado, avariado, etc.)</option>'+
      '</select></div>';
    html += '<div class="field"><label>Justificativa (o que houve com essa diferença)</label><textarea id="f-recv-justif" rows="2" maxlength="300" placeholder="Conte o que aconteceu"></textarea></div>';
    if(w.forceDeny) html += '<button type="button" class="btn btn-sm" id="btn-recv-cancel-deny">Cancelar divergência, só confirmar quantidade</button>';
    html += '</div>';
    html += '<div class="modal-foot"><button class="btn" id="btn-recv-back-arrival">← Voltar</button>'+(showPanel?'':'<button class="btn btn-danger" id="btn-recv-deny">Negar</button>')+'<button class="btn btn-primary" id="btn-recv-confirm-qty">'+(showPanel?'Registrar divergência e continuar →':'Confirmar quantidade e variedade →')+'</button></div>';
  } else {
    html += '<div class="field"><label>Quantas etiquetas gerar</label><div class="pill-tabs" style="margin:0">'+
      '<button type="button" class="pill-tab active" data-printmode="unit">1 por unidade ('+it.qtyReceived+')</button>'+
      '<button type="button" class="pill-tab" data-printmode="lote">1 só, para o lote</button>'+
      '</div><p class="small muted mt8">Use "1 por unidade" pra colar um código em cada peça antes de guardar — é o mesmo código bipado depois na separação. Use "1 só, para o lote" quando vários itens pequenos ficam juntos numa caixa: gera 1 QR Code pra colar na frente da caixa, representando os '+it.qtyReceived+' que estão dentro (o bipe na separação continua funcionando igual, lendo esse mesmo código).</p></div>';
    html += '<div class="field-row"><div class="field"><label>Formato da etiqueta</label><select id="f-print-layout"><option value="a4">Folha A4 (etiquetas em grade)</option><option value="thermal">Impressora térmica (rolo)</option></select></div>';
    html += '<div class="field" id="f-thermal-width-wrap" style="display:none"><label>Largura da etiqueta térmica</label><select id="f-thermal-width"><option value="40">40mm</option><option value="50">50mm</option><option value="58" selected>58mm</option><option value="80">80mm</option><option value="100">100mm</option></select></div></div>';
    html += '<p class="small muted">Ao clicar em gerar, o PDF com as etiquetas aparece aqui embaixo, pronto — use os botões do próprio visualizador de PDF para baixar o arquivo ou imprimir direto (funciona tanto em impressora comum A4 quanto térmica).</p>';
    html += '<div class="modal-foot"><button class="btn" id="btn-recv-back">← Voltar</button><button class="btn" id="btn-recv-print">Gerar '+it.qtyReceived+' QR Code(s)</button><button class="btn btn-primary" id="btn-recv-next">'+(w.idx+1<po.items.length?'Próximo item →':'Ver resumo e concluir →')+'</button></div>';
  }

  openModal(html, {wide:true});

  document.querySelectorAll('[data-tab]').forEach(function(b){
    b.addEventListener('click', function(){
      var target = b.getAttribute('data-tab');
      if((target==='confirm' || target==='print') && !w.arrived){ toast('Confirme primeiro se o item chegou.','bad'); return; }
      if(w.tab==='confirm'){
        var q = document.getElementById('f-recv-qty');
        if(q && !isNaN(Number(q.value))) it.qtyReceived = Number(q.value);
      }
      w.tab = target; renderReceivingStep();
    });
  });

  if(w.tab==='arrival'){
    document.querySelectorAll('[data-arrived]').forEach(function(b){
      b.addEventListener('click', function(){ w.arrived = b.getAttribute('data-arrived')==='yes'; renderReceivingStep(); });
    });
    document.getElementById('btn-recv-confirm-arrival').addEventListener('click', function(){
      if(w.arrived){ w.tab = 'confirm'; renderReceivingStep(); }
      else {
        it.qtyReceived = 0;
        w.idx += 1; w.arrived = true; w.tab = 'arrival'; w.forceDeny = false; renderReceivingStep();
      }
    });
  } else if(w.tab==='confirm'){
    document.getElementById('btn-recv-back-arrival').addEventListener('click', function(){ w.tab='arrival'; renderReceivingStep(); });
    var qtyInput = document.getElementById('f-recv-qty');
    var confirmBtn = document.getElementById('btn-recv-confirm-qty');
    var denyBtn = document.getElementById('btn-recv-deny');
    var cancelDenyBtn = document.getElementById('btn-recv-cancel-deny');
    qtyInput.addEventListener('input', function(){
      var isMism = Number(qtyInput.value) !== Number(it.qtyOrdered);
      var show = isMism || w.forceDeny;
      document.getElementById('recv-mism-wrap').style.display = show ? 'block' : 'none';
      confirmBtn.textContent = show ? 'Registrar divergência e continuar →' : 'Confirmar quantidade e variedade →';
      if(denyBtn) denyBtn.style.display = show ? 'none' : '';
    });
    if(denyBtn) denyBtn.addEventListener('click', function(){
      var q = Number(qtyInput.value);
      if(!isNaN(q) && q>=0) it.qtyReceived = q;
      w.forceDeny = true; renderReceivingStep();
    });
    if(cancelDenyBtn) cancelDenyBtn.addEventListener('click', function(){
      var q = Number(qtyInput.value);
      if(!isNaN(q) && q>=0) it.qtyReceived = q;
      w.forceDeny = false; renderReceivingStep();
    });
    confirmBtn.addEventListener('click', function(){
      var qty = Number(qtyInput.value);
      if(isNaN(qty) || qty<0){ toast('Informe uma quantidade válida.','bad'); return; }
      if(!document.getElementById('f-recv-variety-ok').checked){ toast('Confirme que a variedade recebida bate com o pedido — ou volte e marque "Não chegou" se o item estiver errado.','bad'); return; }
      var isMism = qty !== Number(it.qtyOrdered);
      var showPanel = isMism || w.forceDeny;
      if(!showPanel){ it.qtyReceived = qty; w.forceDeny = false; w.tab = 'print'; renderReceivingStep(); return; }
      var kind = document.getElementById('f-recv-kind').value;
      var justifEl = document.getElementById('f-recv-justif');
      var justif = justifEl ? justifEl.value.trim() : '';
      if(justif.length < 3){ toast('Escreva a justificativa da diferença.','bad'); return; }
      if(kind==='FALTA' && !(qty < it.qtyOrdered)){ toast('Para "Falta", a quantidade recebida precisa ser menor que a pedida ('+it.qtyOrdered+'). Ajuste a quantidade ou escolha outro tipo.','bad'); return; }
      if(kind==='SOBRA' && !(qty > it.qtyOrdered)){ toast('Para "Sobra", a quantidade recebida precisa ser maior que a pedida ('+it.qtyOrdered+'). Ajuste a quantidade ou escolha outro tipo.','bad'); return; }
      var actualQty = kind==='OUTROS' ? null : qty;
      confirmBtn.disabled = true; confirmBtn.textContent = 'Registrando…';
      supabaseClient.rpc('create_occurrence', { p: {
        stage:'ARMAZENAGEM', kind: kind,
        expected_qty: it.qtyOrdered, actual_qty: actualQty, justification: justif,
        product_id: it.productId||null, variation_id: it.variationId||null,
        product_label: label, ref_type:'compra', ref_id: po.id, ref_item_id: it.id, location_code: null
      } }).then(function(r){
        if(r.error) throw r.error;
        it.qtyReceived = qty; w.forceDeny = false;
        addAudit('Divergência na conferência do recebimento','pedido_compra',po.id, po.code+' · '+label+' · pedido '+it.qtyOrdered+' recebido '+qty+' · '+kind);
        toast('Divergência registrada. Vai aparecer em Compras → Divergências.','good');
        w.tab = 'print'; renderReceivingStep();
      }).catch(function(err){
        confirmBtn.disabled = false; confirmBtn.textContent = 'Registrar divergência e continuar →';
        toast('Não foi possível registrar a divergência.'+errDetail(err),'bad');
      });
    });
  } else {
    var layoutSel = document.getElementById('f-print-layout');
    layoutSel.addEventListener('change', function(){ document.getElementById('f-thermal-width-wrap').style.display = layoutSel.value==='thermal' ? '' : 'none'; });
    document.getElementById('btn-recv-back').addEventListener('click', function(){ w.tab='confirm'; renderReceivingStep(); });
    var printBtn = document.getElementById('btn-recv-print');
    var printQty = it.qtyReceived;
    document.querySelectorAll('[data-printmode]').forEach(function(b){
      b.addEventListener('click', function(){
        document.querySelectorAll('[data-printmode]').forEach(function(x){ x.classList.remove('active'); });
        b.classList.add('active');
        printQty = b.getAttribute('data-printmode')==='lote' ? 1 : it.qtyReceived;
        printBtn.textContent = 'Gerar '+printQty+' QR Code(s)';
      });
    });
    printBtn.addEventListener('click', function(){
      if(!it.qtyReceived || it.qtyReceived<=0){ toast('Quantidade recebida precisa ser maior que zero para imprimir.','bad'); return; }
      if(!product){ toast('Produto não encontrado.','bad'); return; }
      generateAndShowLabelsPdf('PRD:'+product.id, printQty, layoutSel.value, document.getElementById('f-thermal-width').value, label, product.sku);
    });
    document.getElementById('btn-recv-next').addEventListener('click', function(){
      w.idx += 1; w.arrived = true; w.tab = 'arrival'; w.forceDeny = false; renderReceivingStep();
    });
  }
}
/* Mecanismo de ÚLTIMO RECURSO, só usado quando o QR Code ou o jsPDF não
   carregam (ex.: falha de rede): gera `qty` etiquetas com QR Code num
   #print-area oculto e chama window.print() na própria janela — de
   propósito, NÃO abre uma nova janela/aba (window.open), porque o Artifact
   publicado roda dentro de um iframe sandboxed sem allow-popups. Esse mesmo
   sandbox também falta o allow-modals necessário para
   window.print()/alert()/confirm(), então essa chamada pode ser ignorada
   silenciosamente — por isso o caminho principal agora é
   generateAndShowLabelsPdf() (acima), que embute um PDF de verdade no modal,
   sem depender de window.print() nem de nenhuma permissão do sandbox. Esta
   função só é chamada quando o PDF em si não pôde ser gerado.
   `code` é o texto codificado no QR; `name`/`sku` são só o texto impresso
   embaixo da etiqueta (sku é opcional — ex.: localizações não têm SKU). */
function printQrLabels(code, qty, layout, thermalWidthMm, name, sku){
  qty = Math.max(1, Math.min(500, Math.floor(Number(qty))||0));
  var area = document.getElementById('print-area');
  if(!area){ area = document.createElement('div'); area.id = 'print-area'; document.body.appendChild(area); }
  var pageStyle = document.getElementById('print-page-style');
  if(!pageStyle){ pageStyle = document.createElement('style'); pageStyle.id = 'print-page-style'; document.head.appendChild(pageStyle); }

  sku = sku || '';
  name = name || '';
  var thermalPx = (Number(thermalWidthMm)||58) * 2;

  var labelsHtml = '';
  for(var i=0;i<qty;i++){
    labelsHtml += '<div class="label-'+(layout==='a4'?'a4':'thermal')+'"><div class="label-qr" id="print-qr-'+i+'"></div><div class="label-name">'+esc(name)+'</div>'+(sku?'<div class="label-code">'+esc(sku)+'</div>':'')+'</div>';
  }
  area.className = layout==='a4' ? 'print-sheet-a4' : 'print-sheet-thermal';
  area.innerHTML = labelsHtml;

  pageStyle.textContent = layout==='a4' ? '@page { size: A4; margin: 10mm; }' : '@page { size: '+(Number(thermalWidthMm)||58)+'mm auto; margin: 2mm; }';

  ensureQrLib(function(ok){
    for(var i=0;i<qty;i++){
      (function(i){
        var el = document.getElementById('print-qr-'+i);
        if(!el) return;
        if(ok && window.QRCode){
          try{ new QRCode(el, { text: code, width: layout==='a4'?110:thermalPx, height: layout==='a4'?110:thermalPx, correctLevel: QRCode.CorrectLevel.M }); }
          catch(e){ el.textContent = code; }
        } else {
          el.textContent = code;
        }
      })(i);
    }
    setTimeout(function(){ showPrintPreview(qty); }, 150);
  });
}
/* window.print() sozinho não é confiável aqui: o Artifact publicado roda num
   iframe com sandbox="allow-scripts allow-same-origin allow-forms" (sem
   allow-modals) — confirmado inspecionando o próprio iframe — e por
   especificação, sem allow-modals o navegador ignora silenciosamente
   window.print()/alert()/confirm(). Por isso esta função só entra em cena
   como fallback de ÚLTIMO RECURSO (quando o PDF embutido de
   generateAndShowLabelsPdf()/generateAndShowBatchLabelsPdf() não pôde ser
   gerado): mostramos as etiquetas já prontas na própria tela (dentro do
   modal aberto), com instruções para o disparo manual do navegador
   (Ctrl+P/Cmd+P, ou o menu de impressão no celular) — que funciona
   independentemente do sandbox, porque é uma ação do usuário, não um
   script. Ainda tentamos window.print() de brinde (pode funcionar em outros
   contextos), mas nunca dependemos dele. */
function showPrintPreview(qty){
  var modal = document.querySelector('.modal');
  var old = document.getElementById('print-preview-inline');
  if(old) old.remove();
  if(modal){
    var wrap = document.createElement('div');
    wrap.id = 'print-preview-inline';
    wrap.style.marginTop = '14px';
    var banner = document.createElement('div');
    banner.className = 'readonly-banner';
    banner.style.background = 'var(--accent-bg)'; banner.style.color = 'var(--accent)'; banner.style.borderColor = 'var(--accent)';
    banner.innerHTML = '<strong>'+qty+' etiqueta(s) pronta(s)</strong> — para imprimir agora: no computador, aperte <strong>Ctrl+P</strong> (Windows/Linux) ou <strong>Cmd+P</strong> (Mac); no celular, abra o menu do navegador (⋮ ou compartilhar) e toque em "Imprimir". A página já sai ajustada, só com as etiquetas.';
    wrap.appendChild(banner);
    var area = document.getElementById('print-area');
    if(area){
      var clone = area.cloneNode(true);
      clone.removeAttribute('id');
      clone.style.cssText = 'max-height:260px;overflow:auto;border:1px solid var(--border);border-radius:10px;padding:10px;background:#fff;margin-top:8px';
      wrap.appendChild(clone);
    }
    var foot = modal.querySelector('.modal-foot');
    if(foot) modal.insertBefore(wrap, foot); else modal.appendChild(wrap);
    try{ wrap.scrollIntoView({behavior:'smooth', block:'nearest'}); }catch(e){}
  }
  try{ window.print(); }catch(e){ /* esperado neste ambiente sandboxed — as instruções acima já cobrem o caminho manual */ }
}

/* ============ ESTOQUE / MOVIMENTAÇÕES ============ */
ROUTES.estoque = function(){
  if(STATE.stock.length===0) return emptyState('Nenhum estoque registrado ainda.');
  var html = '<div class="toolbar"><input type="search" id="f-search-stock" placeholder="Buscar produto…" style="width:260px"></div>';
  html += '<div class="table-wrap"><table><thead><tr><th>Produto</th><th>Localização</th><th>Quantidade</th><th></th></tr></thead><tbody id="stock-tbody"></tbody></table></div>';
  return html;
};
ROUTES.estoque__after = function(){
  function renderRows(filter){
    var f=(filter||'').toLowerCase();
    var rows = STATE.stock.filter(function(s){ var lbl=productLabel(s.productId,s.variationId).toLowerCase(); return !f || lbl.indexOf(f)>=0; });
    var tbody = document.getElementById('stock-tbody');
    if(rows.length===0){ tbody.innerHTML='<tr><td colspan="4" class="empty-state">Nada encontrado.</td></tr>'; return; }
    tbody.innerHTML = rows.map(function(s){
      return '<tr><td>'+esc(productLabel(s.productId,s.variationId))+'</td><td>'+esc(locationLabel(s.locationId))+'</td><td class="qty">'+s.quantity+'</td><td class="right"><button class="btn btn-sm" data-adjust="'+s.id+'">Ajustar</button></td></tr>';
    }).join('');
    tbody.querySelectorAll('[data-adjust]').forEach(function(b){ b.addEventListener('click', function(){ openAdjustStock(b.getAttribute('data-adjust')); }); });
  }
  renderRows('');
  document.getElementById('f-search-stock').addEventListener('input', function(e){ renderRows(e.target.value); });
};
function openAdjustStock(stockId){
  var s = byId(STATE.stock, stockId);
  if(!s) return;
  var html = '<div class="modal-head"><h3>Ajustar estoque</h3><button class="modal-close" onclick="closeModal()">×</button></div>';
  html += '<p>'+esc(productLabel(s.productId,s.variationId))+' em '+esc(locationLabel(s.locationId))+'</p>';
  html += '<div class="field"><label>Nova quantidade</label><input type="number" min="0" id="f-adjust-qty" value="'+s.quantity+'"></div>';
  html += '<div class="field"><label>Motivo do ajuste</label><input type="text" id="f-adjust-note" placeholder="ex: contagem de inventário"></div>';
  html += '<div class="modal-foot"><button class="btn" onclick="closeModal()">Cancelar</button><button class="btn btn-primary" id="btn-save-adjust">Salvar ajuste</button></div>';
  openModal(html);
  document.getElementById('btn-save-adjust').addEventListener('click', function(){
    var newQty = Number(document.getElementById('f-adjust-qty').value);
    var note = document.getElementById('f-adjust-note').value.trim();
    var delta = newQty - s.quantity;
    if(delta!==0){
      adjustStock(s.productId, s.variationId, s.locationId, delta);
      addMovement('ajuste', s.productId, s.variationId, delta, s.locationId, 'ajuste', null, note);
      addAudit('Ajustou estoque','estoque',s.productId, (delta>0?'+':'')+delta+' em '+locationLabel(s.locationId)+(note?' — '+note:''));
    }
    closeModal(); toast('Estoque ajustado.','good'); saveState();
  });
}

ROUTES.movimentacoes = function(){
  if(STATE.stockMovements.length===0) return emptyState('Nenhuma movimentação registrada.');
  var html = '<div class="table-wrap"><table><thead><tr><th>Data</th><th>Tipo</th><th>Produto</th><th>Qtd.</th><th>Local</th><th>Usuário</th><th>Nota</th></tr></thead><tbody>';
  STATE.stockMovements.slice(0,300).forEach(function(m){
    html += '<tr><td>'+fmtDate(m.timestamp)+'</td><td>'+statusMovBadge(m.type)+'</td><td>'+esc(productLabel(m.productId,m.variationId))+'</td><td class="qty">'+m.quantity+'</td><td>'+esc(locationLabel(m.locationId))+'</td><td>'+esc(m.userName)+'</td><td class="small muted">'+esc(m.note||'')+'</td></tr>';
  });
  html += '</tbody></table></div>';
  return html;
};
function statusMovBadge(t){
  var map = { entrada:'good', saida:'bad', ajuste:'warn', transferencia:'info' };
  return '<span class="badge badge-'+(map[t]||'info')+'">'+esc(movTypeLabel(t))+'</span>';
}

/* ============ CONSULTA DE ESTOQUE ============
   Tela dedicada (grupo "Estoque") para consultar rapidamente a situação de
   qualquer produto cadastrado: busca por SKU, e ao clicar num resultado
   mostra o total em estoque somando todas as variações, a quantidade de
   cada variação separadamente e as últimas movimentações desse produto —
   pedido explícito da usuária. Reaproveita os mesmos helpers de estoque
   (totalStockForProduct, variationName, stockMovements) já usados na tela
   de detalhe de Produtos, só que com foco só na consulta (sem edição). */
ROUTES['consulta-estoque'] = function(args){
  if(args && args[0]) return stockQueryDetailHtml(args[0]);
  var html = '<p class="muted small mb0">Busque um produto pelo SKU e clique nele para ver o total em estoque, a quantidade de cada variação e as últimas movimentações.</p>';
  html += '<div class="toolbar mt14"><div class="toolbar-left"><input type="search" id="f-search-stock-query" placeholder="Buscar por SKU…" style="width:280px"></div></div>';
  if(STATE.products.length===0){
    html += emptyState('Nenhum produto cadastrado ainda.');
  } else {
    html += '<div class="table-wrap"><table><thead><tr><th>SKU</th><th>Produto</th><th>Categoria</th><th>Estoque total</th><th></th></tr></thead><tbody id="stock-query-tbody"></tbody></table></div>';
  }
  return html;
};
function renderStockQueryRows(filter){
  var tbody = document.getElementById('stock-query-tbody');
  if(!tbody) return;
  var f = (filter||'').toLowerCase().trim();
  var rows = STATE.products.filter(function(p){ return !f || p.sku.toLowerCase().indexOf(f)>=0; });
  if(rows.length===0){ tbody.innerHTML = '<tr><td colspan="5" class="empty-state">Nenhum produto encontrado com esse SKU.</td></tr>'; return; }
  tbody.innerHTML = rows.map(function(p){
    var cat = findCategory(p.categoryId);
    var total = totalStockForProduct(p.id);
    return '<tr><td class="code-cell">'+esc(p.sku)+'</td><td><a href="#/consulta-estoque/'+p.id+'">'+esc(p.name)+'</a></td><td>'+(cat?esc(cat.name):'—')+'</td><td class="qty">'+total+(total===0?' <span class="badge badge-warn">sem estoque</span>':'')+'</td><td class="right"><a class="btn btn-sm" href="#/consulta-estoque/'+p.id+'">Ver</a></td></tr>';
  }).join('');
}
ROUTES['consulta-estoque__after'] = function(args){
  if(args && args[0]) return;
  renderStockQueryRows('');
  var search = document.getElementById('f-search-stock-query');
  if(search) search.addEventListener('input', function(){ renderStockQueryRows(search.value); });
};
function stockQueryDetailHtml(id){
  var p = findProduct(id);
  if(!p) return emptyState('Produto não encontrado.');
  var cat = findCategory(p.categoryId);
  var movs = STATE.stockMovements.filter(function(m){return m.productId===id;}).slice(0,20);
  var totalGeral = totalStockForProduct(id);
  var html = '<div class="toolbar"><a href="#/consulta-estoque" class="small">← Voltar para consulta de estoque</a></div>';
  html += '<div class="detail-grid">';
  html += '<div class="card"><h3>'+esc(p.name)+'</h3><div class="muted small mt8">SKU '+esc(p.sku)+(cat?' · '+esc(cat.name):'')+(p.brand? ' · '+esc(p.brand):'')+'</div>';
  html += '<div class="stat-line mt14"><span class="k">Estoque total (todas as variações)</span><span class="qty">'+totalGeral+'</span></div>';
  if(p.variations && p.variations.length){
    html += '<h4 class="mt14">Quantidade por variação</h4>';
    html += '<div class="table-wrap"><table><thead><tr><th>Variação</th><th>Quantidade</th></tr></thead><tbody>';
    p.variations.forEach(function(v){ html += '<tr><td>'+esc(v.name)+'</td><td class="qty">'+totalStockForProduct(id, v.id)+'</td></tr>'; });
    html += '</tbody></table></div>';
  } else {
    html += '<p class="small muted mt8">Este produto não tem variações cadastradas — o total acima já é o estoque completo dele.</p>';
  }
  html += '</div>';
  html += '<div class="card"><h4>Últimas movimentações</h4>';
  if(movs.length===0) html += emptyState('Sem movimentações registradas para este produto.');
  else {
    html += '<ul class="timeline">';
    movs.forEach(function(m){
      var vn = variationName(p, m.variationId);
      html += '<li><span class="t">'+fmtDate(m.timestamp)+' · '+esc(m.userName)+'</span>'+esc(movTypeLabel(m.type))+' de '+m.quantity+' un.'+(vn?' — '+esc(vn):'')+' em '+esc(locationLabel(m.locationId))+(m.note?' — '+esc(m.note):'')+'</li>';
    });
    html += '</ul>';
  }
  html += '</div>';
  html += '</div>';
  return html;
}

/* ============ VENDAS ============ */
ROUTES.vendas = function(args){
  if(args && args[0]) return salesOrderDetailHtml(args[0]);
  var html = '<div class="toolbar"><div></div><div class="toolbar-left">';
  html += '<button class="btn btn-primary" id="btn-add-so-loja">+ Venda na loja</button>';
  html += '<button class="btn" id="btn-add-so-online">+ Pedido online</button>';
  html += '</div></div>';
  if(STATE.salesOrders.length===0) html += emptyState('Nenhum pedido de venda registrado.');
  else {
    html += '<div class="table-wrap"><table><thead><tr><th>Código</th><th>Canal</th><th>Cliente</th><th>Prioridade</th><th>Status</th><th></th></tr></thead><tbody>';
    STATE.salesOrders.slice().reverse().forEach(function(o){
      var cus = findCustomer(o.customerId);
      html += '<tr><td class="code-cell">'+esc(o.code)+'</td><td>'+(o.channel==='LOJA'?'Loja física':'Online')+'</td><td>'+(cus?esc(cus.name):'Consumidor')+'</td><td class="'+(o.priority==='ALTA'?'priority-alta':'')+'">'+(o.priority==='ALTA'?'Alta':'Normal')+'</td><td>'+statusBadge(o.status)+'</td><td class="right"><a class="btn btn-sm" href="#/vendas/'+o.id+'">Ver</a></td></tr>';
    });
    html += '</tbody></table></div>';
  }
  return html;
};
var TEMP_SO_ITEMS = [];
function openSalesOrderForm(channel){
  TEMP_SO_ITEMS = [];
  renderSOModal(channel);
}
function renderSOModal(channel){
  var html = '<div class="modal-head"><h3>'+(channel==='LOJA'?'Nova venda na loja':'Novo pedido online')+'</h3><button class="modal-close" onclick="closeModal()">×</button></div>';
  html += '<div class="field"><label>Cliente (opcional)</label><div class="flex gap8"><select id="f-so-customer" style="flex:1"><option value="">Consumidor não identificado</option>'+selectOptions(STATE.customers,'id',function(c){return c.name;})+'</select><button class="btn btn-sm" type="button" id="btn-quick-cus">+ Novo</button></div></div>';
  html += '<h4>Itens</h4><div id="so-items"></div>';
  html += '<button class="btn btn-sm" type="button" id="btn-so-add-item">+ Adicionar item</button>';
  html += '<div class="modal-foot"><button class="btn" onclick="closeModal()">Cancelar</button><button class="btn btn-primary" id="save-so">Criar pedido</button></div>';
  openModal(html, {wide:true});
  document.getElementById('btn-quick-cus').addEventListener('click', function(){ openPartyForm('customers', null, function(c){ renderSOModal(channel); setTimeout(function(){ document.getElementById('f-so-customer').value=c.id; },0); }); });
  document.getElementById('btn-so-add-item').addEventListener('click', function(){ TEMP_SO_ITEMS.push({key:Math.random().toString(36).slice(2,8), productId:'', variationId:'', qty:1}); renderSoItemRows(); });
  document.getElementById('save-so').addEventListener('click', function(){ submitSalesOrder(channel); });
  renderSoItemRows();
}
function renderSoItemRows(){
  var wrap = document.getElementById('so-items');
  if(!wrap) return;
  if(TEMP_SO_ITEMS.length===0){ wrap.innerHTML='<div class="small muted mt8">Nenhum item adicionado.</div>'; return; }
  wrap.innerHTML = TEMP_SO_ITEMS.map(function(it, idx){
    var p = findProduct(it.productId);
    var avail = p ? totalStockForProduct(p.id, it.variationId||undefined) : null;
    var row = '<div class="card" style="padding:12px;margin-bottom:8px;">';
    row += '<div class="flex gap8 items-center"><label class="mb0" style="flex:1">Item '+(idx+1)+'</label><button type="button" class="btn btn-sm btn-ghost" data-rm-item="'+idx+'">Remover</button></div>';
    row += '<div class="field-row mt8"><div class="field"><label>Produto</label><select data-f="productId" data-idx="'+idx+'"><option value="">Selecione…</option>'+selectOptions(activeProducts(),'id',function(pp){return pp.sku+' — '+pp.name;}, it.productId)+'</select></div>';
    if(p && p.variations && p.variations.length){
      row += '<div class="field"><label>Variação</label><select data-f="variationId" data-idx="'+idx+'"><option value="">—</option>'+selectOptions(p.variations,'id',function(v){return v.name;}, it.variationId)+'</select></div>';
    }
    row += '</div>';
    row += '<div class="field"><label>Quantidade'+(p?' (disponível: '+avail+')':'')+'</label><input type="number" min="1" value="'+it.qty+'" data-f="qty" data-idx="'+idx+'"></div>';
    if(p && avail!==null && avail < it.qty) row += '<div class="badge badge-warn">Estoque insuficiente</div>';
    row += '</div>';
    return row;
  }).join('');
  wrap.querySelectorAll('[data-rm-item]').forEach(function(b){ b.addEventListener('click', function(){ TEMP_SO_ITEMS.splice(Number(b.getAttribute('data-rm-item')),1); renderSoItemRows(); }); });
  wrap.querySelectorAll('[data-f]').forEach(function(el){
    el.addEventListener('change', function(){
      var idx=Number(el.getAttribute('data-idx')); var f=el.getAttribute('data-f');
      TEMP_SO_ITEMS[idx][f] = (f==='qty')? Number(el.value): el.value;
      if(f==='productId') renderSoItemRows();
    });
  });
}
function submitSalesOrder(channel){
  if(TEMP_SO_ITEMS.length===0){ toast('Adicione ao menos um item.','bad'); return; }
  for(var i=0;i<TEMP_SO_ITEMS.length;i++){
    if(!TEMP_SO_ITEMS[i].productId){ toast('Selecione o produto do item '+(i+1)+'.','bad'); return; }
    if(!TEMP_SO_ITEMS[i].qty || TEMP_SO_ITEMS[i].qty<=0){ toast('Informe a quantidade do item '+(i+1)+'.','bad'); return; }
  }
  var id = uid('so');
  var code = 'PED-'+pad4(STATE.meta.seq.so-1);
  var items = TEMP_SO_ITEMS.map(function(it){ return { id:uid('soi'), productId:it.productId, variationId:it.variationId||null, qty:it.qty, locationId:null, separated:false, conferred:false }; });
  var customerId = document.getElementById('f-so-customer') ? document.getElementById('f-so-customer').value || null : null;
  /* Venda na loja física: só libera pra separação DEPOIS do pagamento — o
     pedido nasce direto em "Aguardando pagamento". Online segue como antes
     (vai direto pra separação; pagamento online já é resolvido fora daqui). */
  var initialStatus = channel==='LOJA' ? 'AGUARDANDO_PAGAMENTO' : 'AGUARDANDO_SEPARACAO';
  STATE.salesOrders.push({ id:id, code:code, channel:channel, customerId:customerId, items:items, status:initialStatus, priority: channel==='LOJA'?'ALTA':'NORMAL', createdAt:Date.now(), createdBy: currentUser()?currentUser().id:null });
  addAudit('Criou pedido de venda','pedido_venda',id,code);
  closeModal(); toast('Pedido criado.','good'); saveState();
  setRoute('/vendas/'+id);
}

function salesOrderDetailHtml(id){
  var o = findSO(id);
  if(!o) return emptyState('Pedido não encontrado.');
  var cus = findCustomer(o.customerId);
  var html = '<div class="toolbar"><a href="#/vendas" class="small">← Voltar</a></div>';
  html += '<div class="card"><div class="flex" style="justify-content:space-between"><div><h3>'+esc(o.code)+'</h3><div class="muted small">'+(o.channel==='LOJA'?'Loja física':'Online')+' · Cliente: '+(cus?esc(cus.name):'Consumidor não identificado')+' · Prioridade: <span class="'+(o.priority==='ALTA'?'priority-alta':'')+'">'+(o.priority==='ALTA'?'Alta':'Normal')+'</span></div></div>'+statusBadge(o.status)+'</div>';
  html += '<div class="table-wrap mt14"><table><thead><tr><th>Produto</th><th>Qtd.</th><th>Local</th><th>Separado</th><th>Conferido</th></tr></thead><tbody>';
  var total = 0;
  o.items.forEach(function(it){
    var p = findProduct(it.productId);
    if(p && p.price) total += p.price*it.qty;
    html += '<tr><td>'+esc(productLabel(it.productId,it.variationId))+'</td><td class="qty">'+it.qty+'</td><td>'+(it.locationId?esc(locationLabel(it.locationId)):'—')+'</td><td>'+(it.separated?'✓':'—')+'</td><td>'+(it.conferred?'✓':'—')+'</td></tr>';
  });
  html += '</tbody></table></div>';
  if(total>0) html += '<div class="mt14 right"><strong>Total: '+money(total)+'</strong></div>';
  if(o.status==='AGUARDANDO_SEPARACAO' || o.status==='EM_SEPARACAO') html += '<div class="readonly-banner mt14">Pedido aguardando separação (separação é feita no sistema coletor).</div>';
  if(o.status==='EM_CONFERENCIA') html += '<div class="readonly-banner mt14">Pedido em conferência (conferência é feita no sistema coletor).</div>';
  if(o.status==='AGUARDANDO_PAGAMENTO') html += '<div class="mt14"><a class="btn btn-primary" href="#/pagamento">Ir para pagamento →</a></div>';
  if(o.status==='AGUARDANDO_EXPEDICAO') html += '<div class="mt14"><a class="btn btn-primary" href="#/expedicao">Ir para expedição →</a></div>';
  var shipment = STATE.shipments.find(function(s){return s.salesOrderId===o.id;});
  if(shipment){
    html += '<h4 class="mt14">Rastreamento</h4><div class="card">';
    html += '<div class="stat-line"><span class="k">Transportadora</span><span>'+esc(shipment.carrier)+'</span></div>';
    html += '<div class="stat-line"><span class="k">Código de rastreio</span><span class="mono">'+esc(shipment.trackingCode)+'</span></div>';
    html += '<ul class="timeline mt8">';
    shipment.events.forEach(function(ev){ html += '<li><span class="t">'+fmtDate(ev.timestamp)+'</span>'+esc(ev.status)+(ev.note?' — '+esc(ev.note):'')+'</li>'; });
    html += '</ul>';
    if(o.status==='ENVIADO'){
      html += '<div class="flex gap8 mt8"><input type="text" id="f-ship-event" placeholder="Novo status (ex: Em rota de entrega)" style="flex:1"><button class="btn btn-sm" id="btn-add-ship-event">Adicionar</button><button class="btn btn-sm btn-primary" id="btn-mark-delivered">Marcar entregue</button></div>';
    }
    html += '</div>';
  }
  html += '</div>';
  return html;
}
ROUTES.vendas__after = function(args){
  if(args && args[0]){
    var o = findSO(args[0]);
    var addEv = document.getElementById('btn-add-ship-event');
    if(addEv) addEv.addEventListener('click', function(){
      var val = document.getElementById('f-ship-event').value.trim();
      if(!val) return;
      var shipment = STATE.shipments.find(function(s){return s.salesOrderId===o.id;});
      shipment.events.push({status:val, timestamp:Date.now()});
      addAudit('Atualizou rastreio','pedido_venda',o.id,val);
      toast('Evento adicionado.','good'); saveState();
    });
    var deliv = document.getElementById('btn-mark-delivered');
    if(deliv) deliv.addEventListener('click', function(){
      var shipment = STATE.shipments.find(function(s){return s.salesOrderId===o.id;});
      shipment.events.push({status:'Entregue', timestamp:Date.now()});
      o.status='CONCLUIDO';
      addAudit('Marcou como entregue','pedido_venda',o.id,o.code);
      toast('Pedido concluído.','good'); saveState();
    });
    return;
  }
  var b1 = document.getElementById('btn-add-so-loja'); if(b1) b1.addEventListener('click', function(){ openSalesOrderForm('LOJA'); });
  var b2 = document.getElementById('btn-add-so-online'); if(b2) b2.addEventListener('click', function(){ openSalesOrderForm('ONLINE'); });
};

/* ============ PAGAMENTO (loja física) ============ */
function alreadyPaid(orderId){ return STATE.payments.some(function(p){ return p.salesOrderId===orderId; }); }
/* Segurança: um pedido de loja já pago (gate antes da separação) não deve
   pedir pagamento de novo caso volte a aparecer como "Aguardando pagamento"
   depois de conferido (isso pode acontecer na ponte com o coletor, que é
   quem resolve esse status lá — fora do que a gente controla aqui). Se já
   tem um pagamento registrado pra ele, conclui direto, sem cobrar de novo. */
function autoResolveDoublePaid(){
  var changed = false;
  STATE.salesOrders.forEach(function(o){
    if(o.status==='AGUARDANDO_PAGAMENTO' && alreadyPaid(o.id)){
      o.status = 'CONCLUIDO';
      addAudit('Concluiu automaticamente (já pago antes da separação)','pedido_venda',o.id,o.code);
      changed = true;
    }
  });
  if(changed) saveState();
}
ROUTES.pagamento = function(){
  autoResolveDoublePaid();
  var q = STATE.salesOrders.filter(function(o){ return o.status==='AGUARDANDO_PAGAMENTO'; });
  if(q.length===0) return emptyState('Nenhum pedido aguardando pagamento.');
  var html = '<div class="table-wrap"><table><thead><tr><th>Pedido</th><th>Cliente</th><th>Total</th><th></th></tr></thead><tbody>';
  q.forEach(function(o){
    var cus = findCustomer(o.customerId);
    var total = 0; o.items.forEach(function(it){ var p=findProduct(it.productId); if(p&&p.price) total+=p.price*it.qty; });
    html += '<tr><td class="code-cell">'+esc(o.code)+'</td><td>'+(cus?esc(cus.name):'Consumidor')+'</td><td>'+(total>0?money(total):'—')+'</td><td class="right"><button class="btn btn-sm btn-primary" data-pay="'+o.id+'">Receber pagamento</button></td></tr>';
  });
  html += '</tbody></table></div>';
  return html;
};
ROUTES.pagamento__after = function(){ document.querySelectorAll('[data-pay]').forEach(function(b){ b.addEventListener('click', function(){ openPaymentFlow(b.getAttribute('data-pay')); }); }); };
function openPaymentFlow(orderId){
  var o = findSO(orderId);
  if(!o) return;
  var total = 0; o.items.forEach(function(it){ var p=findProduct(it.productId); if(p&&p.price) total+=p.price*it.qty; });
  var html = '<div class="modal-head"><h3>Pagamento — '+esc(o.code)+'</h3><button class="modal-close" onclick="closeModal()">×</button></div>';
  html += '<div class="table-wrap"><table><thead><tr><th>Item</th><th>Qtd.</th></tr></thead><tbody>';
  o.items.forEach(function(it){ html += '<tr><td>'+esc(productLabel(it.productId,it.variationId))+'</td><td class="qty">'+it.qty+'</td></tr>'; });
  html += '</tbody></table></div>';
  html += '<div class="field-row mt14"><div class="field"><label>Método</label><select id="f-pay-method"><option value="Dinheiro">Dinheiro</option><option value="Cartão">Cartão</option><option value="Pix">Pix</option></select></div>';
  html += '<div class="field"><label>Valor recebido (R$)</label><input type="number" step="0.01" min="0" id="f-pay-amount" value="'+(total>0?total.toFixed(2):'')+'"></div></div>';
  html += '<div class="modal-foot"><button class="btn" onclick="closeModal()">Cancelar</button><button class="btn btn-primary" id="btn-confirm-pay">Confirmar pagamento</button></div>';
  openModal(html, {wide:true});
  document.getElementById('btn-confirm-pay').addEventListener('click', function(){
    var method = document.getElementById('f-pay-method').value;
    var amount = Number(document.getElementById('f-pay-amount').value)||0;
    var u = currentUser();
    var isFirstPayment = !alreadyPaid(o.id);
    STATE.payments.push({ id:uid('pay'), salesOrderId:o.id, amount:amount, method:method, createdBy:u?u.id:null, createdAt:Date.now() });
    addAudit('Recebeu pagamento','pedido_venda',o.id, method+' — '+money(amount));
    if(isFirstPayment && o.channel==='LOJA'){
      /* Primeiro pagamento de uma venda na loja = o gate antes da separação.
         Libera o pedido pro coletor separar agora. */
      o.status = 'AGUARDANDO_SEPARACAO';
      closeModal(); toast('Pagamento confirmado. Liberado para separação.','good'); saveState();
    } else {
      o.status = 'CONCLUIDO';
      closeModal(); toast('Pagamento confirmado. Pedido concluído.','good'); saveState();
    }
  });
}

/* ============ EXPEDIÇÃO (vendas online) ============ */
ROUTES.expedicao = function(){
  var q = STATE.salesOrders.filter(function(o){ return o.status==='AGUARDANDO_EXPEDICAO'; });
  if(q.length===0) return emptyState('Nenhum pedido aguardando expedição.');
  var html = '<div class="table-wrap"><table><thead><tr><th>Pedido</th><th>Cliente</th><th>Itens</th><th></th></tr></thead><tbody>';
  q.forEach(function(o){
    var cus = findCustomer(o.customerId);
    html += '<tr><td class="code-cell">'+esc(o.code)+'</td><td>'+(cus?esc(cus.name):'—')+'</td><td>'+o.items.length+'</td><td class="right"><button class="btn btn-sm btn-primary" data-ship="'+o.id+'">Expedir</button></td></tr>';
  });
  html += '</tbody></table></div>';
  return html;
};
ROUTES.expedicao__after = function(){ document.querySelectorAll('[data-ship]').forEach(function(b){ b.addEventListener('click', function(){ openShipFlow(b.getAttribute('data-ship')); }); }); };
function openShipFlow(orderId){
  var o = findSO(orderId);
  if(!o) return;
  var html = '<div class="modal-head"><h3>Expedição — '+esc(o.code)+'</h3><button class="modal-close" onclick="closeModal()">×</button></div>';
  html += '<div class="field"><label>Transportadora</label><input type="text" id="f-ship-carrier" placeholder="ex: Correios, Jadlog…"></div>';
  html += '<div class="field"><label>Código de rastreio</label><input type="text" id="f-ship-code" placeholder="ex: BR123456789"></div>';
  html += '<div class="modal-foot"><button class="btn" onclick="closeModal()">Cancelar</button><button class="btn btn-primary" id="btn-confirm-ship">Confirmar postagem</button></div>';
  openModal(html);
  document.getElementById('btn-confirm-ship').addEventListener('click', function(){
    var carrier = document.getElementById('f-ship-carrier').value.trim();
    var code = document.getElementById('f-ship-code').value.trim();
    if(!carrier || !code){ toast('Preencha transportadora e código de rastreio.','bad'); return; }
    var u = currentUser();
    STATE.shipments.push({ id:uid('ship'), salesOrderId:o.id, carrier:carrier, trackingCode:code, postedBy:u?u.id:null, timestamp:Date.now(), events:[{status:'Postado', timestamp:Date.now()}] });
    o.status = 'ENVIADO';
    addAudit('Expediu pedido','pedido_venda',o.id, carrier+' — '+code);
    closeModal(); toast('Pedido expedido.','good'); saveState();
  });
}

/* ============ USUÁRIOS ============ */
var ALL_ROLES = ['ADMIN','OPERADOR_CADASTROS','COMPRADOR','OPERADOR_ESTOQUE','VENDEDOR','CONFERENTE'];
function defaultPermissionsForRole(role){
  var paths = [];
  NAV_GROUPS.forEach(function(g){ g.items.forEach(function(it){
    if(it.roles && it.roles.indexOf(role) >= 0) paths.push(it.path);
  }); });
  return paths;
}
/* Checklist de telas do formulário de usuário — pedido explícito da usuária:
   além da função (nomenclatura) do operador, o administrador pode marcar ou
   desmarcar individualmente cada tela que aquele operador específico poderá
   acessar — um acesso totalmente personalizado por usuário. Ao trocar a
   função no formulário, a checklist é reconstruída com os padrões da nova
   função (ver openUserForm) e o administrador ajusta o que quiser a partir
   daí. "Usuários" e "Histórico" ficam com um aviso, por serem telas
   administrativas — dar acesso a elas para quem não é Administrador é uma
   decisão consciente (permite editar outros usuários e ver a auditoria). */
function permChecklistHtml(role, checkedList){
  var html = '';
  NAV_GROUPS.forEach(function(g){
    var items = g.items.filter(function(it){ return it.roles; });
    if(!items.length) return;
    html += '<div class="perm-group" style="margin-bottom:10px;"><div class="nav-group-label" style="padding:4px 0 2px;">'+esc(g.label)+'</div>';
    items.forEach(function(it){
      var isChecked = checkedList ? (checkedList.indexOf(it.path)>=0) : (it.roles.indexOf(role)>=0);
      var sensitive = (it.path==='usuarios' || it.path==='historico');
      html += '<label style="display:flex;align-items:center;gap:8px;font-weight:400;margin:0 0 4px;font-size:13px;"><input type="checkbox" class="perm-check" value="'+it.path+'"'+(isChecked?' checked':'')+'> '+esc(it.label)+(sensitive?' <span class="badge badge-warn">acesso administrativo</span>':'')+'</label>';
    });
    html += '</div>';
  });
  return html;
}
function userHasColetor(u){ return u.role==='ADMIN' || !!(u.customPermissions && u.customPermissions.indexOf('coletor')>=0); }
ROUTES.usuarios = function(){
  var html = '';
  html += '<div class="toolbar"><div></div><button class="btn btn-primary" id="btn-add-user">+ Novo usuário</button></div>';
  html += '<div class="table-wrap"><table><thead><tr><th>Nome</th><th>Usuário</th><th>Função</th><th>E-mail (p/ redefinir senha)</th><th>Coletor</th><th>Status</th><th></th></tr></thead><tbody>';
  STATE.users.forEach(function(u){
    html += '<tr><td>'+esc(u.name)+'</td><td class="code-cell">'+esc(u.username||'—')+'</td><td>'+esc(roleLabel(u.role))+'</td>';
    html += '<td>'+(u.email?esc(u.email):'<span class="badge badge-warn">Não cadastrado</span>')+'</td>';
    html += '<td>'+(userHasColetor(u)?'<span class="badge badge-good">Sim</span>':'<span class="badge badge-info">Não</span>')+'</td><td>'+(u.active?'<span class="badge badge-good">Ativo</span>':'<span class="badge badge-info">Inativo</span>')+'</td>';
    var isSelf = currentUser() && currentUser().id===u.id;
    html += '<td class="right"><button class="btn btn-sm" data-edit-user="'+u.id+'">Editar</button> <button class="btn btn-sm" data-toggle-user="'+u.id+'">'+(u.active?'Desativar':'Ativar')+'</button>'+(isSelf?'':' <button class="btn btn-sm btn-danger" data-del-user="'+u.id+'">Excluir</button>')+'</td></tr>';
  });
  html += '</tbody></table></div>';
  html += '<p class="small muted mt14">Cada usuário entra com seu próprio usuário e senha. Esta é uma proteção do nível da aplicação: como o sistema roda inteiramente no navegador (sem servidor), qualquer pessoa com acesso técnico ao link pode inspecionar o código. Ainda assim, a senha nunca fica salva em texto puro — apenas seu hash.</p>';
  return html;
};
ROUTES.usuarios__after = function(){
  document.getElementById('btn-add-user').addEventListener('click', function(){ openUserForm(null); });
  document.querySelectorAll('[data-edit-user]').forEach(function(b){ b.addEventListener('click', function(){ openUserForm(findUser(b.getAttribute('data-edit-user'))); }); });
  document.querySelectorAll('[data-toggle-user]').forEach(function(b){ b.addEventListener('click', function(){
    var u = findUser(b.getAttribute('data-toggle-user')); u.active = !u.active;
    addAudit(u.active?'Ativou usuário':'Desativou usuário','usuario',u.id,u.name);
    toast('Atualizado.','good'); saveState();
  }); });
  document.querySelectorAll('[data-del-user]').forEach(function(b){ b.addEventListener('click', async function(){
    var u = findUser(b.getAttribute('data-del-user'));
    if(!u) return;
    if(!confirm('Excluir o usuário '+u.name+' ("'+u.username+'")? Essa ação não pode ser desfeita — o login, a senha e o e-mail dele ficam livres pra usar em outro usuário.')) return;
    b.disabled = true;
    try{
      await callManageUser({ action:'delete', legacyId:u.id });
      STATE.users = STATE.users.filter(function(x){ return x.id!==u.id; });
      addAudit('Excluiu usuário','usuario',u.id,u.name);
      toast('Usuário excluído.','good'); saveState(); render();
    }catch(err){
      b.disabled = false;
      toast(err.message || 'Erro ao excluir usuário.','bad');
    }
  }); });
};

function openUserForm(user){
  var initialRole = user ? user.role : 'OPERADOR_ESTOQUE';
  var html = '<div class="modal-head"><h3>'+(user?'Editar usuário':'Novo usuário')+'</h3><button class="modal-close" onclick="closeModal()">×</button></div>';
  html += '<div class="field"><label>Nome</label><input type="text" id="f-user-name" value="'+(user?esc(user.name):'')+'"></div>';
  html += '<div class="field"><label>Usuário (login)</label><input type="text" id="f-user-username" autocapitalize="off" autocorrect="off" value="'+(user?esc(user.username||''):'')+'"></div>';
  html += '<div class="field"><label>E-mail (para o usuário redefinir a própria senha)</label><input type="email" id="f-user-email" placeholder="nome@email.com" autocapitalize="off" autocorrect="off" value="'+(user?esc(user.email||''):'')+'">';
  html += '<p class="small muted" style="margin-top:2px">Precisa estar preenchido para o botão "Esqueceu a senha?" (no login) funcionar para esta pessoa. Deixe em branco se ainda não quiser habilitar.</p></div>';
  html += '<div class="field"><label>Função</label><select id="f-user-role">'+ALL_ROLES.map(function(r){ return '<option value="'+r+'"'+(user&&user.role===r?' selected':'')+'>'+roleLabel(r)+'</option>'; }).join('')+'</select></div>';
  html += '<div class="field" id="perm-field"><label>Permissões de telas (acesso personalizado)</label>';
  html += '<p class="small muted" style="margin-top:-2px">A função acima já marca as telas padrão dela — marque ou desmarque qualquer tela para personalizar o acesso só deste operador. Telas com <span class="badge badge-warn">acesso administrativo</span> permitem gerenciar outros usuários mesmo sem a função Administrador.</p>';
  html += '<div id="perm-checklist">'+permChecklistHtml(initialRole, user && user.customPermissions ? user.customPermissions : null)+'</div></div>';
  html += '<div class="field" id="coletor-field"><label style="display:flex;align-items:center;gap:8px;font-weight:600;margin-bottom:2px;"><input type="checkbox" id="f-user-coletor"'+(user && user.customPermissions && user.customPermissions.indexOf('coletor')>=0 ? ' checked':'')+'> Pode usar o Coletor (celular)</label>';
  html += '<p class="small muted" style="margin-top:2px">Libera o login deste usuário no sistema do coletor (armazenagem, separação e conferência). O Administrador sempre tem acesso.</p></div>';
  html += '<div class="field"><label>Senha'+(user?' (deixe em branco para manter a atual)':'')+'</label><input type="password" id="f-user-pass" autocomplete="new-password"></div>';
  html += '<div class="field"><label>Confirmar senha</label><input type="password" id="f-user-pass2" autocomplete="new-password"></div>';
  html += '<div id="user-form-error" class="login-error" style="display:none"></div>';
  html += '<div class="modal-foot"><button class="btn" onclick="closeModal()">Cancelar</button><button class="btn btn-primary" id="save-user">Salvar</button></div>';
  openModal(html, {wide:true});
  function updatePermVisibility(){
    var role = document.getElementById('f-user-role').value;
    var field = document.getElementById('perm-field');
    field.style.display = (role==='ADMIN') ? 'none' : '';
    var cf = document.getElementById('coletor-field');
    if(cf) cf.style.display = (role==='ADMIN') ? 'none' : '';
  }
  updatePermVisibility();
  document.getElementById('f-user-role').addEventListener('change', function(){
    document.getElementById('perm-checklist').innerHTML = permChecklistHtml(this.value, null);
    updatePermVisibility();
  });
  function showErr(msg){ var el=document.getElementById('user-form-error'); el.textContent=msg; el.style.display='block'; }
  document.getElementById('save-user').addEventListener('click', async function(){
    var name = document.getElementById('f-user-name').value.trim();
    var username = document.getElementById('f-user-username').value.trim().toLowerCase();
    var email = document.getElementById('f-user-email').value.trim().toLowerCase();
    var role = document.getElementById('f-user-role').value;
    var pass = document.getElementById('f-user-pass').value;
    var pass2 = document.getElementById('f-user-pass2').value;
    document.getElementById('user-form-error').style.display='none';
    if(!name){ showErr('Informe o nome.'); return; }
    if(!username){ showErr('Informe o usuário (login).'); return; }
    if(email && email.indexOf('@')<0){ showErr('Digite um e-mail válido, ou deixe em branco.'); return; }
    var dup = STATE.users.find(function(u){ return u.username && u.username.toLowerCase()===username && (!user || u.id!==user.id); });
    if(dup){ showErr('Já existe um usuário com esse login.'); return; }
    if(!user && !pass){ showErr('Informe uma senha.'); return; }
    if(pass && pass!==pass2){ showErr('As senhas não coincidem.'); return; }
    var customPermissions = null;
    if(role !== 'ADMIN'){
      customPermissions = [];
      document.querySelectorAll('#perm-checklist .perm-check').forEach(function(cb){ if(cb.checked) customPermissions.push(cb.value); });
      if(document.getElementById('f-user-coletor').checked) customPermissions.push('coletor');
    }
    var btn = document.getElementById('save-user');
    btn.disabled = true;
    try{
      if(!user){
        var created = await callManageUser({ action:'create', name:name, login:username, role:role, customPermissions:customPermissions, password:pass, email:email||undefined });
        STATE.users.push({ id:created.id, name:name, username:username, role:role, active:true, customPermissions:customPermissions, email:email||'' });
        addAudit('Cadastrou usuário','usuario',created.id,name);
        closeModal(); toast('Usuário criado.','good'); saveState();
      } else {
        await callManageUser({ action:'update', legacyId:user.id, name:name, login:username, role:role, customPermissions:customPermissions, password: pass||undefined, email:email||undefined });
        user.name=name; user.username=username; user.role=role; user.customPermissions=customPermissions; user.email=email||'';
        addAudit('Editou usuário','usuario',user.id,name);
        closeModal(); toast('Salvo.','good'); saveState();
      }
    }catch(err){
      btn.disabled = false;
      showErr(err.message || 'Erro ao salvar usuário.');
    }
  });
}

/* ============ HISTÓRICO / AUDITORIA ============ */
ROUTES.historico = function(){
  if(STATE.auditLog.length===0) return emptyState('Nenhuma atividade registrada ainda.');
  var html = '<div class="table-wrap"><table><thead><tr><th>Data</th><th>Usuário</th><th>Ação</th><th>Detalhes</th></tr></thead><tbody>';
  STATE.auditLog.slice(0,500).forEach(function(a){
    html += '<tr><td>'+fmtDate(a.timestamp)+'</td><td>'+esc(a.userName)+'</td><td>'+esc(a.action)+'</td><td class="small muted">'+esc(a.details||'')+'</td></tr>';
  });
  html += '</tbody></table></div>';
  return html;
};

/* ============ INICIALIZACAO ============ */
async function boot(){
  supabaseClient.auth.onAuthStateChange(function(event, session){ CURRENT_AUTH = session; });
  try{
    var existingRes = await supabaseClient.auth.getSession();
    var existing = existingRes.data && existingRes.data.session;
    if(existing){
      CURRENT_AUTH = existing;
      await loadAllData();
      var email = existing.user && existing.user.email;
      var loginFromEmail = email ? email.split('@')[0] : null;
      var me = STATE.users.find(function(u){ return u.username === loginFromEmail; });
      if(me && me.active){ SESSION = { userId: me.id }; }
      if(SESSION && await mustChangePassword()){
        showForcePasswordChange(async function(){ await refreshOccurrences(); render(); });
        return;
      }
      await refreshOccurrences();
    }
  }catch(e){ console.error('Falha ao restaurar sessão:', e); }
  render();
}
document.addEventListener('DOMContentLoaded', boot);
setInterval(autoRefresh, 15000);
document.addEventListener('visibilitychange', function(){ if(!document.hidden) autoRefresh(); });

})();
