// ═══════════════════════════════════════
//  CONTROLO DE OBRAS — lista de empreitadas + balanço por empreitada
//  Dados no Supabase (co_obra, co_mensal), partilhados por todos.
// ═══════════════════════════════════════
import { sb } from '../supabase.js';
import { S } from '../state.js';
import { showToast, closeModal } from './navigation.js';
import { coBalancoHtml, coBalancoCalc, splitProv, TIPOLOGIAS } from './co-balanco.js';
import { coRelatorioPdf } from './co-relatorio.js';
import { coParseCustos, coPastaRaiz, coPastaObra, coLerObra, pastasSuportado } from './co-pastas.js';

const CO = { loaded:false, extra:{}, mensal:[], fat:[], sel:null, importObra:null, de:'', ate:'', simOn:false };
const periodo = () => ({ de:CO.de, ate:CO.ate });
// Fator aplicado aos custos importados do Excel (ex.: 0,5 quando o ficheiro vem com as linhas duplicadas)
const fatorCustos = obra_id => { const f = +(CO.extra[obra_id]||{}).custos_fator; return f>0 ? f : 1; };
function escalar(agg, f){ if(f===1) return agg; Object.values(agg).forEach(a => Object.keys(a).forEach(k => a[k] = Math.round(a[k]*f*100)/100)); return agg; }
const isMobile = () => document.body.classList.contains('device-mobile');
const CORES = ['oklch(0.58 0.15 255)','oklch(0.66 0.17 40)','oklch(0.68 0.13 165)','oklch(0.76 0.15 80)','oklch(0.52 0.16 295)','oklch(0.62 0.18 5)'];
const CAMPOS = [['prov_contr','Prov. contratuais'],['prov_compl','Prov. complementares'],['prov_rev','Revisão de preços'],['mo','Mão de obra'],['eq','Equipamentos'],['mat','Materiais'],['sub','Subcontratos'],['geral','Geral'],['outros','Outros']];

const esc = s => String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
const eur0 = v => new Intl.NumberFormat('pt-PT',{style:'currency',currency:'EUR',maximumFractionDigits:0}).format(v||0);
const pct = v => (v*100).toFixed(1).replace('.',',')+'%';
const MESES = ['Jan','Fev','Mar','Abr','Mai','Jun','Jul','Ago','Set','Out','Nov','Dez'];
const mesLabel = ym => { const [y,m]=ym.split('-'); return MESES[parseInt(m)-1]+'/'+y.slice(2); };
const mesLong = ym => { const [y,m]=ym.split('-'); return ['Janeiro','Fevereiro','Março','Abril','Maio','Junho','Julho','Agosto','Setembro','Outubro','Novembro','Dezembro'][parseInt(m)-1]+' '+y; };
const num = v => { const n = parseFloat(String(v).replace(/[€\s ]/g,'').replace(',','.')); return isNaN(n) ? 0 : n; };

// O099 (CC Estrutura central) é um centro de custos, não uma empreitada
const obrasAtivas = () => S.OBRAS.filter(o => o.ativa !== false && !/^O099/.test(o.nome||''));
const nOff = () => obrasAtivas().filter(o=>!obraOn(o.id)).length;
const ocultarOff = () => { try{ return localStorage.getItem('co_ocultar_off')!=='0'; }catch(e){ return true; } };
function coOcultarToggle(){ try{ localStorage.setItem('co_ocultar_off', ocultarOff()?'0':'1'); }catch(e){} coRenderList(); }
const obraOn = id => !(CO.extra[id]||{}).desativada;
const split = nome => { const m = String(nome||'').match(/^(O\d+)\s*[-–]\s*(.+)$/); return m ? { cod:m[1], nome:m[2] } : { cod:'', nome:nome||'' }; };
const withExtra = o => ({ id:o.id, nome:o.nome, extra:CO.extra[o.id]||{} });
const noPeriodo = r => (!CO.de || r.mes>=CO.de) && (!CO.ate || r.mes<=CO.ate);
// ── Simulação: valores simulados ficam guardados (co_mensal.sim), a amarelo, e entram na análise ──
// Valor efetivo = simulado, se existir, senão o real. A simulação pode ser apagada quando se quiser.
const PROV = { prov_contr:'c', prov_compl:'k', prov_rev:'r' };
const valorReal = (row,k) => PROV[k] ? splitProv(row||{})[PROV[k]] : (+(row||{})[k]||0);
const hasOwn = (o,k) => Object.prototype.hasOwnProperty.call(o,k);
const simDe = r => (r && r.sim && typeof r.sim==='object') ? r.sim : {};
const simTem = (o,m,k) => hasOwn(simDe(CO.mensal.find(r=>r.obra_id===o && r.mes===m)), k);
const simN = ids => CO.mensal.reduce((n,r)=> (!ids || ids.has(r.obra_id)) ? n + CAMPOS.filter(([k])=>hasOwn(simDe(r),k)).length : n, 0);
const simIds = obras => new Set(obras.map(x=>x.id));
// ── Faturas aprovadas pelos diretores de obra (co_custos_faturas) ──
// Até ao mês de corte (co_obra.custos_excel_ate) os custos vêm só do Excel; depois desse mês somam-se as faturas.
const CUSTOS = ['mo','eq','mat','geral','sub','outros'];
const corteDe = id => (CO.extra[id]||{}).custos_excel_ate || '';
const fatConta = f => { const c = corteDe(f.obra_id); return !c || f.mes > c; };
const mesSeg = ym => { const [y,m] = ym.split('-').map(Number); return m===12 ? (y+1)+'-01' : y+'-'+String(m+1).padStart(2,'0'); };
function mensalBase(){
  const fat = CO.fat.filter(fatConta);
  if(!fat.length) return CO.mensal;
  const porChave = new Map(CO.mensal.map(r => [r.obra_id+'|'+r.mes, r]));
  const novas = new Map();
  fat.forEach(f => {
    const k = f.obra_id+'|'+f.mes;
    let r = novas.get(k);
    if(!r){
      const base = porChave.get(k);
      r = base ? { ...base, _fat:{}, _fatN:0 } : { obra_id:f.obra_id, mes:f.mes, proveitos:0, mo:0, eq:0, mat:0, geral:0, sub:0, outros:0, sim:{}, _fat:{}, _fatN:0, _soFat:true };
      novas.set(k, r);
    }
    r[f.tipologia] = Math.round(((+r[f.tipologia]||0) + (+f.valor||0))*100)/100;
    r._fat[f.tipologia] = (r._fat[f.tipologia]||0) + (+f.valor||0);
    r._fatN++;
  });
  return CO.mensal.map(r => novas.get(r.obra_id+'|'+r.mes) || r).concat([...novas.values()].filter(r => r._soFat)).sort((a,b)=>a.mes.localeCompare(b.mes));
}
function mensalEf(rows){
  rows = rows || mensalBase();
  if(!simN()) return rows;
  return rows.map(r => { const sm = simDe(r); let c = null;
    CAMPOS.forEach(([k]) => { if(hasOwn(sm,k)){ c = c || { ...r }; c[k] = sm[k]; } });
    if(c && Object.keys(PROV).some(k=>hasOwn(sm,k))){
      const b = splitProv(r), cc = hasOwn(sm,'prov_contr') ? sm.prov_contr : b.c, kk = hasOwn(sm,'prov_compl') ? sm.prov_compl : b.k, rr = hasOwn(sm,'prov_rev') ? sm.prov_rev : b.r;
      c.prov_contr = cc; c.prov_compl = kk; c.prov_rev = rr; c.proveitos = cc + kk + rr;
    }
    return c || r; });
}
function simReset(){ CO.simOn = false; }
function coSimToggle(){ CO.simOn = !CO.simOn; coRenderLancamentos(); }
async function coSimApagar(){
  const rows = CO.mensal.filter(r=>r.obra_id===CO.sel && Object.keys(simDe(r)).length);
  if(!rows.length) return;
  if(!confirm('Apagar a simulação desta empreitada? Os '+simN(new Set([CO.sel]))+' valores simulados voltam aos valores reais.')) return;
  const now = new Date().toISOString();
  if(!await coUpsert(rows.map(r=>({ obra_id:r.obra_id, mes:r.mes, sim:{}, atualizado:now })))) return;
  rows.forEach(r => { r.sim = {}; });
  CO.simOn = false; coRenderLancamentos(); coRenderAnalise();
}


