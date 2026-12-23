// ---------- game planner ----------
// Lives in the Planning tab under "This week". Talks to the Game Planner Apps Script inside the dashboard sheet:
// busy times from the calendars shared with the WIPP account, the Plan tab, and pushing "WIPP work" blocks.
const GP_URL = 'https://script.google.com/macros/s/AKfycbyKZsptQGHys5et1avXtjh4il-Q5NccANxmDh_-o9cYZokY8PGGOuhcLDHv4wXyG4iU/exec';
const GP_DEFAULT_EST = 0.5; // tasks with no estimate count as 30 minutes while planning
const GP_TRAY_TOP = 5; // "Tasks to place" shows the next 5 by priority until "Show all"

// ---------- small helpers ----------
const gpMin = (hm) => (hm === '24:00' ? 1440 : hmToMin(hm));
const gpHM = (m) => (m >= 1440 ? '24:00' : `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`);
const gpLen = (b) => Math.max(0, gpMin(b.end) - gpMin(b.start)) / 60;
const gpIds = (b) => split(b.task_ids);
const gpTicket = (id) => state.data.tickets.find((t) => t.ticket_id === id);
// A task in a block that's been checked off since: its Log entry (newest), so the block can show it as done
// (a repeating task reopens right away, so for it the check-off has to be on the block's day)
const gpDoneLog = (id, b) => {
  const hits = state.data.log.filter((l) => l.ticket_id === id && l.source === 'Task'
    && (!gpTicket(id) || (b && logDay(l) === b.date && (gpTicket(id) || {}).repeat)));
  return (b && hits.find((l) => logDay(l) === b.date)) || hits[0];
};
const gpKey = (b) => `${b.date} ${b.start}`;
const gpSort = (g) => g.blocks.sort((x, y) => gpKey(x).localeCompare(gpKey(y)));
const gpNowMin = () => { const d = new Date(); return Math.ceil((d.getHours() * 60 + d.getMinutes()) / 30) * 30; };

// Meetings on the WIPP calendar (anything there that isn't a "WIPP work" block) count as work time
const gpIsMeeting = (x) => /^Meeting: /.test(x.source || '');
const gpMeetHours = (g, fromDay = '') => round2(g.busy.filter((x) => gpIsMeeting(x) && x.date >= fromDay
  && !(fromDay && x.date === todayIso() && gpMin(x.end) <= gpNowMin())).reduce((s, x) => s + (gpMin(x.end) - gpMin(x.start)) / 60, 0));
// A block that has already ended
const gpExactNow = () => { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); };
const gpPast = (b) => b.date < todayIso() || (b.date === todayIso() && gpMin(b.end) <= gpExactNow());

// Work windows come from Preferences. order 0 = blocked (nothing planned there automatically)
const gpDayPref = (day) => myWindows()[parseIso(day).getDay()] || {};
function gpMain(day) {
  const w = gpDayPref(day);
  return w.main && w.main[0] && w.main[1] && Number(w.order) ? [w.main[0], w.main[1], Number(w.order), !!w.flexible] : null;
}
function gpBumpWindow(day) {
  const w = gpDayPref(day);
  return Number(w.order) && w.extra && w.extra[0] && w.extra[1] ? [w.extra[0], w.extra[1]] : null;
}
// Is the block inside the day's work or bump window?
function gpInHours(b) {
  const inside = (win) => win && gpMin(b.start) >= gpMin(win[0]) && gpMin(b.end) <= gpMin(win[1]);
  return inside(gpMain(b.date)) || inside(gpBumpWindow(b.date));
}

// Estimates: the task's own estimate, else its open subtasks added up, else 30 minutes
function gpEst(t, seen = new Set()) {
  if (!t || seen.has(t.ticket_id)) return GP_DEFAULT_EST;
  seen.add(t.ticket_id);
  const cont = gpContinued(t);
  if (cont) return cont.remaining;
  const own = Number(t.est_hours);
  if (own > 0) return own;
  const subs = subtasksOf(t).filter((k) => k.status !== 'Done');
  return subs.length ? round2(subs.reduce((s, k) => s + gpEst(k, seen), 0)) : GP_DEFAULT_EST;
}
// A continued task: still open, with progress (Partial) rows in the Log, from Split here, the session close-out,
// or another chat writing to the sheet. Remaining time = the task's estimate. Split sets it to "time still needed"
// (and marks the row "Still needed"); a Partial row written elsewhere that left the estimate as it was
// counts its time off the estimate instead
const GP_MARK = /^Still needed/i;
function gpContinued(t) {
  if (!t || t.status === 'Done') return null;
  const rows = state.data.log.filter((l) => l.source === 'Partial' && l.ticket_id === t.ticket_id)
    .sort((a, b) => String(a.completed_at).localeCompare(String(b.completed_at)));
  if (!rows.length) return null;
  const last = rows[rows.length - 1];
  const est = Number(t.est_hours) || 0;
  const logged = round2(rows.reduce((s, l) => s + (Number(l.actual_hours) || 0), 0));
  let remaining = est;
  if (!GP_MARK.test(String(last.next_steps || '')) && est > 0 && Number(last.est_hours) === est) {
    remaining = Math.max(0.25, round2(est - (Number(last.actual_hours) || 0)));
  }
  if (!(remaining > 0)) remaining = GP_DEFAULT_EST;
  return { rows, last, logged, remaining };
}
// Progress logged with Split stays in its block as the Log entry's id (L-xxx), next to the rest of the task elsewhere
const gpPiece = (id) => /^L-/.test(id) && state.data.log.find((l) => l.log_id === id);
const gpBlockEst = (b) => round2(gpIds(b).reduce((s, id) => {
  const done = gpPiece(id) || gpDoneLog(id, b);
  return s + (done ? Number(done.actual_hours) || 0 : gpEst(gpTicket(id)));
}, 0));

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
// Pinned projects (like WIPP General) go first among tasks of the same priority
const gpPinned = (t) => (String((projectOf(t.project) || {}).pinned || '').toLowerCase() === 'yes' ? 0 : 1);
const gpRank = (a, b) => gpPri(a) - gpPri(b) || gpPinned(a) - gpPinned(b)
  || String(toIso(a.due_date) || '9999').localeCompare(String(toIso(b.due_date) || '9999')) || idNum(a.ticket_id) - idNum(b.ticket_id);

// A task marked "Schedule: end of week" in its notes (the weekly week close, T-263) goes last: at the end of
// Saturday's last work block, or the week's last work block when Saturday has none, and stays last inside its block
const GP_LAST = /^\s*schedule:\s*end of (the )?week/im;
const gpIsLast = (t) => !!t && GP_LAST.test(String(t.notes || ''));
const gpLastToEnd = (ids) => [...ids.filter((id) => !gpIsLast(gpTicket(id))), ...ids.filter((id) => gpIsLast(gpTicket(id)))];

function gpAutoFocus(b) {
  const ts = gpIds(b).map(gpTicket).filter(Boolean);
  if (!ts.length) return 'WIPP work';
  return ts.map((t) => `${t.ticket_id} ${t.task}`).join('; ').slice(0, 200);
}
const gpFocus = (b) => (b.session_id ? b.focus : b.focusCustom && b.focus ? b.focus : gpAutoFocus(b));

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

// ---------- state, drafts, loading ----------
function gpState(ws) {
  state.gp = state.gp || {};
  if (!state.gp[ws]) state.gp[ws] = { loaded: false, loading: false, busy: [], blocks: [], dirty: false, msg: '' };
  return state.gp[ws];
}
const draftKey = (ws) => `pd_plan_${state.data.user.name}_${ws}`;
// Unsaved changes live in this browser until saved or pushed, so a refresh never loses them
function gpChanged(ws) {
  const g = gpState(ws);
  g.dirty = true;
  gpFit(g);
  gpSort(g);
  try { localStorage.setItem(draftKey(ws), JSON.stringify(g.blocks)); } catch (e) { /* private mode */ }
  gpRerender(ws);
}
// Blocks size themselves to their tasks: adding a task or raising an estimate extends the block's end, and taking
// time out shrinks it back, never below the length it was planned at (kept as base_end while it's stretched).
// Past days and finished sessions stay as they are. Running into a busy time or past preferred hours only warns
function gpFit(g) {
  const today = todayIso();
  let changed = 0;
  for (const b of g.blocks) {
    if (b.session_id || b.date < today) continue;
    const start = gpMin(b.start);
    const need = Math.ceil((gpBlockEst(b) * 60) / 15) * 15;
    const planned = gpMin(b.base_end || b.end);
    const end = Math.min(1440, Math.max(planned, start + need));
    if (end === gpMin(b.end)) continue;
    if (end > planned) b.base_end = b.base_end || b.end; else delete b.base_end;
    b.end = gpHM(end);
    changed++;
  }
  return changed;
}
// What a block runs into: a busy time or meeting on the calendar, or another block that day
function gpClash(g, b) {
  const s = gpMin(b.start); const e = gpMin(b.end);
  const busy = g.busy.find((x) => x.date === b.date && gpMin(x.start) < e && gpMin(x.end) > s);
  if (busy) return `Runs into ${gpIsMeeting(busy) ? String(busy.source).replace(/^Meeting: /, '') : 'a busy time'} at ${clock(busy.start)}`;
  const other = g.blocks.find((x) => x !== b && x.date === b.date && gpMin(x.start) < e && gpMin(x.end) > s);
  return other ? `Runs into your ${clock(other.start)} block` : '';
}
function gpClearDraft(ws) { try { localStorage.removeItem(draftKey(ws)); } catch (e) { /* ignore */ } }
const gpFromServer = (b) => ({ ...b, focusCustom: !b.session_id && !!b.focus && b.focus !== gpAutoFocus(b) && b.focus !== 'WIPP work' });

// A plan copy kept in this browser must never overwrite blocks the sheet already has locked to a session.
// The sheet's locked blocks replace any local block with the same block id or session, and any unlocked local
// block on that day whose times overlap one; still-open tasks from a replaced block move to the next blocks
function gpMergeLocked(ws, serverBlocks) {
  const g = gpState(ws);
  // The sheet's copy of a locked block takes its session's current date and times first, so an edited session
  // isn't pulled back to the block's old times
  const sess = Object.fromEntries(mySessions().map((x) => [x.session_id, x]));
  const locked = serverBlocks.filter((b) => b.session_id && b.status !== 'removed').map(gpFromServer).map((b) => {
    const x = sess[b.session_id];
    return x && x.start && x.end ? { ...b, date: x.date, start: String(x.start).slice(0, 5), end: String(x.end).slice(0, 5), focus: x.timesheet_line || b.focus } : b;
  }).filter((b) => b.date >= ws && b.date < addDays(ws, 7));
  let changed = 0;
  const moving = [];
  for (const L of locked) {
    const same = g.blocks.find((b) => b.session_id === L.session_id && (!b.block_id || !L.block_id || b.block_id === L.block_id)
      && b.date === L.date && b.start === L.start && b.end === L.end);
    if (same) { if (!same.block_id && L.block_id) same.block_id = L.block_id; continue; }
    const hit = g.blocks.filter((b) => (L.block_id && b.block_id === L.block_id) || b.session_id === L.session_id
      || (!b.session_id && b.date === L.date && gpMin(b.start) < gpMin(L.end) && gpMin(b.end) > gpMin(L.start)));
    hit.forEach((b) => gpIds(b).forEach((id) => { const t = gpTicket(id); if (t && t.status !== 'Done' && !gpDoneLog(id, b)) moving.push([id, gpKey(L)]); }));
    g.blocks = g.blocks.filter((b) => !hit.includes(b));
    g.blocks.push(L);
    changed++;
  }
  if (changed) {
    const placed = new Set(g.blocks.flatMap(gpIds));
    moving.filter(([id]) => !placed.has(id)).forEach(([id, key]) => gpReflow(ws, [id], key));
    gpSort(g);
    g.msg = `Kept ${plural(changed, 'session block')} from the sheet over this browser's unsaved copy.`;
  }
  return changed;
}

