// Titan-Redeemer-5000 — standalone Minecraft Dungeons II code redeemer.
// Signs in with a Microsoft account (device-code browser flow), obtains the
// VEX "spicewood" session token itself, then posts the redeem claim.
//
// No game launch, no manual token capture.
//
// Flow:
//   1. MSA device-code sign-in
//   2. Xbox Live user auth (RPS) + Win32 device token + XSTS
//   3. PlayFab LoginWithXbox (TitleId 83156)
//   4. POST https://vex.minecraftservices.com/login/playfab  -> session JWT
//   5. POST https://vex.minecraftservices.com/spicewood/codes/claim
//
// Usage:
//   node redeem.js --code ALWA-YSFR-OSTY
//   node redeem.js --code ALWA-YSFR-OSTY --titleid 83156
//   node redeem.js --logout      forget the cached sign-in
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { exec } = require('child_process');

const CLIENT_ID = '00000000497C1B94';
const SCOPE = 'service::user.auth.xboxlive.com::MBI_SSL';
const DEFAULT_TITLE_ID = '83156';
const VEX = 'https://vex.minecraftservices.com';
const CACHE_PATH = path.join(__dirname, '.msa-cache.json');

const PLAYFAB_RP = 'http://playfab.xboxlive.com/';
const XBOX_RP = 'http://xboxlive.com';
const MC_RP = 'rp://api.minecraftservices.com/';
const XSTS_RPS = [XBOX_RP, PLAYFAB_RP, MC_RP];

const UA = 'Dungeons/UE5-CL-0 (http-eventloop) WinGDK/10.0.26300.1.256.64bit';
const CLIENT_HEADERS = {
  'User-Agent': UA,
  'X-Client-Version': '1.2.2.0',
  'X-Client-Build-Number': '53772314',
  'X-Client-Protocol-Version': '12',
};

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i === -1) return def;
  const v = process.argv[i + 1];
  if (!v || v.startsWith('--')) return def;
  return v;
}
function has(name) { return process.argv.includes('--' + name); }

if (has('help') || has('h')) {
  console.log('Usage: node redeem.js --code CODE [--titleid 83156] [--logout]');
  process.exit(0);
}
if (has('logout')) {
  try { fs.unlinkSync(CACHE_PATH); console.log('Signed out (cache removed).'); }
  catch { console.log('No cached sign-in.'); }
  process.exit(0);
}

const CODE = arg('code', null);
if (!CODE) {
  console.error('Missing --code. Example: node redeem.js --code ALWA-YSFR-OSTY');
  process.exit(2);
}
const TITLE_ID = String(arg('titleid', DEFAULT_TITLE_ID)).toUpperCase();