// Seletor De/Até: só afeta a análise; os lançamentos mensais mostram sempre tudo.
function coVistaToggle(){
  const v = coVista();
  const ic = {
    cartoes:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/></svg>',
    lista:'<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><circle cx="3.5" cy="6" r="1"/><circle cx="3.5" cy="12" r="1"/><circle cx="3.5" cy="18" r="1"/></svg>'
  };
  const b = (k, l) => `<button type="button" class="${v===k?'on':''}" aria-pressed="${v===k}" onclick="coVista('${k}')">${ic[k]}${l}</button>`;
  return `<span class="obr-seg" role="group" aria-label="Vista" style="margin-left:auto">${b('cartoes','Cartões')}${b('lista','Lista')}</span>`;
}
function coPeriodoBar(ids, comVista){
  const ms = [...new Set(mensalBase().filter(r=>ids.has(r.obra_id)).map(r=>r.mes))].sort();
  const opt = (sel, vazio) => `<option value="">${vazio}</option>` + ms.map(m=>`<option value="${m}"${m===sel?' selected':''}>${mesLong(m)}</option>`).join('');
  const per = ms.length<2 ? '' : `<span>${isMobile()?'De':'Analisar de'}</span><select onchange="coPeriodo('de',this.value)">${opt(CO.de,'início')}</select><span>até</span><select onchange="coPeriodo('ate',this.value)">${opt(CO.ate,'último mês')}</select>${(CO.de||CO.ate) && !isMobile()?`<button onclick="coPeriodo('reset')">Limpar</button>`:''}`;
  const oc = (comVista && nOff()) ? `<button type="button" class="${ocultarOff()?'on':''}" aria-pressed="${ocultarOff()}" onclick="coOcultarToggle()" title="Mostrar ou esconder as obras desativadas">${ocultarOff()?'Mostrar':'Ocultar'} desativadas (${nOff()})</button>` : '';
  const vista = ((comVista && !isMobile()) ? coVistaToggle() : '') ;
  const upd = (!pastasSuportado() || isMobile()) ? '' : `<span style="${vista?'':'margin-left:auto;'}display:flex;gap:6px"><button id="co-upd-btn" onclick="coAtualizar()" title="Lê os ficheiros das pastas das obras (custos e autos de medição) e atualiza tudo">↻ Atualizar tudo</button><button onclick="coAtualizar(false,'custos')" title="Atualiza só os custos (ficheiros de custos); não mexe nos proveitos">↻ Custos</button><button onclick="coAtualizar(false,'proveitos')" title="Atualiza só os proveitos (autos de medição e listagem); não mexe nos custos">↻ Proveitos</button><button onclick="coAtualizar(true)" title="Escolher outra pasta raiz">Pasta…</button></span>`;
  return (per||upd||vista||oc) ? `<div class="co-per">${per}${oc}${vista}${upd}</div><div id="co-upd-log"></div>` : '';
}
function coVista(v){
  if(v===undefined){
    if(isMobile()) return 'cartoes';
    try{ return localStorage.getItem('co_vista')==='cartoes' ? 'cartoes' : 'lista'; }catch(e){ return 'lista'; }
  }
  try{ localStorage.setItem('co_vista', v==='lista'?'lista':'cartoes'); }catch(e){}
  coRenderList();
}
function coPeriodo(qual, val){
  if(qual==='reset'){ CO.de = CO.ate = ''; }
  else { CO[qual] = val||''; if(CO.de && CO.ate && CO.de>CO.ate){ if(qual==='de') CO.ate = CO.de; else CO.de = CO.ate; } }
  if(CO.sel) coRenderDetail(true); else coRenderList();
}

async function coLoad(){
  const [a, b] = await Promise.all([
    sb.from('co_obra').select('*'),
    sb.from('co_mensal').select('*').order('mes').range(0, 4999),
  ]);
  if(a.error || b.error){ console.warn('co_load', a.error||b.error); showToast('Erro ao carregar o Controlo de Obras'); return; }
  CO.extra = Object.fromEntries((a.data||[]).map(r=>[r.obra_id, r]));
  CO.mensal = b.data||[];
  await coCarregarFaturas();
  CO.loaded = true;
}

async function coCarregarFaturas(){
  const { data, error } = await sb.rpc('co_custos_faturas');
  if(error){ console.warn('co_custos_faturas', error); CO.fat = []; return; }
  CO.fat = (data||[]).map(f => ({ ...f, valor:+f.valor||0 }));
}

// ── Página ────────────────────────────────────────────────────────────
async function renderControloObras(voltarLista){
  const el = document.getElementById('co-root'); if(!el) return;
  if(voltarLista===true){ CO.sel = null; simReset(); CO.loaded = false; }  // recarrega (as existências podem ter mudado)
  if(!CO.loaded){ el.innerHTML = '<div class="co-empty">A carregar…</div>'; await coLoad(); }
  if(CO.sel && CO.sel!=='ALL' && !obrasAtivas().some(o=>o.id===CO.sel)) CO.sel = null;
  if(CO.sel) coRenderDetail(); else coRenderList();
}