async function gpLoad(ws, keepBlocks = false) {
  const g = gpState(ws);
  if (g.fetching) return;
  g.fetching = true;
  let autoSave = false;
  g.loading = true; g.msg = 'Checking your calendars…'; gpRerender(ws);
  try {
    const out = await gpCall('week', { week_start: ws });
    g.busy = (out.busy || []).filter((x) => !x.error);
    g.warnings = (out.busy || []).filter((x) => x.error).map((x) => x.error);
    g.msg = '';
    if (!keepBlocks) {
      g.blocks = (out.blocks || []).map(gpFromServer);
      g.dirty = false;
      let draft = null;
      try { draft = JSON.parse(localStorage.getItem(draftKey(ws)) || 'null'); } catch (e) { draft = null; }
      if (Array.isArray(draft)) { g.blocks = draft; g.dirty = true; g.msg = 'Restored your unsaved changes from this browser.'; }
    }
    // Blocks already locked to sessions in the sheet always win over this browser's copy
    // Unsaved edits of her own: a restored browser copy, or edits made in this page before a refresh
    const hadEdits = g.dirty;
    const merged = gpMergeLocked(ws, out.blocks || []);
    if (merged) gpChanged(ws);
    g.loaded = true;
    const locked = gpLockSessions(ws);
    // Once per page load per week, so nothing can keep pushing in a loop
    if ((merged || locked) && !hadEdits && !g.autoSaved) { autoSave = true; g.autoSaved = true; }
  } catch (ex) { g.msg = ex.message; }
  g.loading = false; g.fetching = false;
  gpRerender(ws);
  // Session blocks that changed since the last save go to the sheet and calendar on their own
  if (autoSave) await gpSave(ws, true);
}
function gpRerender(ws) {
  // Re-render the whole tab so the framework's planned (hatched) time follows the plan
  if (state.week === ws && route().view === 'hours') { const y = window.scrollY; render(); window.scrollTo(0, y); }
}
// Hours the plan still has ahead this week: blocks not started yet, the rest of a block in progress, upcoming meetings
function gpPlannedAhead(ws) {
  const g = (state.gp || {})[ws];
  if (!g || !g.loaded) return 0;
  const today = todayIso();
  const d = new Date();
  const now = d.getHours() * 60 + d.getMinutes();
  const ahead = (date, s, e) => (date > today ? e - s : date === today ? Math.max(0, e - Math.max(s, now)) : 0);
  const blocks = g.blocks.filter((b) => !b.session_id).reduce((t, b) => t + ahead(b.date, gpMin(b.start), gpMin(b.end)), 0);
  const meets = g.busy.filter(gpIsMeeting).reduce((t, x) => t + ahead(x.date, gpMin(x.start), gpMin(x.end)), 0);
  return round2((blocks + meets) / 60);
}
// Scheduled hours that aren't in the Log yet: every block not locked in as a session (past ones too, until
// they're logged) plus meetings that haven't happened (finished meetings are already in the Log)
// Study blocks (education: WGU and any future learning project) and work blocks never mix. A block is study when
// it's locked to a study session, when its tasks are education tasks (by estimate, if a block was ever mixed), or
// when it's an empty block named "Study"
function gpBlockEdu(b) {
  if (b.session_id) {
    const s = mySessions().find((x) => x.session_id === b.session_id);
    return !!s && isStudySession(s);
  }
  const items = gpIds(b).map((id) => gpTicket(id) || state.data.log.find((l) => l.log_id === id || l.ticket_id === id)).filter(Boolean);
  if (!items.length) return /^study\b/i.test(String(b.focus || ''));
  const w = (x) => (x.log_id ? Number(x.actual_hours) || 0.25 : gpEst(x)); // Log rows count their time, tasks their estimate
  const edu = items.filter((x) => isEdu(projectOf(x.project) || {})).reduce((t, x) => t + w(x), 0);
  const work = items.filter((x) => !isEdu(projectOf(x.project) || {})).reduce((t, x) => t + w(x), 0);
  return edu > work;
}
// A task only goes in a block of its own kind: education tasks in study blocks, everything else in work blocks
const gpKindFits = (b, t) => !t || gpBlockEdu(b) === isEduTicket(t);
// A task planned before it got subtasks gives its spot to them: its open subtasks fill the block in order (a
// sequence step only after the step before it is planned), as far as the block has room, at least one
function gpSwapParents(ws) {
  const g = gpState(ws);
  const today = todayIso();
  let changed = 0;
  for (const b of g.blocks) {
    if (b.session_id || b.date < today) continue;
    for (const pid of gpIds(b)) {
      const p = gpTicket(pid);
      const kids = p ? sortSubs(subtasksOf(p)).filter((k) => k.status !== 'Done' && k.status !== 'Backlog') : [];
      if (!kids.length) continue;
      const planned = new Set(g.blocks.flatMap(gpIds));
      let room = gpLen(b) - gpIds(b).filter((id) => id !== pid).reduce((t, id) => t + (gpTicket(id) ? gpEst(gpTicket(id)) : 0), 0);
      const ids = gpIds(b).filter((id) => id !== pid);
      const took = [];
      for (const k of kids) {
        if (planned.has(k.ticket_id)) continue;
        const ready = blockedIds(k).every((x) => { const t = gpTicket(x); return !t || t.status === 'Done' || planned.has(x) || took.includes(x); });
        if (!ready) break;
        const est = gpEst(k);
        if (took.length && est > room + 0.001) break;
        took.push(k.ticket_id); room -= est;
      }
      b.task_ids = [...ids, ...took].join(', ');
      changed++;
    }
  }
  return changed;
}
// Study and work never share a block. A block holding both splits in place: the study tasks get their own block at
// its start (sized to their estimates), and the work keeps the rest of the time. If it's too short to split, the
// smaller kind moves on to the next block of its own kind (or back to Tasks to place). Sessions and past blocks stay
function gpSplitKinds(ws) {
  const g = gpState(ws);
  const today = todayIso();
  let changed = 0;
  for (const b of [...g.blocks]) {
    if (b.session_id || b.date < today) continue;
    const open = gpIds(b).filter((id) => gpTicket(id) && !gpDoneLog(id, b));
    const edu = open.filter((id) => isEduTicket(gpTicket(id)));
    const work = open.filter((id) => !isEduTicket(gpTicket(id)));
    if (!edu.length || !work.length) continue;
    const eduMins = Math.ceil((edu.reduce((t, id) => t + gpEst(gpTicket(id)), 0) * 60) / 30) * 30;
    const s0 = gpMin(b.start); const e0 = gpMin(b.end);
    const cut = Math.min(s0 + eduMins, e0 - 30);
    if (cut - s0 >= 30 && !(b.date === today && s0 < gpExactNow())) {
      g.blocks.push({ date: b.date, start: b.start, end: gpHM(cut), task_ids: edu.join(', '), status: 'planned' });
      b.start = gpHM(cut);
      delete b.base_end;
      b.task_ids = gpIds(b).filter((id) => !edu.includes(id)).join(', ');
    } else {
      const study = gpBlockEdu(b);
      const out = study ? work : edu;
      b.task_ids = gpIds(b).filter((id) => !out.includes(id)).join(', ');
      gpReflow(ws, out, gpKey(b));
    }
    changed++;
  }
  if (changed) gpSort(g);
  return changed;
}
// kind 'edu' counts education blocks only; otherwise work blocks and meetings
function gpPlannedOpen(ws, kind) {
  const g = (state.gp || {})[ws];
  if (!g || !g.loaded) return 0;
  const today = todayIso();
  const d = new Date();
  const now = d.getHours() * 60 + d.getMinutes();
  if (kind === 'edu') return round2(g.blocks.filter((b) => !b.session_id && gpBlockEdu(b)).reduce((t, b) => t + gpLen(b), 0));
  const blocks = g.blocks.filter((b) => !b.session_id && !gpBlockEdu(b) && b.date >= today).reduce((t, b) => t + gpLen(b), 0);
  const meets = g.busy.filter((x) => gpIsMeeting(x) && (x.date > today || (x.date === today && gpMin(x.end) > now)))
    .reduce((t, x) => t + (gpMin(x.end) - gpMin(x.start)) / 60, 0);
  return round2(blocks + meets);
}
// Meeting hours on a day: the WIPP calendar's meetings or the meetings logged in the Log (Calendar rows),
// whichever is more, so a meeting counts once whether or not the calendar bridge has logged it yet
const gpLogMeetings = (day) => state.data.log.filter((l) => l.source === 'Calendar' && l.completed_by === state.data.user.name && logDay(l) === day);
function gpDayMeetHours(ws, day) {
  const g = (state.gp || {})[ws];
  const cal = g ? g.busy.filter((x) => x.date === day && gpIsMeeting(x)).reduce((s, x) => s + (gpMin(x.end) - gpMin(x.start)) / 60, 0) : 0;
  const logged = gpLogMeetings(day).reduce((s, l) => s + (Number(l.actual_hours) || 0), 0);
  return round2(Math.max(cal, logged));
}
// Everything scheduled on a day: blocks (including finished sessions), standalone Log entries and meetings
function gpDayScheduled(ws, day) {
  const g = (state.gp || {})[ws];
  if (!g || !g.loaded) return null;
  return round2(gpLive(g).filter((b) => b.date === day && !(workOnly() && gpBlockEdu(b))).reduce((s, b) => s + gpHours(b), 0)
    + gpDayMeetHours(ws, day)
    + gpLooseOn(ws, day).filter((l) => !(workOnly() && isEduLog(l))).reduce((s, l) => s + (Number(l.actual_hours) || 0), 0));
}
// The whole week against the target: every block and session, standalone entries outside a session, and meetings
// Work and education are counted apart so the work total lines up with the weekly work target
function gpWeekTotals(ws) {
  const days = [...Array(7)].map((_, i) => addDays(ws, i));
  const g = gpState(ws);
  const live = gpLive(g);
  const hrs = (l) => Number(l.actual_hours) || 0;
  const looseAll = days.flatMap((d) => gpLooseOn(ws, d));
  const logged = round2(live.filter((b) => b.session_id && !gpBlockEdu(b)).reduce((s, b) => s + gpHours(b), 0));
  // Planned work still ahead; a block on a past day that never became a session didn't happen, so it's left out
  const blocks = round2(live.filter((b) => !b.session_id && !gpBlockEdu(b) && b.date >= todayIso()).reduce((s, b) => s + gpLen(b), 0));
  const loose = round2(looseAll.filter((l) => !isEduLog(l)).reduce((t, l) => t + hrs(l), 0));
  // Education: study sessions and study one-offs already logged, plus study blocks still planned
  const eduLogged = round2(live.filter((b) => b.session_id && gpBlockEdu(b)).reduce((s, b) => s + gpHours(b), 0)
    + looseAll.filter(isEduLog).reduce((t, l) => t + hrs(l), 0));
  const eduPlanned = round2(live.filter((b) => !b.session_id && gpBlockEdu(b)).reduce((s, b) => s + gpLen(b), 0));
  const meetings = round2(days.reduce((s, d) => s + gpDayMeetHours(ws, d), 0));
  // Work already in the Log: sessions, standalone check-offs and meetings the calendar bridge has logged
  const meetLogged = round2(days.reduce((s, d) => s + gpLogMeetings(d).reduce((t, l) => t + hrs(l), 0), 0));
  const workLogged = round2(logged + loose + meetLogged);
  return { logged, blocks, edu: round2(eduLogged + eduPlanned), eduLogged, eduPlanned, loose, meetings, meetLogged, workLogged,
    total: round2(logged + blocks + loose + meetings) };
}
// A past block still locked to a session that no longer exists (deleted from the Log or by another chat) holds
// no hours of its own: whatever happened in it lives in the Log already. It stays in the plan as the sheet has it,
// but it never counts toward the week's totals and doesn't show on the game plan (s61)
function gpOrphan(b) {
  if (!b || !b.session_id || b.date >= todayIso()) return false;
  if ((state.data.sessions || []).length >= 300) return false; // the webhook sends the newest 300, so it may just be older
  return !mySessions().some((x) => x.session_id === b.session_id);
}
const gpLive = (g) => g.blocks.filter((b) => !gpOrphan(b));
// A block locked to a session counts the session's logged time, since the Log is where hours live: editing the
// session or any of its Log entries changes the game plan's totals too. Other blocks count their length
function gpSessionHours(sid) {
  const rows = state.data.log.filter((l) => l.session_id === sid && !['Calendar', 'Removed'].includes(l.source));
  if (rows.length) return round2(rows.reduce((t, l) => t + (Number(l.actual_hours) || 0), 0));
  const s = mySessions().find((x) => x.session_id === sid);
  return s && String(s.hours) !== '' && !isNaN(Number(s.hours)) ? Number(s.hours) : null;
}
function gpHours(b) {
  const h = b.session_id ? gpSessionHours(b.session_id) : null;
  return h === null ? gpLen(b) : h;
}
// Standalone Log entries (checked off outside any session, not meetings) that no plan block on that day already shows
function gpLooseOn(ws, day) {
  const g = (state.gp || {})[ws];
  const dayBlocks = g ? g.blocks.filter((b) => b.date === day) : [];
  const shownIds = new Set(dayBlocks.flatMap(gpIds));
  // A row with no task and no source isn't a check-off (it's a stray meeting copy), so it never shows as one
  return state.data.log.filter((l) => l.completed_by === state.data.user.name && !l.session_id && !['Calendar', 'Removed'].includes(l.source)
    && (l.ticket_id || l.source) && logDay(l) === day && !shownIds.has(l.ticket_id) && !shownIds.has(l.log_id));
}
// Clock span for a standalone entry: it ends at its check-off time and runs as long as its logged time
function gpLooseSpan(l) {
  const end = (stampOf(l.completed_at).slice(11) || '00:00');
  const mins = Math.round((Number(l.actual_hours) || 0) * 60);
  const s = Math.max(0, gpMin(end) - mins);
  return [gpHM(s), end, mins];
}
// How many meetings a day holds (from the WIPP calendar busy times)
function gpDayMeetings(ws, day) {
  const g = (state.gp || {})[ws];
  if (!g || !g.loaded) return null;
  return Math.max(g.busy.filter((x) => x.date === day && gpIsMeeting(x)).length, gpLogMeetings(day).length);
}
// How many tasks a day holds: tasks in its planned blocks (open, done or progress) plus tasks in its finished sessions
function gpDayTasks(ws, day) {
  const g = (state.gp || {})[ws];
  if (!g || !g.loaded) return null;
  const ids = new Set();
  gpLive(g).filter((b) => b.date === day).forEach((b) => {
    gpIds(b).forEach((id) => { const piece = gpPiece(id); const tid = piece ? piece.ticket_id : (/^L-/.test(id) ? '' : id); if (tid) ids.add(tid); });
    if (b.session_id) state.data.log.filter((l) => l.session_id === b.session_id && l.ticket_id).forEach((l) => ids.add(l.ticket_id));
  });
  gpLooseOn(ws, day).forEach((l) => { if (l.ticket_id) ids.add(l.ticket_id); });
  return ids.size;
}
// Planned hours still ahead this week, by time type (task estimates in blocks from today on)
function gpPlannedByType(ws) {
  const g = (state.gp || {})[ws];
  const out = {};
  if (!g) return out;
  const today = todayIso();
  g.blocks.filter((b) => b.date >= today && !b.session_id).forEach((b) => gpIds(b).map(gpTicket).filter((t) => t && !isEduTicket(t)).forEach((t) => {
    const type = t.time_type || (projectOf(t.project) || {}).time_type || 'Billable';
    out[type] = round2((out[type] || 0) + gpEst(t));
  }));
  return out;
}

