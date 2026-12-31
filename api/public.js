// 客人端 API：服務清單、可約時段、建立預約、查詢/取消預約
const {
  sb, toMin, toTime, overlaps, isSunday, validDate, insertBooking, normalizeCode, checkSlot, sendError, isPastSlot,
  OPEN_MIN, CLOSE_MIN,
} = require('./_lib');
const { notifyAdmins, vapidKeys } = require('./_push');

// 推播內容不放客人電話；推播失敗不影響預約結果
async function pushBooking(kind, b) {
  const weekday = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'][new Date(b.date + 'T00:00:00Z').getUTCDay()];
  const dateLabel = `${Number(b.date.slice(5, 7))}/${Number(b.date.slice(8, 10))}（${weekday}）`;
  const who = b.nickname ? `${b.name}（${b.nickname}）` : b.name;
  try {
    await notifyAdmins({
      title: kind === 'cancelled' ? '雅登：預約取消' : '雅登：新預約',
      body: `${dateLabel} ${b.start_time} ${b.service_name}・${who}・代碼 ${b.code}`,
      url: '/admin.html',
      tag: `booking-${b.id || b.code}-${kind}`,
    });
  } catch (e) { /* 推播壞掉也不能讓客人預約失敗 */ }
}

module.exports = async (req, res) => {
  try {
    if (req.method === 'GET') {
      const type = req.query.type;
      if (type === 'services') {
        const services = await sb(
          'services?active=eq.true&order=sort.asc,created_at.asc&select=id,category,name,duration_min,price'
        );
        return res.status(200).json({ services });
      }
      if (type === 'availability') {
        const date = req.query.date;
        const duration = Number(req.query.duration || 60);
        if (!validDate(date)) return res.status(400).json({ error: '日期格式錯誤' });
        if (isSunday(date)) return res.status(200).json({ closed: true, reason: '星期日公休', slots: [] });
        const bookings = await sb(
          `bookings?date=eq.${date}&status=eq.booked&select=start_time,duration_min`
        );
        const blocks = await sb(`blocks?date=eq.${date}&select=start_time,end_time,reason`);
        const fullDay = blocks.find((b) => !b.start_time || !b.end_time);
        if (fullDay) {
          return res.status(200).json({
            closed: true,
            reason: fullDay.reason ? `店休：${fullDay.reason}` : '當日店休',
            slots: [],
          });
        }
        const busy = bookings.map((b) => ({ start: toMin(b.start_time), dur: b.duration_min }));
        for (const bl of blocks) {
          const bs = toMin(bl.start_time);
          busy.push({ start: bs, dur: toMin(bl.end_time) - bs });
        }
        const slots = [];
        for (let t = OPEN_MIN; t + duration <= CLOSE_MIN; t += 30) {
          const taken = busy.some((b) => overlaps(t, duration, b.start, b.dur));
          const past = isPastSlot(date, t);
          slots.push({ time: toTime(t), available: !taken && !past, past });
        }
        return res.status(200).json({ closed: false, slots });
      }
      return res.status(400).json({ error: '未知查詢' });
    }

    if (req.method === 'POST') {
      const body = req.body || {};
      const action = body.action;

      if (action === 'create') {
        const { service_id, date, time, name, phone, nickname } = body;
        if (!service_id || !date || !time || !name || !phone) {
          return res.status(400).json({ error: '請填寫服務、日期、時間、姓名與電話' });
        }
        const rows = await sb(`services?id=eq.${service_id}&active=eq.true&select=*`);
        if (!rows.length) return res.status(400).json({ error: '找不到這個服務項目' });
        const svc = rows[0];
        const startMin = toMin(time);
        const problem = await checkSlot(date, startMin, svc.duration_min);
        if (problem) return res.status(409).json({ error: problem });

        // 代碼是日期-當日序號（例 1226-01），撞號自動重編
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
        await pushBooking('booked', booking);
        return res.status(200).json({
          booking: {
            code: booking.code,
            service_name: booking.service_name,
            date: booking.date,
            start_time: booking.start_time,
            duration_min: booking.duration_min,
            name: booking.name,
          },
        });
      }

      if (action === 'lookup' || action === 'cancel') {
        const { phone, code } = body;
        if (!phone || !code) return res.status(400).json({ error: '請填電話與預約代碼' });
        const rows = await sb(
          `bookings?phone=eq.${encodeURIComponent(String(phone).trim())}` +
          `&code=eq.${encodeURIComponent(normalizeCode(code))}` +
          `&select=id,code,service_name,date,start_time,duration_min,name,nickname,status`
        );
        if (!rows.length) return res.status(404).json({ error: '找不到這筆預約，請確認電話與代碼' });
        const b = rows[0];
        if (action === 'cancel') {
          if (b.status !== 'booked') return res.status(400).json({ error: '這筆預約已不是待服務狀態' });
          await sb(`bookings?id=eq.${b.id}`, {
            method: 'PATCH',
            body: { status: 'cancelled' },
          });
          b.status = 'cancelled';
          await sb(`customer_push?booking_id=eq.${b.id}`, { method: 'DELETE' }).catch(() => {});
          await pushBooking('cancelled', b);
        }
        return res.status(200).json({ booking: b });
      }

      if (action === 'remindPublicKey') {
        const keys = vapidKeys();
        if (!keys) return res.status(500).json({ error: '尚未設定推播金鑰' });
        return res.status(200).json({ publicKey: keys.pub });
      }

      // 客人開啟預約提醒：訂閱綁這筆預約（電話+代碼驗證），存 customer_push
      if (action === 'subscribeReminder') {
        const { phone, code, subscription } = body;
        if (!phone || !code || !subscription || typeof subscription.endpoint !== 'string'
          || !subscription.keys || !subscription.keys.p256dh || !subscription.keys.auth) {
          return res.status(400).json({ error: '訂閱資料不正確' });
        }
        let url;
        try { url = new URL(subscription.endpoint); } catch { return res.status(400).json({ error: '訂閱資料不正確' }); }
        if (url.protocol !== 'https:') return res.status(400).json({ error: '訂閱資料不正確' });
        const rows = await sb(
          `bookings?phone=eq.${encodeURIComponent(String(phone).trim())}` +
          `&code=eq.${encodeURIComponent(normalizeCode(code))}&status=eq.booked&select=id,code`
        );
        if (!rows.length) return res.status(404).json({ error: '找不到這筆待服務預約' });
        const b = rows[0];
        await sb('customer_push?on_conflict=booking_id,endpoint', {
          method: 'POST',
          prefer: 'resolution=merge-duplicates,return=minimal',
          body: {
            booking_id: b.id,
            phone: String(phone).trim(),
            code: b.code,
            endpoint: subscription.endpoint,
            p256dh: subscription.keys.p256dh,
            auth: subscription.keys.auth,
          },
        });
        return res.status(200).json({ ok: true });
      }

      return res.status(400).json({ error: '未知操作' });
    }

    return res.status(405).json({ error: '不支援的方法' });
  } catch (e) {
    return sendError(res, e);
  }
};
