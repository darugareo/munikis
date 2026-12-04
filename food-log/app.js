"use strict";

// ===== 定数 =====
// foodlog.py の NUTRIENTS と同じ並び: [列名, 表示名, 単位, 小数桁]
const NUTRIENTS = [
  ["energy_kcal", "エネルギー", "kcal", 0],
  ["protein_g", "たんぱく質", "g", 1],
  ["fat_g", "脂質", "g", 1],
  ["carbs_g", "炭水化物", "g", 1],
  ["fiber_g", "食物繊維", "g", 1],
  ["salt_g", "食塩相当量", "g", 2],
  ["alcohol_g", "アルコール", "g", 1],
  ["vitamin_a_ug", "ビタミンA", "μg", 0],
  ["vitamin_d_ug", "ビタミンD", "μg", 1],
  ["vitamin_e_mg", "ビタミンE", "mg", 1],
  ["vitamin_k_ug", "ビタミンK", "μg", 0],
  ["vitamin_b1_mg", "ビタミンB1", "mg", 2],
  ["vitamin_b2_mg", "ビタミンB2", "mg", 2],
  ["niacin_eq_mg", "ナイアシン当量", "mg", 1],
  ["vitamin_b6_mg", "ビタミンB6", "mg", 2],
  ["vitamin_b12_ug", "ビタミンB12", "μg", 1],
  ["folate_ug", "葉酸", "μg", 0],
  ["pantothenic_mg", "パントテン酸", "mg", 2],
  ["biotin_ug", "ビオチン", "μg", 1],
  ["vitamin_c_mg", "ビタミンC", "mg", 0],
];
const MEALS = ["朝食", "昼食", "夕食", "間食"];
const MEAL_ICONS = { "朝食": "◐", "昼食": "◑", "夕食": "◒", "間食": "◍" };
const DEFAULT_KCAL_TARGET = 1941;  // 1日の摂取カロリー上限（初期値）
const DEFAULT_PROTEIN_MIN = 110;   // たんぱく質の下限 g（初期値）
const VEGETABLE_TARGET = 350;      // 野菜目標 g（健康日本21）
const VEG_GROUP_PREFIX = "06";     // 成分表の食品群コード 06 = 野菜類
const LS_KCAL = "foodlog.kcalTarget";
const LS_PROTEIN = "foodlog.proteinMin";
const WEEKDAYS = ["日", "月", "火", "水", "木", "金", "土"];

// ===== 状態 =====
let db = null;
let foods = new Map();       // food_id -> row (通常食品, 100gあたり)
let customFoods = new Map(); // food_id -> row (カスタム食品, 1サービングあたり)
let references = [];         // reference_values の行
let weightsCache = null;     // weights テーブルの行（遅延読み込み）
let currentDate = null;      // 日ビューの表示日 (Date, ローカル)
let monthCursor = null;      // 月ビューの表示月 {y, m}
let kcalTarget = DEFAULT_KCAL_TARGET;
let proteinMin = DEFAULT_PROTEIN_MIN;

// ===== ユーティリティ =====
const $ = (id) => document.getElementById(id);
const num = (v) => (v === null || v === undefined || v === "" ? 0 : Number(v) || 0);
const iso = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function loadSettings() {
  try {
    const k = Number(localStorage.getItem(LS_KCAL));
    const p = Number(localStorage.getItem(LS_PROTEIN));
    if (k > 0) kcalTarget = k;
    if (p > 0) proteinMin = p;
  } catch (e) { /* localStorage 不可の環境では初期値のまま */ }
}
function saveSettings() {
  try {
    localStorage.setItem(LS_KCAL, String(kcalTarget));
    localStorage.setItem(LS_PROTEIN, String(proteinMin));
  } catch (e) { /* 保存できなくても表示は続行 */ }
}

function query(sql, params = []) {
  const res = db.exec(sql, params);
  if (!res.length) return [];
  const { columns, values } = res[0];
  return values.map((row) => Object.fromEntries(row.map((v, i) => [columns[i], v])));
}

// ===== 集計ロジック（foodlog.py と同一） =====
// food_id の正規化: DB では通常食品の ID が数値 (例: 1088.0) で返るため、
// 成分表コードの形（5桁ゼロ埋め文字列）に揃えてから照合する。
// これをしないと通常食品が Map から引けず集計から漏れる。
function normId(v) {
  if (typeof v === "number") return String(Math.trunc(v)).padStart(5, "0");
  return String(v);
}
function foodOf(entry) {
  const id = normId(entry.food_id);
  return customFoods.get(id) || foods.get(id) || null;
}
function isCustom(entry) {
  return customFoods.has(normId(entry.food_id));
}
// 換算係数: 通常食品は grams/100、カスタム食品は grams 欄が「個数・杯数」なのでそのまま
function factor(entry) {
  return isCustom(entry) ? num(entry.grams) : num(entry.grams) / 100;
}