// ---------- reflow: a task that loses its block moves into the next blocks ----------
// Tasks go into the next blocks in time order. A block that gets too full pushes its lowest-priority
// tasks on to the following block; whatever is left at the end of the week goes back to "Tasks to place".
function gpReflow(ws, ids, afterKey) {
  const g = gpState(ws);
  const today = todayIso();
  let queue = ids.map(gpTicket).filter(Boolean);
  const later = g.blocks.filter((b) => !b.session_id && b.date >= today && gpKey(b) > afterKey).sort((x, y) => gpKey(x).localeCompare(gpKey(y)));
  for (const b of later) {
    if (!queue.length) break;
    const doneIds = gpIds(b).filter((id) => /^L-/.test(id) || gpDoneLog(id, b));
    const study = gpBlockEdu(b);
    const other = queue.filter((t) => isEduTicket(t) !== study); // the other kind waits for its own blocks
    const all = [...gpIds(b).filter((id) => !doneIds.includes(id)).map(gpTicket).filter(Boolean), ...queue.filter((t) => !other.includes(t))].sort(gpRank);
    const keep = []; const over = [...other];
    let used = doneIds.reduce((s, id) => s + (Number((gpPiece(id) || gpDoneLog(id, b) || {}).actual_hours) || 0), 0);
    for (const t of all) {
      const est = gpEst(t);
      if (used + est <= gpLen(b) + 0.001) { keep.push(t); used += est; } else over.push(t);
    }
    b.task_ids = [...doneIds, ...gpLastToEnd(keep.map((t) => t.ticket_id))].join(', ');
    queue = over;
  }
  return queue.map((t) => t.ticket_id); // these end up in "Tasks to place"
}
const gpTake = (g, id) => g.blocks.forEach((b) => { b.task_ids = gpIds(b).filter((x) => x !== id).join(', '); });
// Order inside a block: done work and progress pieces first, then open tasks. A task that joins a block lands in
// priority order (ahead of the first lower-ranked task), so High work sits on top; dragging can reorder after that
const gpIsFixed = (id, b) => /^L-/.test(id) || !!gpDoneLog(id, b);
function gpInsert(b, id, beforeId) {
  const ids = gpIds(b).filter((x) => x !== id);
  let at = beforeId ? ids.indexOf(beforeId) : -1;
  if (at < 0) {
    const t = gpTicket(id);
    at = t ? ids.findIndex((x) => !gpIsFixed(x, b) && gpTicket(x) && gpRank(t, gpTicket(x)) < 0) : -1;
  }
  if (at < 0) ids.push(id); else ids.splice(at, 0, id);
  b.task_ids = gpLastToEnd(ids).join(', ');
}
function gpSortBlock(b) {
  const ids = gpIds(b);
  const fixed = ids.filter((x) => gpIsFixed(x, b) || !gpTicket(x));
  const open = ids.filter((x) => !fixed.includes(x)).sort((x, y) => gpRank(gpTicket(x), gpTicket(y)));
  b.task_ids = [...fixed, ...gpLastToEnd(open)].join(', ');
}

// ---------- finished sessions lock in their block ----------
// A finished session replaces the plan block it overlaps (or adds one): the block takes the session's real times,
// shows its timesheet line and links to it in the Log. Tasks still open in that block move on to the next blocks.
function gpLockSessions(ws) {
  const g = gpState(ws);
  const today = todayIso();
  const done = mySessions().filter((s) => s.date >= ws && s.date < addDays(ws, 7) && s.date <= today && s.start && s.end
    && (s.status === 'Done' || s.status === 'Needs review'));
  let changed = 0;
  // A locked block always follows its session: when the session's date, times or timesheet line change (edited
  // from the Log, a review, or another chat writing to the sheet), the block takes them on. A session moved to
  // another week leaves this week's plan (that week picks it up), and a deleted session's block opens up again
  const byId = Object.fromEntries(mySessions().map((s) => [s.session_id, s]));
  const allSessions = (state.data.sessions || []).length < 300; // the webhook sends the newest 300
  const drop = [];
  for (const b of g.blocks) {
    if (!b.session_id) continue;
    const s = byId[b.session_id];
    // A deleted session: a past block has nothing left to plan, so it goes; a block still ahead opens up again
    if (!s) { if (allSessions) { if (b.date < todayIso()) drop.push(b); else { b.session_id = ''; b.status = 'planned'; } changed++; } continue; }
    if (!s.start || !s.end) continue;
    if (s.date < ws || s.date >= addDays(ws, 7)) { drop.push(b); continue; }
    const want = { date: s.date, start: String(s.start).slice(0, 5), end: String(s.end).slice(0, 5), status: 'done',
      focus: s.timesheet_line || b.focus || `Session ${s.session_id}` };
    if (Object.keys(want).some((k) => b[k] !== want[k])) { Object.assign(b, want); delete b.base_end; changed++; }
  }
  if (drop.length) { g.blocks = g.blocks.filter((b) => !drop.includes(b)); changed += drop.length; }
  // Two blocks claiming the same session: keep the first, drop the copy
  const seen = new Set();
  g.blocks = g.blocks.filter((b) => { if (!b.session_id) return true; if (seen.has(b.session_id)) { changed++; return false; } seen.add(b.session_id); return true; });
  for (const s of done) {
    if (g.blocks.some((b) => b.session_id === s.session_id)) continue;
    const ss = gpMin(String(s.start).slice(0, 5)); const se = gpMin(String(s.end).slice(0, 5));
    const day = g.blocks.filter((b) => b.date === s.date && !b.session_id);
    const b = day.find((x) => gpMin(x.start) < se && gpMin(x.end) > ss && gpBlockEdu(x) === isStudySession(s));
    const lockIn = { start: gpHM(ss), end: gpHM(se), session_id: s.session_id, status: 'done', focus: s.timesheet_line || `Session ${s.session_id}`, task_ids: '' };
    if (b) {
      const open = gpIds(b).filter((id) => gpTicket(id));
      Object.assign(b, lockIn);
      gpReflow(ws, open, `${s.date} ${lockIn.start}`);
    } else {
      g.blocks.push({ date: s.date, ...lockIn });
    }
    changed++;
  }
  // A planned block from a past time that overlaps a session block that day is a leftover copy: remove it,
  // and send any still-open tasks it held to the next open blocks
  const nowKey = `${today} ${gpHM(new Date().getHours() * 60 + new Date().getMinutes())}`;
  const leftovers = g.blocks.filter((b) => !b.session_id && gpKey(b) < nowKey
    && g.blocks.some((x) => x !== b && x.session_id && x.date === b.date && gpMin(x.start) < gpMin(b.end) && gpMin(x.end) > gpMin(b.start)));
  if (leftovers.length) {
    const open = leftovers.flatMap((b) => gpIds(b).filter((id) => gpTicket(id)));
    g.blocks = g.blocks.filter((b) => !leftovers.includes(b));
    if (open.length) gpReflow(ws, open, nowKey);
    changed += leftovers.length;
  }
  changed += gpSyncPartials(ws);
  changed += gpDropFinished(ws);
  changed += gpSplitKinds(ws);
  changed += gpSwapParents(ws);
  changed += gpFit(g);
  if (changed) {
    g.msg = 'Session blocks updated to match the Log.';
    gpChanged(ws);
  }
  return changed;
}
// After a session is saved or edited anywhere, bring the plan in line with it and save it to the sheet and
// calendar right away, unless the plan has other unsaved edits (then they all go out with the next Save and push)
async function gpFollowSessions(ws) {
  const g = (state.gp || {})[ws];
  if (!g || !g.loaded || g.fetching) return;
  const hadEdits = g.dirty;
  if (gpLockSessions(ws) && !hadEdits) await gpSave(ws, true);
}

// Progress rows (Partial) work the same wherever they came from (Split here, a session close-out, or another chat
// writing straight to the sheet): the logged piece stays where it happened, and the rest of the task moves on.
// - A standalone piece inside a planned block that holds the task takes the task's place there
// - Any copy of the still-open task sitting in a plan block that ends before the piece moves to the next block
//   after it (or to Tasks to place, marked Continued)
function gpSyncPartials(ws) {
  const g = gpState(ws);
  const me = state.data.user.name;
  const we = addDays(ws, 7);
  let changed = 0;
  const pieces = state.data.log.filter((l) => l.source === 'Partial' && l.completed_by === me && l.ticket_id
    && logDay(l) >= ws && logDay(l) < we).sort((a, b) => String(a.completed_at).localeCompare(String(b.completed_at)));
  for (const p of pieces) {
    const day = logDay(p);
    const at = stampOf(p.completed_at).slice(11, 16) || '23:59';
    const atKey = `${day} ${at}`;
    const t = gpTicket(p.ticket_id);
    const shown = g.blocks.some((b) => gpIds(b).includes(p.log_id));
    const inSession = p.session_id && g.blocks.some((b) => b.session_id === p.session_id);
    if (!shown && !inSession) {
      const home = g.blocks.find((b) => !b.session_id && b.date === day && gpIds(b).includes(p.ticket_id)
        && gpMin(b.start) <= gpMin(at) && gpMin(at) <= gpMin(b.end));
      if (home) {
        home.task_ids = gpIds(home).map((x) => (x === p.ticket_id ? p.log_id : x)).join(', ');
        changed++;
        if (t && t.status !== 'Done') gpReflow(ws, [p.ticket_id], gpKey(home));
        continue;
      }
    }
    // The open task still planned in a block that's over before this piece: move it past the piece
    if (!t || t.status === 'Done') continue;
    const stale = g.blocks.filter((b) => !b.session_id && gpIds(b).includes(p.ticket_id) && `${b.date} ${b.end}` <= atKey);
    if (!stale.length) continue;
    gpTake(g, p.ticket_id);
    gpReflow(ws, [p.ticket_id], atKey);
    changed++;
  }
  return changed;
}

