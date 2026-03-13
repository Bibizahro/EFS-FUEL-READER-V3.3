// popup.js — EFS Fuel Reader v2.6 with date picker
import * as pdfjsLib from './pdf.min.mjs';
pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('pdf.worker.min.mjs');

// ── Date helpers ──────────────────────────────────────────────────────────────

// Get the last N Fridays going back from today
function getRecentFridays(count = 4) {
  const fridays = [];
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  // Walk back to most recent Friday first
  while (d.getDay() !== 5) d.setDate(d.getDate() - 1);
  // If today IS Friday, that's first; otherwise we're already on last Friday
  for (let i = 0; i < count; i++) {
    fridays.push(new Date(d));
    d.setDate(d.getDate() - 7);
  }
  return fridays;
}

function formatFriday(date) {
  return date.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
}

function toYMD(date) {
  return date.toISOString().slice(0, 10); // YYYY-MM-DD
}

function labelForFriday(date, index) {
  if (index === 0) return 'Latest';
  if (index === 1) return '1 week ago';
  return `${index} weeks ago`;
}

// ── State ─────────────────────────────────────────────────────────────────────
let selectedDate = null; // Date object for the chosen Friday

// ── DOM Ready ─────────────────────────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
  buildDatePicker();

  document.getElementById('btn-go').addEventListener('click', onGoClicked);
  document.getElementById('btn-copy-all').addEventListener('click', copyAll);
  document.getElementById('btn-refresh').addEventListener('click', () => startFetch(selectedDate));
  document.getElementById('btn-back').addEventListener('click', showDatePicker);

  document.getElementById('driverList').addEventListener('click', e => {
    if (e.target.classList.contains('copy-btn')) copyValue(e.target);
  });
  document.getElementById('statusBox').addEventListener('click', e => {
    if (e.target.id === 'btn-retry') showDatePicker();
  });
  chrome.runtime.onMessage.addListener(msg => {
    if (msg.type === 'STATUS') updateSpinner(msg.text);
  });
});

function buildDatePicker() {
  const fridays = getRecentFridays(4);
  const list = document.getElementById('fridayList');
  list.innerHTML = '';

  fridays.forEach((fri, i) => {
    const btn = document.createElement('button');
    btn.className = 'friday-btn' + (i === 0 ? ' selected' : '');
    btn.dataset.date = toYMD(fri);
    btn.innerHTML = `
      <span class="fri-date">📅 ${formatFriday(fri)}</span>
      <span class="fri-label">${labelForFriday(fri, i)}</span>
    `;
    btn.addEventListener('click', () => {
      document.querySelectorAll('.friday-btn').forEach(b => b.classList.remove('selected'));
      btn.classList.add('selected');
      document.getElementById('customDate').value = '';
      selectedDate = new Date(fri);
    });
    list.appendChild(btn);
  });

  // Default to most recent Friday
  selectedDate = new Date(fridays[0]);

  showDatePicker();
}

function showDatePicker() {
  document.getElementById('datePicker').style.display = 'block';
  document.getElementById('statusBox').style.display = 'none';
  document.getElementById('reportArea').style.display = 'none';
  document.getElementById('footerMain').style.display = 'none';

  // Re-highlight whichever friday button matches selectedDate,
  // or default to the first one (latest) if none match
  const btns = document.querySelectorAll('.friday-btn');
  let matched = false;
  btns.forEach(btn => {
    const btnDate = new Date(btn.dataset.date + 'T12:00:00');
    const same = selectedDate &&
      btnDate.getFullYear() === selectedDate.getFullYear() &&
      btnDate.getMonth() === selectedDate.getMonth() &&
      btnDate.getDate() === selectedDate.getDate();
    btn.classList.toggle('selected', same);
    if (same) matched = true;
  });

  // If no match (custom date was used), clear custom field and reset to latest
  if (!matched) {
    document.getElementById('customDate').value = '';
    if (btns.length) {
      btns[0].classList.add('selected');
      selectedDate = new Date(btns[0].dataset.date + 'T12:00:00');
    }
  }
}

function onGoClicked() {
  const sel = document.querySelector('.friday-btn.selected');
  if (sel) selectedDate = new Date(sel.dataset.date + 'T12:00:00');
  if (!selectedDate) return;
  startFetch(selectedDate);
}