function coRenderList(){
  const el = document.getElementById('co-root');
  const obras = obrasAtivas();
  if(!obras.length){ el.innerHTML = '<div class="co-empty">Sem obras ativas. Adicione obras na secção Administração.</div>'; return; }
  const todas = obras; const vis = ocultarOff() ? obras.filter(o=>obraOn(o.id)) : obras; const on = todas.filter(o=>obraOn(o.id));
  const sw = id => `<span class="co-tog ${obraOn(id)?'on':''}" role="switch" aria-checked="${obraOn(id)}" tabindex="0" title="${obraOn(id)?'Incluída na análise — clicar para desativar':'Desativada — clicar para ativar'}" onclick="event.stopPropagation();coAtivar('${id}')"><i></i></span>`;
  const total = coBalancoCalc(on.map(withExtra), mensalEf(), periodo());
  const card = (id, cor, cod, nome, c, meses, sim, tog) => `<button class="co-ob${tog&&!obraOn(id)?' off':''}" style="--dot:${cor}" onclick="coAbrir('${id}')">
      <div class="co-ob-top"><span class="co-ob-dot"></span><span class="co-ob-cod">${esc(cod)}</span>${sim?'<span class="co-sim-tag" style="margin-left:auto">SIMULADO</span>':''}${tog?`<span style="margin-left:${sim?'8px':'auto'}">${sw(id)}</span>`:''}</div>
      <div class="co-ob-nome">${esc(nome)}</div>
      <div class="co-ob-saldo">${meses?eur0(c.saldo):'—'}</div>
      <div class="co-ob-sub">${meses&&c.margem!==null?`<span class="co-pill ${c.saldo>=0?'good':'bad'}">${c.saldo>=0?'▲':'▼'} ${pct(c.margem)}</span> margem · `:''}${meses} ${meses===1?'mês':'meses'}</div>
      <div class="co-ob-lin"><span>Proveitos <b>${eur0(c.provTot)}</b></span><span>Custos <b>${eur0(c.custosTot)}</b></span></div>
    </button>`;
  const cards = vis.map(o => { const i = obras.indexOf(o);
    const c = coBalancoCalc([withExtra(o)], mensalEf(), periodo()), sp = split(o.nome);
    return card(o.id, CORES[i%CORES.length], sp.cod||'Obra', sp.nome, c, mensalBase().filter(r=>r.obra_id===o.id && noPeriodo(r)).length, simN(new Set([o.id])), true);
  }).join('');
  const ids = new Set(on.map(o=>o.id));
  if(coVista()==='lista'){
    const lin = (id, cor, cod, nome, c, meses, sim, tot) => `<tr class="${tot?'tot':(obraOn(id)?'':'off')}" onclick="coAbrir('${id}')" title="Abrir balanço">
      <td><span class="co-ob-dot" style="background:${cor}"></span><span class="co-ob-cod">${esc(cod)}</span> <b>${esc(nome)}</b>${sim?' <span class="co-sim-tag">SIMULADO</span>':''}</td>
      <td class="r">${meses||'—'}</td><td class="r">${meses?eur0(c.provTot):'—'}</td><td class="r">${meses?eur0(c.custosTot):'—'}</td>
      <td class="r ${meses?(c.saldo>=0?'pos':'neg'):''}"><b>${meses?eur0(c.saldo):'—'}</b></td>
      <td class="r">${meses&&c.margem!==null?`<span class="co-pill ${c.saldo>=0?'good':'bad'}">${c.saldo>=0?'▲':'▼'} ${pct(c.margem)}</span>`:'—'}</td><td class="r">${tot?'':sw(id)}</td></tr>`;
    const nMeses = new Set(mensalBase().filter(r=>ids.has(r.obra_id) && noPeriodo(r)).map(r=>r.mes)).size;
    const corpo = lin('ALL','var(--gray-900)','TODAS',on.length+' obras em curso',total,nMeses,simN(simIds(on)),true) + vis.map(o => { const i = obras.indexOf(o);
      const c = coBalancoCalc([withExtra(o)], mensalEf(), periodo()), sp = split(o.nome);
      return lin(o.id, CORES[i%CORES.length], sp.cod||'Obra', sp.nome, c, mensalBase().filter(r=>r.obra_id===o.id && noPeriodo(r)).length, simN(new Set([o.id])), false);
    }).join('');
    el.innerHTML = `${coPeriodoBar(ids, true)}<div class="co-tbl-wrap"><table class="co-tbl"><thead><tr><th>Empreitada</th><th class="r">Meses</th><th class="r">Proveitos</th><th class="r">Custos</th><th class="r">Saldo</th><th class="r">Margem</th><th class="r" title="Incluir na análise">Ativa</th></tr></thead><tbody>${corpo}</tbody></table></div>`;
    return;
  }
  el.innerHTML = `${coPeriodoBar(ids, true)}<div class="co-list">${card('ALL','var(--gray-900)','TODAS AS EMPREITADAS',on.length+' obras em curso',total,new Set(mensalBase().filter(r=>ids.has(r.obra_id) && noPeriodo(r)).map(r=>r.mes)).size, simN(simIds(on))).replace('class="co-ob"','class="co-ob total"')}${cards}</div>`;
}

async function coAtivar(id){
  const novo = !obraOn(id);
  const { error } = await sb.from('co_obra').upsert({ obra_id:id, desativada:!novo, atualizado:new Date().toISOString() }, { onConflict:'obra_id' });
  if(error){ console.warn('co_obra', error); showToast('Sem permissão ou erro ao guardar'); return; }
  CO.extra[id] = { ...(CO.extra[id]||{ obra_id:id }), desativada:!novo };
  coRenderList();
}

