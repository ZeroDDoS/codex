/**
 * fa.js — PANIC CART ONLY v1.3 (brutal + cart delta) - Faster Mod
 *
 * Mode:
 * - Barang SUDAH ADA di cart pada setiap akun.
 * - Bot TIDAK menambah produk.
 * - Bot hanya:
 * 1) Pantau cart.php (HEAD tiap ~100 ms untuk status UP/DOWN)
 * 2) Kalau cart DOWN → kirim notif berkala, standby.
 * 3) Kalau cart DOWN → UP → langsung PANIC BURST semua akun (checkout).
 * 4) Kalau cart sudah UP dari awal → tetap:
 * - GET cart.php tiap 0.5s
 * - Kalau isi cart berubah (item/qty/total) → PANIC BURST lagi.
 * 5) progress checkout tiap akun dikirim ke Telegram.
 *
 * Node 18+, Playwright Chromium
 */
const { chromium } = require('playwright');
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const FormData = require('form-data');
// ================== CONFIG ==================
const BASE = 'https://warokkite.com';
const LOGIN_URL = `${BASE}/login/login.php`;
const PROFILE_URL = `${BASE}/profile/profile.php`;
const CART_URL = `${BASE}/cart/cart.php`;
const CHECKOUT_URL = `${BASE}/checkout/checkout.php`;
const TELEGRAM = {
  enabled: true,
  token: '7018869992:AAFKr8iUITKeK0NfXt7-u_M0huvHKV3rrMk',
  chatId: '1916657429',
};
const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36 WarokPanic/1.3';
const ACCOUNTS_FILE = 'accounts.json';
const SESSION_ROOT = path.join(process.cwd(), 'session_panic');
if (!fs.existsSync(SESSION_ROOT)) fs.mkdirSync(SESSION_ROOT, { recursive: true });
// Health check
let CART_IS_UP = null; // null=unknown, true=up, false=down
let LAST_DOWN_NOTICE = 0;
let BURST_TRIGGERED = false; // untuk event down→up (bukan untuk cart change)
const HEALTH_INTERVAL_MS = 100; // lebih cepat: 0.1s
// Cart delta watcher
let LAST_CART_STATE = null; // fingerprint isi cart terakhir (string)
let BURST_RUNNING = false; // cegah burst tumpuk2
let DEBUG = false;
// ================== UTILS ==================
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tgApi = (m) => `https://api.telegram.org/bot${TELEGRAM.token}/${m}`;
async function sendMessage(text) {
  if (!TELEGRAM.enabled) return;
  try {
    await axios.post(tgApi('sendMessage'), {
      chat_id: TELEGRAM.chatId,
      text,
      disable_web_page_preview: true,
    });
  } catch (e) {
    if (DEBUG) console.error('[TG] sendMessage fail:', e.message);
  }
}
async function sendPhoto(caption, filePath) {
  if (!TELEGRAM.enabled) return;
  try {
    const f = new FormData();
    f.append('chat_id', TELEGRAM.chatId);
    f.append('caption', caption);
    f.append('photo', fs.createReadStream(filePath));
    await axios.post(tgApi('sendPhoto'), f, { headers: f.getHeaders() });
  } catch (e) {
    if (DEBUG) console.error('[TG PHOTO] fail:', e.message);
  }
}
function sanitizeEmail(e) {
  return String(e).replace(/[^\w.-]/g, '_');
}
function accountSessionDir(email) {
  const dir = path.join(SESSION_ROOT, sanitizeEmail(email));
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function accountStorageFile(email) {
  return path.join(accountSessionDir(email), 'storage.json');
}
function tsName(prefix) {
  return `${Date.now()}_${prefix}.png`;
}
function fileExists(f) {
  try {
    fs.accessSync(f);
    return true;
  } catch {
    return false;
  }
}
// ================ ACCOUNTS I/O ==================
function loadAccounts() {
  try {
    const raw = fs.readFileSync(ACCOUNTS_FILE, 'utf8');
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    return arr
      .map((a) => ({
        email: a.email || a.user || '',
        password: a.password || a.pass || '',
      }))
      .filter((a) => a.email);
  } catch {
    return [];
  }
}
function saveAccounts(accounts) {
  fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(accounts, null, 2));
}
function getAccount(accounts, email) {
  const e = String(email || '').toLowerCase();
  return accounts.find((a) => (a.email || '').toLowerCase() === e);
}
// ================ LOGIN & SESSION ==================
async function loginAccount(browser, email, password, sendProfileShot = true) {
  const context = await browser.newContext({ userAgent: UA });
  const page = await context.newPage();
  const resp = await page.goto(LOGIN_URL, { waitUntil: 'domcontentloaded', timeout: 10_000 }).catch(() => null); // kurangi timeout
  if (resp && resp.status() >= 500) {
    await sendMessage(`⚠️ [${email}] Situs mungkin error (${resp.status()}) saat login.`);
  }
  await page.fill('#email', email).catch(() => {});
  await page.fill('#password', password).catch(() => {});
  await Promise.all([
    page.click('button[type=submit], button:has-text("Masuk")').catch(() => {}),
    page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 10_000 }).catch(() => {}), // kurangi
  ]);
  await page.goto(PROFILE_URL, { waitUntil: 'domcontentloaded', timeout: 10_000 }).catch(() => {}); // kurangi
  const ok = page.url().includes('/profile/') || /profil|hai/i.test(await page.content().catch(() => ''));
  if (!ok) {
    await context.close();
    throw new Error('Login gagal (tidak sampai profil)');
  }
  const state = await context.storageState();
  fs.writeFileSync(accountStorageFile(email), JSON.stringify(state, null, 2));
  if (sendProfileShot) {
    const p = path.join(accountSessionDir(email), tsName('profile'));
    await page.screenshot({ path: p, fullPage: true }).catch(() => {});
    await sendPhoto(`👤 Profile [${email}]`, p);
  }
  await context.close();
  return true;
}
async function contextForAccount(browser, email) {
  const storage = accountStorageFile(email);
  const base = {
    userAgent: UA,
    viewport: { width: 1280, height: 720 },
    ignoreHTTPSErrors: true,
    javaScriptEnabled: true,
    locale: 'id-ID',
  };
  const context = fileExists(storage)
    ? await browser.newContext({ ...base, storageState: storage })
    : await browser.newContext(base);
  const page = await context.newPage();
  return { context, page };
}
async function ensureLoggedInAccount(browser, account, relogProfileShot = false) {
  let { context, page } = await contextForAccount(browser, account.email);
  let resp = await page.goto(PROFILE_URL, { waitUntil: 'domcontentloaded', timeout: 8000 }).catch(() => null); // kurangi sedikit
  if (resp && resp.status() >= 500) {
    await sendMessage(`⚠️ [${account.email}] Situs mungkin error (${resp.status()}) saat cek profil.`);
  }
  if (!page.url().includes('/login/')) {
    const state = await context.storageState();
    fs.writeFileSync(accountStorageFile(account.email), JSON.stringify(state, null, 2));
    return { context, page };
  }
  // expired → login ulang
  await context.close();
  if (!account.password) throw new Error('Session expired dan password tidak ada di accounts.json');
  await loginAccount(browser, account.email, account.password, relogProfileShot);
  return await contextForAccount(browser, account.email);
}
// ================ PAYMENT HELPERS ==================
const PAY_KEYWORDS = [
  'Lanjutkan ke Pembayaran',
  'Bayar Sekarang',
  'Bayar',
  'Pembayaran',
  'QRIS',
];
async function clickPayBurst(page) {
  // spam beberapa keyword biar gak nyangkut di UI berbeda, kurangi loop ke 3
  for (let i = 0; i < 3; i++) {
    for (const kw of PAY_KEYWORDS) {
      await page
        .getByText(kw, { exact: false })
        .first()
        .click({ timeout: 300 })
        .catch(() => {});
    }
    await page.locator('#submit-button').first().click({ timeout: 300 }).catch(() => {});
    await page.waitForTimeout(50); // kurangi delay
  }
}
async function grabQrisLikeScreenshot(page, sessionDir, email, title, url) {
  let captured = false;
  // popup listener
  page.context().once('page', async (popup) => {
    try {
      await popup.waitForLoadState('domcontentloaded', { timeout: 5000 }).catch(() => {}); // kurangi
      await popup.waitForTimeout(500).catch(() => {}); // kurangi
      const price = await popup.locator('.header-amount').innerText().catch(() => 'Rp ?');
      const p = path.join(sessionDir, tsName('qris_popup'));
      await popup.screenshot({ path: p, fullPage: true }).catch(() => {});
      await sendPhoto(`💸 [${email}] Payment (popup)\n${title}\nHarga: ${price}\n${url}`, p);
      captured = true;
      await popup.close().catch(() => {});
    } catch (e) {
      if (DEBUG) console.log('[PAY popup err]', e.message);
    }
  });
  // iframe midtrans / snap
  for (let i = 0; i < 10 && !captured; i++) { // kurangi loop ke 10
    const fr = page.frames().find((f) => /midtrans|snap|sandbox/i.test(f.url()));
    if (fr) {
      try {
        const price = await fr.locator('.header-amount').innerText().catch(() => 'Rp ?');
        const p = path.join(sessionDir, tsName('qris_iframe'));
        await page.screenshot({ path: p, fullPage: true }).catch(() => {});
        await sendPhoto(`💸 [${email}] Payment (iframe)\n${title}\nHarga: ${price}\n${url}`, p);
        captured = true;
        break;
      } catch (e) {
        if (DEBUG) console.log('[PAY iframe err]', e.message);
      }
    }
    await page.waitForTimeout(100); // kurangi
  }
  if (!captured) {
    const p = path.join(sessionDir, tsName('payment_fallback'));
    await page.screenshot({ path: p, fullPage: true }).catch(() => {});
    await sendPhoto(`⚠️ [${email}] Payment fallback screenshot\n${title}\n${url}`, p);
  }
}
// ================ PANIC CHECKOUT ================
async function panicCheckoutOnce(browser, account) {
  let context, page;
  const sessDir = accountSessionDir(account.email);
  try {
    ({ context, page } = await ensureLoggedInAccount(browser, account));
    // 1) ke cart
    const resp = await page
      .goto(`${CART_URL}?t=${Date.now()}`, { waitUntil: 'domcontentloaded', timeout: 3000 }) // kurangi
      .catch(() => null);
    if (!resp || resp.status() >= 500) {
      await sendMessage(
        `⚠️ [${account.email}] Gagal buka cart.php (status ${resp ? resp.status() : 'NO_RESP'})`
      );
      await context.close();
      return false;
    }
    const bodyText = (await page.textContent('body').catch(() => '')).toLowerCase();
    if (!bodyText.includes('keranjang belanja')) {
      if (DEBUG) console.log(`[${account.email}] body tidak mengandung "Keranjang Belanja" (mungkin kosong).`);
    }
    // Tombol Lanjutkan ke Checkout (pakai getByText)
    const toCheckout = page.getByText('Lanjutkan ke Checkout', { exact: false }).first();
    if (!(await toCheckout.count())) {
      await sendMessage(
        `⚠️ [${account.email}] Tidak menemukan tombol "Lanjutkan ke Checkout" (cart mungkin kosong).`
      );
      const p = path.join(sessDir, tsName('no_checkout_btn'));
      await page.screenshot({ path: p, fullPage: true }).catch(() => {});
      await sendPhoto(`⚠️ [${account.email}] Cart tanpa tombol checkout`, p);
      await context.close();
      return false;
    }
    await Promise.all([
      toCheckout.click().catch(() => {}),
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 3000 }).catch(() => {}), // kurangi
    ]);
    // 2) di halaman checkout
    if (!page.url().includes('/checkout/')) {
      await page
        .goto(`${CHECKOUT_URL}?t=${Date.now()}`, {
          waitUntil: 'domcontentloaded',
          timeout: 3000, // kurangi
        })
        .catch(() => {});
    }
    // tombol "Lanjutkan ke Pembayaran" / Bayar
    const submit = page
      .locator(
        '#submit-button, button:has-text("Lanjutkan ke Pembayaran"), button:has-text("Bayar")'
      )
      .first();
    if (!(await submit.count())) {
      await sendMessage(
        `⚠️ [${account.email}] Tidak ada tombol "Lanjutkan ke Pembayaran" / Bayar di checkout.`
      );
      const p = path.join(sessDir, tsName('no_submit'));
      await page.screenshot({ path: p, fullPage: true }).catch(() => {});
      await sendPhoto(`⚠️ [${account.email}] Checkout tanpa tombol submit`, p);
      await context.close();
      return false;
    }
    await submit.click().catch(() => {});
    await page.waitForTimeout(300); // kurangi dari 600
    // 3) klik QRIS spesifik kalau ada
    const qrisBtn = page
      .locator('#other_qris [data-testid="list-item"]')
      .first();
    if (await qrisBtn.count()) {
      await qrisBtn.click().catch(() => {});
      await page.waitForTimeout(300); // kurangi
    } else {
      // kalau gak ketemu, spam universal pay
      await clickPayBurst(page);
    }
    const title = (await page.title().catch(() => 'WarokKite Checkout')) || 'WarokKite Checkout';
    await grabQrisLikeScreenshot(page, sessDir, account.email, title, CART_URL);
    await context.close();
    return true;
  } catch (e) {
    console.error(`[panicCheckoutOnce][${account.email}]`, e.message);
    try {
      const p = path.join(accountSessionDir(account.email), tsName('error'));
      await page.screenshot({ path: p, fullPage: true }).catch(() => {});
      await sendPhoto(`❌ [${account.email}] Error panic checkout`, p);
    } catch {}
    try {
      await context.close();
    } catch {}
    return false;
  }
}
// ================ HEALTH CHECK (CART UP/DOWN) ================
async function checkCartHealth() {
  try {
    // HEAD lebih ringan dari GET
    const res = await axios.head(CART_URL, {
      timeout: 1000, // kurangi
      validateStatus: () => true,
    });
    return res.status >= 200 && res.status < 400;
  } catch {
    return false;
  }
}
// ================ RUN BURST UNTUK SEMUA AKUN ================
async function runBurst(browser, accounts) {
  if (BURST_RUNNING) {
    if (DEBUG) console.log('[runBurst] already running, skip');
    return;
  }
  BURST_RUNNING = true;
  const total = accounts.length;
  let successCount = 0;
  await sendMessage(`🚀 PANIC BURST DIMULAI untuk ${total} akun...`);
  const tasks = accounts.map((acc) =>
    (async () => {
      for (let attempt = 1; attempt <= 2; attempt++) { // kurangi retry ke 2
        const ok = await panicCheckoutOnce(browser, acc).catch(() => false);
        if (ok) {
          successCount++;
          await sendMessage(
            `✅ [${acc.email}] panic checkout sukses (attempt ${attempt})\nProgress: ${successCount}/${total} akun sukses`
          );
          break;
        } else {
          if (attempt < 2) {
            await sendMessage(`⚠️ [${acc.email}] gagal attempt ${attempt}, coba lagi...`);
            await sleep(200 + attempt * 100); // kurangi sleep
          } else {
            await sendMessage(`❌ [${acc.email}] gagal panic checkout setelah 2x percobaan.`);
          }
        }
      }
    })()
  );
  await Promise.all(tasks);
  await sendMessage(`📊 Panic burst selesai.\nTotal sukses: ${successCount}/${total} akun.`);
  BURST_RUNNING = false;
}
// ================ CART DELTA WATCHER (CEK ISI CART KALAU UP) ================
function extractCartFingerprint(html) {
  // bikin fingerprint simple dari isi cart:
  // - nama produk (class title)
  // - total harga / subtotal
  try {
    const names = [];
    const nameRegex = /class="font-bold text-lg[^"]*">([^<]+)</g;
    let m;
    while ((m = nameRegex.exec(html))) {
      names.push(m[1].trim());
    }
    const totals = [];
    const totalRegex = /Total[^<]*<\/span>\s*<span[^>]*>([^<]+)<\/span>/gi;
    let t;
    while ((t = totalRegex.exec(html))) {
      totals.push(t[1].trim());
    }
    const joined = [...names, '::', ...totals].join('|');
    return joined || 'EMPTY';
  } catch {
    return 'PARSE_ERR';
  }
}
async function watchCartChanges(browser, accounts) {
  setInterval(async () => {
    if (!CART_IS_UP) return; // Kalau lagi down, gak usah GET berat-berat
    try {
      const res = await axios.get(CART_URL + '?t=' + Date.now(), {
        timeout: 1000, // kurangi
        validateStatus: () => true,
      });
      if (res.status !== 200) return;
      const html = res.data;
      const fp = extractCartFingerprint(html);
      if (LAST_CART_STATE === null) {
        LAST_CART_STATE = fp;
        if (DEBUG) console.log('[cart-delta] init state =', fp);
        return;
      }
      if (fp !== LAST_CART_STATE) {
        LAST_CART_STATE = fp;
        await sendMessage(
          `🟦 CART CHANGE DETECTED\nIsi cart berubah (item/qty/total)!\n🚀 GAS PANIC CHECKOUT LAGI...`
        );
        await runBurst(browser, accounts);
      }
    } catch (e) {
      if (DEBUG) console.log('[watchCartChanges]', e.message);
    }
  }, 500); // lebih cepat: cek tiap 0.5s
}
// ================ HEALTH WATCHER (STATUS CART) ================
async function startHealthWatcher(accounts, browser) {
  await sendMessage(
    `🤖 Warok PANIC-CART watcher aktif.\nBarang sudah di cart.\nPantau cart.php status + isi.\nAkun: ${accounts.length}`
  );
  setInterval(async () => {
    const up = await checkCartHealth();
    if (CART_IS_UP === null) {
      CART_IS_UP = up;
      if (!up) {
        LAST_DOWN_NOTICE = Date.now();
        await sendMessage('🔴 cart.php DOWN / error. Barang di cart standby, bot nunggu cart UP...');
      } else {
        await sendMessage('🟢 cart.php awalnya sudah UP. Bot tetap standby + pantau isi cart.');
      }
      return;
    }
    // cart down
    if (!up) {
      if (CART_IS_UP || Date.now() - LAST_DOWN_NOTICE > 60_000) {
        LAST_DOWN_NOTICE = Date.now();
        await sendMessage('🔴 cart.php masih DOWN / error. Masih standby...');
      }
      CART_IS_UP = false;
      return;
    }
    // cart up (recovery moment)
    if (!CART_IS_UP && up) {
      CART_IS_UP = true;
      LAST_DOWN_NOTICE = 0;
      if (!BURST_TRIGGERED) {
        BURST_TRIGGERED = true;
        await sendMessage(
          `🟢 cart.php UP lagi!\n🚀 MULAI PANIC CHECKOUT BRUTAL untuk semua akun (${accounts.length} akun)...`
        );
        runBurst(browser, accounts).then(async () => {
          await sendMessage(
            '✅ Panic burst (on recovery) selesai. Bot lanjut pantau isi cart untuk perubahan berikutnya.'
          );
        });
      } else {
        if (DEBUG) console.log('[HEALTH] cart UP lagi tapi BURST_TRIGGERED sudah true.');
      }
    }
  }, HEALTH_INTERVAL_MS);
}
// ================ TELEGRAM ===================
async function ensureWebhookDisabled() {
  try {
    await axios.get(`https://api.telegram.org/bot${TELEGRAM.token}/deleteWebhook`, {
      params: { drop_pending_updates: true },
    });
  } catch (e) {
    if (DEBUG) console.log('[TG] deleteWebhook fail:', e.message);
  }
}
async function startTelegram(accounts, browser) {
  let lastUpdate = 0;
  await ensureWebhookDisabled();
  await sendMessage(
    '🤖 Warok PANIC-CART bot online.\nPerintah: /status /addaccount /listaccounts /testaccount /panicrun /debug'
  );
  async function handle(text) {
    const msg = text?.trim();
    if (!msg) return;
    const [cmd, ...rest] = msg.split(' ');
    const argStr = rest.join(' ').trim();
    const reply = (t) => sendMessage(t);
    if (cmd === '/status') {
      return reply(
        `Status PANIC:
DEBUG=${DEBUG}
CART_IS_UP=${CART_IS_UP}
BURST_TRIGGERED=${BURST_TRIGGERED}
BURST_RUNNING=${BURST_RUNNING}
Accounts=${accounts.length}`
      );
    }
    if (cmd === '/debug') {
      const v = argStr.toLowerCase();
      if (v === 'on') {
        DEBUG = true;
        return reply('🐞 DEBUG = ON');
      }
      if (v === 'off') {
        DEBUG = false;
        return reply('🐞 DEBUG = OFF');
      }
      return reply('Gunakan: /debug on|off');
    }
    if (cmd === '/addaccount') {
      const parts = argStr.split(/\s+/);
      const email = parts[0];
      const password = parts[1];
      if (!email || !password) return reply('Gunakan: /addaccount <email> <password>');
      try {
        await loginAccount(browser, email, password, true);
        const existing = getAccount(accounts, email);
        if (existing) {
          existing.password = password;
        } else {
          accounts.push({ email, password });
        }
        saveAccounts(accounts);
        return reply(`✅ Akun ditambahkan: ${email}`);
      } catch (e) {
        return reply(`❌ Login gagal: ${email}\n${e.message}`);
      }
    }
    if (cmd === '/listaccounts') {
      if (!accounts.length) return reply('(tidak ada akun)');
      const rows = await Promise.all(
        accounts.map(async (a) => {
          let status = 'OK?';
          try {
            const { context, page } = await contextForAccount(browser, a.email);
            const resp = await page
              .goto(PROFILE_URL, { waitUntil: 'domcontentloaded', timeout: 5000 }) // kurangi
              .catch(() => null);
            if (resp && resp.status() >= 500) status = `ERR ${resp.status()}`;
            else status = page.url().includes('/login/') ? 'EXPIRED' : 'OK';
            await context.close();
          } catch {
            status = 'ERROR';
          }
          return `${a.email} | ${status}`;
        })
      );
      return reply('👥 Accounts:\n' + rows.join('\n'));
    }
    if (cmd === '/testaccount') {
      const email = argStr;
      if (!email) return reply('Gunakan: /testaccount <email>');
      const acc = getAccount(accounts, email);
      if (!acc) return reply('Akun tidak ditemukan di accounts.json');
      try {
        const { context, page } = await ensureLoggedInAccount(browser, acc, true);
        const p = path.join(accountSessionDir(email), tsName('profile_test'));
        await page.goto(PROFILE_URL, { waitUntil: 'domcontentloaded', timeout: 5000 }).catch(() => {}); // kurangi
        await page.screenshot({ path: p, fullPage: true }).catch(() => {});
        await sendPhoto(`👤 Test Profile [${email}]`, p);
        await context.close();
        return reply(`✅ Test OK: ${email}`);
      } catch (e) {
        return reply(`❌ Test gagal: ${email}\n${e.message}`);
      }
    }
    if (cmd === '/panicrun') {
      BURST_TRIGGERED = false; // allow re-burst manual
      await reply('🚨 Manual PANIC RUN dimulai untuk semua akun...');
      await runBurst(browser, accounts);
      return;
    }
    if (cmd === '/help') {
      return reply(
        [
          'Perintah PANIC:',
          '/status',
          '/addaccount <email> <password>',
          '/listaccounts',
          '/testaccount <email>',
          '/panicrun',
          '/debug on|off',
        ].join('\n')
      );
    }
    return reply('/help untuk bantuan.');
  }
  setInterval(async () => {
    try {
      const res = await axios.get(tgApi('getUpdates'), {
        params: { offset: lastUpdate + 1, timeout: 25 },
      });
      for (const u of res.data.result || []) {
        lastUpdate = u.update_id;
        const text = u.message?.text ?? u.edited_message?.text;
        if (text) await handle(text);
      }
    } catch (e) {
      if (String(e?.response?.status) === '409') {
        // webhook conflict → matikan webhook, lanjut
        await ensureWebhookDisabled();
      }
      if (DEBUG) console.error('[TG LOOP]', e.message);
    }
  }, 3000);
}
// ================ MAIN ===================
async function run() {
  if (!BASE.includes('warokkite.com')) {
    console.error('❌ BASE bukan warokkite.com. Stop.');
    process.exit(1);
  }
  const accounts = loadAccounts();
  if (!accounts.length) {
    console.error('⚠️ accounts.json kosong atau tidak ada. Isi dulu minimal 1 akun.');
  }
  const browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding',
      '--disable-software-rasterizer', // tambah untuk speed render
      '--disable-extensions', // tambah untuk kurangi load
    ],
  });
  await ensureWebhookDisabled();
  await startTelegram(accounts, browser);
  await startHealthWatcher(accounts, browser);
  watchCartChanges(browser, accounts); // <— pantau isi cart kalau UP
}
run().catch((e) => {
  console.error('[FATAL]', e);
  process.exit(1);
});