// ── UI helpers ─────────────────────────────────────────────────────────────────
function showSpinnerView(msg) {
  document.getElementById('datePicker').style.display = 'none';
  document.getElementById('reportArea').style.display = 'none';
  document.getElementById('footerMain').style.display = 'none';
  document.getElementById('statusBox').style.display = 'block';
  document.getElementById('spinnerEl').style.display = 'block';
  document.getElementById('statusMsg').className = 'status-msg';
  document.getElementById('statusMsg').textContent = msg;
  document.getElementById('retryArea').innerHTML = '';
}

function updateSpinner(msg) {
  const el = document.getElementById('statusMsg');
  if (el) el.textContent = msg;
}

function showError(msg) {
  document.getElementById('datePicker').style.display = 'none';
  document.getElementById('reportArea').style.display = 'none';
  document.getElementById('footerMain').style.display = 'none';
  document.getElementById('statusBox').style.display = 'block';
  document.getElementById('spinnerEl').style.display = 'none';
  document.getElementById('statusMsg').className = 'status-msg error';
  document.getElementById('statusMsg').textContent = '❌ ' + msg;
  document.getElementById('retryArea').innerHTML = `
    <br/>
    <button id="btn-retry" style="background:#f5c518;color:#000;border:none;border-radius:6px;
      padding:10px 22px;font-size:13px;font-weight:700;cursor:pointer;margin-top:10px;">
      ← Back to Date Picker
    </button>`;
}

// ── PDF Parsing ────────────────────────────────────────────────────────────────
async function parsePDF(bytes) {
  const pdf = await pdfjsLib.getDocument({ data: new Uint8Array(bytes) }).promise;
  const allPages = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const content = await page.getTextContent();
    allPages.push({ pageNum: p, items: content.items });
  }
  return allPages;
}

// ── Extract statement metadata from page 1 ────────────────────────────────────
// Looks for "Statement Date", "Statement Period", "Statement Number" in the PDF text
function extractStatementInfo(pages) {
  const info = { statementDate: null, periodStart: null, periodEnd: null, statementNumber: null };

  // Flatten all text from page 1 only (summary page)
  const page1 = pages[0];
  if (!page1) return info;

  // Sort items top-to-bottom, left-to-right
  const items = [...page1.items]
    .filter(i => i.str.trim())
    .sort((a, b) => {
      const dy = Math.round(b.transform[5]) - Math.round(a.transform[5]);
      return dy !== 0 ? dy : a.transform[4] - b.transform[4];
    });

  // Build rows
  const rowMap = new Map();
  for (const item of items) {
    const y = Math.round(item.transform[5]);
    let foundY = null;
    for (const ry of rowMap.keys()) {
      if (Math.abs(ry - y) <= 3) { foundY = ry; break; }
    }
    const key = foundY !== null ? foundY : y;
    if (!rowMap.has(key)) rowMap.set(key, []);
    rowMap.get(key).push({ text: item.str.trim(), x: item.transform[4] });
  }

  const rows = Array.from(rowMap.keys())
    .sort((a, b) => b - a)
    .map(y => rowMap.get(y).sort((a, b) => a.x - b.x).map(c => c.text));

  const datePattern = /\d{2}\/\d{2}\/\d{4}/;
  const periodPattern = /(\d{2}\/\d{2}\/\d{4})\s*[-–]\s*(\d{2}\/\d{2}\/\d{4})/;

  for (let i = 0; i < rows.length; i++) {
    const line = rows[i].join(' ');
    const nextLine = rows[i + 1]?.join(' ') || '';

    // Statement Period: "02/27/2026 - 03/05/2026" — may be on same or next row as label
    if (/statement\s*period/i.test(line)) {
      const checkLines = [line, nextLine, rows[i + 2]?.join(' ') || ''];
      for (const l of checkLines) {
        const m = l.match(periodPattern);
        if (m) { info.periodStart = m[1]; info.periodEnd = m[2]; break; }
      }
    }

    // Statement Date: label + value on same or next row
    if (/statement\s*date/i.test(line) && !info.statementDate) {
      const checkLines = [line, nextLine];
      for (const l of checkLines) {
        const m = l.match(datePattern);
        if (m) { info.statementDate = m[0]; break; }
      }
    }

    // Statement Number
    if (/statement\s*number/i.test(line) && !info.statementNumber) {
      const checkLines = [line, nextLine];
      for (const l of checkLines) {
        const m = l.match(/\b(\d{6,})\b/);
        if (m) { info.statementNumber = m[1]; break; }
      }
    }
  }

  return info;
}