// Work finished on an earlier day leaves later blocks: a task checked off today no longer sits (struck through)
// in tomorrow's block. It shows on the day it was done, in that day's block or session, or as a one-off
function gpDropFinished(ws) {
  const g = gpState(ws);
  const me = state.data.user.name;
  let changed = 0;
  for (const b of g.blocks) {
    if (b.session_id) continue;
    const keep = gpIds(b).filter((id) => {
      if (/^L-/.test(id) || gpTicket(id)) return true; // progress pieces and still-open tasks stay
      const done = state.data.log.find((l) => l.ticket_id === id && l.source === 'Task' && l.completed_by === me);
      return !(done && logDay(done) < b.date);
    });
    if (keep.length !== gpIds(b).length) { b.task_ids = keep.join(', '); changed++; }
  }
  return changed;
}

// ---------- generating a plan ----------
function gpFreeIn(day, win, g) {
  const taken = [...g.busy.filter((x) => x.date === day).map((x) => [gpMin(x.start), gpMin(x.end)]),
    ...g.blocks.filter((b) => b.date === day).map((b) => [gpMin(b.start), gpMin(b.end)])].sort((a, b) => a[0] - b[0]);
  const nowMin = day === todayIso() ? gpNowMin() : 0;
  let cur = Math.max(gpMin(win[0]), nowMin);
  const end = gpMin(win[1]);
  const out = [];
  for (const [bs, be] of taken) {
    if (be <= cur || bs >= end) continue;
    if (bs > cur) out.push([cur, bs]);
    cur = Math.max(cur, be);
  }
  if (cur < end) out.push([cur, end]);
  return out.map(([s, e]) => [Math.ceil(s / 30) * 30, Math.floor(e / 30) * 30]).filter(([s, e]) => e - s >= 30);
}

// Places tasks in priority order, but a sequence step only once the step before it has a spot, and only in a block
// at or after that spot. place(t, afterKey) returns false when there's no room (that step and the ones after it wait)
function gpInOrder(list, placedAt, place) {
  const after = (t) => {
    let k = '';
    for (const id of blockedIds(t)) {
      const b = gpTicket(id);
      if (!b || b.status === 'Done') continue;
      if (!placedAt[id]) return null;
      if (placedAt[id] > k) k = placedAt[id];
    }
    return k;
  };
  let pending = [...list];
  let moved = true;
  while (moved) {
    moved = false;
    for (const t of [...pending]) {
      const k = after(t);
      if (k === null) continue;
      pending = pending.filter((x) => x !== t);
      moved = true;
      place(t, k);
    }
  }
  return pending;
}
// A sequence step still waiting on a step that isn't anywhere in the plan this week
const gpWaitingUnplaced = (t, placed) => blockedIds(t).some((id) => { const b = gpTicket(id); return b && b.status !== 'Done' && !placed.has(id); });

function gpGenerate(ws) {
  const g = gpState(ws);
  const today = todayIso();
  const set = weekSettings(ws);
  const target = set.setUp && !set.noCap ? Math.max(0, set.capacity - set.frozen) : 25;
  // Regenerating only replaces blocks that haven't started yet: past days, earlier today, the block you're in
  // right now and finished sessions all stay. Time already logged counts toward the target
  const nowExact = (() => { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); })();
  // Non-work (study) blocks are hers to place by hand (s62), so Regenerate leaves every one of them where it is
  const keep = g.blocks.filter((b) => b.date < today || b.session_id || (b.date === today && gpMin(b.start) <= nowExact) || gpBlockEdu(b));
  g.blocks = keep;
  keep.filter((b) => !b.session_id).forEach(gpSortBlock); // High work back on top in blocks that stay
  const logged = ws <= today ? weekData(ws).total : 0;
  const meetings = gpMeetHours(g, today); // meetings still ahead count toward the week
  // A work block already under way today (not logged yet) counts too, so the plan lands right on the target
  const underway = round2(keep.filter((b) => b.date === today && !b.session_id && !gpBlockEdu(b)).reduce((t, b) => t + gpLen(b), 0));
  let left = Math.max(0, target - logged - meetings - underway) * 60;
  // Open time in the windows, in fill order, around whatever is already placed
  const openSegs = () => {
    const out = [];
    for (let i = 0; i < 7; i++) {
      const day = addDays(ws, i);
      const win = gpMain(day);
      if (day < today || !win) continue;
      gpFreeIn(day, win, g).filter(([s, e]) => e - s >= 45).forEach(([s, e]) => out.push({ day, s, e, order: win[2] }));
    }
    return out.sort((a, b) => a.order - b.order || a.day.localeCompare(b.day) || a.s - b.s);
  };
  const carve = (mins, list) => {
    const made = [];
    for (const seg of list) {
      if (mins < 30) break;
      const len = Math.min(seg.e - seg.s, Math.floor(mins / 30) * 30);
      if (len < 45 && !(len >= 30 && mins < 45 && !made.some((x) => x._seg.e - gpMin(x.end) >= len))) continue; // the last 30 min can be its own block
      made.push({ date: seg.day, start: gpHM(seg.s), end: gpHM(seg.s + len), task_ids: '', status: 'planned', _order: seg.order, _seg: seg });
      mins -= len;
    }
    // A last bit too short for its own block (under 45 min) stretches a block that has free time right after it
    if (mins >= 30) {
      const b = made.find((x) => x._seg.e - gpMin(x.end) >= Math.floor(mins / 30) * 30);
      if (b) { b.end = gpHM(gpMin(b.end) + Math.floor(mins / 30) * 30); mins = 0; }
    }
    made.forEach((x) => delete x._seg);
    carve.left = mins;
    return made;
  };
  // Where each task sits, so sequence steps land after the step before them
  const placedAt = {};
  keep.forEach((b) => gpIds(b).forEach((id) => { placedAt[id] = gpKey(b); }));
  // Generate plans work only (s62): non-work tasks (education) wait in their own Next up list to be dropped in by hand
  const eduUsed = [];
  g.blocks = [...keep];
  const blocks = carve(left, openSegs());
  // Still short of the target: flexible windows (Settings > Availability) take the rest, earliest in the week first,
  // around busy times and the blocks already made
  const shortBy = left - blocks.reduce((t, b) => t + gpLen(b) * 60, 0);
  if (shortBy >= 30) {
    g.blocks = [...keep, ...eduUsed, ...blocks];
    const flexSegs = [];
    for (let i = 0; i < 7; i++) {
      const day = addDays(ws, i);
      const win = gpBumpWindow(day);
      if (day < today || !win) continue;
      gpFreeIn(day, win, g).filter(([s, e]) => e - s >= 45).forEach(([s, e]) => flexSegs.push({ day, s, e, order: 9 }));
    }
    blocks.push(...carve(shortBy, flexSegs));
  }
  g.blocks = keep;
  blocks.sort((a, b) => gpKey(a).localeCompare(gpKey(b)));
  // Flexible time right next to a regular block joins it, so tasks have one longer stretch instead of two short ones
  for (let i = blocks.length - 1; i > 0; i--) {
    const a = blocks[i - 1]; const b = blocks[i];
    if (a.date === b.date && a.end === b.start) { a.end = b.end; a._order = Math.min(a._order, b._order); blocks.splice(i, 1); }
  }

  // Fill: highest priority first, into fill-first blocks before the others, earliest first, before the due date when possible
  const byOrder = blocks.map((b, i) => i).sort((x, y) => blocks[x]._order - blocks[y]._order || x - y);
  const room = blocks.map((b) => gpLen(b));
  const placed = new Set(keep.flatMap(gpIds));
  const leftOver = [];
  // End-of-week tasks (the weekly week close) get their time held at the end of the week first: Saturday's last
  // work block, else the week's last work block. Repeating ones only in the week they're due
  const lastTasks = gpCandidates().filter((x) => !placed.has(x.ticket_id) && !isEduTicket(x) && gpIsLast(x)
    && !(repeatState(x) && (!toIso(x.due_date) || toIso(x.due_date) >= addDays(ws, 7))));
  const lastFor = [];
  if (lastTasks.length) {
    const sat = addDays(ws, 6);
    const pool = [...blocks.map((b, i) => ({ b, i })), ...keep.filter((b) => !b.session_id && !gpBlockEdu(b) && !gpPast(b)).map((b) => ({ b, i: -1 }))];
    const latest = (list) => list.sort((x, y) => `${y.b.date} ${y.b.end}`.localeCompare(`${x.b.date} ${x.b.end}`))[0];
    const spot = latest(pool.filter((x) => x.b.date === sat)) || latest(pool);
    lastTasks.forEach((t) => {
      if (!spot) { leftOver.push(t); return; }
      if (spot.i >= 0) room[spot.i] = round2(room[spot.i] - gpEst(t));
      lastFor.push([spot.b, t.ticket_id]);
      placed.add(t.ticket_id);
    });
  }
  gpInOrder(gpCandidates().filter((x) => !placed.has(x.ticket_id) && !isEduTicket(x)).sort(gpRank), placedAt, (t, after) => {
    const due = toIso(t.due_date);
    if (repeatState(t) && (!due || due >= addDays(ws, 7))) return true; // repeating tasks only in the week they're due
    const est = gpEst(t);
    const ok = (i) => (!due || due < (blocks[0] || {}).date || blocks[i].date <= due) && gpKey(blocks[i]) >= after;
    let i = byOrder.find((j) => ok(j) && room[j] >= est - 0.001);
    if (i === undefined && due) i = byOrder.find((j) => gpKey(blocks[j]) >= after && room[j] >= est - 0.001);
    if (i === undefined) { leftOver.push(t); return true; }
    gpInsert(blocks[i], t.ticket_id);
    room[i] = round2(room[i] - est);
    placedAt[t.ticket_id] = gpKey(blocks[i]);
    return true;
  });
  lastFor.forEach(([b, id]) => { b.task_ids = gpLastToEnd([...gpIds(b), id]).join(', '); });
  // Work blocks add up to the weekly work target and stop there: anything that doesn't fit (lowest priority, latest
  // in the week) waits in Tasks to place. Logging, estimates and dragging can move the total; Regenerate trims it back
  const all = [...keep, ...eduUsed, ...blocks];
  [...blocks, ...eduUsed].forEach((b) => delete b._order);
  g.blocks = all.sort((a, b) => gpKey(a).localeCompare(gpKey(b)));
  const plannedH = round2(blocks.reduce((s, b) => s + gpLen(b), 0));
  g.msg = `Planned ${plannedH} h of work blocks${meetings ? ` plus ${meetings} h of meetings` : ''}${logged ? ` on top of ${logged} h logged` : ''}${underway ? ` and ${underway} h under way` : ''}, right up to your ${target} h target.${leftOver.length ? ` ${leftOver.length} ${leftOver.length === 1 ? 'task waits' : 'tasks wait'} in Tasks to place.` : ''} Drag tasks and blocks around, then push.`;
  gpChanged(ws);
}

