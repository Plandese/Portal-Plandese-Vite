// ═══════════════════════════════════════════════════════════════════
//  MÓDULO FATURAS — OCR + extração de campos
// ═══════════════════════════════════════════════════════════════════
import { S, R } from '../state.js';
import { fmt, fmtPT } from '../utils/helpers.js';
import { showToast, flashAlert, closeModal } from './navigation.js';
import { sb, sbTodas } from '../supabase.js';
import { conferenciaFatura } from './guias-escritorio.js';
import { normalizarLinhas, associarAuto, perguntarArtigos, resumoArtigos } from './faturas-artigos.js';
import { dropboxUpload, dropboxFatPath, dropboxIsConnected, dropboxGetSharedLink, dropboxMoveFile, dropboxListFolder, dropboxListAll, dropboxDownload, dropboxUploadTeam, dropboxDeleteTeam, dropboxMoveTeam, dropboxLinkTeam } from './dropbox.js';

let FATURAS = [];
let FAT_QUEUE = [];
let _fatSeq = 0;
let _editFatId = null;

// Memória de aprendizagem por fornecedor (NIF → template de âncoras), carregada do Supabase.
let FAT_TEMPLATES = {};

// Padrão de um valor monetário típico em faturas PT/EN (reutilizado na extração e na aprendizagem).
const NUM_REGEX_STR = '(\\d[\\d\\s.,]{0,15}[.,]\\d{2})';

// ═══════════════════════════════════════════════════════════════════
//  MÓDULO FATURAS  (apenas perfil 'admin')
//  ───────────────────────────────────────────────────────────────────
//  Pipeline de extração 100% client-side (sem backend):
//    PDFs com texto       → PDF.js (extrai texto direto)
//    PDFs digitalizados   → PDF.js renderiza páginas → Tesseract.js OCR
//    Imagens (jpg/png)    → Tesseract.js OCR (por+eng)
//    Parsing dos campos   → regex específicas para faturas portuguesas
//
//  Em produção pode-se substituir por API mais precisa:
//    Azure Document Intelligence (prebuilt-invoice) | AWS Textract
//    AnalyzeExpense | Google Document AI | Mindee Invoice OCR.
// ═══════════════════════════════════════════════════════════════════


// (sem dados de demonstração — extração real do ficheiro carregado)
function seedFaturasDemo(){ /* no-op */ }

// ═══════════════════════════════════════
//  VALIDAÇÕES (boas práticas — checksums e coerência)
// ═══════════════════════════════════════
function validaNIF(nif){
  if(!nif) return false;
  const s = String(nif).replace(/\D/g,'');
  if(s.length!==9) return false;
  // Primeiro dígito tem de ser válido para PT
  if(!'12356789'.includes(s[0])) return false;
  let total=0;
  for(let i=0;i<8;i++) total += parseInt(s[i],10)*(9-i);
  let check = 11 - (total%11);
  if(check>=10) check = 0;
  return check === parseInt(s[8],10);
}
function coerenciaTotais(base, iva, total){
  if(base==null||iva==null||total==null) return true;
  return Math.abs((base+iva) - total) < 0.05;
}
function statusBadge(s){
  switch(s){
    case 'extraida':           return '<span class="badge b-blue">Extraída</span>';
    case 'pendente_aprovacao': return '<span class="badge b-orange">⏳ Pendente</span>';
    case 'aprovada':           return '<span class="badge b-green">✓ Aprovada</span>';
    case 'rejeitada':          return '<span class="badge b-red">✗ Rejeitada</span>';
    case 'rever':              return '<span class="badge b-yellow">A rever</span>';
    case 'validada':           return '<span class="badge b-green">Validada</span>';
    case 'paga':               return '<span class="badge b-gray">Paga</span>';
    default: return '<span class="badge b-gray">—</span>';
  }
}
function confBadge(c){
  if(c>=0.9) return `<span class="fat-conf high">${Math.round(c*100)}%</span>`;
  if(c>=0.75) return `<span class="fat-conf med">${Math.round(c*100)}%</span>`;
  return `<span class="fat-conf low">${Math.round(c*100)}%</span>`;
}
function eur(v){ if(v==null||isNaN(v)) return '—'; return Number(v).toLocaleString('pt-PT',{minimumFractionDigits:2,maximumFractionDigits:2})+' €'; }

// ═══════════════════════════════════════
//  UPLOAD + OCR SIMULADO
// ═══════════════════════════════════════
function handleFatFiles(fileList){
  const files = Array.from(fileList||[]);
  if(files.length===0) return;
  const MAX = 10*1024*1024;
  files.forEach(f=>{
    if(f.size>MAX){ showToast(`${f.name}: excede 10 MB`); return; }
    const ok = /\.(pdf|jpe?g|png)$/i.test(f.name);
    if(!ok){ showToast(`${f.name}: formato não suportado`); return; }
    const id = ++_fatSeq;
    const item = {id, name:f.name, size:f.size, status:'pending', progress:0, _file:f};
    FAT_QUEUE.push(item);
    renderQueue();
    // Inicia processamento simulado
    setTimeout(()=>processQueueItem(item), 200);
  });
  document.getElementById('fat-input').value='';
}

// ═══════════════════════════════════════
//  PROCESSAMENTO REAL: PDF.js (PDF) + Tesseract.js (imagens / PDFs digitalizados)
// ═══════════════════════════════════════
async function processQueueItem(item){
  item.status='processing'; item.progress=2; renderQueue();
  try{
    const fat = await lerFaturaDoFicheiro(item);
    if(await faturaDuplicadaServidor(fat)){
      item.status='error'; item.error='Fatura já existe no portal (mesmo NIF e número)'; renderQueue();
      showToast(`${item.name}: já existe uma fatura ${fat.numero} de ${fat.fornecedor}`);
      return;
    }
    // Guarda o ficheiro na pasta "Por aprovar" da Dropbox (para poder ser carimbado ao aprovar)
    let dbxPath = '';
    await carregarPastasFaturas();
    if(dropboxIsConnected()){
      // nome sem caracteres que a Dropbox recusa (\ / : * ? " < > |) nem ponto/espaço no fim
      const nomeSeguro = String(item.name||'fatura.pdf').replace(/[\\\/:*?"<>|]+/g,'_').replace(/[. ]+$/,'') || 'fatura.pdf';
      try{ dbxPath = await dropboxUploadTeam(item._file, `${_pastaPendentes()}/${nomeSeguro}`); }
      catch(e){ console.warn('Upload Dropbox falhou:', e); showToast('Fatura lida, mas não foi possível guardar o ficheiro na Dropbox: ' + e.message); }
    } else showToast('Dropbox desligada — a fatura fica sem ficheiro e não poderá ser carimbada ao aprovar');
    // Se o servidor recusar (duplicada) o ficheiro carregado NÃO se apaga: com o mesmo conteúdo a Dropbox
    // devolve o caminho do ficheiro que já lá estava, que pertence à fatura original.
    await registarFaturaLida(fat, dbxPath);
    item.status='done'; item.progress=100; renderQueue();
    showToast(`Fatura ${fat.numero||''} de ${fat.fornecedor||'fornecedor'} lida e pendente de aprovação`);
    // Os artigos só se associam depois de o diretor aprovar a fatura
  } catch(e){
    console.error('Erro processamento fatura:', e);
    item.status='error'; item.error = e.message || 'Erro ao processar';
    renderQueue();
    showToast(`Falha ao processar ${item.name}: ${item.error}`);
  }
}

const _normNum = v => String(v||'').replace(/[^a-z0-9]/gi,'').toLowerCase();
const _normForn = v => String(v||'').trim().toLowerCase();
// Mesma regra do servidor (trigger faturas_bloquear_duplicada): mesmo número e, além disso, mesmo NIF,
// mesmo fornecedor ou mesmo total na mesma data — o NIF lido pelo Claude nem sempre é o mesmo.
function _mesmaFatura(a, b){
  if(!_normNum(a.numero) || _normNum(a.numero) !== _normNum(b.numero)) return false;
  return (!!a.nif && a.nif === b.nif)
      || (!!_normForn(a.fornecedor) && _normForn(a.fornecedor) === _normForn(b.fornecedor))
      || (a.total != null && Number(a.total) === Number(b.total) && !!a.data && a.data === b.data);
}
function faturaDuplicada(fat){
  return FATURAS.some(f => f !== fat && _mesmaFatura(f, fat));
}
// Confirma também na base de dados (a lista em memória pode estar desatualizada se outra pessoa carregou a fatura)
async function faturaDuplicadaServidor(fat){
  if(faturaDuplicada(fat)) return true;
  const digitos = (String(fat.numero||'').match(/\d+/g) || []).sort((a,b)=>b.length-a.length)[0];
  if(!digitos) return false;
  try{
    const { data } = await sb.from('faturas').select('id,numero,nif,fornecedor,total,data').ilike('numero', `%${digitos}%`).limit(50);
    return (data||[]).some(r => _mesmaFatura(r, fat));
  } catch(e){ return false; }   // sem rede: o servidor ainda trava no insert
}
const _ehDuplicada = e => e?.code === '23505' && /duplicada/i.test(e?.message || '');

// Guarda uma fatura já lida pelo Claude como "pendente de aprovação" e mostra-a na lista
async function registarFaturaLida(fat, dropboxPath){
  fat.status = 'pendente_aprovacao';
  fat._fonte = 'dropbox';
  if(dropboxPath){
    fat.dropboxPath = dropboxPath;
    fat.ficheiroUrl = await dropboxLinkTeam(dropboxPath) || '';
  }
  FATURAS.push(fat);
  if(!await sbSaveFatura(fat)){
    renderFaturas(); atualizaKPIs();
    throw new Error(fat._dup ? 'Fatura já existe no portal' : 'Não foi possível guardar a fatura');
  }
  renderFaturas(); atualizaKPIs();
  // Sem notificações na inserção: os diretores só são avisados quando a fatura passa a "Por aprovar" (confirmarCentroCusto)
}

// Leitura com o Claude (Edge Function ler-fatura). Lança erro se não conseguir ler.
async function lerFaturaComClaude(item){
  const f = item._file;
  const mediaType = /\.pdf$/i.test(item.name) ? 'application/pdf'
    : /\.png$/i.test(item.name) ? 'image/png' : 'image/jpeg';
  const base64 = await new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(',')[1]);
    r.onerror = () => rej(r.error);
    r.readAsDataURL(f);
  });
  item.progress = 15; renderQueue();
  const { data, error } = await sb.functions.invoke('ler-fatura', { body: { base64, mediaType, obras: (S.OBRAS||[]).map(o => ({ nome:o.nome, local:o.local||'' })) } });
  if(error || !data?.fatura){
    let msg = data?.error || error?.message || 'sem resposta';
    try{ const j = await error?.context?.json?.(); if(j?.error) msg = j.error; }catch(_){}
    throw new Error(/ANTHROPIC_API_KEY/.test(msg) ? 'Falta configurar a chave ANTHROPIC_API_KEY no Supabase' : 'Leitura com Claude falhou: ' + msg);
  }
  const c = data.fatura;
  const num = v => (v == null || v === '' || isNaN(Number(v))) ? null : Math.round(Number(v) * 100) / 100;
  const nif = String(c.nif || '').replace(/\D/g, '').slice(-9);
  const base = num(c.base), iva = num(c.iva), total = num(c.total);
  const _flags = [];
  if(nif && !validaNIF(nif)) _flags.push('invalid_nif');
  if(!nif) _flags.push('invalid_nif');
  if(!coerenciaTotais(base, iva, total)) _flags.push('totals_mismatch');
  if(!c.fornecedor || total == null) _flags.push('low_extraction');
  let confianca = Math.max(0, Math.min(1, Number(c.confianca) || 0.5));
  if(_flags.length) confianca = Math.min(confianca, 0.75);
  const avisos = Array.isArray(c.avisos) ? c.avisos.filter(Boolean) : [];
  const tipoTxt = c.tipo && c.tipo !== 'fatura' ? `[${String(c.tipo).replace('_',' ')}] ` : '';
  return {
    id: ++_fatSeq,
    fornecedor: c.fornecedor || '', nif, numero: c.numero || '',
    base, iva, total, data: c.data || '', dataPag: c.data_vencimento || '',
    status: confianca < 0.80 ? 'rever' : 'extraida',
    confianca, ficheiro: item.name, paginas: 1,
    notas: `Lida pelo Claude. ${tipoTxt}${c.descricao || ''}${c.local_obra ? ' · Obra/local: ' + c.local_obra + (c.numero_obra ? ' (' + c.numero_obra + ')' : '') : ''}${c.centro_custo && c.centro_custo_motivo ? ' · CC sugerido: ' + c.centro_custo + ' (' + c.centro_custo_motivo + ')' : ''}${avisos.length ? ' ⚠ ' + avisos.join('; ') : ''}`.trim(),
    criadoEm: new Date().toISOString(),
    centroCusto: (S.OBRAS||[]).some(o => o.nome === c.centro_custo) ? c.centro_custo : '',
    _ccMotivo: c.centro_custo_motivo || '',
    _flags, _fonte: 'claude', _exemplos: 0, _rawText: '',
    linhas: normalizarLinhas(c.linhas),
    guiasRef: Array.isArray(c.guias_ref) ? [...new Set(c.guias_ref.map(x => String(x).trim()).filter(Boolean))] : [],
  };
}

async function lerFaturaDoFicheiro(item){
    return lerFaturaComClaude(item);
}

// OCR local antigo (já não é usado pela leitura principal; mantido como referência)
async function lerFaturaOCRLocal(item){
    const isPDF = /\.pdf$/i.test(item.name) || item._file.type==='application/pdf';
    const isImg = /\.(jpe?g|png)$/i.test(item.name);
    let texto = '';

    if(isPDF){
      texto = await extractTextFromPDF(item);
      // Recorre a OCR se: (a) texto vazio, (b) texto curto, (c) texto "lixo" — fontes com glifos
      // personalizados que o PDF.js não consegue mapear para Unicode (caracteres fora do alfabeto PT/EN)
      const precisaOCR = !texto
        || texto.replace(/\s/g,'').length < 30
        || textoPareceLixo(texto);
      if(precisaOCR){
        showToast(`${item.name}: PDF com fontes não-padrão, a executar OCR…`);
        texto = await ocrPDFPagesToText(item);
      }
    } else if(isImg){
      texto = await ocrImageToText(item);
    } else {
      throw new Error('Formato não suportado');
    }

    if(!texto || texto.trim().length<10){
      throw new Error('Não foi possível extrair texto do ficheiro');
    }

    item.progress = 92; renderQueue();
    return extractInvoiceFields(texto, item);
}

// Deteta se o texto extraído é "lixo" — PDFs com fontes embutidas com encoding personalizado
// que o PDF.js não consegue mapear para Unicode devolvem caracteres no bloco Latin-1 Supplement
// (¡¢£¤¥¦§¨©ª…) ou Private Use Area, em vez das letras reais. Se a percentagem de "letras
// reconhecíveis PT/EN" for baixa, é melhor recorrer a OCR.
function textoPareceLixo(texto){
  const limpo = texto.replace(/\s/g,'');
  if(limpo.length < 50) return false;
  // Heurística 1: ratio global de letras reais < 75% → suspeito
  const letrasReais = (limpo.match(/[A-Za-zÀ-ÖØ-öø-ÿ0-9]/g)||[]).length;
  const ratioGlobal = letrasReais / limpo.length;
  if(ratioGlobal < 0.75) return true;
  // Heurística 2: sequência consecutiva longa (>=15 chars) de símbolos Latin-1
  // (U+00A1–U+00BF e U+02XX) — sintoma típico de fonte com encoding personalizado
  // que o PDF.js não consegue mapear. Mesmo que o resto do texto esteja OK,
  // queremos OCR para extrair o cabeçalho/caixa de totais que vêm corrompidos.
  if(/[¡-¿ʰ-˿]{15,}/.test(texto)) return true;
  return false;
}

// ═══════════════════════════════════════
//  CARREGAMENTO LAZY das bibliotecas OCR (só quando há upload de fatura)
// ═══════════════════════════════════════
let _pdfjsPromise = null, _tessPromise = null;
async function getPdfjs(){
  if(window.pdfjsLib) return window.pdfjsLib;
  if(!_pdfjsPromise) _pdfjsPromise = (async()=>{
    const mod = await import('pdfjs-dist');
    const pdfjs = mod.getDocument ? mod : (mod.default || mod);
    // Worker real via ?worker (independente do motor). Evita que o pdf.js
    // tente carregar/avaliar o script do worker — caminho que, em WebKit
    // (Safari/iOS), cai no "fake worker" em main-thread e rebenta com
    // "Attempted to assign to readonly property".
    try{
      const WorkerCtor = (await import('pdfjs-dist/build/pdf.worker.min.js?worker')).default;
      pdfjs.GlobalWorkerOptions.workerPort = new WorkerCtor();
    }catch(e){
      try{
        const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.js?url')).default;
        pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
      }catch(e2){ console.warn('Worker PDF.js não configurado, a usar fallback:', e2); }
    }
    window.pdfjsLib = pdfjs;
    return pdfjs;
  })();
  return _pdfjsPromise;
}
async function getTesseract(){
  if(window.Tesseract) return window.Tesseract;
  if(!_tessPromise) _tessPromise = (async()=>{
    const mod = await import('tesseract.js');
    window.Tesseract = mod.default || mod;
    return window.Tesseract;
  })();
  return _tessPromise;
}

// Extrai texto direto de um PDF (sem OCR — para PDFs com texto)
async function extractTextFromPDF(item){
  const pdfjsLib = await getPdfjs();
  const buf = await item._file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({data:buf}).promise;
  let txt = '';
  for(let i=1;i<=pdf.numPages;i++){
    item.progress = Math.round(((i-1)/pdf.numPages)*70)+5; renderQueue();
    const page = await pdf.getPage(i);
    const content = await page.getTextContent();
    // Reconstruir linhas (item.str já vem em ordem de leitura)
    let lastY = null, line = '';
    const lines = [];
    content.items.forEach(it=>{
      const y = it.transform[5];
      if(lastY!==null && Math.abs(y-lastY)>2){ lines.push(line.trim()); line=''; }
      line += it.str + ' ';
      lastY = y;
    });
    if(line.trim()) lines.push(line.trim());
    txt += lines.join('\n') + '\n--PAGE--\n';
  }
  return txt;
}

// OCR de imagem (jpg/png) com Tesseract
async function ocrImageToText(item){
  const Tesseract = await getTesseract();
  const url = URL.createObjectURL(item._file);
  try{
    const { data } = await Tesseract.recognize(url, 'por+eng', {
      logger: m => {
        if(m.status==='recognizing text'){
          item.progress = Math.round(m.progress*80)+10; renderQueue();
        } else if(m.status==='loading language traineddata' || m.status==='initializing api'){
          item.progress = Math.max(item.progress, 8); renderQueue();
        }
      }
    });
    return data.text;
  } finally { URL.revokeObjectURL(url); }
}

