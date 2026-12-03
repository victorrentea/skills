/**
 * SmartBill CLI. Two engines behind one entry point.
 *
 * API commands (no browser, no login, ~200ms/call) - talk to ws.smartbill.ro:
 *   npm run sb -- series [--type factura|proforma|chitanta]
 *   npm run sb -- taxes
 *   npm run sb -- stocks [--date 2026-08-10] [--warehouse X] [--product Y]
 *   npm run sb -- read    --series S --number 324 [--full]
 *   npm run sb -- status  --series S --number 324
 *   npm run sb -- get     --series S --number 324 --out ./out [--name f.pdf]
 *   npm run sb -- recent  [--series S] [--count 10] [--json]
 *   npm run sb -- create  --json invoice.json
 *   npm run sb -- storno  --series S --number 324
 *   npm run sb -- pay     --series S --number 324 [--date 2026-08-27]
 *                         [--value 447.70] [--type "Ordin plata"] [--client X] [--vat RO..]
 *   npm run sb -- pay     --json payment.json      (full control, see payment.example.json)
 *   npm run sb -- cancel  --series S --number 324
 *   npm run sb -- restore --series S --number 324
 *   npm run sb -- rm      --series S --number 324
 *   npm run sb -- email   --series S --number 324 [--to a@b.c] [--subject ..] [--body ..]
 *
 * BROWSER commands (Playwright on cloud.smartbill.ro, need `login` first) -
 * these do what the API cannot:
 *   npm run sb -- login [--manual] [--headed]  -- Keychain password, or by hand
 *   npm run sb -- touch [--state f] [--no-save]  -- keep the saved session from ageing out
 *   npm run sb -- list [--from 01/08/2026 --to 31/08/2026] [--json]
 *                         -- the ONLY way to enumerate documents. Bare, it shows
 *                            the CURRENT MONTH; --from/--to reach earlier ones.
 *   npm run sb -- find [--product "Doe"] [--client "Example Bank"]
 *                      [--from dd/mm/yyyy --to dd/mm/yyyy] [--details] [--json]
 *                         -- search the report; --product matches invoice LINES,
 *                            so it answers "was this person ever invoiced?"
 *   npm run sb -- issue --template <id> --desc "..." --price 5000.00 [--vat "21 %"] [--mentions "..."]
 *                       [--qty 1] [--term "60 de zile"] [--dry-run]
 *                         -- issue a NEW invoice off an existing one, changing
 *                            the line AND the price. The only path left since
 *                            this subscription dropped API issuing.
 *   npm run sb -- copy --template 10000000 --csv rows.csv --out ./out
 *   npm run sb -- edit --csv edits.csv --out ./out
 *   npm run sb -- pdf  --id 10000001 --out ./out [--name INV101.pdf]
 *   npm run sb -- rmdraft --id <id>   delete an UNNUMBERED draft from the report
 *   npm run sb -- payweb --id <id> --date dd/mm/yyyy [--iban RO..] [--value 123.45] [--type p] [--dry-run]
 *                         record a receipt via the Incaseaza modal (API `pay` is off)
 *   npm run sb -- inspect --id <id> [--page edit|view|copy|report] [--js "<expr>"]
 *                         read-only: dump a document's page, for when SmartBill
 *                         moves a selector and something stops matching
 *   npm run sb -- reclient --name "New Ltd" [--address "line1\nline2"] [--city X]
 *                          (--ids 10000001,10000002 | --series A --from 101 --to 125)
 *                          [--dry-run] [--out ./out] [--csv names.csv]
 *
 * `reclient` rewrites the CUSTOMER stored on invoices that are already issued -
 * the one thing neither the API nor a plain re-save can do. Every document is
 * re-read from the PDF endpoint afterwards and the run stops on the first
 * invoice whose customer did not actually change.
 *
 * names.csv : number,filename                -- optional output names for --out
 *
 * rows.csv   : description[,filename]        -- one invoice per row
 * edits.csv  : id,description[,filename]     -- one existing invoice per row
 * Lines starting with # and blank lines are ignored. Values may be quoted.
 *
 * Add --headed to watch a browser command work. Progress is appended to smartbill.log.
 * Add --cdp http://127.0.0.1:9222 to drive a Chrome you are ALREADY signed into
 * (start it with --remote-debugging-port=9222) instead of running `login`.
 */
