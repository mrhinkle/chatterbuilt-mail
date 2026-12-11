// Apple Mail through the bridge on this Mac, next to Composio Gmail. The bridge runs for real (server/src/applemail)
// over a made-up Mail.app (src/applemail/demo.ts), served on local HTTP; callTool("host:chatterbuilt-apple-mail")
// is routed there. Composio Gmail is the usual fake. Made-up mail only; nothing calls osascript.
// usage: node harness_bridge.js <bridge.html> <outdir>
const { spawn, execFileSync } = require('node:child_process');
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const { chromium } = require('playwright');

const fake = require(path.resolve(__dirname, '../../scripts/demo/fake.js'));
const [, , srcArg, outArg] = process.argv;
const SRC = path.resolve(srcArg);
const OUT = path.resolve(outArg);
const serverDir = path.resolve(__dirname, '../../server');
const HOST = 'host:chatterbuilt-apple-mail';
const ACCT = 'applemail_d3e0a11c1ce0';
// Bridge ids carry the account: the IMAP-style id, a dot, and the account's 12 hex digits.
const KILN = 't' + Buffer.from('k1@kilnstudio.example').toString('base64url') + '.' + ACCT.replace(/^applemail_/, '');
mkdirSync(OUT, { recursive: true });

let child = null;
function stop() { if (child) { try { process.kill(-child.pid, 'SIGTERM'); } catch (e) { /* already gone */ } child = null; } }
process.on('exit', stop);
// A runner timeout ends this harness with a signal, which skips 'exit'. Stop the detached demo first.
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP', 'SIGALRM']) process.on(sig, () => { stop(); process.exit(128 + (os.constants.signals[sig] || 15)); });

async function boot() {
  if (!existsSync(path.join(serverDir, 'node_modules', '.bin', 'tsx'))) execFileSync('npm', ['ci', '--include=dev'], { cwd: serverDir, stdio: 'ignore' });
  child = spawn(path.join(serverDir, 'node_modules', '.bin', 'tsx'), ['src/applemail/demo.ts'], { cwd: serverDir, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let out = '';
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('bridge did not start: ' + err.slice(-300))), 60000);
    child.stdout.on('data', (d) => { out += d; const m = /^(\d+)\n/.exec(out); if (m) { clearTimeout(timer); resolve(Number(m[1])); } });
    child.on('exit', (code) => { clearTimeout(timer); reject(new Error('bridge exited ' + code + ': ' + err.slice(-300))); });
  });
  const ask = (method, route, body) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: route, headers: { 'content-type': 'application/json' } }, (res) => {
      let text = ''; res.setEncoding('utf8'); res.on('data', (c) => { text += c; }); res.on('end', () => { try { resolve(JSON.parse(text)); } catch (e) { reject(e); } });
    });
    req.on('error', reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  return { call: (tool, input) => ask('POST', '/call', { tool, input }), state: () => ask('GET', '/state') };
}

const pageFile = path.join(OUT, 'page.html');
writeFileSync(pageFile, '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><style>[hidden]{display:none!important}body{margin:0}</style></head><body>' + readFileSync(SRC, 'utf8') + '</body></html>');

const noAhead = () => { try { localStorage.setItem('cm.ahead', '0'); } catch (e) {} };
// The desktop app lists the Mac's server; the web view doesn't. window.__noMac plays the web view.
const wrap = () => {
  const orig = window.claude.use;
  window.claude.use = async (n) => {
    const x = await orig(n);
    if (n !== 'mcp') return x;
    return Object.assign({}, x, {
      async listTools() {
        const lt = await x.listTools();
        const servers = (lt.servers || []).slice();
        if (!window.__noMac) servers.push({ server: 'host:chatterbuilt-apple-mail', authStatus: 'ok' });
        return { servers };
      },
      async callTool(s, t, i) {
        if (s !== 'host:chatterbuilt-apple-mail') return x.callTool(s, t, i);
        if (window.__noMac) { window.__calls.push({ server: s, tool: t, input: i, failed: true }); throw { code: 'server_not_connected', message: 'not here' }; }
        const r = await window.cbmBridgeCall(t, i || {});
        if (!r || !r.ok) {
          window.__calls.push({ server: s, tool: t, input: i, failed: true });
          throw { code: 'tool_error', result: { content: [{ type: 'text', text: JSON.stringify((r && r.error) || { code: 'tool_error', message: 'bridge failed' }) }] } };
        }
        window.__calls.push({ server: s, tool: t, input: i, result: r.data });
        return { payload: r.data };
      },
    });
  };
};

