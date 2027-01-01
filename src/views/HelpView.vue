<script setup lang="ts">
import TopBar from '../components/TopBar.vue'

import { syncAvailable } from '../sync/api'

// webapp:// 會打開主畫面版；https:// 會打開 Safari
const autoUrl = `${location.href.split('#')[0].replace(/^https?:/, 'webapp:')}#/auto`
</script>

<template>
  <main class="page no-nav help-page">
    <TopBar title="使用說明" back />

    <section class="card">
      <h3>🐹 資料存在哪？</h3>
      <p>個人帳本都存在這個瀏覽器的 IndexedDB，不會上傳到任何伺服器（開啟通知自動記帳時，付款通知會加密後經同步服務送到這支手機）。換來的代價是：<b>清除瀏覽器資料、刪掉主畫面 App 就會遺失</b>。請定期到「設定 → 資料」下載 JSON 備份。</p>
      <p>iPhone 請用 Safari「分享 → 加入主畫面」安裝。沒安裝的話，Safari 可能在 7 天沒開啟後清除網站資料。</p>
      <p><b>Safari 和主畫面版的資料是分開的</b>。已經在 Safari 記過帳的話，先到「設定 → 資料」下載備份，再到主畫面版還原。</p>
    </section>

    <section class="card">
      <h3>💳 信用卡自動扣款</h3>
      <p>在信用卡的「編輯」設定結帳日、繳款日與扣款帳戶，打開「自動扣款」。每到繳款日，App 會記一筆「銀行 → 信用卡」的轉帳：</p>
      <ul>
        <li>應繳金額＝結帳日當天的欠款 − 結帳後到繳款日之間已經繳的錢。退款、提前繳款、上期沒繳完都會自動算進去。</li>
        <li>開啟「扣款前先讓我確認」時，這筆會先標成待確認，可以改成實際帳單金額。</li>
        <li>只會補產生開啟自動扣款之後的繳款日，不會補出舊帳。</li>
      </ul>
    </section>

    <section class="card">
      <h3>🌏 外幣訂閱</h3>
      <p>週期記帳的金額可以直接填外幣（例如 15.99 USD）。到期時用扣款當天的匯率換算，信用卡會再加上海外手續費。</p>
      <ul>
        <li><b>待確認模式</b>：先用估算金額入帳，等信用卡帳單出來，打開那筆交易填實際台幣金額，系統會反推實際匯率。</li>
        <li>匯率取自免費的公開匯率 API，離線時用最近一次的快取，完全沒有匯率時會轉成待確認。</li>
      </ul>
    </section>

    <section class="card">
      <h3>⏰ 為什麼要打開 App 才會記？</h3>
      <p>網頁沒有背景執行，所以週期記帳和自動扣款是在<b>打開 App 或切回前景時</b>一次補齊。補記的交易日期是正確的到期日，不影響統計；同一期不會重複產生。也因此沒有推播提醒。</p>
    </section>

    <section class="card">
      <h3>🧾 電子發票</h3>
      <p>到財政部電子發票整合服務平台登入，在載具的消費明細匯出 CSV，再到「設定 → 資料」匯入。可以設定「店家 → 分類」規則，下次自動分類；同一張發票只會匯入一次。</p>
    </section>

    <section v-if="syncAvailable" class="card">
      <h3>👥 共用記帳</h3>
      <p>和家人、伴侶記同一本帳。到「設定 → 建立或加入共用帳本」，再把邀請傳給對方。</p>
      <ul>
        <li>只有共用帳本會同步，內容先在手機上加密，中繼站看不到帳目；個人帳本不會上傳。</li>
        <li>iPhone 請把邀請整段複製，在<b>主畫面的囤囤帳</b>貼上加入。</li>
        <li>通知自動記帳固定記到個人帳本。要給對方看的，打開那筆按「分享」。</li>
        <li>支出可以均分或自訂金額，首頁會顯示誰要給誰多少。</li>
        <li>沒有網路也能記，連上後自動同步。兩個人改到同一筆時，會請你選一個版本。</li>
        <li>JSON 備份不包含共用帳本。請把「共用設定」裡的<b>復原碼</b>存好，換手機時用它拿回來。</li>
      </ul>
    </section>

    <section class="card">
      <h3>📲 收到通知自動記帳（iOS 27 以上）</h3>
      <p>刷卡、轉帳、提款、扣款、繳費、LINE Pay，只要通知裡有金額就能直接記進來，不用按確認。</p>
      <p><RouterLink to="/settings/auto"><b>開始設定 ›</b></RouterLink></p>
      <ul>
        <li>驗證碼、交易失敗、預授權、帳單提醒不會記帳；同一則通知不會重複記。</li>
        <li>自己帳戶之間的轉帳、提款、儲值記成轉帳；轉給別人記成支出，手續費另記一筆。</li>
        <li>LINE Pay 和銀行在 5 分鐘內通知同一金額，會合併成一筆。</li>
        <li>信用卡已開「自動扣款」時，扣款通知只會更新那筆金額，不會多記一筆。</li>
        <li>外幣先用匯率估算，可以之後再改成帳單金額。</li>
        <li>讀不出金額或帳戶時會放在首頁的「等你補上」，不會亂記。</li>
        <li>同一家銀行請只選一個通知來源，App 和 LINE 都選可能會記兩次。</li>
      </ul>
      <p>捷徑會在背景把付款通知送來，不用打開 App；下次打開囤囤帳時一次記好。通知送達後立刻加密，只有你的手機解得開，取走就刪除；超過 30 天沒取走也會刪除。</p>
      <p>自己做捷徑的話，也可以開啟 <code>{{ autoUrl }}?text=[編碼後的文字]</code> 直接記帳，多則之間加一行 <code>===</code>。</p>
      <p>沒有通知時，也可以在「記一筆」右上角點<b>貼上通知</b>，或用 <code>/#/add?amount=165&amp;account=國泰&amp;note=星巴克</code> 帶入。</p>
    </section>

    <section class="card">
      <h3>⌨️ 小技巧</h3>
      <ul>
        <li>金額鍵盤可以直接算：120+85×2。</li>
        <li>統計頁點甜甜圈或分類，可以看到該分類的子分類與每一筆明細。</li>
        <li>預算起算日可以設成發薪日。</li>
        <li>編輯交易時右上角 ⧉ 可以複製成新的一筆。</li>
      </ul>
    </section>
  </main>
</template>

<style scoped>
.help-page h3 { margin: 0 0 6px; font-size: 1rem; }
.help-page p, .help-page li { font-size: 0.875rem; line-height: 1.65; margin: 6px 0; }
.help-page code { overflow-wrap: anywhere; }
.help-page ul { padding-left: 20px; margin: 6px 0; }
</style>
