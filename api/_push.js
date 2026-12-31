// Web Push 推播（無外部套件）：VAPID 簽章（RFC 8292）+ aes128gcm 加密（RFC 8291）
// 需要 Vercel 環境變數：VAPID_PUBLIC_KEY、VAPID_PRIVATE_KEY（VAPID_SUBJECT 選填）
// 沒設定時安靜跳過，絕不影響客人預約本身。
const crypto = require('crypto');
const { sb } = require('./_lib');

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64url(s) {
  return Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

function vapidKeys() {
  const pub = process.env.VAPID_PUBLIC_KEY || '';
  const priv = process.env.VAPID_PRIVATE_KEY || '';
  if (!pub || !priv) return null;
  const pubBuf = fromB64url(pub);
  const privBuf = fromB64url(priv);
  if (pubBuf.length !== 65 || pubBuf[0] !== 0x04 || privBuf.length !== 32) return null;
  return { pub, pubBuf, privBuf };
}

// VAPID JWT：ES256，aud 是推播服務的來源（Apple/Google 各自不同）
function vapidJwt(endpoint, keys) {
  const aud = new URL(endpoint).origin;
  const header = b64url(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = b64url(Buffer.from(JSON.stringify({
    aud,
    exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
    sub: process.env.VAPID_SUBJECT || 'https://yadeng-booking.vercel.app',
  })));
  const signingInput = `${header}.${payload}`;
  const key = crypto.createPrivateKey({
    key: {
      kty: 'EC', crv: 'P-256',
      x: b64url(keys.pubBuf.subarray(1, 33)),
      y: b64url(keys.pubBuf.subarray(33, 65)),
      d: b64url(keys.privBuf),
    },
    format: 'jwk',
  });
  // dsaEncoding ieee-p1363 = JOSE 需要的 r||s 原始格式（不是 DER）
  const sig = crypto.sign('sha256', Buffer.from(signingInput), { key, dsaEncoding: 'ieee-p1363' });
  return `${signingInput}.${b64url(sig)}`;
}

function hkdfExtract(salt, ikm) {
  return crypto.createHmac('sha256', salt).update(ikm).digest();
}
function hkdfExpand(prk, info, length) {
  const out = [];
  let t = Buffer.alloc(0);
  let counter = 1;
  while (Buffer.concat(out).length < length) {
    t = crypto.createHmac('sha256', prk)
      .update(Buffer.concat([t, info, Buffer.from([counter])])).digest();
    out.push(t);
    counter += 1;
  }
  return Buffer.concat(out).subarray(0, length);
}

// RFC 8291 aes128gcm：回傳可直接 POST 給推播服務的 body
function encryptPayload(subscription, plaintext) {
  const uaPublic = fromB64url(subscription.keys.p256dh); // 65 bytes
  const authSecret = fromB64url(subscription.keys.auth); // 16 bytes
  const ecdh = crypto.createECDH('prime256v1');
  const asPublic = ecdh.generateKeys(); // 65 bytes uncompressed
  const shared = ecdh.computeSecret(uaPublic);

  const prkKey = hkdfExtract(authSecret, shared);
  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'utf8'), uaPublic, asPublic,
  ]);
  const ikm = hkdfExpand(prkKey, keyInfo, 32);

  const salt = crypto.randomBytes(16);
  const prk = hkdfExtract(salt, ikm);
  const cek = hkdfExpand(prk, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16);
  const nonce = hkdfExpand(prk, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12);

  const cipher = crypto.createCipheriv('aes-128-gcm', cek, nonce);
  // 明文尾巴加 0x02 分隔符（最後一筆紀錄）
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.concat([Buffer.from(plaintext, 'utf8'), Buffer.from([0x02])])),
    cipher.final(),
    cipher.getAuthTag(),
  ]);

  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096, 0);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, ciphertext]);
}

async function sendOne(subscription, payloadObj, keys) {
  const body = encryptPayload(subscription, JSON.stringify(payloadObj));
  const res = await fetch(subscription.endpoint, {
    method: 'POST',
    headers: {
      Authorization: `vapid t=${vapidJwt(subscription.endpoint, keys)}, k=${keys.pub}`,
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: '86400',
      Urgency: 'high',
    },
    body,
    signal: AbortSignal.timeout(5000),
  });
  return res.status;
}

// 通知所有已訂閱的管理員裝置；payload 不放客人電話。
// 任何失敗都吞掉（回傳統計），預約流程不能因為推播壞掉而失敗。
async function notifyAdmins(payloadObj, excludeEndpoint) {
  const keys = vapidKeys();
  if (!keys) return { skipped: 'no-vapid' };
  let subs;
  try {
    subs = await sb('push_subscriptions?select=endpoint,p256dh,auth');
  } catch (e) {
    return { skipped: 'no-table' }; // SQL 還沒跑時安靜跳過
  }
  if (excludeEndpoint) subs = subs.filter((row) => row.endpoint !== excludeEndpoint);
  if (!subs || !subs.length) return { sent: 0 };
  let sent = 0;
  await Promise.allSettled(subs.map(async (row) => {
    const subscription = { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } };
    try {
      const status = await sendOne(subscription, payloadObj, keys);
      if (status >= 200 && status < 300) sent += 1;
      if (status === 404 || status === 410) {
        // 訂閱已失效（App 被刪/權限被關）：清掉，避免每次都白送
        await sb(`push_subscriptions?endpoint=eq.${encodeURIComponent(row.endpoint)}`, { method: 'DELETE' })
          .catch(() => {});
      }
    } catch (e) { /* 單台失敗不影響其他台 */ }
  }));
  return { sent, total: subs.length };
}

// 送推播給單一訂閱（客人提醒用）；回傳 HTTP status，沒金鑰回 0
async function sendPushTo(subscription, payloadObj) {
  const keys = vapidKeys();
  if (!keys) return 0;
  return sendOne(subscription, payloadObj, keys);
}

module.exports = { notifyAdmins, sendPushTo, vapidKeys, _test: { encryptPayload, vapidJwt, b64url, fromB64url } };