// Mês de corte: custos do Excel até este mês; faturas aprovadas a partir do seguinte
function corteHtml(o, estilo){
  const c = corteDe(o.id);
  const tit = c ? `Até ${mesLong(c)} os custos vêm do Excel. A partir de ${mesLong(mesSeg(c))} entram as faturas aprovadas pelos diretores de obra.` : 'Sem custos do Excel: todas as faturas aprovadas desta obra entram nos custos.';
  return `<label class="co-sede" ${estilo||''} title="${esc(tit)}">Custos do Excel até <input type="month" value="${esc(c)}" style="width:185px;text-align:left" onchange="coGuardarCorte('${o.id}',this)"></label>`;
}
async function coGuardarCorte(obra_id, inp){
  const v = /^\d{4}-\d{2}$/.test(inp.value) ? inp.value : null;
  const { error } = await sb.from('co_obra').upsert({ obra_id, custos_excel_ate:v, atualizado:new Date().toISOString() }, { onConflict:'obra_id' });
  if(error){ console.warn('co_obra', error); showToast('Sem permissão ou erro ao guardar'); inp.value = corteDe(obra_id); return; }
  CO.extra[obra_id] = { ...(CO.extra[obra_id]||{ obra_id }), custos_excel_ate:v };
  showToast(v ? `Faturas aprovadas contam a partir de ${mesLong(mesSeg(v))}` : 'Todas as faturas aprovadas desta obra passam a contar');
  coRenderDetail(true);
}
// Importou-se Excel até um mês mais à frente: o corte avança (esses meses passam a vir do Excel, sem duplicar as faturas)
async function coAvancarCorte(obra_id, mes){
  if(!mes || (corteDe(obra_id) && corteDe(obra_id) >= mes)) return;
  const { error } = await sb.from('co_obra').upsert({ obra_id, custos_excel_ate:mes, atualizado:new Date().toISOString() }, { onConflict:'obra_id' });
  if(error){ console.warn('co_obra corte', error); return; }
  CO.extra[obra_id] = { ...(CO.extra[obra_id]||{ obra_id }), custos_excel_ate:mes };
}
function coFatResumo(id){
  const c = corteDe(id), fs = CO.fat.filter(f => f.obra_id===id && fatConta(f));
  const ign = CO.fat.filter(f => f.obra_id===id && !fatConta(f)).length;
  if(!fs.length && !ign) return '';
  const porMes = {}; fs.forEach(f => { porMes[f.mes] = (porMes[f.mes]||0) + f.valor; });
  const lista = Object.keys(porMes).sort().map(m => `${mesLabel(m)} <b>${eur0(porMes[m])}</b>`).join(' · ');
  return `<br><span style="color:var(--gray-700)">Faturas aprovadas somadas aos custos${c?` (a partir de ${mesLong(mesSeg(c))})`:''}: ${fs.length} — ${lista||'nenhuma'}</span>${ign?` <span title="Faturas com data até ao mês de corte: esses custos já vêm do Excel">· ${ign} anteriores ao corte não contam</span>`:''}`;
}

// Existências em obra: um valor único por empreitada (co_obra.existencias), abate aos custos.
function existHtml(o, estilo){
  const v = +(CO.extra[o.id]||{}).existencias||0;
  return `<label class="co-sede" ${estilo||''} title="Valor do stock de material em obra (comprado e ainda não consumido). É um valor único da empreitada e abate aos custos.">Existências em obra <input type="text" inputmode="decimal" value="${v?String(v).replace('.',','):''}" placeholder="0" style="width:96px" onchange="coGuardarExist('${o.id}',this)"> €</label>`;
}
async function coGuardarExist(obra_id, inp){
  const v = Math.abs(num(inp.value));
  const { error } = await sb.from('co_obra').upsert({ obra_id, existencias:v, atualizado:new Date().toISOString() }, { onConflict:'obra_id' });
  if(error){ console.warn('co_obra', error); showToast('Sem permissão ou erro ao guardar'); inp.value = (+(CO.extra[obra_id]||{}).existencias||0) || ''; return; }
  CO.extra[obra_id] = { ...(CO.extra[obra_id]||{ obra_id }), existencias:v };
  inp.value = v ? String(v).replace('.',',') : '';
  coRenderAnalise();
}

function coRenderDetail(manterScroll){
  const el = document.getElementById('co-root');
  const todas = CO.sel==='ALL';
  const obras = todas ? obrasAtivas() : obrasAtivas().filter(o=>o.id===CO.sel);
  const o = todas ? null : obras[0], sp = o ? split(o.nome) : null;
  const ids = new Set(obras.map(x=>x.id));
  const meses = mensalBase().filter(r=>ids.has(r.obra_id) && noPeriodo(r)).map(r=>r.mes).sort();
  const ate = meses.length ? mesLong(meses[meses.length-1]) : '—';
  const sedeVal = o ? (+(CO.extra[o.id]||{}).sede_pct||0) : 0;
  const cabMobile = `<div class="co-mb">
      <div class="co-mb-top"><span style="display:flex;gap:8px"><button class="co-back" onclick="coVoltar()">← Empreitadas</button><button class="co-back" onclick="coRelatorio()">PDF</button></span><span class="co-mb-cod">${todas?'TODAS':esc(sp.cod||'Obra')}</span></div>
      <h2>${todas?'Balanço geral':esc(sp.nome)}</h2>
      <div class="co-mb-meta">Dados até <strong>${ate}</strong>${todas?' · '+obras.length+' empreitadas':(o.local?' · '+esc(o.local):'')}</div>
      ${o?`<div class="co-mb-sede" style="border-top:0;padding-top:0;margin-top:10px">${existHtml(o,'style="justify-content:flex-start"')}</div>`:''}
      ${o?`<div class="co-mb-sede" style="border-top:0;padding-top:0;margin-top:10px">${corteHtml(o,'style="justify-content:flex-start"')}</div>`:''}
      ${o?`<div class="co-mb-sede"><label class="co-sede" style="justify-content:flex-start">Estrutura central <input type="text" inputmode="decimal" value="${sedeVal?String(sedeVal).replace('.',','):''}" placeholder="0" onchange="coGuardarSede('${o.id}',this)"> %</label><div class="co-sede-val" id="co-sede-val"></div></div>`:''}
    </div>`;
  if(isMobile()){
    el.innerHTML = `${cabMobile}
    ${coPeriodoBar(ids)}
    <div id="co-an-box"></div>
    ${o?'<details class="co-det"><summary>Lançamentos mensais (editar)</summary><div id="co-lanc-box"></div></details>':''}`;
    coRenderAnalise();
    if(o) coRenderLancamentos();
    if(manterScroll!==true) window.scrollTo({top:0});
    return;
  }
  el.innerHTML = `
    <div class="co-banner">
      <div>
        <button class="co-back" onclick="coVoltar()">← Empreitadas</button>
        <p class="co-eyebrow">PLANDESE · ${todas?'Direção de Obra':esc(sp.cod||'Obra')}</p>
        <h2>${todas?'Balanço geral das empreitadas':esc(sp.nome)}</h2>
        <div class="co-banner-btns" style="margin-top:14px">${o?`<button onclick="coImportar('${o.id}')">Importar custos (Excel)</button>`:''}<button onclick="coRelatorio()">Relatório PDF</button></div>
      </div>
      <div class="co-banner-r">
        ${o?`<div class="co-sede-wrap" style="margin:0 0 12px;text-align:right">${existHtml(o,'style="justify-content:flex-end"')}</div>`:''}
        ${o?`<div class="co-sede-wrap" style="margin:0 0 12px;text-align:right">${corteHtml(o,'style="justify-content:flex-end"')}</div>`:''}
        ${o?`<div class="co-sede-wrap" style="margin:0;text-align:right"><label class="co-sede" style="justify-content:flex-end" title="Percentagem da faturação imputada como custo de estrutura central">Estrutura central <input type="text" inputmode="decimal" value="${(+(CO.extra[o.id]||{}).sede_pct||0)?String(+CO.extra[o.id].sede_pct).replace('.',','):''}" placeholder="0" onchange="coGuardarSede('${o.id}',this)"> %</label>
        <div class="co-sede-val" id="co-sede-val"></div></div>`:''}
        <div class="co-meta">Dados apurados até <strong>${ate}</strong><br>${todas?obras.length+' empreitadas em curso':(o.local?esc(o.local):'1 empreitada')}</div>
      </div>
    </div>
    ${coPeriodoBar(ids)}
    <div id="co-an-box"></div>
    ${o?'<div id="co-lanc-box"></div>':''}`;
  coRenderAnalise();
  if(o) coRenderLancamentos();
  if(manterScroll!==true) window.scrollTo({top:0});
}

