// ═══════════════════════════════════════
//  EQUIPAMENTOS — ALERTAS (revisão por km/horas e por data, inspeção e seguro)
// ═══════════════════════════════════════
import { sb } from '../supabase.js';
import { showToast } from './navigation.js';
import '../styles/eq-alertas.css';

const DIAS_AVISO = 30;
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = v => (v === '' || v == null || isNaN(Number(v))) ? null : Number(v);
const fmtN = n => Number(n).toLocaleString('pt-PT', { maximumFractionDigits: 0 });
const dataPT = iso => iso ? String(iso).slice(0, 10).split('-').reverse().join('/') : '';
const hojeISO = () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
const diasAte = iso => iso ? Math.round((Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) - Date.parse(hojeISO() + 'T00:00:00Z')) / 864e5) : null;
function somaMeses(iso, m) {
  if (!iso || !m) return null;
  const a = +iso.slice(0, 4), mm = +iso.slice(5, 7) - 1 + Number(m), d = +iso.slice(8, 10);
  const ult = new Date(Date.UTC(a, mm + 1, 0)).getUTCDate();
  const r = new Date(Date.UTC(a, mm, Math.min(d, ult)));
  return r.toISOString().slice(0, 10);
}
const unidade = eq => String(eq.categoria || '').startsWith('veiculo') ? 'km' : 'h';
const NIVEL = { bad: 3, warn: 2, ok: 1, '': 0 };
const pior = (...n) => n.reduce((a, b) => NIVEL[b] > NIVEL[a] ? b : a, '');
const nivelData = d => d == null ? '' : d < 0 ? 'bad' : d <= DIAS_AVISO ? 'warn' : 'ok';

// Linha da Supabase (snake_case) → campos usados aqui
export function eqAlertasDeLinha(r) {
  return {
    categoria: r.categoria, kmsHoras: r.kms_horas, ultimaManutencao: r.ultima_manutencao || '',
    revIntervaloKm: r.rev_intervalo_km, revIntervaloMeses: r.rev_intervalo_meses, revUltimaKm: r.rev_ultima_km,
    revProximaKm: r.rev_proxima_km, revProximaData: r.rev_proxima_data || '', revAvisoKm: r.rev_aviso_km,
    ipoValidade: r.ipo_validade || '', seguroValidade: r.seguro_validade || '',
  };
}

// Estado da revisão: próxima por km e por data (manual ou calculada), o que falta e o nível do alerta
export function eqRevisao(eq) {
  const un = unidade(eq);
  const kmAtual = num(eq.kmsHoras);
  const intKm = num(eq.revIntervaloKm), ultKm = num(eq.revUltimaKm);
  const proxKmManual = num(eq.revProximaKm) != null;
  const proxKm = proxKmManual ? num(eq.revProximaKm) : (ultKm != null && intKm ? ultKm + intKm : null);
  const proxDataManual = !!eq.revProximaData;
  const proxData = proxDataManual ? String(eq.revProximaData).slice(0, 10) : somaMeses(String(eq.ultimaManutencao || '').slice(0, 10), num(eq.revIntervaloMeses));
  const kmFalta = proxKm != null && kmAtual != null ? proxKm - kmAtual : null;
  const diasFalta = diasAte(proxData);
  const aviso = num(eq.revAvisoKm) ?? (intKm ? Math.round(intKm * 0.1) : (un === 'km' ? 1500 : 50));
  const nKm = kmFalta == null ? '' : kmFalta <= 0 ? 'bad' : kmFalta <= aviso ? 'warn' : 'ok';
  const nivel = pior(nKm, nivelData(diasFalta));
  const partes = [];
  if (kmFalta != null) partes.push(kmFalta <= 0 ? `passou ${fmtN(-kmFalta)} ${un}` : `faltam ${fmtN(kmFalta)} ${un}`);
  else if (proxKm != null) partes.push(`aos ${fmtN(proxKm)} ${un}`);
  if (proxData) partes.push(diasFalta < 0 ? `atrasada desde ${dataPT(proxData)}` : dataPT(proxData));
  return { un, kmAtual, intKm, ultKm, proxKm, proxKmManual, proxData, proxDataManual, kmFalta, diasFalta, aviso, nivel, nKm, nData: nivelData(diasFalta),
    resumo: partes.length ? 'Revisão: ' + partes.join(' · ') : '' };
}

