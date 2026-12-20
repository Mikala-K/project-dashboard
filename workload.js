// ---------- Workload: hours per week by project, past (logged) and ahead (forecast) ----------
// Past weeks come straight from the Log (sessions, tasks, meetings and the timesheet history).
// Weeks ahead spread each project's remaining estimated hours between today and its end date:
// open tasks with an estimate and a due date land in their own week, the rest follows the project's shape.
// Each project's estimate belongs to its owner unless it's split between people (Edit project),
// and open tasks assigned to someone else move their estimate from the owner to them.

// Project colors: picked on the project, else the next default in a fixed order (validated on the dark surface)
const WL_COLORS = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'];
const WL_SHAPES = [['even', 'Even'], ['build', 'Build then maintain'], ['ramp', 'Ramp up and down']];
const WL_DEFAULT_WEEKS = 8;
const PERSON_WL_COLORS = ['#338ced', '#e76624', '#00a888', '#d28e05'];

function projWl(p) {
  let x = {};
  try { x = p && p.workload ? JSON.parse(p.workload) : {}; } catch (e) { x = {}; }
  return { color: x.color || '', shape: x.shape || 'even', split: x.split && typeof x.split === 'object' ? x.split : null };
}
function projColor(p) {
  if (!p) return '#6b7080';
  const own = projWl(p).color;
  if (own) return own;
  const list = [...state.data.projects].sort((a, b) => String(a.project_id).localeCompare(String(b.project_id)));
  return WL_COLORS[Math.max(0, list.findIndex((x) => x.project_id === p.project_id)) % WL_COLORS.length];
}
const projEst = (p) => Number(p && p.allocated_hours) || 0;
const wlPersonColor = (who) => PERSON_WL_COLORS[Math.max(0, state.data.people.indexOf(who)) % PERSON_WL_COLORS.length];

// Who carries how much of a project's estimate: { person: hours }
function wlShares(p) {
  const est = projEst(p);
  if (!est) return {};
  const wl = projWl(p);
  const owner = split(p.owner)[0] || state.data.user.name;
  if (wl.split) {
    const out = {};
    for (const [who, h] of Object.entries(wl.split)) if (Number(h) > 0) out[who] = Number(h);
    const given = Object.values(out).reduce((t, h) => t + h, 0);
    if (given < est) out[owner] = round2((out[owner] || 0) + est - given);
    return out;
  }
  const out = { [owner]: est };
  for (const t of state.data.tickets.filter((x) => x.project === p.project_id && x.status !== 'Done' && Number(x.est_hours) > 0)) {
    const who = split(t.assignee)[0];
    if (!who || who === owner) continue;
    const move = Math.min(out[owner], Number(t.est_hours));
    out[owner] = round2(out[owner] - move);
    out[who] = round2((out[who] || 0) + move);
  }
  return out;
}
// Hours logged on a project, by person
function wlUsed(projectId) {
  const out = {};
  for (const l of state.data.log) {
    if (l.project !== projectId || l.source === 'Removed') continue;
    const who = l.completed_by || '';
    out[who] = round2((out[who] || 0) + (Number(l.actual_hours) || 0));
  }
  return out;
}
// Allocation summary for one project: each person's share, used, left, and a soft notice when someone hits theirs
function wlAllocation(p) {
  const shares = wlShares(p);
  const used = wlUsed(p.project_id);
  const people = [...new Set([...Object.keys(shares), ...Object.keys(used).filter((w) => w)])];
  const rows = people.map((who) => ({ who, share: shares[who] || 0, used: used[who] || 0, left: round2(Math.max(0, (shares[who] || 0) - (used[who] || 0))) }));
  const est = projEst(p);
  const totalUsed = round2(Object.values(used).reduce((t, h) => t + h, 0));
  return { est, totalUsed, rows };
}

const wlWeekOf = (iso) => mondayOf(iso);
function wlWeekList(from, to) { const out = []; for (let w = from; w <= to; w = addDays(w, 7)) out.push(w); return out; }

// Logged hours: Map week -> { key -> hours }; key is the project id, or the person when byPerson
function wlActuals(person, byPerson) {
  const out = {};
  for (const l of state.data.log) {
    if (l.source === 'Removed') continue;
    if (person && l.completed_by !== person) continue;
    const day = logDay(l);
    const h = Number(l.actual_hours) || 0;
    if (!day || !h) continue;
    const ws = wlWeekOf(day);
    const key = byPerson ? (l.completed_by || '?') : (projectOf(l.project) ? l.project : 'other');
    out[ws] = out[ws] || {};
    out[ws][key] = round2((out[ws][key] || 0) + h);
  }
  return out;
}

