const state = { kind: 'today', timer: null };

const money = (value) => (Number.isFinite(value) ? value.toFixed(2) : '—');
const pct = (value) => (Number.isFinite(value) ? `${value >= 0 ? '+' : ''}${value.toFixed(2)}%` : '—');
const shortDate = (value) => (value ? value.slice(5) : '—');

function statusCell(row) {
  if (row.status === 'breached') return '<span class="tag bad">已越线</span>';
  if (row.status === 'near') return '<span class="tag warn">逼近</span>';
  if (row.holdDays === 0) return '<span class="tag ok">已脱线</span>';
  return '<span class="tag ok">安全</span>';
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

function renderTable(payload) {
  const body = document.querySelector('#rows');
  body.innerHTML = '';
  for (const row of payload.rows) {
    const view = flow(row, payload);
    const tr = document.createElement('tr');
    tr.className = row.status;
    tr.innerHTML = [
      `<td class="mono">${row.code}</td>`,
      `<td>${row.name}</td>`,
      `<td class="num mono">${row.quoteMissing ? '—' : money(row.price)}</td>`,
      `<td class="num mono ${view.changeClass}">${view.change}</td>`,
      `<td class="num mono">${money(row.wall10)}</td>`,
      `<td class="num mono">${pct(row.redlinePct)}</td>`,
      `<td class="num mono ${row.roomPct <= 2 ? 'hot' : ''}">${pct(row.roomPct)}</td>`,
      `<td class="num mono">${view.hold}</td>`,
      `<td class="mono">${view.free}</td>`,
      `<td>${statusCell(row)}</td>`,
    ].join('');
    body.append(tr);
  }
}

function renderCards(payload) {
  const wrap = document.querySelector('#cards');
  wrap.innerHTML = '';
  for (const row of payload.rows) {
    const view = flow(row, payload);
    const card = document.createElement('article');
    card.className = `card ${row.status}`;
    card.innerHTML = `
      <div class="card-head">
        <span class="card-name">${row.name}</span>
        <span class="card-code mono">${row.code}</span>
        ${statusCell(row)}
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
    wrap.append(card);
  }
}

function render(payload) {
  const empty = document.querySelector('#empty');
  const meta = document.querySelector('#meta');
  const rows = payload.rows ?? [];
  empty.hidden = rows.length > 0;
  empty.textContent =
    state.kind === 'next' ? '明日名单在今晚收盘扫描后生成（15:05 左右）' : '还没有名单，先跑一次 deviation scan';
  renderTable(payload);
  renderCards(payload);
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
    return '红线随指数实时漂移，盘中只是预估；收盘价才算数';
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