function extractDriverData(pages) {
  const drivers = {};

  // Flatten all items, sort top→bottom left→right per page
  const allItems = [];
  for (const { items, pageNum } of pages) {
    for (const item of items) {
      if (item.str.trim()) {
        allItems.push({
          text: item.str.trim(),
          x: Math.round(item.transform[4]),
          y: Math.round(item.transform[5]),
          page: pageNum
        });
      }
    }
  }
  allItems.sort((a, b) =>
    a.page !== b.page ? a.page - b.page :
    b.y !== a.y ? b.y - a.y : a.x - b.x
  );

  // Group into rows (same page, within 5px Y)
  const rows = [];
  for (const item of allItems) {
    const last = rows[rows.length - 1];
    if (last && item.page === last[0].page && Math.abs(item.y - last[0].y) <= 5) {
      last.push(item);
    } else {
      rows.push([item]);
    }
  }

  // ── EFS Page 3 actual structure (confirmed from debug dump): ──────────────
  // The N-Firstname cell AND all dollar amounts are on THE SAME ROW:
  //   [00002] [02/27/2026] [N] [Diesel] [ULTRA LOW SULFUR DIESEL] [22] [N-Zokir]
  //   [150115146] [514583] [TA BALTIMORE] [139.400] [5.74] [0.00] [0.00]
  //   [800.02] [285.19] [1.00] [515.83] [MD]
  //
  // Then NEXT rows are:  [8]  then  [Kodirov]
  // TOTAL AMT = last dollar value on the N-Name row (515.83)
  // GALLONS   = 3-decimal value on the N-Name row (139.400)
  // LASTNAME  = first pure-alpha word in the next few rows (skip digits)

  for (let i = 0; i < rows.length; i++) {
    const rowTexts = rows[i].map(c => c.text);

    // Find N-Firstname on this row
    const nCell = rows[i].find(c => /^N-[A-Za-z]{2,}$/i.test(c.text));
    if (!nCell) continue;

    const firstName = nCell.text.slice(2); // strip "N-"

    // ── Amounts are on this SAME row ──────────────────────────────────────
    const vals = rowTexts.map(t => t.replace(/,/g, ''));

    // Gallons: X.XXX (3 decimal places)
    const gallonsList = vals
      .filter(t => /^\d{1,6}\.\d{3}$/.test(t))
      .map(Number)
      .filter(n => n > 0);
    const gallons = gallonsList[0] || 0;

    // Dollar amounts: X.XX (2 decimal places), positive
    const dollars = vals
      .filter(t => /^\d{1,7}\.\d{2}$/.test(t))
      .map(Number)
      .filter(n => n > 0);

    // TOTAL AMT = rightmost (last) dollar value = last column
    const totalAmt = dollars.length ? dollars[dollars.length - 1] : 0;
    if (totalAmt <= 0) continue;

    // ── Lastname: scan next few rows, skip pure digits/short tokens ───────
    const skipWord = /^(date|diesel|ultra|low|sulfur|reefer|truck|farm|heating|pmt|payment|beginning|ending|balance|invoice|check|loc|location|st|qty|gross|ppg|sales|tax|fed|amt|disc|fees|total|receipt|n|card|unit|prompt|category|description|fuel|type|count|volume|net|sub|discount|starting|isbma|transportation|inc|md|va|pa|dc|ny|nj|de|wv|oh|ga|fl|tx|ca|il|in|mi|mn|mo|nc|sc|tn|wi|ta|bp|shell|pilot|loves|flying|petro)$/i;

    let lastName = '';
    for (let j = i + 1; j <= i + 5 && j < rows.length; j++) {
      // Stop if we hit the next driver row
      if (rows[j].find(c => /^N-[A-Za-z]{2,}$/i.test(c.text))) break;
      const candidate = rows[j]
        .map(c => c.text)
        .find(t => /^[A-Za-z]{2,20}$/.test(t) && !skipWord.test(t));
      if (candidate) { lastName = candidate; break; }
    }

    const driverName = capitalize(firstName + (lastName ? ' ' + lastName : ''));
    if (!drivers[driverName]) drivers[driverName] = { amount: 0, gallons: 0 };
    drivers[driverName].amount += totalAmt;
    drivers[driverName].gallons += gallons;
  }

  return drivers;
}