function coRenderAnalise(){
  const box = document.getElementById('co-an-box'); if(!box) return;
  const obras = CO.sel==='ALL' ? obrasAtivas() : obrasAtivas().filter(o=>o.id===CO.sel);
  box.innerHTML = (simN(simIds(obras)) ? `<div class="co-sim-note">⚠ Análise com ${simN(simIds(obras))} ${simN(simIds(obras))===1?'valor simulado':'valores simulados'} (a amarelo nos lançamentos). Pode apagá-los em "Apagar simulação".</div>` : '') + coBalancoHtml(obras.map(withExtra), mensalEf(), periodo(), isMobile());
  const sv = document.getElementById('co-sede-val');
  if(sv && CO.sel!=='ALL'){
    const c = coBalancoCalc(obras.map(withExtra), mensalEf(), periodo());
    sv.innerHTML = c.tot.sede ? `<strong>${eur0(c.tot.sede)}</strong> nos meses em análise` : 'sem valor nos meses em análise';
  }
}

function coRenderLancamentos(){
  const box = document.getElementById('co-lanc-box'); if(!box) return;
  const id = CO.sel;
  const rows = mensalEf(CO.mensal).filter(r=>r.obra_id===id).sort((a,b)=>a.mes.localeCompare(b.mes));
  const cab = CAMPOS.map(([,l])=>`<th>${l}</th>`).join('');
  const lin = rows.map(r=>`<tr><td>${mesLabel(r.mes)}</td>${CAMPOS.map(([k])=>`<td><input class="co-in${simTem(id,r.mes,k)?' sim':''}" inputmode="decimal" value="${valorReal(r,k)?String(valorReal(r,k)).replace('.',','):''}" placeholder="0" onchange="coGuardarCelula('${id}','${r.mes}','${k}',this)"></td>`).join('')}<td><button class="co-x" title="Apagar mês" onclick="coApagarMes('${id}','${r.mes}')">✕</button></td></tr>`).join('');
  const nSim = simN(new Set([id]));
  const simBar = CO.simOn
    ? `<div class="co-sim-bar on"><span class="co-sim-tag">SIMULAÇÃO</span><span>Os valores que alterar ficam guardados a amarelo e entram na análise.</span><span style="margin-left:auto;display:flex;gap:6px">${nSim?`<button onclick="coSimApagar()">Apagar simulação (${nSim})</button>`:''}<button onclick="coSimToggle()">Concluir</button></span></div>`
    : `<div class="co-sim-bar"><button onclick="coSimToggle()">Simular valores</button>${nSim?`<button onclick="coSimApagar()">Apagar simulação (${nSim})</button><span class="co-sim-tag">${nSim} ${nSim===1?'valor simulado':'valores simulados'} na análise</span>`:'<span>Experimente valores (a amarelo): ficam guardados e entram na análise até os apagar.</span>'}</div>`;
  box.innerHTML = `<div class="co-an-sec">Lançamentos mensais</div>
    <div class="co-panel"><div class="co-panel-bd">
      ${simBar}
      <div style="font-size:12px;color:var(--gray-500);margin-bottom:10px">Os custos vêm do Excel importado; os proveitos (faturação do mês) lançam-se aqui. Todos os valores podem ser corrigidos à mão.${coFatResumo(id)}</div>
      <div style="overflow:auto"><table class="co-pivot co-lanc"><thead><tr><th>Mês</th>${cab}<th></th></tr></thead><tbody>${lin||'<tr><td colspan="11" style="text-align:center;color:var(--gray-400);padding:18px">Sem lançamentos.</td></tr>'}</tbody></table></div>
      <div style="display:flex;gap:8px;align-items:center;margin-top:12px"><input type="month" id="co-novo-mes" class="co-in" style="width:160px;text-align:left"><button class="btn btn-secondary btn-sm" onclick="coAdicionarMes('${id}')">+ Adicionar mês</button></div>
    </div></div>`;
}

// ── Navegação ─────────────────────────────────────────────────────────
function coAbrir(id){ simReset(); CO.sel = id; coRenderDetail(); }
function coVoltar(){ simReset(); CO.sel = null; coRenderList(); window.scrollTo({top:0}); }

// ── Lançamentos ───────────────────────────────────────────────────────
async function coUpsert(rows){
  const { error } = await sb.from('co_mensal').upsert(rows, { onConflict:'obra_id,mes' });
  if(error){ console.warn('co_upsert', error); showToast('Sem permissão ou erro ao guardar'); return false; }
  return true;
}
function coAplicarLocal(obra_id, mes, campos){
  let r = CO.mensal.find(x=>x.obra_id===obra_id && x.mes===mes);
  if(!r){ r = { obra_id, mes, proveitos:0, mo:0, eq:0, mat:0, geral:0, sub:0, outros:0, sim:{} }; CO.mensal.push(r); }
  Object.assign(r, campos);
}
async function coGuardarCelula(obra_id, mes, campo, inp){
  const v = num(inp.value);
  const row = CO.mensal.find(x=>x.obra_id===obra_id && x.mes===mes);
  if(CO.simOn){
    const sm = { ...simDe(row) }, real = valorReal(row, campo);
    if(v===real) delete sm[campo]; else sm[campo] = v;
    if(!await coUpsert([{ obra_id, mes, sim:sm, atualizado:new Date().toISOString() }])){ coRenderLancamentos(); return; }
    coAplicarLocal(obra_id, mes, { sim:sm });
    coRenderLancamentos(); coRenderAnalise(); return;
  }
  if(simTem(obra_id, mes, campo)){ showToast('Valor simulado: use "Simular valores" para o alterar, ou apague a simulação'); coRenderLancamentos(); return; }
  let extra = {};
  if(PROV[campo]){   // o total de proveitos acompanha a soma das partes
    const b = splitProv(row||{}), c = campo==='prov_contr' ? v : b.c, k = campo==='prov_compl' ? v : b.k, r = campo==='prov_rev' ? v : b.r;
    extra = { prov_contr:c, prov_compl:k, prov_rev:r, proveitos:Math.round((c+k+r)*100)/100 };
  }
  if(!await coUpsert([{ obra_id, mes, [campo]:v, ...extra, atualizado:new Date().toISOString() }])){ coRenderLancamentos(); return; }
  coAplicarLocal(obra_id, mes, { [campo]:v, ...extra });
  inp.value = v ? String(v).replace('.',',') : '';
  coRenderAnalise();
}
async function coAdicionarMes(obra_id){
  if(CO.simOn){ showToast('Saia da simulação para adicionar meses'); return; }
  const mes = document.getElementById('co-novo-mes').value;
  if(!mes){ showToast('Escolha o mês'); return; }
  if(CO.mensal.some(r=>r.obra_id===obra_id && r.mes===mes)){ showToast('Esse mês já existe'); return; }
  if(!await coUpsert([{ obra_id, mes }])) return;
  coAplicarLocal(obra_id, mes, {});
  coRenderLancamentos(); coRenderAnalise();
}
async function coApagarMes(obra_id, mes){
  if(CO.simOn){ showToast('Saia da simulação para apagar meses'); return; }
  if(!confirm('Apagar todos os valores de '+mesLong(mes)+'?')) return;
  const { error } = await sb.from('co_mensal').delete().eq('obra_id',obra_id).eq('mes',mes);
  if(error){ showToast('Sem permissão ou erro ao apagar'); return; }
  CO.mensal = CO.mensal.filter(r=>!(r.obra_id===obra_id && r.mes===mes));
  coRenderLancamentos(); coRenderAnalise();
}

