// 皮皮推播通知專用唯讀 API：只能讀新預約/取消，不能改任何資料
// 需帶 header x-notify-token，值要等於 Vercel 環境變數 NOTIFY_TOKEN
// 回傳不含電話，減少外洩風險
const crypto = require('crypto');
const { sb, todayTaipei, sendError } = require('./_lib');

function tokenOk(req) {
  const expected = process.env.NOTIFY_TOKEN || '';
  const got = (req.headers && req.headers['x-notify-token']) || '';
  if (!expected || !got) return false;
  const a = Buffer.from(String(got));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = async (req, res) => {
  try {
    if (req.method !== 'GET') {
      return res.status(405).json({ error: '只接受 GET' });
    }
    if (!process.env.NOTIFY_TOKEN) {
      return res.status(500).json({ error: '尚未設定 NOTIFY_TOKEN 環境變數' });
    }
    if (!tokenOk(req)) {
      return res.status(401).json({ error: '通知通行證錯誤' });
    }
    const cols = 'id,date,start_time,service_name,name,nickname,code,status,created_at';
    const today = todayTaipei();
    const booked = await sb(
      `bookings?date=gte.${today}&status=eq.booked&order=date.asc,start_time.asc&limit=100&select=${cols}`
    );
    // 取消也要通知：bookings 沒有 updated_at，用近 7 天建立或預約日在近 7 天內/未來的已取消近似
    const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    const weekAgo = new Date(Date.parse(today + 'T00:00:00Z') - 7 * 24 * 60 * 60 * 1000)
      .toISOString().slice(0, 10);
    const cancelledRecent = await sb(
      `bookings?status=eq.cancelled&created_at=gte.${encodeURIComponent(since)}&order=created_at.desc&limit=100&select=${cols}`
    );
    const cancelledByDate = await sb(
      `bookings?status=eq.cancelled&date=gte.${weekAgo}&order=date.asc,start_time.asc&limit=100&select=${cols}`
    );
    const byId = new Map(booked.map((b) => [b.id, b]));
    for (const b of cancelledRecent.concat(cancelledByDate)) {
      if (!byId.has(b.id)) byId.set(b.id, b);
    }
    return res.status(200).json({ bookings: Array.from(byId.values()) });
  } catch (e) {
    return sendError(res, e);
  }
};