function wlWeights(n, shape) {
  if (n <= 1) return [1];
  if (shape === 'build') { const cut = Math.max(1, Math.round(n * 0.6)); return [...Array(n)].map((_, i) => (i < cut ? 3 : 0.6)); }
  if (shape === 'ramp') { const mid = (n - 1) / 2; return [...Array(n)].map((_, i) => 1 + (mid - Math.abs(i - mid))); }
  return Array(n).fill(1);
}
// Forecast: Map week -> { key -> hours } from this week on, plus notes on projects that can't be placed
function wlForecast(person, byPerson, onlyProject) {
  const out = {};
  const notes = [];
  const thisWeek = wlWeekOf(todayIso());
  const add = (ws, key, h) => { if (h <= 0) return; out[ws] = out[ws] || {}; out[ws][key] = round2((out[ws][key] || 0) + h); };
  for (const p of state.data.projects) {
    if (onlyProject && p.project_id !== onlyProject) continue;
    if (!projEst(p) || ['Done', 'Canceled', 'On hold'].includes(p.status)) continue;
    const start = toIso(p.start_date) ? wlWeekOf(toIso(p.start_date)) : thisWeek;
    const from = start > thisWeek ? start : thisWeek;
    let to = toIso(p.end_date) ? wlWeekOf(toIso(p.end_date)) : addDays(from, 7 * (WL_DEFAULT_WEEKS - 1));
    if (!toIso(p.end_date)) notes.push({ p, text: `${p.display_name} has no end date, so it's spread over ${WL_DEFAULT_WEEKS} weeks` });
    if (to < from) { notes.push({ p, text: `${p.display_name} is past its end date with hours left, so they show over the next 2 weeks` }); to = addDays(from, 7); }
    const weeks = wlWeekList(from, to);
    const shares = wlShares(p);
    const used = wlUsed(p.project_id);
    const owner = split(p.owner)[0] || '';
    for (const [who, share] of Object.entries(shares)) {
      if (person && who !== person) continue;
      let left = round2(Math.max(0, share - (used[who] || 0)));
      // Wrap-up: once every milestone but the last is Done, only the open tasks are still ahead (an unused estimate isn't work)
      const ms = state.data.milestones.filter((m) => m.project_id === p.project_id);
      if (ms.length > 1 && ms.slice(0, -1).every((m) => m.status === 'Done')) {
        const openEst = state.data.tickets.filter((t) => t.project === p.project_id && t.status !== 'Done' && (split(t.assignee)[0] || owner) === who)
          .reduce((t, x) => t + (Number(x.est_hours) || 0), 0);
        left = round2(Math.min(left, openEst));
      }
      if (!left) continue;
      const key = byPerson ? who : p.project_id;
      // Open tasks with an estimate and a due date inside the window go in their own week
      const dated = state.data.tickets.filter((t) => t.project === p.project_id && t.status !== 'Done' && Number(t.est_hours) > 0
        && toIso(t.due_date) && (split(t.assignee)[0] || owner) === who);
      for (const t of dated) {
        const ws = wlWeekOf(toIso(t.due_date));
        if (ws < from || ws > to || !left) continue;
        const h = Math.min(left, Number(t.est_hours));
        add(ws, key, h); left = round2(left - h);
      }
      if (!left) continue;
      // Build then maintain: the maintenance weeks use the project's weekly hours when it has them
      const wts = wlWeights(weeks.length, projWl(p).shape);
      const weekly = Number(p.weekly_hours) || 0;
      if (projWl(p).shape === 'build' && weekly && weeks.length > 1) {
        const cut = Math.max(1, Math.round(weeks.length * 0.6));
        const tail = weeks.slice(cut);
        const tailTotal = Math.min(left, weekly * tail.length);
        tail.forEach((ws) => add(ws, key, tailTotal / tail.length));
        const head = weeks.slice(0, cut);
        head.forEach((ws) => add(ws, key, (left - tailTotal) / head.length));
      } else {
        const sum = wts.reduce((t, x) => t + x, 0);
        weeks.forEach((ws, i) => add(ws, key, (left * wts[i]) / sum));
      }
    }
  }
  return { out, notes };
}