import { readFileSync, appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as sb from './api.js';
import { pdfText, summarize } from './pdf.js';
import { recent, formatRecent } from './report.js';

const argv = process.argv.slice(2);
const cmd = argv[0];
const flag = (n: string, d?: string) => {
  const i = argv.indexOf(`--${n}`);
  return i >= 0 ? argv[i + 1] : d;
};
const has = (n: string) => argv.includes(`--${n}`);
const need = (n: string) => {
  const v = flag(n);
  if (!v) throw new Error(`--${n} required`);
  return v;
};

function parseCsv(path: string): string[][] {
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'))
    .map(l => l.match(/("([^"]|"")*"|[^,]*)(,|$)/g)!
      .map(c => c.replace(/,$/, '').trim().replace(/^"|"$/g, '').replace(/""/g, '"'))
      .filter((_, i, a) => i < a.length - 1 || a[i] !== ''));
}

const log = (line: string) => { console.log(line); appendFileSync('smartbill.log', line + '\n'); };
const out = (data: unknown) => console.log(JSON.stringify(data, null, 2));
const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf8'));

/** Save PDF bytes, returning the path written. */
function savePdf(bytes: Buffer, dir: string, filename: string): string {
  mkdirSync(dir, { recursive: true });
  const target = resolve(dir, filename);
  writeFileSync(target, bytes);
  return target;
}

/* ------------------------------------------------------------------ *
 * API commands. Return true when handled, so we never launch a browser.*
 * ------------------------------------------------------------------ */
async function runApi(outDir: string): Promise<boolean> {
  switch (cmd) {
    case 'series': {
      for (const s of await sb.listSeries(flag('type'))) {
        console.log(`${s.name}\tnext=${s.nextNumber}\ttype=${s.type}`);
      }
      return true;
    }

    case 'taxes':  out(await sb.listTaxes()); return true;

    case 'stocks': out(await sb.listStocks({
      date: flag('date'), warehouseName: flag('warehouse'), productName: flag('product'),
    })); return true;

    case 'read': {
      const { bytes } = await sb.invoicePdf(need('series'), need('number'));
      const { text, pages } = await pdfText(bytes);
      if (has('full')) { console.log(text); return true; }
      out({ pages, ...summarize(text) });
      return true;
    }

    case 'status': out(await sb.paymentStatus(need('series'), need('number'))); return true;

    case 'get': {
      const series = need('series'), number = need('number');
      const { bytes, filename } = await sb.invoicePdf(series, number);
      log(`PDF ${series}${number} -> ${savePdf(bytes, outDir, flag('name') ?? filename ?? `${series}${number}.pdf`)}`);
      return true;
    }

    /* The API cannot enumerate documents - /series, /tax and /stocks are the only
     * list endpoints there are. This walks backwards from the series' next number
     * instead, which is the closest thing to a listing without a browser. */
    case 'recent': {
      const rows = await recent({ series: flag('series'), count: Number(flag('count', '10')) });
      if (has('json')) out(rows); else console.log(formatRecent(rows));
      return true;
    }

    case 'create': out(await sb.createInvoice(readJson(need('json')))); return true;

    /* Recording money against an invoice should not need a hand-written JSON
     * file. With --series/--number the amount, currency and counterparty are
     * read off the document itself, so the usual case is just the two flags
     * plus the value date. Then it re-reads the payment status, because the
     * POST returning 200 is not proof the invoice is settled. */
    case 'pay': {
      if (has('json')) { out(await sb.createPayment(readJson(need('json')))); return true; }
      const series = need('series'), number = need('number');
      const before = await sb.paymentStatus(series, number);
      if (before.paid) { out({ alreadyPaid: true, ...before }); return true; }

      const { bytes } = await sb.invoicePdf(series, number);
      const doc = summarize((await pdfText(bytes)).text);
      const value = Number(flag('value') ?? before.unpaidAmount);
      const body: Record<string, unknown> = {
        client: { name: flag('client') ?? doc.party, vatCode: flag('vat') },
        issueDate: flag('date', new Date().toISOString().slice(0, 10)),
        type: flag('type', 'Ordin plata'),
        value,
        currency: flag('currency') ?? doc.currency ?? 'RON',
        isCash: false,
        useInvoiceDetails: true,
        invoicesList: [{ seriesName: series, number }],
      };
      if (!body.client || !(body.client as any).name) throw new Error('could not read the client off the invoice - pass --client');
      const res = await sb.createPayment(body);
      const after = await sb.paymentStatus(series, number);
      out({ recorded: res, sent: body, status: after,
            settled: after.paid === true || after.unpaidAmount === 0 });
      if (!(after.paid === true || after.unpaidAmount === 0)) {
        console.error(`WARNING: ${series}${number} still shows ${after.unpaidAmount} unpaid`);
        process.exitCode = 1;
      }
      return true;
    }
    case 'storno': out(await sb.reverseInvoice(need('series'), need('number'), flag('date'))); return true;

    case 'cancel':  out(await sb.cancelInvoice(need('series'), need('number'))); return true;
    case 'restore': out(await sb.restoreInvoice(need('series'), need('number'))); return true;
    case 'rm':      out(await sb.deleteInvoice(need('series'), need('number'))); return true;

    case 'email': out(await sb.sendDocumentEmail({
      seriesName: need('series'), number: need('number'),
      type: flag('type') as any, to: flag('to'), cc: flag('cc'), bcc: flag('bcc'),
      subject: flag('subject'), bodyText: flag('body'),
    })); return true;

    default: return false;
  }
}

/* ------------------------------------------------------------------ *
 * Browser commands. Playwright is imported lazily so the API path stays *
 * fast and works even without `npx playwright install`.                 *
 * ------------------------------------------------------------------ */
const BROWSER_CMDS = ['login', 'list', 'find', 'issue', 'finalize', 'pdf', 'copy', 'edit', 'reclient', 'newclient', 'pickclient', 'setterm', 'touch', 'inspect', 'rmdraft', 'payweb', 'stornoweb', 'reprice',
  'expenses', 'banktx', 'ibans', 'reconcile', 'glovo', 'glovo-orders'];

async function runBrowser(outDir: string): Promise<boolean> {
  // Check before importing, so an unknown command prints usage rather than
  // "no saved session" from open().
  if (!BROWSER_CMDS.includes(cmd)) return false;
  const { open, login, autoLogin, jitter } = await import('./session.js');
  const { list, report, lineText, issueFromTemplate, stornoFromInvoice, finalizeDraft, createFromTemplate, editDescription, downloadPdf, pdfBytes, url, S } = await import('./invoices.js');
  const { setInvoiceClient, addInvoiceClient, pickInvoiceClient } = await import('./clients.js');

  if (cmd === 'login') { await (has('manual') ? login() : autoLogin({ headless: !has('headed') })); return true; }

  /* Django rolls a session forward on each request when SESSION_SAVE_EVERY_REQUEST
   * is on, so a periodic authenticated hit keeps `login` from ageing out. Re-saving
   * storageState afterwards captures whatever the server rotated. */
  if (cmd === 'touch') {
    const { STATE } = await import('./session.js');
    /* --state probes a COPY of a session. Such a probe must not write back, or
     * it extends the very thing it is measuring - hence --no-save. */
    const stateFile = flag('state') ?? STATE;
    /* open() honours SMARTBILL_CDP too, so testing only the flag would let an
     * env-var CDP session overwrite storageState.json with the interactive
     * browser's cookies - silently replacing the login the keepalive nurses. */
    const attached = !!(flag('cdp') ?? process.env.SMARTBILL_CDP);
    const save = !has('no-save') && !attached;
    const { ctx, page, close } = await open({ headless: !has('headed'), cdp: flag('cdp'), state: flag('state') });
    try {
      const target = flag('url', '/raport/facturi/')!;
      const res = await page.goto(`https://cloud.smartbill.ro${target}`, { waitUntil: 'domcontentloaded' });
      const landed = page.url();
      const alive = !/\/auth\/login/.test(landed);
      if (alive && save) await ctx.storageState({ path: stateFile });
      out({ alive, status: res?.status() ?? null, landedOn: landed,
            stateFile, sessionRefreshed: alive && save,
            checkedAt: new Date().toISOString(),
            hint: alive ? undefined : 'session is gone - run: npm run sb -- login' });
      if (!alive) process.exitCode = 1;
      return true;
    } finally { await close(); }
  }

  /* ---------------------------------------------------------------- *
   * Cheltuieli / extras de cont. These three reports are JSON endpoints
   * behind a Vue front-end, so they need the signed-in cookie jar but no
   * clicking - `acq` replays the POST the page makes.
   * ---------------------------------------------------------------- */
  if (['expenses', 'banktx', 'ibans', 'reconcile', 'glovo', 'glovo-orders'].includes(cmd)) {
    const acq = await import('./acquisitions.js');
    const s = await open({ headless: !has('headed'), cdp: flag('cdp') });
    try {
      const period = () => ({ from: need('from'), to: need('to') });

      if (cmd === 'ibans') { out(await acq.ibans(s)); return true; }

      if (cmd === 'expenses') {
        let rows = await acq.expenses(s, period());
        if (has('unpaid')) rows = rows.filter(r => r.remaining > 0.005);
        if (flag('supplier')) {
          const q = acq.norm(flag('supplier')!);
          rows = rows.filter(r => acq.norm(r.supplier).includes(q));
        }
        if (has('json')) out(rows);
        else for (const r of rows)
          console.log(`${r.date}  ${r.doc.padEnd(24)} ${r.supplier.slice(0, 32).padEnd(32)} ${r.total.toFixed(2).padStart(10)} ${r.currency}  rest ${r.remaining.toFixed(2).padStart(9)}  ${r.status}`);
        return true;
      }

      /* Where the transactions come from: SmartBill's own feed, or the monthly
       * BT PDF. The feed is a PSD2 connection that expires without saying so -
       * when it has, --statement is the only way to see the month at all. */
      const source = async () => {
        if (flag('statement')) {
          const { parseBtPdf } = await import('./btstatement.js');
          const rows: any[] = [];
          /* Several months at once: the reconciliation window straddles month
           * ends anyway - a payment on 3 July settles an invoice from June. */
          for (const f of flag('statement')!.split(',').map(x => x.trim()).filter(Boolean)) {
            const st = parseBtPdf(f);
            console.error(`# extras ${st.iban} ${st.from} - ${st.to}: ${st.rows.length} tranzactii`);
            rows.push(...st.rows);
          }
          return rows;
        }
        const iban = Number(flag('iban') ?? (await acq.ibans(s))[0].id);
        return acq.bankTx(s, { ...period(), iban });
      };

      if (cmd === 'banktx') {
        let rows = await source();
        if (has('out-only')) rows = rows.filter(r => r.paid > 0);
        if (has('in-only')) rows = rows.filter(r => r.received > 0);
        if (has('unprocessed')) rows = rows.filter(r => !r.processed);
        if (has('json')) out(rows);
        else for (const r of rows)
          console.log(`${r.date}  ${(r.paid ? '-' + r.paid.toFixed(2) : '+' + r.received.toFixed(2)).padStart(12)}  ${r.processed ? 'procesata  ' : 'NEprocesata'}  ${r.details.replace(/\s+/g, ' ').slice(0, 90)}`);
        return true;
      }

      /* The order history from glovoapp.com says how each payment splits.
       * Without it the split is not recoverable at all - see src/glovo.ts. */
      if (cmd === 'glovo-orders') {
        const g = await import('./glovo.js');
        const orders = g.readOrders(flag('orders', sb.setting('SMARTBILL_GLOVO_ORDERS') ?? 'data/glovo-orders.psv')!);
        const [txs, exps] = await Promise.all([
          source(),
          acq.expenses(s, { from: flag('exp-from') ?? need('from'), to: flag('exp-to') ?? need('to') }),
        ]);
        const ms = g.matchOrders(orders, txs, exps, { days: Number(flag('days') ?? 21) });
        if (has('json')) { out(ms); return true; }
        if (flag('pdf')) {
          const { glovoPdfHtml } = await import('./glovo-pdf.js');
          const { chromium } = await import('playwright');
          const b = await chromium.launch();
          const pg = await (await b.newContext()).newPage();
          await pg.setContent(glovoPdfHtml(ms, { company: sb.setting('SMARTBILL_COMPANY_LABEL') ?? '', iban: flag('iban-label', sb.setting('SMARTBILL_IBAN_LABEL') ?? '')!, from: need('from'), to: need('to') }), { waitUntil: 'load' });
          await pg.pdf({ path: flag('pdf')!, format: 'A4', landscape: true, printBackground: true });
          await b.close();
          console.log(flag('pdf'));
          return true;
        }
        const m2 = (n: number) => n.toFixed(2).padStart(8);
        const dated = ms.filter(m => m.tx);
        const sum = (f: (m: any) => number) => dated.reduce((a, m) => a + f(m), 0);
        console.log(`${orders.length} comenzi Glovo, ${dated.length} gasite in extras\n`);
        for (const m of dated) {
          const o = m.order;
          console.log(`${m.tx!.date}  ${m2(o.total)}  ${o.store.slice(0, 26).padEnd(26)} card ${o.card}`);
          console.log(`            ${m2(o.food)}  mancare   ${m.foodInvoice ? 'FACTURA ' + m.foodInvoice.doc + ' / ' + m.foodInvoice.supplier : 'FARA FACTURA'}`);
          if (o.fees) console.log(`            ${m2(o.fees)}  taxe      ${m.feeInvoice ? 'FACTURA ' + m.feeInvoice.doc : 'fara factura gasita'}`);
          if (o.tip) console.log(`            ${m2(o.tip)}  bacsis    nefacturabil`);
        }
        console.log(`\nTOTAL platit ${sum(m => m.order.total).toFixed(2)} | mancare ${sum(m => m.order.food).toFixed(2)} (facturata ${sum(m => m.foodInvoice ? m.order.food : 0).toFixed(2)}) | taxe ${sum(m => m.order.fees).toFixed(2)} (facturate ${sum(m => m.feeInvoice ? m.order.fees : 0).toFixed(2)}) | bacsis ${sum(m => m.order.tip).toFixed(2)}`);
        return true;
      }

      /* One card payment to a delivery platform closes against a BASKET of
       * invoices - the platform's fee invoice plus the restaurant's - so this
       * is subset-sum, not the 1:1 match `reconcile` does. */
      if (cmd === 'glovo') {
        const platform = new RegExp(flag('platform') ?? 'glovo', 'i');
        const [txs, exps] = await Promise.all([
          source(),
          acq.expenses(s, { from: flag('exp-from') ?? need('from'), to: flag('exp-to') ?? need('to') }),
        ]);
        const r = acq.baskets(txs, exps, {
          platform,
          before: Number(flag('before') ?? 3), after: Number(flag('after') ?? 6),
          maxItems: Number(flag('max-items') ?? 3),
        });
        if (has('json')) { out(r); return true; }
        const money = (n: number) => n.toFixed(2).padStart(9);
        console.log(`${r.closed.length} plati inchise exact, ${r.open.length} neinchise, ${r.leftover.length} facturi ramase\n`);
        const show = (b: any, tag: string) => {
          console.log(`${tag} ${b.txDate}${b.eposDate ? ` (EPOS ${b.eposDate})` : ''} -${money(b.txAmount)}   ${b.txDetails.replace(/\s+/g, ' ').slice(0, 70)}`);
          for (const e of b.items) console.log(`        ${e.date}  ${money(e.remaining)}  ${e.doc.padEnd(22)} ${e.supplier}`);
          if (!b.exact) console.log(`        ${' '.repeat(12)}${money(b.diff)}  <- nedecontat`);
        };
        /* Near-misses are OFF by default, and that is not timidity. With ~120
         * candidate invoices, the 3-item subsets number in the hundreds of
         * thousands over a range of a few thousand lei, so landing within a leu
         * of any target is all but guaranteed by chance. Printing those invites
         * reading a bookshop invoice as part of a food order. --near N opts in. */
        const near = Number(flag('near') ?? 0);
        for (const b of r.closed) show(b, 'EXACT ');
        for (const b of r.open) {
          if (Math.abs(b.diff) <= near) show(b, 'APROAPE');
          else console.log(`FARA    ${b.txDate}${b.eposDate ? ` (EPOS ${b.eposDate})` : ''} -${money(b.txAmount)}   nicio combinatie de facturi nu inchide plata`);
        }
        return true;
      }

      // reconcile
      const [txs, exps] = await Promise.all([
        source(),
        acq.expenses(s, { from: flag('exp-from') ?? need('from'), to: need('to') }),
      ]);
      const r = acq.reconcile(txs, exps, { windowDays: Number(flag('window') ?? 60) });
      if (has('json')) { out(r); return true; }
      if (flag('html')) {
        const { renderReconcile } = await import('./reconcile-html.js');
        const { writeFileSync } = await import('node:fs');
        const path = flag('html')!;
        writeFileSync(path, renderReconcile(r, {
          from: need('from'), to: need('to'),
          sources: (flag('statement') ?? 'feed SmartBill').split(',').map(x => x.trim()),
        }));
        console.log(path);
        return true;
      }
      console.log(`${r.matches.length} potriviri, ${r.unmatchedTx.length} plati necuplate, ${r.unmatchedExpenses.length} cheltuieli neplatite\n`);
      for (const m of r.matches)
        console.log(`[${String(m.score).padStart(3)}] ${m.txDate} -${m.txAmount.toFixed(2).padStart(9)}  ->  ${m.doc} (${m.supplier})  docId=${m.docId} txId=${m.txId}${m.ambiguous ? `  AMBIGUU(+${m.ambiguous})` : ''}\n       ${m.why.join(' | ')}\n       extras: ${m.txDetails.replace(/\s+/g, ' ').slice(0, 110)}`);
      return true;
    } finally { await s.close(); }
  }

  const { page, close } = await open({ headless: !has('headed'), cdp: flag('cdp') });
  try {
    if (cmd === 'list') {
      /* Bare `list` reads whatever period the report happens to be showing -
       * the CURRENT MONTH unless someone changed it. --from/--to make that
       * explicit, and are the only way to reach an earlier month. */
      const from = flag('from'), to = flag('to');
      if (from && to) {
        const rows = await report(page, { from, to });
        if (has('json')) out(rows);
        else for (const r of rows) console.log(`${r.number}\t${r.id}\t${r.issueDate}\t${r.client}`);
        return true;
      }
      for (const inv of await list(page)) console.log(`${inv.number}\t${inv.id}`);
      return true;
    }

    /* Answers "was X ever invoiced?" without downloading a single PDF.
     * --product searches invoice LINES, which on per-participant invoices is
     * where the name and the order number live. Zero rows is a real answer. */
    if (cmd === 'find') {
      const rows = await report(page, {
        from: flag('from'), to: flag('to'),
        client: flag('client'), product: flag('product'),
      });
      if (has('details')) {
        for (const r of rows) (r as any).line = await lineText(page, r.id);
      }
      if (has('json')) { out(rows); return true; }
      if (!rows.length) { console.log('no documents match'); return true; }
      for (const r of rows) {
        console.log([r.number, r.id, r.issueDate, r.total, r.currency, r.status, r.client]
          .join('\t') + ((r as any).line ? `\n\t${(r as any).line}` : ''));
      }
      return true;
    }

    /* `rm` (API) needs a series and a number, and a draft has neither - the only
     * way to clear one is the row menu in the invoice report, the same click
     * path a human uses. Drafts are what a failed `copy` leaves behind. */
    if (cmd === 'rmdraft') {
      const id = need('id');
      await page.goto(url.report, { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(S.invoiceLink, { timeout: 30_000 });

      /* Playwright DISMISSES native dialogs by default, so a window.confirm()
       * behind Delete silently cancels the deletion and the row stays put -
       * indistinguishable from a click that never landed. Accept them here. */
      page.on('dialog', d => { d.accept().catch(() => {}); });

      const row = page.locator('tr').filter({ has: page.locator(`a[href*="/raport/factura/${id}/"]`) }).first();
      if (!(await row.count())) throw new Error(`no row for document ${id} in the current report period`);

      /* Refuse anything that is not a draft. This clicks a Delete link on a page
       * full of issued invoices; the is_draft flag is the guardrail that keeps a
       * mistyped id from destroying a real fiscal document. */
      const isDraft = (await row.locator('span.is_draft').first().innerText().catch(() => 'False')).trim();
      if (isDraft !== 'True') {
        throw new Error(`document ${id} is not a draft (is_draft=${isDraft}) - refusing to delete. ` +
          `Issued invoices are cancelled or reversed, never deleted: see 'cancel' and 'storno'.`);
      }

      /* The Delete link lives in a per-row menu that is display:none until the
       * little tools icon is clicked - `li.unelte_ico_<id>`, which calls
       * show_tools(<id>). Clicking Delete without opening it first just retries
       * against an invisible element until it times out. */
      await row.locator(`li.unelte_ico_${id}`).first().click();
      const menu = row.locator(`ul.dropDown.tools_${id}`);
      await menu.waitFor({ state: 'visible', timeout: 10_000 });
      await menu.locator('a:has-text("Sterge")').first().click();
      /* Confirm INSIDE the dialog. A page-wide search for "Sterge" finds the
       * menu link we just clicked before it finds the dialog's button, so the
       * menu reopens and the deletion never happens - a silent no-op that looks
       * like a click that did not land. */
      const dialog = page.locator('.ui-dialog:visible, .modal:visible').first();
      await dialog.waitFor({ state: 'visible', timeout: 10_000 });
      await dialog.locator('button:has-text("Sterge")').first().click();

      // Gone from the report is the verdict, not the click.
      const deadline = Date.now() + 20_000;
      for (;;) {
        const still = await page.locator(`a[href*="/raport/factura/${id}/"]`).count()
          .catch(() => 0);
        if (!still) break;
        if (Date.now() > deadline) throw new Error(`document ${id} is still in the report - delete did not take`);
        await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        await page.waitForSelector(S.invoiceLink, { timeout: 15_000 }).catch(() => {});
      }
      out({ deleted: id });
      return true;
    }

    if (cmd === 'inspect') {
      const id = flag('id') ?? '';
      const target = flag('page') === 'view' ? url.view(id)
                   : flag('page') === 'copy' ? url.copy(id)
                   : flag('page') === 'report' ? url.report
                   : url.edit(id);
      await page.goto(target, { waitUntil: 'domcontentloaded' });
      if (flag('page') === 'report') await page.waitForSelector(S.invoiceLink, { timeout: 30_000 });
      await page.waitForLoadState('domcontentloaded');
      const expr = flag('js') ?? `({
        url: location.href,
        title: document.title,
        frames: [...document.querySelectorAll('iframe')].map(f => (f.src || '').slice(0, 80)),
        buttons: [...document.querySelectorAll('button,a')]
          .filter(e => e.offsetWidth || e.offsetHeight)
          .map(e => ({ id: e.id, txt: (e.innerText || '').trim().slice(0, 40) }))
          .filter(e => e.txt).slice(0, 30),
        bodyStart: document.body.innerText.replace(/\\s+/g, ' ').slice(0, 300)
      })`;
      out(await page.evaluate(expr));
      return true;
    }

    /* Issue a new invoice off an existing one. The API's `create` is gone on
     * this subscription, so this is the only path left for a NEW document whose
     * price differs from the template's. */
    if (cmd === 'issue') {
      const opts = {
        template: need('template'), description: need('desc'), price: need('price'),
        qty: flag('qty'), term: flag('term'), vat: flag('vat'), mentions: flag('mentions'), note: flag('note'),
        dryRun: has('dry-run'),
      };
      const { staged } = await issueFromTemplate(page, opts);
      if (opts.dryRun) { out({ dryRun: true, staged }); return true; }
      /* Verify from the REPORT, not from the form that was just driven. */
      const today = new Date();
      const dd = String(today.getDate()).padStart(2, '0');
      const mm = String(today.getMonth() + 1).padStart(2, '0');
      const stamp = `${dd}/${mm}/${today.getFullYear()}`;
      const rows = (await report(page, { from: stamp, to: stamp }))
        .filter(r => r.issueDate === stamp);
      out({ staged, issuedToday: rows });
      return true;
    }

    /* Change the price (and line text) of an issued invoice IN PLACE, keeping its
     * number - for a fix caught before the document went anywhere. Verified from
     * the PDF, the only place that shows what was stored. */
    if (cmd === 'reprice') {
      const id = need('id');
      const opts = { template: id, editId: id, description: need('desc'), price: need('price'),
        term: flag('term'), note: flag('note'), dryRun: has('dry-run') };
      const { staged } = await issueFromTemplate(page, opts);
      if (opts.dryRun) { out({ dryRun: true, staged }); return true; }
      const text = (await pdfText(await pdfBytes(page, id))).text.replace(/\s+/g, ' ');
      const want = Number(opts.price).toFixed(2);
      const shown = want.replace(/^(\d+)(\d{3})\./, '$1 $2.');
      const ok = text.includes(shown) || text.includes(want);
      out({ id, staged, pdfShowsPrice: ok });
      if (!ok) throw new Error(`PDF of ${id} does not show ${want} - check it by hand`);
      return true;
    }

    /* Storno through the web app (API off): stages the negated copy, saves a draft. */
    if (cmd === 'stornoweb') {
      const dryRun = has('dry-run');
      const { staged } = await stornoFromInvoice(page, need('id'), { mentions: flag('mentions'), dryRun });
      if (dryRun) { out({ dryRun: true, staged }); return true; }
      const today = new Date();
      const stamp = `${String(today.getDate()).padStart(2, '0')}/${String(today.getMonth() + 1).padStart(2, '0')}/${today.getFullYear()}`;
      out({ staged, issuedToday: (await report(page, { from: stamp, to: stamp })).filter(r => r.issueDate === stamp) });
      return true;
    }

    /* `issue` leaves an unnumbered draft; this is what numbers it. */
    if (cmd === 'finalize') {
      const id = need('id');
      await finalizeDraft(page, id);
      const rows = await report(page, { from: flag('from'), to: flag('to') });
      out({ finalized: id, row: rows.find(r => r.id === id) ?? null });
      return true;
    }

    if (cmd === 'pdf') {
      const id = need('id');
      await page.goto(url.view(id), { waitUntil: 'domcontentloaded' });
      log(`PDF ${id} -> ${await downloadPdf(page, outDir, flag('name'))}`);
      return true;
    }

    if (cmd === 'copy') {
      const tpl = need('template');
      const rows = parseCsv(need('csv'));
      const seriesName = flag('series', 'P')!;
      const nextOf = async () => {
        const s = (await sb.listSeries('factura')).find((x: any) => x.name === seriesName);
        if (!s) throw new Error(`series ${seriesName} not found`);
        return Number(s.nextNumber);
      };
      log(`Creating ${rows.length} invoices from template ${tpl} into series ${seriesName}`);
      for (const [i, [description, filename]] of rows.entries()) {
        const before = await nextOf();
        await createFromTemplate(page, tpl, description);

        /* The API decides whether it was issued. Polling the series is both the
         * confirmation and the way to learn the number - the page no longer
         * reports either reliably. */
        let issued = 0;
        const deadline = Date.now() + 30_000;
        for (;;) {
          const now = await nextOf();
          if (now > before) { issued = now - 1; break; }
          if (Date.now() > deadline) {
            throw new Error(`${seriesName} did not advance past ${before - 1} - the document was saved but not issued. ` +
              `Confirm or delete the leftover in SmartBill before re-running, or this row will be created twice.`);
          }
          await new Promise(r => setTimeout(r, 500));
        }

        // PDF over the API: no compact-view iframe, nothing to break.
        const { bytes } = await sb.invoicePdf(seriesName, String(issued));
        const file = savePdf(bytes, outDir, filename ?? `${seriesName}${issued}.pdf`);
        log(`[${i + 1}/${rows.length}] ${seriesName}${issued}  ${file}`);
        await jitter();
      }
      return true;
    }

    if (cmd === 'edit') {
      const rows = parseCsv(need('csv'));
      log(`Rewriting ${rows.length} invoices`);
      for (const [i, [id, description, filename]] of rows.entries()) {
        await editDescription(page, id, description);
        /* editDescription is strict, so reaching here means SmartBill confirmed
         * the save. Re-download the PDF too: the whole point of an edit is the
         * new PDF, and 'saved' without one is a half-finished job. */
        const number = (await list(page)).find(x => x.id === id)?.number.replace(/\s/g, '');
        /* Through the page, not sb.invoicePdf: the API is off on this
         * subscription, so the API path threw AFTER the edit had already been
         * saved - the work landed and the command still reported failure. */
        const file = savePdf(await pdfBytes(page, id), outDir, filename ?? `${number ?? id}.pdf`);
        log(`[${i + 1}/${rows.length}] ${number ?? `id ${id}`}  ${file}`);
        await jitter();
      }
      return true;
    }
    /* Point a DRAFT at a newly created customer. `issue` inherits the template's
     * client and there is no other way to change it; `reclient` is the wrong
     * tool because it edits the existing customer record in place. */
    /* Set the payment TERM on an existing document.
     *
     * Needed because any later save of the invoice - `pickclient` included -
     * re-applies the term from the form, and the form carries whatever the
     * TEMPLATE had. An invoice issued off a 60-day template silently gets a
     * 60-day due date even when `issue --term` asked for 30. */
    if (cmd === 'setterm') {
      const id = need('id');
      const term = need('term');
      await page.goto(url.edit(id), { waitUntil: 'domcontentloaded' });
      await page.waitForSelector(S.editPencil, { timeout: 30_000 });
      await page.selectOption('#payment_term_select', { label: term });
      const due = await page.evaluate<string>(
        `[(document.querySelector('#due_day')||{}).value,(document.querySelector('#due_month')||{}).value,(document.querySelector('#due_year')||{}).value].join('/')`
      );
      await page.click(S.saveInvoice);
      await page.waitForSelector('text=/salvat cu succes/i', { timeout: 20_000 }).catch(() => {});
      // Ground truth is the PDF, not the select we just changed.
      const { text } = await pdfText(await pdfBytes(page, id));
      const printed = (text.replace(/\s+/g, ' ').match(/Termen plata:?\s*([0-9\/.]+)/i) ?? [])[1];
      log(`setterm ${id} -> "${term}"; form due ${due}; PDF says ${printed ?? '(not found)'}`);
      return true;
    }

    /* Record money received against an invoice, through the web app's own
     * "Incaseaza factura" modal - the browser twin of the API `pay`, which is
     * dead on this subscription.
     *
     * The modal is opened by calling the page's own `pay_invoice(...)` (the
     * onclick of the hidden #incaseazaLnk), so the remaining amount, currency
     * and client id are SmartBill's, not ours. Setting the DATE matters beyond
     * the books: on a foreign-currency invoice the page re-fetches
     * `/core/exchange_rate_at_date/` on change, so the rate becomes the BNR rate
     * of the value date (5.3447 on 05/10/2026 - the same figure BT prints as
     * "CURS ... ECHIVALENT LEI" on the statement). Leave it at today and every
     * EUR receipt is booked at the wrong rate.
     *
     * Ground truth afterwards is `/documente/suma_restanta/`, the endpoint the
     * modal itself uses to compute what is still unpaid. */
    if (cmd === 'payweb') {
      const id = need('id');
      const [dd, mm, yyyy] = need('date').split('/');     // dd/mm/yyyy, the value date
      const type = flag('type', 'p')!;                   // p = Ordin plata
      const iban = flag('iban');
      const dry = has('dry-run');
      const remaining = async () => Number((await page.evaluate<any>(
        `$.ajax({url:'/documente/suma_restanta/',type:'POST',dataType:'json',cache:false,data:{invoice_id:${JSON.stringify(id)}}})`
      )).remaining_sum);

      await page.goto(url.view(id), { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('#incaseazaLnk', { state: 'attached', timeout: 30_000 });
      const before = await remaining();
      const value = Number(flag('value') ?? before);
      if (before <= 0) { out({ id, alreadyPaid: true, remaining: before }); return true; }
      if (value > before + 0.005) throw new Error(`value ${value} exceeds the ${before} still unpaid on ${id}`);

      const onclick = (await page.getAttribute('#incaseazaLnk', 'onclick'))!.replace(/return false;?/, '');
      await page.evaluate(onclick);
      await page.waitForFunction(`!!document.querySelector('#modal_incasare_factura') && document.querySelector('#modal_incasare_factura').offsetHeight > 0 && $('#payment_value').val() !== ''`, null, { timeout: 30_000 });
      await page.evaluate(`$('#payment_type').easyDropDown('select', ${JSON.stringify(type)}); $('#payment_type').trigger('change')`);
      await page.waitForTimeout(800);
      const rateReq = page.waitForResponse(r => r.url().includes('/core/exchange_rate_at_date/'), { timeout: 8_000 }).catch(() => null);
      await page.evaluate(`$('#payment_year').val(${JSON.stringify(yyyy)}).trigger('change').trigger('blur');
        $('#payment_month').val(${JSON.stringify(mm)}).trigger('change').trigger('blur');
        $('#payment_day').val(${JSON.stringify(dd)}).trigger('change').trigger('blur');`);
      await rateReq;
      await page.waitForTimeout(800);
      await page.evaluate(`$('#payment_value').val(${JSON.stringify(value.toFixed(2))}).trigger('change').trigger('blur')`);
      if (iban) {
        const opt = await page.evaluate<string>(`($('#payment_bankaccount option').filter((i,o)=>$(o).data('iban')===${JSON.stringify(iban)}).val())||''`);
        if (!opt) throw new Error(`no bank account with IBAN ${iban} offered for this invoice's currency`);
        await page.evaluate(`$('#payment_bankaccount').easyDropDown('select', ${JSON.stringify(opt)}); $('#payment_bankaccount').trigger('change')`);
      }
      const staged = await page.evaluate<any>(`({type:$('#payment_type').val(), date:[$('#payment_day').val(),$('#payment_month').val(),$('#payment_year').val()].join('/'),
        value:$('#payment_value').val(), currency:$('#payment_currency').text().trim(), rate:$('#exchange_rate_div').is(':visible')?$('#exchange_rate').val():null,
        bank:$('#payment_bankaccount option:selected').data('iban')||null})`);
      if (staged.date !== `${dd}/${mm}/${yyyy}`) throw new Error(`date did not stick: ${JSON.stringify(staged)}`);
      if (dry) { out({ id, dryRun: true, remaining: before, staged }); return true; }

      await page.click('#payBtn');
      /* A warning (future date, cash limit) comes back as an in-page YesNoDialog;
       * anything we did not expect is reported, never clicked through. */
      const done = await Promise.race([
        page.waitForResponse(r => r.request().method() === 'POST' && /\/incasari\//.test(r.url()) && !/tip_incasare/.test(r.url()), { timeout: 30_000 }).then(r => `saved via ${new URL(r.url()).pathname}`),
        page.waitForSelector('.ask_dialog:visible, .alert_dialog:visible', { timeout: 30_000 }).then(async e => `dialog: ${(await e.innerText()).replace(/\s+/g, ' ').slice(0, 300)}`),
      ]).catch(e => `no response: ${e.message}`);
      await page.waitForTimeout(2_000);
      /* Log BEFORE verifying. On 2 Nov 2026 the save of P257 landed, then the
       * throttle (see SKILL.md) turned the verification POST into a 403 page,
       * $.ajax threw, and the run ended with no output and no log line - a real
       * receipt that looked exactly like "never ran". Re-running it would have
       * been refused only because the remaining amount was already 0. */
      log(`payweb ${id} ${staged.date} ${staged.value} ${staged.currency} rate ${staged.rate ?? '-'} -> ${done}`);
      const after = await remaining().catch(e => {
        out({ id, staged, result: done, verified: false, error: String(e).slice(0, 200),
              hint: 'the save may have landed - check suma_restanta before re-running' });
        process.exitCode = 2;
        return null;
      });
      if (after === null) return true;
      const settled = Math.abs(after - (before - value)) < 0.01;
      out({ id, staged, result: done, remainingBefore: before, remainingAfter: after, settled });
      log(`payweb ${id} ${staged.date} ${staged.value} ${staged.currency} rate ${staged.rate ?? '-'} -> remaining ${after}`);
      if (!settled) process.exitCode = 1;
      return true;
    }

    /* Attach an EXISTING customer (by CIF or name) to a draft, via the header
     * autocomplete - no new nomenclator entry, no edit of the template's one. */
    if (cmd === 'pickclient') {
      const id = need('id');
      const q = need('query');
      const dry = has('dry-run');
      const r = await pickInvoiceClient(page, id, q, { dryRun: dry });
      log(`${dry ? 'DRY-RUN: ' : ''}pickclient ${id} "${q}" -> ${JSON.stringify(r)}`);
      if (!dry) {
        const { text } = await pdfText(await pdfBytes(page, id));
        log(`PDF now shows: ${(summarize(text).party ?? '(none)')}`);
      }
      return true;
    }

    if (cmd === 'newclient') {
      const want = {
        name: need('name'),
        address: flag('address')?.replace(/\\n/g, '\n'),
        city: flag('city'),
        county: flag('county'),
        country: flag('country'),
        cif: flag('vat'),
        regCom: flag('regcom'),
        email: flag('email'),
        brand: flag('brand'),
      };
      const id = need('id');
      const dry = has('dry-run');
      const staged = await addInvoiceClient(page, id, want, { dryRun: dry });
      log(`${dry ? 'DRY-RUN: ' : ''}newclient ${id} -> ${JSON.stringify(staged)}`);
      if (!dry) {
        const { text } = await pdfText(await pdfBytes(page, id));
        const flat = text.replace(/\s+/g, ' ');
        if (!flat.includes(want.name)) throw new Error(`PDF still does not show "${want.name}"`);
        if (want.cif && !flat.replace(/\s/g, '').includes(want.cif.replace(/\s/g, ''))) {
          throw new Error(`PDF does not carry VAT code "${want.cif}"`);
        }
        log(`verified in PDF: ${want.name} / ${want.cif ?? '(no vat)'}`);
      }
      return true;
    }

    if (cmd === 'reclient') {
      const want = {
        name: need('name'),
        address: flag('address')?.replace(/\\n/g, '\n'),
        city: flag('city'),
        county: flag('county'),
        country: flag('country'),
        cif: flag('vat'),
        regCom: flag('regcom'),
        email: flag('email'),
        brand: flag('brand'),
      };
      const dry = has('dry-run');

      // number <-> id both ways; ids alone cannot be verified against a PDF.
      const all = await list(page);
      const byNumber = new Map(all.map(i => [i.number.replace(/\s/g, ''), i.id]));
      const byId = new Map(all.map(i => [i.id, i.number.replace(/\s/g, '')]));

      let targets: { number: string; id: string }[];
      if (flag('ids')) {
        targets = flag('ids')!.split(',').map(s => s.trim()).filter(Boolean)
          .map(id => ({ id, number: byId.get(id) ?? '' }));
      } else {
        const series = need('series');
        const from = Number(need('from')), to = Number(need('to'));
        targets = [];
        for (let n = from; n <= to; n++) {
          const number = `${series}${n}`;
          const id = byNumber.get(number);
          if (!id) throw new Error(`${number} is not in the current report period`);
          targets.push({ number, id });
        }
      }

      const names = new Map<string, string>();
      if (flag('csv')) for (const [number, filename] of parseCsv(flag('csv')!)) names.set(number, filename);

      log(`${dry ? 'DRY-RUN: ' : ''}re-clienting ${targets.length} invoice(s) to "${want.name}"`);
      for (const [i, t] of targets.entries()) {
        const staged = await setInvoiceClient(page, t.id, want, { dryRun: dry });
        let verdict = dry ? 'staged (not saved)' : 'saved';

        // Ground truth is the PDF, not the form we just filled in. Fetched
        // through the page: sb.invoicePdf needs the API, which is off on this
        // subscription, and a verification step that cannot run is worse than
        // none - it would throw after the write had already landed.
        if (!dry && t.number) {
          const m = t.number.match(/^([A-Za-z]+)(\d+)$/);
          if (m) {
            const bytes = await pdfBytes(page, t.id);
            const { text } = await pdfText(bytes);
            const party = summarize(text).party ?? '';
            if (party.trim() !== want.name.trim()) {
              throw new Error(`${t.number}: PDF still shows "${party}" - stopping before the rest of the batch`);
            }
            // The name can land while the address silently does not - check both.
            const flat = text.replace(/\s+/g, ' ');
            for (const line of (want.address ?? '').split('\n').map(l => l.trim()).filter(Boolean)) {
              if (!flat.includes(line)) {
                throw new Error(`${t.number}: PDF is missing address line "${line}" - stopping before the rest of the batch`);
              }
            }
            // A right name over the template's VAT code is the worst outcome
            // here: it looks correct and bills the wrong legal entity.
            if (want.cif && !flat.replace(/\s/g, '').includes(want.cif.replace(/\s/g, ''))) {
              throw new Error(`${t.number}: PDF does not carry VAT code "${want.cif}" - stopping before the rest of the batch`);
            }
            verdict = 'verified in PDF';
            if (flag('out')) {
              savePdf(bytes, outDir, names.get(t.number) ?? `${t.number}.pdf`);
            }
          }
        }
        log(`[${i + 1}/${targets.length}] ${t.number || t.id}  ${verdict}  ${JSON.stringify(staged)}`);
        await jitter();
      }
      return true;
    }

    return false;
  } finally {
    await close();
  }
}

async function main() {
  const outDir = flag('out', './out')!;
  if (await runApi(outDir)) return;
  if (await runBrowser(outDir)) return;
  console.error(readFileSync(new URL('./cli.ts', import.meta.url), 'utf8').split('*/')[0]);
  process.exitCode = 1;
}

main().catch(e => { console.error(e.message); process.exitCode = 1; });
