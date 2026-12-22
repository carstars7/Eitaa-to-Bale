/* ============================================================
 * 05-ui.js — setup wizard (Persian, RTL) + JSON API
 * The whole configuration happens from a phone browser:
 *   1. log in with the Eitaa self account (code arrives in the Eitaa app)
 *   2. save the Bale bot token
 *   3. pair Eitaa channels with Bale channels
 * ============================================================ */
'use strict';

const SETUP_HTML = `<!doctype html>
<html lang="fa" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>همگام‌ساز ایتا به بله</title>
<style>
:root { --bg:#0e1b17; --card:#16281f; --line:#27443a; --acc:#2ecc8f; --acc2:#1d7f5c; --txt:#e8fff5; --dim:#9fc7b8; --err:#ff7a7a; --warn:#ffd166; }
* { box-sizing:border-box; }
body { margin:0; font-family:Vazirmatn,Tahoma,system-ui,sans-serif; background:var(--bg); color:var(--txt); }
.wrap { max-width:640px; margin:0 auto; padding:16px; }
header { text-align:center; padding:22px 8px 10px; }
header h1 { font-size:22px; margin:0 0 6px; }
header p { color:var(--dim); margin:0; font-size:14px; }
section { background:var(--card); border:1px solid var(--line); border-radius:14px; padding:16px; margin:14px 0; }
h2 { font-size:17px; margin:0 0 4px; }
h2 .step { display:inline-block; background:var(--acc2); border-radius:8px; padding:1px 9px; margin-left:6px; font-size:14px; }
p.hint { color:var(--dim); font-size:13px; margin:6px 0 12px; line-height:1.9; }
label { display:block; font-size:13px; color:var(--dim); margin:10px 0 4px; }
input[type=text],input[type=password],input[type=tel] { width:100%; padding:11px 12px; border-radius:10px; border:1px solid var(--line); background:#0c2018; color:var(--txt); font-size:15px; }
input:focus { outline:2px solid var(--acc2); }
.row { display:flex; gap:8px; }
.row > * { flex:1; }
button { padding:11px 16px; border-radius:10px; border:0; background:var(--acc); color:#06281c; font-weight:700; font-size:15px; cursor:pointer; }
button.sec { background:#24473a; color:var(--txt); }
button.danger { background:#5a2430; color:#ffd7dd; }
button:disabled { opacity:.5; cursor:default; }
.btns { display:flex; gap:8px; margin-top:14px; flex-wrap:wrap; }
.box { border:1px solid var(--line); border-radius:10px; padding:10px 12px; margin:10px 0; font-size:14px; }
.ok { color:var(--acc); }
.bad { color:var(--err); }
.warn { color:var(--warn); }
.mono { direction:ltr; text-align:left; font-family:monospace; font-size:12px; word-break:break-all; background:#0c2018; padding:8px; border-radius:8px; }
ul.list { list-style:none; padding:0; margin:0; }
ul.list li { display:flex; align-items:center; gap:8px; padding:9px 10px; border:1px solid var(--line); border-radius:10px; margin:8px 0; }
ul.list li .grow { flex:1; }
.arrow { color:var(--acc); }
.tag { font-size:12px; background:#204034; padding:2px 9px; border-radius:99px; color:var(--dim); }
.spinner { display:none; margin-top:10px; color:var(--dim); font-size:13px; }
textarea { width:100%; min-height:70px; padding:10px; border-radius:10px; border:1px solid var(--line); background:#0c2018; color:var(--txt); font-size:13px; }
footer { text-align:center; color:var(--dim); font-size:12px; padding:18px 0 30px; line-height:2; }
.checkline { display:flex; gap:8px; align-items:center; margin-top:10px; font-size:13px; color:var(--dim); }
.checkline input { width:auto; }
</style>
</head>
<body>
<div class="wrap">
<header>
  <h1>🔄 همگام‌ساز خودکار ایتا ← بله</h1>
  <p>پیام‌های کانال ایتا، خودکار در کانال بله منتشر می‌شود</p>
</header>

<section id="gate">
  <h2>ورود به تنظیمات</h2>
  <p class="hint" id="gateHint">برای جلوگیری از دسترسی دیگران، یک رمز انتخاب کنید.</p>
  <label>رمز تنظیمات</label>
  <input type="password" id="gateKey" autocomplete="off">
  <div class="btns"><button id="gateBtn">ورود / ثبت رمز</button></div>
  <div class="spinner" id="gateSpin">لطفاً صبر کنید…</div>
  <div id="gateMsg" class="box" style="display:none"></div>
</section>

<div id="app" style="display:none">

<section>
  <h2><span class="step">۱</span>ورود با اکانت ایتا</h2>
  <p class="hint">شماره‌ی اکانت ایتای خود را وارد کنید. کد تایید به <b>اپلیکیشن ایتا</b> (همین اکانت) ارسال می‌شود.</p>
  <div id="loginDone" class="box" style="display:none"></div>
  <div id="loginForm">
    <label>شماره‌ی موبایل (مثلاً ۰۹۱۲۳۴۵۶۷۸۹)</label>
    <input type="tel" id="phone" dir="ltr" placeholder="09123456789">
    <div class="btns"><button id="sendCodeBtn">ارسال کد تایید</button></div>
    <div id="codeForm" style="display:none">
      <label>کد دریافت‌شده در اپ ایتا</label>
      <input type="text" id="code" dir="ltr" inputmode="numeric">
      <div class="btns"><button id="signInBtn">ورود</button><button class="sec" id="resendBtn">ارسال دوباره‌ی کد</button></div>
    </div>
    <div id="signupForm" style="display:none">
      <label>نام</label><input type="text" id="firstName">
      <label>نام خانوادگی (اختیاری)</label><input type="text" id="lastName">
      <div class="btns"><button id="signUpBtn">ساخت اکانت و ورود</button></div>
    </div>
    <div id="pwdForm" style="display:none">
      <label>رمز دوم اکانت ایتا (احراز هویت دومرحله‌ای)</label>
      <input type="password" id="eitaaPwd" autocomplete="off">
      <div class="btns"><button id="pwdBtn">تایید رمز</button></div>
    </div>
    <div class="spinner" id="loginSpin"></div>
    <div id="loginMsg" class="box" style="display:none"></div>
  </div>
</section>

<section>
  <h2><span class="step">۲</span>بازوی بله</h2>
  <p class="hint">در بله به <b>@botfather</b> بروید، یک بازو بسازید و توکن آن را اینجا وارد کنید. سپس بازو را در کانال بله‌ی مقصد <b>مدیر</b> کنید.</p>
  <label>توکن بازو (مثل 123456:ABC...)</label>
  <input type="text" id="baleToken" dir="ltr">
  <div class="btns">
    <button id="saveTokenBtn">ذخیره‌ی توکن</button>
    <button class="sec" id="testBaleBtn">ارسال پیام تست</button>
  </div>
  <div class="spinner" id="baleSpin"></div>
  <div id="baleMsg" class="box" style="display:none"></div>
</section>

<section>
  <h2><span class="step">۳</span>کانال‌ها</h2>
  <p class="hint">هر کانال ایتا را با کانال متناظرش در بله جفت کنید. کانال‌ها باید عمومی باشند.</p>
  <ul class="list" id="chList"></ul>
  <label>کانال ایتا (آیدی یا لینک)</label>
  <input type="text" id="chEitaa" dir="ltr" placeholder="@mychannel یا https://eitaa.me/mychannel">
  <label>کانال بله (آیدی یا @username)</label>
  <input type="text" id="chBale" dir="ltr" placeholder="@mybalechannel">
  <div class="checkline"><input type="checkbox" id="chBackfill"><label for="chBackfill" style="margin:0">پیام‌های قبلی کانال هم ارسال شوند (از قدیمی‌ترین)</label></div>
  <div class="btns">
    <button id="addChBtn">افزودن جفت کانال</button>
  </div>
  <div class="spinner" id="chSpin"></div>
  <div id="chMsg" class="box" style="display:none"></div>
</section>

<section>
  <h2><span class="step">۴</span>وضعیت و تنظیمات</h2>
  <div class="btns">
    <button id="runBtn">همگام‌سازی همین حالا</button>
    <button class="sec" id="refreshBtn">تازه‌سازی وضعیت</button>
    <button class="danger" id="logoutBtn">خروج از اکانت ایتا</button>
  </div>
  <label>شناسه‌ی چت بله برای اعلان خطاها (اختیاری — مثلاً چت شخصی خودتان با بازو)</label>
  <input type="text" id="adminChat" dir="ltr" placeholder="@username یا عدد">
  <div class="btns"><button class="sec" id="saveAdminBtn">ذخیره</button></div>
  <label>گزارش اخیر</label>
  <textarea id="logBox" readonly></textarea>
  <div class="spinner" id="stSpin"></div>
  <div id="stMsg" class="box" style="display:none"></div>
</section>

</div>
<footer>
  اجرا روی Cloudflare Workers — بدون نیاز به کامپیوتر شخصی<br>
  تغییرات هر ۱ دقیقه به‌صورت خودکار اعمال می‌شود
</footer>
</div>

<script>
(function () {
  var KEY = sessionStorage.getItem('e2b_key') || '';
  var $ = function (id) { return document.getElementById(id); };
  var phoneNorm = function (v) {
    var d = String(v || '').replace(/[^\\d]/g, '');
    if (d.indexOf('00') === 0) d = d.slice(2);
    if (d.indexOf('0') === 0) d = '98' + d.slice(1);
    else if (d.length === 10 && d.indexOf('9') === 0) d = '98' + d;
    return d;
  };
  function show(el, html, cls) {
    el.style.display = 'block';
    el.className = 'box ' + (cls || '');
    el.innerHTML = html;
  }
  function spin(el, txt) {
    el.style.display = txt ? 'block' : 'none';
    el.textContent = txt || '';
  }
  function api(path, body, method) {
    return fetch('/api/' + path, {
      method: method || (body ? 'POST' : 'GET'),
      headers: { 'Content-Type': 'application/json', 'X-Key': KEY },
      body: body ? JSON.stringify(body) : undefined
    }).then(function (r) { return r.json(); });
  }
  function errText(e) {
    return (e && (e.message || e.error || e.description)) || String(e);
  }

  /* ---------- gate ---------- */
  function needGate(msg, needPin) {
    $('gate').style.display = 'block';
    $('app').style.display = 'none';
    $('gateHint').textContent = needPin
      ? 'این اولین ورود است. یک رمز دلخواه انتخاب و جایی یادداشت کنید.'
      : 'رمز تنظیمات را وارد کنید.';
    if (msg) show($('gateMsg'), msg, 'bad');
  }
  $('gateBtn').onclick = function () {
    var key = $('gateKey').value.trim();
    if (!key) return show($('gateMsg'), 'یک رمز وارد کنید', 'bad');
    spin($('gateSpin'), 'در حال بررسی…');
    api('unlock', { key: key }).then(function (r) {
      spin($('gateSpin'), '');
      if (r.ok) {
        KEY = key;
        sessionStorage.setItem('e2b_key', KEY);
        $('gate').style.display = 'none';
        $('app').style.display = 'block';
        refresh();
      } else {
        show($('gateMsg'), errText(r), 'bad');
      }
    }).catch(function (e) { spin($('gateSpin'), ''); show($('gateMsg'), errText(e), 'bad'); });
  };

  /* ---------- login ---------- */
  var lastHash = '';
  $('sendCodeBtn').onclick = function () {
    var phone = phoneNorm($('phone').value);
    if (phone.length < 10) return show($('loginMsg'), 'شماره نادرست است', 'bad');
    spin($('loginSpin'), 'در حال ارسال کد…');
    api('eitaa/send-code', { phone: phone }).then(function (r) {
      spin($('loginSpin'), '');
      if (r.ok) {
        lastHash = r.phone_code_hash;
        $('codeForm').style.display = 'block';
        show($('loginMsg'), 'کد به اپ ایتا ارسال شد. نوع: ' + (r.type || ''), 'ok');
      } else show($('loginMsg'), errText(r), 'bad');
    }).catch(function (e) { spin($('loginSpin'), ''); show($('loginMsg'), errText(e), 'bad'); });
  };
  $('resendBtn').onclick = function () { $('sendCodeBtn').click(); };
  $('signInBtn').onclick = function () {
    var phone = phoneNorm($('phone').value);
    spin($('loginSpin'), 'در حال ورود…');
    api('eitaa/sign-in', { phone: phone, code: $('code').value.trim(), hash: lastHash }).then(function (r) {
      spin($('loginSpin'), '');
      if (r.ok) { show($('loginMsg'), '✅ ورود موفق', 'ok'); refresh(); }
      else if (r.need_password) {
        $('pwdForm').style.display = 'block';
        show($('loginMsg'), 'این اکانت رمز دوم دارد. رمز را وارد کنید.', 'warn');
      } else if (r.need_signup) {
        $('signupForm').style.display = 'block';
        show($('loginMsg'), 'این شماره ثبت نشده. نام را وارد کنید تا اکانت ساخته شود.', 'warn');
      } else show($('loginMsg'), errText(r), 'bad');
    }).catch(function (e) { spin($('loginSpin'), ''); show($('loginMsg'), errText(e), 'bad'); });
  };
  $('signUpBtn').onclick = function () {
    var phone = phoneNorm($('phone').value);
    spin($('loginSpin'), 'در حال ساخت اکانت…');
    api('eitaa/sign-up', {
      phone: phone, code: $('code').value.trim(), hash: lastHash,
      first_name: $('firstName').value.trim() || 'User', last_name: $('lastName').value.trim()
    }).then(function (r) {
      spin($('loginSpin'), '');
      if (r.ok) { show($('loginMsg'), '✅ اکانت ساخته و وارد شد', 'ok'); refresh(); }
      else show($('loginMsg'), errText(r), 'bad');
    }).catch(function (e) { spin($('loginSpin'), ''); show($('loginMsg'), errText(e), 'bad'); });
  };
  $('pwdBtn').onclick = function () {
    spin($('loginSpin'), 'در حال محاسبه‌ی رمز (چند ثانیه طول می‌کشد)…');
    api('eitaa/get-password').then(function (pw) {
      if (!pw.ok) throw pw;
      return srpCompute($('eitaaPwd').value, pw).then(function (chk) {
        return api('eitaa/check-password', chk);
      });
    }).then(function (r) {
      spin($('loginSpin'), '');
      if (r.ok) { show($('loginMsg'), '✅ ورود با رمز دوم موفق', 'ok'); refresh(); }
      else show($('loginMsg'), errText(r), 'bad');
    }).catch(function (e) { spin($('loginSpin'), ''); show($('loginMsg'), errText(e), 'bad'); });
  };

  /* ---------- SRP-2048 in the browser (same math as the Eitaa web client) ---------- */
  function b64d(s) { var b = atob(s), u = new Uint8Array(b.length); for (var i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; }
  function b64e(u) { var s = ''; for (var i = 0; i < u.length; i++) s += String.fromCharCode(u[i]); return btoa(s); }
  function toHex(u) { var s = ''; for (var i = 0; i < u.length; i++) s += u[i].toString(16).padStart(2, '0'); return s; }
  function i2b(v, size) {
    var hex = v.toString(16);
    if (hex.length % 2) hex = '0' + hex;
    var body = new Uint8Array(hex.length / 2);
    for (var i = 0; i < body.length; i++) body[i] = parseInt(hex.substr(i * 2, 2), 16);
    var out = new Uint8Array(size);
    var n = Math.min(body.length, size);
    out.set(body.subarray(0, n), size - n);
    return out;
  }
  function b2i(u) { var h = toHex(u); return h ? BigInt('0x' + h) : 0n; }
  function bitLen(v) { return v.toString(2).length; }
  function modPow(b, e, m) {
    b = ((b % m) + m) % m; var r = 1n;
    while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; }
    return r;
  }
  function sha256() {
    var parts = arguments, total = 0, i;
    for (i = 0; i < parts.length; i++) total += parts[i].length;
    var buf = new Uint8Array(total), o = 0;
    for (i = 0; i < parts.length; i++) { buf.set(parts[i], o); o += parts[i].length; }
    return crypto.subtle.digest('SHA-256', buf).then(function (d) { return new Uint8Array(d); });
  }
  function srpCompute(password, pw) {
    var salt1 = b64d(pw.algo.salt1), salt2 = b64d(pw.algo.salt2), pB = b64d(pw.algo.p), g = BigInt(pw.algo.g);
    var B = b64d(pw.srp_B);
    var pwBytes = new TextEncoder().encode(password);
    var p = b2i(pB), Bi = b2i(B);
    if (Bi <= 0n || Bi >= p) return Promise.reject(new Error('bad srp_B'));
    var p_b = i2b(p, 256), g_b = i2b(g, 256), B_b = i2b(Bi, 256);
    return sha256(salt1, pwBytes, salt1)
      .then(function (ph1) { return sha256(salt2, ph1, salt2); })
      .then(function (ph2) {
        return crypto.subtle.importKey('raw', ph2, 'PBKDF2', false, ['deriveBits']).then(function (key) {
          return crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-512', salt: salt1, iterations: 100000 }, key, 512);
        });
      })
      .then(function (dk) { return sha256(salt2, new Uint8Array(dk), salt2); })
      .then(function (xBytes) {
        var x = b2i(xBytes);
        var aBytes = new Uint8Array(256), a, A, A_b;
        while (true) {
          crypto.getRandomValues(aBytes);
          a = b2i(aBytes);
          A = modPow(g, a, p);
          A_b = i2b(A, 256);
          if (bitLen(A) >= 1984 && bitLen(p - A) >= 1984) break;
        }
        return sha256(p_b, g_b).then(function (kb) {
          var k = b2i(kb);
          var kg_x = (k * modPow(g, x, p)) % p;
          return sha256(A_b, B_b).then(function (ub) {
            var u = b2i(ub);
            if (u <= 0n) throw new Error('bad u');
            var g_b_minus = ((Bi - kg_x) % p + p) % p;
            var S = modPow(g_b_minus, a + u * x, p);
            return sha256(i2b(S, 256)).then(function (K) {
              return Promise.all([sha256(p_b), sha256(g_b), sha256(salt1), sha256(salt2)]).then(function (arr) {
                var xor = new Uint8Array(32);
                for (var j = 0; j < 32; j++) xor[j] = arr[0][j] ^ arr[1][j];
                return sha256(xor, arr[2], arr[3], A_b, B_b, K).then(function (M1) {
                  return { srp_id: String(pw.srp_id), A: b64e(A_b), M1: b64e(M1) };
                });
              });
            });
          });
        });
      });
  }

  /* ---------- bale token ---------- */
  $('saveTokenBtn').onclick = function () {
    spin($('baleSpin'), 'در حال بررسی توکن…');
    api('bale/token', { token: $('baleToken').value.trim() }).then(function (r) {
      spin($('baleSpin'), '');
      if (r.ok) show($('baleMsg'), '✅ توکن ذخیره شد. بازو: ' + (r.bot || ''), 'ok');
      else show($('baleMsg'), errText(r), 'bad');
    }).catch(function (e) { spin($('baleSpin'), ''); show($('baleMsg'), errText(e), 'bad'); });
  };
  $('testBaleBtn').onclick = function () {
    spin($('baleSpin'), 'در حال ارسال…');
    api('test/bale', {}).then(function (r) {
      spin($('baleSpin'), '');
      if (r.ok) show($('baleMsg'), '✅ پیام تست در کانال بله ارسال شد', 'ok');
      else show($('baleMsg'), errText(r), 'bad');
    }).catch(function (e) { spin($('baleSpin'), ''); show($('baleMsg'), errText(e), 'bad'); });
  };

  /* ---------- channels ---------- */
  function renderChannels(chs) {
    var ul = $('chList');
    ul.innerHTML = '';
    if (!chs || !chs.length) {
      ul.innerHTML = '<li><span class="grow" style="color:var(--dim)">هنوز کانالی اضافه نشده است</span></li>';
      return;
    }
    chs.forEach(function (c) {
      var li = document.createElement('li');
      li.innerHTML = '<span class="grow"><b>' + c.eitaa + '</b> <span class="arrow">←</span> <b>' + c.bale + '</b><br><span class="tag">' + (c.title || '') + '</span></span>';
      var testBtn = document.createElement('button');
      testBtn.className = 'sec';
      testBtn.textContent = 'تست';
      testBtn.onclick = function () {
        spin($('chSpin'), 'در حال تست…');
        api('test/eitaa', { id: c.id }).then(function (r) {
          spin($('chSpin'), '');
          if (r.ok) show($('chMsg'), '✅ اتصال برقرار است. آخرین پیام: ' + r.preview, 'ok');
          else show($('chMsg'), errText(r), 'bad');
        });
      };
      var delBtn = document.createElement('button');
      delBtn.className = 'danger';
      delBtn.textContent = 'حذف';
      delBtn.onclick = function () {
        if (!confirm('این جفت کانال حذف شود؟')) return;
        api('channels/del', { id: c.id }).then(function () { refresh(); });
      };
      li.appendChild(testBtn);
      li.appendChild(delBtn);
      ul.appendChild(li);
    });
  }
  $('addChBtn').onclick = function () {
    spin($('chSpin'), 'در حال افزودن…');
    api('channels/add', {
      eitaa: $('chEitaa').value.trim(),
      bale: $('chBale').value.trim(),
      backfill: $('chBackfill').checked
    }).then(function (r) {
      spin($('chSpin'), '');
      if (r.ok) { show($('chMsg'), '✅ کانال اضافه شد', 'ok'); $('chEitaa').value = ''; $('chBale').value = ''; refresh(); }
      else show($('chMsg'), errText(r), 'bad');
    }).catch(function (e) { spin($('chSpin'), ''); show($('chMsg'), errText(e), 'bad'); });
  };

  /* ---------- status ---------- */
  $('runBtn').onclick = function () {
    spin($('stSpin'), 'در حال همگام‌سازی…');
    api('run-once', {}).then(function (r) {
      spin($('stSpin'), '');
      if (r.ok) show($('stMsg'), '✅ همگام‌سازی انجام شد' + (r.notes && r.notes.length ? '<br>' + r.notes.join('<br>') : ''), 'ok');
      else show($('stMsg'), errText(r), 'bad');
      refresh();
    }).catch(function (e) { spin($('stSpin'), ''); show($('stMsg'), errText(e), 'bad'); });
  };
  $('refreshBtn').onclick = function () { spin($('stSpin'), 'در حال دریافت…'); refresh(); };
  $('saveAdminBtn').onclick = function () {
    api('settings', { adminChat: $('adminChat').value.trim() }).then(function (r) {
      if (r.ok) show($('stMsg'), '✅ ذخیره شد', 'ok');
      else show($('stMsg'), errText(r), 'bad');
    });
  };
  $('logoutBtn').onclick = function () {
    if (!confirm('از اکانت ایتا خارج شوید؟')) return;
    api('eitaa/logout', {}).then(function () { refresh(); });
  };

  function refresh() {
    api('status').then(function (r) {
      spin($('stSpin'), '');
      if (!r.ok) {
        if (r.need_key) { needGate('', r.need_pin); return; }
        show($('stMsg'), errText(r), 'bad');
        return;
      }
      $('gate').style.display = 'none';
      $('app').style.display = 'block';
      if (r.session && r.session.phone) {
        $('loginDone').style.display = 'block';
        $('loginDone').innerHTML = '✅ وارد شده با شماره <b dir="ltr">' + r.session.phone + '</b><br><span class="mono">' + (r.session.backup || '') + '</span>';
        $('loginForm').style.display = 'none';
      } else {
        $('loginDone').style.display = 'none';
        $('loginForm').style.display = 'block';
      }
      if (r.baleToken) $('baleToken').placeholder = 'توکن ذخیره شده ✓';
      renderChannels(r.channels);
      $('adminChat').value = r.adminChat || '';
      $('logBox').value = (r.log || []).map(function (x) { return x.t + ' — ' + x.m; }).join('\\n') || '(خالی)';
    }).catch(function (e) {
      spin($('stSpin'), '');
      show($('stMsg'), errText(e), 'bad');
    });
  }

  api('ping').then(function (r) {
    if (r.has_pin || r.need_key) {
      if (KEY) refresh(); else needGate('', !r.has_pin);
    } else {
      needGate('', true);
    }
  });
})();
</script>
</body>
</html>`;

