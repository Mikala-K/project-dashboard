// ---------- game planner ----------
// Lives in the Hours tab under "This week". Talks to the Game Planner Apps Script inside the dashboard sheet:
// busy times from the calendars shared with the WIPP account, the Plan tab, and pushing "WIPP work" blocks.
const GP_URL = 'https://script.google.com/macros/s/AKfycbyKZsptQGHys5et1avXtjh4il-Q5NccANxmDh_-o9cYZokY8PGGOuhcLDHv4wXyG4iU/exec';

// Work windows come from Preferences (per weekday). Returns [start, end, order]; order 0 days only take bumps
function gpWindows(day) {
  const w = myWindows()[parseIso(day).getDay()] || {};
  const out = [];
  if (w.main && w.main[0] && w.main[1] && Number(w.order)) out.push([w.main[0], w.main[1], Number(w.order)]);
  return out;
}
function gpBumpWindow(day) {
  const w = myWindows()[parseIso(day).getDay()] || {};
  if (w.extra && w.extra[0] && w.extra[1]) return [w.extra[0], w.extra[1]];
  if (w.main && w.main[0] && w.main[1] && !Number(w.order)) return [w.main[0], w.main[1]];
  return null;
}
const GP_DEFAULT_EST = 0.5; // tasks with no estimate count as 30 minutes while planning
const gpMin = (hm) => (hm === '24:00' ? 1440 : hmToMin(hm));
const gpHM = (m) => `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`;
const gpLen = (b) => Math.max(0, gpMin(b.end) - gpMin(b.start)) / 60;
const gpIds = (b) => split(b.task_ids);
const gpTicket = (id) => state.data.tickets.find((t) => t.ticket_id === id);

// Estimates: the task's own estimate, else its open subtasks added up, else 15 minutes
function gpEst(t, seen = new Set()) {
  if (!t || seen.has(t.ticket_id)) return GP_DEFAULT_EST;
  seen.add(t.ticket_id);
  const own = Number(t.est_hours);
  if (own > 0) return own;
  const subs = subtasksOf(t).filter((k) => k.status !== 'Done');
  return subs.length ? round2(subs.reduce((s, k) => s + gpEst(k, seen), 0)) : GP_DEFAULT_EST;
}
const gpBlockEst = (b) => round2(gpIds(b).reduce((s, id) => s + gpEst(gpTicket(id)), 0));

// Tasks that can go into blocks: mine, open, not Backlog or Blocked, and no open subtasks (those get placed instead)
function gpCandidates() {
  const me = state.data.user.name;
  return state.data.tickets.filter((t) => t.status !== 'Done' && t.status !== 'Backlog' && t.status !== 'Blocked'
    && split(t.assignee).includes(me) && !subtasksOf(t).some((k) => k.status !== 'Done'));
}
// A subtask counts at its parent's priority when the parent is Medium or High and only 1 or 2 subtasks are left
// (finishing them closes the parent); otherwise it goes by its own priority
function gpPri(t) {
  const own = PRIORITY_RANK[effPriority(t)] ?? 2;
  const parent = t.parent_ticket && gpTicket(t.parent_ticket);
  if (!parent) return own;
  const left = subtasksOf(parent).filter((k) => k.status !== 'Done').length;
  const pr = PRIORITY_RANK[effPriority(parent)] ?? 2;
  return left <= 2 && pr <= 1 ? Math.min(own, pr) : own;
}
const gpRank = (a, b) => gpPri(a) - gpPri(b)
  || String(toIso(a.due_date) || '9999').localeCompare(String(toIso(b.due_date) || '9999')) || idNum(a.ticket_id) - idNum(b.ticket_id);

function gpAutoFocus(b) {
  const ts = gpIds(b).map(gpTicket).filter(Boolean);
  if (!ts.length) return 'WIPP work';
  return ts.map((t) => `${t.ticket_id} ${t.task}`).join('; ').slice(0, 200);
}
const gpFocus = (b) => (b.focusCustom && b.focus ? b.focus : gpAutoFocus(b));

async function gpCall(action, payload = {}) {
  if (!GP_URL) throw new Error('The Game Planner link is not set up yet');
  let res;
  try {
    res = await fetch(GP_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ key: currentKey(), action, ...payload }) });
  } catch (e) {
    throw new Error('Could not reach the Game Planner. In Apps Script, Deploy > Manage deployments: "Who has access" needs to be Anyone');
  }
  const out = await res.json().catch(() => ({}));
  if (!out.ok) throw new Error(out.error || `Game Planner answered ${res.status}`);
  return out;
}