function entriesOfDay(dateStr) {
  return query(
    "SELECT * FROM entries WHERE substr(datetime, 1, 10) = ? ORDER BY datetime",
    [dateStr]
  );
}

function totalsOf(rows) {
  const tot = {};
  for (const [k] of NUTRIENTS) tot[k] = 0;
  for (const e of rows) {
    const food = foodOf(e);
    if (!food) continue;
    const f = factor(e);
    for (const [k] of NUTRIENTS) tot[k] += num(food[k]) * f;
  }
  return tot;
}

function vegetableOf(rows) {
  let total = 0;
  for (const e of rows) {
    if (isCustom(e)) total += num(customFoods.get(normId(e.food_id)).vegetable_g) * num(e.grams);
    else if (normId(e.food_id).startsWith(VEG_GROUP_PREFIX)) total += num(e.grams);
  }
  return total;
}

function dayData(dateStr) {
  const rows = entriesOfDay(dateStr);
  return { date: dateStr, rows, tot: totalsOf(rows), veg: vegetableOf(rows) };
}

// PFC のエネルギー比率 (0..1)。P=4, F=9, C=4 kcal/g で換算
function pfcRatios(tot) {
  const pk = tot.protein_g * 4, fk = tot.fat_g * 9, ck = tot.carbs_g * 4;
  const sum = pk + fk + ck;
  if (sum <= 0) return { p: 0, f: 0, c: 0 };
  return { p: pk / sum, f: fk / sum, c: ck / sum };
}

// ===== 栄養バランススコア（独自設計, 0〜100） =====
// 配点: 栄養素充足 40 / PFCバランス 20 / 野菜 15 / カロリー適量 15 / 過剰抑制 10
// 1) 栄養素充足 (40点): 食事摂取基準が at_least で foods にデータ列のある栄養素について
//    「min(実績/基準, 1)」の平均 × 40。取り過ぎは加点しない（過剰は 5) で別途減点）。
// 2) PFCバランス (20点): エネルギー比率の目標範囲 P 13〜20% / F 20〜30% / C 50〜65%
//    （食事摂取基準の目安）からの距離。各栄養素、範囲内なら満点、範囲外は
//    10ポイント離れるごとに線形に 0 へ減点し、3つの平均 × 20。
// 3) 野菜 (15点): min(野菜g / 350g, 1) × 15。
// 4) カロリー適量 (15点): 目標上限に対する比率 r = kcal / 目標。
//    r <= 1 なら、r >= 0.75 で満点、それ未満は比例減点（少なすぎも減点）。
//    r > 1 なら 40% 超過で 0 点になるよう線形減点。
// 5) 過剰抑制 (10点): 食塩 (5点) は 7.5g 以下で満点、15g で 0 点。
//    脂質 (5点) は基準上限 88g 以下で満点、150g で 0 点。
// 記録が無い日は null（スコアなし）。
function healthScore(tot, veg, hasEntries) {
  if (!hasEntries) return null;
  // 1) 栄養素充足
  const targets = references.filter(
    (r) => r.available_in_foods_csv && r.direction === "at_least" && r.key in tot && num(r.value_num) > 0
  );
  let suf = 0;
  if (targets.length) {
    suf = targets.reduce((s, r) => s + Math.min(tot[r.key] / num(r.value_num), 1), 0) / targets.length;
  }
  const p1 = suf * 40;
  // 2) PFCバランス
  const ratio = pfcRatios(tot);
  const ranges = [[ratio.p, 0.13, 0.20], [ratio.f, 0.20, 0.30], [ratio.c, 0.50, 0.65]];
  const pfcSub = ranges.map(([v, lo, hi]) => {
    if (v >= lo && v <= hi) return 1;
    const dist = v < lo ? lo - v : v - hi;
    return Math.max(0, 1 - dist / 0.10);
  });
  const p2 = (pfcSub.reduce((a, b) => a + b, 0) / 3) * 20;
  // 3) 野菜
  const p3 = Math.min(veg / VEGETABLE_TARGET, 1) * 15;
  // 4) カロリー適量
  const r = kcalTarget > 0 ? tot.energy_kcal / kcalTarget : 0;
  let p4;
  if (r <= 1) p4 = r >= 0.75 ? 15 : 15 * (r / 0.75);
  else p4 = 15 * Math.max(0, 1 - (r - 1) / 0.4);
  // 5) 過剰抑制
  const saltSub = tot.salt_g <= 7.5 ? 5 : 5 * Math.max(0, 1 - (tot.salt_g - 7.5) / 7.5);
  const fatSub = tot.fat_g <= 88 ? 5 : 5 * Math.max(0, 1 - (tot.fat_g - 88) / 62);
  const p5 = saltSub + fatSub;
  return Math.round(Math.max(0, Math.min(100, p1 + p2 + p3 + p4 + p5)));
}

