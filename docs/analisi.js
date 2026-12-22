import { collection, getDocs } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";
import { SKILLS } from "./shared.js";

/* Analisi dei voti alle skill, solo lettura.
   Tutti i calcoli avvengono nel browser: niente viene salvato e l'app non cambia. */

const MIN_OTHERS = 3;                     // altri voti necessari per giudicare un outlier
const THRESHOLDS = [1, 1.5, 2];
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const dec = (x, d = 2) => x == null || isNaN(x) ? "–" : x.toFixed(d).replace(".", ",");
const sgn = (x, d = 1) => (x > 0 ? "+" : x < 0 ? "−" : "±") + dec(Math.abs(x), d);
const mean = a => a.length ? a.reduce((s, x) => s + x, 0) / a.length : null;

export const A = { data: null, skill: "bat", off: new Set(), thr: 1.5, busy: false, err: "" };

export async function loadAnalysis(db, rerender) {
  A.busy = true; A.err = ""; rerender();
  try {
    const [p, u, v] = await Promise.all([getDocs(collection(db, "players")), getDocs(collection(db, "users")), getDocs(collection(db, "votes"))]);
    const players = p.docs.map(d => ({ id: d.id, name: d.data().name || "?" })).sort((a, b) => a.name.localeCompare(b.name, "it"));
    const pids = new Set(players.map(x => x.id));
    const uname = new Map(u.docs.map(d => [d.id, d.data().name || d.data().email || d.id]));
    const voters = v.docs.map(d => ({ uid: d.id, name: uname.get(d.id) || "Utente rimosso", ratings: d.data().ratings || {} }))
      .filter(x => Object.keys(x.ratings).some(pid => pids.has(pid)))
      .sort((a, b) => a.name.localeCompare(b.name, "it"));
    // sigle compatte e univoche
    const used = new Map();
    voters.forEach(x => {
      const w = x.name.replace(/@.*/, "").split(/[\s._-]+/).filter(Boolean);
      let base = ((w[0]?.[0] || "?") + (w[1]?.[0] || w[0]?.[1] || "")).toUpperCase();
      const n = (used.get(base) || 0) + 1; used.set(base, n);
      x.tag = n > 1 ? base + n : base;
    });
    A.data = { players, voters };
  } catch (e) { A.err = "Lettura dei voti non riuscita: " + (e.code || e.message); }
  A.busy = false; rerender();
}

/* ---------- Calcoli ---------- */
const key = (uid, pid, sk) => `${uid}|${pid}|${sk}`;
function votesFor(pid, sk) {
  const out = [];
  for (const vt of A.data.voters) {
    const x = Number(vt.ratings[pid]?.[sk]);
    if (x >= 1 && x <= 5) out.push({ uid: vt.uid, tag: vt.tag, name: vt.name, v: x, k: key(vt.uid, pid, sk) });
  }
  return out;
}
function stats(list) {
  const xs = list.map(x => x.v), m = mean(xs);
  if (m == null) return { n: 0, mean: null, var: null };
  const vr = xs.length > 1 ? xs.reduce((s, x) => s + (x - m) ** 2, 0) / xs.length : null;
  return { n: xs.length, mean: m, var: vr };
}
// scarto di ogni voto rispetto alla media degli ALTRI voti del gruppo indicato
function deviations(all, pool) {
  return all.map(x => {
    const others = pool.filter(y => y.uid !== x.uid);
    const d = others.length >= MIN_OTHERS ? x.v - mean(others.map(y => y.v)) : null;
    return { ...x, d, out: d != null && Math.abs(d) >= A.thr - 1e-9 };
  });
}
function skillRows(sk) {
  return A.data.players.map(p => {
    const all = votesFor(p.id, sk);
    const active = all.filter(x => !A.off.has(x.k));
    const pills = deviations(all, active).map(x => ({ ...x, off: A.off.has(x.k) }));
    const auto = deviations(all, all);                    // automatica: indipendente dai voti spenti a mano
    return {
      p, pills, cur: stats(active), base: stats(all),
      auto: stats(auto.filter(x => !x.out)), autoOut: auto.filter(x => x.out).length
    };
  });
}
function positions(rows, val) {
  const pos = new Map();
  const sorted = rows.filter(r => val(r) != null).sort((a, b) => val(b) - val(a));
  let prev = null, rank = 0;
  sorted.forEach((r, i) => { const v = Math.round(val(r) * 100); if (v !== prev) { rank = i + 1; prev = v; } pos.set(r.p.id, rank); });
  return pos;
}
function generalRows() {
  const per = SKILLS.map(s => ({ k: s.k, rows: new Map(skillRows(s.k).map(r => [r.p.id, r])) }));
  const avgOf = (pid, f) => mean(per.map(s => f(s.rows.get(pid))).filter(x => x != null));
  return A.data.players.map(p => ({
    p,
    cur: { mean: avgOf(p.id, r => r.cur.mean) }, base: { mean: avgOf(p.id, r => r.base.mean) }, auto: { mean: avgOf(p.id, r => r.auto.mean) },
    bySkill: per.map(s => s.rows.get(p.id).cur.mean),
    n: per.reduce((s, x) => s + x.rows.get(p.id).cur.n, 0)
  }));
}
function voterProfiles() {
  const prof = new Map(A.data.voters.map(v => [v.uid, { v, n: 0, judged: 0, out: 0, ds: [] }]));
  for (const s of SKILLS) for (const p of A.data.players) {
    const all = votesFor(p.id, s.k);
    for (const x of deviations(all, all)) {
      const r = prof.get(x.uid); r.n++;
      if (x.d != null) { r.judged++; r.ds.push(x.d); if (x.out) r.out++; }
    }
  }
  return [...prof.values()].map(r => ({ ...r, bias: mean(r.ds) }))
    .sort((a, b) => (b.out - a.out) || (Math.abs(b.bias ?? 0) - Math.abs(a.bias ?? 0)));
}

