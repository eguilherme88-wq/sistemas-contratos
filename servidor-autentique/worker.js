/**
 * Servidor de integração Partner Contratos ↔ Autentique (Cloudflare Workers).
 *
 * Guarda o token da API do Autentique (que não pode ficar no navegador) e expõe
 * as duas rotas que o sistema de contratos usa:
 *
 *   POST /documentos       cria o documento no Autentique e envia para assinatura
 *        corpo: { nome, arquivoNome, pdfBase64, signatarios: [{ nome, email, papel }] }
 *        resposta: { id, url, sandbox, signatarios: [{ nome, email, publicId, link, status, assinadoEm }] }
 *
 *   GET  /documentos/:id   consulta a situação das assinaturas
 *        resposta: { id, url, arquivoAssinado, signatarios: [...] }
 *
 * Variáveis (Cloudflare → Workers → este worker → Settings → Variables and Secrets):
 *   AUTENTIQUE_TOKEN   (secret)  token da API do Autentique
 *   INTEGRACAO_CHAVE   (secret)  chave que o sistema envia no cabeçalho X-Integracao-Chave
 *   ORIGENS            (texto)   endereços autorizados, separados por vírgula
 *                                (padrão: https://eguilherme88-wq.github.io)
 *   AUTENTIQUE_SANDBOX (texto)   "true" para criar documentos de teste, que não valem juridicamente
 *   FIREBASE_SERVICE_ACCOUNT (secret) JSON da conta de serviço do Firebase — ativa o login por
 *                                reconhecimento facial (rotas /passkey/..., ver o fim deste arquivo)
 */

const API = 'https://api.autentique.com.br/v2/graphql';
const PAINEL = 'https://painel.autentique.com.br/documentos/';
const LIMITE_PDF = 15 * 1024 * 1024;

const CAMPOS_ASSINATURA = `
  public_id name email created_at
  action { name }
  link { short_link }
  user { id name email }
  viewed { created_at }
  signed { created_at }
  rejected { created_at reason }
`;

const CRIAR = `mutation CriarDocumento($document: DocumentInput!, $signers: [SignerInput!]!, $file: Upload!) {
  createDocument(document: $document, signers: $signers, file: $file, sandbox: SANDBOX) {
    id name created_at
    signatures { ${CAMPOS_ASSINATURA} }
  }
}`;

const CONSULTAR = `query Documento($id: UUID!) {
  document(id: $id) {
    id name created_at
    files { original signed }
    signatures { ${CAMPOS_ASSINATURA} }
  }
}`;

export default {
  async fetch(request, env) {
    const cors = cabecalhosCors(request, env);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const json = (corpo, status = 200) => new Response(JSON.stringify(corpo), { status, headers: { ...cors, 'Content-Type': 'application/json; charset=utf-8' } });

    try {
      const url = new URL(request.url);
      const rota = url.pathname.replace(/\/+$/, '');

      if (request.method === 'GET' && (rota === '' || rota === '/')) {
        return json({ ok: true, servico: 'Partner Contratos ↔ Autentique', configurado: !!(env.AUTENTIQUE_TOKEN && env.INTEGRACAO_CHAVE), sandbox: sandbox(env), reconhecimentoFacial: !!env.FIREBASE_SERVICE_ACCOUNT });
      }
      // Login por reconhecimento facial: não usa a chave de integração (a segurança vem da assinatura do aparelho)
      if (rota.startsWith('/passkey/') || rota.startsWith('/rosto/')) {
        if (request.method !== 'POST') return json({ erro: 'Use POST.' }, 405);
        return json(await rotaPasskey(rota, request, env, origens(env)));
      }
      if (!origemPermitida(request, env)) return json({ erro: 'Origem não autorizada.' }, 403);
      if (!env.AUTENTIQUE_TOKEN || !env.INTEGRACAO_CHAVE) return json({ erro: 'Servidor sem configuração: defina AUTENTIQUE_TOKEN e INTEGRACAO_CHAVE.' }, 500);
      if (!chaveConfere(request.headers.get('X-Integracao-Chave') || '', env.INTEGRACAO_CHAVE)) return json({ erro: 'Chave do servidor inválida. Confira o campo "Chave do servidor" no sistema.' }, 403);

      if (request.method === 'POST' && rota === '/documentos') return json(await criarDocumento(await request.json(), env));
      const m = rota.match(/^\/documentos\/([0-9a-fA-F-]{20,})$/);
      if (request.method === 'GET' && m) return json(await consultarDocumento(m[1], env));
      return json({ erro: 'Rota não encontrada.' }, 404);
    } catch (e) {
      return json({ erro: e.message || String(e) }, e.status || 500);
    }
  }
};