function scoreLabel(score) {
  if (score === null) return "—";
  if (score >= 80) return "バランス良好";
  if (score >= 60) return "まずまず";
  if (score >= 40) return "改善の余地あり";
  return "見直し推奨";
}

// ===== ルールベース・アドバイス =====
// その日の集計から該当するルールを bad → warn → good の順に最大3件返す。
function adviceFor(tot, veg, score, hasEntries) {
  if (!hasEntries) return [];
  const out = [];
  const ratio = pfcRatios(tot);
  if (tot.energy_kcal > kcalTarget) {
    out.push({ level: "bad", text: `カロリーは目標を ${Math.round(tot.energy_kcal - kcalTarget)} kcal 上回りました。1日で取り戻そうとせず、数日単位で調整しましょう。` });
  }
  if (tot.salt_g > 7.5) {
    out.push({ level: "bad", text: `食塩相当量が ${tot.salt_g.toFixed(1)} g と多めです。麺類の汁・加工食品・外食が重なると増えやすいので意識してみてください。` });
  }
  if (tot.protein_g < proteinMin) {
    out.push({ level: "warn", text: `たんぱく質はあと ${(proteinMin - tot.protein_g).toFixed(0)} g で下限 ${proteinMin} g に届きます。肉・魚・卵・大豆製品を1品足すのがおすすめです。` });
  }
  if (tot.energy_kcal > 0 && tot.energy_kcal < kcalTarget * 0.6) {
    out.push({ level: "warn", text: "摂取カロリーが少なめです。主食と主菜をしっかり確保しましょう。" });
  }
  if (veg < VEGETABLE_TARGET / 2) {
    out.push({ level: "warn", text: `野菜は ${veg.toFixed(0)} g と不足気味です（目標 ${VEGETABLE_TARGET} g）。汁物や副菜で緑黄色野菜を足しましょう。` });
  }
  if (tot.fiber_g < 10) {
    out.push({ level: "warn", text: `食物繊維が ${tot.fiber_g.toFixed(1)} g と少なめです。野菜・きのこ・海藻・豆類を意識すると伸ばせます。` });
  }
  if (ratio.f > 0.35) {
    out.push({ level: "warn", text: `脂質のエネルギー比率が ${(ratio.f * 100).toFixed(0)}% と高めです。揚げ物や脂の多い肉が重なっていないか振り返ってみてください。` });
  }
  if (tot.protein_g >= proteinMin) {
    out.push({ level: "good", text: `たんぱく質は下限 ${proteinMin} g をクリアしています。` });
  }
  if (veg >= VEGETABLE_TARGET) {
    out.push({ level: "good", text: `野菜は目標の ${VEGETABLE_TARGET} g を達成しました。` });
  }
  if (score !== null && score >= 85) {
    out.push({ level: "good", text: "全体のバランスがとても良い一日です。この調子で続けましょう。" });
  }
  const order = { bad: 0, warn: 1, good: 2 };
  out.sort((a, b) => order[a.level] - order[b.level]);
  const picked = out.slice(0, 3);
  if (!picked.length) picked.push({ level: "good", text: "大きな偏りのない一日です。この調子で続けましょう。" });
  return picked;
}

// ===== 共通部品 =====
function barHTML(ratio, cls = "") {
  const pct = Math.max(0, Math.min(100, ratio * 100));
  return `<div class="bar"><div class="${cls}" style="width:${pct.toFixed(1)}%"></div></div>`;
}
function scoreRingHTML(score) {
  const C = 2 * Math.PI * 34;
  const frac = score === null ? 0 : score / 100;
  const color = score === null ? "var(--panel-2)" : score >= 70 ? "var(--accent)" : score >= 45 ? "var(--warn)" : "var(--over)";
  return `<svg class="score-ring" width="84" height="84" viewBox="0 0 84 84" role="img" aria-label="栄養バランススコア">
    <circle cx="42" cy="42" r="34" fill="none" stroke="var(--panel-2)" stroke-width="8"/>
    <circle cx="42" cy="42" r="34" fill="none" stroke="${color}" stroke-width="8" stroke-linecap="round"
      stroke-dasharray="${(C * frac).toFixed(1)} ${C.toFixed(1)}" transform="rotate(-90 42 42)"/>
    <text class="score-num" x="42" y="46" text-anchor="middle">${score === null ? "–" : score}</text>
    <text class="score-cap" x="42" y="60" text-anchor="middle">SCORE</text>
  </svg>`;
}

