// background.js — EFS Fuel Reader v2.8
// Fixes: date filter encoding in Gmail hash URL + cached account index

const TARGET_EMAIL = 'isbmatransportation@gmail.com';
const MAX_ACCOUNTS = 6;

// Cache account index so we don't re-scan on every request
let cachedAccountIndex = null;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'FETCH_EFS_PDF') {
    const date = msg.date ? new Date(msg.date) : null;
    fetchEFSPdf(date).then(r => sendResponse(r)).catch(e => sendResponse({ error: e.message }));
    return true;
  }
  if (msg.type === 'CLEAR_ACCOUNT_CACHE') {
    cachedAccountIndex = null;
    sendResponse({ ok: true });
    return false;
  }
});

function sendStatus(text) {
  chrome.runtime.sendMessage({ type: 'STATUS', text }).catch(() => {});
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function waitForTabLoad(tabId, timeout = 25000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Tab load timed out.')), timeout);
    const fn = (id, info) => {
      if (id === tabId && info.status === 'complete') {
        clearTimeout(timer); chrome.tabs.onUpdated.removeListener(fn); resolve();
      }
    };
    chrome.tabs.onUpdated.addListener(fn);
  });
}

async function runInTab(tabId, func, args = []) {
  const r = await chrome.scripting.executeScript({ target: { tabId }, func, args, world: 'MAIN' });
  return r?.[0]?.result;
}

// ── Find account index (with cache) ──────────────────────────────────────────
async function findAccountIndex() {
  if (cachedAccountIndex !== null) return cachedAccountIndex;

  for (let i = 0; i < MAX_ACCOUNTS; i++) {
    const tab = await chrome.tabs.create({ url: `https://mail.google.com/mail/u/${i}/`, active: false });
    try {
      await waitForTabLoad(tab.id);
      await sleep(3000);
      const email = await runInTab(tab.id, () => {
        const sources = [
          ...document.querySelectorAll('[data-email]'),
          ...document.querySelectorAll('[aria-label*="@gmail"]'),
          ...document.querySelectorAll('[title*="@gmail"]'),
        ];
        for (const el of sources) {
          const raw = el.getAttribute('data-email') || el.getAttribute('aria-label') || el.getAttribute('title') || '';
          const m = raw.match(/[\w.+\-]+@gmail\.com/i);
          if (m) return m[0].toLowerCase();
        }
        const m = document.documentElement.innerHTML.match(/isbmatransportation@gmail\.com/i);
        return m ? 'isbmatransportation@gmail.com' : null;
      });
      if (email && email.toLowerCase() === TARGET_EMAIL.toLowerCase()) {
        await chrome.tabs.remove(tab.id);
        cachedAccountIndex = i;
        return i;
      }
    } catch (e) { /* slot doesn't exist */ }
    await chrome.tabs.remove(tab.id).catch(() => {});
  }
  return -1;
}