// PDF digitalizado: renderiza páginas em canvas e corre OCR em cada
async function ocrPDFPagesToText(item){
  const [pdfjsLib, Tesseract] = await Promise.all([getPdfjs(), getTesseract()]);
  const buf = await item._file.arrayBuffer();
  const pdf = await pdfjsLib.getDocument({data:buf}).promise;
  let texto = '';
  for(let i=1;i<=pdf.numPages;i++){
    const page = await pdf.getPage(i);
    const viewport = page.getViewport({scale:2.0});
    const canvas = document.createElement('canvas');
    canvas.width = viewport.width; canvas.height = viewport.height;
    const ctx = canvas.getContext('2d');
    await page.render({canvasContext:ctx, viewport}).promise;
    const blob = await new Promise(r=>canvas.toBlob(r,'image/png'));
    const url = URL.createObjectURL(blob);
    try{
      const { data } = await Tesseract.recognize(url, 'por+eng', {
        logger: m => {
          if(m.status==='recognizing text'){
            const base = ((i-1)/pdf.numPages)*80;
            const dentro = (m.progress*80)/pdf.numPages;
            item.progress = Math.round(base+dentro)+5; renderQueue();
          }
        }
      });
      texto += data.text + '\n--PAGE--\n';
    } finally { URL.revokeObjectURL(url); }
  }
  return texto;
}

// ═══════════════════════════════════════
//  EXTRAÇÃO DE CAMPOS — regex específicas para faturas PT
// ═══════════════════════════════════════

// Linhas a ignorar na extração do fornecedor: moradas, códigos postais, cabeçalhos comuns.
const _FORN_SKIP = /\b(rua|av\.|avenida|largo|travessa|r\/c|lote|bloco|apartado|nif|nipc|contribuinte|exmo|senhor|para:|a:|att:|subject|email|telef|fax|iban|bic|swift)\b|\d{4}[-\/]\d{3}|\b\d{4}\s\d{3}\b/i;

function extrairFornecedor(t){
  // Estratégia 1: linha com sufixo jurídico (Lda, SA, Unipessoal, etc.)
  const sufixoMatch = t.match(/^[ \t]*([^\n]{4,80}?\b(?:Lda\.?|LDA|S\.?\s*A\.?|Unipessoal|SGPS|SARL|& Cia\.?|Sociedade)\b[^\n]*)/im);
  if(sufixoMatch) return sufixoMatch[1].trim().replace(/^[•\-\*\s]+/,'').slice(0,80);

  // Estratégia 2: linha em MAIÚSCULAS predominantes (nome da empresa tipicamente em caps)
  const linhasUpper = t.split('\n').filter(l=>{
    const c = l.trim();
    if(c.length < 4 || c.length > 80) return false;
    if(_FORN_SKIP.test(c)) return false;
    if(/^\d+[\d.,€\s\-\/]*$/.test(c)) return false;
    const letras = (c.match(/[a-zA-Z]/g)||[]);
    const upper  = (c.match(/[A-Z]/g)||[]);
    return letras.length >= 4 && upper.length / letras.length > 0.65;
  });
  if(linhasUpper.length) return linhasUpper[0].trim().replace(/^[•\-\*\s]+/,'').slice(0,80);

  // Estratégia 3: primeira linha razoável não-endereço, não-numérica
  const linhas = t.split('\n').map(l=>l.trim()).filter(l=>
    l.length >= 4 && l.length <= 80
    && !/^\d+[\d.,€\s\-\/]*$/.test(l)
    && !_FORN_SKIP.test(l)
  );
  return (linhas[0]||'').replace(/^[•\-\*\s]+/,'').trim().slice(0,80);
}

function extractInvoiceFields(texto, item){
  const t = texto.replace(/ /g,' ').replace(/[ \t]+/g,' ');
  // NIF: tag explícita primeiro, depois fallback para qualquer 9 dígitos válido
  let nif = '';
  const nifTag = t.match(/(?:NIF|NIPC|N[ºo°.]?\s*Cont(?:ribuinte|\.?(?:\s*PT)?)|Contribuinte|VAT)[\s:.\-Nº°#PT]*([12356789]\d{8})/i);
  if(nifTag) nif = nifTag[1];
  else {
    const candidatos = [...t.matchAll(/\b([12356789]\d{8})\b/g)].map(m=>m[1]).filter(validaNIF);
    if(candidatos.length) nif = candidatos[0];
  }

  // Padrão para um número de fatura típico: "1 107.00", "1.107,00", "900.00", "207,00"
  // (1 dígito, depois até 15 chars [dígitos/espaços/pontos/vírgulas], depois separador decimal e 2 dígitos)
  const NUM_REGEX = NUM_REGEX_STR;

  // Total — várias variantes em PT (let: pode ser derivado ou sobreescrito pela memória)
  let total = parseEuro(matchValor(t, [
    new RegExp('^\\s*Total\\s*(?:a\\s*pagar|geral|c[\\/\\.]?\\s*IVA|com\\s*IVA|fatura|factura|documento|do\\s*documento)[^\\d\\n]*?'+NUM_REGEX, 'im'),
    new RegExp('^\\s*Valor\\s*(?:total|a\\s*pagar)[^\\d\\n]*?'+NUM_REGEX, 'im'),
    new RegExp('^\\s*Montante\\s*(?:total|a\\s*pagar)[^\\d\\n]*?'+NUM_REGEX, 'im'),
    new RegExp('^\\s*A\\s*pagar[^\\d\\n]*?'+NUM_REGEX, 'im'),
    new RegExp('^\\s*TOTAL[^\\d\\n]*?'+NUM_REGEX, 'im'),
  ]));
  // IVA — preferimos "Total IVA" para evitar apanhar células de tabela com 0,00
  let iva = parseEuro(matchValor(t, [
    new RegExp('^\\s*Total\\s*IVA[^\\d\\n]*?'+NUM_REGEX, 'im'),
    new RegExp('^\\s*IVA(?:\\s*\\(?\\d+\\s*%\\)?)?[^\\d\\n]+?'+NUM_REGEX, 'im'),
    new RegExp('^\\s*Imposto[^\\d\\n]*?'+NUM_REGEX, 'im'),
  ]));
  // Base / sub-total — inclui "Total Serviços", "Total Mercadoria", "Total Bruto"
  let base = parseEuro(matchValor(t, [
    new RegExp('^\\s*Total\\s*(?:Servi[çc]os|Mercadoria|Mercadorias|Bruto)[^\\d\\n]*?'+NUM_REGEX, 'im'),
    new RegExp('^\\s*(?:Total\\s*)?(?:Base\\s*tribut[áa]vel|Subtotal|Sub-total|Total\\s*l[íi]quido|Sem\\s*IVA|Valor\\s*l[íi]quido|Incid[êe]ncia)[^\\d\\n]*?'+NUM_REGEX, 'im'),
  ]));
  // Derivar campos em falta a partir dos outros dois
  if(base==null && total!=null && iva!=null) base = Math.round((total-iva)*100)/100;
  if(total==null && base!=null && iva!=null) total = Math.round((base+iva)*100)/100;
  if(iva==null && total!=null && base!=null) iva = Math.round((total-base)*100)/100;

  // Data emissão — suporta YYYY.MM.DD, YYYY-MM-DD, YYYY/MM/DD, DD/MM/YYYY, DD-MM-YYYY, DD.MM.YYYY
  let data = '';
  const dataTag =
        t.match(/(?:Data\s*(?:de\s*)?(?:emiss[ãa]o|fatura|factura|documento)?)[\s:]*?(\d{4}[\/\-\.]\d{1,2}[\/\-\.]\d{1,2})/i)
     || t.match(/(?:Data\s*(?:de\s*)?(?:emiss[ãa]o|fatura|factura|documento)?)[\s:]*?(\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4})/i)
     || t.match(/(\d{4}[\/\-\.]\d{1,2}[\/\-\.]\d{1,2})/)
     || t.match(/(\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4})/);
  if(dataTag) data = parseData(dataTag[1] || dataTag[0]);

  // Data de pagamento / vencimento — mesmos formatos
  let dataPag = '';
  const dpTag =
        t.match(/(?:Data\s*(?:de\s*)?(?:pagamento|liquida[çc][ãa]o|vencimento)|Venc\.?)[\s:]*?(\d{4}[\/\-\.]\d{1,2}[\/\-\.]\d{1,2})/i)
     || t.match(/(?:Data\s*(?:de\s*)?(?:pagamento|liquida[çc][ãa]o|vencimento)|Venc\.?)[\s:]*?(\d{1,2}[\/\-\.]\d{1,2}[\/\-\.]\d{2,4})/i);
  if(dpTag) dataPag = parseData(dpTag[1]);

  // Número da fatura (FACTURA Nº 261995, FT 2026/123, REC 2024/00045, etc.)
  let numero = '';
  const numTag = t.match(/(?:FACTURA|FATURA|FACT|FAT|FT|FA|FR|FS|REC|VD|NC)\s*N?[ºo°.]?\s*[:.]?\s*([A-Z0-9][\w\-\/]{2,30})/i);
  if(numTag) numero = numTag[1].replace(/[.\s]+$/,'');

  // Fornecedor — 3 estratégias em cascata
  let fornecedor = extrairFornecedor(t);

  // ── Memória de aprendizagem por fornecedor ──
  // Se já vimos este NIF antes, usamos as âncoras aprendidas para preencher com precisão
  // (sobrepõe-se às regex genéricas) e autopreenchemos o nome canónico do fornecedor.
  let _fonte = 'ocr';
  let _exemplos = 0;
  const tpl = nif ? FAT_TEMPLATES[nif] : null;
  if(tpl){
    _fonte = 'memoria';
    _exemplos = tpl.exemplos || 0;
    if(tpl.fornecedor) fornecedor = tpl.fornecedor;
    const ap = aplicarTemplate(t, tpl);
    if(ap.total!=null)  total   = ap.total;
    if(ap.iva!=null)    iva     = ap.iva;
    if(ap.base!=null)   base    = ap.base;
    if(ap.numero)       numero  = ap.numero;
    if(ap.data)         data    = ap.data;
    if(ap.dataPag)      dataPag = ap.dataPag;
    // Re-derivar após aplicação do template
    if(base==null && total!=null && iva!=null) base  = Math.round((total-iva)*100)/100;
    if(total==null && base!=null && iva!=null) total = Math.round((base+iva)*100)/100;
  }

  // Confiança = proporção dos 5 campos chave detetados, ponderada pela qualidade
  const detetados = [fornecedor, nif, total, iva, data].filter(v=>v!=null && v!=='').length;
  let confianca = detetados/5;
  // Penaliza se NIF inválido ou totais incoerentes
  const _flags = [];
  if(nif && !validaNIF(nif)){ confianca -= 0.15; _flags.push('invalid_nif'); }
  if(!coerenciaTotais(base,iva,total)){ confianca -= 0.10; _flags.push('totals_mismatch'); }
  // Vindo da memória de um fornecedor conhecido (com total e NIF válido) → confiança alta
  if(_fonte==='memoria' && total!=null && validaNIF(nif)) confianca = Math.max(confianca, 0.92);
  if(confianca<0) confianca=0; if(confianca>1) confianca=1;
  if(detetados<3) _flags.push('low_extraction');

  return {
    id: ++_fatSeq,
    fornecedor: fornecedor || '',
    nif,
    numero,
    base, iva, total,
    data, dataPag,
    status: confianca<0.80 ? 'rever' : 'extraida',
    confianca,
    ficheiro: item.name,
    paginas: 1,
    notas: _fonte==='memoria'
      ? `Preenchido da memória do fornecedor (${_exemplos} ${_exemplos===1?'fatura aprendida':'faturas aprendidas'}).`
      : (detetados<3 ? `Apenas ${detetados}/5 campos detetados — confirme manualmente.` : ''),
    criadoEm: new Date().toISOString(),
    _flags,
    _fonte,
    _exemplos,
    _rawText: t,
  };
}

// ═══════════════════════════════════════
//  APRENDIZAGEM POR FORNECEDOR — memória de âncoras por NIF
// ═══════════════════════════════════════
// Remove acentos para comparar etiquetas de forma robusta (NFD → strip diacríticos).
function semAcentos(s){ return String(s).normalize('NFD').replace(/[̀-ͯ]/g,''); }

// Palavras-chave de etiquetas de fatura — âncoras que as contenham são preferidas.
const ANCHOR_KEYWORDS = /\b(total|iva|base|liquido|fatura|factura|data|vencimento|pagamento|subtotal|valor|emiss|numero|referencia|ref|montante|pagar)\b/;

// Pontua a qualidade de uma âncora: >0 = utilizável, -1 = rejeitar.
function anchorScore(anchor){
  if(!anchor || anchor.length < 3) return -1;
  const letras = (anchor.match(/[a-z]/g)||[]).length;
  const nonSpace = anchor.replace(/\s/g,'').length;
  // Rejeita se menos de 50% dos chars são letras (ruído OCR / números)
  if(nonSpace > 0 && letras / nonSpace < 0.5) return -1;
  let score = anchor.length;
  if(ANCHOR_KEYWORDS.test(anchor)) score += 20;
  return score;
}

// Limpa o prefixo de uma linha para uma âncora estável: minúsculas, sem acentos,
// descarta números/percentagens soltos e fica com as últimas ~4 palavras alfabéticas.
function limpaAnchor(prefixo){
  const p = semAcentos(prefixo).toLowerCase().replace(/[^a-z\s]/g,' ').replace(/\s+/g,' ').trim();
  if(!p) return '';
  const palavras = p.split(' ').filter(Boolean);
  const anchor = palavras.slice(-4).join(' ');
  // Rejeita se não passa o filtro de qualidade
  return anchorScore(anchor) >= 0 ? anchor : '';
}

// Localiza um valor confirmado no texto e devolve a melhor etiqueta que o antecede.
// Recolhe todos os candidatos e escolhe o de maior pontuação (preferência por keywords).
// tipo: 'money' (compara via parseEuro) | 'date' (compara via parseData) | 'text' (substring).
function extrairAnchor(texto, valor, tipo){
  if(valor==null || valor==='') return '';
  const linhas = String(texto).split('\n');
  const numRe = new RegExp(NUM_REGEX_STR, 'g');
  const dateRe = /\d{4}[\/\-.]\d{1,2}[\/\-.]\d{1,2}|\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}/g;
  let bestAnchor = '', bestScore = -1;
  for(const linha of linhas){
    if(tipo==='text'){
      const idx = linha.indexOf(String(valor));
      if(idx>0){ const a = limpaAnchor(linha.slice(0, idx)); const s = anchorScore(a); if(s > bestScore){ bestScore=s; bestAnchor=a; } }
      continue;
    }
    const re = tipo==='date' ? dateRe : numRe;
    const alvoOk = tipo==='date'
      ? (tok)=> parseData(tok) === valor
      : (tok)=>{ const n = parseEuro(tok); return n!=null && Math.abs(n - Number(valor)) < 0.005; };
    re.lastIndex = 0;
    let m;
    while((m = re.exec(linha))){
      if(alvoOk(m[0])){ const a = limpaAnchor(linha.slice(0, m.index)); const s = anchorScore(a); if(s > bestScore){ bestScore=s; bestAnchor=a; } }
    }
  }
  return bestAnchor;
}