// ===== 日ビュー =====
function renderDay() {
  const dateStr = iso(currentDate);
  $("date-picker").value = dateStr;
  const { rows, tot, veg } = dayData(dateStr);
  const el = $("day-content");
  const wd = WEEKDAYS[currentDate.getDay()];
  if (!rows.length) {
    el.innerHTML = `<div class="card empty">${dateStr}（${wd}）の記録はありません</div>`;
    return;
  }
  const score = healthScore(tot, veg, true);
  const over = tot.energy_kcal > kcalTarget;

  let html = `<div class="card">
    <h3>${dateStr}（${wd}）のサマリ</h3>
    <div class="summary-top">
      <div>${scoreRingHTML(score)}<div class="sub" style="text-align:center">${scoreLabel(score)}</div></div>
      <div class="summary-nums">
        <div class="metric">
          <div class="metric-head"><span class="metric-name">エネルギー</span>
            <span class="metric-val">${tot.energy_kcal.toFixed(0)} <span class="unit">/ ${kcalTarget} kcal</span></span></div>
          ${barHTML(tot.energy_kcal / kcalTarget, over ? "over" : "")}
          <div class="sub">${over ? `目標を ${Math.round(tot.energy_kcal - kcalTarget)} kcal 超過` : `あと ${Math.round(kcalTarget - tot.energy_kcal)} kcal`}</div>
        </div>
        <div class="metric">
          <div class="metric-head"><span class="metric-name">たんぱく質</span>
            <span class="metric-val">${tot.protein_g.toFixed(1)} <span class="unit">/ 下限 ${proteinMin} g</span></span></div>
          ${barHTML(tot.protein_g / proteinMin, "violet")}
          <div class="sub">${tot.protein_g >= proteinMin ? "下限クリア" : `あと ${(proteinMin - tot.protein_g).toFixed(0)} g`}</div>
        </div>
        <div class="metric">
          <div class="metric-head"><span class="metric-name">野菜</span>
            <span class="metric-val">${veg.toFixed(0)} <span class="unit">/ ${VEGETABLE_TARGET} g</span></span></div>
          ${barHTML(veg / VEGETABLE_TARGET)}
        </div>
      </div>
    </div>
    <div style="margin-top:12px">
      <div class="metric-name">PFCバランス（エネルギー比率）</div>
      ${pfcBarHTML(tot)}
    </div>
  </div>`;

  // アドバイス
  const adv = adviceFor(tot, veg, score, true);
  html += `<div class="card advice-card"><h3>今日のアドバイス</h3><ul class="advice-list">` +
    adv.map((a) => `<li class="${a.level === "good" ? "" : a.level}">${esc(a.text)}</li>`).join("") +
    `</ul></div>`;

  // 食事明細（区分ごと小計つき）
  html += `<div class="card"><h3>食事の明細</h3>`;
  const mealNames = [...MEALS, ...new Set(rows.map((r) => r.meal).filter((m) => !MEALS.includes(m)))];
  for (const meal of mealNames) {
    const mrows = rows.filter((r) => r.meal === meal);
    if (!mrows.length) continue;
    const mtot = totalsOf(mrows);
    html += `<div class="meal-head"><span class="meal-name"><span class="meal-ico">${MEAL_ICONS[meal] || "◍"}</span>${esc(meal)}</span>` +
      `<span class="meal-sub">${mtot.energy_kcal.toFixed(0)} kcal ・ P ${mtot.protein_g.toFixed(1)} g</span></div>`;
    for (const e of mrows) {
      const food = foodOf(e);
      const kcal = food ? num(food.energy_kcal) * factor(e) : 0;
      const amount = isCustom(e) ? `×${num(e.grams)}` : `${num(e.grams)}g`;
      html += `<div class="entry"><span class="meta">${String(e.datetime).slice(11, 16)}</span>` +
        `<span class="name">${esc(e.name)} <span class="meta">${amount}</span></span>` +
        `<span class="kcal">${kcal.toFixed(0)} kcal</span></div>`;
    }
  }
  html += `</div>`;

  html += sufficiencyHTML(tot, "栄養素の充足率（食事摂取基準・男性18〜29歳との比較）");
  el.innerHTML = html;
}

function pfcBarHTML(tot) {
  const ratio = pfcRatios(tot);
  const pct = (v) => (v * 100).toFixed(1);
  return `<div class="pfc-bar">
      <div class="pfc-p" style="width:${pct(ratio.p)}%"></div>
      <div class="pfc-f" style="width:${pct(ratio.f)}%"></div>
      <div class="pfc-c" style="width:${pct(ratio.c)}%"></div>
    </div>
    <div class="pfc-legend">
      <span><span class="dot p"></span>たんぱく質 ${tot.protein_g.toFixed(1)}g（${pct(ratio.p)}%）</span>
      <span><span class="dot f"></span>脂質 ${tot.fat_g.toFixed(1)}g（${pct(ratio.f)}%）</span>
      <span><span class="dot c"></span>炭水化物 ${tot.carbs_g.toFixed(1)}g（${pct(ratio.c)}%）</span>
    </div>`;
}