/* ---------------- API ---------------- */

async function apiSha256Hex(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function apiAuth(env, state, key) {
  if (env.SETUP_KEY) return key === env.SETUP_KEY;
  if (!state || !state.pinHash) return false;
  if (!key) return false;
  return (await apiSha256Hex(key)) === state.pinHash;
}

function jsonResp(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function loginCtx(env, state) {
  if (!state.session) state.session = { token: '', imei: '', phone: '' };
  const session = state.session;
  const subBudget = { external: 30 };
  session.onTokenChange = async (token) => {
    state.session.token = token;
    await saveState(env, state);
  };
  return { session, subBudget };
}

function normalizeIranPhone(digits) {
  if (!digits) return null;
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('0')) digits = '98' + digits.slice(1);
  else if (digits.length === 10 && digits.startsWith('9')) digits = '98' + digits;
  return digits;
}

function passwordToWire(pw) {
  return {
    ok: true,
    has_password: !!pw.has_password,
    hint: pw.hint || '',
    algo:
      pw.current_algo && pw.current_algo._ === 'passwordKdfAlgoSHA256SHA256PBKDF2HMACSHA512iter100000SHA256ModPow'
        ? {
            salt1: b64encode(pw.current_algo.salt1),
            salt2: b64encode(pw.current_algo.salt2),
            g: pw.current_algo.g,
            p: b64encode(pw.current_algo.p),
          }
        : null,
    srp_B: pw.srp_B ? b64encode(pw.srp_B) : null,
    srp_id: pw.srp_id != null ? String(pw.srp_id) : null,
  };
}

async function handleApi(request, env, path) {
  const state = (await loadState(env)) || { pinHash: null, session: null, baleToken: '', channels: [], chunkSize: 1048576, adminChat: '' };
  const key = request.headers.get('X-Key') || '';
  const body = request.method === 'POST' ? await request.json().catch(() => ({})) : {};

  /* public endpoints */
  if (path === 'ping') {
    return jsonResp({
      ok: true,
      has_pin: !!((state && state.pinHash) || env.SETUP_KEY),
      need_key: !!env.SETUP_KEY,
    });
  }
  if (path === 'unlock') {
    if (env.SETUP_KEY) {
      const ok = body.key === env.SETUP_KEY;
      return jsonResp(ok ? { ok: true } : { ok: false, error: 'رمز نادرست است' });
    }
    if (!state.pinHash) {
      if (!body.key || String(body.key).length < 4) {
        return jsonResp({ ok: false, error: 'رمز باید حداقل ۴ کاراکتر باشد' });
      }
      state.pinHash = await apiSha256Hex(String(body.key));
      await saveState(env, state);
      return jsonResp({ ok: true });
    }
    const ok = (await apiSha256Hex(String(body.key || ''))) === state.pinHash;
    return jsonResp(ok ? { ok: true } : { ok: false, error: 'رمز نادرست است' });
  }

  /* everything else needs the key */
  if (!(await apiAuth(env, state, key))) {
    return jsonResp({ ok: false, need_key: true, need_pin: !state.pinHash }, 401);
  }

  if (path === 'status') {
    let ring = [];
    try {
      ring = JSON.parse((await env.MIRROR.get(KV_LOG)) || '[]');
    } catch (e) {}
    let sts = null;
    try {
      sts = JSON.parse((await env.MIRROR.get(KV_STS)) || 'null');
    } catch (e) {}
    return jsonResp({
      ok: true,
      session: state.session && state.session.phone
        ? { phone: state.session.phone, backup: 'session:' + b64encode(new TextEncoder().encode(JSON.stringify({ t: state.session.token, i: state.session.imei }))) }
        : null,
      baleToken: !!state.baleToken,
      channels: (state.channels || []).map((c) => ({ id: c.id, eitaa: c.eitaa, bale: c.bale, title: c.title || '' })),
      adminChat: state.adminChat || '',
      log: ring.slice(-15),
      status: sts,
    });
  }

  if (path === 'eitaa/send-code') {
    const phone = normalizeIranPhone(eitaaParsePhone(body.phone));
    if (!phone) return jsonResp({ ok: false, error: 'شماره نادرست است' });
    const { session, subBudget } = loginCtx(env, state);
    try {
      const r = await eitaaSendCode(session, phone, { session, subBudget });
      state.session.phone = phone;
      await saveState(env, state);
      return jsonResp({ ok: true, phone_code_hash: r.phone_code_hash, type: r.type });
    } catch (e) {
      return jsonResp({ ok: false, error: String((e && e.message) || e) });
    }
  }

  if (path === 'eitaa/sign-in' || path === 'eitaa/sign-up') {
    const phone = normalizeIranPhone(eitaaParsePhone(body.phone));
    const { session, subBudget } = loginCtx(env, state);
    try {
      let result;
      if (path === 'eitaa/sign-in') {
        result = await eitaaInvoke(encSignIn(phone, String(body.hash || ''), String(body.code || '')), { session, subBudget });
      } else {
        result = await eitaaInvoke(
          encSignUp(phone, String(body.hash || ''), String(body.code || ''), String(body.first_name || 'User'), String(body.last_name || '')),
          { session, subBudget }
        );
      }
      if (result._ === 'auth.authorizationSignUpRequired') {
        return jsonResp({ ok: false, need_signup: true });
      }
      if (result._ !== 'auth.authorization') {
        return jsonResp({ ok: false, error: 'پاسخ نامشخص: ' + result._ });
      }
      state.session.phone = phone;
      await saveState(env, state);
      return jsonResp({ ok: true, user: (result.user && (result.user.first_name || result.user.id)) || '' });
    } catch (e) {
      const text = String((e && e.text) || (e && e.message) || e);
      if (/SESSION_PASSWORD_NEEDED/i.test(text)) return jsonResp({ ok: false, need_password: true });
      return jsonResp({ ok: false, error: text });
    }
  }

  if (path === 'eitaa/get-password') {
    const { session, subBudget } = loginCtx(env, state);
    try {
      const pw = await eitaaInvoke(encGetPassword(), { session, subBudget });
      return jsonResp(passwordToWire(pw));
    } catch (e) {
      return jsonResp({ ok: false, error: String((e && e.message) || e) });
    }
  }

  if (path === 'eitaa/check-password') {
    const { session, subBudget } = loginCtx(env, state);
    try {
      const result = await eitaaInvoke(
        encCheckPassword(body.srp_id, b64decode(body.A), b64decode(body.M1)),
        { session, subBudget }
      );
      if (result._ !== 'auth.authorization') {
        return jsonResp({ ok: false, error: 'پاسخ نامشخص: ' + result._ });
      }
      await saveState(env, state);
      return jsonResp({ ok: true });
    } catch (e) {
      return jsonResp({ ok: false, error: String((e && e.text) || (e && e.message) || e) });
    }
  }

  if (path === 'eitaa/logout') {
    const { session, subBudget } = loginCtx(env, state);
    try {
      await eitaaInvoke(encLogOut(), { session, subBudget });
    } catch (e) {
      /* ignore */
    }
    state.session = null;
    await saveState(env, state);
    return jsonResp({ ok: true });
  }

  if (path === 'bale/token') {
    const token = String(body.token || '').trim();
    if (!/^\d+:[A-Za-z0-9_-]+$/.test(token)) {
      return jsonResp({ ok: false, error: 'فرمت توکن درست نیست' });
    }
    try {
      const me = await baleCall(token, 'getMe', {}, { external: 3 });
      state.baleToken = token;
      await saveState(env, state);
      return jsonResp({ ok: true, bot: (me && (me.username || me.first_name)) || '' });
    } catch (e) {
      return jsonResp({ ok: false, error: 'توکن نامعتبر است: ' + String((e && e.message) || e) });
    }
  }

  if (path === 'channels/add') {
    const eitaa = String(body.eitaa || '').trim();
    const bale = String(body.bale || '').trim();
    const username = parseEitaaUsername(eitaa);
    if (!username) return jsonResp({ ok: false, error: 'آیدی کانال ایتا نادرست است' });
    if (!/^@?[A-Za-z0-9_]{3,}$/.test(bale) && !/^-?\d+$/.test(bale)) {
      return jsonResp({ ok: false, error: 'شناسه‌ی کانال بله نادرست است (@username یا عدد)' });
    }
    if (!(state.session && state.session.token)) {
      return jsonResp({ ok: false, error: 'ابتدا وارد اکانت ایتا شوید' });
    }
    const { session, subBudget } = loginCtx(env, state);
    const ch = {
      id: 'c' + Date.now().toString(36),
      eitaa: '@' + username,
      bale: /^@/.test(bale) || /^-?\d+$/.test(bale) ? bale : '@' + bale,
      resolved: null,
      title: '',
    };
    try {
      ch.resolved = await resolveChannel(env, session, ch, subBudget);
      ch.title = ch.resolved.title || '';
    } catch (e) {
      return jsonResp({ ok: false, error: 'کانال ایتا پیدا نشد: ' + String((e && e.message) || e) });
    }
    state.channels = state.channels || [];
    state.channels.push(ch);
    await saveState(env, state);
    if (body.backfill) {
      await env.MIRROR.put('cur:' + ch.id, '0');
    } else {
      // start from the latest message: only future posts are mirrored
      try {
        const r = await eitaaInvoke(encGetHistory(ch.resolved, { offset_id: 0, limit: 1, max_id: 0, min_id: 0 }), { session, subBudget });
        const msgs = (r.messages || []).filter((m) => m && m._ === 'message');
        const latest = msgs.length ? Math.max(...msgs.map((m) => m.id)) : 0;
        await env.MIRROR.put('cur:' + ch.id, String(latest));
      } catch (e) {
        await env.MIRROR.put('cur:' + ch.id, '0');
      }
    }
    return jsonResp({ ok: true });
  }

  if (path === 'channels/del') {
    state.channels = (state.channels || []).filter((c) => c.id !== body.id);
    await saveState(env, state);
    try {
      await env.MIRROR.delete('cur:' + body.id);
      await env.MIRROR.delete('hmap:' + body.id);
    } catch (e) {
      /* best effort */
    }
    return jsonResp({ ok: true });
  }

  if (path === 'settings') {
    state.adminChat = String(body.adminChat || '').trim();
    await saveState(env, state);
    return jsonResp({ ok: true });
  }

  if (path === 'test/eitaa') {
    const ch = (state.channels || []).find((c) => c.id === body.id);
    if (!ch) return jsonResp({ ok: false, error: 'کانال پیدا نشد' });
    const { session, subBudget } = loginCtx(env, state);
    try {
      const r = await eitaaInvoke(encGetHistory(ch.resolved, { offset_id: 0, limit: 1, max_id: 0, min_id: 0 }), { session, subBudget });
      const msgs = (r.messages || []).filter((m) => m && m._ === 'message');
      const preview = msgs.length ? String(msgs[0].message || msgs[0].media || '(رسانه)').slice(0, 120) : '(کانال خالی است)';
      return jsonResp({ ok: true, preview });
    } catch (e) {
      return jsonResp({ ok: false, error: String((e && e.message) || e) });
    }
  }

  if (path === 'test/bale') {
    const ch = (state.channels || [])[0];
    const target = body.id ? (state.channels || []).find((c) => c.id === body.id) : ch;
    const chat = target ? target.bale : body.chat || state.adminChat;
    if (!chat) return jsonResp({ ok: false, error: 'ابتدا کانال بله را معرفی کنید' });
    try {
      await baleSendText(state.baleToken, chat, '✅ پیام تست از «همگام‌ساز ایتا به بله» — اتصال برقرار است.', { external: 3 });
      return jsonResp({ ok: true });
    } catch (e) {
      return jsonResp({ ok: false, error: String((e && e.message) || e) });
    }
  }

  if (path === 'run-once') {
    try {
      const r = await runTick(env, {});
      return jsonResp({ ok: true, notes: (r && r.notes) || [] });
    } catch (e) {
      return jsonResp({ ok: false, error: String((e && e.message) || e) });
    }
  }

  return jsonResp({ ok: false, error: 'unknown api: ' + path }, 404);
}
