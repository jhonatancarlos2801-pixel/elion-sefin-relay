// Conexão de TESTE com o WhatsApp por QR Code (WhatsApp Web, não oficial) para o Elion Fiscal.
// Só repassa ao sistema mensagens de números permitidos (a lista vem do próprio sistema, em pedidos assinados)
// e só envia mensagens quando o sistema pede (pedidos assinados com Ed25519). Não guarda conversas.
// A sessão fica em disco temporário: se o serviço reiniciar, é preciso ler o QR Code de novo.
const fs = require('fs');

const PASTA = process.env.WA_AUTH_DIR || '/tmp/elion-wa-auth';
let B = null;                 // módulo Baileys (carregado sob demanda: se faltar, o intermediário da Sefin segue funcionando)
let sock = null, status = 'desconectado', qr = null, erro = null, eu = null, ligando = false, religar = null;
let callback = null;          // { url, token } informado pelo sistema a cada pedido
let permitidos = new Set();   // números canônicos 55 + DDD + 8 últimos dígitos
let lidsPermitidos = new Map(); // código LID → telefone (dos contatos que já falaram com o sistema)
const recentes = [];          // ids já repassados (evita duplicar)
const diag = { recebidas: 0, repassadas: 0, ignoradas: 0, ult_ignorada: null, ult_callback: null, ult_mensagem: null }; // conferência de saúde (sem conteúdo)

const canon = d => { d = String(d || '').replace(/\D/g, ''); if (!d.startsWith('55') || d.length < 12) d = `55${d}`; return `55${d.slice(2, 4)}${d.slice(-8)}`; };
const numeroDoJid = j => String(j || '').split('@')[0].split(':')[0];

async function carregar() {
  if (B) return B;
  B = await import('@whiskeysockets/baileys');
  return B;
}

async function avisar(evento) {
  if (!callback?.url || !callback?.token) return;
  try {
    const r = await fetch(callback.url, { method: 'POST', headers: { authorization: `Bearer ${callback.token}`, 'content-type': 'application/json' }, body: JSON.stringify(evento), signal: AbortSignal.timeout(60000) });
    if (evento.tipo === 'mensagem') diag.ult_callback = { status: r.status, em: new Date().toISOString() };
    if (!r.ok) console.error('callback', r.status);
  } catch (e) { console.error('callback', e.message); if (evento.tipo === 'mensagem') diag.ult_callback = { status: 0, erro: e.message, em: new Date().toISOString() }; }
}

function textoDe(msg) {
  const m = msg.message || {};
  const x = m.ephemeralMessage?.message || m.viewOnceMessage?.message || m;
  return x.conversation || x.extendedTextMessage?.text || x.imageMessage?.caption || x.buttonsResponseMessage?.selectedDisplayText || '';
}

/** Cópia da sessão (pasta de autenticação) enviada ao sistema, que guarda cifrada: sobrevive a reinícios do Render. */
let copiaTimer = null;
function arquivosSessao() {
  try { const o = {}; for (const f of fs.readdirSync(PASTA)) if (/^[\w.\-]+$/.test(f)) o[f] = fs.readFileSync(`${PASTA}/${f}`, 'utf8'); return o; } catch { return null; }
}
function copiarSessao(ms = 15000) {
  clearTimeout(copiaTimer);
  copiaTimer = setTimeout(() => { const a = arquivosSessao(); if (a && a['creds.json']) avisar({ tipo: 'sessao', arquivos: a }); }, ms);
}

/** Agenda UMA reconexão (nunca duas conexões ao mesmo tempo: a segunda invalida o QR Code da primeira). */
function agendar(ms) { if (religar) return; religar = setTimeout(() => { religar = null; ligar(); }, ms); }
const sessaoSalva = () => { try { const c = JSON.parse(fs.readFileSync(`${PASTA}/creds.json`, 'utf8')); return !!(c.registered || c.me); } catch { return false; } };

