// 共用工具：Supabase 連線、管理員驗證、時間與重疊判斷
const OPEN_MIN = 10 * 60; // 10:00
const CLOSE_MIN = 20 * 60; // 20:00

function env(name) {
  return process.env[name] || '';
}

async function sb(path, options = {}) {
  const url = env('SUPABASE_URL').replace(/\/$/, '');
  const key = env('SUPABASE_SERVICE_KEY');
  if (!url || !key) {
    const e = new Error('尚未設定 SUPABASE_URL / SUPABASE_SERVICE_KEY 環境變數');
    e.status = 500;
    throw e;
  }
  const res = await fetch(`${url}/rest/v1/${path}`, {
    method: options.method || 'GET',
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      Prefer: options.prefer || 'return=representation',
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const e = new Error((data && (data.message || data.hint)) || `Supabase 錯誤 ${res.status}`);
    e.status = res.status;
    throw e;
  }
  return data;
}

function isAdmin(req) {
  const pw = req.headers['x-admin-password'] || '';
  if (!pw) return false;
  const p1 = env('ADMIN_PASSWORD');
  const p2 = env('ADMIN_PASSWORD_2');
  return (p1 && pw === p1) || (p2 && pw === p2);
}

function requireAdmin(req, res) {
  if (!env('ADMIN_PASSWORD') && !env('ADMIN_PASSWORD_2')) {
    res.status(500).json({ error: '尚未設定 ADMIN_PASSWORD 環境變數' });
    return false;
  }
  if (!isAdmin(req)) {
    res.status(401).json({ error: '管理員密碼錯誤' });
    return false;
  }
  return true;
}

// "14:30" -> 870
function toMin(t) {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(t || ''));
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

// 870 -> "14:30"
function toTime(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

// 兩個時段是否重疊（結束時間等於開始時間不算重疊）
function overlaps(aStart, aDur, bStart, bDur) {
  return aStart < bStart + bDur && bStart < aStart + aDur;
}

function isSunday(dateStr) {
  // dateStr = YYYY-MM-DD，用 UTC 計算星期，避免時區誤差
  const d = new Date(`${dateStr}T00:00:00Z`);
  return d.getUTCDay() === 0;
}

function validDate(dateStr) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''));
}

// 台北今天日期 YYYY-MM-DD
function todayTaipei() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Taipei' }).format(new Date());
}

// 台北現在時間（當日分鐘數），例 14:04 -> 844
function nowTaipeiMin() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Taipei', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date());
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  return (get('hour') % 24) * 60 + get('minute');
}

// 今天且開始時間已到/已過 = 過去時段，不能預約
function isPastSlot(date, startMin) {
  return date === todayTaipei() && startMin !== null && startMin <= nowTaipeiMin();
}

function makeCode() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // 去掉易混淆字元
  let s = '';
  for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

// 預約代碼改為「日期-當日序號」，例：12/26 的預約是 1226-01、1226-02…
// 序號看預約日期（不是下訂日期），店家看代碼就知道那天第幾位客人。
// 取消的預約也算進去，序號不重用；舊的隨機代碼也計入當日筆數。
async function nextDailyCode(date) {
  const prefix = date.slice(5, 7) + date.slice(8, 10); // MMDD
  const rows = await sb(`bookings?date=eq.${date}&select=code`);
  let maxSeq = 0;
  for (const r of rows) {
    const m = new RegExp('^' + prefix + '-(\\d+)$').exec(String(r.code || ''));
    if (m) maxSeq = Math.max(maxSeq, Number(m[1]));
  }
  const seq = Math.max(rows.length, maxSeq) + 1;
  return `${prefix}-${String(seq).padStart(2, '0')}`;
}

// 用當日序號代碼建立預約；兩人同時預約撞號時重新編號重試（code 欄位 unique）
async function insertBooking(row) {
  let lastErr = null;
  for (let i = 0; i < 10; i++) {
    try {
      const inserted = await sb('bookings', {
        method: 'POST',
        body: { ...row, code: await nextDailyCode(row.date) },
      });
      return inserted[0];
    } catch (e) {
      lastErr = e;
      if (!/duplicate|unique/i.test(e.message || '')) throw e;
    }
  }
  throw lastErr;
}

// 查詢代碼正規化：122601 / 1226 1 / 1226-1 都認得 1226-01；舊隨機代碼轉大寫照查
function normalizeCode(code) {
  const c = String(code || '').trim().toUpperCase().replace(/\s+/g, '');
  const m = /^(\d{4})-?(\d{1,3})$/.exec(c);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}`;
  return c;
}

// 檢查某日期某時段是否可預約；回傳 null=可約，字串=不可約原因
async function checkSlot(date, startMin, durationMin, ignoreBookingId, opts) {
  if (!validDate(date)) return '日期格式錯誤';
  if (isSunday(date)) return '星期日公休';
  if (date < todayTaipei()) return '不能預約過去的日期';
  // 客人不能約今天已過的時段；店家手動新增（現場客補登）傳 allowPast 放行
  if (!(opts && opts.allowPast) && isPastSlot(date, startMin)) return '這個時段已經過去了，不能預約';
  if (startMin === null || startMin < OPEN_MIN || startMin + durationMin > CLOSE_MIN) {
    return '超出營業時間（10:00–20:00）';
  }
  const bookings = await sb(
    `bookings?date=eq.${date}&status=eq.booked&select=id,start_time,duration_min`
  );
  for (const b of bookings) {
    if (ignoreBookingId && b.id === ignoreBookingId) continue;
    if (overlaps(startMin, durationMin, toMin(b.start_time), b.duration_min)) {
      return '這個時段已被預約';
    }
  }
  const blocks = await sb(`blocks?date=eq.${date}&select=start_time,end_time,reason`);
  for (const bl of blocks) {
    if (!bl.start_time || !bl.end_time) return bl.reason ? `店休：${bl.reason}` : '當日店休';
    const bs = toMin(bl.start_time);
    const be = toMin(bl.end_time);
    if (overlaps(startMin, durationMin, bs, be - bs)) return '這個時段店家不開放預約';
  }
  return null;
}

function sendError(res, e) {
  res.status(e.status || 500).json({ error: e.message || '伺服器錯誤' });
}

module.exports = {
  OPEN_MIN, CLOSE_MIN, sb, isAdmin, requireAdmin,
  toMin, toTime, overlaps, isSunday, validDate, todayTaipei,
  makeCode, nextDailyCode, insertBooking, normalizeCode, checkSlot, sendError,
  nowTaipeiMin, isPastSlot,
};