// Aplica as âncoras aprendidas de um fornecedor ao texto de uma fatura nova.
// Âncoras de má qualidade (ruído de templates antigos) são ignoradas.
function aplicarTemplate(texto, tpl){
  const out = {};
  const campos = tpl.campos || {};
  const txt = semAcentos(texto);
  for(const campo of Object.keys(campos)){
    const def = campos[campo];
    if(!def || !def.anchor) continue;
    if(anchorScore(def.anchor) < 0) continue; // descarta âncoras de má qualidade
    const anchorRe = def.anchor.split(' ')
      .map(w=>w.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')).join('\\s+');
    const valPat = def.tipo==='money' ? NUM_REGEX_STR
      : def.tipo==='date' ? '(\\d{4}[\\/\\-.]\\d{1,2}[\\/\\-.]\\d{1,2}|\\d{1,2}[\\/\\-.]\\d{1,2}[\\/\\-.]\\d{2,4})'
      : '([A-Z0-9][\\w\\-\\/]{2,30})';
    const m = txt.match(new RegExp(anchorRe + '[^\\d\\n]*?' + valPat, 'i'));
    if(m && m[1]){
      if(def.tipo==='money')      out[campo] = parseEuro(m[1]);
      else if(def.tipo==='date')  out[campo] = parseData(m[1]);
      else                        out[campo] = String(m[1]).replace(/[.\s]+$/,'');
    }
  }
  return out;
}

// Aprende/atualiza o template de um fornecedor a partir de uma fatura confirmada pelo utilizador.
function aprenderTemplate(f){
  if(!validaNIF(f.nif)) return;
  const texto = f._rawText || '';
  if(texto.length < 20) return;
  const tpl = FAT_TEMPLATES[f.nif] || { nif:f.nif, fornecedor:'', campos:{}, exemplos:0 };
  if(f.fornecedor) tpl.fornecedor = f.fornecedor;
  const campos = tpl.campos || {};
  const aprende = (campo, valor, tipo)=>{ const a = extrairAnchor(texto, valor, tipo); if(a) campos[campo] = {anchor:a, tipo}; };
  aprende('total',   f.total,   'money');
  aprende('iva',     f.iva,     'money');
  aprende('base',    f.base,    'money');
  aprende('numero',  f.numero,  'text');
  aprende('data',    f.data,    'date');
  aprende('dataPag', f.dataPag, 'date');
  tpl.campos = campos;
  tpl.exemplos = (tpl.exemplos||0) + 1;
  FAT_TEMPLATES[f.nif] = tpl;
  sbSaveTemplate(tpl);
}

// Persiste o template no Supabase (upsert por NIF).
async function sbSaveTemplate(tpl){
  try{
    await sb.from('fatura_fornecedores').upsert({
      nif: tpl.nif,
      fornecedor: tpl.fornecedor||null,
      campos: tpl.campos||{},
      exemplos: tpl.exemplos||0,
      atualizado_em: new Date().toISOString()
    }, { onConflict:'nif' });
  } catch(e){ console.warn('Erro ao guardar template de fatura:', e); }
}

// Carrega todos os templates aprendidos para memória (chamado ao entrar na secção Faturas).
async function carregarTemplatesFaturas(){
  try{
    const { data } = await sb.from('fatura_fornecedores').select('*');
    if(data){
      FAT_TEMPLATES = {};
      data.forEach(r=>{ FAT_TEMPLATES[r.nif] = { nif:r.nif, fornecedor:r.fornecedor||'', campos:r.campos||{}, exemplos:r.exemplos||0 }; });
    }
  } catch(e){ console.warn('Erro ao carregar templates de fatura:', e); }
  await carregarFaturas();
}

// ═══════════════════════════════════════
//  PERSISTÊNCIA SUPABASE — tabela faturas
// ═══════════════════════════════════════
function _fatToRow(f){
  return {
    id:           f._dbId || undefined,
    fornecedor:   f.fornecedor || null,
    nif:          f.nif || null,
    numero:       f.numero || null,
    data:         f.data || null,
    data_pag:     f.dataPag || null,
    tipo_pagamento: f.tipoPagamento || 'pagamento',
    base:         f.base ?? null,
    iva:          f.iva ?? null,
    total:        f.total ?? null,
    status:       f.status || 'extraida',
    confianca:    f.confianca ?? null,
    ficheiro:     f.ficheiro || null,
    notas:        f.notas || null,
    fonte:        f._fonte || 'ocr',
    flags:        f._flags || [],
    dropbox_path: f.dropboxPath || null,
    centro_custo: f.centroCusto || null,
    ficheiro_url: f.ficheiroUrl || null,
    aprovado_por: f.aprovadoPor || null,
    aprovado_em:  f.aprovadoEm  || null,
    paga_na_origem: !!f.pagaNaOrigem,
    linhas:       f.linhas || [],
    guias_ref:    f.guiasRef || [],
    criado_por:   S.currentUser?.key || null,
  };
}

function _rowToFat(r){
  return {
    id:         ++_fatSeq,
    _dbId:      r.id,
    fornecedor: r.fornecedor || '',
    nif:        r.nif || '',
    numero:     r.numero || '',
    data:       r.data || '',
    dataPag:    r.data_pag || '',
    tipoPagamento: r.tipo_pagamento || 'pagamento',
    base:       r.base != null ? Number(r.base) : null,
    iva:        r.iva  != null ? Number(r.iva)  : null,
    total:      r.total != null ? Number(r.total) : null,
    status:     r.status || 'extraida',
    confianca:  r.confianca != null ? Number(r.confianca) : 0,
    ficheiro:   r.ficheiro || '',
    notas:      r.notas || '',
    _fonte:     r.fonte || 'ocr',
    _flags:     r.flags || [],
    dropboxPath:  r.dropbox_path || '',
    centroCusto:  r.centro_custo || '',
    ficheiroUrl:  r.ficheiro_url || '',
    aprovadoPor:  r.aprovado_por || '',
    aprovadoEm:   r.aprovado_em  || '',
    pagaNaOrigem: !!r.paga_na_origem,
    pagoPor:      r.pago_por || '',
    pagoEm:       r.pago_em || '',
    guiasRef:     r.guias_ref || [],
    guiaEstado:   r.guia_estado || null,
    guiaResumo:   r.guia_resumo || null,
    criadoEm:     r.criado_em || '',
    linhas:       Array.isArray(r.linhas) ? r.linhas : [],
    _rawText:   '',
  };
}

async function carregarFaturas(){
  carregarAprovadoresFaturas();
  try{
    // todas as faturas (sem limite), lidas por páginas
    const { data, error } = await sbTodas(() => sb.from('faturas')
      .select('*').eq('teste', false).order('criado_em', { ascending: false }).order('id', { ascending: false }));
    if(error) throw error;
    if(data){
      // Mantém o id local de cada fatura entre recargas: se o modal estiver aberto, o botão Apagar/Guardar continua a encontrá-la
      const idPorDb = new Map(FATURAS.filter(x => x._dbId).map(x => [x._dbId, x.id]));
      // faturas antigas (fora das 500 mais recentes) abertas a partir da Tesouraria/Aprovação: lê-as de novo para não se perderem
      const lidas = new Set(data.map(r => r.id)), extra = [..._fatExtra].filter(id => !lidas.has(id));
      if(extra.length){
        const { data: dx } = await sb.from('faturas').select('*').in('id', extra);
        if(dx) data.push(...dx);
      }
      FATURAS = data.map(r => { const f = _rowToFat(r); if(idPorDb.has(f._dbId)) f.id = idPorDb.get(f._dbId); return f; });
      renderFaturas(); atualizaKPIs();
      verificarFicheirosDropbox();
    }
  } catch(e){ console.warn('Erro ao carregar faturas:', e); }
}

// Faturas cujo ficheiro desapareceu das pastas da Dropbox (só assinaladas — nunca apagadas automaticamente)
const _semFicheiro = new Set();   // _dbId
let _verifFicheirosEm = 0;
const _norm = p => String(p||'').toLowerCase();
const _pasta = p => _norm(p).replace(/\/[^/]*$/, '');
export const faturaSemFicheiro = dbId => _semFicheiro.has(dbId);
async function verificarFicheirosDropbox(){
  if(Date.now() - _verifFicheirosEm < 5*60*1000) return;
  _verifFicheirosEm = Date.now();
  try{
    await carregarPastasFaturas();
    const raizes = [_norm(_pastaPendentes()), _norm(_pastaAprovadas())].filter(Boolean);
    const vigiada = p => raizes.some(r => _pasta(p) === r || _pasta(p).startsWith(r + '/'));
    const candidatas = FATURAS.filter(f => f._fonte === 'dropbox' && f.dropboxPath && f._dbId && vigiada(f.dropboxPath));
    const existentes = new Set();
    for(const pasta of new Set(candidatas.map(f => f.dropboxPath.replace(/\/[^/]*$/, '')))){
      try{
        (await dropboxListFolder(pasta)).forEach(e => existentes.add(_norm(e.path_display)));
      } catch(e){
        if(!/not_found/.test(String(e.message))) throw e;   // pasta inexistente = ficheiros em falta; outro erro = não assinala nada
      }
    }
    _semFicheiro.clear();
    candidatas.forEach(f => { if(!existentes.has(_norm(f.dropboxPath))) _semFicheiro.add(f._dbId); });
    renderFaturas();
    _refrescarTesouraria();
  } catch(e){ console.warn('Verificação de ficheiros da Dropbox:', e); }
}

// Abre o detalhe de uma fatura a partir do id da base de dados (usado pela Tesouraria)
// Abre o diálogo de artigos de uma fatura já registada (botão na ficha)
async function abrirArtigosFatura(id){
  const f = FATURAS.find(x => x.id === (id ?? _editFatId)); if(!f) return;
  if(!(f.linhas||[]).length){ showToast('Esta fatura não tem linhas de artigos lidas'); return; }
  await associarAuto(f);
  await perguntarArtigos(f, { todas: true, onSave: async x => { await sbSaveFatura(x); atualizaArtigosModal(x); } });
}
function atualizaArtigosModal(f){
  const el = document.getElementById('mf-artigos-info'); if(!el) return;
  const r = resumoArtigos(f);
  el.textContent = r.n ? `${r.n} linha${r.n!==1?'s':''}${r.pend ? ' · ' + r.pend + ' por associar' : ' · todas associadas'}` : 'sem linhas lidas';
}

const _fatExtra = new Set();   // _dbId de faturas antigas carregadas à parte (a lista principal só traz as 500 mais recentes)
async function abrirFaturaPorDbId(dbId){
  let f = FATURAS.find(x => x._dbId === dbId);
  if(!f){ await carregarFaturas(); f = FATURAS.find(x => x._dbId === dbId); }
  if(!f){
    // fatura mais antiga do que as carregadas: vai buscá-la diretamente
    try{
      const { data } = await sb.from('faturas').select('*').eq('id', dbId).maybeSingle();
      if(data){ f = _rowToFat(data); FATURAS.push(f); _fatExtra.add(dbId); }
    } catch(e){ console.warn('abrirFaturaPorDbId:', e); }
  }
  if(!f){ showToast('Fatura não encontrada'); return; }
  try{
    const { data } = await sb.from('faturas').select('status,paga_na_origem,pago_por,pago_em').eq('id', dbId).maybeSingle();
    if(data) Object.assign(f, { status: data.status || f.status, pagaNaOrigem: !!data.paga_na_origem, pagoPor: data.pago_por || '', pagoEm: data.pago_em || '' });
  } catch(e){ /* sem rede: usa o que já tinha */ }
  editarFatura(f.id);
}

// ── Fatura paga antes da aprovação do diretor ─────────────────────────────
// A Tesouraria paga uma fatura que ainda está «Aguarda diretor»: continua nas Faturas por aprovar com a nota
// «Já paga» e, quando o diretor aprova, chega à Tesouraria já como paga (servidor: fn_marcar_paga_por_aprovar).
let _podePagarP = null;
function podePagarFaturas(){
  if(!_podePagarP) _podePagarP = sb.rpc('fn_pode_propor').then(({ data }) => data === true).catch(() => false);
  return _podePagarP;
}
const _nomeU = k => S.USERS?.[k]?.nome || k || '';
const _dataHora = iso => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleDateString('pt-PT') + ' às ' + d.toLocaleTimeString('pt-PT', { hour:'2-digit', minute:'2-digit' }); };
function notaPagaPorAprovar(f){
  if(!f?.pagaNaOrigem) return '';
  return 'Já paga' + (f.pagoEm ? ' a ' + _dataHora(f.pagoEm) : '') + (f.pagoPor ? ' por ' + _nomeU(f.pagoPor) : '');
}
// dbId da fatura; paga=true marca, false desfaz. Avisa o(s) diretor(es) da obra. Devolve true se mudou.
async function marcarPagaPorAprovar(dbId, paga, info = {}){
  const { data, error } = await sb.rpc('fn_marcar_paga_por_aprovar', { p_ids: [dbId], p_paga: !!paga });
  if(error){ showToast('Não foi possível guardar: ' + (error.message || error)); return false; }
  if(!data){ showToast(paga ? 'Esta fatura já não está à espera do diretor (ou já estava marcada como paga)' : 'Esta fatura já não tinha a marca de paga'); return false; }
  const f = FATURAS.find(x => x._dbId === dbId);
  const agora = new Date().toISOString();
  if(f) Object.assign(f, paga ? { pagaNaOrigem: true, pagoPor: S.currentUser?.key || '', pagoEm: agora } : { pagaNaOrigem: false, pagoPor: '', pagoEm: '' });
  const forn = info.fornecedor ?? f?.fornecedor ?? '', total = info.total ?? f?.total, cc = info.centroCusto ?? f?.centroCusto ?? '';
  showToast(paga ? 'Fatura marcada como paga — continua à espera da aprovação do diretor' : 'Marca de paga retirada');
  if(paga){
    const msg = `Fatura já paga (continua por aprovar): ${forn}${total ? ' · ' + total + '€' : ''} (${cc})`;
    R.emitEvent?.({ acao: msg, seccao:'faturas-aprovar', obra: cc });
    const obra = S.OBRAS.find(o => o.nome === cc);
    const dest = [...new Set([obra?.diretor_id, ...(obra?.diretores_extra || []), ..._aprovadoresFat].filter(u => u && u !== S.currentUser?.key))];
    if(dest.length){
      try{ await sb.from('notificacoes').insert(dest.map(destinatario => ({ actor: S.currentUser?.key || null, actor_nome: S.currentUser?.nome || 'Sistema', acao: msg, seccao:'faturas-aprovar', destinatario }))); }
      catch(e){ console.warn('Notif diretor (paga):', e); }
    }
  }
  if(f && parseInt(document.getElementById('mf-id')?.value, 10) === f.id) mostrarPagaFatura(f);
  renderFaturas();
  _refrescarTesouraria();
  return true;
}
// Nota (e botão) no detalhe da fatura
async function mostrarPagaFatura(f){
  const bar = document.getElementById('mf-aprovacao-bar'); if(!bar) return;
  let box = document.getElementById('mf-paga-box');
  if(!box){ box = document.createElement('div'); box.id = 'mf-paga-box'; bar.parentNode.insertBefore(box, bar); }
  box.dataset.for = String(f.id);
  const porAprovar = f.status === 'aguarda_diretor';
  const pode = porAprovar && await podePagarFaturas();
  if(box.dataset.for !== String(f.id)) return;   // entretanto abriu outra fatura
  if(!porAprovar || (!f.pagaNaOrigem && !pode)){ box.style.cssText = 'display:none'; box.innerHTML = ''; return; }
  const btn = (txt, acao, pri) => `<button type="button" data-mf-paga="${acao}" style="height:36px;padding:0 16px;border-radius:99px;font-size:13.5px;font-weight:600;cursor:pointer;${pri ? 'background:#173f9f;color:#fff;border:0' : 'background:#fff;color:#173f9f;border:1.5px solid #173f9f'}">${txt}</button>`;
  if(f.pagaNaOrigem){
    box.style.cssText = 'margin-top:14px;padding:14px 16px;background:#f0fdf4;border:1.5px solid #bbf7d0;border-radius:14px;color:#166534;font-size:13.5px;display:flex;gap:12px;align-items:center;flex-wrap:wrap';
    box.innerHTML = `<div style="flex:1;min-width:220px"><b>${_fEsc(notaPagaPorAprovar(f))}</b><div style="margin-top:2px;color:#3f6b4e">Continua à espera da aprovação do diretor de obra; depois de aprovada passa para a Tesouraria já como paga.</div></div>${pode ? btn('Desfazer', 'desfazer', false) : ''}`;
  } else {
    box.style.cssText = 'margin-top:14px;padding:14px 16px;background:#f6f8fc;border:1.5px solid #dde2ea;border-radius:14px;color:#5d6678;font-size:13.5px;display:flex;gap:12px;align-items:center;flex-wrap:wrap';
    box.innerHTML = `<div style="flex:1;min-width:220px">Teve de pagar esta fatura antes de o diretor a aprovar? Marque-a como paga: fica aqui à espera da aprovação, com a nota de que já foi paga.</div>${btn('Marcar como paga', 'marcar', true)}`;
  }
  box.onclick = async e => {
    const b = e.target.closest('[data-mf-paga]'); if(!b) return;
    const paga = b.dataset.mfPaga === 'marcar';
    if(paga && !confirm(`Marcar a fatura ${f.numero || ''} de ${f.fornecedor || 'fornecedor'}${f.total ? ' (' + f.total + '€)' : ''} como paga?\n\nContinua nas Faturas por aprovar até o diretor de obra a aprovar.`)) return;
    if(!paga && !confirm('Retirar a marca de paga desta fatura?')) return;
    b.disabled = true;
    await marcarPagaPorAprovar(f._dbId, paga);
    b.disabled = false;
  };
}
const _refrescarTesouraria = () => {
  if(document.getElementById('sec-tesouraria')?.classList.contains('active')) R.renderTesouraria?.();
  if(document.getElementById('sec-faturas-aprovar')?.classList.contains('active')) R.renderFaturasAprovar?.();
};

async function sbSaveFatura(f){
  try{
    const row = _fatToRow(f);
    if(f._dbId){
      // Atualizar registo existente
      const { error } = await sb.from('faturas').update(row).eq('id', f._dbId);
      if(error) throw error;
    } else {
      // Inserir novo
      const { data, error } = await sb.from('faturas').insert(row).select('id').single();
      if(error) throw error;
      f._dbId = data.id;
    }
    return true;
  } catch(e){
    console.warn('Erro ao guardar fatura:', e);
    if(_ehDuplicada(e)){
      f._dup = true;
      if(!f._dbId){ const i = FATURAS.indexOf(f); if(i >= 0) FATURAS.splice(i, 1); }   // não fica na lista uma fatura que o servidor recusou
      showToast(`Fatura ${f.numero||''} de ${f.fornecedor||'fornecedor'} já existe no portal — não foi gravada`);
    }
    return false;
  }
}

async function sbDeleteFatura(dbId){
  if(!dbId) return;
  try{
    const { data, error } = await sb.from('faturas').delete().eq('id', dbId).select('id');
    if(error) throw error;
    return (data||[]).length > 0;   // false = o servidor não apagou nada (sem permissão)
  } catch(e){ console.warn('Erro ao apagar fatura:', e); return false; }
}

// Apaga da Dropbox o ficheiro de uma fatura apagada no portal (e a cópia do original, se foi carimbada)
async function apagarFicheiroDropbox(f){
  const path = f?.dropboxPath;
  if(!path) return;
  const caminhos = [path];
  const nome = path.split('/').pop();
  if(/\.pdf$/i.test(nome)) caminhos.push(`${_pastaAprovadas()}/Originais/${nome}`);
  for(const c of caminhos){
    try{ await dropboxDeleteTeam(c); }
    catch(e){ if(!/not_found/.test(String(e.message))) console.warn('Dropbox: não foi possível apagar', c, e); }
  }
  _docCache.delete(path);
}