// ── Dados da obra (sede, ajustes, nota) ───────────────────────────────
function coEditar(obra_id){
  const o = S.OBRAS.find(x=>x.id===obra_id), e = CO.extra[obra_id]||{};
  document.getElementById('coo-id').value = obra_id;
  document.getElementById('coo-nome').textContent = o ? o.nome : obra_id;
  document.getElementById('coo-sede').value = e.sede_pct || '';
  document.getElementById('coo-transf').value = e.transferido || '';
  document.getElementById('coo-nota').value = e.nota || '';
  document.getElementById('modal-co-obra').classList.add('open');
}
function coRelatorio(){
  const todas = CO.sel==='ALL';
  const obras = todas ? obrasAtivas() : obrasAtivas().filter(o=>o.id===CO.sel);
  if(!obras.length) return;
  const sp = todas ? null : split(obras[0].nome);
  const titulo = todas ? { cod:'', nome:'Balanço geral das empreitadas', sub:obras.length+' empreitadas' } : { cod:sp.cod, nome:sp.nome, sub:obras[0].local||'' };
  if(simN(simIds(obras))) titulo.sub = (titulo.sub?titulo.sub+' · ':'')+'COM VALORES SIMULADOS';
  try{ coRelatorioPdf(obras.map(withExtra), mensalEf(), periodo(), titulo); }
  catch(err){ console.warn('coRelatorio', err); showToast(err.message||'Erro ao gerar o PDF'); }
}
async function coGuardarSede(obra_id, inp){
  const v = num(inp.value);
  const { error } = await sb.from('co_obra').upsert({ obra_id, sede_pct:v, atualizado:new Date().toISOString() }, { onConflict:'obra_id' });
  if(error){ console.warn('co_obra', error); showToast('Sem permissão ou erro ao guardar'); inp.value = (+(CO.extra[obra_id]||{}).sede_pct||0) || ''; return; }
  CO.extra[obra_id] = { ...(CO.extra[obra_id]||{ obra_id }), sede_pct:v };
  inp.value = v ? String(v).replace('.',',') : '';
  coRenderAnalise();
}
async function coGuardarObra(){
  const obra_id = document.getElementById('coo-id').value;
  const row = { obra_id, sede_pct:num(document.getElementById('coo-sede').value), transferido:num(document.getElementById('coo-transf').value),
    nota:document.getElementById('coo-nota').value.trim(), atualizado:new Date().toISOString() };
  const { error } = await sb.from('co_obra').upsert(row, { onConflict:'obra_id' });
  if(error){ console.warn('co_obra', error); showToast('Sem permissão ou erro ao guardar'); return; }
  CO.extra[obra_id] = row;
  closeModal('modal-co-obra');
  if(CO.sel) coRenderDetail();
  showToast('Dados da obra guardados');
}

// ── Detalhe dos custos por fornecedor/artigo (duplo clique numa rubrica) ──
// Substitui o detalhe dos meses que vêm no ficheiro; não toca nos restantes.
async function coGuardarDetalhe(obra_id, det){
  try{
    const meses = [...new Set(det.map(d=>d.mes))];
    const del = await sb.from('co_custo_det').delete().eq('obra_id', obra_id).in('mes', meses);
    if(del.error) throw del.error;
    for(let i=0;i<det.length;i+=500){
      const { error } = await sb.from('co_custo_det').insert(det.slice(i,i+500).map(d => ({ obra_id, ...d })));
      if(error) throw error;
    }
  }catch(e){ console.warn('co_custo_det', e); showToast('Detalhe dos custos não guardado: '+(e.message||e)); }
}

