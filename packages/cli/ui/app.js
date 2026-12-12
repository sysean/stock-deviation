const state = { kind: 'today', timer: null };

const money = (value) => (Number.isFinite(value) ? value.toFixed(2) : '—');
const pct = (value) => (Number.isFinite(value) ? `${value >= 0 ? '+' : ''}${value.toFixed(2)}%` : '—');
const shortDate = (value) => (value ? value.slice(5) : '—');

function statusCell(row, showSealed = false) {
  // The sealed mark is a today question: on the projection list the quote is the
  // previous close, so "on the ceiling" there would be a category error.
  const sealed = showSealed && row.atLimitUp ? '<span class="tag limit">封板</span>' : '';
  if (row.status === 'breached') return `${sealed}<span class="tag bad">已越线</span>`;
  if (row.status === 'near') return `${sealed}<span class="tag warn">逼近</span>`;
  if (row.holdDays === 0) return `${sealed}<span class="tag ok">已脱线</span>`;
  return `${sealed}<span class="tag ok">安全</span>`;
}

function flow(row, payload) {
  // On the projection list prevClose is today's close, so "today's move" is not
  // a meaningful column; the wall and the head-room are.
  const showChange = payload.basis !== 'projection' && Number.isFinite(row.changePct);
  return {
    change: showChange && !row.quoteMissing ? pct(row.changePct) : '—',
    changeClass: showChange ? (row.changePct >= 0 ? 'up' : 'down') : '',
    hold: row.holdDays === null ? '?' : String(row.holdDays),
    free: row.holdDays === 0 || !row.freeFrom ? '—' : shortDate(row.freeFrom),
  };
}

/* ---------- the shortlist, as a table row and as a phone card ---------- */

function listCells(row, payload) {
  const view = flow(row, payload);
  const today = payload.kind === 'today';
  return [
    `<td class="mono">${row.code}</td>`,
    `<td>${row.name}</td>`,
    `<td class="num mono">${row.quoteMissing ? '—' : money(row.price)}</td>`,
    `<td class="num mono ${view.changeClass}">${view.change}</td>`,
    `<td class="num mono">${money(row.wall10)}</td>`,
    `<td class="num mono">${pct(row.redlinePct)}</td>`,
    `<td class="num mono ${row.roomPct <= 2 ? 'hot' : ''}">${pct(row.roomPct)}</td>`,
    `<td class="num mono">${view.hold}</td>`,
    `<td class="mono">${view.free}</td>`,
    `<td>${statusCell(row, today)}</td>`,
  ];
}

function listCard(row, payload) {
  const view = flow(row, payload);
  return `
      <div class="card-head">
        <span class="card-name">${row.name}</span>
        <span class="card-code mono">${row.code}</span>
        ${statusCell(row, payload.kind === 'today')}
      </div>
      <div class="card-body">
        <span class="price mono">${row.quoteMissing ? '—' : money(row.price)}</span>
        <span class="mono ${view.changeClass}">${view.change}</span>
        <span class="kv-right"><i>余量</i><b class="mono ${row.roomPct <= 2 ? 'hot' : ''}">${pct(row.roomPct)}</b></span>
      </div>
      <div class="card-meta">
        <span><i>红线</i><b class="mono">${money(row.wall10)}</b></span>
        <span><i>红线涨幅</i><b class="mono">${pct(row.redlinePct)}</b></span>
        <span><i>卡</i><b class="mono">${view.hold}</b><em>天</em></span>
        <span><i>解禁</i><b class="mono">${view.free}</b></span>
      </div>`;
}

function renderTable(rows, payload) {
  const body = document.querySelector('#rows');
  body.innerHTML = '';
  for (const row of rows) {
    const tr = document.createElement('tr');
    tr.className = row.status;
    tr.innerHTML = listCells(row, payload).join('');
    body.append(tr);
  }
}

function renderCards(rows, payload) {
  const wrap = document.querySelector('#cards');
  wrap.innerHTML = '';
  for (const row of rows) {
    const card = document.createElement('article');
    card.className = `card ${row.status}`;
    card.innerHTML = listCard(row, payload);
    wrap.append(card);
  }
}

/* ---------- today's sealed boards that must be held down from tomorrow ---------- */

/**
 * The panel's admission: the quote is on today's limit-up price, the name has
 * not already crossed the line today, and tomorrow's rung still pierces on a
 * limit-up. `capTomorrow === null` means there is no tomorrow rung (no quote, no
 * anchors) and such a name is left out rather than guessed at.
 */
function capSelection(rows) {
  const sealed = rows.filter((row) => row.atLimitUp && row.status !== 'breached');
  const capping = sealed
    .filter((row) => row.capTomorrow === true)
    .sort((left, right) => (left.tomorrowRoomPct ?? 99) - (right.tomorrowRoomPct ?? 99));
  return { sealed, capping, free: sealed.length - capping.length };
}

function capCells(row) {
  return [
    `<td class="mono">${row.code}</td>`,
    `<td>${row.name}</td>`,
    `<td class="num mono">${money(row.price)}</td>`,
    `<td class="num mono ${row.changePct >= 0 ? 'up' : 'down'}">${pct(row.changePct)}</td>`,
    `<td class="num mono">${money(row.tomorrowWall)}</td>`,
    `<td class="num mono hot">${pct(row.tomorrowRoomPct)}</td>`,
    `<td class="num mono">${row.holdDays === null ? '?' : String(row.holdDays)}</td>`,
    `<td class="mono">${row.holdDays === 0 || !row.freeFrom ? '—' : shortDate(row.freeFrom)}</td>`,
  ];
}

