// 推播訂閱 API：只有登入的管理員能登記/取消這支手機的推播
const { sb, requireAdmin, sendError } = require('./_lib');
const { vapidKeys } = require('./_push');

function validSubscription(sub) {
  if (!sub || typeof sub.endpoint !== 'string') return false;
  let url;
  try { url = new URL(sub.endpoint); } catch { return false; }
  if (url.protocol !== 'https:') return false;
  const k = sub.keys || {};
  // p256dh 是 65 bytes 公鑰、auth 是 16 bytes，base64url 長度約 87 / 22
  return typeof k.p256dh === 'string' && k.p256dh.length >= 80 && k.p256dh.length <= 100
    && typeof k.auth === 'string' && k.auth.length >= 16 && k.auth.length <= 40;
}

module.exports = async (req, res) => {
  try {
    if (req.method !== 'POST') return res.status(405).json({ error: '不支援的方法' });
    if (!requireAdmin(req, res)) return;
    const body = req.body || {};

    if (body.action === 'publicKey') {
      const keys = vapidKeys();
      if (!keys) return res.status(500).json({ error: '尚未設定推播金鑰（VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY）' });
      return res.status(200).json({ publicKey: keys.pub });
    }

    if (body.action === 'subscribe') {
      if (!validSubscription(body.subscription)) {
        return res.status(400).json({ error: '訂閱資料不正確' });
      }
      const sub = body.subscription;
      await sb('push_subscriptions?on_conflict=endpoint', {
        method: 'POST',
        prefer: 'resolution=merge-duplicates,return=minimal',
        body: {
          endpoint: sub.endpoint,
          p256dh: sub.keys.p256dh,
          auth: sub.keys.auth,
          updated_at: new Date().toISOString(),
        },
      });
      return res.status(200).json({ ok: true });
    }

    if (body.action === 'unsubscribe') {
      const endpoint = body.endpoint || (body.subscription && body.subscription.endpoint);
      if (!endpoint) return res.status(400).json({ error: '缺少 endpoint' });
      await sb(`push_subscriptions?endpoint=eq.${encodeURIComponent(endpoint)}`, { method: 'DELETE' });
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: '未知操作' });
  } catch (e) {
    return sendError(res, e);
  }
};