function matchValor(texto, patterns){
  for(const p of patterns){
    const m = texto.match(p);
    if(m && m[1]) return m[1];
  }
  return null;
}
function parseEuro(s){
  if(s==null) return null;
  s = String(s).replace(/[€EUR\s]/gi,'').trim();
  if(!s) return null;
  // formatos: 1.234,56 (PT) | 1,234.56 (EN) | 1234,56 | 1234.56
  if(s.includes('.') && s.includes(',')){
    if(s.lastIndexOf(',') > s.lastIndexOf('.')) s = s.replace(/\./g,'').replace(',','.');
    else s = s.replace(/,/g,'');
  } else if(s.includes(',')){
    s = s.replace(',','.');
  }
  const n = parseFloat(s);
  if(isNaN(n)) return null;
  return Math.round(n*100)/100;
}
function parseData(s){
  if(!s) return '';
  s = s.trim();
  // ISO direto
  if(/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  // YYYY.MM.DD ou YYYY/MM/DD ou YYYY-MM-DD (ano primeiro)
  const mYMD = s.match(/^(\d{4})[\/\-\.](\d{1,2})[\/\-\.](\d{1,2})$/);
  if(mYMD){
    const [,y,mo,d] = mYMD;
    return `${y}-${mo.padStart(2,'0')}-${d.padStart(2,'0')}`;
  }
  // DD/MM/YYYY ou DD-MM-YYYY ou DD.MM.YYYY (dia primeiro)
  const m = s.match(/^(\d{1,2})[\/\-\.](\d{1,2})[\/\-\.](\d{2,4})$/);
  if(!m) return '';
  let [,d,mo,y] = m;
  if(y.length===2) y = (parseInt(y,10)>50?'19':'20')+y;
  return `${y}-${mo.padStart(2,'0')}-${d.padStart(2,'0')}`;
}
function countCamposDetetados(f){
  return [f.fornecedor, f.nif, f.total, f.iva, f.data].filter(v=>v!=null && v!=='').length;
}

function renderQueue(){
  const wrap = document.getElementById('fat-queue');
  if(!wrap) return;
  if(FAT_QUEUE.length===0){ wrap.innerHTML=''; return; }
  wrap.innerHTML = FAT_QUEUE.map(q=>{
    const iconCls = q.status==='processing'?'processing':(q.status==='done'?'done':(q.status==='error'?'error':''));
    const icon = q.status==='done'
      ? '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/></svg>'
      : q.status==='error'
        ? '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/></svg>'
        : '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M14 2H6c-1.1 0-1.99.9-1.99 2L4 20c0 1.1.89 2 1.99 2H18c1.1 0 2-.9 2-2V8l-6-6zm-1 7V3.5L18.5 9H13z"/></svg>';
    const meta = q.status==='processing' ? `A ler com OCR/IA… ${q.progress}%`
              : q.status==='done' ? 'Concluído — dados extraídos'
              : q.status==='error' ? (q.error||'Erro')
              : 'Em fila';
    const sizeKB = (q.size/1024).toFixed(0);
    return `<div class="fat-queue-item">
      <div class="fat-queue-icon ${iconCls}">${icon}</div>
      <div class="fat-queue-info">
        <div class="fat-queue-name">${q.name} <span style="color:var(--gray-400);font-weight:400">· ${sizeKB} KB</span></div>
        <div class="fat-queue-meta">${meta}</div>
        ${q.status==='processing'?`<div class="fat-queue-progress"><div class="fat-queue-bar" style="width:${q.progress}%"></div></div>`:''}
      </div>
    </div>`;
  }).join('');
}

// ═══════════════════════════════════════
//  DRAG & DROP
// ═══════════════════════════════════════
function setupFatDropzone(){
  const dz = document.getElementById('fat-drop');
  if(!dz || dz._wired) return;
  ['dragenter','dragover'].forEach(ev=>dz.addEventListener(ev,e=>{e.preventDefault();e.stopPropagation();dz.classList.add('dragging');}));
  ['dragleave','drop'].forEach(ev=>dz.addEventListener(ev,e=>{e.preventDefault();e.stopPropagation();dz.classList.remove('dragging');}));
  dz.addEventListener('drop', e=>{
    const files = e.dataTransfer?.files;
    if(files && files.length) handleFatFiles(files);
  });
  dz._wired = true;
}

// ═══════════════════════════════════════
//  RENDER TABELA + KPIs
// ═══════════════════════════════════════
function filtraFaturas(){
  const q = (document.getElementById('fat-f-search')?.value||'').trim().toLowerCase();
  const st = document.getElementById('fat-f-status')?.value||'';
  const de = document.getElementById('fat-f-de')?.value||'';
  const ate = document.getElementById('fat-f-ate')?.value||'';
  return FATURAS.filter(f=>{
    if(_FAT_LAN.includes(f.status)) return false; // aprovadas/lançadas seguem para a Tesouraria
    if(q && !(`${f.fornecedor} ${f.nif}`.toLowerCase().includes(q))) return false;
    if(st && f.status!==st) return false;
    if(de && f.data<de) return false;
    if(ate && f.data>ate) return false;
    return true;
  }).sort((a,b)=> (b.data||'').localeCompare(a.data||''));
}
function limparFatFiltros(){
  ['fat-f-search','fat-f-status','fat-f-de','fat-f-ate'].forEach(id=>{const el=document.getElementById(id);if(el)el.value='';});
  renderFaturas();
}
function renderFaturas(){
  const tb = document.getElementById('fat-tbody');
  if(!tb) return;
  const lista = filtraFaturas();
  if(lista.length===0){
    _fatRenderDesk(lista);
    tb.innerHTML = `<tr><td colspan="10"><div class="fat-empty">
      <svg viewBox="0 0 24 24" fill="currentColor"><path d="M14 2H6c-1.1 0-1.99.9-1.99 2L4 20c0 1.1.89 2 1.99 2H18c1.1 0 2-.9 2-2V8l-6-6zm-1 7V3.5L18.5 9H13z"/></svg>
      <div>Sem faturas. Faça upload do primeiro documento acima.</div>
    </div></td></tr>`;
    atualizaKPIs(); return;
  }
  _fatRenderDesk(lista);
  tb.innerHTML = lista.map(f=>{
    const warn = f._flags && f._flags.length>0;
    const rowCls = warn ? 'fat-row-warn' : '';
    const nifOk = validaNIF(f.nif);
    const nifHTML = nifOk ? f.nif : `<span style="color:var(--red)">${f.nif||'—'}</span>`;
    const totaisOK = coerenciaTotais(f.base,f.iva,f.total);
    const totalHTML = totaisOK ? eur(f.total) : `<span style="color:var(--yellow);" title="Base + IVA não corresponde ao total">${eur(f.total)} ⚠</span>`;
    return `<tr class="${rowCls}">
      <td>${f.data?fmtPT(f.data):'—'}</td>
      <td><strong>${f.fornecedor||'—'}</strong>${f.ficheiro?`<div style="font-size:11px;color:var(--gray-400);margin-top:1px">${f.ficheiro}</div>`:''}</td>
      <td class="fat-nif">${nifHTML}</td>
      <td class="fat-amount">${eur(f.base)}</td>
      <td class="fat-amount">${eur(f.iva)}</td>
      <td class="fat-amount">${totalHTML}</td>
      <td>${f.dataPag?fmtPT(f.dataPag):'<span style="color:var(--gray-400)">—</span>'}</td>
      <td>${statusBadge(f.status)}</td>
      <td>${confBadge(f.confianca||0)}</td>
      <td><button class="btn btn-secondary btn-sm" onclick="editarFatura(${f.id})">Editar</button></td>
    </tr>`;
  }).join('');
  atualizaKPIs();
}


// ═══════════════════════════════════════
//  PORTAL EM COMPUTADOR — dados da fatura ao lado do documento + tabela em chips
// ═══════════════════════════════════════
const _fatDesk = () => document.body.classList.contains('device-desktop') && !document.body.classList.contains('enc-mode');
let _fatSel = null, _fatChip = 'todas', _fatNPrev = 0;
const _FAT_PD = ['extraida','rever','pendente_aprovacao'], _FAT_LAN = ['validada','paga','aprovada','aguarda_diretor'];
const _fEsc = t => String(t==null?'':t).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function _fatPill(s, f){
  if(s === 'aguarda_diretor' && f?.pagaNaOrigem) return `<span class="dd-pill info">Aguarda diretor</span> <span class="dd-pill ok" title="${_fEsc(notaPagaPorAprovar(f))}">Já paga</span>`;
  const m = {extraida:['Por validar','warn'],rever:['A rever','warn'],pendente_aprovacao:['Pendente','warn'],aguarda_diretor:['Aguarda diretor','info'],validada:['Lançada','ok'],aprovada:['Aprovada','ok'],paga:['Paga','mute'],rejeitada:['Rejeitada','bad']}[s] || ['—','mute'];
  return `<span class="dd-pill ${m[1]}">${m[0]}</span>`;
}
function _fatRenderDesk(lista){
  const box = document.getElementById('fat-tbl-d'), chips = document.getElementById('fat-chips-d'), form = document.getElementById('fat-form-card');
  if(!box || !_fatDesk()){ if(box) box.innerHTML=''; return; }
  const n = g => g==='todas' ? lista.length : lista.filter(f=>(g==='pd'?_FAT_PD:_FAT_LAN).includes(f.status)).length;
  if(chips) chips.innerHTML = [['todas','Todas'],['pd','Por validar']].map(([k,l])=>`<button type="button" class="d-chip-f${_fatChip===k?' on':''}" data-fchip="${k}">${l}<b>${n(k)}</b></button>`).join('');
  const vis = lista.filter(f=> _fatChip==='todas' || (_fatChip==='pd'?_FAT_PD:_FAT_LAN).includes(f.status));
  // seleciona a fatura mais recente quando entra uma nova (ou se a selecionada desapareceu)
  if(FATURAS.length > _fatNPrev){ const novo = [...FATURAS].sort((a,b)=>b.id-a.id)[0]; if(novo) _fatSel = novo.id; }
  _fatNPrev = FATURAS.length;
  if(!lista.some(f=>f.id===_fatSel)) _fatSel = (lista[0]||{}).id ?? null;
  box.innerHTML = vis.length ? `<div class="tbl-wrap"><table class="cmp-t fat-t"><thead><tr><th>Documento</th><th>Fornecedor</th><th>Obra</th><th>Data</th><th class="r">Valor</th><th>Estado</th><th></th></tr></thead><tbody>${vis.map(f=>{
      const m = String(f.centroCusto||'').match(/^(O\d+)/);
      return `<tr class="${f.id===_fatSel?'sel':''}" data-fsel="${f.id}"><td><b>${_fEsc(f.numero||f.ficheiro||'—')}</b></td><td>${_fEsc(f.fornecedor||'—')}</td><td>${m?`<span class="d-cod">${m[1]}</span>`:'<span class="mut">—</span>'}</td><td>${f.data?fmtPT(f.data):'—'}</td><td class="r"><b>${eur(f.total)}</b></td><td>${_fatPill(f.status, f)}${_semFicheiro.has(f._dbId)?' <span class="dd-pill bad" title="O ficheiro desta fatura já não existe na Dropbox">Sem ficheiro</span>':''}</td><td class="cmp-t-act"><button type="button" class="btn btn-secondary btn-sm" data-fdet="${f.id}">Detalhe</button></td></tr>`;
    }).join('')}</tbody></table></div>` : '<div class="d-empty" style="border:0">Sem faturas para mostrar. Carregue o primeiro documento acima.</div>';
  if(!form) return;
  const f = FATURAS.find(x=>x.id===_fatSel);
  if(!f){ form.innerHTML = `<div class="fat-ch"><span class="fat-ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M9 13h6M9 17h6"/></svg></span><div><b>Dados da fatura</b><small>Carregue um documento para ver os dados lidos</small></div></div><div class="d-empty" style="border:0;margin:0 20px 20px">Ainda sem faturas.</div>`; return; }
  const auto = (f.confianca||0) >= 0.75;
  const campo = (id,l,v,t='text',extra='') => `<div class="field${extra}"><label>${l}</label><input type="${t}" id="fd-${id}" value="${_fEsc(v==null?'':v)}"${t==='number'?' step="0.01"':''}/></div>`;
  form.innerHTML = `<div class="fat-ch"><span class="fat-ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M9 13h6M9 17h6"/></svg></span><div><b>Dados da fatura</b><small>Lidos automaticamente · confirme antes de lançar</small></div><span class="dd-pill ${auto?'ok':'warn'} fat-auto">${auto?'Leitura automática':'A rever'}</span></div>
    <div class="fat-fg">${campo('forn','Fornecedor',f.fornecedor)}${campo('num','Nº do documento',f.numero)}${campo('data','Data',f.data,'date')}${campo('nif','NIF',f.nif)}${campo('base','Valor s/ IVA',f.base,'number')}${campo('iva','IVA',f.iva,'number')}${campo('total','Total',f.total,'number')}
      <div class="field"><label>Obra / centro de custo</label><input type="text" value="${_fEsc(f.centroCusto||'—')}" readonly/></div>
      ${_quemAprovou(f) ? `<div class="field"><label>Aprovação</label><input type="text" value="${_fEsc(_quemAprovou(f).replace(/^Aprovada por /,''))}" readonly/></div>` : ''}</div>
    <div class="fat-fb"><button type="button" class="btn btn-secondary" data-fsave="draft">Guardar rascunho</button><button type="button" class="btn btn-primary" data-fsave="launch"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width:17px;height:17px"><path d="m5 12 5 5L20 7"/></svg>Lançar fatura</button></div>`;
}
function _fatGuardarDesk(lancar){
  const f = FATURAS.find(x=>x.id===_fatSel); if(!f) return;
  const v = id => document.getElementById('fd-'+id)?.value ?? '';
  f.fornecedor = v('forn').trim(); f.numero = v('num').trim(); f.data = v('data'); f.nif = v('nif').trim();
  f.base = parseFloat(v('base')||0); f.iva = parseFloat(v('iva')||0); f.total = parseFloat(v('total')||0);
  if(lancar) f.status = 'validada';
  f._flags = [];
  if(!validaNIF(f.nif)) f._flags.push('invalid_nif');
  if(!coerenciaTotais(f.base,f.iva,f.total)) f._flags.push('totals_mismatch');
  if(f.confianca<0.99) f.confianca = Math.min(0.99,(f.confianca||0.7)+0.15);
  aprenderTemplate(f);
  sbSaveFatura(f);
  renderFaturas();
  showToast(lancar ? 'Fatura lançada ✓' : 'Rascunho guardado');
  R.emitEvent?.({ acao:(lancar?'Fatura lançada: ':'Fatura atualizada: ')+(f.fornecedor||'')+(f.total?' · '+f.total+'€':''), seccao:'faturas', obra:f.centroCusto });
}
document.addEventListener('click', e => {
  if(!_fatDesk()) return;
  const c = e.target.closest('[data-fchip]'); if(c){ _fatChip = c.dataset.fchip; renderFaturas(); return; }
  const d = e.target.closest('[data-fdet]'); if(d){ editarFatura(+d.dataset.fdet); return; }
  const sv = e.target.closest('[data-fsave]'); if(sv){ _fatGuardarDesk(sv.dataset.fsave==='launch'); return; }
  const r = e.target.closest('tr[data-fsel]'); if(r){ _fatSel = +r.dataset.fsel; renderFaturas(); editarFatura(_fatSel); }
});

function atualizaKPIs(){
  const hoje = new Date();
  const mes = hoje.getMonth()+1, ano = hoje.getFullYear();
  const noMes = FATURAS.filter(f=>{
    if(!f.data) return false;
    const [y,m] = f.data.split('-').map(Number);
    return y===ano && m===mes;
  });
  const sum = (arr,k)=>arr.reduce((s,f)=>s+(Number(f[k])||0),0);
  const elc=document.getElementById('kpi-fat-count'); if(elc) elc.textContent = noMes.length;
  const elcs=document.getElementById('kpi-fat-count-sub'); if(elcs) elcs.textContent = `Total na BD: ${FATURAS.length}`;
  const eln=document.getElementById('kpi-fat-net'); if(eln) eln.textContent = eur(sum(noMes,'base'));
  const eli=document.getElementById('kpi-fat-iva'); if(eli) eli.textContent = eur(sum(noMes,'iva'));
  const aRever = FATURAS.filter(f=>f.status==='rever' || (f._flags&&f._flags.length>0)).length;
  const elr=document.getElementById('kpi-fat-rev'); if(elr) elr.textContent = aRever;
  const nb = document.getElementById('nb-fat'); if(nb) nb.textContent = aRever;
}

// ═══════════════════════════════════════
//  MODAL EDITAR
// ═══════════════════════════════════════
// "Aprovada por Nome · 12/10/2026 às 14:35" (vazio se ainda não foi aprovada)
function _quemAprovou(f){
  if(!f.aprovadoPor || !['aprovada','paga'].includes(f.status)) return '';
  const nome = S.USERS?.[f.aprovadoPor]?.nome || f.aprovadoPor;
  let quando = '';
  if(f.aprovadoEm){
    const d = new Date(f.aprovadoEm);
    if(!isNaN(d)) quando = ' · ' + d.toLocaleDateString('pt-PT') + ' às ' + d.toLocaleTimeString('pt-PT', { hour:'2-digit', minute:'2-digit' });
  }
  return `Aprovada por ${nome}${quando}`;
}

function editarFatura(id){
  const f = FATURAS.find(x=>x.id===id); if(!f) return;
  _editFatId = id;
  document.getElementById('mf-id').value = id;
  document.getElementById('mf-forn').value = f.fornecedor||'';
  document.getElementById('mf-nif').value = f.nif||'';
  const elNum = document.getElementById('mf-num'); if(elNum) elNum.value = f.numero||'';
  document.getElementById('mf-data').value = f.data||'';
  document.getElementById('mf-base').value = f.base??'';
  document.getElementById('mf-iva').value = f.iva??'';
  document.getElementById('mf-total').value = f.total??'';
  document.getElementById('mf-pago').value = f.dataPag||'';
  { const t = document.getElementById('mf-tipo-pag'); if(t) t.value = f.tipoPagamento || 'pagamento'; }
  document.getElementById('mf-status').value = f.status||'extraida';
  document.getElementById('mf-notas').value = f.notas||'';
  const elRaw = document.getElementById('mf-rawtext');
  if(elRaw) elRaw.textContent = f._rawText || '(sem texto extraído)';
  const elSub = document.getElementById('mf-sub');
  if(elSub) elSub.textContent = f._fonte==='memoria'
    ? `Fornecedor reconhecido — preenchido da memória (${f._exemplos||0} ${f._exemplos===1?'fatura':'faturas'}). Corrija se necessário; o sistema reaprende.`
    : 'Fornecedor novo — confirme os campos. Ao guardar, o sistema aprende para as próximas faturas deste fornecedor.';

  // Centro de custo
  const elCC = document.getElementById('mf-centro-custo');
  if(elCC) elCC.textContent = f.centroCusto || '—';

  // Quem aprovou e quando
  const elAp = document.getElementById('mf-aprov-info');
  if(elAp){
    const q = _quemAprovou(f);
    elAp.style.display = q ? 'flex' : 'none';
    const t = document.getElementById('mf-aprov-txt'); if(t) t.textContent = q;
  }

  // PDF preview
  const previewWrap = document.getElementById('mf-pdf-preview');
  if(previewWrap){
    if(f.ficheiroUrl){
      previewWrap.innerHTML = `<a href="${f.ficheiroUrl}" target="_blank" rel="noopener" class="btn btn-secondary btn-sm" style="display:inline-flex;gap:6px;align-items:center">
        <svg viewBox="0 0 24 24" fill="currentColor" style="width:14px;height:14px"><path d="M14 2H6c-1.1 0-2 .9-2 2v16c0 1.1.9 2 2 2h12c1.1 0 2-.9 2-2V8l-6-6zm-1 7V3.5L18.5 9H13zM8 16h8v2H8v-2zm0-4h8v2H8v-2z"/></svg>
        Ver Fatura (PDF)
      </a>`;
      previewWrap.style.display = 'block';
    } else {
      previewWrap.style.display = 'none';
    }
  }

  mostrarDocumentoFatura(f);

  // Barra de aprovação — 2 etapas:
  //  1) Inserção (financeiro/admin): confirma o centro de custo (sem carimbo) → "Aguarda diretor"
  //  2) Faturas Por Aprovar (diretor da obra/admin): aprova e carimba → Tesouraria
  const aproBar = document.getElementById('mf-aprovacao-bar');
  if(aproBar){
    const etapa1 = ['pendente_aprovacao','extraida','rever'].includes(f.status);
    const etapa2 = f.status === 'aguarda_diretor';
    const role = S.currentUser?.role, uKey = S.currentUser?.key;
    const obraFatura = S.OBRAS.find(o=>o.nome===f.centroCusto);
    const eDiretor = ehAprovadorFaturas(obraFatura);
    const pode1 = etapa1 && (role === 'admin' || role === 'financeiro');
    const pode2 = etapa2 && (role === 'admin' || eDiretor);
    const selCC = document.getElementById('mf-cc-sel');
    if(selCC){
      selCC.innerHTML = '<option value="">— Centro de custo —</option>' + _opcoesCentroCusto(f.centroCusto, o=>o.ativa || o.nome===f.centroCusto);
      selCC.disabled = etapa2 && role !== 'admin';   // o diretor não muda o centro de custo escolhido pelo financeiro
      // Estrutura Central: assim que é escolhida na inserção, a fatura segue logo para lá (sem carregar em "Confirmar")
      selCC.onchange = pode1 ? () => { if(ehEstruturaCentral(selCC.value)) aprovarFatura(); } : null;
    }
    const txt = document.getElementById('mf-apro-txt'), btn = document.getElementById('mf-apro-btn');
    const ecSel = ehEstruturaCentral(selCC?.value);
    if(txt) txt.textContent = etapa2 ? 'Aguarda a aprovação do diretor de obra' : 'Confirme o centro de custo desta fatura';
    if(btn) btn.lastChild.textContent = ecSel ? ' Enviar para a Estrutura Central' : etapa2 ? ' Aprovar e carimbar' : ' Confirmar centro de custo';
    aproBar.style.display = (pode1 || pode2) ? 'flex' : 'none';
  }

  mostrarGuiasFatura(f);
  mostrarPagaFatura(f);
  atualizaArtigosModal(f);
  validaCamposModal();
  document.getElementById('modal-fat').classList.add('open');
  ['mf-nif','mf-base','mf-iva','mf-total'].forEach(id=>{
    const el=document.getElementById(id);
    if(el && !el._wired){ el.addEventListener('input', validaCamposModal); el._wired=true; }
  });
}
// Quadro das guias de remessa no detalhe da fatura (suspensa / conferida / guias referidas)
function mostrarGuiasFatura(f){
  const bar = document.getElementById('mf-aprovacao-bar'); if(!bar) return;
  let box = document.getElementById('mf-guia-box');
  if(!box){ box = document.createElement('div'); box.id = 'mf-guia-box'; bar.parentNode.insertBefore(box, bar); }
  const refs = (f.guiasRef||[]).join(', ');
  if(f.guiaEstado === 'suspensa'){
    const div = (f.guiaResumo?.divergencias||[]).map(d => d.tipo==='qtd'
      ? `<li><b>${_fEsc(d.desc)}</b>: fatura ${d.fatura} · guia ${d.guia}</li>`
      : d.tipo==='so_fatura' ? `<li><b>${_fEsc(d.desc)}</b>: faturado (${d.fatura}) e não vem na guia</li>` : `<li><b>${_fEsc(d.desc)}</b>: na guia (${d.guia}) e não está na fatura</li>`).join('');
    box.style.cssText = 'margin-top:14px;padding:14px 16px;background:#fef3f2;border:1.5px solid #fda29b;border-radius:14px;color:#b42318;font-size:13.5px';
    box.innerHTML = `<b>Fatura suspensa — as guias de remessa não coincidem</b>${div ? `<ul style="margin:8px 0 0 18px;padding:0">${div}</ul>` : ''}`;
  } else if(f.guiaEstado === 'ok'){
    box.style.cssText = 'margin-top:14px;padding:12px 16px;background:#f0fdf4;border:1.5px solid #bbf7d0;border-radius:14px;color:#166534;font-size:13.5px';
    box.innerHTML = `<b>Guias de remessa conferidas ✓</b>${refs ? ` · ${_fEsc(refs)}` : ''}`;
  } else if(refs){
    box.style.cssText = 'margin-top:14px;padding:12px 16px;background:#f6f8fc;border:1.5px solid #dde2ea;border-radius:14px;color:#5d6678;font-size:13.5px';
    box.innerHTML = `Guias referidas na fatura: <b>${_fEsc(refs)}</b> · ainda por receber/conferir`;
  } else { box.style.cssText = 'display:none'; box.innerHTML = ''; }
  // Conferência ao vivo das quantidades (percentagem do valor da fatura coberto pelas guias casadas)
  if(f.guiaEstado === 'suspensa' || !f._dbId || !(refs || f.linhas?.length)) return;
  conferenciaGuiasFatura(f).then(c => {
    if(!c || c.pct == null || !(c.refs || c.guias)) return;
    if(String(document.getElementById('mf-id')?.value) !== String(f.id)) return;   // entretanto abriu outra fatura
    const ok = c.estado === 'ok', mau = c.estado === 'divergente';
    const cor = ok ? '#166534' : mau ? '#b42318' : '#a35a08';
    box.style.cssText = `margin-top:14px;padding:14px 16px;background:${ok ? '#f0fdf4' : mau ? '#fef3f2' : '#fff7e6'};border:1.5px solid ${ok ? '#bbf7d0' : mau ? '#fda29b' : '#f5d38b'};border-radius:14px;color:${cor};font-size:13.5px`;
    const barra = `<div style="display:flex;align-items:center;gap:10px;margin-top:8px"><div style="flex:1;height:8px;border-radius:99px;background:rgba(0,0,0,.08);overflow:hidden"><div style="height:100%;width:${c.pct}%;background:${cor};border-radius:99px"></div></div><b>${c.pct}%</b></div>`;
    const det = mau ? `<ul style="margin:8px 0 0 18px;padding:0">${c.div.map(d => d.tipo==='qtd' ? `<li><b>${_fEsc(d.desc)}</b>: fatura ${d.fatura} · guias ${d.guia}</li>` : d.tipo==='so_fatura' ? `<li><b>${_fEsc(d.desc)}</b>: faturado (${d.fatura}) e não vem nas guias</li>` : `<li><b>${_fEsc(d.desc)}</b>: nas guias (${d.guia}) e não está na fatura</li>`).join('')}</ul>` : '';
    box.innerHTML = ok
      ? `<b>Guias de remessa conferidas ✓</b> · ${c.guias} guia${c.guias === 1 ? '' : 's'}${barra}`
      : `<b>Guias de remessa: ${c.pct}% da fatura conferido</b> — ${_fEsc(c.resumo)}${barra}${det}`;
    f._conf = c;
  });
}
async function conferenciaGuiasFatura(f){
  try{ return await conferenciaFatura(f._dbId, f.linhas, f.guiasRef); }catch(e){ console.warn('Guias (conferência):', e); return null; }
}
function abrirDocumentoNovaJanela(url){
  const w = Math.min(1000, screen.availWidth - 80), h = Math.min(900, screen.availHeight - 80);
  const win = window.open(url, '_blank', `popup=yes,width=${w},height=${h},left=60,top=40`);
  if(!win) showToast('O navegador bloqueou a janela nova — permita pop-ups para este site');
}

// Pré-visualização do documento original (PDF/imagem) no detalhe da fatura
const _docCache = new Map();
async function mostrarDocumentoFatura(f){
  const box = document.getElementById('mf-doc'); if(!box) return;
  box.dataset.for = String(f.id);
  if(!f.dropboxPath){
    box.style.display = f.ficheiroUrl ? 'block' : 'none';
    box.innerHTML = f.ficheiroUrl ? `<a class="btn btn-secondary btn-sm" href="${_fEsc(f.ficheiroUrl)}" target="_blank" rel="noopener">Abrir fatura</a>` : '';
    return;
  }
  box.style.display = 'block';
  if(!dropboxIsConnected()){
    box.innerHTML = '<div class="mf-doc-msg">A Dropbox não está ligada neste navegador — não é possível mostrar o ficheiro. <button type="button" class="btn btn-secondary btn-sm" onclick="dropboxLogin()" style="margin-left:8px">Ligar Dropbox</button></div>';
    return;
  }
  box.innerHTML = '<div class="mf-doc-msg">A carregar a fatura…</div>';
  try{
    let doc = _docCache.get(f.dropboxPath);
    if(!doc){
      const blob0 = await dropboxDownload(f.dropboxPath);
      const isPdf0 = /\.pdf$/i.test(f.dropboxPath);
      const blob = new Blob([blob0], { type: isPdf0 ? 'application/pdf' : (blob0.type || 'image/jpeg') });
      doc = { blob, url: URL.createObjectURL(blob), isPdf: isPdf0 };
      _docCache.set(f.dropboxPath, doc);
    }
    if(box.dataset.for !== String(f.id)) return; // o utilizador já abriu outra fatura
    // Páginas desenhadas no portal (em vez de um visualizador embebido), para o duplo clique funcionar
    const view = document.createElement('div');
    view.className = 'mf-doc-view';
    view.title = 'Duplo clique para abrir numa janela nova';
    if(doc.isPdf){
      const pdfjsLib = await getPdfjs();
      const pdf = await pdfjsLib.getDocument({ data: await doc.blob.arrayBuffer() }).promise;
      for(let p=1; p<=pdf.numPages; p++){
        const page = await pdf.getPage(p);
        const vp = page.getViewport({ scale: 1.6 });
        const canvas = document.createElement('canvas');
        canvas.width = vp.width; canvas.height = vp.height;
        await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
        view.appendChild(canvas);
        if(box.dataset.for !== String(f.id)) return;
      }
    } else {
      const img = document.createElement('img'); img.src = doc.url; img.alt = 'Fatura'; view.appendChild(img);
    }
    view.addEventListener('dblclick', () => abrirDocumentoNovaJanela(doc.url));
    box.innerHTML = '';
    box.appendChild(view);
    const lnk = document.createElement('a');
    lnk.className = 'mf-doc-open'; lnk.href = '#';
    lnk.innerHTML = 'Abrir numa janela nova ↗ <span style="font-weight:500;opacity:.7">(ou duplo clique na fatura)</span>';
    lnk.addEventListener('click', ev => { ev.preventDefault(); abrirDocumentoNovaJanela(doc.url); });
    box.appendChild(lnk);
  } catch(e){
    console.warn('Pré-visualização falhou:', e);
    if(/dynamically imported module|Importing a module script failed/i.test(String(e?.message||e)) && window.plandeseVersaoAntiga?.()) return;
    box.innerHTML = '<div class="mf-doc-msg">Não foi possível carregar o ficheiro da Dropbox.</div>'
      + (f.ficheiroUrl ? `<a class="mf-doc-open" href="${_fEsc(f.ficheiroUrl)}" target="_blank" rel="noopener">Abrir pelo link ↗</a>` : '');
  }
}

function validaCamposModal(){
  const nif = document.getElementById('mf-nif').value;
  const base = parseFloat(document.getElementById('mf-base').value||0);
  const iva  = parseFloat(document.getElementById('mf-iva').value||0);
  const total= parseFloat(document.getElementById('mf-total').value||0);
  document.getElementById('mf-nif-warn').innerHTML = (nif && !validaNIF(nif))
    ? `<span class="fat-warn-pill"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/></svg>NIF inválido</span>` : '';
  document.getElementById('mf-iva-warn').innerHTML = (!coerenciaTotais(base,iva,total))
    ? `<span class="fat-warn-pill"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/></svg>Base+IVA ≠ Total</span>` : '';
}
function saveFatura(){
  const id = parseInt(document.getElementById('mf-id').value,10);
  const f = FATURAS.find(x=>x.id===id); if(!f) return;
  f.fornecedor = document.getElementById('mf-forn').value.trim();
  f.nif = document.getElementById('mf-nif').value.trim();
  const elNum2 = document.getElementById('mf-num'); if(elNum2) f.numero = elNum2.value.trim();
  f.data = document.getElementById('mf-data').value;
  f.base = parseFloat(document.getElementById('mf-base').value||0);
  f.iva  = parseFloat(document.getElementById('mf-iva').value||0);
  f.total= parseFloat(document.getElementById('mf-total').value||0);
  f.dataPag = document.getElementById('mf-pago').value;
  f.tipoPagamento = document.getElementById('mf-tipo-pag')?.value || 'pagamento';
  f.status = document.getElementById('mf-status').value;
  f.notas  = document.getElementById('mf-notas').value;
  // Re-avalia flags
  f._flags = [];
  if(!validaNIF(f.nif)) f._flags.push('invalid_nif');
  if(!coerenciaTotais(f.base,f.iva,f.total)) f._flags.push('totals_mismatch');
  // Edição manual aumenta confiança
  if(f.confianca<0.99) f.confianca = Math.min(0.99, (f.confianca||0.7)+0.15);
  // Aprende com a confirmação do utilizador — memória do fornecedor por NIF
  aprenderTemplate(f);
  sbSaveFatura(f);
  closeModal('modal-fat');
  renderFaturas();
  setTimeout(_refrescarTesouraria, 600);
  flashAlert('fat-alert');
  showToast(validaNIF(f.nif) ? 'Fatura atualizada — memória do fornecedor atualizada' : 'Fatura atualizada');
  R.emitEvent?.({ acao:'Fatura atualizada: '+(f.fornecedor||'')+(f.total?' · '+f.total+'€':''), seccao:'faturas', obra:f.centroCusto });
}
async function apagarFatura(){
  const id = parseInt(document.getElementById('mf-id').value,10);
  const fat = FATURAS.find(f=>f.id===id);
  if(!fat){ showToast('Fatura não encontrada — feche e volte a abrir a ficha'); return; }
  if(!confirm('Apagar esta fatura?' + (fat?.dropboxPath ? ' — o ficheiro também será apagado da Dropbox.' : ''))) return;
  if(fat?._dbId && !(await sbDeleteFatura(fat._dbId))){
    showToast('Não foi possível apagar a fatura (sem permissão ou erro de ligação)');
    return;
  }
  FATURAS = FATURAS.filter(f=>f.id!==id);
  closeModal('modal-fat');
  renderFaturas();
  setTimeout(_refrescarTesouraria, 400);
  showToast('Fatura apagada' + (fat?.dropboxPath ? ' (a apagar o ficheiro da Dropbox…)' : ''));
  // A Dropbox é apagada em segundo plano: se falhar ou demorar, não bloqueia nem esconde que a fatura já foi apagada
  if(fat?.dropboxPath){
    try{ await carregarPastasFaturas(); await apagarFicheiroDropbox(fat); }
    catch(e){ console.warn('Dropbox: apagar ficheiro da fatura falhou', e); showToast('Fatura apagada, mas o ficheiro na Dropbox não foi apagado'); }
  }
}

// ═══════════════════════════════════════
//  WORKFLOW DE APROVAÇÃO
// ═══════════════════════════════════════
// Pastas da Dropbox (caminhos do espaço de equipa), partilhadas por todos os utilizadores (tabela app_config)
const FAT_PASTA_PENDENTES = '/David Mósca/11_DCOMPRAS/1.FATURAS APROVADAS_POR APROVAR/00 - PORTAL PLANDESE/1-Por aprovar';
const FAT_PASTAS_KEY = 'fatura_pastas';
let _pastas = null;   // { pendentes, aprovadas } vindo do servidor
// Aceita também caminhos colados do Windows ("C:\...\Plandese Dropbox\David Mósca\...") e converte-os
// para o caminho relativo à raiz da Dropbox ("/David Mósca/...").
const _lim = v => {
  let s = String(v||'').trim().replace(/^["'“”]+|["'“”]+$/g,'').trim();
  s = s.replace(/\\/g,'/');
  const m = s.match(/Plandese Dropbox\/(.*)$/i);
  if(m) s = m[1];
  else s = s.replace(/^[A-Za-z]:\/.*?\/Dropbox\//i,'');
  s = s.replace(/\/+$/,'');
  return s && !s.startsWith('/') ? '/' + s : s;
};
const _pastaPendentes = () => _lim(_pastas?.pendentes || localStorage.getItem('fat_dbx_pendentes') || FAT_PASTA_PENDENTES);
// Nome de pasta seguro para um fornecedor (a Dropbox não aceita \ / : * ? " < > | nem terminar em ponto/espaço)
const _pastaFornecedor = nome => {
  const s = String(nome||'').replace(/[\\\/:*?"<>|]+/g,' ').replace(/\s+/g,' ').trim().replace(/[. ]+$/,'').slice(0,100);
  return s || 'Sem fornecedor';
};
// Pasta do fornecedor, agrupada pelo NIF: reutiliza a pasta de faturas já aprovadas com o mesmo NIF
// (mesmo que o nome do fornecedor venha escrito de outra maneira); senão usa o nome desta fatura
async function _pastaDoFornecedor(f){
  const nif = String(f.nif||'').replace(/\D/g,'');
  if(nif.length === 9){
    try{
      const raiz = _pastaAprovadas();
      const { data } = await sb.from('faturas').select('dropbox_path')
        .in('nif', [...new Set([String(f.nif).trim(), nif])]).like('dropbox_path', raiz + '/%').limit(50);
      for(const r of data||[]){
        const resto = String(r.dropbox_path||'').slice(raiz.length + 1).split('/');
        if(resto.length >= 2 && resto[0] && resto[0].toLowerCase() !== 'originais') return resto[0];
      }
    } catch(e){ console.warn('Pasta por NIF:', e); }
  }
  return _pastaFornecedor(f.fornecedor);
}
const _pastaAprovadas = () => _lim(_pastas?.aprovadas || localStorage.getItem('fat_dbx_aprovadas')) || _pastaPendentes().replace(/\/[^/]+$/,'') + '/2-Aprovadas';
// Pasta das faturas já lançadas no CentralGest (ao lado da das aprovadas), com uma subpasta por fornecedor
const _pastaLancadas = () => _lim(_pastas?.lancadas) || _pastaAprovadas().replace(/\/[^/]+$/,'') + '/3-Lançadas';
const _sob = (p, raiz) => _norm(p).startsWith(_norm(raiz) + '/');
// Fatura lançada → ficheiro vai para «Lançadas/<fornecedor>/»; desmarcada → volta a «Aprovadas/<fornecedor>/».
// Devolve o novo caminho (ou null se não houve movimento).
async function moverFaturaLancada(dbId, lancada){
  await carregarPastasFaturas();
  let f = FATURAS.find(x => x._dbId === dbId);
  if(!f){ await carregarFaturas(); f = FATURAS.find(x => x._dbId === dbId); }
  if(!f){
    // a lista só traz as 500 faturas mais recentes: as mais antigas (que a Tesouraria também mostra) lêem-se direto da base
    const { data: row, error: er } = await sb.from('faturas').select('*').eq('id', dbId).maybeSingle();
    if(er) throw er;
    if(row) f = _rowToFat(row);
  }
  if(!f) throw new Error('fatura não encontrada no portal (recarregue a página)');
  const atual = f.dropboxPath;
  if(!atual) throw new Error('esta fatura não tem ficheiro na Dropbox (foi aprovada sem ficheiro)');
  const de   = lancada ? _pastaAprovadas() : _pastaLancadas();
  const para = lancada ? _pastaLancadas()  : _pastaAprovadas();
  if(_sob(atual, para)) return null;   // já está na pasta certa
  // Fora da pasta esperada: move na mesma (antes falhava em silêncio e o ficheiro ficava onde estava)
  if(!_sob(atual, de)) console.warn('Lançada: ficheiro fora da pasta esperada, move-se na mesma:', atual, '→', para);
  const novo = await dropboxMoveTeam(atual, `${para}/${await _pastaDoFornecedor(f)}/${atual.split('/').pop()}`);
  const link = await dropboxLinkTeam(novo);
  _docCache.delete(atual);
  f.dropboxPath = novo; f.ficheiroUrl = link || f.ficheiroUrl || '';
  const { error } = await sb.from('faturas').update({ dropbox_path: f.dropboxPath, ficheiro_url: f.ficheiroUrl || null }).eq('id', dbId);
  if(error) throw error;
  return novo;
}

// Compatibiliza o que já foi lançado à mão: ficheiros que estão na pasta das lançadas ficam marcados
// como lançados no portal e os soltos na raiz passam para «Lançadas/<fornecedor>/».
async function sincronizarLancadas(){
  await carregarPastasFaturas();
  let raiz = _pastas?.lancadas ? _lim(_pastas.lancadas) : '';
  try{
    if(!raiz){
      const pai = _pastaAprovadas().replace(/\/[^/]+$/,'');
      const cand = (await dropboxListAll(pai)).filter(e => e['.tag'] === 'folder' && /lan[cç]ad/i.test(e.name));
      raiz = cand.length === 1 ? cand[0].path_display : _pastaLancadas();
    }
    let ficheiros;
    try{ ficheiros = (await dropboxListAll(raiz, true)).filter(e => e['.tag'] === 'file'); }
    catch(e){ if(/not_found/.test(String(e.message))){ showToast('Pasta «' + raiz + '» não encontrada na Dropbox'); return; } throw e; }
    if(!ficheiros.length){ showToast('A pasta «' + raiz + '» não tem ficheiros'); return; }

    const { data: rows, error } = await sbTodas(() => sb.from('faturas')
      .select('id,fornecedor,nif,dropbox_path,centralgest_lancada')
      .in('status', ['aprovada','validada','paga']).not('dropbox_path','is',null).order('id'));
    if(error) throw error;
    const base = p => _norm(String(p).split('/').pop());
    const porNome = new Map();   // nome do ficheiro → faturas
    rows.forEach(r => { const k = base(r.dropbox_path); porNome.set(k, [...(porNome.get(k)||[]), r]); });
    const porCaminho = new Map(rows.map(r => [_norm(r.dropbox_path), r]));

    const plano = []; let semFatura = 0, ambiguos = 0;
    for(const e of ficheiros){
      let r = porCaminho.get(_norm(e.path_display));
      if(!r){
        const cands = porNome.get(base(e.path_display)) || [];
        if(cands.length === 1) r = cands[0];
        else if(cands.length > 1){ ambiguos++; continue; }
      }
      if(!r){ semFatura++; continue; }
      plano.push({ r, e });
    }
    const jaOk = plano.filter(({r,e}) => r.centralgest_lancada && _norm(r.dropbox_path) === _norm(e.path_display)).length;
    const soltos = plano.filter(({e}) => _norm(e.path_display.replace(/\/[^/]*$/,'')) === _norm(raiz)).length;
    const aMarcar = plano.length - jaOk;
    if(!aMarcar && !soltos){ alert(`Tudo compatível.
${ficheiros.length} ficheiros na pasta «${raiz}»; ${jaOk} já estão marcados.${semFatura ? `
${semFatura} sem fatura correspondente no portal.` : ''}`); return; }
    if(!confirm(`Pasta das lançadas: ${raiz}

· ${ficheiros.length} ficheiros encontrados
· ${plano.length} correspondem a faturas do portal (${jaOk} já marcadas)
· ${soltos} soltos na raiz vão para uma pasta por fornecedor
· ${semFatura} sem fatura no portal; ${ambiguos} ambíguos (ignorados)

Marcar como lançadas e organizar?`)) return;

    if(_lim(_pastas?.lancadas) !== _lim(raiz)){
      _pastas = { ...(_pastas || {}), lancadas: _lim(raiz) };
      await sb.from('app_config').upsert({ key: FAT_PASTAS_KEY, value: _pastas, updated_at: new Date().toISOString() }, { onConflict: 'key' });
    }
    const por = S.currentUser?.key || null, em = new Date().toISOString();
    let marcadas = 0, movidas = 0, falhas = 0, i = 0;
    for(const { r, e } of plano){
      showToast(`A sincronizar… ${++i}/${plano.length}`);
      let caminho = e.path_display;
      try{
        if(_norm(caminho.replace(/\/[^/]*$/,'')) === _norm(raiz)){
          const forn = await _pastaDoFornecedor({ nif: r.nif, fornecedor: r.fornecedor });
          caminho = await dropboxMoveTeam(caminho, `${raiz}/${forn}/${caminho.split('/').pop()}`);
          movidas++;
        }
      } catch(err){ console.warn('Mover para pasta do fornecedor:', e.path_display, err); falhas++; }
      const upd = { dropbox_path: caminho };
      if(!r.centralgest_lancada){ upd.centralgest_lancada = true; upd.centralgest_por = por; upd.centralgest_em = em; marcadas++; }
      const { error: er } = await sb.from('faturas').update(upd).eq('id', r.id);
      if(er){ console.warn('Atualizar fatura', r.id, er); falhas++; }
    }
    await carregarFaturas();
    _refrescarTesouraria();
    alert(`Sincronização concluída.
· ${marcadas} faturas marcadas como lançadas
· ${movidas} ficheiros organizados por fornecedor
· ${semFatura} ficheiros sem fatura no portal; ${ambiguos} ambíguos${falhas ? `
· ${falhas} falhas (ver consola)` : ''}`);
  } catch(e){ console.warn('Sincronizar lançadas:', e); alert('Não foi possível sincronizar: ' + (e.message || e)); }
}

// Verifica se o que está marcado como lançado bate certo com a Dropbox. NUNCA altera a marca «lançada»:
// só compara com a pasta das lançadas e, se o admin confirmar, corrige o caminho ou move o ficheiro.
async function verificarLancadas(){
  await carregarPastasFaturas();
  const raiz = _pastaLancadas();
  const nfc = p => String(p||'').normalize('NFC').toLowerCase();
  const base = p => nfc(String(p).split('/').pop());
  try{
    showToast('A verificar as faturas lançadas…');
    const { data: rows, error } = await sbTodas(() => sb.from('faturas')
      .select('id,fornecedor,numero,dropbox_path').eq('centralgest_lancada', true).order('id'));
    if(error) throw error;
    let ficheiros;
    try{ ficheiros = (await dropboxListAll(raiz, true)).filter(e => e['.tag'] === 'file'); }
    catch(e){
      if(/not_found/.test(String(e.message))){ alert('A pasta das lançadas «' + raiz + '» não existe na Dropbox.\n' + rows.length + ' faturas estão marcadas como lançadas.'); return; }
      throw e;
    }
    const noDbx = new Map(ficheiros.map(e => [nfc(e.path_display), e]));
    const porNome = new Map();
    ficheiros.forEach(e => { const k = base(e.path_display); porNome.set(k, [...(porNome.get(k)||[]), e]); });

    const ok = [], semCaminho = [], caminhoErrado = [], fora = [], emFalta = [];
    for(const r of rows){
      const p = r.dropbox_path || '';
      if(!p){ semCaminho.push(r); continue; }
      if(noDbx.has(nfc(p))){ ok.push(r); continue; }
      const cands = porNome.get(base(p)) || [];
      if(cands.length === 1){ r._real = cands[0].path_display; caminhoErrado.push(r); continue; }   // está nas lançadas, mas o portal aponta para outro caminho
      if(_sob(p, raiz)) emFalta.push(r);   // devia estar nas lançadas e não está
      else fora.push(r);                    // marcada como lançada mas o ficheiro está noutra pasta
    }
    const nome = r => `${r.fornecedor || '?'} ${r.numero || ''}`.trim();
    const lista = (t, a) => a.length ? `\n\n${t} (${a.length}):\n` + a.slice(0, 8).map(r => '  · ' + nome(r)).join('\n') + (a.length > 8 ? `\n  … e mais ${a.length - 8}` : '') : '';
    const msg = `Faturas marcadas como lançadas: ${rows.length}\nPasta das lançadas: ${raiz}\n\n✔ Certas (ficheiro na pasta das lançadas): ${ok.length}`
      + lista('Ficheiro está nas lançadas mas o portal guarda outro caminho', caminhoErrado)
      + lista('Ficheiro fora da pasta das lançadas', fora)
      + lista('Ficheiro em falta na Dropbox (apagado ou movido)', emFalta)
      + lista('Sem ficheiro associado', semCaminho)
      + '\n\nNenhuma marca «lançada» é alterada.';
    const aCorrigir = caminhoErrado.length + fora.length;
    if(!aCorrigir){ alert(msg); return; }
    if(!confirm(msg + `\n\nCorrigir agora?\n· ${caminhoErrado.length} só atualizam o caminho no portal\n· ${fora.length} ficheiros são movidos para «Lançadas/<fornecedor>»`)) return;

    let atualizadas = 0, movidas = 0, falhas = 0;
    for(const r of caminhoErrado){
      const { error: er } = await sb.from('faturas').update({ dropbox_path: r._real }).eq('id', r.id);
      if(er){ console.warn('Corrigir caminho', r.id, er); falhas++; } else atualizadas++;
    }
    for(const r of fora){
      try{ if(await moverFaturaLancada(r.id, true)) movidas++; }
      catch(e){ console.warn('Mover para lançadas', r.id, e); falhas++; }
    }
    await carregarFaturas();
    _refrescarTesouraria();
    alert(`Verificação concluída.\n· ${atualizadas} caminhos corrigidos\n· ${movidas} ficheiros movidos${falhas ? `\n· ${falhas} falhas (ver consola)` : ''}\nAs marcas «lançada» ficaram todas como estavam.`);
  } catch(e){ console.warn('Verificar lançadas:', e); alert('Não foi possível verificar: ' + (e.message || e)); }
}

// Aprovadores globais de faturas (além dos diretores de cada obra): usernames em app_config.faturas_aprovadores
let _aprovadoresFat = [];
async function carregarAprovadoresFaturas(){
  try{
    const { data } = await sb.from('app_config').select('value').eq('key', 'faturas_aprovadores').maybeSingle();
    _aprovadoresFat = Array.isArray(data?.value) ? data.value : [];
  } catch(e){ console.warn('Aprovadores de faturas:', e); }
}
// Diretor da obra (ou extra) ou aprovador global
function ehAprovadorFaturas(obra){
  const uKey = S.currentUser?.key;
  if(!uKey) return false;
  if(_aprovadoresFat.includes(uKey)) return true;
  return !!obra && (obra.diretor_id === uKey || (obra.diretores_extra||[]).includes(uKey));
}

async function carregarPastasFaturas(){
  try{
    const { data } = await sb.from('app_config').select('value').eq('key', FAT_PASTAS_KEY).maybeSingle();
    if(data?.value && typeof data.value === 'object') _pastas = data.value;
  } catch(e){ console.warn('Pastas das faturas:', e); }
}

async function configurarPastasFaturas(){
  if(S.currentUser?.role !== 'admin'){ showToast('Apenas administradores podem alterar as pastas'); return; }
  await carregarPastasFaturas();
  const p = prompt('Pasta da Dropbox das faturas A INSERIR / POR APROVAR (origem):', _pastaPendentes());
  if(p == null) return;
  const a = prompt('PASTA GERAL DE FATURAS APROVADAS (destino das faturas carimbadas):', _pastaAprovadas());
  if(a == null) return;
  _pastas = { ...(_pastas || {}), pendentes: _lim(p), aprovadas: _lim(a) };
  try{
    const { error } = await sb.from('app_config').upsert({ key: FAT_PASTAS_KEY, value: _pastas, updated_at: new Date().toISOString() }, { onConflict: 'key' });
    if(error) throw error;
    showToast('Pastas da Dropbox guardadas para todos os utilizadores');
  } catch(e){ showToast('Não foi possível guardar as pastas: ' + (e.message||e)); }
}

// Importa para o portal as faturas novas da pasta "Por aprovar", já lidas e identificadas
let _fatImportando = false;
async function importarFaturasDropbox(){
  if(_fatImportando) return;
  if(!dropboxIsConnected()){ showToast('Ligue primeiro a Dropbox'); return; }
  await carregarPastasFaturas();
  const btn = document.getElementById('fat-dbx-import');
  const rotulo = btn?.innerHTML;
  _fatImportando = true;
  try{
    if(btn) btn.disabled = true;
    const ficheiros = (await dropboxListFolder(_pastaPendentes())).filter(e => /\.(pdf|jpe?g|png)$/i.test(e.name));
    const conhecidos = new Set(FATURAS.map(f => (f.dropboxPath||'').toLowerCase()));
    const novos = ficheiros.filter(e => !conhecidos.has((e.path_display||'').toLowerCase()));
    if(!novos.length){ showToast('Sem faturas novas na Dropbox'); return; }
    let ok = 0, falhas = 0, duplicadas = 0, ultimoErro = '';
    for(let i=0; i<novos.length; i++){
      const e = novos[i];
      if(btn) btn.textContent = `A importar ${i+1}/${novos.length}…`;
      try{
        const blob = await dropboxDownload(e.path_lower || e.path_display);
        const file = new File([blob], e.name, { type: blob.type || (/\.pdf$/i.test(e.name) ? 'application/pdf' : '') });
        const item = { id: ++_fatSeq, name: e.name, size: file.size, status:'processing', progress:0, _file:file };
        const fat = await lerFaturaDoFicheiro(item);
        if(await faturaDuplicadaServidor(fat)){ duplicadas++; continue; }
        await registarFaturaLida(fat, e.path_display);
        ok++;
      } catch(err){
        if(/já existe/.test(err.message)){ duplicadas++; continue; }
        console.warn('Importação Dropbox falhou:', e.name, err); falhas++; ultimoErro = err.message;
        if(/ANTHROPIC_API_KEY/.test(err.message)) break; // sem chave, não vale a pena continuar
      }
    }
    showToast(`${ok} fatura(s) importada(s) da Dropbox${duplicadas?` · ${duplicadas} já existiam`:''}${falhas?` · ${falhas} com erro: ${ultimoErro}`:''}`);
  } catch(err){
    console.error('Importar Dropbox:', err);
    const msg = String(err.message);
    const diag = msg.includes('Diagnóstico:') ? ' — ' + msg.slice(msg.indexOf('Diagnóstico:')) : '';
    showToast('Dropbox: ' + (msg.includes('not_found') ? 'pasta «' + _pastaPendentes() + '» não encontrada' + diag : msg));
  } finally {
    _fatImportando = false;
    if(btn){ btn.disabled = false; if(rotulo) btn.innerHTML = rotulo; }
  }
}

// ── Carimbo "APROVADO" + centro de custo ────────────────────────────────────────
// Medidas e texto do carimbo (em pontos PDF); usado na pré-visualização e na gravação final
async function carimboLayout(f, cc){
  const { PDFDocument, StandardFonts } = await import('pdf-lib');
  const tmp = await PDFDocument.create();
  const bold = await tmp.embedFont(StandardFonts.HelveticaBold);
  const reg  = await tmp.embedFont(StandardFonts.Helvetica);
  const data = new Date(f.aprovadoEm || Date.now()).toLocaleDateString('pt-PT');
  const quem = f.aprovadoPor || S.currentUser?.nome || S.currentUser?.key || '';
  const linhas = [
    { t:'APROVADO', font:bold, size:18, bold:true },
    { t:`Centro de custo ${cc}`, font:bold, size:10, bold:true },
    { t:`${quem} · ${data}`, font:reg, size:8, bold:false },
  ];
  const w = Math.max(170, ...linhas.map(l => l.font.widthOfTextAtSize(l.t, l.size))) + 20;
  const maxW = Math.min(w, 330);
  linhas.forEach(l => { while(l.size > 5 && l.font.widthOfTextAtSize(l.t, l.size) > maxW - 14) l.size -= 0.5; });
  return { w: maxW, h: 58, linhas };
}

// Grava o carimbo no PDF. pos = { page (1..n), cx, cy } — centro do carimbo em fração da página (origem: canto superior esquerdo)
async function carimbarPDF(blob, f, cc, pos){
  const { PDFDocument, StandardFonts, rgb } = await import('pdf-lib');
  const lay = await carimboLayout(f, cc);
  // Constrói um PDF novo com as páginas do original embutidas. Reescrever o original no sítio deixa o Acrobat
  // sem abrir muitos PDFs (assinados digitalmente, formulários, estruturas especiais); assim o resultado é sempre limpo.
  // O original (com a eventual assinatura) é guardado à parte.
  const buf = await blob.arrayBuffer();
  let out = await PDFDocument.create(), embeds;
  try{
    const src = await PDFDocument.load(buf.slice(0), { ignoreEncryption: true });
    // encriptado: o pdf-lib não decifra o conteúdo (sairia em branco ou corrompido)
    if(src.isEncrypted) throw new Error('PDF encriptado');
    const emb = await out.embedPdf(src, src.getPageIndices());
    embeds = emb.map(e => ({ width: e.width, height: e.height, desenhar: page => page.drawPage(e) }));
  } catch(e){
    // PDF encriptado (protegido contra alterações) ou com estrutura que o pdf-lib não lê:
    // as páginas são desenhadas pelo pdf.js (que decifra) e embutidas como imagem
    console.warn('Carimbo: pdf-lib não lê este PDF, usa imagem das páginas:', e);
    out = await PDFDocument.create();
    embeds = await _paginasComoImagem(buf, out);
  }
  const bold = await out.embedFont(StandardFonts.HelveticaBold);
  const reg  = await out.embedFont(StandardFonts.Helvetica);
  const alvo = Math.min(Math.max((pos?.page || 1) - 1, 0), embeds.length - 1);
  const verde = rgb(0.086, 0.5, 0.24);
  embeds.forEach((e, i) => {
    const { width, height } = e;
    const page = out.addPage([width, height]);
    e.desenhar(page);
    if(i !== alvo) return;
    const cx = pos?.cx ?? 0.8, cy = pos?.cy ?? 0.07;
    const x = Math.min(Math.max(cx * width - lay.w / 2, 4), width - lay.w - 4);
    const yTop = Math.min(Math.max(cy * height - lay.h / 2, 4), height - lay.h - 4);
    const y = height - yTop - lay.h;
    page.drawRectangle({ x, y, width: lay.w, height: lay.h, color: rgb(1,1,1), opacity: 0.9, borderColor: verde, borderWidth: 2 });
    let ty = y + lay.h - 6;
    lay.linhas.forEach(l => {
      ty -= l.size + 2;
      const font = l.bold ? bold : reg;
      page.drawText(l.t, { x: x + (lay.w - font.widthOfTextAtSize(l.t, l.size)) / 2, y: ty, size: l.size, font, color: verde });
    });
  });
  return new Blob([await out.save({ useObjectStreams: false })], { type: 'application/pdf' });
}

// Desenha cada página com o pdf.js (2× para ficar nítido) e embute-a como JPEG, com o tamanho original em pontos
async function _paginasComoImagem(buf, out){
  const pdfjsLib = await getPdfjs();
  const pdf = await pdfjsLib.getDocument({ data: buf.slice(0) }).promise;
  const paginas = [];
  for(let p = 1; p <= pdf.numPages; p++){
    const page = await pdf.getPage(p);
    const vp1 = page.getViewport({ scale: 1 }), vp = page.getViewport({ scale: 2 });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(vp.width); canvas.height = Math.ceil(vp.height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    const jpg = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.92));
    const img = await out.embedJpg(await jpg.arrayBuffer());
    const width = vp1.width, height = vp1.height;
    paginas.push({ width, height, desenhar: pg => pg.drawImage(img, { x: 0, y: 0, width, height }) });
  }
  pdf.destroy?.();
  return paginas;
}

// Aprovações a carimbar/guardar em segundo plano (a Dropbox demora uns segundos por ficheiro)
const _aGuardar = new Set();
function _indicadorGuardar(){
  let el = document.getElementById('fat-guardar-chip');
  if(!_aGuardar.size){ el?.remove(); return; }
  if(!el){
    el = document.createElement('div');
    el.id = 'fat-guardar-chip';
    el.style.cssText = 'position:fixed;left:16px;bottom:16px;z-index:99999;background:#1f2937;color:#fff;padding:10px 14px;border-radius:10px;font:600 13px/1.2 system-ui,sans-serif;box-shadow:0 6px 20px rgba(0,0,0,.25)';
    document.body.appendChild(el);
  }
  el.textContent = `⏳ A guardar ${_aGuardar.size} fatura${_aGuardar.size === 1 ? '' : 's'} aprovada${_aGuardar.size === 1 ? '' : 's'}…`;
}
async function guardarAprovacaoEmSegundoPlano(f, cc, pos){
  if(_aGuardar.has(f.id)) return;
  _aGuardar.add(f.id); _indicadorGuardar();
  // A fatura sai logo da lista "Por aprovar" para se poder aprovar a seguinte sem esperar pela Dropbox
  R.ocultarFaturaPorAprovar?.(f._dbId, true);
  let ok = false;
  try{ ok = await concluirAprovacao(f, cc, pos); }
  catch(e){ console.error('Aprovação em segundo plano:', e); showToast('Erro ao guardar a fatura aprovada: ' + (e.message||e)); }
  finally{
    _aGuardar.delete(f.id); _indicadorGuardar();
    R.ocultarFaturaPorAprovar?.(f._dbId, false);
    // Falhou: volta a aparecer na lista
    if(!ok && document.getElementById('sec-faturas-aprovar')?.classList.contains('active')) R.renderFaturasAprovar?.();
  }
}

// Janela para escolher onde colocar o carimbo; "Guardar" conclui a aprovação
// Abre-se num separador novo do navegador (se o bloqueador de pop-ups deixar); senão, numa janela sobre o portal
function abrirColocarCarimbo(f, cc){
  document.getElementById('fat-stamp-ov')?.remove();
  // Mesma janela (tamanho e posição) que o duplo clique na fatura abre
  const lw = Math.min(1000, screen.availWidth - 80), lh = Math.min(900, screen.availHeight - 80);
  const w = window.open('', '_blank', `popup=yes,width=${lw},height=${lh},left=60,top=40`);
  let d = document, fora = false;
  if(w && w.document){
    fora = true; d = w.document;
    d.open();
    d.write('<!doctype html><html lang="pt"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Aprovar fatura — Plandese</title></head><body></body></html>');
    d.close();
    // mesmos estilos do portal
    document.querySelectorAll('link[rel="stylesheet"], style').forEach(n => d.head.appendChild(n.cloneNode(true)));
    const ext = d.createElement('style');
    ext.textContent = 'html,body{margin:0;height:100%;background:#525659;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}.fst-ov{padding:0;background:#525659}.fst-box{width:100%;height:100%;max-height:100%;border-radius:0;box-shadow:none;background:#525659}.fst-h{padding:10px 18px}.fst-h b{font-size:15px}.fst-h small{font-size:12px;margin-top:1px}.fst-pages{background:#525659;padding:14px 18px}.fst-page{max-width:900px;margin:0 auto 12px;box-shadow:0 2px 10px rgba(0,0,0,.45)}.fst-f{padding:10px 18px}';
    d.head.appendChild(ext);
    d.title = 'Aprovar fatura — ' + (f.fornecedor || 'Plandese');
  }
  const ov = d.createElement('div');
  ov.id = 'fat-stamp-ov'; ov.className = 'fst-ov';
  ov.innerHTML = `<div class="fst-box">
    <div class="fst-h"><div><b>Onde colocar o carimbo?</b><small>Clique na fatura ou arraste o carimbo para a posição pretendida</small></div></div>
    <div class="fst-pages" id="fst-pages"><div class="mf-doc-msg">A carregar a fatura…</div></div>
    <div class="fst-f"><button type="button" class="btn btn-secondary" id="fst-cancel">Cancelar</button>
      <button type="button" class="btn btn-primary" id="fst-ok" disabled>Guardar fatura aprovada</button></div></div>`;
  d.body.appendChild(ov);
  const fechar = () => { if(fora) { try{ w.close(); }catch{} } else ov.remove(); };
  ov.querySelector('#fst-cancel').onclick = fechar;
  return _carregarCarimbo(f, cc, { ov, d, w: fora ? w : window, fechar, fora });
}

async function _carregarCarimbo(f, cc, { ov, d, w, fechar, fora }){

  const box = ov.querySelector('#fst-pages');
  try{
    let doc = _docCache.get(f.dropboxPath);
    if(!doc){
      const blob0 = await dropboxDownload(f.dropboxPath);
      const blob = new Blob([blob0], { type: 'application/pdf' });
      doc = { blob, url: URL.createObjectURL(blob), isPdf: true };
      _docCache.set(f.dropboxPath, doc);
    }
    const lay = await carimboLayout({ ...f, aprovadoEm: new Date().toISOString() }, cc);
    const pdfjsLib = await getPdfjs();
    const pdf = await pdfjsLib.getDocument({ data: await doc.blob.arrayBuffer() }).promise;
    box.innerHTML = '';
    const pos = { page: 1, cx: 0.8, cy: 0.07 };
    const stamp = d.createElement('div');
    stamp.className = 'fst-stamp';
    stamp.innerHTML = lay.linhas.map(l => `<div data-s="${l.size}" style="font-weight:${l.bold ? 800 : 500}">${_fEsc(l.t)}</div>`).join('');
    const wraps = [];
    const ptsW = [], ptsH = [];
    const estilo = () => {
      const wrap = wraps[pos.page - 1]; if(!wrap) return;
      if(stamp.parentElement !== wrap) wrap.appendChild(stamp);
      const k = wrap.clientWidth / ptsW[pos.page - 1];
      stamp.style.width = (lay.w * k) + 'px'; stamp.style.height = (lay.h * k) + 'px';
      stamp.style.left = (pos.cx * 100) + '%'; stamp.style.top = (pos.cy * 100) + '%';
      stamp.querySelectorAll('div').forEach(d => { d.style.fontSize = (parseFloat(d.dataset.s) * k) + 'px'; });
    };
    const mover = (ev, wrap) => {
      const r = wrap.getBoundingClientRect(), i = wraps.indexOf(wrap);
      pos.page = i + 1;
      const mw = (lay.w / ptsW[i]) / 2, mh = (lay.h / ptsH[i]) / 2;
      pos.cx = Math.min(Math.max((ev.clientX - r.left) / r.width, mw), 1 - mw);
      pos.cy = Math.min(Math.max((ev.clientY - r.top) / r.height, mh), 1 - mh);
      estilo();
    };
    for(let p = 1; p <= pdf.numPages; p++){
      const page = await pdf.getPage(p);
      const vp1 = page.getViewport({ scale: 1 }), vp = page.getViewport({ scale: 1.6 });
      ptsW.push(vp1.width); ptsH.push(vp1.height);
      // o canvas é criado na janela do portal: é onde o PDF.js regista os tipos de letra (na janela nova saíam como quadrados)
      const canvas = document.createElement('canvas');
      canvas.width = vp.width; canvas.height = vp.height;
      await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
      const wrap = d.createElement('div');
      wrap.className = 'fst-page'; wrap.appendChild(canvas);
      wrap.addEventListener('click', ev => { if(ev.target === stamp || stamp.contains(ev.target)) return; mover(ev, wrap); });
      box.appendChild(wrap); wraps.push(wrap);
    }
    estilo();
    stamp.addEventListener('pointerdown', ev => {
      ev.preventDefault();
      const wrap = stamp.parentElement;
      const mv = e2 => mover(e2, wrap);
      const up = () => { d.removeEventListener('pointermove', mv); d.removeEventListener('pointerup', up); };
      d.addEventListener('pointermove', mv); d.addEventListener('pointerup', up);
    });
    w.addEventListener('resize', estilo);
    const ok = ov.querySelector('#fst-ok');
    ok.disabled = false;
    // Fecha a janela já e guarda em segundo plano, para se poder continuar a trabalhar no portal
    ok.onclick = () => {
      const posFinal = { ...pos };
      fechar();
      closeModal('modal-fat');
      if(fora) window.focus();
      guardarAprovacaoEmSegundoPlano(f, cc, posFinal);
    };
  } catch(e){
    console.error('Colocar carimbo:', e);
    if(/dynamically imported module|Importing a module script failed/i.test(String(e?.message||e)) && window.plandeseVersaoAntiga?.()) return;   // versão antiga do portal: recarrega
    box.innerHTML = '<div class="mf-doc-msg">Não foi possível carregar a fatura da Dropbox: ' + _fEsc(e.message || e) + '</div>';
  }
}

// Conclui a aprovação: carimba (se possível), grava em "Aprovadas" e atualiza a fatura
// opts.estruturaCentral: sem aprovação nem carimbo — só passa a aprovada e o ficheiro vai para as aprovadas
async function concluirAprovacao(f, cc, pos, opts = {}){
  const ec = !!opts.estruturaCentral;
  await carregarPastasFaturas();
  const antes = { status:f.status, centroCusto:f.centroCusto, aprovadoPor:f.aprovadoPor, aprovadoEm:f.aprovadoEm, dropboxPath:f.dropboxPath, ficheiroUrl:f.ficheiroUrl };
  f.centroCusto = cc;
  f.status      = f.pagaNaOrigem ? 'paga' : 'aprovada';   // já paga na origem: chega à tesouraria como paga
  f.aprovadoPor = S.currentUser?.nome || S.currentUser?.key || 'admin';
  f.aprovadoEm  = new Date().toISOString();

  if(dropboxIsConnected() && f.dropboxPath){
    try{
      if(f._fonte === 'dropbox'){
        // Ficheiro importado: carimbar, gravar na pasta de aprovadas e retirar da de pendentes
        const nome = f.dropboxPath.split('/').pop();
        // reaproveita o ficheiro já descarregado para escolher a posição do carimbo (evita nova ida à Dropbox)
        const original = _docCache.get(f.dropboxPath)?.blob || await dropboxDownload(f.dropboxPath);
        let blob = original;
        // a pasta do fornecedor (Dropbox cria-a se ainda não existir) é resolvida enquanto se carimba
        const pastaP = _pastaDoFornecedor(f);
        if(!ec && /\.pdf$/i.test(nome)){
          // o original (possivelmente assinado digitalmente) fica guardado, sem alterações, em "Originais";
          // o upload corre ao mesmo tempo que o carimbo
          const [carimbado] = await Promise.all([
            carimbarPDF(original, f, cc, pos),
            dropboxUploadTeam(original, `${_pastaAprovadas()}/Originais/${nome}`),
          ]);
          blob = carimbado;
        }
        const destino = await dropboxUploadTeam(blob, `${_pastaAprovadas()}/${await pastaP}/${nome}`);
        // retirar da pasta de pendentes e criar o link partilhado ao mesmo tempo
        const [, link] = await Promise.all([dropboxDeleteTeam(f.dropboxPath), dropboxLinkTeam(destino)]);
        _docCache.delete(f.dropboxPath);
        f.dropboxPath = destino;
        f.ficheiroUrl = link || '';
      } else {
        // Ficheiro carregado manualmente: apenas move para a pasta de aprovadas do centro de custo
        const novoPath = dropboxFatPath(f, f.ficheiro || (f.dropboxPath.split('/').pop()), true);
        const movedPath = await dropboxMoveFile(f.dropboxPath, novoPath);
        f.dropboxPath = movedPath || novoPath;
        const sharedUrl = await dropboxGetSharedLink(f.dropboxPath);
        if(sharedUrl) f.ficheiroUrl = sharedUrl;
      }
    } catch(e){
      console.error('Dropbox aprovação erro:', e);
      Object.assign(f, antes);
      showToast('Não foi possível carimbar/mover o ficheiro na Dropbox — fatura NÃO aprovada. ' + (e.message||''));
      return false;
    }
  }

  await sbSaveFatura(f);
  renderFaturas(); atualizaKPIs();
  // só fecha o detalhe se ainda for desta fatura (o utilizador pode ter aberto outra entretanto)
  if(parseInt(document.getElementById('mf-id')?.value, 10) === f.id) closeModal('modal-fat');
  _refrescarTesouraria();
  if(ec){
    R.renderEstruturaCentral?.();
    showToast('Fatura enviada para a Estrutura Central');
    R.emitEvent?.({ acao:`Fatura da Estrutura Central: ${f.fornecedor||''}${f.total?' · '+f.total+'€':''}`, seccao:'estrutura-central', obra:f.centroCusto });
    return true;
  }
  showToast(f.dropboxPath ? `Fatura aprovada e guardada nas aprovadas — ${f.centroCusto}`
    : `Fatura aprovada — ${f.centroCusto}. ATENÇÃO: não tem ficheiro na Dropbox, por isso não foi criada pasta nem carimbo`);
  R.emitEvent?.({ acao:`Fatura aprovada: ${f.fornecedor||''}${f.total?' · '+f.total+'€':''} (${f.centroCusto||''})`, seccao:'faturas', obra:f.centroCusto });
  return true;
}

async function aprovarFatura(){
  const id = parseInt(document.getElementById('mf-id').value, 10);
  const f = FATURAS.find(x=>x.id===id); if(!f) return;
  if(_aGuardar.has(f.id)){ showToast('Esta fatura já está a ser guardada…'); return; }

  // Centro de custo obrigatório
  const selCC = document.getElementById('mf-cc-sel');
  const cc = (selCC && !selCC.disabled ? selCC.value : '') || f.centroCusto || '';
  if(!cc){ showToast('Escolha o centro de custo'); selCC?.focus(); return; }

  // Estrutura Central: não precisa de aprovação — fica logo aprovada (sem carimbo) e vai para a lista da Estrutura Central
  if(ehEstruturaCentral(cc)){
    if(f.status === 'paga' || document.getElementById('mf-status')?.value === 'paga') f.pagaNaOrigem = true;
    _aGuardar.add(f.id); _indicadorGuardar();
    try{ await concluirAprovacao(f, cc, null, { estruturaCentral:true }); }
    finally{ _aGuardar.delete(f.id); _indicadorGuardar(); }
    return;
  }

  // Etapa 1 — financeiro confirma o centro de custo (sem carimbo) e envia ao diretor da obra
  if(f.status !== 'aguarda_diretor'){
    return confirmarCentroCusto(f, cc);
  }

  // Fatura suspensa: as guias de remessa não coincidem com o que foi faturado
  if(f.guiaEstado === 'suspensa'){ showToast('Fatura suspensa: as guias de remessa não coincidem. Resolva a divergência antes de aprovar.'); return; }

  // Aviso (não bloqueia): as guias de remessa ainda não cobrem toda a fatura
  const conf = await conferenciaGuiasFatura(f);
  if(conf && conf.pct != null && conf.pct < 100 && (conf.refs || conf.guias)){
    if(!confirm(`As guias de remessa só cobrem ${conf.pct}% desta fatura (${conf.resumo}).

Aprovar mesmo assim?`)) return;
  }

  // Etapa 2 — diretor aprova e carimba. PDF da Dropbox: escolher onde fica o carimbo; "Guardar" conclui
  if(dropboxIsConnected() && f.dropboxPath && f._fonte === 'dropbox' && /\.pdf$/i.test(f.dropboxPath)){
    return abrirColocarCarimbo(f, cc);
  }
  if(!confirm(`Aprovar fatura de ${f.fornecedor||'fornecedor'}${f.total?' · '+f.total+'€':''} para ${cc}?`)) return;
  await concluirAprovacao(f, cc, null);
}

// ── Estrutura Central (centro de custo O099) ───────────────────────────────────
// Aparece sempre como primeira opção do centro de custo, mesmo que a obra O099 esteja inativa;
// as faturas com este centro de custo vão para Financeiro → Estrutura Central.
const ehEstruturaCentral = cc => /^O099\b/i.test(String(cc||'').trim());
const nomeEstruturaCentral = () => (S.OBRAS||[]).find(o=>ehEstruturaCentral(o.nome))?.nome || 'O099 - CC Estrutura central';
function _opcoesCentroCusto(atual, filtro){
  const ec = nomeEstruturaCentral();
  const obras = (S.OBRAS||[]).filter(o => !ehEstruturaCentral(o.nome) && filtro(o));
  return `<option value="${_fEsc(ec)}"${ehEstruturaCentral(atual)?' selected':''}>Estrutura Central</option>`
    + obras.map(o=>`<option value="${_fEsc(o.nome)}"${o.nome===atual?' selected':''}>${_fEsc(o.nome)}</option>`).join('');
}

// Etapa 1: a fatura passa para "Faturas Por Aprovar" e o(s) diretor(es) da obra são avisados
async function confirmarCentroCusto(f, cc){
  const antes = { status:f.status, centroCusto:f.centroCusto, pagaNaOrigem:f.pagaNaOrigem };
  // se foi marcada como "Paga" (formulário ou estado atual), guarda a marca para chegar paga à tesouraria
  const jaPaga = f.status === 'paga' || document.getElementById('mf-status')?.value === 'paga';
  if(jaPaga) f.pagaNaOrigem = true;
  f.centroCusto = cc;
  f.status = 'aguarda_diretor';
  try{
    const upd = { status: f.status, centro_custo: f.centroCusto };
    if(f.pagaNaOrigem) upd.paga_na_origem = true;
    const { error } = await sb.from('faturas').update(upd).eq('id', f._dbId);
    if(error) throw error;
  } catch(e){
    Object.assign(f, antes);
    showToast('Não foi possível enviar para aprovação: ' + (e.message||e));
    return;
  }
  renderFaturas(); atualizaKPIs();
  closeModal('modal-fat');
  showToast(`Fatura enviada para aprovação do diretor — ${cc}`);

  const conf = await conferenciaGuiasFatura(f);
  const avisoGuias = conf && conf.pct != null && conf.pct < 100 && (conf.refs || conf.guias) ? ` · Guias ${conf.pct}%` : '';
  const msg = `Fatura por aprovar: ${f.fornecedor||''}${f.total?' · '+f.total+'€':''} (${cc})${avisoGuias}`;
  R.emitEvent?.({ acao: msg, seccao:'faturas-aprovar', obra:cc });
  const obra = S.OBRAS.find(o=>o.nome===cc);
  const destinatarios = [...new Set([obra?.diretor_id, ...(obra?.diretores_extra||[]), ..._aprovadoresFat].filter(u => u && u !== S.currentUser?.key))];
  if(destinatarios.length){
    try{
      await sb.from('notificacoes').insert(destinatarios.map(destinatario => ({
        actor: S.currentUser?.key||null, actor_nome: S.currentUser?.nome||'Sistema',
        acao: msg, seccao:'faturas-aprovar', destinatario
      })));
    } catch(e){ console.warn('Notif diretor:', e); }
  }
}

// Apaga TODOS os registos de faturas do portal (não toca nos ficheiros da Dropbox)
async function apagarTodasFaturas(){
  if(S.currentUser?.role !== 'admin'){ showToast('Apenas administradores podem apagar todas as faturas'); return; }
  const n = FATURAS.length;
  if(!n){ showToast('Não há faturas para apagar'); return; }
  const aprov = FATURAS.filter(f=>['aprovada','validada','paga'].includes(f.status)).length;
  const resp = prompt(`Vai apagar TODAS as ${n} faturas do portal${aprov?` (incluindo ${aprov} já aprovadas/lançadas)`:''}.
` +
    `Os ficheiros na Dropbox NÃO são apagados.

Escreva APAGAR para confirmar:`);
  if(resp == null) return;
  if(resp.trim().toUpperCase() !== 'APAGAR'){ showToast('Cancelado — não foi escrito APAGAR'); return; }
  try{
    const { error } = await sb.from('faturas').delete().not('id','is',null);
    if(error) throw error;
    FATURAS.length = 0;
    renderFaturas(); atualizaKPIs();
    showToast(`${n} faturas apagadas`);
    R.emitEvent?.({ acao:`Apagadas todas as faturas (${n})`, seccao:'faturas' });
  } catch(e){
    console.error('Apagar todas:', e);
    showToast('Não foi possível apagar: ' + (e.message||e));
  }
}

async function rejeitarFatura(){
  const id = parseInt(document.getElementById('mf-id').value, 10);
  const f = FATURAS.find(x=>x.id===id); if(!f) return;
  const motivo = prompt('Motivo da rejeição (opcional):') ?? '';
  if(motivo === null) return;
  f.status = 'rejeitada';
  f.notas  = motivo ? `[Rejeitada] ${motivo}` : '[Rejeitada]';
  await sbSaveFatura(f);
  renderFaturas(); atualizaKPIs();
  closeModal('modal-fat');
  showToast('Fatura rejeitada');
  R.emitEvent?.({ acao:`Fatura rejeitada: ${f.fornecedor||''} (${f.centroCusto||''})`, seccao:'faturas', obra:f.centroCusto });
}

// ═══════════════════════════════════════
//  EXPORT EXCEL (usa XLSX já carregado)
// ═══════════════════════════════════════
function exportFaturasXLSX(){
  if(FATURAS.length===0){ showToast('Sem faturas para exportar'); return; }
  const dados = FATURAS.map(f=>({
    'Data emissão': f.data, 'Fornecedor': f.fornecedor, 'NIF': f.nif,
    'Base (€)': f.base, 'IVA (€)': f.iva, 'Total (€)': f.total,
    'Data de Vencimento': f.dataPag||'', 'Estado': f.status,
    'Confiança (%)': Math.round((f.confianca||0)*100), 'Ficheiro': f.ficheiro||'', 'Notas': f.notas||''
  }));
  const ws = XLSX.utils.json_to_sheet(dados);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Faturas');
  XLSX.writeFile(wb, `faturas_${fmt(new Date())}.xlsx`);
}

// ═══════════════════════════════════════
//  ANOTADOR VISUAL DE FATURAS
// ═══════════════════════════════════════
let _fssItem   = null;
let _fssFat    = null;
let _fssActive = null; // campo ativo (chave do campo)

const FSS_CAMPOS = [
  { key:'fornecedor',   label:'Fornecedor',       tipo:'text'  },
  { key:'nif',          label:'NIF',              tipo:'text'  },
  { key:'numero',       label:'Nº Fatura',        tipo:'text'  },
  { key:'data',         label:'Data emissão',     tipo:'date'  },
  { key:'base',         label:'Base s/IVA',       tipo:'money' },
  { key:'iva',          label:'IVA',              tipo:'money' },
  { key:'total',        label:'Total',            tipo:'money' },
  { key:'dataPag',      label:'Dt. pagamento',    tipo:'date'  },
  { key:'centroCusto',  label:'Centro de Custo',  tipo:'obra'  },
];

function openFatSel(fat, item){
  _fssFat    = { ...fat };
  _fssItem   = item;
  _fssActive = null;

  const el = document.getElementById('fss-filename');
  if(el) el.textContent = item.name;

  const badge = document.getElementById('fss-source-badge');
  if(badge) badge.textContent = fat._fonte === 'memoria'
    ? `✓ Fornecedor reconhecido (${fat._exemplos} fatura${fat._exemplos===1?'':'s'} aprendida${fat._exemplos===1?'':'s'})`
    : 'Fornecedor novo — confirme os campos para ensinar';

  const note = document.getElementById('fss-learn-note');
  if(note) note.textContent = fat._fonte === 'memoria'
    ? 'Verifique os valores. Ao guardar, a memória deste fornecedor é reforçada.'
    : 'Clique num campo, depois clique no texto da fatura. Ao guardar, o agente aprende este layout.';

  fssRenderFields();
  renderFatSelPages(item);
  fssSetActive('fornecedor');

  const modal = document.getElementById('modal-fat-sel');
  if(modal) modal.style.display = 'flex';
}

function fssClose(){
  const modal = document.getElementById('modal-fat-sel');
  if(modal) modal.style.display = 'none';
  // Remover o item da queue
  if(_fssItem) { FAT_QUEUE = FAT_QUEUE.filter(q=>q.id!==_fssItem.id); renderQueue(); }
  _fssItem = null; _fssFat = null; _fssActive = null;
}

function fssSetActive(campo){
  _fssActive = campo;
  document.querySelectorAll('.fss-field-row').forEach(r=>{
    r.classList.toggle('active', r.dataset.campo === campo);
  });
  const def = FSS_CAMPOS.find(f=>f.key===campo);
  const hint = document.getElementById('fss-hint');
  if(hint && def) hint.textContent = `Clique no texto da fatura para preencher "${def.label}"`;
}

function fssTextClick(text, span){
  if(!_fssActive || !_fssFat || !text.trim()) return;

  // Remove seleção anterior para este campo
  document.querySelectorAll(`.fss-span[data-campo="${_fssActive}"]`).forEach(s=>{
    s.classList.remove('fss-selected'); s.removeAttribute('data-campo');
  });
  span.classList.add('fss-selected');
  span.dataset.campo = _fssActive;

  // Parse valor conforme tipo do campo
  const def = FSS_CAMPOS.find(f=>f.key===_fssActive);
  let val = text.trim();
  if(def?.tipo==='money'){
    const n = parseEuro(val);
    if(n!=null) val = n; else val = text.trim();
  } else if(def?.tipo==='date'){
    const d = parseData(val); if(d) val = d;
  }
  _fssFat[_fssActive] = val;

  const input = document.getElementById(`fss-input-${_fssActive}`);
  if(input){ input.value = val!=null ? String(val) : ''; input.closest('.fss-field-row')?.classList.add('has-val'); }

  // Avançar para o próximo campo automaticamente
  const idx = FSS_CAMPOS.findIndex(f=>f.key===_fssActive);
  if(idx>=0 && idx<FSS_CAMPOS.length-1) fssSetActive(FSS_CAMPOS[idx+1].key);
}

function fssRenderFields(){
  const wrap = document.getElementById('fss-fields');
  if(!wrap||!_fssFat) return;
  wrap.innerHTML = FSS_CAMPOS.map(f=>{
    const val = _fssFat[f.key];
    const display = (val!=null && val!=='') ? String(val) : '';

    if(f.tipo === 'obra'){
      const opts = '<option value="">— Selecionar obra —</option>' + _opcoesCentroCusto(display, o=>o.ativa);
      return `<div class="fss-field-row${display?' has-val':''}" data-campo="${f.key}" onclick="fssSetActive('${f.key}')">
        <div class="fss-field-label"><span class="fss-field-dot"></span>${f.label}</div>
        <select id="fss-input-${f.key}" class="fss-field-input fss-field-select"
          onchange="_fssFatInputChange('${f.key}',this.value)"
          onclick="event.stopPropagation();fssSetActive('${f.key}')">${opts}</select>
      </div>`;
    }

    return `<div class="fss-field-row${display?' has-val':''}" data-campo="${f.key}" onclick="fssSetActive('${f.key}')">
      <div class="fss-field-label"><span class="fss-field-dot"></span>${f.label}</div>
      <input id="fss-input-${f.key}" class="fss-field-input"
        value="${display.replace(/"/g,'&quot;')}"
        placeholder="${f.tipo==='money'?'0,00':f.tipo==='date'?'aaaa-mm-dd':'—'}"
        oninput="_fssFatInputChange('${f.key}',this.value)"
        onclick="event.stopPropagation();fssSetActive('${f.key}')"/>
    </div>`;
  }).join('');
}

function _fssFatInputChange(campo, value){
  if(!_fssFat) return;
  _fssFat[campo] = value;
  const row = document.querySelector(`.fss-field-row[data-campo="${campo}"]`);
  if(row) row.classList.toggle('has-val', !!value.trim());
}

async function fssSave(){
  if(!_fssFat) return;

  // Sincronizar todos os inputs para _fssFat
  FSS_CAMPOS.forEach(f=>{
    const input = document.getElementById(`fss-input-${f.key}`);
    if(!input) return;
    const v = input.value.trim();
    if(f.tipo==='money'){
      const n = parseEuro(v);
      _fssFat[f.key] = n!=null ? n : (v ? parseFloat(v.replace(',','.')) || null : null);
    } else {
      _fssFat[f.key] = v || (f.tipo==='date' ? '' : '');
    }
  });

  // Derivar campos em falta
  const {base, iva, total} = _fssFat;
  if(base==null && total!=null && iva!=null) _fssFat.base  = Math.round((total-iva)*100)/100;
  if(total==null && base!=null && iva!=null) _fssFat.total = Math.round((base+iva)*100)/100;
  if(iva==null && total!=null && base!=null) _fssFat.iva   = Math.round((total-base)*100)/100;

  // Re-avaliar flags e confiança
  _fssFat._flags = [];
  if(!validaNIF(_fssFat.nif)) _fssFat._flags.push('invalid_nif');
  if(!coerenciaTotais(_fssFat.base, _fssFat.iva, _fssFat.total)) _fssFat._flags.push('totals_mismatch');
  _fssFat.status = (_fssFat._flags.length===0) ? 'extraida' : 'rever';
  const det = countCamposDetetados(_fssFat);
  _fssFat.confianca = Math.min(0.99, 0.55 + (det/5)*0.45);
  // Confirmação manual → confiança alta
  if(det>=4 && _fssFat._flags.length===0) _fssFat.confianca = 0.97;

  // Aprender com a confirmação
  aprenderTemplate(_fssFat);

  // Se tem centro de custo → entra no fluxo de aprovação
  // (Estrutura Central: não precisa de aprovação — fica logo aprovada e vai para a lista da Estrutura Central)
  const _ec = ehEstruturaCentral(_fssFat.centroCusto);
  if(_ec){
    _fssFat.status = 'aprovada';
    _fssFat.aprovadoPor = S.currentUser?.nome || S.currentUser?.key || 'admin';
    _fssFat.aprovadoEm = new Date().toISOString();
  } else if(_fssFat.centroCusto) _fssFat.status = 'pendente_aprovacao';

  // Adicionar à lista, persistir e fechar
  FATURAS.push(_fssFat);
  renderFaturas(); atualizaKPIs();
  if(!await sbSaveFatura(_fssFat) && _fssFat._dup){ renderFaturas(); atualizaKPIs(); return; }

  // Upload Dropbox (se ligado e ficheiro disponível)
  if(dropboxIsConnected() && _fssItem?._file){
    try{
      const path = dropboxFatPath(_fssFat, _fssItem.name, _ec);
      const dbxPath = await dropboxUpload(_fssItem._file, path);
      _fssFat.dropboxPath = dbxPath;
      // Gerar link partilhado para pré-visualização no portal
      const sharedUrl = await dropboxGetSharedLink(dbxPath);
      if(sharedUrl) _fssFat.ficheiroUrl = sharedUrl;
      await sbSaveFatura(_fssFat);
    } catch(e){
      console.error('Dropbox upload erro:', e);
    }
  }

  // Sem notificações na inserção: os diretores só são avisados quando a fatura passa a "Por aprovar" (confirmarCentroCusto)
  if(_ec){ showToast('Fatura enviada para a Estrutura Central'); _refrescarTesouraria(); R.renderEstruturaCentral?.(); }
  else if(_fssFat.centroCusto) showToast(`Fatura enviada para aprovação — ${_fssFat.centroCusto}`);
  else showToast(validaNIF(_fssFat.nif) ? `${_fssItem?.name||'Fatura'}: guardada e fornecedor memorizado` : `${_fssItem?.name||'Fatura'}: guardada`);

  fssClose();
}

async function renderFatSelPages(item){
  const container = document.getElementById('fss-pages');
  if(!container) return;
  container.innerHTML = '<div style="padding:30px;color:#999;font-size:13px;text-align:center">A renderizar fatura…</div>';

  try{
    const isPDF = /\.pdf$/i.test(item.name)||item._file.type==='application/pdf';
    const isImg = /\.(jpe?g|png)$/i.test(item.name);
    container.innerHTML = '';

    if(isPDF){
      const pdfjsLib = await getPdfjs();
      const buf = await item._file.arrayBuffer();
      const pdf = await pdfjsLib.getDocument({data:buf}).promise;

      for(let p=1;p<=pdf.numPages;p++){
        const page = await pdf.getPage(p);
        const scale = 1.5;
        const vp = page.getViewport({scale});

        const canvas = document.createElement('canvas');
        canvas.width = vp.width; canvas.height = vp.height;
        await page.render({canvasContext:canvas.getContext('2d'), viewport:vp}).promise;

        // Overlay de texto clicável
        const layer = document.createElement('div');
        layer.className = 'fss-text-layer';

        const tc = await page.getTextContent();
        tc.items.forEach(ti=>{
          if(!ti.str.trim()) return;
          const [,,,d,e,f] = ti.transform;
          const x  = e * scale;
          const y  = vp.height - f * scale;
          const fh = Math.max(8, Math.abs(d)*scale);

          const span = document.createElement('span');
          span.className = 'fss-span';
          span.textContent = ti.str;
          span.title = ti.str.trim();
          span.style.cssText = `left:${x}px;top:${y-fh}px;font-size:${fh}px;`;
          span.addEventListener('click', ()=>fssTextClick(ti.str.trim(), span));
          layer.appendChild(span);
        });

        const wrap = document.createElement('div');
        wrap.className = 'fss-page-wrap';
        wrap.appendChild(canvas); wrap.appendChild(layer);
        container.appendChild(wrap);

        if(p<pdf.numPages){
          const sep=document.createElement('div');
          sep.className='fss-page-sep';
          sep.textContent=`— Página ${p+1} —`;
          container.appendChild(sep);
        }
      }
    } else if(isImg){
      const url = URL.createObjectURL(item._file);
      const img = document.createElement('img');
      img.src=url; img.style.cssText='max-width:100%;border-radius:4px;box-shadow:0 2px 12px rgba(0,0,0,.18)';
      img.onload=()=>URL.revokeObjectURL(url);
      container.appendChild(img);
      const msg=document.createElement('div');
      msg.style.cssText='padding:12px;color:#999;font-size:12px;text-align:center;';
      msg.textContent='Imagem: preencha os campos manualmente no painel à direita.';
      container.appendChild(msg);
    }
  } catch(e){
    container.innerHTML=`<div style="padding:20px;color:var(--red);font-size:13px">Erro ao renderizar: ${e.message}</div>`;
  }
}

export {
  FATURAS,
  handleFatFiles, renderFaturas, limparFatFiltros, renderQueue,
  editarFatura, saveFatura, apagarFatura, exportFaturasXLSX,
  setupFatDropzone, atualizaKPIs, seedFaturasDemo,
  carregarTemplatesFaturas, carregarFaturas,
  validaNIF, coerenciaTotais,
  openFatSel, fssClose, fssSetActive, fssTextClick, fssSave,
  _fssFatInputChange,
  aprovarFatura, rejeitarFatura,
  importarFaturasDropbox, configurarPastasFaturas, apagarTodasFaturas, abrirDocumentoNovaJanela, abrirFaturaPorDbId, carregarPastasFaturas, abrirArtigosFatura,
  carregarAprovadoresFaturas, ehAprovadorFaturas, moverFaturaLancada, sincronizarLancadas, verificarLancadas,
  marcarPagaPorAprovar, podePagarFaturas, notaPagaPorAprovar,
};