function capCard(row) {
  return `
      <div class="card-head">
        <span class="card-name">${row.name}</span>
        <span class="card-code mono">${row.code}</span>
        <span class="tag limit">封板</span>
      </div>
      <div class="card-body">
        <span class="price mono">${money(row.price)}</span>
        <span class="mono ${row.changePct >= 0 ? 'up' : 'down'}">${pct(row.changePct)}</span>
        <span class="kv-right"><i>明日余量</i><b class="mono hot">${pct(row.tomorrowRoomPct)}</b></span>
      </div>
      <div class="card-meta">
        <span><i>明日红线</i><b class="mono">${money(row.tomorrowWall)}</b></span>
        <span><i>卡</i><b class="mono">${row.holdDays === null ? '?' : String(row.holdDays)}</b><em>天</em></span>
        <span><i>解禁</i><b class="mono">${row.holdDays === 0 || !row.freeFrom ? '—' : shortDate(row.freeFrom)}</b></span>
      </div>`;
}

function renderCap(payload) {
  const panel = document.querySelector('#cap');
  if (payload.kind !== 'today' || !payload.forDate) {
    panel.hidden = true;
    return;
  }
  panel.hidden = false;

  const rows = payload.rows ?? [];
  const { sealed, capping, free } = capSelection(rows);
  const note = [];
  if (rows.length === 0) {
    note.push('今日还没有名单，先跑一次 deviation scan');
  } else if (sealed.length === 0) {
    note.push('今日没有封板的票');
  } else {
    note.push('今日封板，明日再一个涨停仍会穿线');
  }
  if (free > 0) {
    note.push(`另有 ${free} 只封板但明日涨停已不穿线`);
  }
  document.querySelector('#cap-note').textContent = note.join(' · ');
  document.querySelector('#cap-count').textContent = `${capping.length} 只`;

  const body = document.querySelector('#cap-rows');
  const cards = document.querySelector('#cap-cards');
  body.innerHTML = '';
  cards.innerHTML = '';
  if (capping.length === 0) {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td class="empty-cell" colspan="8">今日没有需要明日开卡的封板票</td>';
    body.append(tr);
    const empty = document.createElement('p');
    empty.className = 'empty';
    empty.textContent = '今日没有需要明日开卡的封板票';
    cards.append(empty);
    return;
  }
  for (const row of capping) {
    const tr = document.createElement('tr');
    tr.className = 'sealed';
    tr.innerHTML = capCells(row).join('');
    body.append(tr);

    const card = document.createElement('article');
    card.className = 'card sealed';
    card.innerHTML = capCard(row);
    cards.append(card);
  }
}

function render(payload) {
  const empty = document.querySelector('#empty');
  const meta = document.querySelector('#meta');
  const rows = payload.rows ?? [];
  empty.hidden = rows.length > 0;
  empty.textContent =
    state.kind === 'next' ? '明日名单在今晚收盘扫描后生成（15:05 左右）' : '还没有名单，先跑一次 deviation scan';
  renderTable(rows, payload);
  renderCards(rows, payload);
  renderCap(payload);
  meta.textContent = [
    payload.forDate ? payload.forDate.slice(5) : '无名单',
    payload.asof ? `数据 ${payload.asof.slice(5)}` : '',
    `${rows.length} 只`,
  ]
    .filter(Boolean)
    .join(' · ');
  meta.title = [
    payload.forDate ? `名单 ${payload.forDate}` : '无名单',
    payload.asof ? `数据截至 ${payload.asof}` : '',
    payload.scannedAt ? `扫描 ${payload.scannedAt.slice(0, 16).replace('T', ' ')}` : '',
    payload.provisional ? '15:00 快照，待 tushare 校订' : '',
  ]
    .filter(Boolean)
    .join(' · ');

  document.querySelector('#foot').textContent = footText(payload, rows.length);
}

function footText(payload, count) {
  if (state.kind === 'today') {
    return '上面的封板表按现价判定，炸板即消失；红线随指数实时漂移，盘中只是预估，收盘价才算数';
  }
  if (count === 0) {
    return '明日名单要用今天的收盘价才算得出，今晚 15:05 收盘扫描后生成';
  }
  const source = payload.provisional ? `${payload.asof} 的 15:00 快照` : `${payload.asof} 的收盘价`;
  return `本份名单用 ${source} 算出，管 ${payload.forDate} 这一天；明晚 15:05 换成下一份`;
}

async function refresh() {
  try {
    const response = await fetch(`/api/list?for=${state.kind}`);
    if (!response.ok) throw new Error(String(response.status));
    render(await response.json());
  } catch (error) {
    document.querySelector('#meta').textContent = `daemon 不可达：${error.message}`;
  }
}

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    state.kind = tab.dataset.kind;
    document.querySelectorAll('.tab').forEach((node) => node.classList.toggle('active', node === tab));
    refresh();
  });
});

document.querySelector('.tab').classList.add('active');
refresh();
state.timer = setInterval(refresh, 5000);