async function criarDocumento(dados, env) {
  const nome = String(dados?.nome || 'Contrato').slice(0, 200);
  const arquivoNome = String(dados?.arquivoNome || 'contrato.pdf').replace(/[^\w.\- ]+/g, '_').slice(0, 120) || 'contrato.pdf';
  const pdf = base64ParaBytes(String(dados?.pdfBase64 || ''));
  if (!pdf.length) throw erro('O PDF do contrato não foi enviado.', 400);
  if (pdf.length > LIMITE_PDF) throw erro('O PDF passou de 15 MB.', 413);
  if (String.fromCharCode(...pdf.slice(0, 4)) !== '%PDF') throw erro('O arquivo enviado não é um PDF.', 400);

  const lista = Array.isArray(dados?.signatarios) ? dados.signatarios : [];
  const signers = lista.filter(s => s && s.email).map(s => ({
    email: String(s.email).trim().toLowerCase(),
    action: /testemunha/i.test(s.papel || '') ? 'SIGN_AS_A_WITNESS' : 'SIGN'
  }));
  if (!signers.length) throw erro('Informe ao menos um signatário com e-mail.', 400);

  const form = new FormData();
  form.append('operations', JSON.stringify({ query: CRIAR.replace('SANDBOX', sandbox(env) ? 'true' : 'false'), variables: { document: { name: nome }, signers, file: null } }));
  form.append('map', JSON.stringify({ file: ['variables.file'] }));
  form.append('file', new Blob([pdf], { type: 'application/pdf' }), arquivoNome);

  const doc = (await graphql(env, form)).createDocument;
  await completarLinks(doc.signatures, env);
  return { id: doc.id, url: PAINEL + doc.id, sandbox: sandbox(env), signatarios: converterAssinaturas(doc.signatures, lista) };
}

async function consultarDocumento(id, env) {
  const doc = (await graphql(env, JSON.stringify({ query: CONSULTAR, variables: { id } }), 'application/json')).document;
  if (!doc) throw erro('Documento não encontrado no Autentique.', 404);
  await completarLinks(doc.signatures, env);
  return { id: doc.id, url: PAINEL + doc.id, arquivoAssinado: doc.files?.signed || '', signatarios: converterAssinaturas(doc.signatures) };
}

// O Autentique só devolve link de assinatura para quem não recebe por e-mail. Para os pendentes sem link,
// gera um com createLinkToSignature (ex.: o dono da conta, que não recebe o e-mail de convite).
const GERAR_LINK = `mutation GerarLink($id: UUID!) { createLinkToSignature(public_id: $id) { short_link } }`;
async function completarLinks(assinaturas = [], env) {
  for (const a of assinaturas || []) {
    if (a.signed || a.rejected || a.link?.short_link || !a.public_id) continue;
    try {
      const r = await graphql(env, JSON.stringify({ query: GERAR_LINK, variables: { id: a.public_id } }), 'application/json');
      const link = r?.createLinkToSignature?.short_link;
      if (link) a.link = { ...(a.link || {}), short_link: link };
    } catch (e) { /* sem link: o signatário continua podendo assinar pelo e-mail */ }
  }
}

function converterAssinaturas(assinaturas = [], enviados = []) {
  return (assinaturas || [])
    .filter(a => a.email || a.user?.email)
    .map(a => {
      const email = String(a.email || a.user?.email || '').toLowerCase();
      const local = enviados.find(s => String(s.email || '').toLowerCase() === email);
      const status = a.rejected ? 'Recusado' : a.signed ? 'Assinado' : a.viewed ? 'Visualizado' : 'Pendente';
      return {
        nome: local?.nome || a.name || a.user?.name || '',
        email,
        publicId: a.public_id || '',
        link: a.link?.short_link || '',
        status,
        assinadoEm: a.signed?.created_at || '',
        motivoRecusa: a.rejected?.reason || ''
      };
    });
}