async function ligar() {
  if (sock || ligando) return; // já existe uma conexão (ou está sendo criada): não cria outra
  ligando = true; erro = null;
  try {
    const { default: makeWASocket, useMultiFileAuthState, DisconnectReason, Browsers, fetchLatestBaileysVersion, downloadMediaMessage } = await carregar();
    const pino = require('pino');
    const { state, saveCreds } = await useMultiFileAuthState(PASTA);
    let version; try { ({ version } = await fetchLatestBaileysVersion()); } catch { version = undefined; }
    status = 'conectando';
    const este = makeWASocket({ ...(version ? { version } : {}), auth: state, browser: Browsers.macOS('Elion Fiscal'), logger: pino({ level: 'silent' }), markOnlineOnConnect: false, syncFullHistory: false, printQRInTerminal: false });
    sock = este;
    este.ev.on('creds.update', async (...x) => { await saveCreds(...x); copiarSessao(); });
    este.ev.on('connection.update', async u => {
      if (este !== sock) return; // evento de uma conexão antiga
      if (u.qr) { qr = u.qr; status = 'qr'; }
      if (u.connection === 'open') {
        status = 'conectado'; qr = null;
        const id = este.user?.id; let foto = null;
        try { foto = await este.profilePictureUrl(B.jidNormalizedUser(id), 'image'); } catch { foto = null; }
        eu = { numero: numeroDoJid(id), nome: este.user?.name || este.user?.verifiedName || null, foto };
        avisar({ tipo: 'estado', status, eu });
        copiarSessao(2000);
      }
      if (u.connection === 'close') {
        const code = u.lastDisconnect?.error?.output?.statusCode;
        const registrado = !!(state.creds?.registered || state.creds?.me);
        console.log('WhatsApp fechou', code, 'registrado:', registrado);
        sock = null; eu = null;
        if (code === DisconnectReason.loggedOut) { fs.rmSync(PASTA, { recursive: true, force: true }); status = 'desconectado'; qr = null; avisar({ tipo: 'estado', status }); avisar({ tipo: 'sessao', arquivos: null }); return; }
        if (code === DisconnectReason.restartRequired) { status = 'conectando'; qr = null; agendar(500); return; } // normal logo depois de ler o QR
        if (!registrado && code === DisconnectReason.timedOut) { status = 'desconectado'; qr = null; return; } // QR não lido a tempo: para
        status = 'conectando'; agendar(3000);
      }
    });
    este.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type !== 'notify') return;
      for (const m of messages) {
        try {
          if (m.key.fromMe) continue;
          let jid = m.key.remoteJid || '';
          if (jid.endsWith('@g.us') || jid === 'status@broadcast' || jid.endsWith('@newsletter')) continue;
          if (!m.message) { // chegou mas não deu para abrir (chave da conversa perdida): conta e reinicia a conexão para renegociar
            diag.sem_conteudo = (diag.sem_conteudo || 0) + 1; diag.ult_sem_conteudo = { em: new Date().toISOString(), stub: m.messageStubType ?? null, param: (m.messageStubParameters || []).join(' ').slice(0, 120) };
            continue;
          }
          // contas com LID: o telefone vem no campo alternativo
          diag.recebidas++;
          // contas com LID (o WhatsApp está trocando o número por um código): busca o telefone no campo alternativo ou no mapa do próprio WhatsApp
          let pn = jid.endsWith('@lid') ? (m.key.remoteJidAlt || m.key.senderPn || m.key.participantPn || m.key.participantAlt || '') : jid;
          if (!pn && jid.endsWith('@lid')) { try { pn = (await este.signalRepository?.lidMapping?.getPNForLID?.(jid)) || ''; } catch { pn = ''; } }
          if (!pn && jid.endsWith('@lid') && lidsPermitidos.has(jid.split('@')[0].split(':')[0])) pn = lidsPermitidos.get(jid.split('@')[0].split(':')[0]);
          const numero = numeroDoJid(pn);
          if (!numero || !permitidos.has(canon(numero))) { diag.ignoradas++; diag.ult_ignorada = { em: new Date().toISOString(), lid: jid.endsWith('@lid'), sem_telefone: !numero }; continue; } // fora da lista: ignora em silêncio
          diag.repassadas++; diag.ult_mensagem = new Date().toISOString();
          if (recentes.includes(m.key.id)) continue;
          recentes.push(m.key.id); if (recentes.length > 500) recentes.shift();
          const x0 = m.message.ephemeralMessage?.message || m.message;
          const x = x0.documentWithCaptionMessage?.message || x0;
          const ev = { tipo: 'mensagem', de: numero, jid, waId: m.key.id, nome: m.pushName || null, texto: textoDe(m) || x.documentMessage?.caption || '' };
          // PDF (boleto, conta, Pix): manda o texto do documento para o sistema achar o código e pagar com confirmação
          if (x.documentMessage && /pdf/i.test(x.documentMessage.mimetype || x.documentMessage.fileName || '')) {
            try {
              const buf = await downloadMediaMessage({ ...m, message: x }, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: este.updateMediaMessage });
              if (buf.length <= 8_000_000) ev.documento = { nome: x.documentMessage.fileName || 'documento.pdf', texto: await textoDoPdf(buf) };
            } catch (e) { ev.documento = { nome: x.documentMessage.fileName || 'documento.pdf', texto: '', erro: e.message }; }
          }
          if (x.audioMessage || x.imageMessage) {
            const buf = await downloadMediaMessage(m, 'buffer', {}, { logger: pino({ level: 'silent' }), reuploadRequest: este.updateMediaMessage });
            if (buf.length <= 8_000_000) {
              if (x.audioMessage) { ev.audio = buf.toString('base64'); ev.audioMime = x.audioMessage.mimetype || 'audio/ogg'; }
              else { ev.imagem = buf.toString('base64'); }
            }
          }
          await avisar(ev);
        } catch (e) { console.error('mensagem', e.message); }
      }
    });
  } catch (e) { erro = e.message; status = 'erro'; console.error('WhatsApp', e); }
  ligando = false;
}

