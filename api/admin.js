// 店家管理 API：需帶 x-admin-password（ADMIN_PASSWORD 或 ADMIN_PASSWORD_2）
const {
  sb, isAdmin, requireAdmin, toMin, toTime, validDate, todayTaipei, makeCode, checkSlot, sendError,
} = require('./_lib');


// 管理密碼防猜（best effort，記憶體內）：同一 IP 錯 3 次鎖 15 分鐘
const failMap = global.__yadengAdminFails || (global.__yadengAdminFails = new Map());
const MAX_FAILS = 3;
const LOCK_MS = 15 * 60 * 1000;
function clientIp(req) {
  const fwd = req.headers && req.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}
function checkLock(req, res) {
  const ip = clientIp(req);
  const rec = failMap.get(ip);
  if (rec && rec.lockUntil && rec.lockUntil > Date.now()) {
    const mins = Math.ceil((rec.lockUntil - Date.now()) / 60000);
    res.status(429).json({ error: `密碼錯誤次數過多，已鎖定，請 ${mins} 分鐘後再試` });
    return false;
  }
  if (rec && rec.lockUntil && rec.lockUntil <= Date.now()) failMap.delete(ip);
  return true;
}
function recordFail(req, res) {
  const ip = clientIp(req);
  const rec = failMap.get(ip) || { count: 0, lockUntil: 0 };
  rec.count += 1;
  if (rec.count >= MAX_FAILS) {
    rec.lockUntil = Date.now() + LOCK_MS;
    rec.count = 0;
    failMap.set(ip, rec);
    res.status(429).json({ error: '密碼錯誤 3 次，已鎖定 15 分鐘，請稍後再試' });
    return;
  }
  failMap.set(ip, rec);
  res.status(401).json({ error: `管理員密碼錯誤（還可試 ${MAX_FAILS - rec.count} 次）` });
}

