// Standalone Minecraft Dungeons II cape-code redeemer.
// No game launch required. Uses Microsoft device-code sign-in (browser).
//
// Flow (reverse-engineered from Dungeons-WinGDK-Shipping.exe strings and
// the Dungeons2_linux_fix xauth.py reference):
//   1. MSA device-code login (Microsoft account)
//   2. Xbox Live user auth (RPS) -> device token -> XSTS tokens
//   3. PlayFab Client/LoginWithXbox -> EntityToken
//   4. Fetch entitlement token from xbox-tokens.online-fix.me (product set from the game)
//   5. POST /spicewood/codes/claim with Authorization: Bearer <entitlement token> + code
//
// Usage:
//   node redeem.js --code ALWAYSFROSTY
//   node redeem.js --code ALWAYSFROSTY --titleid B980A
const crypto = require('crypto');

const DEFAULT_CODE = 'ALWAYSFROSTY';
const CLIENT_ID = '00000000497C1B94'; // MS app id (from MicrosoftGame.config / exe strings)
const SCOPE = 'service::user.auth.xboxlive.com::MBI_SSL';
const DEFAULT_TITLE_ID = 'B980A'; // PlayFab title id (evidence: real PlayFab title; BedrockOnMacOS refs b980a380.minecraft.playfabapi.com)
const PLAYFAB_RP = 'http://playfab.xboxlive.com/';
const VEX = 'https://vex.minecraftservices.com';
const CLAIM_PATH = '/spicewood/codes/claim';

function arg(name, def) {
  const i = process.argv.indexOf('--' + name);
  if (i === -1) return def;
  const v = process.argv[i + 1];
  if (!v || v.startsWith('--')) return def;
  return v;
}
function has(name) { return process.argv.includes('--' + name); }

if (has('help') || has('h')) {
  console.log(`Usage: node redeem.js [--code ALWAYSFROSTY] [--titleid B980A]\n\nSigns in with a Microsoft account (device-code browser flow) and redeems a\nMinecraft Dungeons II cape/code via the VEX service.`);
  process.exit(0);
}

const CODE = arg('code', DEFAULT_CODE);
const TITLE_ID = String(arg('titleid', DEFAULT_TITLE_ID)).toUpperCase();
const BASE = {
  msa: 'https://login.live.com',
  xboxUser: 'https://user.auth.xboxlive.com',
  xsts: 'https://xsts.auth.xboxlive.com',
  deviceAuth: 'https://device.auth.xboxlive.com',
  playfab: 'https://' + TITLE_ID.toLowerCase() + '.playfabapi.com',
  vex: VEX,
};

function log(...a) { console.log(...a); }
function warn(...a) { console.warn(...a); }

