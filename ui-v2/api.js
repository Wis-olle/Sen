/* Sen — api.js: lớp gọi /api dùng chung cho mọi màn app.
   Phiên = cookie HttpOnly cùng origin (cách A) → credentials:'same-origin', không lưu token.
   Lỗi = {error:{code,message}}, message tiếng Việt hiện thẳng. 401 → về login.html.
   Nạp TRƯỚC shell.js và script riêng của trang. */
(function () {
  const onLogin = /login(\.html)?$/.test(location.pathname);

  class ApiError extends Error {
    constructor(code, message, status, body) { super(message); this.name = 'ApiError'; this.code = code; this.status = status; this.body = body; }
  }

  /* body: đối tượng → JSON; FormData (tải tệp) → gửi nguyên, trình duyệt tự đặt boundary */
  async function api(path, { method = 'GET', body } = {}) {
    const form = typeof FormData !== 'undefined' && body instanceof FormData;
    let res;
    try {
      res = await fetch(path, {
        method, credentials: 'same-origin',
        headers: body && !form ? { 'Content-Type': 'application/json' } : undefined,
        body: form ? body : body ? JSON.stringify(body) : undefined,
      });
    } catch (_) {
      throw new ApiError('NETWORK_ERROR', 'Không kết nối được máy chủ. Kiểm tra mạng rồi thử lại.', 0, null);
    }
    const data = res.status === 204 ? {} : await res.json().catch(() => ({}));
    if (res.ok) return data;
    // hợp đồng: {error:{code,message}} — vẫn đọc được {error:"chuỗi"} để không vỡ khi backend chưa đổi khuôn
    const e = data && data.error || {};
    const code = e.code || (res.status === 401 ? 'UNAUTHENTICATED' : 'INTERNAL_ERROR');
    const message = e.message || (typeof (data && data.error) === 'string' ? data.error : 'Có lỗi xảy ra, thử lại sau.');
    if (res.status === 401 && code !== 'INVALID_CREDENTIALS' && !onLogin) location.replace('login.html');
    throw new ApiError(code, message, res.status, data);
  }

  /* Vòng poll việc nền: 2 000 ms, nghỉ khi tab ẩn (gọi lại ngay khi hiện), trần 240 lần (8 phút: free tier Gemini soạn bài ~1–3 phút,
     dựng bản đồ ~3–5 phút), dọn khi rời trang.
     ponytail: poll 2 s, đổi sang SSE nếu >20 người chờ đồng thời */
  function poll(jobId, onStep) {
    return new Promise((resolve, reject) => {
      let n = 0, id, vis;
      const stop = () => { clearInterval(id); removeEventListener('beforeunload', stop); document.removeEventListener('visibilitychange', vis); };
      const fail = err => { stop(); reject(err); };
      const tick = async () => {
        if (document.hidden) return;
        if (++n > 240) return fail(new ApiError('TIMEOUT', 'Chờ quá lâu chưa xong. Bấm “Thử lại”.', 0, null));
        let j;
        try { j = await api('/api/jobs/' + encodeURIComponent(jobId)); } catch (err) { return fail(err); }
        if (onStep) onStep(j);
        if (j.status === 'done') { stop(); resolve(j); }
        else if (j.status === 'error') fail(new ApiError((j.error || {}).code || 'INTERNAL_ERROR', (j.error || {}).message || 'Sinh bài thất bại.', 0, j));
      };
      vis = () => { if (!document.hidden) tick(); };
      document.addEventListener('visibilitychange', vis);
      addEventListener('beforeunload', stop);
      id = setInterval(tick, 2000);
      tick();
    });
  }

  const param = k => new URLSearchParams(location.search).get(k);

  const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  /* Biên tin cậy: trường `html` do AI sinh → chỉ giữ <b>, <code>, <a href>. Thẻ lạ bị bóc, chữ giữ lại. */
  const OK = { B: [], CODE: [], A: ['href', 'data-soon'] };
  const TAGS = 'a|b|i|u|s|em|strong|code|pre|kbd|samp|var|mark|small|sub|sup|br|hr|p|span|div|ul|ol|li|dl|dt|dd|h[1-6]|blockquote|table|thead|tbody|tfoot|tr|td|th|caption|img|svg|math|script|style|iframe|object|embed|link|meta|form|input|button|textarea|select|video|audio|source|template';
  const TAG_RE = new RegExp('<(?!\\/?(?:' + TAGS + ')(?:\\s*\\/?>|\\s+[a-z][\\w-]*\\s*(?:=|\\/?>|\\s)))', 'gi'); // thẻ thật: <b>, </code>, <a href=…>; còn a<b và… là chữ
  function safe(html) {
    const t = document.createElement('template');
    // "<" không mở một thẻ HTML thật (vd List<String>, Map<K, V>, a<b) là chữ của mã → giữ nguyên thay vì để trình duyệt nuốt thành thẻ lạ
    t.innerHTML = String(html == null ? '' : html).replace(TAG_RE, '&lt;');
    // querySelectorAll trả danh sách tĩnh theo thứ tự tài liệu: bóc cha xong vẫn duyệt tới con
    t.content.querySelectorAll('*').forEach(n => {
      const allow = OK[n.tagName];
      if (!allow) return n.replaceWith(...n.childNodes);
      [...n.attributes].forEach(a => { if (!allow.includes(a.name)) n.removeAttributeNode(a); });
      if (n.tagName === 'A' && /^\s*(javascript|data|vbscript):/i.test(n.getAttribute('href') || '')) n.removeAttribute('href');
    });
    return t.innerHTML;
  }

  /* Môn đang xem: ?course= trên URL → môn vừa xem trong phiên → môn mặc định của máy chủ. Gọi sau khi shell.js đã nạp. */
  const KEY = 'sen.courseId';
  const store = { get() { try { return sessionStorage.getItem(KEY); } catch (_) { return null; } }, set(v) { try { v ? sessionStorage.setItem(KEY, v) : sessionStorage.removeItem(KEY); } catch (_) {} } };
  const course = async () => {
    const p = param('course');
    if (p) { store.set(p); return p; }
    return store.get() || ((await (window.SEN && SEN.me)) || {}).activeCourseId || null;
  };

  /* Ô chọn môn đặt vào el; chỉ hiện khi có từ hai môn. Đổi môn → nạp lại trang với ?course=. */
  async function coursePicker(el) {
    if (!el) return;
    const [{ courses }, cur] = await Promise.all([api('/api/courses'), course()]).catch(() => [{ courses: [] }]);
    if (cur && courses.length && !courses.some(c => c.id === cur)) { store.set(null); location.replace(location.pathname); return; } // môn đã bị xóa
    if (courses.length < 2) return;
    el.innerHTML = '<select class="in in-sm" aria-label="Chọn môn học">' + courses.map(c => '<option value="' + esc(c.id) + '"' + (c.id === cur ? ' selected' : '') + '>' + esc(c.name) + '</option>').join('') + '</select>';
    el.firstChild.addEventListener('change', e => { location.href = location.pathname + '?course=' + encodeURIComponent(e.target.value); });
  }

  /* ảnh đại diện: bộ Notionists của Zoish (CC0) qua DiceBear, sinh từ seed */
  const avatarUrl = seed => "https://api.dicebear.com/9.x/notionists/svg?seed=" + encodeURIComponent(seed);
  /* màu nền ảnh (lớp .avbg-*): người dùng chọn; chưa chọn thì lấy theo seed để mỗi người một màu */
  const AV_BG = ['sky', 'mint', 'peach', 'lav', 'amber', 'sun'];
  const avatarBg = (seed, bg) => AV_BG.includes(bg) ? bg : AV_BG[[...String(seed)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % AV_BG.length];
  window.SEN_API = { avatarUrl, avatarBg, AV_BG, api, poll, param, safe, esc, ApiError, course, coursePicker, setCourse: store.set };

  /* Tự kiểm (mở console): SEN_API.check() — im lặng nếu bộ lọc HTML còn đúng */
  window.SEN_API.check = () => {
    const t = [
      ['<b>đậm</b> và <code>mã</code>', '<b>đậm</b> và <code>mã</code>'],
      ['<img src=x onerror=alert(1)>chữ', 'chữ'],
      ['<div><img onerror="x"></div>giữ', 'giữ'],
      ['<a href="#" data-soon onclick="x()">ôn</a>', '<a href="#" data-soon="">ôn</a>'],
      ['<a href="javascript:alert(1)">bẫy</a>', '<a>bẫy</a>'],
      ['<script>alert(1)<\/script>', 'alert(1)'],
      ['<code>List<String> ds</code>', '<code>List&lt;String&gt; ds</code>'],
      ['nếu a<b và <code>Map<K, V></code>', 'nếu a&lt;b và <code>Map&lt;K, V&gt;</code>'],
      ['dòng 1<br>dòng 2', 'dòng 1dòng 2'],
      ['<b>x</b> <a href="#">y</a> <img src=x onerror=alert(1)>', '<b>x</b> <a href="#">y</a> '],
    ];
    t.forEach(([i, o]) => { const g = safe(i); if (g !== o) console.error('safe() lệch:', i, '→', g, '· mong đợi', o); });
    return 'safe(): ' + t.length + ' ca đã chạy';
  };
})();