(async () => {
  const bridge = await boot();
  const b = await chromium.launch();
  const errs = [];
  const res = [];
  global.results_dump = () => res.join('\n');
  const ok = (n, c, x) => res.push((c ? 'PASS ' : 'FAIL ') + n + (x ? '  ' + String(x).slice(0, 260) : ''));

  async function open(name, noMac, before) {
    const ctx = await b.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.exposeFunction('cbmBridgeCall', (tool, input) => bridge.call(tool, input));
    const pg = await ctx.newPage();
    pg.setDefaultTimeout(20000);
    pg.on('pageerror', (e) => errs.push(name + ': ' + e.message));
    if (noMac) await pg.addInitScript(() => { window.__noMac = true; });
    if (before) await pg.addInitScript(before.fn, before.arg);
    await pg.addInitScript(fake);
    await pg.addInitScript(noAhead);
    await pg.addInitScript(wrap);
    await pg.goto('file://' + pageFile);
    return pg;
  }
  const callsOf = (pg) => pg.evaluate(() => window.__calls || []);
  const onMac = async (pg, tool) => (await callsOf(pg)).filter((c) => c.server === HOST && (!tool || c.tool === tool));
  const clear = (pg) => pg.evaluate(() => { window.__calls = []; });
  const closeToast = (pg) => pg.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
  const readText = (pg) => pg.evaluate(() => { const r = document.getElementById('reading'); return (r ? r.textContent : '') + ' ' + [...(r ? r.querySelectorAll('.mailhost') : [])].map((h) => (h.shadowRoot ? h.shadowRoot.textContent : '')).join(' '); });

  let pg = await open('mac', false);
  await pg.waitForSelector('.thread[data-id="' + KILN + '"]', { timeout: 30000 });
  const listText = await pg.textContent('#list');
  ok('All inboxes merges Apple Mail with Gmail', listText.includes('Kiln studio open house') && listText.includes('Sponsorship for the spring summit'), listText.replace(/\s+/g, ' ').slice(0, 200));
  const listed = await onMac(pg, 'search_threads');
  ok('Apple Mail is listed through the Mac server with its own account id', listed.some((c) => c.input && c.input.account === ACCT && /in:inbox/.test(c.input.query || '') && !c.failed), JSON.stringify(listed.map((c) => c.input)).slice(0, 200));
  ok('Composio never sees the Apple Mail account', !(await callsOf(pg)).some((c) => c.server === 'Composio' && JSON.stringify(c.input || {}).includes(ACCT)));
  ok('the Apple Mail row counts both inbox messages on the thread', /2/.test(await pg.$eval('.thread[data-id="' + KILN + '"] .count', (e) => e.textContent).catch(() => '')));
  await pg.waitForFunction(() => (window.__calls || []).some((c) => c.server === 'host:chatterbuilt-apple-mail' && c.tool === 'list_accounts'), null, { timeout: 15000 }).catch(() => {});
  ok('the page asks the Mac server what the account can do', (await onMac(pg, 'list_accounts')).some((c) => !c.failed));

  await clear(pg); await closeToast(pg);
  await pg.click('.thread[data-id="' + KILN + '"]');
  await pg.waitForFunction(() => { const r = document.getElementById('reading'); return r && /Doors open at 1:30/.test(r.textContent + [...r.querySelectorAll('.mailhost')].map((h) => (h.shadowRoot ? h.shadowRoot.textContent : '')).join(' ')); }, null, { timeout: 20000 });
  const opened = await onMac(pg, 'get_thread');
  ok('opening the thread asks the Mac server', opened.some((c) => c.input && c.input.threadId === KILN && c.input.account === ACCT && !c.failed));
  const text = await readText(pg);
  ok('the thread includes your own reply from Sent', text.includes("I'll bring them") && text.includes('glaze samples'));

  await pg.evaluate(() => { const c = document.getElementById('compose'); if (c && c.classList.contains('folded')) document.getElementById('composeTog').click(); });
  await pg.fill('#body', 'Count me in. I will bring the samples.');
  await clear(pg);
  await pg.click('#sendBtn');
  await pg.waitForFunction(() => { const b = document.getElementById('confirmSend'); return b && b.textContent !== 'Send without checking'; }, null, { timeout: 20000 }).catch(() => {});
  await pg.click('#confirmSend');
  await pg.waitForFunction(() => (window.__calls || []).some((c) => c.server === 'host:chatterbuilt-apple-mail' && (c.tool === 'reply' || c.tool === 'send_message')), null, { timeout: 20000 });
  await pg.waitForTimeout(800);
  const sentCall = (await onMac(pg)).find((c) => c.tool === 'reply' || c.tool === 'send_message');
  ok('the reply goes to the Mac server on the Apple Mail account', !!sentCall && !sentCall.failed && sentCall.input.account === ACCT, JSON.stringify(sentCall && { tool: sentCall.tool, input: sentCall.input }).slice(0, 240));
  const st = await bridge.state();
  const out = st.composed[st.composed.length - 1] || {};
  ok('Mail sends it to Morgan with a Re: subject and the quote', out.mode === 'send' && (out.to || []).some((t) => t.includes('morgan@kilnstudio.example')) && out.subject === 'Re: Kiln studio open house' && /Count me in/.test(out.body || '') && /wrote:\n> /.test(out.body || ''), JSON.stringify(out).slice(0, 260));
  ok('nothing on the Apple Mail account goes out through Composio', !(await callsOf(pg)).some((c) => c.server === 'Composio' && /SEND|REPLY/.test(JSON.stringify(c.input || {})) && JSON.stringify(c.input || {}).includes('icloud')));

  await closeToast(pg); await clear(pg);
  await pg.click('.thread[data-id="' + KILN + '"]');
  await pg.waitForTimeout(600);
  await pg.click('#archiveBtn');
  await pg.waitForFunction(() => (window.__calls || []).some((c) => c.server === 'host:chatterbuilt-apple-mail' && c.tool === 'unlabel_thread' && (c.result || c.failed)), null, { timeout: 20000 });
  const arch = (await onMac(pg, 'unlabel_thread'))[0];
  ok('Archive removes INBOX through the Mac server', !!arch && !arch.failed && arch.input.threadId === KILN && JSON.stringify(arch.input.labelIds) === '["INBOX"]', JSON.stringify(arch && arch.input));
  const after = await bridge.state();
  ok('Mail moved both inbox messages to Archive and kept your Sent copy', after.boxes.INBOX.every((m) => !/Kiln/.test(m.subject)) && after.boxes.Archive.filter((m) => /Kiln/.test(m.subject)).length === 2 && after.boxes['Sent Messages'].some((m) => /Kiln/.test(m.subject)), JSON.stringify({ inbox: after.boxes.INBOX.map((m) => m.subject), archive: after.boxes.Archive.map((m) => m.subject) }));
  await pg.context().close();

  pg = await open('web', true);
  await pg.waitForSelector('.thread[data-id]', { timeout: 30000 });
  await pg.waitForTimeout(1500);
  const toastText = await pg.evaluate(() => [...document.querySelectorAll('.toast')].map((t) => t.textContent).join(' | '));
  ok('outside the desktop app, the page says where Apple Mail works', /works only in the Claude desktop app/.test(toastText), toastText);
  const stray = await onMac(pg);
  ok('and leaves it out of All inboxes without calling it', stray.length === 0 && (await pg.textContent('#list')).includes('Sponsorship for the spring summit'), JSON.stringify(stray.map((c) => c.tool)));
  const opt = await pg.$eval('#acctSel', (s) => { const o = [...s.options].find((x) => /iCloud/.test(x.textContent)); return o ? { disabled: o.disabled, text: o.textContent } : null; }).catch(() => null);
  ok('the switcher shows Apple Mail as desktop only and won\'t open it', !!opt && opt.disabled && /desktop app only/.test(opt.text), JSON.stringify(opt));
  await closeToast(pg);
  await pg.click('.thread[data-id="t1"]');
  await pg.waitForSelector('#fromRow:not([hidden])', { timeout: 15000 }).catch(() => {});
  const froms = await pg.$$eval('#fromSel option', (os) => os.map((o) => o.value));
  ok('the From menu leaves out the Apple Mail address', froms.length > 0 && !froms.some((v) => v.startsWith('applemail_')), JSON.stringify(froms));
  await pg.click('#setBtn'); await pg.click('#acctBtn');
  await pg.waitForSelector('#modalBody .ainc', { timeout: 10000 }).catch(() => {});
  const inc = await pg.$$eval('#modalBody .ainc', (ls) => ls.map((l) => ({ text: l.textContent, disabled: l.querySelector('input').disabled })));
  ok('Settings shows Apple Mail\'s Show in All inboxes as disabled', inc.length === 3 && inc.some((x) => /desktop app only/.test(x.text) && x.disabled) && inc.filter((x) => !x.disabled).length === 2, JSON.stringify(inc));
  await pg.keyboard.press('Escape'); await pg.click('#paletteBtn'); await pg.waitForTimeout(300);
  const pal = await pg.$$eval('#palList [data-pi]', (x) => x.map((e) => e.textContent));
  ok('the command palette doesn\'t offer to switch to Apple Mail', pal.some((t) => /Switch to Rivera Labs/.test(t)) && !pal.some((t) => /Switch to iCloud/.test(t)), JSON.stringify(pal.filter((t) => /Switch/.test(t))));
  await pg.keyboard.press('Escape');
  ok('and none of that called the Mac server', (await onMac(pg)).length === 0, JSON.stringify((await onMac(pg)).map((c) => c.tool)));
  await pg.context().close();

  // Last time you looked at the Apple Mail account. Here it can't open, so the page shows All inboxes instead.
  pg = await open('web-saved', true, { fn: (id) => { try { localStorage.setItem('cm.acct', id); } catch (e) {} }, arg: ACCT });
  await pg.waitForSelector('.thread[data-id]', { timeout: 30000 });
  await pg.waitForTimeout(1500);
  ok('a saved choice of Apple Mail opens All inboxes here, without calling the Mac server', (await pg.inputValue('#acctSel')) === '-1' && (await pg.textContent('#list')).includes('Sponsorship for the spring summit') && (await onMac(pg)).length === 0, (await pg.inputValue('#acctSel')) + ' ' + JSON.stringify((await onMac(pg)).map((c) => c.tool)));
  await pg.context().close();

  ok('no page errors', errs.length === 0, errs.join(' | '));
  await b.close();
  stop();
  console.log(res.join('\n'));
  console.log('PASSED ' + res.filter((x) => x.startsWith('PASS')).length + ' of ' + res.length);
  if (res.some((r) => r.startsWith('FAIL'))) process.exitCode = 1;
})().catch((e) => { stop(); console.log(global.results_dump ? global.results_dump() : ''); console.log('CRASH', String(e && e.message || e).slice(0, 600)); process.exit(1); });