/* ---------- Vista ---------- */
const delta = (base, cur) => {
  if (base == null || cur == null || base === cur) return "";
  const d = base - cur;
  return `<span class="dl ${d > 0 ? "up" : "down"}" title="rispetto a tutti i voti">${d > 0 ? "↑" : "↓"}${Math.abs(d)}</span>`;
};

export function analysisHTML() {
  if (A.err) return `<div class="empty">${esc(A.err)}</div>`;
  if (!A.data) return `<div class="empty">${A.busy ? "Lettura dei voti…" : "Nessun dato."}</div>`;
  if (!A.data.voters.length) return `<div class="empty">Nessuno ha ancora votato.</div>`;
  const gen = A.skill === "gen";
  const skillName = gen ? "Generale" : SKILLS.find(s => s.k === A.skill).l;
  let h = `
  <div class="an-controls">
    <div class="seg wrapseg" role="group" aria-label="Skill">
      ${SKILLS.map(s => `<button data-skill="${s.k}" aria-pressed="${A.skill === s.k}">${esc(s.l)}</button>`).join("")}
      <button data-skill="gen" aria-pressed="${gen}">Generale</button>
    </div>
    <div class="an-row">
      <span class="meta">Outlier da</span>
      <div class="seg" role="group" aria-label="Soglia outlier">
        ${THRESHOLDS.map(t => `<button data-thr="${t}" aria-pressed="${A.thr === t}">${dec(t, t % 1 ? 1 : 0)} ★</button>`).join("")}
      </div>
      ${gen ? "" : `<button class="btn sm" id="an-offout">Spegni gli outlier di ${esc(skillName)}</button>`}
      <button class="btn sm" id="an-reset" ${A.off.size ? "" : "disabled"}>Riaccendi tutti${A.off.size ? ` (${A.off.size})` : ""}</button>
      <button class="btn sm" id="an-reload" ${A.busy ? "disabled" : ""}>Aggiorna</button>
    </div>
  </div>
  <p class="note">Solo analisi: niente viene salvato e l'app non cambia. Lo <b>scarto</b> è il voto meno la media degli altri votanti; è un outlier se vale almeno ${dec(A.thr, 1)} stelle e ci sono almeno ${MIN_OTHERS} altri voti. ${gen ? "La media generale è la media delle 6 skill." : "Tocca un voto per spegnerlo o riaccenderlo."} <b>Auto</b> è la posizione con gli outlier scartati automaticamente (su tutti i voti, ignorando quelli spenti a mano).</p>`;

  if (gen) {
    const rows = generalRows();
    const pc = positions(rows, r => r.cur.mean), pb = positions(rows, r => r.base.mean), pa = positions(rows, r => r.auto.mean);
    rows.sort((a, b) => (pc.get(a.p.id) ?? 1e9) - (pc.get(b.p.id) ?? 1e9) || a.p.name.localeCompare(b.p.name, "it"));
    h += `<div class="an-list">` + rows.map(r => `
      <div class="an-item">
        <div class="an-head">
          <span class="an-pos num">${pc.get(r.p.id) ?? "–"}</span>
          <span class="an-name">${esc(r.p.name)} ${delta(pb.get(r.p.id), pc.get(r.p.id))}</span>
          <span class="an-mean num">${dec(r.cur.mean)}</span>
          <span class="an-auto num" title="media senza outlier ${dec(r.auto.mean)}">auto ${pa.get(r.p.id) ?? "–"}${delta(pc.get(r.p.id), pa.get(r.p.id))}</span>
        </div>
        <div class="an-sk meta num">${SKILLS.map((s, i) => `<span>${esc(s.l.split(" ")[0].slice(0, 3))} ${dec(r.bySkill[i], 1)}</span>`).join("")}</div>
      </div>`).join("") + `</div>`;
  } else {
    const rows = skillRows(A.skill);
    const pc = positions(rows, r => r.cur.mean), pb = positions(rows, r => r.base.mean), pa = positions(rows, r => r.auto.mean);
    rows.sort((a, b) => (pc.get(a.p.id) ?? 1e9) - (pc.get(b.p.id) ?? 1e9) || a.p.name.localeCompare(b.p.name, "it"));
    h += `<div class="an-list">` + rows.map(r => `
      <div class="an-item">
        <div class="an-head">
          <span class="an-pos num">${pc.get(r.p.id) ?? "–"}</span>
          <span class="an-name">${esc(r.p.name)} ${delta(pb.get(r.p.id), pc.get(r.p.id))}</span>
          <span class="an-mean num">${dec(r.cur.mean)}</span>
          <span class="an-auto num" title="media senza outlier ${dec(r.auto.mean)}${r.autoOut ? ` (${r.autoOut} scartati)` : ""}">auto ${pa.get(r.p.id) ?? "–"}${delta(pc.get(r.p.id), pa.get(r.p.id))}</span>
        </div>
        <div class="meta num">varianza ${dec(r.cur.var)} · dev. std ${r.cur.var == null ? "–" : "±" + dec(Math.sqrt(r.cur.var))} · ${r.cur.n} vot${r.cur.n === 1 ? "o" : "i"}${r.pills.length !== r.cur.n ? ` su ${r.pills.length}` : ""}</div>
        ${r.pills.length ? `<div class="pills">${r.pills.map(x => `<button class="pill${x.out ? (x.d < 0 ? " lo" : " hi") : ""}${x.off ? " off" : ""}" data-k="${esc(x.k)}" aria-pressed="${!x.off}" title="${esc(x.name)}: ${x.v} ★${x.d != null ? `, scarto ${sgn(x.d)}` : ""}${x.off ? " (spento)" : ""}"><b>${esc(x.tag)}</b> ${x.v}${x.out ? ` <small>${sgn(x.d)}</small>` : ""}</button>`).join("")}</div>` : ""}
      </div>`).join("") + `</div>`;
  }

  const prof = voterProfiles();
  h += `
  <div class="sec-head" style="margin-top:28px"><h2>Votanti</h2></div>
  <p class="note">Su tutte le skill: quanti voti hanno dato, quanti sono outlier con la soglia scelta e la tendenza media rispetto agli altri (positiva = generoso, negativa = severo), calcolata sui voti confrontabili.</p>
  <div class="an-voters">
    <div class="vh meta"><span>Sigla</span><span>Votante</span><span class="r">Voti</span><span class="r">Outlier</span><span class="r">Tendenza</span></div>
    ${prof.map(r => `<div class="vr"><b>${esc(r.v.tag)}</b><span class="vn">${esc(r.v.name)}</span><span class="r num">${r.n}</span><span class="r num ${r.out ? "badc" : ""}">${r.out}${r.judged ? ` <small class="meta">/${r.judged}</small>` : ""}</span><span class="r num ${r.bias == null ? "" : r.bias >= .5 ? "hi" : r.bias <= -.5 ? "lo" : ""}">${r.bias == null ? "–" : sgn(r.bias, 2)}${r.bias == null ? "" : Math.abs(r.bias) >= .5 ? (r.bias > 0 ? " generoso" : " severo") : ""}</span></div>`).join("")}
  </div>`;
  return h;
}

// gestisce i click della vista; restituisce true se il click era suo
export function analysisClick(t, db, rerender) {
  if (t.dataset.skill) { A.skill = t.dataset.skill; rerender(); return true; }
  if (t.dataset.thr) { A.thr = Number(t.dataset.thr); rerender(); return true; }
  if (t.dataset.k) { A.off.has(t.dataset.k) ? A.off.delete(t.dataset.k) : A.off.add(t.dataset.k); rerender(); return true; }
  if (t.id === "an-reset") { A.off.clear(); rerender(); return true; }
  if (t.id === "an-reload") { loadAnalysis(db, rerender); return true; }
  if (t.id === "an-offout") {
    for (const r of skillRows(A.skill)) for (const x of r.pills) if (x.out && !x.off) A.off.add(x.k);
    rerender(); return true;
  }
  return false;
}
