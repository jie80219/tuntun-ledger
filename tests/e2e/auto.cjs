// M1 端對端驗收。需先 npm run build:auto 與 cargo build --release，並安裝 Playwright。
// 執行：node tests/e2e/auto.cjs [截圖資料夾]
const { chromium, devices } = require('playwright')
const { spawn, execFileSync } = require('child_process')
const fs = require('fs'), path = require('path'), os = require('os'), assert = require('assert')

const ROOT = path.resolve(__dirname, '../..'), DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tuntun-e2e-'))
const SHOTS = process.argv[2], PORT = 8097, URL = `http://127.0.0.1:${PORT}`, SECRET = 'e2e-secret-e2e-secret-e2e-secret-1'
const BIN = path.join(ROOT, 'backend/target/release/tuntun-server')
const env = { ...process.env, TUNTUN_DB: path.join(DIR, 't.db'), TUNTUN_SECRET: SECRET, TUNTUN_ADDR: `127.0.0.1:${PORT}`, TUNTUN_DEV: '1', TUNTUN_WEB: path.join(ROOT, 'frontend/dist') }
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
let srv
async function start() {
  srv = spawn(BIN, [], { env, stdio: ['ignore', 'ignore', 'inherit'] })
  for (let i = 0; i < 50; i++) { try { if ((await fetch(URL + '/healthz')).ok) return } catch {} await wait(100) }
  throw new Error('伺服器沒有啟動')
}