function sufficiencyHTML(tot, title) {
  const decMap = Object.fromEntries(NUTRIENTS.map(([k, , , d]) => [k, d]));
  const unitMap = Object.fromEntries(NUTRIENTS.map(([k, , u]) => [k, u]));
  let html = `<div class="card"><h3>${title}</h3>`;
  let any = false;
  for (const ref of references) {
    if (!ref.available_in_foods_csv || !(ref.key in tot)) continue;
    any = true;
    const v = tot[ref.key];
    const dec = decMap[ref.key];
    const unit = unitMap[ref.key] || ref.unit;
    let right = "", ratio = 0, cls = "";
    if (ref.direction === "at_least") {
      ratio = v / num(ref.value_num);
      right = `基準 ${ref.value_num} ${unit} ・ 充足率 ${(ratio * 100).toFixed(0)}%`;
      cls = ratio >= 1 ? "full" : "";
    } else if (ref.direction === "at_most") {
      ratio = v / num(ref.value_num);
      right = `基準 ${ref.value_num} ${unit}未満 → ${v >= num(ref.value_num) ? "超過" : "範囲内"}`;
      cls = v >= num(ref.value_num) ? "over" : "full";
    } else if (ref.direction === "range") {
      ratio = v / num(ref.value_max);
      const state = v < num(ref.value_min) ? "不足" : v > num(ref.value_max) ? "超過" : "範囲内";
      right = `基準 ${ref.value_min}〜${ref.value_max} ${unit} → ${state}`;
      cls = state === "範囲内" ? "full" : state === "超過" ? "over" : "";
    } else { // target（エネルギー必要量など）
      ratio = v / num(ref.value_num);
      right = `目安 ${ref.value_num} ${unit} ・ ${(ratio * 100).toFixed(0)}%`;
    }
    html += `<div class="suf-row"><div class="suf-head"><span>${esc(ref.label)}</span>` +
      `<span class="val">${v.toFixed(dec)} ${unit}</span></div><div class="sub">${right}</div>` +
      `<div class="bar"><div class="${cls}" style="width:${Math.min(100, Math.max(0, ratio * 100)).toFixed(1)}%"></div></div></div>`;
  }
  html += any ? `</div>` : `<div class="empty">比較できる栄養素がありません</div></div>`;
  return html;
}

// ===== 週間ビュー =====
function daysEnding(endDate, n) {
  const days = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date(endDate.getFullYear(), endDate.getMonth(), endDate.getDate() - i);
    days.push(dayData(iso(d)));
  }
  return days;
}

function periodStats(days) {
  const recorded = days.filter((d) => d.rows.length);
  const n = recorded.length;
  const avg = (fn) => (n ? recorded.reduce((s, d) => s + fn(d), 0) / n : 0);
  return {
    days: n,
    avgKcal: avg((d) => d.tot.energy_kcal),
    avgProtein: avg((d) => d.tot.protein_g),
    avgVeg: avg((d) => d.veg),
    achieved: recorded.filter((d) => d.tot.energy_kcal <= kcalTarget).length,
  };
}