function capitalize(name) {
  return name.replace(/\s+/g, ' ').trim()
    .split(' ')
    .map(w => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

// ── Render ─────────────────────────────────────────────────────────────────────
function renderReport(drivers, date, stmtInfo) {
  const sorted = Object.entries(drivers).sort(([a], [b]) => a.localeCompare(b));
  const totalAmount = sorted.reduce((s, [, v]) => s + v.amount, 0);
  const totalGallons = sorted.reduce((s, [, v]) => s + v.gallons, 0);

  document.getElementById('datePicker').style.display = 'none';
  document.getElementById('statusBox').style.display = 'none';
  document.getElementById('reportArea').style.display = 'block';
  document.getElementById('footerMain').style.display = 'flex';

  // Build meta block
  let metaHTML = '';
  if (stmtInfo?.periodStart && stmtInfo?.periodEnd) {
    metaHTML += `📆 <span>Period: ${stmtInfo.periodStart} – ${stmtInfo.periodEnd}</span><br>`;
  }
  if (stmtInfo?.statementDate) {
    metaHTML += `📅 <span>Statement Date: ${stmtInfo.statementDate}</span><br>`;
  }
  if (stmtInfo?.statementNumber) {
    metaHTML += `🔢 Statement #${stmtInfo.statementNumber}<br>`;
  }
  metaHTML += `📧 EFSCard@efsllc.com`;

  document.getElementById('reportMeta').innerHTML = metaHTML;
  document.getElementById('totalAmount').textContent = `$${totalAmount.toFixed(2)}`;
  document.getElementById('totalGallons').textContent = totalGallons > 0 ? `${totalGallons.toFixed(3)} gal total` : '';

  const list = document.getElementById('driverList');
  list.innerHTML = '';

  if (!sorted.length) {
    list.innerHTML = `<p style="color:#888;font-size:12px;text-align:center;padding:20px 0;">No driver data found in PDF.</p>`;
    return;
  }

  sorted.forEach(([name, data], idx) => {
    const card = document.createElement('div');
    card.className = 'driver-card';
    card.innerHTML = `
      <div class="rank-badge">${idx + 1}</div>
      <div class="driver-info">
        <div class="driver-name">${name}</div>
        ${data.gallons > 0 ? `<div class="driver-gallons">${data.gallons.toFixed(3)} gal</div>` : ''}
      </div>
      <div class="driver-amount">$${data.amount.toFixed(2)}</div>
      <button class="copy-btn" data-value="${name}: $${data.amount.toFixed(2)}">Copy</button>
    `;
    list.appendChild(card);
  });

  window._reportData = { sorted, totalAmount, totalGallons, date, stmtInfo };
}

// ── Copy ───────────────────────────────────────────────────────────────────────
function copyValue(btn) {
  navigator.clipboard.writeText(btn.dataset.value).then(() => {
    btn.textContent = '✓'; btn.classList.add('copied');
    setTimeout(() => { btn.textContent = 'Copy'; btn.classList.remove('copied'); }, 1500);
  });
}
function copyAll() {
  if (!window._reportData) return;
  const { sorted, totalAmount, totalGallons, date, stmtInfo } = window._reportData;
  const dateStr = date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  let header = `EFS Fuel Report — ${dateStr}`;
  if (stmtInfo?.periodStart && stmtInfo?.periodEnd) {
    header += `\nPeriod: ${stmtInfo.periodStart} – ${stmtInfo.periodEnd}`;
  }
  if (stmtInfo?.statementNumber) header += `\nStatement #${stmtInfo.statementNumber}`;
  let text = `${header}\n${'='.repeat(40)}\n`;
  sorted.forEach(([name, d]) => {
    text += `${name}: $${d.amount.toFixed(2)}${d.gallons > 0 ? ` (${d.gallons.toFixed(3)} gal)` : ''}\n`;
  });
  text += `${'='.repeat(40)}\nTOTAL: $${totalAmount.toFixed(2)}`;
  navigator.clipboard.writeText(text);
}

// ── Success sound ─────────────────────────────────────────────────────────────
function playDoneSound() {
  try {
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    const notes = [
      { freq: 523.25, start: 0,    dur: 0.12 }, // C5
      { freq: 659.25, start: 0.13, dur: 0.12 }, // E5
      { freq: 783.99, start: 0.26, dur: 0.20 }, // G5
    ];
    notes.forEach(({ freq, start, dur }) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.type = 'sine';
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0, ctx.currentTime + start);
      gain.gain.linearRampToValueAtTime(0.3, ctx.currentTime + start + 0.02);
      gain.gain.linearRampToValueAtTime(0, ctx.currentTime + start + dur);
      osc.start(ctx.currentTime + start);
      osc.stop(ctx.currentTime + start + dur + 0.05);
    });
  } catch(e) {}
}

