// 客人預約提醒推播（排程呼叫，每小時一次）
// 規則：前一天晚上 20:00 後提醒一次 + 預約前約 1 小時提醒一次；
//       當天預約只提醒前 1 小時那次；預約時距開始不到 1 小時的不提醒。
// 保護：header x-notify-token = NOTIFY_TOKEN，或 Authorization: Bearer <CRON_SECRET>
//       （Vercel Cron 會自動帶 CRON_SECRET；外部排程用 x-notify-token）
const crypto = require('crypto');
const { sb, todayTaipei, sendError } = require('./_lib');
const { sendPushTo } = require('./_push');

function timingEq(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
}
function authorized(req) {
  const notify = process.env.NOTIFY_TOKEN || '';
  const cronSecret = process.env.CRON_SECRET || '';
  if (notify && timingEq(req.headers['x-notify-token'], notify)) return true;
  const auth = String(req.headers.authorization || '');
  if (cronSecret && auth.startsWith('Bearer ') && timingEq(auth.slice(7), cronSecret)) return true;
  // 方便設定：CRON_SECRET 沒設時，也接受 Bearer NOTIFY_TOKEN
  if (notify && auth.startsWith('Bearer ') && timingEq(auth.slice(7), notify)) return true;
  return false;
}

// 台北日期加減天數 -> YYYY-MM-DD
function addDays(dateStr, n) {
  const d = new Date(Date.parse(dateStr + 'T00:00:00Z') + n * 86400000);
  return d.toISOString().slice(0, 10);
}
// 預約開始時刻（台北）-> epoch ms
function bookingMs(b) {
  return Date.parse(`${b.date}T${String(b.start_time).slice(0, 5)}:00+08:00`);
}

function payloadFor(kind, b) {
  const weekday = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][new Date(b.date + 'T00:00:00Z').getUTCDay()];
  const dateLabel = `${Number(b.date.slice(5, 7))}/${Number(b.date.slice(8, 10))}（${weekday}）`;
  const when = kind === 'day' ? '明天' : '今天';
  return {
    title: '雅登預約提醒',
    body: `${when} ${dateLabel} ${String(b.start_time).slice(0, 5)} ${b.service_name}，記得來喔！代碼 ${b.code}`,
    url: '/',
    tag: `remind-${b.id}-${kind}`,
  };
}

module.exports = async (req, res) => {
  try {
    if (!process.env.NOTIFY_TOKEN && !process.env.CRON_SECRET) {
      return res.status(500).json({ error: '尚未設定 NOTIFY_TOKEN / CRON_SECRET 環境變數' });
    }
    if (!authorized(req)) return res.status(401).json({ error: '通行證錯誤' });

    const now = Date.now();
    const today = todayTaipei();
    const until = addDays(today, 2);
    const bookings = await sb(
      `bookings?date=gte.${today}&date=lte.${until}&status=eq.booked` +
      `&select=id,code,date,start_time,service_name,created_at&order=date.asc,start_time.asc&limit=200`
    );
    if (!bookings.length) return res.status(200).json({ ok: true, sent: 0, checked: 0 });
    const byId = new Map(bookings.map((b) => [b.id, b]));
    const ids = bookings.map((b) => b.id).join(',');
    let subs;
    try {
      subs = await sb(`customer_push?booking_id=in.(${ids})&select=*`);
    } catch (e) {
      // SQL 還沒跑：安靜回報，不當成排程失敗
      return res.status(200).json({ ok: true, sent: 0, skipped: 'customer_push 表尚未建立' });
    }

    let sent = 0;
    for (const row of subs) {
      const b = byId.get(row.booking_id);
      if (!b) continue;
      const start = bookingMs(b);
      const diffMin = (start - now) / 60000;
      if (diffMin <= 0) continue;
      const createdMs = b.created_at ? Date.parse(b.created_at) : 0;
      const bookedWithinHour = createdMs && (start - createdMs) <= 60 * 60000;

      // 前一天晚上：預約日前一天 20:00～22:00（台北）之間送；之後才訂閱/預約的只剩前 1 小時那次
      const dayTarget = Date.parse(`${addDays(b.date, -1)}T20:00:00+08:00`);
      const dayDeadline = Date.parse(`${addDays(b.date, -1)}T22:00:00+08:00`);
      let kind = null;
      if (!row.reminded_day && now >= dayTarget && now <= dayDeadline && diffMin > 75) kind = 'day';
      // 前約 1 小時：每小時排程，用 75 分鐘窗涵蓋 :30 的預約；預約時已不到 1 小時的不提醒
      else if (!row.reminded_hour && diffMin <= 75 && !bookedWithinHour) kind = 'hour';
      if (!kind) continue;

      const subscription = { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } };
      let status = 0;
      try { status = await sendPushTo(subscription, payloadFor(kind, b)); } catch (e) { status = 0; }
      if (status >= 200 && status < 300) {
        sent += 1;
        const patch = kind === 'day' ? { reminded_day: true } : { reminded_hour: true };
        await sb(`customer_push?id=eq.${row.id}`, { method: 'PATCH', body: patch }).catch(() => {});
      } else if (status === 404 || status === 410) {
        await sb(`customer_push?id=eq.${row.id}`, { method: 'DELETE' }).catch(() => {});
      }
      // 其他失敗不標記，下一個小時排程再試
    }
    return res.status(200).json({ ok: true, sent, checked: subs.length });
  } catch (e) {
    return sendError(res, e);
  }
};