async function main() {
  execFileSync(BIN, ['seed-demo'], { env })
  await start()
  const browser = await chromium.launch()
  try {
    const ctx = await browser.newContext({ ...devices['iPhone 13'], defaultBrowserType: undefined, timezoneId: 'Asia/Taipei', locale: 'zh-TW' })
    await ctx.clock.setFixedTime(new Date('2027-01-06T10:00:00+08:00')).catch(() => {})
    const p = await ctx.newPage()
    p.setDefaultTimeout(8000)
    const errs = []
    p.on('pageerror', (e) => errs.push(e.message))
    p.on('console', (m) => m.type() === 'error' && !/Failed to load resource|net::ERR/.test(m.text()) && errs.push(m.text()))
    const shot = async (n) => SHOTS && p.screenshot({ path: path.join(SHOTS, `${n}.png`), fullPage: true })
    const go = (t) => p.locator('.tabs a', { hasText: t }).click()
    const api = (u) => p.evaluate(async (u) => (await fetch('api/v1' + u)).json(), u)
    const btn = (n) => p.getByRole('button', { name: n, exact: true })
    const row = (label) => p.locator('.list .row', { hasText: label })

    await p.goto(URL)
    await p.fill('#secret', 'wrong'); await btn('登入').click(); await p.getByText('登入金鑰不正確').waitFor()
    await p.fill('#secret', SECRET); await btn('登入').click()
    await p.locator('.total', { hasText: '10,000' }).waitFor()

    // M1-01：模擬捷徑 → 待入帳 → 匯入 → 已入帳
    await go('設定'); await p.getByText('送出模擬捷徑').click()
    await p.fill('#m-at', '2027-01-02T12:30'); await btn('送出').click(); await p.getByText('已送出模擬事件').waitFor()
    await go('交易'); await p.locator('.row', { hasText: '示範餐廳' }).getByText('待入帳').waitFor()
    await shot('1-pending')
    const upload = async (f) => { await go('設定'); await p.getByText('匯入明細').click(); await p.setInputFiles('input[type=file]', path.join(ROOT, 'fixtures', f)) }
    await upload('statement-demo.csv'); await p.getByText('會轉為已入帳').waitFor(); await shot('2-preview')
    await btn('確認寫入 1 筆').click(); await p.getByText('匯入完成').waitFor()
    await p.getByRole('button', { name: '返回' }).click()
    await go('交易'); await p.locator('.row', { hasText: '示範餐廳' }).click()
    await p.getByText('自動配對').first().waitFor(); await shot('3-detail')
    assert.equal(await p.locator('.list .row', { hasText: '收到時間' }).count(), 2, '保留兩個來源')
    await p.getByRole('button', { name: '返回' }).click()

    // M1-02：繳卡費與提款
    const add = async (kind, amount, fee) => {
      await go('交易'); await btn('記一筆').click(); await p.locator('.sheet .chips button', { hasText: new RegExp(`^${kind}$`) }).click()
      await p.fill('#f-amt', amount); if (fee) await p.fill('#f-fee', fee)
    }
    await add('繳卡費', '185'); await shot('4-form'); await btn('儲存').click(); await p.locator('.sheet').waitFor({ state: 'detached' })
    await add('提款', '3000', '5'); await btn('儲存').click(); await p.locator('.sheet').waitFor({ state: 'detached' })
    const check = async (net, expense) => {
      const s = await api('/summary?month=2027-01')
      assert.deepEqual([s.net_worth_minor, s.expense_minor, s.card_debt_minor], [net, expense, 0])
      const a = Object.fromEntries((await api('/accounts')).map((x) => [x.id, x.ledger_minor]))
      return a
    }
    let a = await check(9810, 190)
    assert.deepEqual([a['bank-demo'], a['cash-demo']], [6810, 3000])
    await go('總覽'); await p.locator('.total', { hasText: '9,810' }).waitFor(); await shot('5-overview')

    // M1-05：離線記帳；伺服器收到但回應遺失；離線重開 App
    await p.evaluate(() => navigator.serviceWorker.ready)
    await p.reload(); await p.locator('.total', { hasText: '9,810' }).waitFor()
    await p.route('**/api/v1/transactions', async (r) => { if (r.request().method() === 'POST') { await r.fetch(); await r.abort() } else await r.continue() })
    await add('支出', '80'); await btn('儲存').click(); await p.getByText('待同步 1 筆').waitFor(); await shot('6-offline')
    await p.unroute('**/api/v1/transactions')
    await ctx.setOffline(true)
    await p.reload(); await p.getByText('待同步 1 筆').waitFor()
    await add('支出', '20'); await btn('儲存').click(); await p.getByText('待同步 2 筆').waitFor()
    await go('設定'); await btn('登出').click(); await p.getByText('還有 2 筆沒有同步').waitFor(); await p.mouse.click(10, 10)
    await ctx.setOffline(false)
    await p.getByText('待同步 2 筆').waitFor({ state: 'detached', timeout: 15000 })
    a = await check(9710, 290)
    assert.equal(a['cash-demo'], 2900, '各只入帳一次')
    const cached = await p.evaluate(async () => { const out = []; for (const k of await caches.keys()) for (const r of await (await caches.open(k)).keys()) out.push(r.url); return out })
    assert(cached.length > 5 && !cached.some((u) => u.includes('/api/')), 'Service Worker 不可快取 API')

    // M1-03：強制終止、重啟、重匯
    srv.kill('SIGKILL'); await wait(300); await start()
    await p.reload(); await upload('statement-demo.csv'); await p.getByText('已匯入過').waitFor()
    assert(await p.getByText('沒有需要寫入的明細').isDisabled())
    await check(9710, 290)
    await p.getByRole('button', { name: '返回' }).click()

    // M1-04、M1-06：混合明細，處理退款
    await upload('statement-mixed.csv'); await p.getByText('找不到帳戶：card-unknown').waitFor(); await shot('7-mixed')
    await btn('確認寫入 4 筆').click(); await p.getByText('處理待確認').click()
    await shot('8-reviews')
    const refund = p.locator('.card', { hasText: '這筆退款對應哪筆刷卡' })
    await refund.locator('.row', { hasText: '示範餐廳' }).getByRole('button', { name: '選這筆' }).click()
    await refund.waitFor({ state: 'detached' })
    assert.equal((await api('/summary?month=2027-01')).card_debt_minor, 70, '60 + 60 − 50')

    // 對帳快照
    await p.getByRole('button', { name: '返回' }).click().catch(() => {}); await p.goto(URL + '/#/accounts')
    await p.locator('.card', { hasText: '示範銀行' }).getByText('登錄實際餘額').click()
    await p.fill('#a-amt', '6800'); await btn('儲存').click(); await p.getByText('當時差額 -NT$10').waitFor(); await shot('9-accounts')

    // 匯出與登出
    const [dl] = await Promise.all([p.waitForEvent('download'), (async () => { await go('設定'); await p.getByText('匯出交易 CSV').click() })()])
    assert(fs.readFileSync(await dl.path(), 'utf8').includes('示範餐廳')); await shot('10-settings')
    await btn('登出').click(); await p.locator('.sheet').getByRole('button', { name: '登出' }).click(); await p.locator('#secret').waitFor()
    assert.deepEqual(errs, [])

    // 初步負載：一萬筆合成明細
    const login = await fetch(URL + '/api/v1/session', { method: 'POST', body: JSON.stringify({ secret: SECRET }) })
    const headers = { cookie: login.headers.get('set-cookie').split(';')[0], 'x-requested-with': 'tuntun' }
    const head = fs.readFileSync(path.join(ROOT, 'fixtures/statement-demo.csv'), 'utf8').split('\n')[0]
    const csv = [head, ...Array.from({ length: 10000 }, (_, i) => `load-${i},card-demo,card_purchase,${100 + (i % 900)},TWD,2027-02-${String(1 + (i % 28)).padStart(2, '0')}T12:${String(i % 60).padStart(2, '0')}:00+08:00,2027-02-28,商店${i % 300}`)].join('\n')
    let t = Date.now()
    const pv = await (await fetch(URL + '/api/v1/imports/preview', { method: 'POST', headers, body: csv })).json()
    const t1 = Date.now() - t; t = Date.now()
    const cm = await (await fetch(URL + '/api/v1/imports/commit', { method: 'POST', headers: { ...headers, 'idempotency-key': 'load-commit' }, body: JSON.stringify({ import_id: pv.import_id }) })).json()
    const t2 = Date.now() - t
    assert.equal(cm.counts.new, 10000)
    execFileSync(BIN, ['backup', path.join(DIR, 'backup.db')], { env })
    const mem = fs.readFileSync(`/proc/${srv.pid}/status`, 'utf8').match(/VmHWM:\s+(.*)/)[1]
    console.log(`一萬筆：預覽 ${t1} ms、寫入 ${t2} ms、程序記憶體峰值 ${mem}（${os.cpus()[0].model}，${os.cpus().length} 核心）`)
    console.log('端對端測試全部通過')
  } catch (e) {
    if (SHOTS) for (const c of browser.contexts()) for (const q of c.pages()) await q.screenshot({ path: path.join(SHOTS, 'fail.png') })
    throw e
  } finally { await browser.close() }
}
main().catch((e) => { console.error(e); process.exitCode = 1 }).finally(() => { srv?.kill(); fs.rmSync(DIR, { recursive: true, force: true }) })