// Pior alerta do equipamento (revisão, inspeção e seguro)
export function eqAlertasNivel(eq) {
  return pior(eqRevisao(eq).nivel, nivelData(diasAte(eq.ipoValidade)), nivelData(diasAte(eq.seguroValidade)));
}
export function eqAlertasContar(lista) {
  let bad = 0, warn = 0;
  lista.forEach(e => { const n = eqAlertasNivel(e); if (n === 'bad') bad++; else if (n === 'warn') warn++; });
  return { bad, warn };
}
const ROT = { bad: 'Em atraso', warn: 'A aproximar', ok: 'Em dia', '': 'Sem dados' };
export function eqAlertasPilula(nivel, txt) {
  return `<span class="eqa-pil ${nivel || 'nd'}">${esc(txt || ROT[nivel])}</span>`;
}
// Texto curto para tabelas/cartões: próxima revisão com cor pelo nível
export function eqRevisaoCurta(eq) {
  const r = eqRevisao(eq);
  if (!r.proxData && r.proxKm == null) return '';
  const t = [r.proxData ? dataPT(r.proxData) : '', r.proxKm != null ? fmtN(r.proxKm) + ' ' + r.un : ''].filter(Boolean).join(' · ');
  return `<span class="eqa-curta ${r.nivel}" title="${esc(r.resumo)}">${esc(t)}</span>`;
}

// ── Janela «Alertas» ─────────────────────
let _ctx = null;   // { eq, onGuardar }
export function eqAlertasAbrir(eq, onGuardar) {
  eqAlertasFechar();
  if (!eq) return;
  _ctx = { eq, onGuardar };
  const el = document.createElement('div');
  el.className = 'modal-bg open'; el.id = 'modal-eq-alertas'; el.style.zIndex = 2500;
  el.innerHTML = '<div class="modal eqa-modal"><div id="eqa-corpo"></div></div>';
  el.addEventListener('mousedown', e => { if (e.target === el) el.dataset.fora = '1'; else delete el.dataset.fora; });
  el.addEventListener('click', e => { if (e.target === el && el.dataset.fora) eqAlertasFechar(); });
  el.addEventListener('input', _preview);
  el.addEventListener('click', _clique);
  document.body.appendChild(el);
  _desenhar();
  _contador(eq);
}

// Km/horas atuais: o maior entre o valor guardado e o último contador registado num abastecimento.
// Sem registos, o campo fica para escrever à mão.
async function _contador(eq) {
  const ctx = _ctx, nota = () => document.getElementById('eqa-km-nota');
  try {
    const { data, error } = await sb.from('registos_combustivel')
      .select('contador_valor,data').eq('equipamento_id', eq.id).not('contador_valor', 'is', null).neq('aprovacao', 'rejeitado')
      .order('data', { ascending: false }).order('criado_em', { ascending: false }).limit(1);
    if (error) throw error;
    if (_ctx !== ctx || !nota()) return;
    const reg = data && data[0], un = unidade(eq), inp = document.getElementById('eqa-km');
    if (!reg) { nota().textContent = 'Sem registos de ' + (un === 'km' ? 'km' : 'horas') + ' nos abastecimentos · escreva à mão'; return; }
    const v = Number(reg.contador_valor), atual = num(inp.value);
    nota().textContent = `Último abastecimento: ${fmtN(v)} ${un} a ${dataPT(reg.data)}`;
    if (atual == null || (v > atual && inp.value === String(eq.kmsHoras ?? ''))) {
      inp.value = v; inp.classList.add('auto');
      _preview();
    }
  } catch (e) { console.warn('eqAlertas contador:', e); }
}
export function eqAlertasFechar() { document.getElementById('modal-eq-alertas')?.remove(); _ctx = null; }