function gpState(ws) {
  state.gp = state.gp || {};
  if (!state.gp[ws]) state.gp[ws] = { loaded: false, loading: false, busy: [], blocks: [], dirty: false, msg: '' };
  return state.gp[ws];
}
async function gpLoad(ws, keepBlocks = false) {
  const g = gpState(ws);
  if (g.fetching) return;
  g.fetching = true;
  g.loading = true; g.msg = 'Checking your calendars…'; gpRerender(ws);
  try {
    const out = await gpCall('week', { week_start: ws });
    g.busy = (out.busy || []).filter((x) => !x.error);
    g.warnings = (out.busy || []).filter((x) => x.error).map((x) => x.error);
    if (!keepBlocks) {
      g.blocks = (out.blocks || []).map((b) => ({ ...b, focusCustom: !!b.focus && b.focus !== gpAutoFocus(b) && b.focus !== 'WIPP work' }));
      g.dirty = false;
    }
    g.loaded = true; g.msg = '';
  } catch (ex) { g.msg = ex.message; }
  g.loading = false; g.fetching = false;
  gpRerender(ws);
}
function gpRerender(ws) {
  // Re-render the whole Hours tab so the framework's planned (hatched) time follows the plan
  if (state.week === ws && route().view === 'hours') { const y = window.scrollY; render(); window.scrollTo(0, y); }
}
// Planned hours still ahead this week, by time type (task estimates in blocks from today on)
function gpPlannedByType(ws) {
  const g = (state.gp || {})[ws];
  const out = {};
  if (!g) return out;
  const today = todayIso();
  g.blocks.filter((b) => b.date >= today && b.status !== 'done').forEach((b) => gpIds(b).map(gpTicket).filter(Boolean).forEach((t) => {
    const type = t.time_type || (projectOf(t.project) || {}).time_type || 'Billable';
    out[type] = round2((out[type] || 0) + gpEst(t));
  }));
  return out;
}

// ---------- bump ----------
// Bump a block: its Medium and High tasks go to that day's bump window (evening), else the next day with room;
// Low tasks slide toward the end of the week (last day with a window, like Saturday). Blocks grow to fit.
function gpBump(ws, index) {
  const g = gpState(ws);
  const b = g.blocks[index];
  if (!b) return;
  const tasks = gpIds(b).map(gpTicket).filter(Boolean).sort(gpRank);
  g.blocks.splice(index, 1);
  const today = todayIso();
  const nowMin = (() => { const d = new Date(); return Math.ceil((d.getHours() * 60 + d.getMinutes()) / 30) * 30; })();
  const days = [...Array(7)].map((_, i) => addDays(ws, i)).filter((d) => d >= today);
  const busyAt = (day, s, e) => g.busy.some((x) => x.date === day && gpMin(x.start) < e && gpMin(x.end) > s)
    || g.blocks.some((x) => x.date === day && gpMin(x.start) < e && gpMin(x.end) > s);
  const room = (x) => gpLen(x) - gpBlockEst(x);
  const put = (x, t) => { x.task_ids = [...gpIds(x), t.ticket_id].join(', '); };
  // Grow an existing block, or open one inside a window, to fit `hours` more
  const growOrOpen = (day, win, hours) => {
    if (!win) return null;
    const ws0 = Math.max(gpMin(win[0]), day === today ? nowMin : 0);
    const we0 = gpMin(win[1]);
    const inWin = g.blocks.find((x) => x.date === day && gpMin(x.start) >= gpMin(win[0]) && gpMin(x.end) <= we0);
    const need = Math.ceil(hours * 2) * 30;
    if (inWin) {
      const want = gpMin(inWin.end) + Math.max(0, need - Math.round(room(inWin) * 60));
      if (want <= we0 && !busyAt(day, gpMin(inWin.end), want)) { inWin.end = gpHM(Math.ceil(want / 30) * 30); return inWin; }
      return room(inWin) * 60 >= need ? inWin : null;
    }
    for (let s = Math.ceil(ws0 / 30) * 30; s + need <= we0; s += 30) {
      if (!busyAt(day, s, s + need)) {
        const nb = { date: day, start: gpHM(s), end: gpHM(s + need), task_ids: '', status: 'planned' };
        g.blocks.push(nb);
        return nb;
      }
    }
    return null;
  };
  const leftOver = [];
  for (const t of tasks) {
    const est = gpEst(t);
    const pri = gpPri(t);
    let target = null;
    if (pri <= 1) {
      // Medium or High: tonight's bump window, then the next days (blocks with room, their bump window)
      target = growOrOpen(b.date, gpBumpWindow(b.date), est);
      for (const day of days.filter((d) => d > b.date)) {
        if (target) break;
        target = g.blocks.find((x) => x.date === day && room(x) >= est - 0.001) || growOrOpen(day, gpBumpWindow(day), est);
      }
    } else {
      // Low: toward the end of the week
      for (const day of [...days].reverse()) {
        if (target || day < b.date) break;
        const win = gpWindows(day)[0];
        target = g.blocks.find((x) => x.date === day && room(x) >= est - 0.001) || growOrOpen(day, win, est) || growOrOpen(day, gpBumpWindow(day), est);
      }
    }
    if (target) put(target, t); else leftOver.push(t.ticket_id);
  }
  g.blocks.sort((x, y) => (x.date + x.start).localeCompare(y.date + y.start));
  g.dirty = true;
  g.msg = `Bumped ${clock(b.start)} to ${clock(b.end)} on ${shortDate(b.date)}${leftOver.length ? `. No room this week for ${leftOver.join(', ')}, so ${leftOver.length === 1 ? 'it is' : 'they are'} back in Tasks to place` : ''}. Push to update your calendar.`;
  gpRerender(ws);
}