async function coDetTipo(key){
  const t = TIPOLOGIAS.find(x=>x.key===key); if(!t) return;
  const obras = CO.sel==='ALL' ? obrasAtivas() : obrasAtivas().filter(o=>o.id===CO.sel);
  const ids = obras.map(o=>o.id);
  // O detalhe abre logo por baixo da rubrica; novo clique fecha-o
  const box = document.getElementById('co-det-'+key); if(!box) return;
  if(box.dataset.aberto){ box.innerHTML = ''; delete box.dataset.aberto; return; }
  box.dataset.aberto = '1';
  const corpo = h => { box.innerHTML = `<div style="margin:2px 0 10px 16px;border-left:3px solid var(--gray-200);background:var(--gray-50,#f8fafc);border-radius:0 10px 10px 0;max-height:420px;overflow:auto">${h}</div>`; };
  const cab = sub => `<div style="padding:8px 16px;font-size:12px;color:var(--gray-500)">${sub}</div>`;
  corpo(cab('A carregar…'));
  let rows = [];
  try{
    for(let from=0;;from+=1000){
      let q = sb.from('co_custo_det').select('obra_id,mes,fornecedor,artigo,qtd,valor').in('obra_id', ids).eq('tipologia', key).order('mes').range(from, from+999);
      if(CO.de) q = q.gte('mes', CO.de);
      if(CO.ate) q = q.lte('mes', CO.ate);
      const { data, error } = await q;
      if(error) throw error;
      rows = rows.concat(data||[]);
      if(!data || data.length<1000) break;
    }
  }catch(e){ corpo(cab('')+`<div class="co-empty">Erro ao carregar o detalhe: ${esc(e.message||e)}</div>`); return; }
  const fats = CO.fat.filter(f => ids.includes(f.obra_id) && f.tipologia===key && fatConta(f) && (!CO.de || f.mes>=CO.de) && (!CO.ate || f.mes<=CO.ate));
  fats.forEach(f => rows.push({ obra_id:f.obra_id, mes:f.mes, fornecedor:f.fornecedor||'(sem fornecedor)', artigo:`Fatura ${f.numero||'s/ nº'} · ${f.data?f.data.split('-').reverse().join('/'):''}`, qtd:0, valor:f.valor, _fat:true, _orig:f.rubrica_origem }));
  if(!rows.length){ corpo(cab('')+`<div class="co-empty" style="padding:30px">Sem detalhe guardado para esta rubrica. Carregue em "Atualizar das pastas" para o importar.</div>`); return; }
  const porForn = {};
  rows.forEach(r => {
    const f = (porForn[r.fornecedor||'(sem fornecedor)'] ||= { valor:0, arts:{}, fat:0, orig:'' });
    f.valor += +r.valor;
    if(r._fat){ f.fat++; f.orig = r._orig; }
    const a = (f.arts[r.artigo||'(sem artigo)'] ||= { valor:0, qtd:0 });
    a.valor += +r.valor; a.qtd += +r.qtd;
  });
  const total = rows.reduce((s,r)=>s+(+r.valor),0);
  const nQ = v => new Intl.NumberFormat('pt-PT',{maximumFractionDigits:2}).format(v);
  CO._rubForn = [];
  const rubSel = (forn, f) => { if(!f.fat) return ''; const i = CO._rubForn.push(forn)-1;
    return `<span class="co-sim-tag" style="background:#e8eefb;color:#173f9f" title="${f.fat} ${f.fat===1?'fatura aprovada':'faturas aprovadas'} no portal${f.orig==='nenhuma'?' · fornecedor sem histórico no Excel':f.orig==='manual'?' · rubrica escolhida à mão':' · rubrica aprendida com o Excel'}">${f.fat} fat.</span><select onclick="event.stopPropagation()" onchange="coRubricaForn(${i},this.value)" title="Mudar a rubrica deste fornecedor (fica memorizada)" style="font-size:12px;border:1px solid var(--gray-200);border-radius:99px;padding:2px 8px;background:#fff">${TIPOLOGIAS.filter(t=>CUSTOS.includes(t.key)).map(t=>`<option value="${t.key}"${t.key===key?' selected':''}>${esc(t.label)}</option>`).join('')}</select>`; };
  const lista = Object.entries(porForn).sort((a,b)=>b[1].valor-a[1].valor).map(([forn,f]) => `<details style="border-bottom:1px solid var(--gray-100)">
    <summary style="display:flex;gap:12px;padding:7px 16px;cursor:pointer;align-items:center"><span style="flex:1;font-weight:600">${esc(forn)}</span>${rubSel(forn,f)}<span style="color:var(--gray-400);font-size:12px;width:56px;text-align:right">${total?(f.valor/total*100).toFixed(1).replace('.',',')+'%':''}</span><b style="width:100px;text-align:right">${eur0(f.valor)}</b></summary>
    <div style="padding:0 16px 8px 32px">${Object.entries(f.arts).sort((a,b)=>b[1].valor-a[1].valor).map(([art,a]) => `<div style="display:flex;gap:12px;font-size:12.5px;padding:3px 0;color:var(--gray-700)"><span style="flex:1">${esc(art)}</span><span style="color:var(--gray-400);width:90px;text-align:right">${a.qtd?nQ(a.qtd)+' un.':''}</span><span style="width:100px;text-align:right">${eur0(a.valor)}</span></div>`).join('')}</div>
  </details>`).join('');
  corpo(cab(`${Object.keys(porForn).length} fornecedores · clique num fornecedor para ver os artigos${fats.length?` · inclui ${fats.length} ${fats.length===1?'fatura aprovada':'faturas aprovadas'} (a rubrica de cada fornecedor pode ser mudada)`:''}`) + lista);
}
async function coRubricaForn(i, tip){
  const forn = (CO._rubForn||[])[i]; if(!forn) return;
  const { error } = await sb.rpc('co_definir_rubrica', { p_fornecedor:forn, p_tipologia:tip });
  if(error){ console.warn('co_definir_rubrica', error); showToast('Sem permissão ou erro ao guardar a rubrica'); return; }
  await coCarregarFaturas();
  showToast(`${forn}: faturas passam para ${(TIPOLOGIAS.find(t=>t.key===tip)||{}).label||tip}`);
  coRenderDetail(true);
}

// ── Atualizar a partir das pastas (Dropbox) ──────────────────────────
// Empreitadas cujos proveitos vêm da listagem do CentralGest (coluna "Proveitos" do ficheiro de custos):
// autos de medição + revisões de preços, com estornos. Para as restantes continuam a vir dos autos.
const PROV_CENTRALGEST = ['O049','O053','O056','O059','O060','O064'];