async function post(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, statusText: res.statusText, headers: res.headers, json, text };
}
async function postForm(url, form) {
  const body = new URLSearchParams(form).toString();
  return post(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json' }, body });
}
async function postJson(url, body, headers = {}) {
  return post(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept': 'application/json', ...headers }, body: JSON.stringify(body) });
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function b64url(buf) { return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function uuidBrace() { return '{' + crypto.randomUUID() + '}'; }

// 1) MSA device code
async function startMsaLogin() {
  const res = await postForm(BASE.msa + '/oauth20_connect.srf', {
    client_id: CLIENT_ID,
    scope: SCOPE,
    response_type: 'device_code',
  });
  if (!res.json || !res.json.device_code) throw new Error('MSA login start failed: ' + (res.text || JSON.stringify(res.json)));
  return res.json;
}

async function pollMsa(device_code, initialInterval) {
  const deadline = Date.now() + 15 * 60 * 1000;
  let interval = Math.max(1, Number(initialInterval) || 5) * 1000;
  while (Date.now() < deadline) {
    await sleep(interval);
    let res;
    try {
      res = await postForm(BASE.msa + '/oauth20_token.srf', {
        client_id: CLIENT_ID,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        device_code,
      });
    } catch (e) {
      warn('Transient network error while polling (will retry): ' + (e && e.message ? e.message : e));
      continue;
    }
    if (res.json && res.json.access_token) return res.json;
    const err = res.json && res.json.error;
    if (err === 'authorization_pending') continue;
    if (err === 'slow_down') { interval += 5000; continue; }
    if (err === 'expired_token') throw new Error('Device code expired. Run again.');
    if (err === 'authorization_declined') throw new Error('Login declined.');
    if (err) throw new Error('MSA token error: ' + err + ' ' + (res.json.error_description || ''));
  }
  throw new Error('MSA login timed out');
}

// 2) Xbox user auth (RPS) + device token + XSTS
function rpsTicket(access) {
  if (access.startsWith('t=') || access.startsWith('d=')) return access;
  if (access.startsWith('eyJ')) return 'd=' + access;
  return 't=' + access;
}

async function xboxUser(msaAccess) {
  const res = await postJson(BASE.xboxUser + '/user/authenticate', {
    Properties: { AuthMethod: 'RPS', SiteName: 'user.auth.xboxlive.com', RpsTicket: rpsTicket(msaAccess) },
    RelyingParty: 'http://auth.xboxlive.com',
    TokenType: 'JWT',
  });
  if (!res.json || !res.json.Token) throw new Error('Xbox user auth failed: ' + res.text);
  return res.json.Token;
}

function derToRS(der) {
  // DER: 30 len 02 rlen r 02 slen s
  let off = 0;
  if (der[off++] !== 0x30) throw new Error('bad der');
  let len = der[off++]; if (len & 0x80) { const n = len & 0x7f; len = 0; for (let i=0;i<n;i++) len = (len<<8)|der[off++]; }
  if (der[off++] !== 0x02) throw new Error('bad der r tag');
  let rlen = der[off++]; if (rlen & 0x80) { const n = rlen & 0x7f; rlen = 0; for (let i=0;i<n;i++) rlen = (rlen<<8)|der[off++]; }
  let r = der.slice(off, off + rlen); off += rlen;
  if (der[off++] !== 0x02) throw new Error('bad der s tag');
  let slen = der[off++]; if (slen & 0x80) { const n = slen & 0x7f; slen = 0; for (let i=0;i<n;i++) slen = (slen<<8)|der[off++]; }
  let s = der.slice(off, off + slen);
  if (r.length === 33 && r[0] === 0) r = r.slice(1);
  if (s.length === 33 && s[0] === 0) s = s.slice(1);
  const r32 = Buffer.alloc(32); r.copy(r32, 32 - r.length);
  const s32 = Buffer.alloc(32); s.copy(s32, 32 - s.length);
  return { r: r32, s: s32 };
}

async function deviceToken() {
  // Win32 proof-of-possession device token (matches xauth.py reference).
  try {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const jwk = publicKey.export({ format: 'jwk' });
    const proof = { use: 'sig', alg: 'ES256', kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
    const body = Buffer.from(JSON.stringify({
      RelyingParty: 'http://auth.xboxlive.com',
      TokenType: 'JWT',
      Properties: {
        AuthMethod: 'ProofOfPossession',
        Id: uuidBrace(),
        DeviceType: 'Win32',
        SerialNumber: uuidBrace(),
        Version: '10.0.19041',
        ProofKey: proof,
      },
    }));

    const version = Buffer.alloc(4); version.writeUInt32BE(1);
    const epochMs = Date.UTC(1601, 0, 1);
    const filetime = BigInt(Date.now() - epochMs) * 10000n;
    const stamp = Buffer.alloc(8); stamp.writeBigUInt64BE(filetime);
    const signed = Buffer.concat([
      version, Buffer.from([0x00]),
      stamp, Buffer.from([0x00]),
      Buffer.from('POST'), Buffer.from([0x00]),
      Buffer.from('/device/authenticate'), Buffer.from([0x00]),
      Buffer.from([0x00]),
      body.slice(0, 8192), Buffer.from([0x00]),
    ]);

    // Sign SHA256(signed) with ECDSA P-256 (equivalent to Python's Prehashed SHA256).
    const derSig = crypto.sign('sha256', signed, { key: privateKey, dsaEncoding: 'der' });
    const { r, s } = derToRS(derSig);
    const signature = Buffer.concat([version, stamp, r, s]).toString('base64');

    const res = await post(BASE.deviceAuth + '/device/authenticate', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
        'x-xbl-contract-version': '1',
        'Signature': signature,
      },
      body,
    });
    if (res.json && res.json.Token) return res.json.Token;
    warn('Device token request failed (non-fatal): ' + res.text.slice(0, 300));
    return null;
  } catch (e) {
    warn('Device token error (non-fatal): ' + (e && e.message ? e.message : e));
    return null;
  }
}

async function xsts(userToken, relyingParty, deviceTokenValue) {
  const properties = { SandboxId: 'RETAIL', UserTokens: [userToken] };
  if (deviceTokenValue) properties.DeviceToken = deviceTokenValue;
  const res = await postJson(BASE.xsts + '/xsts/authorize', {
    Properties: properties,
    RelyingParty: relyingParty,
    TokenType: 'JWT',
  });
  if (!res.json || !res.json.Token) {
    const xerr = res.json && res.json.XErr;
    const hint = xerr === 2148916233 ? ' (no Xbox profile - create one at xbox.com)' :
                 xerr === 2148916238 ? ' (child account; needs family/adult consent)' : '';
    throw new Error('XSTS failed for ' + relyingParty + hint + ': ' + res.text);
  }
  return res.json;
}

function authHeader(xstsDoc) {
  const claim = xstsDoc.DisplayClaims && xstsDoc.DisplayClaims.xui && xstsDoc.DisplayClaims.xui[0];
  if (!claim || !claim.uhs) throw new Error('XSTS response missing uhs claim');
  return 'XBL3.0 x=' + claim.uhs + ';' + xstsDoc.Token;
}

async function main() {
  log('Minecraft Dungeons II cape/code redeemer');
  log('Code: ' + CODE);
  log('PlayFab TitleId: ' + TITLE_ID);
  log('');

  const started = await startMsaLogin();
  const verifyUrl = started.verification_uri || started.verification_url || 'https://www.microsoft.com/link';
  log('=== MICROSOFT SIGN-IN REQUIRED ===');
  log('Open: ' + verifyUrl);
  log('Enter code: ' + started.user_code);
  log('(Waiting for you to complete sign-in in the browser...)');
  log('');
  const msa = await pollMsa(started.device_code, started.interval);
  log('MSA sign-in complete.');

  log('Authenticating with Xbox Live...');
  const userToken = await xboxUser(msa.access_token);
  const devToken = await deviceToken();
  if (devToken) log('Device token OK.');
  else warn('No device token (continuing without it).');

  const xbox = await xsts(userToken, 'http://xboxlive.com');
  log('Xbox Live XSTS OK.');
  let mc = null;
  try { mc = await xsts(userToken, 'rp://api.minecraftservices.com/'); log('Minecraft RP XSTS OK.'); }
  catch (e) { warn('Minecraft RP XSTS failed (non-fatal): ' + e.message); }
  let pfXsts = null;
  try { pfXsts = await xsts(userToken, PLAYFAB_RP, devToken); log('PlayFab RP XSTS OK.'); }
  catch (e) { warn('PlayFab RP XSTS failed (will use Xbox Live token): ' + e.message); }

  const xboxHeader = authHeader(xbox);
  const pfHeader = pfXsts ? authHeader(pfXsts) : xboxHeader;

  log('Logging into PlayFab (TitleId=' + TITLE_ID + ')...');
  let pf;
  try {
    pf = await playfabLogin(pfHeader, TITLE_ID);
  } catch (e) {
    warn('PlayFab login with PlayFab RP token failed: ' + e.message);
    if (pfHeader !== xboxHeader) {
      log('Retrying PlayFab login with Xbox Live token...');
      pf = await playfabLogin(xboxHeader, TITLE_ID);
    } else {
      throw e;
    }
  }
  log('PlayFab login OK. PlayFabId: ' + (pf.PlayFabId || '(unknown)'));

  // Use entitlement token from xbox-tokens.online-fix.me to authorize the claim
  log('Getting entitlement token...');
  const entResp = await fetch('https://xbox-tokens.online-fix.me:2053/9P5786PJB9RP', {
    method: 'GET',
    headers: {
      'Accept': '*/*',
      'CustomDeveloperString': '4c1fb488-8646-57c5-950a-adcd1451b2cc',
      'Host': 'xbox-tokens.online-fix.me:2053',
      'ProductIds': '9P5786PJB9RP,9MWC46DG1856,9ND1P202WVVJ,9NL044RH2LJG,9NGBVH72D0TQ',
    },
  });
  if (!entResp.ok) throw new Error('Entitlement token fetch failed: ' + entResp.status);
  const entText = await entResp.text();
  let entToken = null;
  try { const j = JSON.parse(entText); entToken = j.token || j.accessToken || j.jwt || null; } catch {}
  if (!entToken) { entToken = entText.trim(); if (!entToken.startsWith('{') && entToken.split('.').length === 3) entToken = entText.trim(); else throw new Error('Entitlement response has no token: ' + entText.slice(0,200)); }
  log('Entitlement token OK (length ' + entToken.length + ').');

  log('');
  log('Redeeming code: ' + CODE);
  const result = await redeem(entToken, CODE);
  log('');
  if (result.ok) {
    log('SUCCESS: code redeemed (server returned 2xx).');
  } else {
    log('DONE (no 2xx response). See responses above.');
    log('If this shows 401/403, the session/auth was not accepted.');
    log('If this shows 400/404, the code or request shape may be wrong.');
    process.exitCode = 1;
  }
}

// 3) PlayFab
async function playfabLogin(xboxHeader, titleId) {
  const url = 'https://' + titleId.toLowerCase() + '.playfabapi.com/Client/LoginWithXbox';
  const body = {
    CreateAccount: true,
    TitleId: titleId,
    XboxToken: xboxHeader,
    InfoRequestParameters: {
      GetCharacterInventories: false, GetCharacterList: false, GetPlayerProfile: true,
      GetPlayerStatistics: false, GetTitleData: false, GetUserAccountInfo: true,
      GetUserData: false, GetUserInventory: false, GetUserReadOnlyData: false,
    },
  };
  const res = await postJson(url, body);
  const data = res.json && res.json.data ? res.json.data : null;
  if (!data || !data.EntityToken || !data.EntityToken.EntityToken) {
    throw new Error('PlayFab LoginWithXbox failed (TitleId=' + titleId + '): ' + res.text);
  }
  return data;
}

// 4) VEX session
async function vexLoginJson(bodyObj, extraHeaders) {
  const res = await post(BASE.vex + '/login/playfab', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json',
      'User-Agent': 'Dungeons/UE5-CL-0 (http-eventloop) WinGDK/10.0.26300.1.256.64bit',
      'X-Client-Version': '1.2.2.0',
      'X-Client-Build-Number': '53772314',
      'X-Client-Protocol-Version': '12',
      ...(extraHeaders||{})
    },
    body: JSON.stringify(bodyObj),
  });
  if (res.status < 200 || res.status >= 300) {
    throw new Error('VEX /login/playfab failed (' + res.status + '): ' + res.text);
  }
  // capture SessionCookie or JSON token
  const setc = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [];
  let cookie = null;
  for (const c of setc) {
    if (c.startsWith('SessionCookie=')) { cookie = c.split(';')[0].slice('SessionCookie='.length); break; }
  }
  if (!cookie) {
    const raw = res.headers.get('set-cookie') || '';
    const m = raw.match(/SessionCookie=([^;]+)/);
    if (m) cookie = m[1];
  }
  let token = null;
  try { const j = JSON.parse(res.text); token = j.sessionToken || j.token || j.accessToken || j.authorization || null; } catch {}
  if (cookie) return { cookie, token, raw: res.text };
  if (token) return { cookie: null, token, raw: res.text };
  throw new Error('VEX login succeeded but no SessionCookie/token was returned. Body: ' + res.text);
}

// 5) Redeem
async function redeemOnce(sessionCookie, bodyObj, asForm, vexToken) {
  const url = BASE.vex + '/spicewood/codes/claim';
  const headers = {
    'Accept': 'application/json',
    'User-Agent': 'Dungeons/UE5-CL-0 (http-eventloop) WinGDK/10.0.26300.1.256.64bit',
    'X-Client-Version': '1.2.2.0',
    'X-Client-Build-Number': '53772314',
    'X-Client-Protocol-Version': '12',
  };
  if (sessionCookie) headers['Cookie'] = 'SessionCookie=' + sessionCookie;
  if (vexToken) headers['Authorization'] = 'Bearer ' + vexToken;
  let body;
  if (asForm) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(bodyObj).toString();
  } else {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(bodyObj);
  }
  return post(url, { method: 'POST', headers, body });
}

async function redeem(vexToken, code) {
  const attempts = [
    { body: { redeemCode: code }, form: false },
    { body: { code: code }, form: false },
    { body: { RedeemCode: code }, form: false },
    { body: { redemptionCode: code }, form: false },
    { body: { redeemCode: code }, form: true },
    { body: { code: code }, form: true },
  ];
  let last = null;
  for (const a of attempts) {
    const res = await redeemOnce(null, a.body, a.form, vexToken);
    last = res;
    log(`  claim attempt ${a.form ? 'form' : 'json'} ${JSON.stringify(a.body)} => HTTP ${res.status}`);
    if (res.text) log('  ' + res.text.slice(0, 1000));
    if (res.status >= 200 && res.status < 300) return { ok: true, res };
  }
  return { ok: false, res: last };
}

main().catch((e) => {
  console.error('');
  console.error('ERROR: ' + (e && e.message ? e.message : String(e)));
  if (e && e.cause) console.error('Cause: ' + (e.cause.message || String(e.cause)));
  if (e && e.stack) console.error(e.stack);
  process.exit(1);
});