// ---------- generating a plan ----------
function gpFree(day, busy) {
  const taken = busy.filter((x) => x.date === day).map((x) => [gpMin(x.start), gpMin(x.end)]).sort((a, b) => a[0] - b[0]);
  const now = new Date();
  const nowMin = day === todayIso() ? Math.ceil((now.getHours() * 60 + now.getMinutes()) / 30) * 30 : 0;
  const out = [];
  for (const [s, e, kind] of gpWindows(day)) {
    let cur = Math.max(gpMin(s), nowMin);
    const end = gpMin(e);
    for (const [bs, be] of taken) {
      if (be <= cur || bs >= end) continue;
      if (bs > cur) out.push([cur, bs, kind]);
      cur = Math.max(cur, be);
    }
    if (cur < end) out.push([cur, end, kind]);
  }
  // Whole half hours only, and at least 45 minutes long
  return out.map(([s, e, k]) => [Math.ceil(s / 30) * 30, Math.floor(e / 30) * 30, k]).filter(([s, e]) => e - s >= 45);
}

function gpGenerate(ws) {
  const g = gpState(ws);
  const today = todayIso();
  const set = weekSettings(ws);
  const target = set.setUp && !set.noCap ? Math.max(0, set.capacity - set.frozen) : 25;
  // Past days keep whatever was there; time already logged this week counts toward the target
  const keep = g.blocks.filter((b) => b.date < today);
  const logged = ws <= today ? weekData(ws).total : 0;
  let left = Math.max(0, target - logged) * 60;
  const segs = [];
  for (let i = 0; i < 7; i++) {
    const day = addDays(ws, i);
    if (day < today) continue;
    gpFree(day, g.busy).forEach(([s, e, kind]) => segs.push({ day, s, e, kind }));
  }
  // Fill-first days before fill-second, then fill-last; within the same order, earliest first
  segs.sort((a, b) => a.kind - b.kind || a.day.localeCompare(b.day) || a.s - b.s);
  const blocks = [];
  for (const seg of segs) {
    if (left < 30) break;
    const len = Math.min(seg.e - seg.s, Math.floor(left / 30) * 30);
    if (len < 45 && seg.e - seg.s >= 45) continue;
    blocks.push({ date: seg.day, start: gpHM(seg.s), end: gpHM(seg.s + len), task_ids: '', status: 'planned', _order: seg.kind });
    left -= len;
  }
  blocks.sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start));

  // Fill blocks with tasks: highest priority first, into fill-first blocks (weekday mornings) before the others,
  // earliest first within the same order, and before the task's due date when possible
  const byOrder = blocks.map((b, i) => i).sort((x, y) => blocks[x]._order - blocks[y]._order || x - y);
  const room = blocks.map((b) => gpLen(b));
  const placed = new Set(keep.flatMap(gpIds));
  for (const t of gpCandidates().filter((x) => !placed.has(x.ticket_id)).sort(gpRank)) {
    const due = toIso(t.due_date);
    if (repeatState(t) && (!due || due >= addDays(ws, 7))) continue; // repeating tasks only in the week they're due
    const est = gpEst(t);
    // Overdue or due before the first block: as soon as possible
    const ok = (i) => !due || due < (blocks[0] || {}).date || blocks[i].date <= due;
    // Only where it fits; anything that doesn't stays in "Tasks to place"
    let i = byOrder.find((j) => ok(j) && room[j] >= est - 0.001);
    if (i === undefined && due) i = byOrder.find((j) => room[j] >= est - 0.001);
    if (i === undefined) continue;
    blocks[i].task_ids = [...gpIds(blocks[i]), t.ticket_id].join(', ');
    room[i] = round2(room[i] - est);
  }
  blocks.forEach((b) => delete b._order);
  g.blocks = [...keep, ...blocks];
  g.dirty = true;
  g.msg = `Planned ${round2(blocks.reduce((s, b) => s + gpLen(b), 0))} h toward ${round2(Math.max(0, target - logged))} h. Drag tasks around, then push.`;
}

