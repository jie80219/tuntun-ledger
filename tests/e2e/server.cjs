// 需先執行 npm run build 與 cargo build --release，並安裝 Playwright。執行：node tests/e2e/server.cjs
const {chromium,devices}=require('playwright');const {spawn,execFileSync}=require('child_process');const fs=require('fs');const assert=require('assert')
const S=fs.mkdtempSync(require('os').tmpdir()+'/tuntun-e2e-'),R=require('path').resolve(__dirname,'../..'),T='e2e-token-e2e-token-e2e-token-e2e-1'
const env={...process.env,TUNTUN_DB:S+'/e2e/t.db',TUNTUN_TOKEN:T,TUNTUN_ORIGIN:'http://localhost:4199',TUNTUN_ADDR:'127.0.0.1:8099'}
const bin=R+'/backend/target/release/tuntun-server'
const start=()=>spawn(bin,[],{env,stdio:'inherit'});const wait=ms=>new Promise(r=>setTimeout(r,ms))
const get=async p=>(await fetch('http://127.0.0.1:8099/api/v1'+p,{headers:{authorization:'Bearer '+T}})).json()
;(async()=>{fs.rmSync(S+'/e2e',{recursive:true,force:true});fs.mkdirSync(S+'/e2e');let srv=start();const web=spawn('node',[R+'/node_modules/vite/bin/vite.js','preview','--port','4199','--strictPort'],{cwd:R});let b
try{await wait(2000);b=await chromium.launch();const ctx=await b.newContext({...devices['iPhone 13'],defaultBrowserType:undefined});const p=await ctx.newPage();p.setDefaultTimeout(8000);const errs=[];p.on('pageerror',e=>errs.push(e.message))
await p.goto('http://localhost:4199/#/settings');await p.getByText('我的伺服器').click()
await p.fill('#sv-url','http://localhost:8099');await p.fill('#sv-token','wrong');await p.getByRole('button',{name:'連接',exact:true}).click();await p.getByText('存取金鑰不正確').waitFor()
await p.fill('#sv-token',T);await p.getByRole('button',{name:'連接',exact:true}).click();await p.getByText('淨資產').waitFor()
await p.getByText('新增帳戶或分類').click();await p.fill('#sv-name','銀行');await p.fill('#sv-open','50000');await p.getByRole('button',{name:'新增',exact:true}).click();await p.locator('.total',{hasText:'50,000'}).waitFor()
const add=async(type,amt)=>{await p.getByRole('button',{name:'記一筆',exact:true}).click();await p.getByRole('button',{name:type,exact:true}).click();await p.fill('#sv-amt',amt);await p.fill('#sv-note','測試');}
const save=()=>p.getByRole('button',{name:'儲存',exact:true}).click()
await add('支出','120.5');await save();await p.getByText('請輸入正確的金額').waitFor();await p.fill('#sv-amt','120');await p.screenshot({path:S+'/form.png'});await save();await p.locator('.total',{hasText:'49,880'}).waitFor()
await add('收入','1000');await save();await p.locator('.total',{hasText:'50,880'}).waitFor()
await add('轉帳','300');await save();await p.getByText('現金 → 銀行').waitFor()
// 伺服器已寫入，但回應在路上遺失
await p.route('**/api/v1/entries',async r=>{if(r.request().method()==='POST'){await r.fetch();await r.abort()}else await r.continue()})
await add('支出','80');await save();await p.getByText('還不確定是否送達').waitFor();await p.unroute('**/api/v1/entries')
await p.reload();await p.locator('.total',{hasText:'50,800'}).waitFor()
assert.equal((await get('/entries')).length,5,'重送不可重複')
await p.locator('button.row',{hasText:'餐飲'}).first().click();await p.getByRole('button',{name:'沖銷',exact:true}).click();await p.locator('.total',{hasText:'50,880'}).waitFor()
await p.waitForTimeout(3000);await p.screenshot({path:S+'/main.png',fullPage:true})
// 強制終止後資料仍在
srv.kill('SIGKILL');await wait(300);srv=start();await wait(700);assert.equal((await get('/entries')).length,6);assert.equal((await get('/check')).ok,true)
execFileSync(bin,['backup',S+'/e2e/b.db'],{env,stdio:'inherit'})
const t0=Date.now();for(let i=0;i<200;i++)await fetch('http://127.0.0.1:8099/api/v1/entries',{method:'POST',headers:{authorization:'Bearer '+T,'content-type':'application/json','idempotency-key':'load-key-000000-'+i},body:JSON.stringify({date:'2027-01-02',currency:'TWD',lines:[{account_id:'exp-food',amount:1},{account_id:'cash-twd',amount:-1}]})})
console.log('200 writes ms',Date.now()-t0,fs.readFileSync(`/proc/${srv.pid}/status`,'utf8').match(/VmHWM.*/)[0]);assert.deepEqual(errs,[]);console.log('E2E OK')}
finally{await b?.close();srv.kill();web.kill()}})().catch(e=>{console.error(e);process.exit(1)})