// ── Main ───────────────────────────────────────────────────────────────────────
// ── Debug view ────────────────────────────────────────────────────────────────
function showDebugView(text) {
  document.getElementById('datePicker').style.display = 'none';
  document.getElementById('reportArea').style.display = 'none';
  document.getElementById('footerMain').style.display = 'none';
  document.getElementById('statusBox').style.display = 'block';
  document.getElementById('spinnerEl').style.display = 'none';
  document.getElementById('statusMsg').className = 'status-msg error';
  document.getElementById('statusMsg').textContent = '❌ PDF found but parser could not read driver data.';
  document.getElementById('retryArea').innerHTML = `
    <br/>
    <textarea id="debugDump" readonly style="width:100%;height:160px;background:#111;color:#0f0;
      font-size:9px;font-family:monospace;border:1px solid #333;padding:6px;margin-top:8px;
      resize:none;border-radius:4px;">${text.replace(/</g,'&lt;').slice(0,4000)}</textarea>
    <br/>
    <button id="btn-copy-debug" style="background:#f5c518;color:#000;border:none;border-radius:6px;
      padding:8px 16px;font-size:12px;font-weight:700;cursor:pointer;margin-top:8px;">
      📋 Copy Debug Text
    </button>
    &nbsp;
    <button id="btn-retry" style="background:#333;color:#ccc;border:1px solid #555;border-radius:6px;
      padding:8px 16px;font-size:12px;cursor:pointer;margin-top:8px;">
      ← Back
    </button>`;
  document.getElementById('btn-copy-debug')?.addEventListener('click', () => {
    navigator.clipboard.writeText(window._debugText || text);
    document.getElementById('btn-copy-debug').textContent = '✓ Copied!';
  });
}


async function startFetch(date) {
  try {
    const dateStr = formatFriday(date);
    showSpinnerView(`Searching for report: ${dateStr}…`);

    const result = await new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(
        { type: 'FETCH_EFS_PDF', date: date.toISOString() },
        resp => {
          if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
          if (resp?.error) return reject(new Error(resp.error));
          resolve(resp);
        }
      );
    });

    updateSpinner('Parsing PDF…');
    const pages = await parsePDF(result.bytes);

    updateSpinner('Extracting driver costs…');

    // Safety check: detect if we got the wrong email (Draft Notification)
    const allPageText = pages.flatMap(p => p.items.map(i => i.str)).join(' ');
    if (/draft notification/i.test(allPageText)) {
      throw new Error('Wrong email opened — got a "Draft Notification" instead of the statement PDF. EFS sends two emails; the extension picked the wrong one. Try clicking "Fetch Report" again or check Gmail manually for the "Inv #" statement email.');
    }

    const drivers = extractDriverData(pages);
    const stmtInfo = extractStatementInfo(pages);

    if (!Object.keys(drivers).length) {
      // Debug: dump raw PDF text so we can see what pdf.js extracted
      const debugLines = [];
      for (const { pageNum, items } of pages) {
        debugLines.push('\n=== PAGE ' + pageNum + ' ===');
        const sorted2 = [...items]
          .filter(i => i.str.trim())
          .sort((a,b) => b.transform[5]-a.transform[5] || a.transform[4]-b.transform[4]);
        let lastY2 = null, rowBuf2 = [];
        const flush2 = () => { if(rowBuf2.length) debugLines.push(rowBuf2.join(' | ')); rowBuf2=[]; };
        for (const item of sorted2) {
          const y2 = Math.round(item.transform[5]);
          if (lastY2 !== null && Math.abs(y2 - lastY2) > 5) flush2();
          rowBuf2.push('[' + item.str.trim() + ']');
          lastY2 = y2;
        }
        flush2();
      }
      window._debugText = debugLines.join('\n');
      console.log('[EFS DEBUG]', window._debugText);
      showDebugView(window._debugText);
      return;
    }

    renderReport(drivers, date, stmtInfo);
    playDoneSound();
  } catch (err) {
    console.error('[EFS]', err);
    showError(err.message || 'Unexpected error.');
  }
}