// ---------- moving tasks ----------
function gpMove(ws, id, toIndex) {
  const g = gpState(ws);
  g.blocks.forEach((b) => { b.task_ids = gpIds(b).filter((x) => x !== id).join(', '); });
  if (toIndex !== null && toIndex !== undefined && g.blocks[toIndex]) g.blocks[toIndex].task_ids = [...gpIds(g.blocks[toIndex]), id].join(', ');
  g.sel = null;
  g.dirty = true;
  gpRerender(ws);
}

function gpChip(ws, t, from) {
  const g = gpState(ws);
  const est = gpEst(t);
  const chip = el('div', { class: `gp-chip${g.sel === t.ticket_id ? ' selected' : ''}`, draggable: 'true', 'data-pri': effPriority(t),
    title: 'Drag to a block, or tap to pick it up' },
    el('button', { type: 'button', class: 'gp-chip-main', onclick: () => { g.sel = g.sel === t.ticket_id ? null : t.ticket_id; gpRerender(ws); } },
      el('strong', {}, t.ticket_id), ` ${t.task}`,
      t.parent_ticket && gpTicket(t.parent_ticket) ? el('span', { class: 'gp-parent' }, ` (${t.parent_ticket})`) : null),
    el('button', { type: 'button', class: 'gp-est', title: 'Change the estimate', onclick: () => gpEditEst(ws, t) }, fmtMins(est * 60)),
    from !== null ? el('button', { type: 'button', class: 'gp-x', 'aria-label': `Take ${t.ticket_id} out of this block`, onclick: () => gpMove(ws, t.ticket_id, null) }, '×') : null);
  chip.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/plain', t.ticket_id); e.dataTransfer.effectAllowed = 'move'; });
  return chip;
}
function gpDropTarget(node, ws, index) {
  node.addEventListener('dragover', (e) => { e.preventDefault(); node.classList.add('drop'); });
  node.addEventListener('dragleave', () => node.classList.remove('drop'));
  node.addEventListener('drop', (e) => { e.preventDefault(); node.classList.remove('drop'); const id = e.dataTransfer.getData('text/plain'); if (id) gpMove(ws, id, index); });
}

function gpEditEst(ws, t) {
  const stepper = timeStepper('est_hours', gpEst(t));
  showDialog(`Estimate for ${t.ticket_id}`, [
    el('p', { class: 'form-sub' }, t.task),
    el('div', { class: 'field' }, el('span', { class: 'field-label' }, 'How long you expect it to take'), stepper),
    el('p', { class: 'field-hint' }, 'Saved on the task. When you check it off, the Log keeps this next to the time it actually took'),
  ], async (v) => {
    await post('ticket/update', { ticket_id: t.ticket_id, est_hours: v.est_hours });
    t.est_hours = v.est_hours;
  }, 'Save estimate');
}

