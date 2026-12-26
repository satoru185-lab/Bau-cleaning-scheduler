import { chromium } from 'playwright';
const BASE = 'http://localhost:8080/index.html';
const results = []; const ok = (n, c, d='') => { results.push(`${c?'PASS':'FAIL'} ${n} ${d}`); };
const browser = await chromium.launch();
async function run(name, user, time) {
  const ctx = await browser.newContext({ viewport: { width: 400, height: 850 } });
  const writes = [];
  await ctx.route('**/*', route => {
    const u = route.request().url();
    if (u.includes('firestore.googleapis.com') && (u.includes('/Write/') || route.request().method()==='PATCH' || u.includes(':commit'))) {
      { let b = route.request().postData()||''; try { b = decodeURIComponent(b.replace(/\+/g,' ')); } catch(e) {} writes.push(b.slice(0, 20000)); }; return route.abort();
    }
    if (u.includes('ntfy') || u.startsWith('sms:')) { writes.push('NTFY ' + u); return route.abort(); }
    return route.continue();
  });
  await ctx.addInitScript(([u]) => { localStorage.setItem('savedUser', u); localStorage.setItem('appLang','en'); }, [JSON.stringify(user)]);
  const page = await ctx.newPage();
  page.on('pageerror', e => results.push(`PAGEERROR ${name} ${e.message}`));
  await page.clock.setFixedTime(new Date(time));
  await page.goto(BASE);
  await page.waitForSelector('.next-clean-card', { timeout: 90000 }).catch(()=>{});
  await page.waitForTimeout(4000);
  const cards = await page.$$eval('.next-clean-card', els => els.map(e => e.innerText.replace(/\s+/g,' ')));
  return { ctx, page, cards, writes };
}
// Karl, Dec 27 (A out, B out, E in): one Unit E card
{
  const { ctx, page, cards, writes } = await run('karl27', { name:'Karl', role:'cleaner', accessLevel:'basic', scheduleDays:14 }, '2026-12-27T15:00:00Z');
  results.push('cards: ' + JSON.stringify(cards));
  const cleanCards = cards.filter(c => c.includes('Open cleaning checklist'));
  ok('one cleaning card', cleanCards.length === 1, cleanCards.length);
  ok('card is Unit E (A + B)', cleanCards[0] && cleanCards[0].includes('Unit E (A + B)'));
  ok('no separate Unit B card', !cleanCards.some(c => /Unit B \(Unit E\)/.test(c)));
  await page.click('.next-clean-card .open-checklist');
  await page.waitForTimeout(800);
  const title = await page.textContent('#cl-title');
  ok('checklist title Unit E', title.trim() === 'Unit E', title);
  await page.click('.star-btn[data-star="5"]');
  await page.click('#start-checklist-btn');
  await page.waitForTimeout(1500);
  const tabs = await page.$$eval('.room-tab', els => els.map(e => e.textContent));
  results.push('tabs: ' + JSON.stringify(tabs));
  ok('Unit E rooms (11)', tabs.length === 11);
  const hint = await page.$eval('#cl-staging-hint', e => e.innerText.replace(/\s+/g,' ')).catch(()=> '');
  results.push('hint: ' + hint.slice(0, 300));
  for (let i = 0; i < tabs.length; i++) {
    const t = await page.$$('.room-tab'); await t[i].click(); await page.waitForTimeout(200);
    for (let k = 0; k < 40; k++) { const it = await page.$('.checklist-item:not(.done)'); if (!it) break; await it.click().catch(()=>{}); await page.waitForTimeout(80); }
  }
  await page.waitForTimeout(1500);
  const sub = await page.textContent('#complete-sub').catch(()=> '');
  results.push('complete-sub: ' + sub);
  await page.evaluate(() => {
    window._rec = [];
    const fb = window._fb;
    for (const fn of ['setDoc','updateDoc','addDoc','deleteDoc']) {
      if (!fb[fn]) continue;
      fb[fn] = (ref, data) => { window._rec.push(fn + ' ' + (ref && ref.path) + ' ' + JSON.stringify(data || {})); return Promise.resolve(); };
    }
  });
  const before = writes.length;
  await page.click('#notify-btn').catch(e => results.push('notify click err ' + e.message));
  await page.waitForTimeout(5000);
  const w = (await page.evaluate(() => (window._rec || []).join('\n')).catch(()=>'')) + writes.slice(before).join('\n');
  results.push('recorded: ' + w.slice(0, 1500));
  ok('history write is 2026-12-27_E', w.includes('history/2026-12-27_E'), '');
  ok('history write has coveredUnits', w.includes('coveredUnits'));
  ok('no history write for _A or _B', !w.includes('history/2026-12-27_A') && !w.includes('history/2026-12-27_B'));
  results.push('writes after notify: ' + writes.slice(before).map(x => x.slice(0, 200)).join(' || '));
  await ctx.close();
}
// Angelica Dec 26 control: her normal cards still there
{
  const { ctx, cards } = await run('ang26', { name:'Angelica', role:'cleaner', accessLevel:'basic', scheduleDays:14 }, '2026-12-26T15:00:00Z');
  results.push('angelica dec26 cards: ' + JSON.stringify(cards));
  await ctx.close();
}
await browser.close();
console.log(results.join('\n'));
if (results.some(r => r.startsWith('FAIL') || r.startsWith('PAGEERROR'))) process.exitCode = 1;