module.exports = async (req, res) => {
  try {
    if (!checkLock(req, res)) return;
    if (!isAdmin(req)) {
      // 環境變數未設定時交給 requireAdmin 回 500，不計失敗次數
      if (!process.env.ADMIN_PASSWORD && !process.env.ADMIN_PASSWORD_2) {
        if (!requireAdmin(req, res)) return;
      } else {
        recordFail(req, res);
        return;
      }
    }
    failMap.delete(clientIp(req)); // 成功登入清除計數
    const body = req.body || {};
    const action = body.action || req.query.action;

    if (action === 'login') {
      return res.status(200).json({ ok: true });
    }

    if (action === 'day') {
      const date = body.date || todayTaipei();
      if (!validDate(date)) return res.status(400).json({ error: '日期格式錯誤' });
      const bookings = await sb(
        `bookings?date=eq.${date}&order=start_time.asc&select=*`
      );
      const blocks = await sb(`blocks?date=eq.${date}&order=created_at.asc&select=*`);
      return res.status(200).json({ date, bookings, blocks });
    }

    if (action === 'upcoming') {
      const today = todayTaipei();
      const bookings = await sb(
        `bookings?date=gte.${today}&status=eq.booked&order=date.asc,start_time.asc&limit=100&select=*`
      );
      return res.status(200).json({ bookings });
    }

    if (action === 'setStatus') {
      const { id, status } = body;
      if (!id || !['booked', 'done', 'no_show', 'cancelled'].includes(status)) {
        return res.status(400).json({ error: '狀態錯誤' });
      }
      const updated = await sb(`bookings?id=eq.${id}`, {
        method: 'PATCH',
        body: { status },
      });
      return res.status(200).json({ booking: updated[0] });
    }

    if (action === 'manualBooking') {
      const { service_id, date, time, name, phone, nickname } = body;
      if (!service_id || !date || !time || !name || !phone) {
        return res.status(400).json({ error: '請填寫服務、日期、時間、姓名與電話' });
      }
      const rows = await sb(`services?id=eq.${service_id}&select=*`);
      if (!rows.length) return res.status(400).json({ error: '找不到這個服務項目' });
      const svc = rows[0];
      const startMin = toMin(time);
      const problem = await checkSlot(date, startMin, svc.duration_min);
      if (problem) return res.status(409).json({ error: problem });
      const inserted = await sb('bookings', {
        method: 'POST',
        body: {
          code: makeCode(),
          service_id: svc.id,
          service_name: svc.name,
          category: svc.category,
          date,
          start_time: toTime(startMin),
          duration_min: svc.duration_min,
          name: String(name).trim(),
          phone: String(phone).trim(),
          nickname: nickname ? String(nickname).trim() : null,
          status: 'booked',
        },
      });
      return res.status(200).json({ booking: inserted[0] });
    }

    if (action === 'addBlock') {
      const { date, start_time, end_time, reason } = body;
      if (!validDate(date)) return res.status(400).json({ error: '日期格式錯誤' });
      if ((start_time && !end_time) || (!start_time && end_time)) {
        return res.status(400).json({ error: '擋時段請填開始與結束時間，或都留空代表整天店休' });
      }
      if (start_time && toMin(end_time) <= toMin(start_time)) {
        return res.status(400).json({ error: '結束時間必須晚於開始時間' });
      }
      const inserted = await sb('blocks', {
        method: 'POST',
        body: {
          date,
          start_time: start_time || null,
          end_time: end_time || null,
          reason: reason ? String(reason).trim() : null,
        },
      });
      return res.status(200).json({ block: inserted[0] });
    }

    if (action === 'deleteBlock') {
      if (!body.id) return res.status(400).json({ error: '缺少 id' });
      await sb(`blocks?id=eq.${body.id}`, { method: 'DELETE', prefer: 'return=minimal' });
      return res.status(200).json({ ok: true });
    }

    if (action === 'services') {
      const services = await sb('services?order=sort.asc,created_at.asc&select=*');
      return res.status(200).json({ services });
    }

    if (action === 'saveService') {
      const { id, category, name, duration_min, price, sort, active } = body;
      if (!category || !name || !duration_min) {
        return res.status(400).json({ error: '請填分類、項目名稱與時間（分鐘）' });
      }
      const row = {
        category: String(category).trim(),
        name: String(name).trim(),
        duration_min: Number(duration_min),
        price: price === '' || price === null || price === undefined ? null : Number(price),
        active: active === undefined ? true : !!active,
      };
      // 沒帶 sort 就不動原本排序（以前會被重置成 0，改分類後位置就跑掉）
      if (sort !== undefined && sort !== null && sort !== '') row.sort = Number(sort);
      if (!(row.duration_min > 0)) return res.status(400).json({ error: '時間必須大於 0 分鐘' });
      let saved;
      if (id) {
        saved = await sb(`services?id=eq.${id}`, { method: 'PATCH', body: row });
      } else {
        if (row.sort === undefined) {
          // 新項目沒指定排序就排到最後
          const last = await sb('services?order=sort.desc&limit=1&select=sort');
          row.sort = (last.length ? Number(last[0].sort) || 0 : 0) + 1;
        }
        saved = await sb('services', { method: 'POST', body: row });
      }
      return res.status(200).json({ service: saved[0] });
    }

    if (action === 'reorderServices') {
      const order = body.order;
      if (!Array.isArray(order) || !order.length || order.some((x) => typeof x !== 'string' || !x)) {
        return res.status(400).json({ error: '排序資料錯誤' });
      }
      for (let i = 0; i < order.length; i++) {
        await sb(`services?id=eq.${order[i]}`, { method: 'PATCH', body: { sort: i + 1 } });
      }
      const services = await sb('services?order=sort.asc,created_at.asc&select=*');
      return res.status(200).json({ services });
    }

    if (action === 'deleteService') {
      if (!body.id) return res.status(400).json({ error: '缺少 id' });
      await sb(`services?id=eq.${body.id}`, { method: 'DELETE', prefer: 'return=minimal' });
      return res.status(200).json({ ok: true });
    }

    return res.status(400).json({ error: '未知操作' });
  } catch (e) {
    return sendError(res, e);
  }
};