/** Texto de um PDF (até 5 páginas), para achar linha digitável de boleto ou Pix copia e cola. */
async function textoDoPdf(buf) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), isEvalSupported: false, useSystemFonts: false }).promise;
  let t = '';
  for (let i = 1; i <= Math.min(doc.numPages, 5); i++) { const p = await doc.getPage(i); const c = await p.getTextContent(); t += c.items.map(x => x.str + (x.hasEOL ? '\n' : ' ')).join('') + '\n'; }
  return t.slice(0, 30000);
}

/** Converte o SVG do comprovante (gerado pelo sistema) em PNG, com as fontes embutidas no projeto. */
const FONTES = ['Manrope_400Regular.ttf', 'Manrope_600SemiBold.ttf', 'Manrope_700Bold.ttf'].map(f => `${__dirname}/fontes/${f}`);
function svgParaPng(svg) {
  if (!svg.startsWith('<svg') || svg.length > 500_000) throw new Error('Imagem inválida.');
  const { Resvg } = require('@resvg/resvg-js');
  return new Resvg(svg, { font: { fontFiles: FONTES, loadSystemFonts: false, defaultFontFamily: 'Manrope' }, fitTo: { mode: 'original' } }).render().asPng();
}

/** Atende um pedido assinado do sistema: { acao, cb, permitidos, ... } */
async function atender(p) {
  if (p.cb?.url && p.cb?.token) callback = { url: String(p.cb.url), token: String(p.cb.token) };
  if (Array.isArray(p.permitidos)) permitidos = new Set(p.permitidos.map(canon));
  if (Array.isArray(p.lids)) lidsPermitidos = new Map(p.lids.filter(x => x && x.lid && x.tel).map(x => [String(x.lid).split('@')[0].split(':')[0], String(x.tel)]));
  // sessão já autenticada e desligada (ex.: serviço reiniciou): religa sozinho — só se não houver religação agendada
  if (!sock && !ligando && !religar && sessaoSalva() && p.acao !== 'desconectar') ligar();
  switch (p.acao) {
    case 'estado': {
      const contatos = [];
      if (sock && status === 'conectado' && p.fotos) for (const n of permitidos) {
        let foto = null; try { foto = await sock.profilePictureUrl(`${n.slice(0, 4)}9${n.slice(4)}@s.whatsapp.net`, 'image'); } catch { try { foto = await sock.profilePictureUrl(`${n}@s.whatsapp.net`, 'image'); } catch { foto = null; } }
        contatos.push({ numero: n, foto });
      }
      return { status, qr, erro, eu, contatos, precisa_sessao: !sock && !ligando && !sessaoSalva(), diag };
    }
    case 'conectar': {
      if (!sock && !ligando && !religar) { ligar(); await new Promise(r => setTimeout(r, 3000)); }
      // conectar sem câmera: código de 8 letras digitado no próprio celular (WhatsApp > Dispositivos conectados > Conectar com número)
      const num = String(p.numero || '').replace(/\D/g, '');
      if (num && status !== 'conectado') {
        for (let i = 0; i < 10 && !(sock && status === 'qr'); i++) await new Promise(r => setTimeout(r, 1000));
        if (!sock) throw new Error('Conexão ainda não está pronta. Tente de novo.');
        const codigo = await sock.requestPairingCode(num.startsWith('55') ? num : `55${num}`);
        return { status, codigo, eu };
      }
      return { status, qr, erro, eu };
    }
    case 'restaurar': {
      if (sock || ligando || sessaoSalva()) return { status };
      const a = p.arquivos || {};
      if (!a['creds.json']) throw new Error('Sessão inválida.');
      fs.mkdirSync(PASTA, { recursive: true });
      for (const [f, c] of Object.entries(a)) if (/^[\w.\-]+$/.test(f) && typeof c === 'string') fs.writeFileSync(`${PASTA}/${f}`, c);
      ligar(); await new Promise(r => setTimeout(r, 4000));
      return { status, eu };
    }
    case 'reiniciar': { // fecha a conexão SEM sair da conta e liga de novo (destrava conexão "zumbi")
      const s0 = sock;
      if (s0) { try { s0.end(new Error('reinício pedido pelo sistema')); } catch { /* já caiu */ } }
      else if (!ligando && !religar && sessaoSalva()) ligar();
      await new Promise(r => setTimeout(r, 6000));
      return { status, eu };
    }
    case 'desconectar': {
      if (religar) { clearTimeout(religar); religar = null; }
      const s0 = sock; sock = null;
      try { await s0?.logout(); } catch { try { s0?.end?.(); } catch { /* já caiu */ } }
      eu = null; qr = null; status = 'desconectado';
      fs.rmSync(PASTA, { recursive: true, force: true });
      return { status };
    }
    case 'enviar':
    case 'enviar_imagem':
    case 'enviar_documento': {
      if (!sock || status !== 'conectado') throw new Error('WhatsApp não conectado.');
      const n = String(p.para || '').replace(/\D/g, '');
      if (!permitidos.has(canon(n))) throw new Error('Número fora da lista permitida.');
      let jid = p.jid && /@(s\.whatsapp\.net|lid)$/.test(p.jid) ? p.jid : null;
      if (!jid) {
        const tent = [n, n.length === 13 ? n.slice(0, 4) + n.slice(5) : `${n.slice(0, 4)}9${n.slice(4)}`];
        for (const t of tent) { try { const [r] = await sock.onWhatsApp(t); if (r?.exists) { jid = r.jid; break; } } catch { /* próximo */ } }
      }
      if (!jid) throw new Error('Esse número não tem WhatsApp.');
      let msg;
      if (p.acao === 'enviar_documento') {
        const buf = Buffer.from(String(p.pdf || ''), 'base64');
        if (buf.length < 100 || buf.subarray(0, 4).toString('latin1') !== '%PDF') throw new Error('PDF inválido.');
        const nome = String(p.nome || 'documento.pdf').replace(/[^\w .ºª()-]/g, '').slice(0, 80) || 'documento.pdf';
        msg = { document: buf, mimetype: 'application/pdf', fileName: nome, caption: String(p.legenda || '').slice(0, 1000) };
      } else msg = p.acao === 'enviar_imagem'
        ? { image: svgParaPng(String(p.svg || '')), caption: String(p.legenda || '').slice(0, 1000), mimetype: 'image/png' }
        : { text: String(p.texto || '').slice(0, 4000) };
      const r = await sock.sendMessage(jid, msg);
      return { ok: true, id: r?.key?.id ?? null };
    }
    default: throw new Error('Ação desconhecida.');
  }
}

module.exports = { atender, svgParaPng };