function log(...a) { console.log(...a); }
function warn(...a) { console.warn(...a); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function post(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, json, text };
}
async function postForm(url, form) {
  return post(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' },
    body: new URLSearchParams(form).toString(),
  });
}
async function postJson(url, body, headers = {}) {
  return post(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
}
function uuidBrace() { return '{' + crypto.randomUUID() + '}'; }

// ---------------------------------------------------------------- MSA sign-in
function readCache() {
  try { return JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8')); } catch { return null; }
}
function writeCache(obj) {
  try { fs.writeFileSync(CACHE_PATH, JSON.stringify(obj)); } catch {}
}

async function startDeviceCode() {
  const res = await postForm('https://login.live.com/oauth20_connect.srf', {
    client_id: CLIENT_ID, scope: SCOPE, response_type: 'device_code',
  });
  if (!res.json || !res.json.device_code) throw new Error('MSA start failed: ' + res.text);
  return res.json;
}

async function pollDeviceCode(started) {
  const deadline = Date.now() + (Number(started.expires_in) || 900) * 1000;
  let interval = Math.max(1, Number(started.interval) || 5) * 1000;
  while (Date.now() < deadline) {
    await sleep(interval);
    let res;
    try {
      res = await postForm('https://login.live.com/oauth20_token.srf', {
        client_id: CLIENT_ID,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code: started.device_code,
      });
    } catch (e) {
      warn('Network hiccup while waiting, retrying...');
      continue;
    }
    if (res.json && res.json.access_token) return res.json;
    const err = res.json && res.json.error;
    if (err === 'authorization_pending') continue;
    if (err === 'slow_down') { interval += 5000; continue; }
    if (err === 'expired_token') {
      const e = new Error('Sign-in code expired.');
      e.code = 'EXPIRED';
      throw e;
    }
    if (err === 'authorization_declined') throw new Error('Sign-in declined.');
    if (err) throw new Error('MSA error: ' + err + ' ' + (res.json.error_description || ''));
  }
  {
    const e = new Error('Sign-in code expired.');
    e.code = 'EXPIRED';
    throw e;
  }
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      exec('start "" "' + url.replace(/"/g, '%22') + '"', { windowsHide: true }, () => {});
    } else if (process.platform === 'darwin') {
      exec('open "' + url.replace(/"/g, '\\"') + '"', () => {});
    } else {
      exec('xdg-open "' + url.replace(/"/g, '\\"') + '"', () => {});
    }
  } catch {}
}

function showSignIn(started, open) {
  const url = started.verification_uri || 'https://www.microsoft.com/link';
  log('');
  log('=== MICROSOFT SIGN-IN REQUIRED ===');
  log('Open:  ' + url);
  log('Code:  ' + started.user_code);
  log('(waiting - this code is valid for about 15 minutes)');
  if (open) openBrowser(url);
}

async function getMsa() {
  const cache = readCache();
  if (cache && cache.refresh) {
    const res = await postForm('https://login.live.com/oauth20_token.srf', {
      client_id: CLIENT_ID, grant_type: 'refresh_token', refresh_token: cache.refresh, scope: SCOPE,
    });
    if (res.json && res.json.access_token) {
      log('Microsoft sign-in restored from cache.');
      writeCache({ refresh: res.json.refresh_token || cache.refresh });
      return res.json;
    }
    warn('Cached sign-in expired; signing in again.');
  }
  // Keep a valid code on screen even if the first one lapses while the user is
  // away: request a new code and keep polling instead of exiting.
  for (let attempt = 0; attempt < 8; attempt++) {
    const started = await startDeviceCode();
    showSignIn(started, attempt === 0);
    try {
      const msa = await pollDeviceCode(started);
      writeCache({ refresh: msa.refresh_token || '' });
      log('Signed in.');
      return msa;
    } catch (e) {
      if (e.code === 'EXPIRED') {
        warn('That code expired; requesting a new one...');
        continue;
      }
      throw e;
    }
  }
  throw new Error('Sign-in did not complete.');
}

// ------------------------------------------------------------- Xbox / XSTS
function rpsTicket(access) {
  if (access.startsWith('t=') || access.startsWith('d=')) return access;
  if (access.startsWith('eyJ')) return 'd=' + access;
  return 't=' + access;
}
async function xboxUser(msaAccess) {
  const res = await postJson('https://user.auth.xboxlive.com/user/authenticate', {
    Properties: { AuthMethod: 'RPS', SiteName: 'user.auth.xboxlive.com', RpsTicket: rpsTicket(msaAccess) },
    RelyingParty: 'http://auth.xboxlive.com',
    TokenType: 'JWT',
  });
  if (!res.json || !res.json.Token) throw new Error('Xbox user auth failed: ' + res.text);
  return res.json.Token;
}
function derToRS(der) {
  let off = 0;
  if (der[off++] !== 0x30) throw new Error('bad der');
  let len = der[off++];
  if (len & 0x80) { const n = len & 0x7f; len = 0; for (let i = 0; i < n; i++) len = (len << 8) | der[off++]; }
  if (der[off++] !== 0x02) throw new Error('bad der r');
  let rlen = der[off++];
  if (rlen & 0x80) { const n = rlen & 0x7f; rlen = 0; for (let i = 0; i < n; i++) rlen = (rlen << 8) | der[off++]; }
  let r = der.slice(off, off + rlen); off += rlen;
  if (der[off++] !== 0x02) throw new Error('bad der s');
  let slen = der[off++];
  if (slen & 0x80) { const n = slen & 0x7f; slen = 0; for (let i = 0; i < n; i++) slen = (slen << 8) | der[off++]; }
  let s = der.slice(off, off + slen);
  if (r.length === 33 && r[0] === 0) r = r.slice(1);
  if (s.length === 33 && s[0] === 0) s = s.slice(1);
  const r32 = Buffer.alloc(32); r.copy(r32, 32 - r.length);
  const s32 = Buffer.alloc(32); s.copy(s32, 32 - s.length);
  return { r: r32, s: s32 };
}
async function deviceToken() {
  try {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    const proof = { use: 'sig', alg: 'ES256', kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
    const body = Buffer.from(JSON.stringify({
      RelyingParty: 'http://auth.xboxlive.com', TokenType: 'JWT',
      Properties: {
        AuthMethod: 'ProofOfPossession', Id: uuidBrace(), DeviceType: 'Win32',
        SerialNumber: uuidBrace(), Version: '10.0.19041', ProofKey: proof,
      },
    }));
    const version = Buffer.alloc(4); version.writeUInt32BE(1);
    const epochMs = Date.UTC(1601, 0, 1);
    const filetime = BigInt(Date.now() - epochMs) * 10000n;
    const stamp = Buffer.alloc(8); stamp.writeBigUInt64BE(filetime);
    const signed = Buffer.concat([
      version, Buffer.from([0]), stamp, Buffer.from([0]),
      Buffer.from('POST'), Buffer.from([0]), Buffer.from('/device/authenticate'), Buffer.from([0]),
      Buffer.from([0]), body.slice(0, 8192), Buffer.from([0]),
    ]);
    const derSig = crypto.sign('sha256', signed, { key: privateKey, dsaEncoding: 'der' });
    const { r, s } = derToRS(derSig);
    const signature = Buffer.concat([version, stamp, r, s]).toString('base64');
    const res = await post('https://device.auth.xboxlive.com/device/authenticate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', 'Accept': 'application/json',
        'x-xbl-contract-version': '1', 'Signature': signature,
      },
      body,
    });
    if (res.json && res.json.Token) return res.json.Token;
    warn('Device token failed (continuing without it): ' + res.text.slice(0, 200));
    return null;
  } catch (e) {
    warn('Device token error (continuing): ' + e.message);
    return null;
  }
}
async function xsts(userToken, relyingParty, deviceTokenValue) {
  const properties = { SandboxId: 'RETAIL', UserTokens: [userToken] };
  if (deviceTokenValue) properties.DeviceToken = deviceTokenValue;
  const res = await postJson('https://xsts.auth.xboxlive.com/xsts/authorize', {
    Properties: properties, RelyingParty: relyingParty, TokenType: 'JWT',
  });
  if (!res.json || !res.json.Token) {
    const xerr = res.json && res.json.XErr;
    const hint = xerr === 2148916233 ? ' (no Xbox profile - create one at xbox.com)' :
                 xerr === 2148916238 ? ' (child account; needs family consent)' : '';
    warn('XSTS failed for ' + relyingParty + hint + ': ' + res.text.slice(0, 200));
    return null;
  }
  return res.json;
}
function authHeader(doc) {
  const claim = doc.DisplayClaims && doc.DisplayClaims.xui && doc.DisplayClaims.xui[0];
  if (!claim || !claim.uhs) throw new Error('XSTS response missing uhs');
  return 'XBL3.0 x=' + claim.uhs + ';' + doc.Token;
}

// --------------------------------------------------------------- PlayFab
async function playfabLogin(xboxHeaderValue) {
  const res = await postJson('https://' + TITLE_ID.toLowerCase() + '.playfabapi.com/Client/LoginWithXbox', {
    CreateAccount: true,
    TitleId: TITLE_ID,
    XboxToken: xboxHeaderValue,
    InfoRequestParameters: {
      GetCharacterInventories: false, GetCharacterList: false, GetPlayerProfile: true,
      GetPlayerStatistics: false, GetTitleData: false, GetUserAccountInfo: true,
      GetUserData: false, GetUserInventory: false, GetUserReadOnlyData: false,
    },
  });
  const data = res.json && res.json.data;
  if (!data || !data.PlayFabId) throw new Error('PlayFab LoginWithXbox failed: ' + res.text.slice(0, 400));
  return data;
}

// ------------------------------------------------------------------ VEX
const CAPTURED_PLATFORM_X5T = 'g7xejuS_4g9sMuo_-wUxT94sGjw';

function jweHeaderX5t(token) {
  try {
    const body = token.includes(';') ? token.split(';', 2)[1] : token;
    const head = body.split('.')[0].replace(/-/g, '+').replace(/_/g, '/');
    const h = JSON.parse(Buffer.from(head, 'base64').toString('utf8'));
    return h.x5t || null;
  } catch { return null; }
}

const JWT_RE = /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/;

function findJwt(value, depth = 0) {
  if (depth > 6 || value == null) return null;
  if (typeof value === 'string') {
    if (value.split('.').length === 3 && value.startsWith('eyJ')) return value;
    const m = value.match(JWT_RE);
    return m ? m[0] : null;
  }
  if (Array.isArray(value)) {
    for (const v of value) { const r = findJwt(v, depth + 1); if (r) return r; }
    return null;
  }
  if (typeof value === 'object') {
    for (const v of Object.values(value)) { const r = findJwt(v, depth + 1); if (r) return r; }
  }
  return null;
}

const TOKEN_KEYS = /^(sessionToken|session_token|token|accessToken|access_token|jwt|authorization|session)$/i;

function findByKey(value, depth = 0) {
  if (depth > 6 || value == null || typeof value !== 'object') return null;
  if (!Array.isArray(value)) {
    for (const [k, v] of Object.entries(value)) {
      if (TOKEN_KEYS.test(k) && typeof v === 'string') {
        const m = v.match(JWT_RE);
        if (m) return m[0];
      }
    }
  }
  const children = Array.isArray(value) ? value : Object.values(value);
  for (const v of children) {
    const r = findByKey(v, depth + 1);
    if (r) return r;
  }
  return null;
}

function extractSessionToken(res) {
  const out = { bearer: null, cookie: null, cookies: [] };
  const setCookie = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  const rawCookie = res.headers.get('set-cookie') || '';
  const allCookies = setCookie.length ? setCookie : (rawCookie ? [rawCookie] : []);
  for (const c of allCookies) {
    const s = String(c);
    const m = s.match(/^\s*([^=;]+)=([^;]*)/);
    if (m) out.cookies.push(m[1] + '=' + m[2]);
  }
  const sessionCookie = out.cookies.find(c => /^sessioncookie=/i.test(c));
  if (sessionCookie) out.cookie = sessionCookie.split('=').slice(1).join('=');

  if (res.json) out.bearer = findByKey(res.json) || findJwt(res.json);
  if (!out.bearer && res.text) {
    const m = res.text.match(JWT_RE);
    if (m) out.bearer = m[0];
  }
  if (!out.bearer) {
    for (const [k, v] of res.headers) {
      if (k.toLowerCase() === 'set-cookie') continue;
      const m = String(v).match(JWT_RE);
      if (m) { out.bearer = m[0]; break; }
    }
  }
  return out;
}

async function tryVexLogin(label, body) {
  const res = await post(VEX + '/login/playfab', {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', ...CLIENT_HEADERS },
    body: JSON.stringify(body),
  });
  const tok = extractSessionToken(res);
  const ok = res.status >= 200 && res.status < 400 && (tok.bearer || tok.cookies.length > 0);
  log(`  [${label}] HTTP ${res.status}${ok ? '  <-- accepted' : ''}`);
  if (!ok) {
    if (res.text) log('      ' + res.text.replace(/\s+/g, ' ').slice(0, 300));
    if (tok.cookies.length) log('      cookies: ' + tok.cookies.map(c => c.split('=')[0]).join(', '));
  }
  return { res, tok, ok };
}

async function vexLogin(candidates) {
  for (const c of candidates) {
    const r = await tryVexLogin(c.label, c.body);
    if (r.ok) return r;
  }
  return null;
}

// ---------------------------------------------------------------- Claim
async function claimOnce(sessionToken, cookieHeader, code) {
  const headers = {
    'Content-Type': 'application/json',
    'Accept-Encoding': 'gzip',
    ...CLIENT_HEADERS,
  };
  if (sessionToken) headers['Authorization'] = 'Bearer ' + sessionToken;
  if (cookieHeader) headers['Cookie'] = cookieHeader;
  return post(VEX + '/spicewood/codes/claim', {
    method: 'POST', headers, body: JSON.stringify({ redeemCode: { code } }),
  });
}

async function claim(sessionToken, cookieHeader, code) {
  const variants = [];
  if (sessionToken) variants.push({ token: sessionToken, cookie: null, what: 'Bearer' });
  if (cookieHeader) variants.push({ token: null, cookie: cookieHeader, what: 'Cookie' });
  if (sessionToken && cookieHeader) variants.push({ token: sessionToken, cookie: cookieHeader, what: 'Bearer+Cookie' });
  let last = null;
  for (const v of variants) {
    const res = await claimOnce(v.token, v.cookie, code);
    last = res;
    log(`  claim (${v.what}) => HTTP ${res.status}`);
    if (res.text) log('    ' + res.text.replace(/\s+/g, ' ').slice(0, 500));
    if (res.status >= 200 && res.status < 300) return { ok: true, res, what: v.what };
    // 409 = already redeemed: the request authenticated fine.
    if (res.status === 409) return { ok: false, already: true, res, what: v.what };
  }
  return { ok: false, res: last };
}

// ---------------------------------------------------------------- main
async function main() {
  log('Titan-Redeemer-5000');
  log('Code: ' + CODE);
  log('PlayFab TitleId: ' + TITLE_ID);

  const msa = await getMsa();
  const userToken = await xboxUser(msa.access_token);
  const devToken = await deviceToken();

  log('');
  log('Authenticating with Xbox Live...');
  const docs = {};
  for (const rp of XSTS_RPS) {
    const doc = await xsts(userToken, rp, devToken);
    if (doc) docs[rp] = doc;
  }
  const xboxDoc = docs[XBOX_RP];
  if (!xboxDoc) throw new Error('Xbox Live XSTS failed (no profile / consent?).');
  const claimInfo = xboxDoc.DisplayClaims.xui[0];
  const gamertag = claimInfo.gtg || 'Player';
  log('Signed in as ' + gamertag + ' (xuid ' + claimInfo.xid + ').');

  // Show which RP matches the captured game token.
  for (const rp of Object.keys(docs)) {
    const x5t = jweHeaderX5t(docs[rp].Token);
    log('  XSTS ' + rp + ' x5t=' + x5t + (x5t === CAPTURED_PLATFORM_X5T ? '  <-- matches game' : ''));
  }

  log('');
  log('Logging into PlayFab...');
  const pfDoc = docs[PLAYFAB_RP] || xboxDoc;
  log('  using XSTS RP: ' + (docs[PLAYFAB_RP] ? PLAYFAB_RP : XBOX_RP));
  const pf = await playfabLogin(authHeader(pfDoc));
  const ticket = pf.SessionTicket || '';
  log('PlayFabId: ' + pf.PlayFabId + '  SessionTicket length ' + ticket.length);
  if (ticket) log('  ticket prefix: ' + JSON.stringify(ticket.slice(0, 64)));

  // Candidate platformToken / playfabToken combinations, most likely first.
  const candidates = [];
  const rpOrder = [MC_RP, PLAYFAB_RP, XBOX_RP].filter(rp => docs[rp]);
  const names = [...new Set([
    gamertag,
    pf.PlayerProfile && pf.PlayerProfile.DisplayName,
  ].filter(Boolean))];
  const entityToken = pf.EntityToken && pf.EntityToken.EntityToken;
  for (const name of names) {
    for (const rp of rpOrder) {
      const pt = authHeader(docs[rp]);
      const tag = rp.replace(/[^a-z]/gi, '').slice(0, 8);
      if (ticket) {
        candidates.push({ label: tag + ' ticket', body: { platformToken: pt, platform: 'PC_LAUNCHER', playfabToken: ticket, platformName: name } });
      }
      if (entityToken) {
        candidates.push({ label: tag + ' entity', body: { platformToken: pt, platform: 'PC_LAUNCHER', playfabToken: entityToken, platformName: name } });
      }
    }
  }

  log('');
  log('Requesting VEX session token...');
  const vex = await vexLogin(candidates);
  if (!vex) {
    throw new Error('VEX login was rejected for every token combination.');
  }
  log('VEX session obtained (' + (vex.tok.bearer ? 'Bearer JWT ' + vex.tok.bearer.length + ' chars' : 'cookies: ' + vex.tok.cookies.map(c => c.split('=')[0]).join(', ')) + ').');

  log('');
  log('Redeeming code: ' + CODE);
  const cookieHeader = vex.tok.cookies.length ? vex.tok.cookies.join('; ') : null;
  const result = await claim(vex.tok.bearer, cookieHeader, CODE);
  log('');
  if (result.ok) {
    log('SUCCESS: code redeemed.');
  } else if (result.already) {
    log('This code has already been redeemed (409).');
  } else {
    log('DONE (no success response). See above.');
    process.exitCode = 1;
  }
}

main().catch((e) => {
  console.error('');
  console.error('ERROR: ' + (e && e.message ? e.message : String(e)));
  if (e && e.cause) console.error('Cause: ' + (e.cause.message || String(e.cause)));
  process.exit(1);
});
