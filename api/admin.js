// 店家管理 API：需帶 x-admin-password（ADMIN_PASSWORD 或 ADMIN_PASSWORD_2）
const {
  sb, isAdmin, requireAdmin, toMin, toTime, validDate, todayTaipei, insertBooking, checkSlot, sendError,
} = require('./_lib');
const { notifyAdmins } = require('./_push');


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
      // 鈴鐺通知也要看得到取消：客人預約後很快取消時，另一位管理員若只查待服務
      // 就永遠看不到那筆。bookings 沒有 updated_at（取消時間），用兩個條件近似
      // 「最近取消」：近 7 天建立的，或預約日期在近 7 天內／未來的已取消預約。
      const since = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
      const weekAgo = new Date(Date.parse(today + 'T00:00:00Z') - 7 * 24 * 60 * 60 * 1000)
        .toISOString().slice(0, 10);
      const cancelledRecent = await sb(
        `bookings?status=eq.cancelled&created_at=gte.${encodeURIComponent(since)}&order=created_at.desc&limit=100&select=*`
      );
      const cancelledByDate = await sb(
        `bookings?status=eq.cancelled&date=gte.${weekAgo}&order=date.asc,start_time.asc&limit=100&select=*`
      );
      const byId = new Map(bookings.map((b) => [b.id, b]));
      for (const b of cancelledRecent.concat(cancelledByDate)) {
        if (!byId.has(b.id)) byId.set(b.id, b);
      }
      // 共用刪除：任一位管理員刪掉的通知記錄，另一位也要跟著消失。
      // 表還沒建（SQL 未跑）時不擋鈴鐺，先回空清單，刪除功能等建表後生效。
      let dismissed = [];
      try {
        dismissed = await sb(
          'bell_dismissed?order=dismissed_at.desc&limit=500&select=booking_id,status'
        );
      } catch (e) { dismissed = []; }
      return res.status(200).json({ bookings: Array.from(byId.values()), dismissed });
    }

    if (action === 'bellDismissed') {
      const dismissed = await sb(
        'bell_dismissed?order=dismissed_at.desc&limit=500&select=booking_id,status'
      );
      return res.status(200).json({ dismissed });
    }

    if (action === 'bellDismiss') {
      // 單筆或全部清除都走這裡：items = [{ id, status }, ...]
      // key 含狀態：刪掉「待服務」通知後客人取消，取消通知要重新跳出來。
      const items = Array.isArray(body.items) ? body.items : [];
      const seen = new Set();
      const rows = [];
      for (const it of items.slice(0, 200)) {
        const id = it && typeof it.id === 'string' ? it.id.trim() : '';
        const status = it && typeof it.status === 'string' ? it.status : 'booked';
        if (!id || id.length > 100) continue;
        if (!['booked', 'done', 'no_show', 'cancelled'].includes(status)) continue;
        const k = id + ':' + status;
        if (seen.has(k)) continue;
        seen.add(k);
        rows.push({ booking_id: id, status });
      }
      if (!rows.length) return res.status(400).json({ error: '沒有要刪除的通知記錄' });
      await sb('bell_dismissed?on_conflict=booking_id,status', {
        method: 'POST',
        prefer: 'resolution=ignore-duplicates,return=minimal',
        body: rows,
      });
      return res.status(200).json({ ok: true, dismissed: rows });
    }

    if (action === 'export') {
      // 匯出預約紀錄（給 Excel 存檔）：from/to 都可留空，留空 = 全部；
      // 只填一邊也可以（從某日起 / 到某日止）。分頁抓，避免超過 Supabase 預設 1000 筆被截斷。
      const from = body.from || null;
      const to = body.to || null;
      if ((from && !validDate(from)) || (to && !validDate(to))) {
        return res.status(400).json({ error: '日期格式錯誤' });
      }
      if (from && to && from > to) {
        return res.status(400).json({ error: '起始日期不能晚於結束日期' });
      }
      const filters = [];
      if (from) filters.push(`date=gte.${from}`);
      if (to) filters.push(`date=lte.${to}`);
      const cols = 'date,start_time,service_name,name,nickname,phone,code,status';
      const bookings = [];
      const PAGE = 1000;
      for (let offset = 0; offset < 20000; offset += PAGE) {
        const q = filters.concat([
          'order=date.asc,start_time.asc',
          `limit=${PAGE}`,
          `offset=${offset}`,
          `select=${cols}`,
        ]).join('&');
        const rows = await sb(`bookings?${q}`);
        bookings.push(...rows);
        if (rows.length < PAGE) break;
      }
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
      const problem = await checkSlot(date, startMin, svc.duration_min, null, { allowPast: true });
      if (problem) return res.status(409).json({ error: problem });
      const booking = await insertBooking({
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
      });
      const weekday = ['星期日','星期一','星期二','星期三','星期四','星期五','星期六'][new Date(booking.date + 'T00:00:00Z').getUTCDay()];
      const who = booking.nickname ? `${booking.name}（${booking.nickname}）` : booking.name;
      await notifyAdmins({
        title: '雅登：新預約（手動新增）',
        body: `${Number(booking.date.slice(5,7))}/${Number(booking.date.slice(8,10))}（${weekday}） ${booking.start_time} ${booking.service_name}・${who}・代碼 ${booking.code}`,
        url: '/admin.html',
        tag: `booking-${booking.id || booking.code}-manual`,
      }, body.exclude_endpoint || null).catch(() => {});
      return res.status(200).json({ booking });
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