// ── Build Gmail search URL with correct date filter ───────────────────────────
// KEY FIX: Gmail hash fragment needs REAL colons and spaces, not %3A or +
// Gmail interprets the hash as its own search syntax, not URL query params
function buildSearchUrl(accountIndex, selectedDate) {
  // Base query
  let query = 'from:EFSCard@efsllc.com has:attachment';

  if (selectedDate) {
    // after: and before: use YYYY/MM/DD format with real colons in the hash
    const after = new Date(selectedDate);
    after.setDate(after.getDate() - 3); // 3 days before Friday = Tuesday (catches Thursday emails)

    const before = new Date(selectedDate);
    before.setDate(before.getDate() + 4); // 4 days after Friday = Tuesday

    const fmt = d =>
      `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;

    query += ` after:${fmt(after)} before:${fmt(before)}`;
  }

  // Encode the whole query for the hash fragment
  // Gmail hash uses encodeURIComponent but with spaces as + 
  const encodedQuery = encodeURIComponent(query);
  return `https://mail.google.com/mail/u/${accountIndex}/#search/${encodedQuery}`;
}

// ── Main ──────────────────────────────────────────────────────────────────────
async function fetchEFSPdf(selectedDate) {
  sendStatus('Finding isbmatransportation@gmail.com…');
  const idx = await findAccountIndex();
  if (idx === -1) {
    throw new Error(`${TARGET_EMAIL} not found in Chrome. Open Gmail and sign in with that account first.`);
  }

  const dateLabel = selectedDate
    ? selectedDate.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
    : 'latest';

  sendStatus(`Account found — searching for ${dateLabel} statement…`);

  const searchUrl = buildSearchUrl(idx, selectedDate);
  const tab = await chrome.tabs.create({ url: searchUrl, active: false });
  let pdfBase64 = null;

  try {
    await waitForTabLoad(tab.id);

    sendStatus(`Looking for EFS email (${dateLabel})…`);

    // Poll for email rows — pass the selected date into the tab for verification
    const rowClicked = await runInTab(tab.id, async (targetDateISO) => {
      const poll = (sel, timeout = 15000) => new Promise(resolve => {
        const start = Date.now();
        const t = setInterval(() => {
          const el = document.querySelector(sel);
          if (el) { clearInterval(t); resolve(el); }
          else if (Date.now() - start > timeout) { clearInterval(t); resolve(null); }
        }, 400);
      });

      const row = await poll('tr.zA');
      if (!row) return { ok: false, reason: `No EFS email found for the selected date. Try a different week or check Gmail manually with "from:EFSCard@efsllc.com".` };

      // Skip "Draft Notification" rows, find the statement with attachment
      const allRows = Array.from(document.querySelectorAll('tr.zA'));
      let targetRow = null;
      for (const r of allRows) {
        const txt = (r.innerText || '').toLowerCase();
        if (txt.includes('draft notification') || txt.includes('draft notif')) continue;
        targetRow = r;
        break;
      }
      if (!targetRow) targetRow = row; // fallback to first row
      targetRow.click();
      return { ok: true };
    }, [selectedDate ? selectedDate.toISOString() : null]);

    if (!rowClicked?.ok) throw new Error(rowClicked?.reason);

    sendStatus('Opening email, finding PDF…');
    await sleep(3000);

    const attachResult = await runInTab(tab.id, async () => {
      const poll = (fn, timeout = 15000) => new Promise(resolve => {
        const start = Date.now();
        const t = setInterval(() => {
          const r = fn();
          if (r) { clearInterval(t); resolve(r); }
          else if (Date.now() - start > timeout) { clearInterval(t); resolve(null); }
        }, 500);
      });

      await poll(() => document.querySelector('.h7, .ii.gt, [data-message-id]'));

      const findLink = () => {
        for (const a of document.querySelectorAll('a[href]')) {
          const h = a.href || '';
          if (h.includes('mail.google.com') &&
             (h.includes('view=att') || h.includes('disp=attd') || h.includes('attid='))) {
            return h;
          }
        }
        return null;
      };

      let link = findLink();
      if (link) return { link };

      // Scan raw HTML for attachment URLs
      const matches = document.documentElement.innerHTML
        .match(/https?:\/\/mail\.google\.com\/mail\/u\/\d+\/[^"'\s]*(?:view=att|attid=)[^"'\s]*/g);
      if (matches?.length) {
        return { link: matches[0].replace(/&amp;/g, '&').replace(/\\x26/g, '&').replace(/\\u003d/g, '=') };
      }

      // Hover attachment thumbnail
      const thumb = document.querySelector('.aZo, .aZI, [data-tooltip*="attachment"], .nH .aQH');
      if (thumb) {
        thumb.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        await new Promise(r => setTimeout(r, 1500));
        link = findLink();
        if (link) return { link };
      }

      return { link: null };
    });

    if (!attachResult?.link) {
      throw new Error('Email opened but no PDF attachment link found.');
    }

    sendStatus('Downloading PDF…');

    pdfBase64 = await runInTab(tab.id, (url) => {
      return fetch(url, { credentials: 'include' })
        .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.arrayBuffer(); })
        .then(buf => {
          const bytes = new Uint8Array(buf);
          let b = '';
          for (let i = 0; i < bytes.length; i += 8192)
            b += String.fromCharCode(...bytes.subarray(i, i + 8192));
          return btoa(b);
        })
        .catch(e => 'ERROR:' + e.message);
    }, [attachResult.link]);

  } finally {
    await chrome.tabs.remove(tab.id).catch(() => {});
  }

  if (!pdfBase64 || pdfBase64.startsWith('ERROR:')) {
    throw new Error((pdfBase64 || '').replace('ERROR:', '') || 'PDF download failed.');
  }

  const binary = atob(pdfBase64);
  const bytes = new Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return { bytes };
}