const ICO = {
  rev: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  ipo: '<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>',
  seg: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>',
  notas: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/>',
};
const svg = p => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${p}</svg>`;
const campo = (id, rot, val, tipo = 'number', extra = '') =>
  `<label class="eqa-f"><span>${rot}</span><input id="${id}" type="${tipo}" value="${esc(val ?? '')}" ${tipo === 'number' ? 'min="0" step="1" inputmode="numeric"' : ''} ${extra}/></label>`;

function _desenhar() {
  const eq = _ctx.eq, r = eqRevisao(eq), un = r.un, U = un === 'km' ? 'Km' : 'Horas';
  const sub = [eq.matricula, eq.codigo && ('Nº ' + eq.codigo), eq.marcaModelo].filter(x => x && !String(eq.nome || '').includes(String(x).replace(/^Nº /, ''))).map(esc).join(' · ');
  const nIpo = nivelData(diasAte(eq.ipoValidade)), nSeg = nivelData(diasAte(eq.seguroValidade));
  document.getElementById('eqa-corpo').innerHTML = `
    <div class="eqa-top">
      <div><div class="eqa-t">Alertas</div><div class="eqa-s">${esc(eq.nome)}${sub ? ' · ' + sub : ''}</div></div>
      <button type="button" class="eqa-x" data-eqa="fechar" aria-label="Fechar">×</button>
    </div>
    <div class="eqa-body">
      <section class="eqa-card eqa-rev">
        <div class="eqa-h">${svg(ICO.rev)}<div class="eqa-ht"><b>Revisão</b><span>Por ${un === 'km' ? 'quilómetros' : 'horas'} e por data, o que chegar primeiro</span></div><span id="eqa-rev-pil"></span></div>
        <div class="eqa-res" id="eqa-res"></div>
        <div class="eqa-grid">
          <div class="eqa-fw">${campo('eqa-km', U + ' atuais', eq.kmsHoras, 'number', 'placeholder="Escreva os ' + (un === 'km' ? 'km' : 'horas') + ' atuais"')}<small id="eqa-km-nota" class="eqa-nota">A procurar o último registo…</small></div>
          ${campo('eqa-int-km', `Intervalo (${un})`, eq.revIntervaloKm, 'number', `placeholder="${un === 'km' ? 'ex.: 20000' : 'ex.: 500'}"`)}
          ${campo('eqa-int-m', 'Intervalo (meses)', eq.revIntervaloMeses, 'number', 'placeholder="ex.: 12"')}
          ${campo('eqa-aviso', `Avisar quando faltarem (${un})`, eq.revAvisoKm, 'number', `placeholder="${fmtN(r.aviso).replace(/\s/g, '')}"`)}
          ${campo('eqa-ult-data', 'Última revisão · data', String(eq.ultimaManutencao || '').slice(0, 10), 'date')}
          ${campo('eqa-ult-km', `Última revisão · ${un}`, eq.revUltimaKm)}
          ${campo('eqa-prox-km', `Próxima revisão · ${un}`, eq.revProximaKm, 'number', 'placeholder="Calculado"')}
          ${campo('eqa-prox-data', 'Próxima revisão · data', String(eq.revProximaData || '').slice(0, 10), 'date')}
        </div>
        <p class="eqa-dica">Deixe a <b>próxima revisão</b> em branco para ser calculada a partir da última revisão e do intervalo, ou escreva-a à mão.</p>
        <button type="button" class="eqa-btn sec" data-eqa="feita">Registar revisão feita hoje</button>
      </section>
      <div class="eqa-duo">
        <section class="eqa-card">
          <div class="eqa-h">${svg(ICO.ipo)}<div class="eqa-ht"><b>Inspeção (IPO)</b><span>Inspeção periódica obrigatória</span></div><span id="eqa-ipo-pil">${eqAlertasPilula(nIpo)}</span></div>
          <div class="eqa-grid one">
            ${campo('eqa-ult-insp', 'Última inspeção', String(eq.ultimaInspecao || '').slice(0, 10), 'date')}
            ${campo('eqa-ipo', 'Próxima inspeção', String(eq.ipoValidade || '').slice(0, 10), 'date')}
          </div>
        </section>
        <section class="eqa-card">
          <div class="eqa-h">${svg(ICO.seg)}<div class="eqa-ht"><b>Seguro</b><span>Validade da apólice</span></div><span id="eqa-seg-pil">${eqAlertasPilula(nSeg)}</span></div>
          <div class="eqa-grid one">${campo('eqa-seg', 'Válido até', String(eq.seguroValidade || '').slice(0, 10), 'date')}</div>
        </section>
      </div>
      <section class="eqa-card">
        <div class="eqa-h">${svg(ICO.notas)}<div class="eqa-ht"><b>Notas</b><span>Ex.: «aos 20.000 km ou anualmente», óleo LL…</span></div></div>
        <textarea id="eqa-notas" class="eqa-ta" rows="2">${esc(eq.alertasNotas || '')}</textarea>
      </section>
    </div>
    <div class="eqa-foot">
      <button type="button" class="eqa-btn sec" data-eqa="fechar">Cancelar</button>
      <button type="button" class="eqa-btn" data-eqa="guardar">Guardar</button>
    </div>`;
  _preview();
}

// Lê o formulário para um objeto no formato do equipamento
function _ler() {
  const g = id => document.getElementById(id)?.value.trim() ?? '';
  return {
    kmsHoras: g('eqa-km'), revIntervaloKm: g('eqa-int-km'), revIntervaloMeses: g('eqa-int-m'), revAvisoKm: g('eqa-aviso'),
    ultimaManutencao: g('eqa-ult-data'), revUltimaKm: g('eqa-ult-km'), revProximaKm: g('eqa-prox-km'), revProximaData: g('eqa-prox-data'),
    ultimaInspecao: g('eqa-ult-insp'), ipoValidade: g('eqa-ipo'), seguroValidade: g('eqa-seg'), alertasNotas: g('eqa-notas'),
  };
}

// Atualiza o resumo e as pílulas enquanto se escreve
function _preview(ev) {
  if (!_ctx) return;
  if (ev?.target?.id === 'eqa-km') ev.target.classList.remove('auto');
  const f = { ..._ctx.eq, ..._ler() }, r = eqRevisao(f), un = r.un;
  const pk = document.getElementById('eqa-prox-km'), pd = document.getElementById('eqa-prox-data');
  const kmCalc = num(f.revUltimaKm) != null && num(f.revIntervaloKm) ? num(f.revUltimaKm) + num(f.revIntervaloKm) : null;
  const dCalc = somaMeses(f.ultimaManutencao, num(f.revIntervaloMeses));
  if (pk) pk.placeholder = kmCalc != null ? 'Calculado: ' + fmtN(kmCalc) : 'Calculado';
  if (pd) pd.title = dCalc ? 'Calculado: ' + dataPT(dCalc) : '';
  document.getElementById('eqa-rev-pil').innerHTML = eqAlertasPilula(r.nivel);
  document.getElementById('eqa-ipo-pil').innerHTML = eqAlertasPilula(nivelData(diasAte(f.ipoValidade)));
  document.getElementById('eqa-seg-pil').innerHTML = eqAlertasPilula(nivelData(diasAte(f.seguroValidade)));
  const kmTxt = r.kmFalta == null ? (r.proxKm != null ? `Aos ${fmtN(r.proxKm)} ${un} · faltam os ${un} atuais` : 'Sem revisão por ' + un)
    : r.kmFalta <= 0 ? `Passou ${fmtN(-r.kmFalta)} ${un}` : `Faltam ${fmtN(r.kmFalta)} ${un}`;
  const dTxt = r.proxData == null ? 'Sem data' : r.diasFalta < 0 ? `Atrasada ${-r.diasFalta} dia${r.diasFalta === -1 ? '' : 's'}` : r.diasFalta === 0 ? 'É hoje' : `Faltam ${r.diasFalta} dia${r.diasFalta === 1 ? '' : 's'}`;
  let barra = '';
  if (r.proxKm != null && r.kmAtual != null) {
    const ini = r.ultKm != null ? r.ultKm : (r.intKm ? r.proxKm - r.intKm : null);
    if (ini != null && r.proxKm > ini) {
      const p = Math.max(0, Math.min(100, (r.kmAtual - ini) / (r.proxKm - ini) * 100));
      barra = `<div class="eqa-bar ${r.nKm}"><i style="width:${p.toFixed(1)}%"></i></div>`;
    }
  }
  document.getElementById('eqa-res').innerHTML = `
    <div class="eqa-kpi ${r.nKm}"><small>Próxima por ${un}</small><b>${r.proxKm != null ? fmtN(r.proxKm) + ' ' + un : '—'}</b><span>${esc(kmTxt)}</span>${barra}</div>
    <div class="eqa-kpi ${r.nData}"><small>Próxima por data</small><b>${r.proxData ? dataPT(r.proxData) : '—'}</b><span>${esc(dTxt)}</span></div>`;
}

function _clique(e) {
  const b = e.target.closest('[data-eqa]'); if (!b || !_ctx) return;
  const a = b.dataset.eqa;
  if (a === 'fechar') return eqAlertasFechar();
  if (a === 'guardar') return _guardar();
  if (a === 'feita') {
    // Revisão feita hoje: última = hoje e km atuais; a próxima volta a ser calculada
    const km = document.getElementById('eqa-km').value.trim();
    document.getElementById('eqa-ult-data').value = hojeISO();
    if (km) document.getElementById('eqa-ult-km').value = km;
    document.getElementById('eqa-prox-km').value = '';
    document.getElementById('eqa-prox-data').value = '';
    _preview();
    showToast('Revisão marcada como feita hoje — carregue em Guardar');
  }
}

async function _guardar() {
  const eq = _ctx.eq, f = _ler();
  const row = {
    kms_horas: num(f.kmsHoras), rev_intervalo_km: num(f.revIntervaloKm), rev_intervalo_meses: num(f.revIntervaloMeses),
    rev_aviso_km: num(f.revAvisoKm), ultima_manutencao: f.ultimaManutencao || null, rev_ultima_km: num(f.revUltimaKm),
    rev_proxima_km: num(f.revProximaKm), rev_proxima_data: f.revProximaData || null,
    ultima_inspecao: f.ultimaInspecao || null, ipo_validade: f.ipoValidade || null, seguro_validade: f.seguroValidade || null,
    alertas_notas: f.alertasNotas || null, atualizado_em: new Date().toISOString(),
  };
  const btn = document.querySelector('[data-eqa="guardar"]'); if (btn) { btn.disabled = true; btn.textContent = 'A guardar…'; }
  const { error } = await sb.from('equipamentos').update(row).eq('id', eq.id);
  if (error) {
    console.warn('eqAlertas guardar:', error);
    showToast('Não foi possível guardar os alertas: ' + (error.message || error));
    if (btn) { btn.disabled = false; btn.textContent = 'Guardar'; }
    return;
  }
  Object.assign(eq, f);
  const cb = _ctx.onGuardar;
  eqAlertasFechar();
  showToast('Alertas guardados');
  cb?.(eq);
}