function gpEditBlock(ws, index) {
  const g = gpState(ws);
  const b = index === null ? { date: todayIso() >= ws ? todayIso() : ws, start: '10:00', end: '12:00', task_ids: '' } : g.blocks[index];
  const days = [...Array(7)].map((_, i) => addDays(ws, i));
  showDialog(index === null ? 'Add a block' : 'Edit block', [
    field('Day', select('date', days.map((d) => [d, parseIso(d).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })]), b.date)),
    el('div', { class: 'row' },
      field('Start', el('input', { name: 'start', type: 'time', step: 900, value: b.start, required: true })),
      field('End', el('input', { name: 'end', type: 'time', step: 900, value: b.end, required: true }))),
    field('Focus', el('textarea', { name: 'focus', rows: 2, placeholder: gpAutoFocus(b) }, b.focusCustom ? b.focus : ''),
      'Shows on the calendar block. Leave blank to list its tasks'),
    index !== null ? el('button', { type: 'button', class: 'link danger', onclick: () => {
      g.blocks.splice(index, 1); g.dirty = true; $('dialog').close(); gpRerender(ws);
    } }, 'Remove this block') : null,
  ], async (v) => {
    if (gpMin(v.end) <= gpMin(v.start)) throw new Error('End has to be after start');
    const nb = { ...b, date: v.date, start: v.start, end: v.end, focus: v.focus.trim(), focusCustom: !!v.focus.trim() };
    if (index === null) g.blocks.push({ ...nb, status: 'planned' }); else g.blocks[index] = nb;
    g.blocks.sort((x, y) => (x.date + x.start).localeCompare(y.date + y.start));
    g.dirty = true;
  }, index === null ? 'Add block' : 'Save block');
}

const gpPayload = (g) => g.blocks.map((b) => ({ block_id: b.block_id || '', date: b.date, start: b.start, end: b.end,
  focus: gpFocus(b), task_ids: gpIds(b).join(', '), est_hours: String(gpBlockEst(b)), status: b.status || 'planned' }));

async function gpSave(ws, push) {
  const g = gpState(ws);
  g.msg = push ? 'Pushing to your calendar…' : 'Saving…'; gpRerender(ws);
  try {
    const out = await gpCall(push ? 'push' : 'save', { week_start: ws, blocks: gpPayload(g) });
    g.blocks = (out.blocks || []).filter((b) => b.status !== 'removed').map((b) => ({ ...b, focusCustom: !!b.focus && b.focus !== gpAutoFocus(b) && b.focus !== 'WIPP work' }));
    g.dirty = false;
    g.msg = push ? `Calendar updated: ${out.created} added, ${out.updated} updated, ${out.removed} removed${out.past ? `, ${out.past} past blocks set to what actually happened` : ''}` : 'Saved';
  } catch (ex) { g.msg = ex.message; }
  gpRerender(ws);
}