// so: 'custos' | 'proveitos' | undefined (ambos)
async function coAtualizar(escolher, so){
  if(!pastasSuportado()){ showToast('Este browser não permite ler pastas. Use o Chrome ou o Edge.'); return; }
  const btn = document.getElementById('co-upd-btn'), log = () => document.getElementById('co-upd-log');
  let raiz;
  try{ raiz = await coPastaRaiz(escolher===true); }
  catch(e){ if(e.name!=='AbortError') showToast('Sem acesso à pasta: '+e.message); return; }
  if(btn){ btn.disabled = true; btn.textContent = 'A atualizar…'; }
  const linhas = [];
  try{
    const now = new Date().toISOString();
    for(const o of obrasAtivas()){
      const sp = split(o.nome), dir = await coPastaObra(raiz, sp.cod);
      if(!dir){ linhas.push(`<b>${esc(sp.cod||o.nome)}</b> — pasta não encontrada`); continue; }
      const r = await coLerObra(dir);
      if(so==='custos'){ r.provContr = null; r.provCompl = null; if(r.custos) r.custos.prov = null; }
      else if(so==='proveitos' && r.custos) r.custos = { agg:{}, n:0, det:[], prov:r.custos.prov };
      if(r.custos){
        const f = fatorCustos(o.id);
        escalar(r.custos.agg, f);
        if(f!==1 && r.custos.det) r.custos.det.forEach(d => { d.valor = Math.round(d.valor*f*100)/100; });
      }
      // Só se mexe nos meses que aparecem nos ficheiros; nada do que já existe é apagado por falta de ficheiro.
      const cg = PROV_CENTRALGEST.includes(sp.cod) && r.custos && r.custos.prov && Object.keys(r.custos.prov).length ? r.custos.prov : null;
      if(cg){ r.provContr = null; r.provCompl = null; }   // autos em ficheiro não se somam à listagem
      const meses = new Set([...Object.keys(r.custos?r.custos.agg:{}), ...Object.keys(r.provContr||{}), ...Object.keys(r.provCompl||{}), ...Object.keys(cg||{}),
        ...(cg ? CO.mensal.filter(x=>x.obra_id===o.id && (+x.proveitos||0)!==0).map(x=>x.mes) : [])]);
      let saltados = 0;
      const payload = [];
      [...meses].sort().forEach(mes => {
        const cur = CO.mensal.find(x=>x.obra_id===o.id && x.mes===mes) || {};
        // linhas uniformes (o upsert em lote iguala as colunas de todas as linhas): parte-se do que já existe
        const row = { obra_id:o.id, mes, proveitos:+cur.proveitos||0, mo:+cur.mo||0, eq:+cur.eq||0, mat:+cur.mat||0, geral:+cur.geral||0, sub:+cur.sub||0, outros:+cur.outros||0, prov_contr:cur.prov_contr==null?null:+cur.prov_contr, prov_compl:cur.prov_compl==null?null:+cur.prov_compl, atualizado:now };
        let mexeu = false;
        if(r.custos && r.custos.agg[mes]) { Object.assign(row, { mo:0, eq:0, mat:0, geral:0, sub:0, outros:0 }, r.custos.agg[mes]); mexeu = true; }
        if(cg){
          const p = cg[mes] || { c:0, r:0 };
          Object.assign(row, { prov_contr:p.c, prov_compl:0, prov_rev:p.r, proveitos:Math.round((p.c+p.r)*100)/100 });
          mexeu = true;
        } else if(r.provContr || r.provCompl){
          // componente com ficheiro → valor do ficheiro (0 se o mês não tem auto); sem ficheiro → o que estava guardado
          const c = r.provContr ? (r.provContr[mes]||0) : (cur.prov_contr==null ? null : +cur.prov_contr);
          const k = r.provCompl ? (r.provCompl[mes]||0) : (cur.prov_compl==null ? null : +cur.prov_compl);
          const rev = +cur.prov_rev||0, antes = (+cur.proveitos||0) - rev;
          if((c===null || k===null) && antes!==0) saltados++;          // não dá para separar o que já estava: mantém
          else { row.prov_contr = c||0; row.prov_compl = k||0; row.proveitos = Math.round(((c||0)+(k||0)+rev)*100)/100; mexeu = true; }
        }
        if(mexeu) payload.push(row);
      });
      const partes = [];
      if(r.custos && Object.keys(r.custos.agg).length) partes.push(`custos de ${Object.keys(r.custos.agg).length} meses`);
      if(cg){
        const tc = Object.values(cg).reduce((a,p)=>a+p.c,0), tr = Object.values(cg).reduce((a,p)=>a+p.r,0);
        partes.push(`proveitos do CentralGest de ${Object.keys(cg).length} meses (${eur0(tc)} de autos + ${eur0(tr)} de revisão de preços)`);
      }
      if(r.provContr) partes.push(`proveitos contratuais de ${Object.keys(r.provContr).length} meses`);
      if(r.provCompl) partes.push(`proveitos complementares de ${Object.keys(r.provCompl).length} meses`);
      if(saltados) partes.push(`<span style="color:var(--red)">${saltados} ${saltados===1?'mês':'meses'} sem atualizar proveitos (falta um dos ficheiros de autos)</span>`);
      if(!partes.length) partes.push('nenhum ficheiro reconhecido — nada foi alterado');
      else if(payload.length){
        if(!await coUpsert(payload)){ linhas.push(`<b>${esc(sp.cod)}</b> — erro ao guardar`); continue; }
        payload.forEach(p => coAplicarLocal(o.id, p.mes, p));
        const mc = Object.keys(r.custos ? r.custos.agg : {}).sort().pop();
        if(mc) await coAvancarCorte(o.id, mc);
      }
      if(r.custos && r.custos.det && r.custos.det.length) await coGuardarDetalhe(o.id, r.custos.det);
      linhas.push(`<b>${esc(sp.cod)}</b> — ${partes.join(', ')}${r.ficheiros.length?` <span style="color:var(--gray-400)">(${r.ficheiros.map(esc).join(' · ')})</span>`:''}${r.avisos.map(a=>`<br><span style="color:var(--red)">⚠ ${esc(a)}</span>`).join('')}`);
    }
  }catch(e){ console.error('coAtualizar', e); linhas.push(`<span style="color:var(--red)">Erro: ${esc(e.message)}</span>`); }
  if(CO.sel) coRenderDetail(true); else coRenderList();
  const l = log();
  if(l) l.innerHTML = `<div class="co-upd-log"><div><b>Atualizado às ${new Date().toLocaleTimeString('pt-PT',{hour:'2-digit',minute:'2-digit'})}</b> <button onclick="this.closest('.co-upd-log').remove()">✕</button></div>${linhas.map(x=>`<div>${x}</div>`).join('')}</div>`;
}

// ── Importar Excel de custos ──────────────────────────────────────────
function coImportar(obra_id){ CO.importObra = obra_id; document.getElementById('co-file-input').click(); }
function coFicheiro(ev){
  const file = ev.target.files && ev.target.files[0]; ev.target.value = '';
  if(!file || !CO.importObra) return;
  const obra_id = CO.importObra;
  const reader = new FileReader();
  reader.onload = async e => {
    try{
      const wb = XLSX.read(e.target.result, { type:'binary', cellDates:true });
      let agg, n;
      try{ ({ agg, n } = coParseCustos(wb)); }catch(err){ showToast(err.message+' no ficheiro'); return; }
      const fator = fatorCustos(obra_id); escalar(agg, fator);
      const ms = Object.keys(agg).sort();
      if(!ms.length){ showToast('Nenhuma linha reconhecida'); return; }
      if(!confirm(`Importar ${n} linhas de ${mesLabel(ms[0])} a ${mesLabel(ms[ms.length-1])} (${ms.length} meses)?\n\nOs custos destes meses são substituídos; os proveitos mantêm-se.${fator!==1?`

Atenção: os valores do Excel são multiplicados por ${String(fator).replace('.',',')} nesta empreitada.`:''}`)) return;
      const now = new Date().toISOString();
      const payload = ms.map(mes => {
        const a = agg[mes]; Object.keys(a).forEach(k=>a[k]=Math.round(a[k]*100)/100);
        return { obra_id, mes, ...a, atualizado:now };
      });
      if(!await coUpsert(payload)) return;
      payload.forEach(p => coAplicarLocal(obra_id, p.mes, p));
      await coAvancarCorte(obra_id, ms[ms.length-1]);
      coRenderDetail();
      showToast(`${ms.length} meses de custos importados`);
    }catch(err){ console.error('coFicheiro', err); showToast('Erro ao processar o ficheiro: '+err.message); }
  };
  reader.readAsBinaryString(file);
}

export {
  renderControloObras, coAbrir, coVoltar, coEditar, coGuardarObra, coImportar, coFicheiro, coPeriodo, coAtivar, coOcultarToggle, coGuardarSede, coGuardarExist, coRelatorio, coAtualizar, coSimToggle, coSimApagar,
  coGuardarCelula, coAdicionarMes, coApagarMes, coVista, coDetTipo, coGuardarCorte, coRubricaForn,
};