// ---------- bump ----------
// Bump a block: Medium and High tasks go to that day's bump window, else the next days; Low tasks slide toward the
// end of the week. Blocks grow to fit, past your preferred hours if they have to (flagged in yellow). Blocked days are skipped.
function gpBump(ws, index) {
  const g = gpState(ws);
  const b = g.blocks[index];
  if (!b) return;
  const tasks = gpIds(b).map(gpTicket).filter(Boolean).sort(gpRank);
  g.blocks.splice(index, 1);
  const today = todayIso();
  // A missed block from an earlier day bumps its work from today on
  const from = b.date < today ? today : b.date;
  const fromKey = b.date < today ? `${today} 00:00` : gpKey(b);
  const days = [...Array(7)].map((_, i) => addDays(ws, i)).filter((d) => d >= today && gpMain(d));
  const busyAt = (day, s, e) => g.busy.some((x) => x.date === day && gpMin(x.start) < e && gpMin(x.end) > s)
    || g.blocks.some((x) => x.date === day && gpMin(x.start) < e && gpMin(x.end) > s);
  const room = (x) => gpLen(x) - gpBlockEst(x);
  // Fit `hours` more into a window: grow a block there, or open one; `stretch` lets it run past the window
  let curEdu = false; // the kind of the task being placed: it only joins blocks of its own kind
  const fit = (day, win, hours, stretch) => {
    if (!win) return null;
    const need = Math.ceil(hours * 2) * 30;
    const lo = Math.max(gpMin(win[0]) - (stretch ? 180 : 0), day === today ? gpNowMin() : 0);
    const hi = stretch ? 1440 : gpMin(win[1]);
    const inWin = g.blocks.filter((x) => x.date === day && !x.session_id && gpMin(x.start) < gpMin(win[1]) && gpMin(x.end) > gpMin(win[0]) && gpBlockEdu(x) === curEdu);
    for (const x of inWin) {
      if (room(x) * 60 >= need) return x;
      const grow = need - Math.max(0, Math.round(room(x) * 60));
      if (gpMin(x.end) + grow <= hi && !busyAt(day, gpMin(x.end), gpMin(x.end) + grow)) { x.end = gpHM(gpMin(x.end) + grow); return x; }
      if (stretch && gpMin(x.start) - grow >= lo && !busyAt(day, gpMin(x.start) - grow, gpMin(x.start))) { x.start = gpHM(gpMin(x.start) - grow); return x; }
    }
    for (let s = Math.ceil(Math.max(gpMin(win[0]) - (stretch ? 180 : 0), lo) / 30) * 30; s + need <= hi; s += 30) {
      if (!busyAt(day, s, s + need)) { const nb = { date: day, start: gpHM(s), end: gpHM(s + need), task_ids: '', status: 'planned' }; g.blocks.push(nb); return nb; }
    }
    return null;
  };
  const leftOver = [];
  for (const t of tasks) {
    const est = gpEst(t);
    curEdu = isEduTicket(t);
    const high = gpPri(t) <= 1;
    const order = high
      ? [from, ...days.filter((d) => d > from)] // Medium/High: tonight, then the next days
      : [...days].reverse().filter((d) => d >= from); // Low: from the end of the week back
    let target = null;
    for (const stretch of [false, true]) {
      for (const day of order) {
        if (target) break;
        if (!gpMain(day) && day !== from) continue;
        const existing = !stretch && g.blocks.find((x) => x.date === day && !x.session_id && room(x) >= est - 0.001 && gpKey(x) > fromKey && gpBlockEdu(x) === curEdu
          && !(x.date === today && gpMin(x.end) <= gpExactNow()));
        target = existing || (high ? fit(day, gpBumpWindow(day), est, stretch) || fit(day, gpMain(day), est, stretch)
          : fit(day, gpMain(day), est, stretch) || fit(day, gpBumpWindow(day), est, stretch));
      }
      if (target) break;
    }
    if (target) gpInsert(target, t.ticket_id); else leftOver.push(t.ticket_id);
  }
  g.msg = `Bumped ${clock(b.start)} to ${clock(b.end)} on ${shortDate(b.date)}${leftOver.length ? `. No room this week for ${leftOver.join(', ')}, so ${leftOver.length === 1 ? 'it is' : 'they are'} back in Tasks to place` : ''}. Push to update your calendar.`;
  gpChanged(ws);
}

// ---------- moving tasks and blocks ----------
function gpRemoveTask(ws, id, fromIndex) {
  // Taking a task out of a block moves it into the next blocks (anything pushed past the week lands in Tasks to place)
  const g = gpState(ws);
  const from = g.blocks[fromIndex];
  gpTake(g, id);
  const back = gpReflow(ws, [id], from ? gpKey(from) : '');
  g.sel = null;
  g.msg = back.length ? `${back.join(', ')} went back to Tasks to place` : `${id} moved to the next block with room`;
  gpChanged(ws);
}
function gpMove(ws, id, toIndex, beforeId) {
  const g = gpState(ws);
  if (beforeId === id) return;
  const to = toIndex !== null && toIndex !== undefined ? g.blocks[toIndex] : null;
  if (to && gpIds(to).length && !gpKindFits(to, gpTicket(id))) {
    g.sel = null;
    g.msg = isEduTicket(gpTicket(id)) ? `${id} is study time, so it can't go in a work block. Drop it on an open slot or a study block` : `${id} is work, so it can't go in a study block`;
    gpRerender(ws);
    return;
  }
  gpTake(g, id);
  if (toIndex !== null && toIndex !== undefined && g.blocks[toIndex]) gpInsert(g.blocks[toIndex], id, beforeId);
  g.sel = null;
  gpChanged(ws);
}
// Dropping on an open slot: a block moves there (keeping its length); a task opens a new block sized to it
function gpDropOnSlot(ws, payload, day, startMin) {
  const g = gpState(ws);
  if (payload.startsWith('block:')) {
    const b = g.blocks[Number(payload.slice(6))];
    if (!b || b.session_id) return;
    const len = gpMin(b.end) - gpMin(b.start);
    Object.assign(b, { date: day, start: gpHM(startMin), end: gpHM(Math.min(1440, startMin + len)) });
  } else {
    const t = gpTicket(payload);
    if (!t) return;
    gpTake(g, payload);
    const len = Math.max(30, Math.ceil(gpEst(t) * 2) * 30);
    g.blocks.push({ date: day, start: gpHM(startMin), end: gpHM(Math.min(1440, startMin + len)), task_ids: payload, status: 'planned' });
  }
  g.sel = null;
  gpChanged(ws);
}

function gpChip(ws, t, from) {
  const g = gpState(ws);
  const est = gpEst(t);
  const chip = el('div', { class: `gp-chip${isEduTicket(t) ? ' edu' : ''}${g.sel === t.ticket_id ? ' selected' : ''}`, draggable: 'true', 'data-pri': effPriority(t),
    title: 'Drag to a block or an open slot, or tap to pick it up' },
    el('button', { type: 'button', class: 'gp-chip-main', onclick: () => { g.sel = g.sel === t.ticket_id ? null : t.ticket_id; gpRerender(ws); } },
      gpContinued(t) ? el('span', { class: 'gp-cont', title: `${fmtMins(gpContinued(t).logged * 60)} logged so far, ${fmtMins(gpContinued(t).remaining * 60)} still needed` }, 'Continued ') : null,
      el('strong', {}, t.ticket_id), ` ${t.task}`,
      seqOf(t) ? el('span', { class: 'gp-seq', title: `${SEQ_LABEL}: ${seqOf(t).name}` }, ` 🔗${seqPos(seqOf(t), t) + 1}/${seqOf(t).steps.length}`) : null,
      t.parent_ticket && gpTicket(t.parent_ticket) ? el('span', { class: 'gp-parent' }, ` (${t.parent_ticket})`) : null),
    el('button', { type: 'button', class: 'gp-est', title: 'Change the estimate', onclick: () => gpEditEst(ws, t) }, fmtMins(est * 60)),
    from !== null ? el('button', { type: 'button', class: 'gp-x', 'aria-label': `Move ${t.ticket_id} to the next block`, title: 'Move to the next block', onclick: () => gpRemoveTask(ws, t.ticket_id, from) }, '×') : null,
    // Picked up: quick actions to open the task, or log progress and split off the rest
    g.sel === t.ticket_id ? el('div', { class: 'gp-chip-actions' },
      el('button', { type: 'button', class: 'link', onclick: () => openTask({ task: t }) }, 'Edit task'),
      el('button', { type: 'button', class: 'link', onclick: () => { g.sel = null; openComplete(t); } }, 'Check off'),
      from !== null ? el('button', { type: 'button', class: 'link', onclick: () => gpSplit(ws, t, from) }, 'Split') : null) : null);
  // Double-click opens the task itself
  chip.querySelector('.gp-chip-main').addEventListener('dblclick', (e) => { e.preventDefault(); g.sel = null; openTask({ task: t }); });
  chip.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/plain', t.ticket_id); e.dataTransfer.effectAllowed = 'move'; e.stopPropagation(); });
  // Inside a block, dropping a task on this chip puts it just above it (reorder up or down)
  if (from !== null) gpDropTarget(chip, (v) => { if (!v.startsWith('block:')) gpMove(ws, v, from, t.ticket_id); });
  return chip;
}
// The session a Split on this block belongs to: the live session if it's that day, else a finished session
// that overlaps the block. No session means the progress is a standalone entry on that day
function gpSessionFor(b) {
  const day = (b && b.date) || todayIso();
  const live = typeof liveSession === 'function' ? liveSession() : null;
  if (live && live.date === day) return live.session_id;
  if (!b) return '';
  const hit = mySessions().find((s) => s.date === day && s.start && s.end && s.status !== 'Open' && s.status !== 'Paused'
    && gpMin(String(s.start).slice(0, 5)) < gpMin(b.end) && gpMin(String(s.end).slice(0, 5)) > gpMin(b.start));
  return hit ? hit.session_id : '';
}
// Split: log the time spent so far on a task that isn't finished, set a new estimate for what's left,
// and bump the rest into the next block
function gpSplit(ws, t, fromIndex) {
  const g = gpState(ws);
  const b = g.blocks[fromIndex];
  showDialog(`Split ${t.ticket_id}`, [
    el('p', { class: 'form-sub' }, t.task),
    el('div', { class: 'field' }, el('span', { class: 'field-label' }, 'Time spent so far (saved to that day\'s session, or on its own)'), timeStepper('hours', gpEst(t))),
    field('What you got done', el('textarea', { name: 'note', rows: 2, placeholder: 'Progress, not finished yet' })),
    el('div', { class: 'field' }, el('span', { class: 'field-label' }, 'Time still needed'), timeStepper('est_hours', GP_DEFAULT_EST)),
    el('p', { class: 'field-hint' }, 'The time spent stays in this block as progress (and in the Log). The task stays open with the new estimate, and the rest shows up in the next block'),
  ], async (v) => {
    if (!(Number(v.hours) > 0)) throw new Error('Time spent has to be more than 0');
    // Today's work is stamped now; a block on another day is stamped at its end
    const at = b && b.date !== todayIso() ? `${b.date} ${b.end === '24:00' ? '23:59' : b.end}` : '';
    const sid = gpSessionFor(b);
    const out = await post('session', { action: 'log_work', ticket_id: t.ticket_id, hours: v.hours, est_hours: v.est_hours, note: v.note || '', at, session_id: sid });
    const logId = (((out.result || out).log) || {}).log_id;
    t.est_hours = v.est_hours;
    g.sel = null;
    // The logged piece stays in this block; the rest of the task moves on to the next block
    if (b && logId) b.task_ids = gpIds(b).map((x) => (x === t.ticket_id ? logId : x)).join(', ');
    else gpTake(g, t.ticket_id);
    const back = gpReflow(ws, [t.ticket_id], b ? gpKey(b) : '');
    g.msg = `Logged ${fmtMins(Number(v.hours) * 60)} on ${t.ticket_id} here; the rest (${fmtMins(Number(v.est_hours) * 60)}) ${back.length ? 'went back to Tasks to place' : 'moved to the next block'}.`;
    gpChanged(ws);
  }, 'Save and bump');
}

function gpDropTarget(node, onDrop) {
  node.addEventListener('dragover', (e) => { e.preventDefault(); node.classList.add('drop'); });
  node.addEventListener('dragleave', () => node.classList.remove('drop'));
  node.addEventListener('drop', (e) => { e.preventDefault(); e.stopPropagation(); node.classList.remove('drop'); const v = e.dataTransfer.getData('text/plain'); if (v) onDrop(v); });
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
  }, 'Save estimate', () => { if (gpFit(gpState(ws))) gpChanged(ws); });
}

// A task already checked off (or a progress piece): change how long it took, right from the game plan, before or
// after its session is closed out. Saves to its Log entry
function gpEditTaken(ws, l) {
  const partial = l.source === 'Partial';
  showDialog(`Time for ${l.ticket_id || l.log_id}`, [
    el('p', { class: 'form-sub' }, l.task),
    el('div', { class: 'field' }, el('span', { class: 'field-label' }, partial ? 'Time spent so far' : 'How long it took'), timeStepper('actual_hours', Number(l.actual_hours) || 0)),
    el('p', { class: 'field-hint' }, l.session_id ? `Saved to its Log entry in ${l.session_id}` : 'Saved to its Log entry; the session close-out picks it up from there'),
  ], async (v) => {
    await post('session', { action: 'log_edit', log_id: l.log_id, actual_hours: v.actual_hours });
    l.actual_hours = Number(v.actual_hours);
  }, 'Save time', () => { gpFit(gpState(ws)); gpRerender(ws); });
}

// Tasks checked off this week that aren't in a session yet, closest to the block's day first
function gpLooseTasks(ws, day) {
  const me = state.data.user.name;
  const gap = (l) => Math.abs(parseIso(logDay(l)) - parseIso(day));
  return state.data.log.filter((l) => l.completed_by === me && (l.source === 'Task' || l.source === 'Partial') && !l.session_id
    && logDay(l) >= ws && logDay(l) < addDays(ws, 7)).sort((a, b) => gap(a) - gap(b) || String(a.completed_at).localeCompare(String(b.completed_at)));
}