// ---------- the panel ----------
function gamePlanPanel(ws) {
  const g = gpState(ws);
  const head = el('div', { class: 'projects-head' }, el('h3', {}, 'Game plan'));
  if (!GP_URL) {
    return el('div', { class: 'panel', id: 'game-plan' }, head,
      el('p', { class: 'meter-empty' }, 'Waiting on the Game Planner script. Once it is deployed, this is where next week gets planned and pushed to your calendar.'));
  }
  if (!g.loaded && !g.loading && !g.msg) { g.loading = true; setTimeout(() => gpLoad(ws), 0); }
  const today = todayIso();
  const days = [...Array(7)].map((_, i) => addDays(ws, i));
  const planned = round2(g.blocks.reduce((s, b) => s + gpLen(b), 0));
  const set = weekSettings(ws);
  const target = set.setUp && !set.noCap ? Math.max(0, set.capacity - set.frozen) : null;
  const placed = new Set(g.blocks.flatMap(gpIds));
  const sessions = mySessions().filter((s) => s.date >= ws && s.date < addDays(ws, 7) && s.start);

  const overlaps = (b) => g.busy.some((x) => x.date === b.date && gpMin(x.start) < gpMin(b.end) && gpMin(x.end) > gpMin(b.start));
  const dayCol = (day) => {
    const items = [];
    g.busy.filter((x) => x.date === day).forEach((x) => items.push({ at: x.start, node: el('div', { class: 'gp-busy' },
      `${clock(x.start)} to ${x.end === '24:00' ? 'midnight' : clock(x.end)}`, el('span', {}, x.source && x.source !== 'Personal' ? x.source : 'Busy')) }));
    sessions.filter((s) => s.date === day).forEach((s) => items.push({ at: s.start, node: el('a', { class: 'gp-session', href: `#log/${s.session_id}` },
      `Session ${clock(s.start)}${s.end ? ` to ${clock(s.end)}` : ''}`, el('span', {}, s.hours ? `${s.hours} h worked` : s.status)) }));
    g.blocks.forEach((b, i) => {
      if (b.date !== day) return;
      const len = gpLen(b);
      const est = gpBlockEst(b);
      const over = est > len + 0.01;
      const card = el('div', { class: `gp-block${over ? ' over' : ''}${overlaps(b) ? ' clash' : ''}${b.status === 'missed' ? ' missed' : ''}${b.status === 'done' ? ' done' : ''}` },
        el('button', { type: 'button', class: 'gp-time', onclick: () => gpEditBlock(ws, i) }, `${clock(b.start)} to ${clock(b.end)}`,
          el('span', {}, b.status === 'done' ? 'done' : b.status === 'missed' ? 'no session' : `${fmtMins(len * 60)}`)),
        el('div', { class: 'gp-meter' }, el('div', { style: `width: ${Math.min(100, len ? (est / len) * 100 : 0)}%` })),
        el('p', { class: 'gp-fit' }, over ? `Tasks add up to ${fmtMins(est * 60)}, longer than this block` : `${fmtMins(est * 60)} of tasks planned`),
        overlaps(b) ? el('p', { class: 'gp-fit warn' }, 'Overlaps a busy time') : null,
        el('div', { class: 'gp-chips' }, gpIds(b).map(gpTicket).filter(Boolean).map((t) => gpChip(ws, t, i))),
        b.date >= today && b.status !== 'done' ? el('button', { type: 'button', class: 'link gp-bump', title: 'Move this block\'s work later in the week', onclick: () => gpBump(ws, i) }, 'Bump it') : null,
        g.sel && !gpIds(b).includes(g.sel) ? el('button', { type: 'button', class: 'link gp-here', onclick: () => gpMove(ws, g.sel, i) }, `Move ${g.sel} here`) : null);
      gpDropTarget(card, ws, i);
      items.push({ at: b.start, node: card });
    });
    items.sort((a, b) => String(a.at).localeCompare(String(b.at)));
    const dayPlanned = round2(g.blocks.filter((b) => b.date === day).reduce((s, b) => s + gpLen(b), 0));
    return el('div', { class: `gp-day${day === today ? ' today' : ''}${day < today ? ' past' : ''}` },
      el('div', { class: 'gp-day-head' }, el('strong', {}, parseIso(day).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })),
        el('span', {}, dayPlanned ? `${dayPlanned} h` : '')),
      ...items.map((x) => x.node));
  };

  // Tasks not in any block, grouped under their parent
  const loose = gpCandidates().filter((t) => !placed.has(t.ticket_id)).sort(gpRank);
  const tray = el('div', { class: 'gp-tray' },
    el('div', { class: 'projects-head' }, el('strong', {}, `Tasks to place (${loose.length})`),
      g.sel ? el('button', { type: 'button', class: 'link', onclick: () => gpMove(ws, g.sel, null) }, `Take ${g.sel} out of its block`) : null),
    el('p', { class: 'field-hint' }, 'Drag a task onto a block, or tap it and then tap "Move here". Tap the time on a task to change its estimate. No estimate counts as 30 min'),
    el('div', { class: 'gp-chips' }, loose.map((t) => gpChip(ws, t, null))));
  gpDropTarget(tray, ws, null);

  const pastWeek = addDays(ws, 6) < today;
  return el('div', { class: 'panel', id: 'game-plan' },
    el('div', { class: 'projects-head' }, el('h3', {}, 'Game plan'),
      el('span', { class: 'gp-total' }, `${planned} h planned${target !== null ? ` of ${target} h` : ''}${g.dirty ? ', not saved yet' : ''}`)),
    el('div', { class: 'card-actions gp-actions' },
      !pastWeek ? el('button', { type: 'button', class: 'top-btn solid', disabled: g.loading || null, onclick: () => {
        if (g.blocks.some((b) => b.date >= today) && !window.confirm('Replace the plan for the rest of this week with a fresh one?')) return;
        gpGenerate(ws); gpRerender(ws);
      } }, g.blocks.length ? 'Regenerate game plan' : 'Generate game plan') : null,
      el('button', { type: 'button', class: 'top-btn', disabled: g.loading || null, onclick: () => gpLoad(ws, true) }, 'Refresh busy times'),
      el('button', { type: 'button', class: 'top-btn', onclick: () => gpEditBlock(ws, null) }, 'Add a block'),
      g.dirty ? el('button', { type: 'button', class: 'top-btn', onclick: () => gpSave(ws, false) }, 'Save') : null,
      el('button', { type: 'button', class: 'top-btn solid', disabled: !g.blocks.length || null, onclick: () => gpSave(ws, true) }, 'Push to calendar')),
    g.msg ? el('p', { class: 'field-hint gp-msg' }, g.msg) : null,
    (g.warnings || []).length ? el('p', { class: 'form-warn' }, g.warnings.join('. ')) : null,
    el('div', { class: 'gp-week' }, days.map(dayCol)),
    tray);
}