function weekChartSVG(days) {
  const W = 330, H = 150, base = 118, top = 14;
  const maxV = Math.max(kcalTarget, ...days.map((d) => d.tot.energy_kcal)) * 1.12 || 1;
  const y = (v) => base - (v / maxV) * (base - top);
  const bw = 30, gap = (W - 20 - bw * days.length) / (days.length - 1 || 1);
  let s = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="直近7日のカロリー棒グラフ">`;
  // 目標ライン
  s += `<line x1="6" y1="${y(kcalTarget)}" x2="${W - 6}" y2="${y(kcalTarget)}" stroke="var(--warn)" stroke-width="1" stroke-dasharray="4 3"/>`;
  s += `<text x="${W - 8}" y="${y(kcalTarget) - 4}" text-anchor="end" font-size="9" fill="var(--warn)">目標 ${kcalTarget}</text>`;
  days.forEach((d, i) => {
    const x = 10 + i * (bw + gap);
    const v = d.tot.energy_kcal;
    const h = Math.max(0, base - y(v));
    const color = !d.rows.length ? "var(--panel-2)" : v > kcalTarget ? "var(--over)" : "var(--accent)";
    s += `<rect x="${x}" y="${y(v)}" width="${bw}" height="${h}" rx="4" fill="${color}"/>`;
    if (d.rows.length) s += `<text x="${x + bw / 2}" y="${y(v) - 4}" text-anchor="middle" font-size="9.5" fill="var(--text)">${v.toFixed(0)}</text>`;
    const dt = new Date(`${d.date}T00:00:00`);
    s += `<text x="${x + bw / 2}" y="${base + 14}" text-anchor="middle" font-size="9.5" fill="var(--muted)">${d.date.slice(5).replace("-", "/")}</text>`;
    s += `<text x="${x + bw / 2}" y="${base + 27}" text-anchor="middle" font-size="9" fill="var(--muted)">${WEEKDAYS[dt.getDay()]}</text>`;
  });
  s += `<line x1="6" y1="${base}" x2="${W - 6}" y2="${base}" stroke="var(--line)" stroke-width="1"/>`;
  return s + `</svg>`;
}

function renderWeek() {
  const days7 = daysEnding(currentDate, 7);
  const days30 = daysEnding(currentDate, 30);
  $("week-title").textContent = `直近7日（${days7[0].date} 〜 ${days7[6].date}）`;

  let html = `<div class="card"><h3>カロリーの推移</h3>${weekChartSVG(days7)}</div>`;

  const st7 = periodStats(days7);
  const st30 = periodStats(days30);
  const box = (title, st) => `<div class="report-box"><div class="rb-title">${title}（記録 ${st.days} 日）</div>
    <div class="rb-row"><span>平均カロリー</span><b>${st.avgKcal.toFixed(0)} kcal</b></div>
    <div class="rb-row"><span>平均たんぱく質</span><b>${st.avgProtein.toFixed(1)} g</b></div>
    <div class="rb-row"><span>平均野菜</span><b>${st.avgVeg.toFixed(0)} g</b></div>
    <div class="rb-row"><span>目標達成日数</span><b>${st.achieved} / ${st.days} 日</b></div></div>`;
  html += `<div class="card"><h3>期間レポート</h3><div class="report-grid">` +
    box("直近7日", st7) + box("直近30日", st30) +
    `</div><p class="hint">「目標達成」は記録があり、カロリーが上限 ${kcalTarget} kcal 以下の日です。平均は記録のある日のみで計算しています。</p></div>`;

  html += `<div class="card"><h3>日別一覧</h3><ul class="day-list">`;
  for (const d of [...days7].reverse()) {
    const dt = new Date(`${d.date}T00:00:00`);
    const score = healthScore(d.tot, d.veg, d.rows.length > 0);
    html += `<li data-date="${d.date}">
      <span class="d-date">${d.date.slice(5).replace("-", "/")}（${WEEKDAYS[dt.getDay()]}）</span>
      <span class="d-nums">${d.rows.length ? `${d.tot.energy_kcal.toFixed(0)} kcal ・ P ${d.tot.protein_g.toFixed(1)} g ・ 野菜 ${d.veg.toFixed(0)} g` : "記録なし"}</span>
      <span class="d-score ${score === null ? "none" : ""}">${score === null ? "–" : score}</span></li>`;
  }
  html += `</ul></div>`;

  // 7日平均の過不足サマリ
  const recorded = days7.filter((d) => d.rows.length);
  if (recorded.length) {
    const avgTot = {};
    for (const [k] of NUTRIENTS) avgTot[k] = recorded.reduce((s, d) => s + d.tot[k], 0) / recorded.length;
    html += sufficiencyHTML(avgTot, "栄養素の充足率（7日平均 vs 食事摂取基準）");
  }
  $("week-content").innerHTML = html;
  $("week-content").querySelectorAll(".day-list li[data-date]").forEach((li) => {
    li.addEventListener("click", () => gotoDay(li.dataset.date));
  });
}

// ===== 月カレンダー =====
function renderMonth() {
  const { y, m } = monthCursor;
  $("month-label").textContent = `${y}年${m + 1}月`;
  const first = new Date(y, m, 1);
  const lastDay = new Date(y, m + 1, 0).getDate();
  const startDow = first.getDay(); // 日曜=0
  const todayStr = iso(new Date());
  const selStr = iso(currentDate);

  let html = `<div class="cal-head">${WEEKDAYS.map((w) => `<span>${w}</span>`).join("")}</div><div class="cal-grid">`;
  for (let i = 0; i < startDow; i++) html += `<span class="cal-cell blank"></span>`;
  for (let d = 1; d <= lastDay; d++) {
    const dateStr = iso(new Date(y, m, d));
    const dd = dayData(dateStr);
    let cls = "cal-cell", inner = `<span class="cd">${d}</span>`;
    if (dd.rows.length) {
      const over = dd.tot.energy_kcal > kcalTarget;
      cls += over ? " over" : " ok";
      inner += `<span class="ck">${dd.tot.energy_kcal.toFixed(0)} kcal</span>`;
    }
    if (dateStr === todayStr) cls += " today";
    if (dateStr === selStr) cls += " selected";
    html += `<button type="button" class="${cls}" data-date="${dateStr}">${inner}</button>`;
  }
  html += `</div><div class="cal-legend"><span><i class="lg-ok"></i>目標以下</span><span><i class="lg-over"></i>目標超過</span></div>`;
  $("month-content").innerHTML = html;
  $("month-content").querySelectorAll(".cal-cell[data-date]").forEach((c) => {
    c.addEventListener("click", () => gotoDay(c.dataset.date));
  });
}

// ===== 体重ビュー =====
function loadWeights() {
  if (weightsCache) return weightsCache;
  try {
    weightsCache = query("SELECT * FROM weights ORDER BY date");
  } catch (e) {
    weightsCache = []; // weights テーブルが無い DB では空扱い
  }
  return weightsCache;
}

function weightChartSVG(rows) {
  const W = 330, H = 170, padL = 34, padR = 34, padT = 14, padB = 24;
  const t0 = new Date(`${rows[0].date}T00:00:00`).getTime();
  const t1 = new Date(`${rows[rows.length - 1].date}T00:00:00`).getTime();
  const span = Math.max(1, t1 - t0);
  const x = (dateStr) => padL + ((new Date(`${dateStr}T00:00:00`).getTime() - t0) / span) * (W - padL - padR);
  const series = (key, color) => {
    const vals = rows.map((r) => num(r[key])).filter((v) => v > 0);
    if (!vals.length) return "";
    let lo = Math.min(...vals), hi = Math.max(...vals);
    if (lo === hi) { lo -= 1; hi += 1; }
    const pad = (hi - lo) * 0.25; lo -= pad; hi += pad;
    const y = (v) => padT + (1 - (v - lo) / (hi - lo)) * (H - padT - padB);
    const pts = rows.filter((r) => num(r[key]) > 0)
      .map((r) => `${x(r.date).toFixed(1)},${y(num(r[key])).toFixed(1)}`);
    let s = "";
    if (pts.length > 1) s += `<polyline points="${pts.join(" ")}" fill="none" stroke="${color}" stroke-width="2"/>`;
    for (const r of rows) {
      if (num(r[key]) <= 0) continue;
      s += `<circle cx="${x(r.date)}" cy="${y(num(r[key]))}" r="3.5" fill="${color}"/>`;
    }
    s += `<text x="${key === "weight_kg" ? 2 : W - 2}" y="${padT + 2}" font-size="9.5" fill="${color}" ${key === "weight_kg" ? "" : 'text-anchor="end"'}>${hi.toFixed(1)}</text>`;
    s += `<text x="${key === "weight_kg" ? 2 : W - 2}" y="${H - padB + 4}" font-size="9.5" fill="${color}" ${key === "weight_kg" ? "" : 'text-anchor="end"'}>${lo.toFixed(1)}</text>`;
    return s;
  };
  let s = `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="体重と体脂肪率の推移グラフ">`;
  s += series("weight_kg", "var(--accent)");
  s += series("body_fat_pct", "var(--violet)");
  // x軸ラベル（最初と最後の日付）
  s += `<text x="${padL}" y="${H - 6}" font-size="9.5" fill="var(--muted)">${rows[0].date.slice(5).replace("-", "/")}</text>`;
  if (rows.length > 1) {
    s += `<text x="${W - padR}" y="${H - 6}" font-size="9.5" fill="var(--muted)" text-anchor="end">${rows[rows.length - 1].date.slice(5).replace("-", "/")}</text>`;
  }
  return s + `</svg>`;
}

function renderWeight() {
  const rows = loadWeights();
  const el = $("weight-content");
  if (!rows.length) {
    el.innerHTML = `<div class="card empty">体重の記録がまだありません。<br>food-log の weights.csv に記録を追加し、export_db.py を再実行すると反映されます。</div>`;
    return;
  }
  const latest = rows[rows.length - 1];
  const prev = rows.length > 1 ? rows[rows.length - 2] : null;
  const delta = (key) => {
    if (!prev) return "";
    const d = num(latest[key]) - num(prev[key]);
    const sign = d > 0 ? "+" : "";
    return `<span class="wl-delta">（前回比 ${sign}${d.toFixed(1)}）</span>`;
  };
  let html = `<div class="card"><h3>最新の計測</h3>
    <div class="weight-latest">
      <div class="wl-item"><div class="wl-label">体重 ${esc(latest.date)}${latest.source ? ` ・ ${esc(latest.source)}` : ""}</div>
        <div class="wl-val">${num(latest.weight_kg).toFixed(1)} kg ${delta("weight_kg")}</div></div>
      <div class="wl-item"><div class="wl-label">体脂肪率</div>
        <div class="wl-val">${num(latest.body_fat_pct).toFixed(1)} % ${delta("body_fat_pct")}</div></div>
    </div></div>`;
  html += `<div class="card"><h3>推移</h3>${weightChartSVG(rows)}
    <div class="pfc-legend"><span><span class="dot" style="background:var(--accent)"></span>体重 (kg)</span>
    <span><span class="dot" style="background:var(--violet)"></span>体脂肪率 (%)</span></div>
    ${rows.length < 2 ? `<p class="hint">記録が1件のみのため、推移はまだ点のみの表示です。</p>` : ""}</div>`;
  html += `<div class="card"><h3>計測履歴</h3><table><tr><th>日付</th><th>体重</th><th>体脂肪率</th><th>測定元</th></tr>` +
    [...rows].reverse().map((r) =>
      `<tr><td>${esc(r.date)}</td><td>${num(r.weight_kg).toFixed(1)} kg</td><td>${num(r.body_fat_pct).toFixed(1)} %</td><td>${esc(r.source || "")}</td></tr>`
    ).join("") + `</table></div>`;
  el.innerHTML = html;
}

// ===== 設定ビュー =====
function renderSettings() {
  $("set-kcal").value = kcalTarget;
  $("set-protein").value = proteinMin;
  $("set-status").textContent = "";
}

// ===== 画面遷移 =====
const VIEWS = ["day", "week", "month", "weight", "settings"];
function switchView(name) {
  for (const v of VIEWS) {
    $("view-" + v).hidden = v !== name;
    $("tab-" + v).classList.toggle("active", v === name);
  }
  if (name === "day") renderDay();
  else if (name === "week") renderWeek();
  else if (name === "month") renderMonth();
  else if (name === "weight") renderWeight();
  else if (name === "settings") renderSettings();
}
function gotoDay(dateStr) {
  currentDate = new Date(`${dateStr}T00:00:00`);
  monthCursor = { y: currentDate.getFullYear(), m: currentDate.getMonth() };
  switchView("day");
}

// ===== 初期化 =====
async function init() {
  loadSettings();
  try {
    const SQL = await initSqlJs({
      locateFile: (f) => `https://cdnjs.cloudflare.com/ajax/libs/sql.js/1.8.0/${f}`,
    });
    const buf = await (await fetch("personal_food.db")).arrayBuffer();
    db = new SQL.Database(new Uint8Array(buf));
    for (const r of query("SELECT * FROM foods")) foods.set(normId(r.food_id), r);
    for (const r of query("SELECT * FROM custom_foods")) customFoods.set(normId(r.food_id), r);
    references = query("SELECT * FROM reference_values");
    loadWeights();

    // 最新の記録日を初期表示にする（なければ今日）
    const latest = query("SELECT max(substr(datetime, 1, 10)) AS d FROM entries")[0]?.d;
    currentDate = latest ? new Date(`${latest}T00:00:00`) : new Date();
    monthCursor = { y: currentDate.getFullYear(), m: currentDate.getMonth() };
    renderDay();
    $("status").textContent = "";
  } catch (e) {
    $("status").textContent = `読み込みに失敗しました: ${e.message}`;
  }
}