function gpEditBlock(ws, index) {
  const g = gpState(ws);
  const b = index === null ? { date: todayIso() >= ws ? todayIso() : ws, start: '10:00', end: '12:00', task_ids: '' } : g.blocks[index];
  const days = [...Array(7)].map((_, i) => addDays(ws, i));
  let logAfter = null;
  // A block that has ended can be logged as a session: tick the box, save, and the session close-out opens
  const sessionBox = el('div', { class: 'gp-session-box' });
  const drawSession = (form) => {
    const v = { date: form.elements.date.value, start: form.elements.start.value, end: form.elements.end.value };
    const past = v.date && v.end && gpPast(v);
    sessionBox.hidden = b.session_id || !past;
    if (sessionBox.childElementCount) return;
    sessionBox.replaceChildren(
      el('label', { class: 'switch' }, el('input', { type: 'checkbox', name: 's_log' }), 'Log this block as a session'),
      el('p', { class: 'field-hint' }, 'When you save, the session close-out opens with this block\'s tasks already picked, so you can add others, set times, notes and the timesheet line.'));
  };
  const form = showDialog(index === null ? 'Add a block' : 'Edit block', [
    field('Day', select('date', days.map((d) => [d, parseIso(d).toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric' })]), b.date)),
    el('div', { class: 'row' },
      field('Start', el('input', { name: 'start', type: 'time', step: 900, value: b.start, required: true })),
      field('End', el('input', { name: 'end', type: 'time', step: 900, value: b.end, required: true }))),
    field('Focus', el('textarea', { name: 'focus', rows: 2, placeholder: gpAutoFocus(b) }, b.focusCustom ? b.focus : ''),
      'Shows on the calendar block. Leave blank to list its tasks'),
    !gpIds(b).length && !b.session_id ? el('label', { class: 'switch' }, el('input', { type: 'checkbox', name: 's_study', checked: gpBlockEdu(b) || null }),
      `${STUDY_LABEL} block: education only, kept apart from work`) : null,
    sessionBox,
    index !== null ? el('button', { type: 'button', class: 'link danger', onclick: () => {
      // Removing a block moves its tasks into the next blocks
      const ids = gpIds(b);
      g.blocks.splice(index, 1);
      const back = gpReflow(ws, ids, gpKey(b));
      g.msg = ids.length ? `Block removed. Its tasks moved into the next blocks${back.length ? `; ${back.join(', ')} went back to Tasks to place` : ''}.` : 'Block removed.';
      $('dialog').close();
      gpChanged(ws);
    } }, 'Remove this block') : null,
  ], async (v) => {
    if (gpMin(v.end) <= gpMin(v.start)) throw new Error('End has to be after start');
    const nb = { ...b, date: v.date, start: v.start, end: v.end, focus: v.focus.trim(), focusCustom: !!v.focus.trim() };
    // An empty study block is marked by its name: "Study", or "Study: <your focus>"
    if (!gpIds(nb).length && !nb.session_id) {
      const bare = nb.focus.replace(/^study\b:?\s*/i, '');
      nb.focus = v.s_study ? (bare ? `${STUDY_LABEL}: ${bare}` : STUDY_LABEL) : bare;
      nb.focusCustom = !!nb.focus;
    }
    logAfter = gpPast(nb) && !!v.s_log && !nb.session_id ? nb : null;
    if (index === null) { nb.status = nb.status || 'planned'; g.blocks.push(nb); } else g.blocks[index] = nb;
    if (logAfter) logAfter = nb;
    gpChanged(ws);
  }, index === null ? 'Add block' : 'Save block', () => { if (logAfter) gpCloseOutBlock(ws, logAfter); });
  if (form) {
    drawSession(form);
    ['date', 'start', 'end'].forEach((n) => form.elements[n].addEventListener('change', () => drawSession(form)));
  }
}

// Opens the session close-out for a block that already happened. Tasks done (or progress logged) in the block
// come pre-picked; anything else checked off that week without a session is offered, unpicked
function gpCloseOutBlock(ws, b) {
  // Picked: the block's own tasks, plus anything checked off that day during the block's hours.
  // Unpicked: the rest of that day's check-offs that aren't in a session yet (never other days)
  const sameDay = gpLooseTasks(ws, b.date).filter((l) => logDay(l) === b.date);
  const atMin = (l) => gpMin(stampOf(l.completed_at).slice(11) || '00:00');
  const during = sameDay.filter((l) => atMin(l) >= gpMin(b.start) && atMin(l) <= gpMin(b.end === '24:00' ? '23:59' : b.end));
  const inBlock = [...new Set([...gpIds(b).map((id) => gpPiece(id) || gpDoneLog(id, b)).filter(Boolean), ...during])];
  const study = gpBlockEdu(b);
  const others = sameDay.filter((l) => !inBlock.includes(l) && isEduLog(l) === study);
  const openTask = gpIds(b).map(gpTicket).find(Boolean);
  const project = (inBlock[0] || openTask || {}).project;
  // Your focus text becomes the recap and the timesheet line (with the client in front)
  const focus = b.focusCustom ? b.focus : '';
  const client = (projectOf(project) || {}).client || '';
  const line = focus && client && !focus.toUpperCase().startsWith(client.toUpperCase()) ? `${client} - ${focus}` : focus;
  openEndSession({ session_id: '', date: b.date, start: b.start, end: b.end === '24:00' ? '23:59' : b.end, status: 'Done', break_minutes: 0,
    recap: focus, timesheet_line: line }, false,
  { entries: [...inBlock, ...others], optional: others.map((l) => l.log_id), block: b, project, kind: study ? 'study' : 'work' });
}
// Planned blocks on a day that aren't locked to a session yet (for linking a timer session to the plan)
function gpOpenBlocksOn(date) {
  const g = (state.gp || {})[mondayOf(date)];
  return g && g.loaded ? g.blocks.filter((b) => b.date === date && !b.session_id) : null;
}
// A saved session takes over its plan block (real times, Done, link to the Log), or becomes a new block
function gpAttachSession(date, block, sess) {
  const ws = mondayOf(date);
  const g = (state.gp || {})[ws];
  if (!g || !g.loaded || !sess || !sess.session_id || g.blocks.some((x) => x.session_id === sess.session_id)) return;
  const lockIn = { date, start: String(sess.start).slice(0, 5), end: String(sess.end).slice(0, 5), session_id: sess.session_id, status: 'done',
    focus: sess.timesheet_line || `Session ${sess.session_id}`, focusCustom: false };
  if (block && g.blocks.includes(block)) {
    const open = gpIds(block).filter((id) => gpTicket(id) && !gpDoneLog(id, block));
    Object.assign(block, lockIn, { task_ids: '' });
    gpReflow(ws, open, `${date} ${lockIn.start}`);
  } else {
    g.blocks.push({ ...lockIn, task_ids: '' });
  }
  const hadEdits = g.dirty;
  g.msg = `${sess.session_id} is locked into the plan.`;
  gpChanged(ws);
  if (!hadEdits) gpSave(ws, true);
}

const gpPayload = (g) => g.blocks.map((b) => ({ block_id: b.block_id || '', date: b.date, start: b.start, end: b.end,
  focus: gpFocus(b), task_ids: gpIds(b).join(', '), est_hours: String(gpBlockEst(b)), status: b.session_id ? 'done' : (b.status || 'planned'),
  session_id: b.session_id || '' }));

async function gpSave(ws, push) {
  const g = gpState(ws);
  g.msg = push ? 'Pushing to your calendar…' : 'Saving…'; gpRerender(ws);
  try {
    // Re-read the sheet first: any block it has locked to a session wins over this browser's copy
    const fresh = await gpCall('week', { week_start: ws });
    gpMergeLocked(ws, fresh.blocks || []);
    const out = await gpCall(push ? 'push' : 'save', { week_start: ws, blocks: gpPayload(g) });
    g.blocks = (out.blocks || []).filter((b) => b.status !== 'removed').map(gpFromServer);
    g.dirty = false;
    gpClearDraft(ws);
    g.msg = push ? `Saved. Calendar updated: ${out.created} added, ${out.updated} updated, ${out.removed} removed` : 'Saved';
  } catch (ex) { g.msg = ex.message; }
  gpRerender(ws);
}

// ---------- the panel ----------
function gamePlanPanel(ws) {
  const g = gpState(ws);
  let open = true;
  try { open = localStorage.getItem('pd_gp_open') !== 'no'; } catch (e) { /* ignore */ }
  if (!g.loaded && !g.loading && !g.msg) { g.loading = true; setTimeout(() => gpLoad(ws), 0); }
  const today = todayIso();
  const days = [...Array(7)].map((_, i) => addDays(ws, i));
  const wk = gpWeekTotals(ws);
  const planned = wk.total;
  const set = weekSettings(ws);
  const target = set.setUp && !set.noCap ? round2(set.capacity - set.frozen) : null;
  const eduTarget = set.setUp && !workOnly() ? set.education : 0;
  const placed = new Set(g.blocks.flatMap(gpIds));
  const lockedSessions = new Set(g.blocks.map((b) => b.session_id).filter(Boolean));
  const sessions = mySessions().filter((s) => s.date >= ws && s.date < addDays(ws, 7) && s.start && !lockedSessions.has(s.session_id));

  const overlaps = (b) => g.busy.some((x) => x.date === b.date && gpMin(x.start) < gpMin(b.end) && gpMin(x.end) > gpMin(b.start));
  const dayCol = (day) => {
    const items = [];
    g.busy.filter((x) => x.date === day).forEach((x) => items.push({ at: x.start, node: el(gpIsMeeting(x) ? 'button' : 'div', gpIsMeeting(x)
      ? { type: 'button', class: 'gp-meeting', title: 'Preview this meeting', onclick: () => gpMeetingPreview(x) } : { class: 'gp-busy' },
      `${clock(x.start)} to ${x.end === '24:00' ? 'midnight' : clock(x.end)}`, el('span', {}, gpIsMeeting(x) ? x.source.replace(/^Meeting: /, 'Meeting: ') : 'Busy')) }));
    // One-off check-offs outside any session show like meetings and sessions do
    gpLooseOn(ws, day).forEach((l) => {
      const [st, en, mins] = gpLooseSpan(l);
      if (workOnly() && isEduLog(l)) return;
      items.push({ at: st, node: el('a', { class: `gp-oneoff${isEduLog(l) ? ' edu' : ''}`, href: `#log/${l.log_id}`, title: l.what_was_done || 'Checked off outside a session' },
        `${clock(st)} to ${clock(en)}`, el('span', {}, `${isEduLog(l) ? `${STUDY_LABEL}: ` : 'Done: '}${[l.ticket_id, l.task].filter(Boolean).join(' ')}${mins ? `, ${fmtMins(mins)}` : ''}`)) });
    });
    sessions.filter((s) => s.date === day && !(workOnly() && isStudySession(s))).forEach((s) => items.push({ at: s.start, node: el('a', { class: `gp-session${isStudySession(s) ? ' edu' : ''}`, href: `#log/${s.session_id}` },
      `${isStudySession(s) ? `${STUDY_LABEL} session` : 'Session'} ${clock(s.start)}${s.end ? ` to ${clock(s.end)}` : ''}`, el('span', {}, s.hours ? `${s.hours} h ${isStudySession(s) ? 'studied' : 'worked'}` : s.status)) }));
    // Open time inside the day's windows: drop a block or a task here
    if (day >= today) {
      [gpMain(day), gpBumpWindow(day)].filter(Boolean).forEach((win) => gpFreeIn(day, win, g).forEach(([s, e]) => {
        const slot = el('div', { class: `gp-slot${g.sel ? ' armed' : ''}`, title: 'Drop a block or task here' },
          `Open ${clock(gpHM(s))} to ${clock(gpHM(e))}`,
          g.sel ? el('button', { type: 'button', class: 'link', onclick: () => gpDropOnSlot(ws, g.sel, day, s) }, `Put ${g.sel} here`) : null);
        gpDropTarget(slot, (v) => gpDropOnSlot(ws, v, day, s));
        items.push({ at: gpHM(s), node: slot });
      }));
    }
    g.blocks.forEach((b, i) => {
      if (b.date !== day || gpOrphan(b)) return;
      const edu = gpBlockEdu(b);
      if (edu && workOnly()) return;
      if (b.session_id) {
        const got = gpHours(b);
        const span = gpLen(b);
        items.push({ at: b.start, node: el('div', { class: `gp-block done${edu ? ' edu' : ''}` },
          el('span', { class: 'gp-time' }, `${clock(b.start)} to ${clock(b.end)}`, el('span', {}, `${edu ? `${STUDY_LABEL}, ` : 'Done, '}${fmtMins(got * 60)}`)),
          Math.abs(got - span) > 0.01 ? el('p', { class: 'gp-fit warn' }, `Logged ${fmtMins(got * 60)} in the Log, the session runs ${fmtMins(span * 60)} (break or uneven Log entries). Edit ${b.session_id} in the Log to line them up`) : null,
          el('p', { class: 'gp-fit' }, b.focus || ''),
          el('a', { class: 'link gp-here', href: `#log/${b.session_id}` }, `Open ${b.session_id} in the Log`)) });
        return;
      }
      const len = gpLen(b);
      const est = gpBlockEst(b);
      const over = est > len + 0.01;
      // Only flag hours outside the window on days that aren't marked Flexible
      const outside = !gpPast(b) && !gpInHours(b) && !(gpMain(b.date) || [])[3];
      const clash = gpClash(g, b);
      const card = el('div', { class: `gp-block${edu ? ' edu' : ''}${over ? ' over' : ''}${clash ? ' clash' : ''}${b.status === 'missed' ? ' missed' : ''}`, draggable: 'true' },
        el('button', { type: 'button', class: 'gp-time', title: 'Drag to an open slot to move it, or click to edit', onclick: () => gpEditBlock(ws, i) }, `${clock(b.start)} to ${clock(b.end)}`,
          el('span', {}, b.status === 'missed' ? 'no session' : `${fmtMins(len * 60)}`)),
        el('div', { class: 'gp-meter' }, el('div', { style: `width: ${Math.min(100, len ? (est / len) * 100 : 0)}%` })),
        el('p', { class: 'gp-fit' }, over ? `Tasks add up to ${fmtMins(est * 60)}, longer than this block` : `${fmtMins(est * 60)} of tasks planned`),
        clash ? el('p', { class: 'gp-fit warn' }, `${clash}. Heads up only; it still saves and locks in`) : null,
        outside ? el('p', { class: 'gp-fit warn' }, 'Extends outside your preferred working hours') : null,
        el('div', { class: 'gp-chips' }, gpIds(b).map((id) => {
          const piece = gpPiece(id);
          if (piece) {
            return el('div', { class: 'gp-chip done partial', title: piece.what_was_done || 'Progress logged' },
              el('span', { class: 'gp-chip-main' }, '◐ ', el('strong', {}, piece.ticket_id), ` ${piece.task}`, el('span', { class: 'gp-parent' }, ' (progress)')),
              el('button', { type: 'button', class: 'gp-est', title: 'Change the time spent', onclick: () => gpEditTaken(ws, piece) }, fmtMins((Number(piece.actual_hours) || 0) * 60)));
          }
          if (/^L-/.test(id)) return null;
          const l = gpDoneLog(id, b);
          const t = gpTicket(id);
          if (t && !l) return gpChip(ws, t, i);
          return l ? el('div', { class: 'gp-chip done', title: l.what_was_done || 'Checked off' },
            el('span', { class: 'gp-chip-main' }, '✓ ', el('strong', {}, id), ` ${l.task}`),
            el('button', { type: 'button', class: 'gp-est', title: 'Change how long it took', onclick: () => gpEditTaken(ws, l) }, fmtMins((Number(l.actual_hours) || 0) * 60))) : null;
        }).filter(Boolean)),
        g.sel && !gpIds(b).includes(g.sel) ? el('button', { type: 'button', class: 'link gp-here', onclick: () => gpMove(ws, g.sel, i) }, `Move ${g.sel} here`) : null,
        // Bump works on any block this week that isn't a session yet, missed ones from earlier days included
        addDays(ws, 6) >= today ? el('button', { type: 'button', class: 'link gp-bump', title: 'Move this block\'s work later in the week', onclick: () => gpBump(ws, i) }, 'Bump it') : null);
      card.addEventListener('dragstart', (e) => { e.dataTransfer.setData('text/plain', `block:${i}`); e.dataTransfer.effectAllowed = 'move'; });
      gpDropTarget(card, (v) => { if (!v.startsWith('block:')) gpMove(ws, v, i); });
      items.push({ at: b.start, node: card });
    });
    items.sort((a, b) => String(a.at).localeCompare(String(b.at)));
    const dayPlanned = gpDayScheduled(ws, day);
    return el('div', { class: `gp-day${day === today ? ' today' : ''}${day < today ? ' past' : ''}` },
      el('div', { class: 'gp-day-head' }, el('strong', {}, parseIso(day).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })),
        el('span', {}, dayPlanned ? `${dayPlanned} h` : !gpMain(day) ? 'Off' : '')),
      ...items.map((x) => x.node));
  };

  // Tasks not in any block: the next 5 by priority, or all of them. Split in two (s62): non-work (education) sits on
  // top in its own list to drop in by hand, since Generate plans work only; work tasks below
  // Continued tasks (progress logged, not finished) sit at the top
  const loose = gpCandidates().filter((t) => !placed.has(t.ticket_id) && !eduHidden(t) && !gpWaitingUnplaced(t, placed))
    .sort((a, b) => (gpContinued(a) ? 0 : 1) - (gpContinued(b) ? 0 : 1) || gpRank(a, b));
  const trayList = (kind, label, list, hint) => {
    const all = g.trayAll && g.trayAll[kind];
    const shown = all ? list : list.slice(0, GP_TRAY_TOP);
    return el('div', { class: `gp-tray-group ${kind}` },
      el('div', { class: 'projects-head' }, el('strong', {}, !list.length ? label : all ? `${label} (${list.length})` : `${label} (${shown.length} of ${list.length})`),
        list.length > GP_TRAY_TOP ? el('button', { type: 'button', class: 'link', onclick: () => { g.trayAll = { ...(g.trayAll || {}), [kind]: !all }; gpRerender(ws); } }, all ? 'Show the next 5' : 'Show all') : null),
      hint ? el('p', { class: 'field-hint' }, hint) : null,
      shown.length ? el('div', { class: 'gp-chips' }, shown.map((t) => gpChip(ws, t, null))) : el('p', { class: 'field-hint' }, 'Nothing waiting'));
  };
  const looseEdu = loose.filter(isEduTicket);
  const looseWork = loose.filter((t) => !isEduTicket(t));
  const tray = el('div', { class: 'gp-tray' },
    el('p', { class: 'field-hint' }, 'Drag a task onto a block or an open slot, or tap it and then tap where it goes. Drag a block onto an open slot to move it. Tap a task\'s time to change its estimate'),
    !workOnly() && looseEdu.length ? trayList('nonwork', 'Next up, non-work', looseEdu, 'Generate plans work only. Drop these into open time yourself; each one makes its own block') : null,
    trayList('work', 'Next up, work', looseWork, ''));
  gpDropTarget(tray, (v) => { if (!v.startsWith('block:')) gpMove(ws, v, null); });

  // The summary at a glance (s61): what's logged against each target. Work only shows work alone; everything adds
  // education and the total. What's still planned shows only in the full view
  const ofWork = target !== null ? `${target} h work` : 'work';
  const ahead = round2(planned - wk.workLogged);
  const showEduSum = !workOnly() && (eduTarget || wk.edu);
  const gpSummary = (workOnly()
    ? `${wk.workLogged} h logged of ${ofWork}`
    : [`${wk.workLogged} h logged of ${ofWork}${ahead > 0 ? ` (${ahead} h planned)` : ''}`,
      showEduSum ? `${wk.eduLogged} of ${eduTarget} h education logged${wk.eduPlanned ? ` (${wk.eduPlanned} h planned)` : ''}` : '',
      showEduSum ? `${round2(wk.workLogged + wk.eduLogged)} h logged in all` : ''].filter(Boolean).join(', '))
    + (g.dirty ? ', not saved yet' : '');
  // Green when it matches the target, rose when over: Work only goes by what's logged, the full view by the whole plan
  const sumVal = workOnly() ? wk.workLogged : planned;
  const pastWeek = addDays(ws, 6) < today;
  const box = el('details', { class: 'panel gp-panel', id: 'game-plan', open: open || null },
    el('summary', { class: 'projects-head' }, el('h3', {}, 'Game plan'),
      el('span', { class: `gp-total${target !== null && Math.abs(sumVal - target) < 0.01 ? ' met' : target !== null && sumVal > target ? ' over' : ''}` }, gpSummary)),
    el('div', { class: 'card-actions gp-actions' },
      !pastWeek ? el('button', { type: 'button', class: 'top-btn solid', disabled: g.loading || null, onclick: () => {
        if (g.blocks.some((b) => b.date >= today && !b.session_id) && !window.confirm('Replace every block that hasn\'t started yet with a fresh plan? Past blocks, the one you\'re in and finished sessions stay as they are.')) return;
        gpGenerate(ws);
      } }, g.blocks.length ? 'Regenerate game plan' : 'Generate game plan') : null,
      el('button', { type: 'button', class: 'top-btn', disabled: g.loading || null, onclick: () => gpLoad(ws, true) }, 'Refresh busy times'),
      el('button', { type: 'button', class: 'top-btn', onclick: () => gpEditBlock(ws, null) }, 'Add a block'),
      // One button: saves the plan to the sheet and updates the calendar in the same step
      el('button', { type: 'button', class: 'top-btn solid', disabled: !g.blocks.length || null, title: 'Saves the plan and updates your calendar',
        onclick: () => gpSave(ws, true) }, g.dirty ? 'Save and push' : 'Push to calendar')),
    g.msg ? el('p', { class: 'field-hint gp-msg' }, g.msg) : null,
    (g.warnings || []).length ? el('p', { class: 'form-warn' }, g.warnings.join('. ')) : null,
    el('div', { class: 'gp-week' }, days.map(dayCol)),
    tray);
  box.addEventListener('toggle', () => { try { localStorage.setItem('pd_gp_open', box.open ? 'yes' : 'no'); } catch (e) { /* ignore */ } });
  return box;
}

// Meeting preview: the calendar's title and time, plus its Log entry once the calendar bridge has logged it
// (description, findings and outcome, project or client, time type), with Edit entry and Open in the Log
function gpMeetingPreview(x) {
  const title = String(x.source || '').replace(/^Meeting:\s*/, '');
  const norm = (v) => String(v || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const logged = gpLogMeetings(x.date).find((l) => norm(l.task) === norm(title))
    || gpLogMeetings(x.date).find((l) => stampOf(l.completed_at).slice(11, 16) === String(x.start).slice(0, 5));
  const findings = logged ? String(logged.what_changed || '').split(/\n+/).map((v) => v.replace(/^[•\-*]\s*/, '').trim()).filter(Boolean) : [];
  const dlg = $('dialog');
  dlg.replaceChildren(el('div', { class: 'form meeting-preview' },
    el('h2', {}, title || 'Meeting'),
    el('p', { class: 'form-sub' }, `${shortDate(x.date)}, ${clock(x.start)} to ${x.end === '24:00' ? 'midnight' : clock(x.end)}`),
    logged ? el('div', { class: 'meeting-facts' },
      el('p', {}, el('strong', {}, 'Logged as '), `${projectName(logged.project)} · ${typeOf(logged)} · ${fmtMins((Number(logged.actual_hours) || 0) * 60)}`),
      logged.what_was_done ? el('p', {}, el('strong', {}, 'Description '), logged.what_was_done) : null,
      findings.length ? el('div', {}, el('strong', {}, 'Meeting findings and outcome'), el('ul', { class: 'client-list' }, findings.map((f) => el('li', {}, f))))
        : el('p', { class: 'field-hint' }, 'No findings yet. Add them with Edit entry.'))
      : el('p', { class: 'field-hint' }, x.date > todayIso() || (x.date === todayIso() && gpMin(x.end) > gpExactNow())
        ? 'Upcoming. The calendar bridge logs it within an hour after it ends.' : 'Not in the Log yet. The calendar bridge checks hourly.'),
    el('div', { class: 'form-actions' },
      el('button', { type: 'button', class: 'secondary', onclick: () => dlg.close() }, 'Close'),
      logged ? el('a', { class: 'secondary btn-link', href: `#log/${logged.log_id}`, onclick: () => dlg.close() }, 'Open in the Log') : null,
      logged ? el('button', { type: 'button', class: 'primary', onclick: () => { dlg.close(); openLogEdit(logged); } }, 'Edit entry') : null)));
  dlg.showModal();
}

// ---------- month view ----------
// A month at a glance: days already passed are grayed with what was logged (click for the day's sessions and
// entries), days ahead show your scheduled blocks (teal, study in peach), busy times on hover, days you're off,
// weeks with time off, and projects with start and end dates as a hazy band from kickoff to wrap-up. Pick more
// people to overlay their logged hours, time off and projects (scheduled blocks and busy times are your own)
const MONTH_COLORS = ['#4cc3e0', '#e8b75a', '#b48ef0', '#4fc3a1', '#f0788a', '#7aa2f7', '#f2a68a', '#c3e04c'];
const PERSON_COLORS = ['#4cc3e0', '#e8b75a', '#b48ef0', '#4fc3a1'];
const monthState = { ym: '', people: null, cache: {}, day: '', workload: (() => { try { return localStorage.getItem('wl-month') === '1'; } catch (e) { return false; } })() };
function openMonth() {
  const today = todayIso();
  if (!monthState.ym) monthState.ym = today.slice(0, 7);
  if (!monthState.people) monthState.people = [state.data.user.name];
  monthState.day = '';
  const dlg = $('dialog');
  dlg.classList.add('wide', 'xwide');
  dlg.replaceChildren(el('div', { class: 'month-view', id: 'month-view' }));
  dlg.showModal();
  drawMonth();
}
async function monthLoadWeeks(weeks) {
  const need = weeks.filter((ws) => ws >= mondayOf(todayIso()) && !monthState.cache[ws] && !((state.gp || {})[ws] || {}).loaded);
  if (!need.length) return;
  need.forEach((ws) => { monthState.cache[ws] = { loading: true, busy: [], blocks: [] }; });
  await Promise.all(need.map(async (ws) => {
    try {
      const out = await gpCall('week', { week_start: ws });
      monthState.cache[ws] = { busy: out.busy || [], blocks: (out.blocks || []).filter((b) => b.status !== 'removed').map(gpFromServer) };
    } catch (e) { monthState.cache[ws] = { busy: [], blocks: [], error: e.message }; }
  }));
  if ($('month-view')) drawMonth();
}
function monthWeekData(ws) {
  const g = (state.gp || {})[ws];
  if (g && g.loaded) return { busy: g.busy || [], blocks: g.blocks || [] };
  return monthState.cache[ws] || { busy: [], blocks: [] };
}
function drawMonth() {
  const box = $('month-view');
  if (!box) return;
  const d = state.data;
  const today = todayIso();
  const [y, m] = monthState.ym.split('-').map(Number);
  const first = `${monthState.ym}-01`;
  const last = isoOf(new Date(y, m, 0));
  const gridStart = mondayOf(first);
  const gridEnd = addDays(mondayOf(last), 6);
  const weeks = [];
  for (let ws = gridStart; ws <= gridEnd; ws = addDays(ws, 7)) weeks.push(ws);
  monthLoadWeeks(weeks);
  const people = monthState.people;
  const pColor = (p) => PERSON_COLORS[Math.max(0, d.people.indexOf(p)) % PERSON_COLORS.length];
  // Projects with dates, for the people picked (owner or member), not canceled
  const dated = d.projects.filter((p) => toIso(p.start_date) && !['Canceled'].includes(p.status)
    && people.some((who) => split(p.owner).includes(who) || split(p.members).includes(who)));
  const pc = (p) => (typeof projColor === 'function' ? projColor(p) : MONTH_COLORS[dated.indexOf(p) % MONTH_COLORS.length]);
  const projOn = (day) => dated.filter((p) => toIso(p.start_date) <= day && (!toIso(p.end_date) ? toIso(p.start_date) === day : day <= toIso(p.end_date)));
  const logsOn = (who, day) => d.log.filter((l) => l.completed_by === who && logDay(l) === day && l.source !== 'Removed');
  const offOf = (who, ws) => { const hp = hoursPlan(who); const x = hp && (hp.raw.time_off || {})[ws]; return x && Number(x.hours) > 0 ? x : null; };
  const mine = state.data.user.name;
  const showMine = people.includes(mine);
  const cell = (day) => {
    const inMonth = day.slice(0, 7) === monthState.ym;
    const past = day < today;
    const wd = monthWeekData(mondayOf(day));
    const blocks = showMine ? wd.blocks.filter((b) => b.date === day) : [];
    const busy = showMine ? wd.busy.filter((b) => b.date === day) : [];
    const sched = round2(blocks.filter((b) => !b.session_id && !gpBlockEdu(b)).reduce((t, b) => t + gpLen(b), 0));
    const study = round2(blocks.filter((b) => !b.session_id && gpBlockEdu(b)).reduce((t, b) => t + gpLen(b), 0));
    const off = !past && showMine && !gpMain(day) && !gpBumpWindow(day);
    const projs = projOn(day);
    const logged = people.map((who) => [who, round2(logsOn(who, day).reduce((t, l) => t + (Number(l.actual_hours) || 0), 0))]).filter(([, h]) => h > 0);
    const busyTip = busy.map((b) => `Busy ${clock(b.start)} to ${clock(b.end)}${b.source ? ` (${String(b.source).replace(/^Meeting: /, '')})` : ''}`).join('\n');
    return el('button', { type: 'button', class: `month-day${inMonth ? '' : ' other'}${past ? ' past' : ''}${day === today ? ' today' : ''}${monthState.day === day ? ' picked' : ''}`,
      title: busyTip || null, onclick: () => { monthState.day = monthState.day === day ? '' : day; drawMonth(); } },
      el('span', { class: 'month-num' }, String(Number(day.slice(8)))),
      projs.length ? el('span', { class: 'month-bands' }, projs.slice(0, 4).map((p) => el('span', { class: 'month-band', style: `background: ${pc(p)}`,
        title: `${p.display_name}: ${shortDate(toIso(p.start_date))}${toIso(p.end_date) ? ` to ${shortDate(toIso(p.end_date))}` : ''}` }))) : null,
      ...projs.filter((p) => toIso(p.start_date) === day).map((p) => el('span', { class: 'month-chip kick', style: `color: ${pc(p)}` }, `▶ ${p.project}`)),
      ...projs.filter((p) => toIso(p.end_date) === day).map((p) => el('span', { class: 'month-chip kick', style: `color: ${pc(p)}` }, `■ ${p.project} ends`)),
      ...logged.map(([who, h]) => el('span', { class: 'month-chip logged', style: `border-color: ${pColor(who)}` }, `${people.length > 1 ? `${who.slice(0, 1)} ` : ''}${fmtMins(h * 60)}`)),
      !past && sched ? el('span', { class: 'month-chip sched' }, `Scheduled ${fmtMins(sched * 60)}`) : null,
      !past && study ? el('span', { class: 'month-chip study' }, `${STUDY_LABEL} ${fmtMins(study * 60)}`) : null,
      !past && busy.length ? el('span', { class: 'month-chip busy' }, `Busy ${busy.length > 1 ? `×${busy.length}` : clock(busy[0].start)}`) : null,
      off ? el('span', { class: 'month-chip off' }, 'Off') : null);
  };
  const detail = () => {
    const day = monthState.day;
    if (!day) return el('p', { class: 'field-hint' }, 'Pick a day to see what was logged or what\'s scheduled. Hover a day for its busy times');
    const wd = monthWeekData(mondayOf(day));
    const go = (hash) => el('a', { href: hash, onclick: () => $('dialog').close() }, 'Open');
    const rows = [];
    for (const who of people) {
      const sess = sessionsOf(who).filter((s) => s.date === day);
      sess.forEach((s) => rows.push(el('li', {}, el('strong', {}, `${people.length > 1 ? `${who}: ` : ''}${isStudySession(s) ? `${STUDY_LABEL} session` : 'Session'} ${clock(s.start)}${s.end ? ` to ${clock(s.end)}` : ''}`), ` ${s.hours ? `${s.hours} h` : ''} ${s.timesheet_line || ''} `, go(`#log/${s.session_id}`))));
      logsOn(who, day).filter((l) => !l.session_id).forEach((l) => rows.push(el('li', {}, el('strong', {}, `${people.length > 1 ? `${who}: ` : ''}${l.source === 'Calendar' ? 'Meeting' : isEduLog(l) ? STUDY_LABEL : 'Task'}`), ` ${[l.ticket_id, l.task].filter(Boolean).join(' ')}, ${fmtMins((Number(l.actual_hours) || 0) * 60)} `, go(`#log/${l.log_id}`))));
    }
    if (people.includes(mine)) {
      wd.blocks.filter((b) => b.date === day && !b.session_id).forEach((b) => rows.push(el('li', {}, el('strong', {}, `${gpBlockEdu(b) ? STUDY_LABEL : 'Scheduled'} ${clock(b.start)} to ${clock(b.end)}`), ` ${b.focus || gpAutoFocus(b)}`)));
      wd.busy.filter((b) => b.date === day).forEach((b) => rows.push(el('li', { class: 'muted' }, el('strong', {}, `Busy ${clock(b.start)} to ${clock(b.end)}`), b.source ? ` ${b.source}` : '')));
    }
    projOn(day).forEach((p) => rows.push(el('li', {}, el('strong', { style: `color: ${pc(p)}` }, p.display_name), ` ${shortDate(toIso(p.start_date))}${toIso(p.end_date) ? ` to ${shortDate(toIso(p.end_date))}` : ''}`)));
    for (const who of people) { const off = offOf(who, mondayOf(day)); if (off) rows.push(el('li', {}, el('strong', {}, `${who}: time off this week`), ` ${off.hours} h${off.paid ? ', paid' : ''}${off.note ? `, ${off.note}` : ''}`)); }
    return el('div', { class: 'month-detail' }, el('h3', {}, parseIso(day).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })),
      rows.length ? el('ul', {}, rows) : el('p', { class: 'field-hint' }, day < today ? 'Nothing logged' : 'Nothing scheduled yet'));
  };
  const loading = weeks.some((ws) => (monthState.cache[ws] || {}).loading);
  const label = parseIso(first).toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  const shift = (n) => { const dt = new Date(y, m - 1 + n, 1); monthState.ym = isoOf(dt).slice(0, 7); monthState.day = ''; drawMonth(); };
  box.replaceChildren(...[
    el('div', { class: 'month-head' },
      el('button', { type: 'button', class: 'secondary nav-btn', 'aria-label': 'Previous month', onclick: () => shift(-1) }, '‹'),
      el('h2', {}, label),
      el('button', { type: 'button', class: 'secondary nav-btn', 'aria-label': 'Next month', onclick: () => shift(1) }, '›'),
      monthState.ym !== today.slice(0, 7) ? el('button', { type: 'button', class: 'link', onclick: () => { monthState.ym = today.slice(0, 7); drawMonth(); } }, 'This month') : null,
      loading ? el('span', { class: 'field-hint' }, 'Loading your plan…') : null,
      typeof workloadMonthRow === 'function' ? el('label', { class: 'switch' }, el('input', { type: 'checkbox', checked: monthState.workload || null,
        onchange: (e) => { monthState.workload = e.target.checked; try { localStorage.setItem('wl-month', e.target.checked ? '1' : '0'); } catch (x) { /* storage off */ } drawMonth(); } }), 'Workload') : null,
      el('span', { class: 'month-people' }, d.people.map((p) => el('button', { type: 'button', class: 'chip', 'aria-pressed': String(people.includes(p)),
        style: people.includes(p) ? `border-color: ${pColor(p)}` : null,
        onclick: () => { monthState.people = people.includes(p) ? (people.length > 1 ? people.filter((x) => x !== p) : people) : [...people, p]; drawMonth(); } }, p)))),
    el('div', { class: 'month-grid' },
      ...['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((n) => el('span', { class: 'month-dow' }, n)),
      ...weeks.flatMap((ws) => [...[...Array(7)].map((_, i) => cell(addDays(ws, i))),
        monthState.workload && typeof workloadMonthRow === 'function' ? workloadMonthRow(ws, people) : null].filter(Boolean))),
    // Weeks with time off, for each person picked
    (() => {
      const offs = weeks.flatMap((ws) => people.map((who) => [who, ws, offOf(who, ws)]).filter(([, , x]) => x));
      return offs.length ? el('p', { class: 'field-hint' }, `Time off: ${offs.map(([who, ws, x]) => `${people.length > 1 ? `${who} ` : ''}week of ${shortDate(ws)} (${x.hours} h${x.note ? `, ${x.note}` : ''})`).join('; ')}`) : null;
    })(),
    dated.length ? el('div', { class: 'legend' }, dated.map((p) => el('span', { class: 'legend-item static month-legend' }, el('span', { class: 'month-swatch', style: `background: ${pc(p)}` }), p.display_name))) : null,
    people.length > 1 ? el('p', { class: 'field-hint' }, `Scheduled blocks and busy times are ${mine}'s; everyone picked shows their logged hours, time off and projects`) : null,
    detail()].filter(Boolean));
}