async function graphql(env, corpo, tipo) {
  const r = await fetch(API, { method: 'POST', headers: { Authorization: 'Bearer ' + env.AUTENTIQUE_TOKEN, ...(tipo ? { 'Content-Type': tipo } : {}) }, body: corpo });
  const texto = await r.text();
  let dados = {};
  try { dados = JSON.parse(texto); } catch (e) { throw erro('Resposta inesperada do Autentique (HTTP ' + r.status + '): ' + texto.slice(0, 200), 502); }
  if (r.status === 401 || r.status === 403) throw erro('O Autentique recusou o token. Confira AUTENTIQUE_TOKEN.', 502);
  if (dados.errors?.length) throw erro('Autentique: ' + dados.errors.map(e => e.message).join('; '), 502);
  if (!r.ok) throw erro('Autentique respondeu HTTP ' + r.status + '.', 502);
  return dados.data || {};
}

function base64ParaBytes(b64) {
  const limpo = b64.replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
  if (!limpo) return new Uint8Array();
  const bin = atob(limpo);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function sandbox(env) { return String(env.AUTENTIQUE_SANDBOX || '').toLowerCase() === 'true'; }
function origens(env) { return String(env.ORIGENS || 'https://eguilherme88-wq.github.io').split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean); }
function origemPermitida(request, env) { const o = request.headers.get('Origin'); return !o || origens(env).includes(o); }
function cabecalhosCors(request, env) {
  const o = request.headers.get('Origin');
  return {
    'Access-Control-Allow-Origin': o && origens(env).includes(o) ? o : origens(env)[0],
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Integracao-Chave, Authorization',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin'
  };
}
function chaveConfere(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
function erro(msg, status) { const e = new Error(msg); e.status = status; return e; }

/* =====================================================================
 * Login por reconhecimento facial / digital (passkeys WebAuthn) para o Partner Contratos.
 *
 * O rosto nunca sai do aparelho: quem reconhece é o Windows Hello, o Face ID ou o desbloqueio do
 * Android. O aparelho guarda uma chave privada e assina um desafio; este servidor confere a assinatura
 * com a chave pública cadastrada e devolve um "custom token" do Firebase para o sistema entrar.
 *
 * Rotas (não usam a X-Integracao-Chave; a segurança vem da assinatura do aparelho):
 *   POST /passkey/registro/opcoes    (Authorization: Bearer <ID token do Firebase>)
 *   POST /passkey/registro/concluir  (Authorization: Bearer <ID token do Firebase>)
 *   POST /passkey/login/opcoes
 *   POST /passkey/login/concluir     → { token } para firebase.auth().signInWithCustomToken
 *
 * Variável necessária (secret): FIREBASE_SERVICE_ACCOUNT = conteúdo do JSON da conta de serviço
 * (Firebase → Configurações do projeto → Contas de serviço → Gerar nova chave privada).
 */

const VALIDADE_DESAFIO_MS = 3 * 60 * 1000;
const JWKS_FIREBASE = 'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
const AUD_CUSTOM_TOKEN = 'https://identitytoolkit.googleapis.com/google.identity.identitytoolkit.v1.IdentityToolkit';
const enc = new TextEncoder();

// ---------- utilitários ----------
function b64url(bytes) {
  let s = '';
  const b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function deB64url(s) {
  const t = String(s || '').replace(/-/g, '+').replace(/_/g, '/');
  const bin = atob(t + '==='.slice((t.length + 3) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
const sha256 = async d => new Uint8Array(await crypto.subtle.digest('SHA-256', typeof d === 'string' ? enc.encode(d) : d));
const junta = (...partes) => { const n = partes.reduce((a, p) => a + p.length, 0), o = new Uint8Array(n); let i = 0; for (const p of partes) { o.set(p, i); i += p.length; } return o; };
const iguais = (a, b) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i]; return d === 0; };
function falha(msg, status = 400) { const e = new Error(msg); e.status = status; return e; }

function contaServico(env) {
  if (!env.FIREBASE_SERVICE_ACCOUNT) throw falha('Reconhecimento facial não configurado no servidor: defina FIREBASE_SERVICE_ACCOUNT.', 500);
  let sa;
  try { sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT); } catch { throw falha('FIREBASE_SERVICE_ACCOUNT não é um JSON válido.', 500); }
  if (!sa.client_email || !sa.private_key || !sa.project_id) throw falha('FIREBASE_SERVICE_ACCOUNT incompleto (client_email, private_key, project_id).', 500);
  return sa;
}
async function chavePrivada(sa) {
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  return crypto.subtle.importKey('pkcs8', deB64url(pem.replace(/\+/g, '-').replace(/\//g, '_')), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
}
async function jwtAssinado(sa, payload) {
  const cab = b64url(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const corpo = b64url(enc.encode(JSON.stringify(payload)));
  const ass = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', await chavePrivada(sa), enc.encode(cab + '.' + corpo));
  return cab + '.' + corpo + '.' + b64url(ass);
}

// ---------- desafio assinado (sem guardar estado) ----------
async function chaveHmac(sa) {
  return crypto.subtle.importKey('raw', await sha256('partner-passkey:' + sa.private_key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function novoDesafio(sa, tipo, uid = '') {
  const c = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const dados = b64url(enc.encode(JSON.stringify({ c, t: tipo, u: uid, e: Date.now() + VALIDADE_DESAFIO_MS })));
  const ass = b64url(await crypto.subtle.sign('HMAC', await chaveHmac(sa), enc.encode(dados)));
  return { challenge: c, desafio: dados + '.' + ass };
}
async function lerDesafio(sa, desafio, tipo, uid = '') {
  const [dados, ass] = String(desafio || '').split('.');
  if (!dados || !ass) throw falha('Desafio inválido. Tente de novo.');
  const ok = await crypto.subtle.verify('HMAC', await chaveHmac(sa), deB64url(ass), enc.encode(dados));
  if (!ok) throw falha('Desafio inválido. Tente de novo.');
  const d = JSON.parse(new TextDecoder().decode(deB64url(dados)));
  if (d.t !== tipo || d.u !== uid) throw falha('Desafio inválido. Tente de novo.');
  if (Date.now() > d.e) throw falha('O tempo para confirmar acabou. Tente de novo.');
  return d.c;
}

// ---------- ID token do Firebase (quem está cadastrando o rosto) ----------
let cacheJwks = { em: 0, chaves: [] };
async function verificarIdToken(request, sa, corpo = {}) {
  // o token pode vir no cabeçalho Authorization ou no corpo (pedido "simples", sem consulta prévia de CORS)
  const tok = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '') || String(corpo.idToken || '');
  const [h, p, s] = tok.split('.');
  if (!h || !p || !s) throw falha('Sessão inválida. Entre de novo no sistema.', 401);
  const cab = JSON.parse(new TextDecoder().decode(deB64url(h)));
  const dados = JSON.parse(new TextDecoder().decode(deB64url(p)));
  if (Date.now() - cacheJwks.em > 3600 * 1000) {
    const r = await fetch(JWKS_FIREBASE);
    cacheJwks = { em: Date.now(), chaves: (await r.json()).keys || [] };
  }
  const jwk = cacheJwks.chaves.find(k => k.kid === cab.kid);
  if (cab.alg !== 'RS256' || !jwk) throw falha('Sessão inválida. Entre de novo no sistema.', 401);
  const chave = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', chave, deB64url(s), enc.encode(h + '.' + p));
  const agora = Date.now() / 1000;
  if (!ok || dados.aud !== sa.project_id || dados.iss !== 'https://securetoken.google.com/' + sa.project_id || !dados.sub || dados.exp < agora || dados.iat > agora + 300)
    throw falha('Sessão inválida. Entre de novo no sistema.', 401);
  return { uid: dados.sub, email: dados.email || '' };
}

// ---------- Firestore (REST, com a conta de serviço) ----------
let cacheAcesso = { ate: 0, token: '' };
async function tokenAcesso(sa) {
  if (Date.now() < cacheAcesso.ate) return cacheAcesso.token;
  const agora = Math.floor(Date.now() / 1000);
  const assertion = await jwtAssinado(sa, { iss: sa.client_email, scope: 'https://www.googleapis.com/auth/datastore', aud: 'https://oauth2.googleapis.com/token', iat: agora, exp: agora + 3600 });
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + assertion });
  const d = await r.json();
  if (!r.ok || !d.access_token) throw falha('A conta de serviço do Firebase foi recusada pelo Google. Confira FIREBASE_SERVICE_ACCOUNT.', 502);
  cacheAcesso = { ate: Date.now() + (d.expires_in - 120) * 1000, token: d.access_token };
  return d.access_token;
}
const urlDoc = (sa, id, colecao = 'passkeys') => `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents/${colecao}/${encodeURIComponent(id)}`;
const paraCampos = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, typeof v === 'number' ? { integerValue: String(v) } : { stringValue: String(v) }]));
const deCampos = f => Object.fromEntries(Object.entries(f || {}).map(([k, v]) => [k, 'integerValue' in v ? Number(v.integerValue) : (v.stringValue ?? v.timestampValue ?? null)]));
async function lerPasskey(sa, id, colecao) {
  const r = await fetch(urlDoc(sa, id, colecao), { headers: { Authorization: 'Bearer ' + await tokenAcesso(sa) } });
  if (r.status === 404) return null;
  if (!r.ok) throw falha('Não foi possível consultar o cadastro facial (Firestore ' + r.status + ').', 502);
  return deCampos((await r.json()).fields);
}
async function gravarPasskey(sa, id, dados, mascara, colecao) {
  const q = mascara ? '?' + mascara.map(m => 'updateMask.fieldPaths=' + m).join('&') : '';
  const r = await fetch(urlDoc(sa, id, colecao) + q, { method: 'PATCH', headers: { Authorization: 'Bearer ' + await tokenAcesso(sa), 'Content-Type': 'application/json' }, body: JSON.stringify({ fields: paraCampos(dados) }) });
  if (!r.ok) throw falha('Não foi possível salvar o cadastro facial (Firestore ' + r.status + ').', 502);
}

// ---------- WebAuthn ----------
function conferirOrigem(request, origensPermitidas) {
  const o = request.headers.get('Origin') || '';
  if (!origensPermitidas.includes(o)) throw falha('Origem não autorizada.', 403);
  return { origem: o, rpId: new URL(o).hostname };
}
function lerClientData(b64, tipo, challenge, origem) {
  const cd = JSON.parse(new TextDecoder().decode(deB64url(b64)));
  if (cd.type !== tipo) throw falha('Resposta do aparelho inválida.');
  if (cd.challenge !== challenge) throw falha('Desafio não confere. Tente de novo.');
  if (cd.origin !== origem) throw falha('Origem não confere.');
  return cd;
}
// assinatura ECDSA do WebAuthn vem em DER; o WebCrypto espera r||s (64 bytes)
function derParaRaw(der) {
  let i = 2; if (der[1] & 0x80) i += der[1] & 0x7f;
  const parte = () => { if (der[i++] !== 0x02) throw falha('Assinatura inválida.'); let n = der[i++]; let v = der.slice(i, i + n); i += n; while (v.length > 32 && v[0] === 0) v = v.slice(1); const o = new Uint8Array(32); o.set(v, 32 - v.length); return o; };
  return junta(parte(), parte());
}
async function importarChavePublica(spkiB64, alg) {
  const spki = deB64url(spkiB64);
  if (alg === -7) return crypto.subtle.importKey('spki', spki, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  if (alg === -257) return crypto.subtle.importKey('spki', spki, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  throw falha('Tipo de chave do aparelho não suportado.');
}

// ---------- rotas ----------
async function rotaPasskey(rota, request, env, origensPermitidas) {
  const sa = contaServico(env);
  const corpo = request.method === 'POST' ? await request.text().then(t => JSON.parse(t || '{}')).catch(() => ({})) : {};

  if (rota === '/passkey/registro/opcoes') {
    const { rpId } = conferirOrigem(request, origensPermitidas);
    const u = await verificarIdToken(request, sa, corpo);
    const d = await novoDesafio(sa, 'reg', u.uid);
    return { ...d, rpId, user: { id: b64url(enc.encode(u.uid)), name: u.email || u.uid, displayName: corpo.nome || u.email || 'Usuário' } };
  }

  if (rota === '/passkey/registro/concluir') {
    const { origem } = conferirOrigem(request, origensPermitidas);
    const u = await verificarIdToken(request, sa, corpo);
    const challenge = await lerDesafio(sa, corpo.desafio, 'reg', u.uid);
    lerClientData(corpo.clientDataJSON, 'webauthn.create', challenge, origem);
    const alg = Number(corpo.alg);
    if (!corpo.id || !corpo.publicKey) throw falha('Este navegador não enviou a chave pública. Atualize o navegador.');
    await importarChavePublica(corpo.publicKey, alg); // confere que a chave é válida
    if (await lerPasskey(sa, corpo.id)) throw falha('Este aparelho já está cadastrado.', 409);
    const agora = new Date().toISOString();
    await gravarPasskey(sa, corpo.id, { uid: u.uid, email: u.email, publicKey: corpo.publicKey, alg, dispositivo: String(corpo.dispositivo || 'Aparelho').slice(0, 80), criadoEm: agora, usadoEm: '', contador: 0, ultimoDesafio: '' });
    return { ok: true, id: corpo.id };
  }

  if (rota === '/passkey/login/opcoes') {
    const { rpId } = conferirOrigem(request, origensPermitidas);
    return { ...(await novoDesafio(sa, 'login')), rpId };
  }

  if (rota === '/passkey/login/concluir') {
    const { origem, rpId } = conferirOrigem(request, origensPermitidas);
    const challenge = await lerDesafio(sa, corpo.desafio, 'login');
    lerClientData(corpo.clientDataJSON, 'webauthn.get', challenge, origem);
    const pk = await lerPasskey(sa, corpo.id);
    if (!pk) throw falha('Este reconhecimento facial não está cadastrado (ou foi removido). Entre com e-mail e senha e ative de novo.', 404);
    if (pk.ultimoDesafio === challenge) throw falha('Esta confirmação já foi usada. Tente de novo.');
    const auth = deB64url(corpo.authenticatorData);
    if (auth.length < 37 || !iguais(auth.slice(0, 32), await sha256(rpId))) throw falha('Resposta do aparelho inválida.');
    const flags = auth[32];
    if (!(flags & 0x01) || !(flags & 0x04)) throw falha('O aparelho não confirmou o seu rosto ou digital.');
    const contador = (auth[33] << 24 | auth[34] << 16 | auth[35] << 8 | auth[36]) >>> 0;
    if (contador && pk.contador && contador <= pk.contador) throw falha('Possível cópia da chave do aparelho. Remova e cadastre de novo.', 403);
    const assinado = junta(auth, await sha256(deB64url(corpo.clientDataJSON)));
    const chave = await importarChavePublica(pk.publicKey, pk.alg);
    let ass = deB64url(corpo.signature);
    const ok = pk.alg === -7
      ? await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, chave, derParaRaw(ass), assinado)
      : await crypto.subtle.verify('RSASSA-PKCS1-v1_5', chave, ass, assinado);
    if (!ok) throw falha('Não foi possível confirmar a assinatura do aparelho.', 401);
    if (corpo.userHandle && new TextDecoder().decode(deB64url(corpo.userHandle)) !== pk.uid) throw falha('Usuário não confere.', 401);
    await gravarPasskey(sa, corpo.id, { usadoEm: new Date().toISOString(), contador, ultimoDesafio: challenge }, ['usadoEm', 'contador', 'ultimoDesafio']);
    const agora = Math.floor(Date.now() / 1000);
    const token = await jwtAssinado(sa, { iss: sa.client_email, sub: sa.client_email, aud: AUD_CUSTOM_TOKEN, iat: agora, exp: agora + 3600, uid: pk.uid, claims: { metodo: 'passkey' } });
    return { token };
  }

  if (rota === '/rosto/cadastrar' || rota === '/rosto/entrar') return rotaRosto(rota, request, sa, corpo, origensPermitidas);

  throw falha('Rota não encontrada.', 404);
}

/* =====================================================================
 * Reconhecimento facial pela câmera comum (webcam), só em computadores autorizados.
 *
 * O navegador calcula a "medida" do rosto (128 números, biblioteca face-api.js) depois de um teste
 * de movimento da cabeça. Uma foto do rosto sozinha não basta: o computador também precisa ter a
 * chave secreta que recebeu ao ser autorizado (com o usuário já logado por e-mail e senha).
 * Este servidor confere a chave, compara a medida e limita as tentativas.
 *
 *   POST /rosto/cadastrar  { idToken, descritor: [128], dispositivo } → { id, segredo }
 *   POST /rosto/entrar     { id, segredo, descritor: [128] }          → { token }
 *
 * Coleção do Firestore: rostos/{id} = { uid, email, dispositivo, descritor, segredoHash, criadoEm,
 * usadoEm, falhas, bloqueadoAte }
 * ===================================================================== */
const COLECAO_ROSTO = 'rostos';
const LIMIAR_ROSTO = 0.45;          // distância máxima entre as medidas (quanto menor, mais rigoroso)
const MAX_FALHAS_ROSTO = 5;
const BLOQUEIO_ROSTO_MS = 15 * 60 * 1000;

function lerDescritor(v) {
  if (!Array.isArray(v) || v.length !== 128 || !v.every(x => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) < 2))
    throw falha('Medida do rosto inválida. Tente de novo.');
  return v;
}
const distancia = (a, b) => Math.sqrt(a.reduce((s, x, i) => s + (x - b[i]) ** 2, 0));
const hashSegredo = async s => b64url(await sha256('partner-rosto:' + s));

async function rotaRosto(rota, request, sa, corpo, origensPermitidas) {
  conferirOrigem(request, origensPermitidas);

  if (rota === '/rosto/cadastrar') {
    const u = await verificarIdToken(request, sa, corpo);
    const descritor = lerDescritor(corpo.descritor);
    const id = b64url(crypto.getRandomValues(new Uint8Array(18)));
    const segredo = b64url(crypto.getRandomValues(new Uint8Array(32)));
    await gravarPasskey(sa, id, {
      uid: u.uid, email: u.email, dispositivo: String(corpo.dispositivo || 'Computador').slice(0, 80),
      descritor: JSON.stringify(descritor.map(x => +x.toFixed(6))), segredoHash: await hashSegredo(segredo),
      criadoEm: new Date().toISOString(), usadoEm: '', falhas: 0, bloqueadoAte: 0
    }, null, COLECAO_ROSTO);
    return { id, segredo };
  }

  // /rosto/entrar
  const id = String(corpo.id || '');
  if (!/^[\w-]{10,40}$/.test(id)) throw falha('Este computador não está autorizado para o reconhecimento pela câmera.', 404);
  const r = await lerPasskey(sa, id, COLECAO_ROSTO);
  if (!r) throw falha('Este computador não está mais autorizado (o cadastro foi removido). Entre com e-mail e senha e cadastre o rosto de novo.', 404);
  if (r.bloqueadoAte && Date.now() < r.bloqueadoAte)
    throw falha(`Muitas tentativas sem reconhecer o rosto. Tente de novo em ${Math.ceil((r.bloqueadoAte - Date.now()) / 60000)} min ou entre com e-mail e senha.`, 429);
  if (!iguais(enc.encode(await hashSegredo(String(corpo.segredo || ''))), enc.encode(r.segredoHash || '')))
    throw falha('Este computador não está autorizado. Entre com e-mail e senha e cadastre o rosto de novo.', 403);
  const d = distancia(lerDescritor(corpo.descritor), JSON.parse(r.descritor));
  if (d > LIMIAR_ROSTO) {
    const falhas = (r.falhas || 0) + 1, bloqueia = falhas >= MAX_FALHAS_ROSTO;
    await gravarPasskey(sa, id, { falhas: bloqueia ? 0 : falhas, bloqueadoAte: bloqueia ? Date.now() + BLOQUEIO_ROSTO_MS : 0 }, ['falhas', 'bloqueadoAte'], COLECAO_ROSTO);
    throw falha(bloqueia ? 'Rosto não reconhecido. Acesso pela câmera bloqueado por 15 minutos neste computador.' : `Rosto não reconhecido (tentativa ${falhas} de ${MAX_FALHAS_ROSTO}). Melhore a iluminação e olhe de frente para a câmera.`, 401);
  }
  await gravarPasskey(sa, id, { usadoEm: new Date().toISOString(), falhas: 0, bloqueadoAte: 0 }, ['usadoEm', 'falhas', 'bloqueadoAte'], COLECAO_ROSTO);
  const agora = Math.floor(Date.now() / 1000);
  const token = await jwtAssinado(sa, { iss: sa.client_email, sub: sa.client_email, aud: AUD_CUSTOM_TOKEN, iat: agora, exp: agora + 3600, uid: r.uid, claims: { metodo: 'rosto' } });
  return { token };
}