$("prev-day").addEventListener("click", () => {
  currentDate.setDate(currentDate.getDate() - 1);
  monthCursor = { y: currentDate.getFullYear(), m: currentDate.getMonth() };
  renderDay();
});
$("next-day").addEventListener("click", () => {
  currentDate.setDate(currentDate.getDate() + 1);
  monthCursor = { y: currentDate.getFullYear(), m: currentDate.getMonth() };
  renderDay();
});
$("date-picker").addEventListener("change", (e) => {
  if (!e.target.value) return;
  currentDate = new Date(`${e.target.value}T00:00:00`);
  monthCursor = { y: currentDate.getFullYear(), m: currentDate.getMonth() };
  renderDay();
});
$("prev-month").addEventListener("click", () => {
  monthCursor.m -= 1;
  if (monthCursor.m < 0) { monthCursor.m = 11; monthCursor.y -= 1; }
  renderMonth();
});
$("next-month").addEventListener("click", () => {
  monthCursor.m += 1;
  if (monthCursor.m > 11) { monthCursor.m = 0; monthCursor.y += 1; }
  renderMonth();
});
for (const v of VIEWS) {
  $("tab-" + v).addEventListener("click", () => switchView(v));
}
$("set-save").addEventListener("click", () => {
  const k = Number($("set-kcal").value);
  const p = Number($("set-protein").value);
  if (k > 0) kcalTarget = Math.round(k);
  if (p >= 0) proteinMin = Math.round(p);
  saveSettings();
  $("set-status").textContent = `保存しました（カロリー上限 ${kcalTarget} kcal / たんぱく質下限 ${proteinMin} g）`;
});
$("set-reset").addEventListener("click", () => {
  kcalTarget = DEFAULT_KCAL_TARGET;
  proteinMin = DEFAULT_PROTEIN_MIN;
  saveSettings();
  renderSettings();
  $("set-status").textContent = "初期値に戻しました";
});

init();