// ---------- the chart ----------
// opts: { id, person (name or '' for everyone), zoom ('5w' | 'year' | 'all'), compact, onlyProject, byPerson, hidden (Set of keys) }
const wlState = { person: null, zoom: '5w', hidden: null, table: false };
function wlTarget(person) {
  if (!person) return 0;
  const set = typeof weekSettings === 'function' ? weekSettings(wlWeekOf(todayIso()), person) : null;
  return set && set.setUp && !set.noCap ? Math.max(0, set.capacity - set.frozen) : 0;
}
function wlKeyInfo(key, byPerson) {
  if (byPerson) return { name: key, color: wlPersonColor(key) };
  const p = projectOf(key);
  return p ? { name: p.display_name, short: p.project, color: projColor(p) } : { name: 'Other (client-level meetings)', color: '#6b7080' };
}
function workloadChart(opts) {
  const thisWeek = wlWeekOf(todayIso());
  const actual = wlActuals(opts.person, opts.byPerson);
  const fc = wlForecast(opts.person, opts.byPerson, opts.onlyProject);
  const keep = (key) => !opts.onlyProject || key === opts.onlyProject || opts.byPerson;
  if (opts.onlyProject && opts.byPerson) {
    // Per-project view by person: logged rows only for this project
    for (const ws of Object.keys(actual)) delete actual[ws];
    for (const l of state.data.log) {
      if (l.project !== opts.onlyProject || l.source === 'Removed' || !logDay(l)) continue;
      const ws = wlWeekOf(logDay(l));
      actual[ws] = actual[ws] || {};
      actual[ws][l.completed_by] = round2((actual[ws][l.completed_by] || 0) + (Number(l.actual_hours) || 0));
    }
  }
  const hidden = opts.hidden || new Set();
  const shown = (key) => keep(key) && !hidden.has(key);
  const weeksWithData = [...Object.keys(actual), ...Object.keys(fc.out)].filter((ws) => Object.keys({ ...(actual[ws] || {}), ...(fc.out[ws] || {}) }).some(keep)).sort();
  const first = weeksWithData[0] || thisWeek;
  const last = weeksWithData[weeksWithData.length - 1] || thisWeek;
  let from; let to;
  if (opts.compact) { from = addDays(thisWeek, -7); to = addDays(thisWeek, 21); }
  else if (opts.zoom === 'year') { from = addDays(thisWeek, -7 * 39); to = addDays(thisWeek, 7 * 13); }
  else if (opts.zoom === 'all') { from = first < thisWeek ? first : thisWeek; to = last > addDays(thisWeek, 21) ? last : addDays(thisWeek, 21); }
  else { from = first < addDays(thisWeek, -7) ? first : addDays(thisWeek, -7); to = last > addDays(thisWeek, 21) ? last : addDays(thisWeek, 21); }
  const weeks = wlWeekList(from, to);
  const keys = [...new Set(weeks.flatMap((ws) => [...Object.keys(actual[ws] || {}), ...Object.keys(fc.out[ws] || {})]))].filter(keep);
  const sortKeys = (a, b) => (opts.byPerson ? state.data.people.indexOf(a) - state.data.people.indexOf(b) : String(a).localeCompare(String(b)));
  keys.sort(sortKeys);
  const target = opts.byPerson ? 0 : wlTarget(opts.person);
  const colData = weeks.map((ws) => {
    const a = actual[ws] || {};
    const f = ws >= thisWeek ? (fc.out[ws] || {}) : {};
    const segs = [];
    keys.filter(shown).forEach((k) => {
      if (a[k]) segs.push({ k, h: a[k], kind: 'logged' });
      if (f[k]) segs.push({ k, h: f[k], kind: 'ahead' });
    });
    return { ws, segs, logged: round2(segs.filter((s) => s.kind === 'logged').reduce((t, s) => t + s.h, 0)), ahead: round2(segs.filter((s) => s.kind === 'ahead').reduce((t, s) => t + s.h, 0)) };
  });
  const max = Math.max(target * 1.15, ...colData.map((c) => c.logged + c.ahead), 5);
  const wide = !opts.compact && opts.zoom === '5w';
  const plotH = opts.compact ? 90 : 200;
  const tip = el('div', { class: 'wl-tip', hidden: true });
  const weekLabel = (ws) => `${shortDate(ws)} to ${shortDate(addDays(ws, 6))}`;
  const showTip = (c, colEl) => {
    if (!c.segs.length) { tip.hidden = true; return; }
    const byKey = {};
    c.segs.forEach((s) => { byKey[s.k] = byKey[s.k] || { logged: 0, ahead: 0 }; byKey[s.k][s.kind] += s.h; });
    tip.replaceChildren(el('strong', {}, `Week of ${weekLabel(c.ws)}`),
      ...Object.entries(byKey).map(([k, v]) => el('div', { class: 'wl-tip-row' }, el('span', { class: 'wl-sw', style: `background: ${wlKeyInfo(k, opts.byPerson).color}` }),
        el('span', { class: 'grow' }, wlKeyInfo(k, opts.byPerson).name),
        el('span', {}, [v.logged ? `${fmtH(v.logged)} logged` : '', v.ahead ? `${fmtH(v.ahead)} ahead` : ''].filter(Boolean).join(' + ')))),
      el('div', { class: 'wl-tip-row total' }, el('span', { class: 'grow' }, 'Total'), el('span', {}, fmtH(c.logged + c.ahead)),
        target ? el('span', { class: 'muted' }, ` of ${fmtH(target)}`) : null));
    tip.hidden = false;
    const box = colEl.closest('.wl-chart').getBoundingClientRect();
    const r = colEl.getBoundingClientRect();
    tip.style.left = `${Math.min(Math.max(0, r.left - box.left + r.width / 2 - 120), box.width - 250)}px`;
  };
  // The wave: each project is a band stacked on the ones below it, drawn as smooth curves through each week;
  // the top line (the total) rolls through a node on every week. Logged weeks are solid, weeks ahead fade and the line
  // goes dashed. Weeks where 4 or more projects overlap get a gold warning node and a soft salmon column
  const n = weeks.length;
  const nowIdx = Math.max(0, weeks.indexOf(thisWeek));
  const shownKeys = keys.filter(shown);
  const val = (c, k) => c.segs.filter((s) => s.k === k).reduce((t, s) => t + s.h, 0);
  const X = (i) => (i + 0.5) * 100;
  const Y = (v) => plotH - (v / max) * plotH;
  const cum = []; // cum[j][i] = top of band j in week i
  shownKeys.forEach((k, j) => { cum[j] = colData.map((c, i) => (j ? cum[j - 1][i] : 0) + val(c, k)); });
  const base = colData.map(() => 0);
  const ns = 'http://www.w3.org/2000/svg';
  const sv = (tag, attrs) => { const e = document.createElementNS(ns, tag); Object.entries(attrs).forEach(([k, v]) => v != null && e.setAttribute(k, v)); return e; };
  const pts = (arr) => arr.map((v, i) => [X(i), Y(v)]);
  // Monotone cubic through the points (never overshoots below zero or above a peak)
  const curve = (P, move = true) => {
    if (P.length === 1) return `${move ? 'M' : 'L'}${P[0][0] - 50},${P[0][1]}L${P[0][0] + 50},${P[0][1]}`;
    const m = P.map(() => 0); const dx = []; const sl = [];
    for (let i = 0; i < P.length - 1; i++) { dx[i] = P[i + 1][0] - P[i][0]; sl[i] = (P[i + 1][1] - P[i][1]) / dx[i]; }
    m[0] = sl[0]; m[P.length - 1] = sl[P.length - 2];
    for (let i = 1; i < P.length - 1; i++) m[i] = sl[i - 1] * sl[i] <= 0 ? 0 : (3 * (dx[i - 1] + dx[i])) / ((2 * dx[i] + dx[i - 1]) / sl[i - 1] + (dx[i] + 2 * dx[i - 1]) / sl[i]);
    let d = `${move ? 'M' : 'L'}${P[0][0]},${P[0][1]}`;
    for (let i = 0; i < P.length - 1; i++) { const h = dx[i] / 3; d += `C${P[i][0] + h},${P[i][1] + m[i] * h} ${P[i + 1][0] - h},${P[i + 1][1] - m[i + 1] * h} ${P[i + 1][0]},${P[i + 1][1]}`; }
    return d;
  };
  const band = (upper, lower) => `${curve(pts(upper))}${curve(pts(lower).reverse(), false)}Z`;
  const uid = `wl${Math.random().toString(36).slice(2, 8)}`;
  const svg = sv('svg', { class: 'wl-svg', viewBox: `0 0 ${n * 100} ${plotH}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' });
  const defs = sv('defs', {});
  const clipPast = sv('clipPath', { id: `${uid}-past` }); clipPast.append(sv('rect', { x: 0, y: -10, width: nowIdx * 100 + 50, height: plotH + 20 }));
  const clipNext = sv('clipPath', { id: `${uid}-next` }); clipNext.append(sv('rect', { x: nowIdx * 100 + 50, y: -10, width: n * 100, height: plotH + 20 }));
  defs.append(clipPast, clipNext); svg.append(defs);
  const counts = colData.map((c) => shownKeys.filter((k) => val(c, k) >= 0.25).length);
  counts.forEach((ct, i) => { if (ct >= 4) svg.append(sv('rect', { class: 'wl-warn-col', x: i * 100, y: 0, width: 100, height: plotH })); });
  shownKeys.forEach((k, j) => {
    const d = band(cum[j], j ? cum[j - 1] : base);
    const color = wlKeyInfo(k, opts.byPerson).color;
    svg.append(sv('path', { d, fill: color, class: 'wl-band', 'clip-path': `url(#${uid}-past)` }));
    svg.append(sv('path', { d, fill: color, class: 'wl-band ahead', 'clip-path': `url(#${uid}-next)` }));
  });
  // A thin gap line along the top of each band (except the top one) so the colors read apart where they meet
  shownKeys.slice(0, -1).forEach((k, j) => svg.append(sv('path', { d: curve(pts(cum[j])), class: 'wl-edge', 'vector-effect': 'non-scaling-stroke' })));
  if (shownKeys.length) {
    const top = curve(pts(cum[shownKeys.length - 1]));
    svg.append(sv('path', { d: top, class: 'wl-line', 'clip-path': `url(#${uid}-past)`, 'vector-effect': 'non-scaling-stroke' }));
    svg.append(sv('path', { d: top, class: 'wl-line ahead', 'clip-path': `url(#${uid}-next)`, 'vector-effect': 'non-scaling-stroke' }));
  }
  if (target) svg.append(sv('line', { x1: 0, x2: n * 100, y1: Y(target), y2: Y(target), class: 'wl-target-line', 'vector-effect': 'non-scaling-stroke' }));
  // Nodes and labels sit on top as HTML so they stay round and crisp at any width
  const nodes = el('div', { class: 'wl-nodes', style: `height: ${plotH}px` },
    target ? el('span', { class: 'wl-target-tag', style: `bottom: ${(target / max) * plotH}px` }, `${opts.compact ? '' : 'Target '}${fmtH(target)}`) : null,
    colData.map((c, i) => {
      const tot = c.logged + c.ahead;
      if (!tot) return null;
      const over = target && tot > target + 0.25;
      const warn = counts[i] >= 4;
      const left = `${((i + 0.5) / n) * 100}%`;
      const bottom = (tot / max) * plotH;
      return [
        n <= 60 || warn ? el('span', { class: `wl-node${i >= nowIdx && c.ahead ? ' ahead' : ''}${warn ? ' warn' : ''}`, style: `left: ${left}; bottom: ${bottom}px` }) : null,
        warn ? el('span', { class: 'wl-warn-tag', style: `left: ${left}; bottom: ${bottom + 10}px`, title: `${counts[i]} projects overlap this week` }, `⚠ ${counts[i]}`) : null,
        wide && !warn ? el('span', { class: `wl-total${over ? ' over' : ''}`, style: `left: ${left}; bottom: ${bottom + 8}px` }, `${over ? '▲ ' : ''}${fmtH(tot)}`) : null,
      ];
    }).flat());
  const cross = el('div', { class: 'wl-cross', hidden: true, style: `height: ${plotH}px` });
  const cols = colData.map((c, i) => {
    const monthStart = [...Array(7)].map((_, k) => addDays(c.ws, k)).find((d) => d.slice(8) === '01');
    const col = el('div', { class: `wl-col${c.ws === thisWeek ? ' now' : ''}${c.ws < thisWeek ? ' past' : ''}${monthStart ? ' month-start' : ''}`,
      tabindex: opts.compact ? null : '0', 'aria-label': `Week of ${weekLabel(c.ws)}: ${fmtH(c.logged)} logged${c.ahead ? `, ${fmtH(c.ahead)} ahead` : ''}${counts[i] >= 4 ? `, ${counts[i]} projects overlap` : ''}` },
      monthStart ? el('span', { class: 'wl-month' }, parseIso(monthStart).toLocaleDateString('en-US', monthStart.slice(5, 7) === '01' || !wide ? { month: 'short', year: 'numeric' } : { month: 'short' })) : null,
      el('div', { class: 'wl-hit', style: `height: ${plotH}px` }),
      wide || opts.compact ? el('span', { class: 'wl-wk' }, opts.compact ? shortDate(c.ws) : `${shortDate(c.ws)}–${parseIso(addDays(c.ws, 6)).getDate()}`) : null);
    const enter = () => { showTip(c, col); cross.hidden = false; cross.style.left = `${((i + 0.5) / n) * 100}%`; };
    col.addEventListener('mouseenter', enter);
    col.addEventListener('focus', enter);
    col.addEventListener('mouseleave', () => { tip.hidden = true; cross.hidden = true; });
    if (opts.compact) col.addEventListener('click', () => { location.hash = '#hours'; });
    return col;
  });
  const scroller = el('div', { class: `wl-scroll${wide ? ' wide' : ''}${opts.compact ? ' compact' : ''}` },
    el('div', { class: 'wl-cols', style: wide ? `width: ${n * 92}px` : null },
      el('div', { class: 'wl-plot', style: `height: ${plotH}px` }, svg, cross, nodes),
      ...cols));
  const chart = el('div', { class: `wl-chart${opts.compact ? ' compact' : ''}` }, scroller, tip);
  if (wide) setTimeout(() => { const now = scroller.querySelector('.wl-col.now'); if (now) scroller.scrollLeft = Math.max(0, now.offsetLeft - 92); }, 0);
  return { node: chart, keys, notes: fc.notes, colData, weeks };
}
const fmtH = (h) => `${Math.round(h * 10) / 10} h`;

// Soft notices for the person picked: their share of each project used up, or close to it
function wlNotices(person, onlyProject) {
  const out = [];
  for (const p of state.data.projects) {
    if (onlyProject && p.project_id !== onlyProject) continue;
    if (!projEst(p) || ['Canceled'].includes(p.status)) continue;
    const a = wlAllocation(p);
    const rows = person ? a.rows.filter((r) => r.who === person) : a.rows;
    for (const r of rows) {
      if (!r.share && r.used) out.push({ p, level: 'over', text: `${r.who} has logged ${fmtH(r.used)} on ${p.display_name} with no hours set aside for them` });
      else if (r.share && r.used >= r.share) out.push({ p, level: 'over', text: `${r.who === state.data.user.name ? 'You have' : `${r.who} has`} hit ${r.who === state.data.user.name ? 'your' : 'their'} ${fmtH(r.share)} on ${p.display_name} (${fmtH(r.used)} used)` });
      else if (r.share && r.used >= r.share * 0.85) out.push({ p, level: 'near', text: `${r.who === state.data.user.name ? 'You have' : `${r.who} has`} used ${fmtH(r.used)} of ${fmtH(r.share)} on ${p.display_name}` });
    }
    if (a.est && a.totalUsed > a.est) out.push({ p, level: 'over', text: `${p.display_name} is past its estimate: ${fmtH(a.totalUsed)} logged of ${fmtH(a.est)}. Time past the estimate is a good place to look before the next quote` });
  }
  // Who else still has hours left on the projects you've hit, so you can take some back
  return out.map((n) => {
    const others = wlAllocation(n.p).rows.filter((r) => r.who !== person && r.share);
    return others.length && n.level === 'over' ? { ...n, text: `${n.text}. ${others.map((r) => `${r.who} has used ${fmtH(r.used)} of ${fmtH(r.share)}`).join('; ')}` } : n;
  });
}

// Full card: Planning tab (collapsible, below the game plan)
function workloadPanel() {
  const d = state.data;
  if (wlState.person === null) wlState.person = d.user.name;
  if (!wlState.hidden) wlState.hidden = new Set(d.projects.filter((p) => isEdu(p)).map((p) => p.project_id));
  let open = true;
  try { open = localStorage.getItem('wl-open') !== '0'; } catch (e) { /* storage off */ }
  const body = el('div', { class: 'wl-body' });
  const draw = () => {
    const c = workloadChart({ person: wlState.person, zoom: wlState.zoom, hidden: wlState.hidden });
    const zoomBtn = (z, label) => el('button', { type: 'button', class: 'chip', 'aria-pressed': String(wlState.zoom === z), onclick: () => { wlState.zoom = z; draw(); } }, label);
    const chips = c.keys.map((k) => {
      const info = wlKeyInfo(k, false);
      const on = !wlState.hidden.has(k);
      return el('button', { type: 'button', class: 'chip wl-chip', 'aria-pressed': String(on), title: info.name,
        onclick: (e) => {
          // Click: show or hide it. Alt or Option click: show only this one
          if (e.altKey) wlState.hidden = new Set(c.keys.filter((x) => x !== k));
          else if (on) wlState.hidden.add(k); else wlState.hidden.delete(k);
          draw();
        } }, el('span', { class: 'wl-sw', style: `background: ${info.color}` }), info.short || info.name);
    });
    const notices = wlNotices(wlState.person);
    body.replaceChildren(...[
      el('div', { class: 'wl-controls' },
        field('Person', el('select', { onchange: (e) => { wlState.person = e.target.value; draw(); } },
          [[d.user.name, d.user.name], ...d.people.filter((n) => n !== d.user.name).map((n) => [n, n]), ['', 'Everyone']].map(([v, l]) => el('option', { value: v, selected: wlState.person === v }, l)))),
        el('div', { class: 'wl-zoom', role: 'group', 'aria-label': 'Time range' }, zoomBtn('5w', '5 weeks'), zoomBtn('year', 'Year'), zoomBtn('all', 'All time'))),
      el('div', { class: 'wl-chips', role: 'group', 'aria-label': 'Projects shown' }, chips,
        wlState.hidden.size ? el('button', { type: 'button', class: 'link', onclick: () => { wlState.hidden = new Set(); draw(); } }, 'Show all') : null),
      c.node,
      el('p', { class: 'field-hint wl-key' }, el('span', { class: 'wl-sw' }), ' Solid is logged  ', el('span', { class: 'wl-sw ahead' }), ' Faded with a dashed line is still ahead (remaining estimate spread to each project\'s end date)  ', el('span', { class: 'wl-warn-inline' }, '⚠ 4'), ' 4 or more projects overlap that week',
        wlState.zoom === '5w' ? '. Scroll sideways for earlier and later weeks' : ''),
      notices.length ? el('ul', { class: 'wl-notes' }, notices.map((n) => el('li', { class: n.level }, el('span', { 'aria-hidden': 'true' }, n.level === 'over' ? '⚠ ' : '◔ '), n.text, ' ',
        el('a', { href: `#project/${n.p.project_id}` }, 'Open')))) : null,
      c.notes.length ? el('p', { class: 'field-hint' }, c.notes.map((n) => n.text).join('. ')) : null,
      wlTable(c)].filter(Boolean));
  };
  draw();
  const box = el('details', { class: 'panel wl-panel', open: open || null },
    el('summary', { class: 'projects-head' }, el('h3', {}, 'Workload')), body);
  box.addEventListener('toggle', () => { try { localStorage.setItem('wl-open', box.open ? '1' : '0'); } catch (e) { /* storage off */ } });
  return box;
}
// The numbers behind the chart, weeks with any hours
function wlTable(c, byPerson = false) {
  const rows = c.colData.filter((x) => x.segs.length);
  if (!rows.length) return null;
  const keys = c.keys;
  return el('details', { class: 'wl-table' }, el('summary', { class: 'link' }, 'Numbers'),
    el('div', { class: 'table-wrap flat' }, el('table', { class: 'tasks-table hours-table' },
      el('thead', {}, el('tr', {}, el('th', {}, 'Week'), ...keys.map((k) => el('th', { class: 'num' }, wlKeyInfo(k, byPerson).short || wlKeyInfo(k, byPerson).name)), el('th', { class: 'num' }, 'Total'))),
      el('tbody', {}, rows.map((x) => el('tr', {}, el('td', {}, `${shortDate(x.ws)}${x.ws >= wlWeekOf(todayIso()) && x.ahead ? ' (ahead)' : ''}`),
        ...keys.map((k) => { const h = x.segs.filter((s) => s.k === k).reduce((t, s) => t + s.h, 0); return el('td', { class: 'num' }, h ? String(Math.round(h * 10) / 10) : ''); }),
        el('td', { class: 'num' }, String(Math.round((x.logged + x.ahead) * 10) / 10))))))));
}

// Small strip under This week on the dashboard: last week, this week and the next three
function workloadStrip() {
  let open = false;
  try { open = localStorage.getItem('wl-strip') === '1'; } catch (e) { /* storage off */ }
  const hidden = new Set(state.data.projects.filter((p) => isEdu(p)).map((p) => p.project_id));
  const box = el('details', { class: 'wl-strip', open: open || null },
    el('summary', {}, 'Workload, next few weeks'));
  const fill = () => { if (box.open && box.children.length < 2) box.append(workloadChart({ person: state.data.user.name, compact: true, hidden }).node); };
  box.addEventListener('toggle', () => { try { localStorage.setItem('wl-strip', box.open ? '1' : '0'); } catch (e) { /* storage off */ } fill(); });
  fill();
  return box;
}

// Project page: this project's hours by person, the split, and who has hit theirs
function workloadProjectPanel(p) {
  const a = wlAllocation(p);
  const c = workloadChart({ person: '', zoom: 'all', onlyProject: p.project_id, byPerson: true });
  const notices = wlNotices('', p.project_id);
  return el('details', { class: 'panel wl-panel', open: true },
    el('summary', { class: 'projects-head' }, el('h3', {}, 'Workload'),
      el('button', { type: 'button', class: 'link', onclick: (e) => { e.preventDefault(); openWorkloadSplit(p); } }, a.est ? 'Split hours' : 'Add an estimate')),
    a.est ? el('p', { class: 'field-hint' }, `Estimated ${fmtH(a.est)}, ${fmtH(a.totalUsed)} logged so far (${Math.round((a.totalUsed / a.est) * 100)}%)`)
      : el('p', { class: 'field-hint' }, `${fmtH(a.totalUsed)} logged. Add estimated hours to see what's left and spread it ahead`),
    a.rows.length ? el('ul', { class: 'wl-alloc' }, a.rows.map((r) => el('li', {}, el('span', { class: 'wl-sw', style: `background: ${wlPersonColor(r.who)}` }),
      el('strong', {}, r.who), ` ${r.share ? `${fmtH(r.used)} of ${fmtH(r.share)}, ${fmtH(r.left)} left` : `${fmtH(r.used)} logged, none set aside`}`))) : null,
    c.node,
    notices.length ? el('ul', { class: 'wl-notes' }, notices.map((n) => el('li', { class: n.level }, el('span', { 'aria-hidden': 'true' }, n.level === 'over' ? '⚠ ' : '◔ '), n.text))) : null,
    c.notes.length ? el('p', { class: 'field-hint' }, c.notes.map((n) => n.text).join('. ')) : null,
    wlTable(c, true));
}

// Split a project's estimate between people before there are tasks (like 60 and 40), or take hours back
function openWorkloadSplit(p) {
  const d = state.data;
  const wl = projWl(p);
  const owner = split(p.owner)[0] || d.user.name;
  const shares = wlShares(p);
  const people = [...new Set([owner, ...split(p.members), ...d.people])];
  const used = wlUsed(p.project_id);
  const sum = el('p', { class: 'field-hint' });
  const inputs = people.map((who) => el('input', { name: `s_${who}`, type: 'number', min: 0, step: 0.5, value: wl.split ? (wl.split[who] || '') : '', placeholder: shares[who] ? String(shares[who]) : '', 'data-who': who }));
  const est = el('input', { name: 'est', type: 'number', min: 0, step: 0.5, value: projEst(p) || '' });
  const recount = () => {
    const given = inputs.reduce((t, i) => t + (Number(i.value) || 0), 0);
    const e = Number(est.value) || 0;
    sum.textContent = e ? (given > e ? `That's ${fmtH(given)}, more than the ${fmtH(e)} estimate` : `${fmtH(given)} split. ${given < e ? `${fmtH(e - given)} not split goes to ${owner} (owner)` : 'All of it is split'}`) : 'Add the estimate first';
  };
  inputs.forEach((i) => i.addEventListener('input', recount)); est.addEventListener('input', recount);
  showDialog(`Workload for ${p.display_name}`, [
    el('div', { class: 'row' },
      field('Estimated hours', est, 'The agreed hours for the project'),
      field('Shape', select('shape', WL_SHAPES, wl.shape), 'How the hours ahead spread out')),
    el('fieldset', { class: 'field' }, el('legend', { class: 'field-label' }, 'Split between people'),
      el('p', { class: 'field-hint' }, `Leave blank to give it all to ${owner} (owner). Without a split, open tasks assigned to someone else move their estimate to them`),
      people.map((who, i) => el('label', { class: 'wl-split-row' }, el('span', { class: 'wl-sw', style: `background: ${wlPersonColor(who)}` }), el('span', { class: 'grow' }, who),
        inputs[i], el('span', { class: 'field-hint' }, used[who] ? `${fmtH(used[who])} used` : '')))),
    sum,
    wl.split ? el('label', { class: 'check' }, el('input', { type: 'checkbox', name: 'clear' }), 'Clear the split (back to the owner and task assignments)') : null,
  ], async (v) => {
    const splitOut = {};
    if (!v.clear) people.forEach((who) => { const h = Number(v[`s_${who}`]) || 0; if (h > 0) splitOut[who] = h; });
    const hasSplit = Object.keys(splitOut).length > 0;
    const workload = JSON.stringify({ ...(wl.color ? { color: wl.color } : {}), shape: v.shape, ...(hasSplit ? { split: splitOut } : {}) });
    await post('project', { project_id: p.project_id, allocated_hours: Number(v.est) || '', workload });
    status('Workload saved');
  }, 'Save');
  recount();
}

// Month view overlay: each week's hours as one bar under the week, logged solid and ahead striped
function workloadMonthRow(ws, people) {
  const thisWeek = wlWeekOf(todayIso());
  const segs = [];
  for (const who of people) {
    const a = wlActuals(who, false)[ws] || {};
    const f = ws >= thisWeek ? (wlForecast(who, false).out[ws] || {}) : {};
    Object.entries(a).forEach(([k, h]) => segs.push({ k, h, kind: 'logged', who }));
    Object.entries(f).forEach(([k, h]) => segs.push({ k, h, kind: 'ahead', who }));
  }
  // Work only, like the Planning card's default (study time has its own peach chips on the days)
  for (let i = segs.length - 1; i >= 0; i--) if (isEdu(projectOf(segs[i].k) || {})) segs.splice(i, 1);
  const total = round2(segs.reduce((t, s) => t + s.h, 0));
  const target = people.length === 1 ? wlTarget(people[0]) : 0;
  const scale = Math.max(total, target, 1);
  return el('div', { class: 'wl-month-row' },
    el('div', { class: 'wl-hbar' }, segs.sort((x, y) => String(x.k).localeCompare(String(y.k))).map((s) => el('span', {
      class: `wl-seg ${s.kind}`, style: `width: ${(s.h / scale) * 100}%; --c: ${wlKeyInfo(s.k, false).color}`,
      title: `${people.length > 1 ? `${s.who}: ` : ''}${wlKeyInfo(s.k, false).name}, ${fmtH(s.h)} ${s.kind === 'logged' ? 'logged' : 'ahead'}` }))),
    el('span', { class: 'wl-month-total' }, new Set(segs.map((x) => x.k)).size >= 4 ? el('span', { class: 'wl-warn-inline', title: `${new Set(segs.map((x) => x.k)).size} projects overlap this week` }, `⚠ ${new Set(segs.map((x) => x.k)).size} `) : null,
      total ? `${fmtH(total)}${target ? ` of ${fmtH(target)}` : ''}` : ''));
}
