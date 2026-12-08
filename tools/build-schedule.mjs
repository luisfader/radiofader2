#!/usr/bin/env node
/*
 * Строит фиксированную недельную программу станции.
 *   node tools/build-schedule.mjs ru
 * Читает stations/<id>/station.json и catalog/*.json,
 * пишет stations/<id>/schedule.json (для плеера) и stations/<id>/schedule.md (для людей).
 * Генерация детерминирована (seed в station.json): одинаковые входные данные → одинаковая программа.
 */
import fs from "node:fs";

const id = process.argv[2] || "ru";
const dir = `stations/${id}`;
const S = JSON.parse(fs.readFileSync(`${dir}/station.json`, "utf8"));
// у станции может быть свой каталог: station.json → "catalog": {"music": "catalog/metal.json", "podcasts": null}
// (podcasts: null — станция без подкастов)
const CAT = Object.assign({ music: "catalog/music.json", podcasts: "catalog/podcasts.json" }, S.catalog || {});
const music = JSON.parse(fs.readFileSync(CAT.music, "utf8")).tracks;
const pods = CAT.podcasts ? JSON.parse(fs.readFileSync(CAT.podcasts, "utf8")).episodes : [];
const DAY = 86400;
const hm = s => { const [h, m] = s.split(":").map(Number); return h * 3600 + m * 60; };
const clock = t => { t = Math.round(t) % DAY; return String(Math.floor(t / 3600)).padStart(2, "0") + ":" + String(Math.floor(t / 60) % 60).padStart(2, "0"); };
const mmss = d => Math.floor(d / 60) + ":" + String(Math.round(d) % 60).padStart(2, "0");

// детерминированный ГСЧ
let seed = S.seed >>> 0;
const rnd = () => { seed = (seed + 0x6D2B79F5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pickWeighted = (arr, w) => { const ws = arr.map(w); const sum = ws.reduce((a, b) => a + b, 0); let r = rnd() * sum; for (let i = 0; i < arr.length; i++) { r -= ws[i]; if (r <= 0) return arr[i]; } return arr[arr.length - 1]; };

// ---------- фонотека станции ----------
const M = S.music;
// треки передач (track.program): звучат только в своей передаче (daypart.program), в начале часа
const progTracks = music.filter(t => t.program);
const pool = music.filter(t => !t.program &&
  t.duration >= (M.minDuration || 0) &&
  !(M.excludeWorlds || []).includes(t.world) &&
  !(M.excludeTracks || []).includes(t.id) &&
  (M.worldLangs.includes(t.worldLang) || (M.includeWorlds || []).includes(t.world) || (M.includeTracks || []).includes(t.id) || (M.instrumentalsFromAllWorlds && t.voice === "instrumental")));
// «Международный час»: песни на языках, которых нет ни на одной станции (не es/it/ru)
const HOME = M.homeLangs || ["es", "it", "ru"];
const intlPool = music.filter(t => !t.program && t.voice === "song" && !HOME.includes(t.worldLang) &&
  t.duration >= (M.minDuration || 0) && !(M.excludeWorlds || []).includes(t.world) && !(M.excludeTracks || []).includes(t.id));
// музыка на «чужих» языках может звучать и весь день (music.intlAllDay)
// track.intlOnly — только в «Международном часе»; track.days — только в эти дни недели
if (M.intlAllDay) for (const t of intlPool) if (!t.intlOnly && !pool.includes(t)) pool.push(t);
// выпуски в фиксированное время (S.podcasts.fixed: [{id, days, at}]) — не в общей ротации
// фиксированное время: выпуск (podcasts.fixed) или песня (music.fixed) — начинается ровно в срок
const FIX = [...(S.podcasts.fixed || []).map(f => ({ ...f, p: pods.find(p => p.id === f.id), type: "podcast" })),
  ...(M.fixed || []).map(f => ({ ...f, p: music.find(t => t.id === f.id), type: "song" }))].map(f => ({ ...f, at: hm(f.at) })).filter(f => f.p);
// f.highlight: true — в программе на сайте выделяется золотым жирным (4-й элемент пункта = 1)
// f.before: [{type:"song"|"spot", id}] — звучит подряд прямо перед фиксированным элементом (он всё равно начинается ровно в f.at)
const GAP0 = S.rules.gapSec ?? 3;
for (const f of FIX) {
  if (!f.before) continue;
  const pre = f.before.map(b => ({ type: b.type, p: b.type === "spot" ? (S.spots?.items || []).find(x => x.id === b.id) : music.find(t => t.id === b.id) })).filter(b => b.p);
  const preDur = pre.reduce((n, b) => n + b.p.duration + GAP0, 0);
  const main = { type: f.type, p: f.p };
  f.seq = [...pre, main]; f.at -= preDur; f.real = f.p; f.p = { ...f.p, duration: preDur + main.p.duration };
}
const pushFix = (items, fx, t, part, wd) => {
  if (!fx.seq) { items.push({ t, type: fx.type, id: fx.p.id, part: part.name, hl: !!fx.highlight }); return t + fx.p.duration + GAP0; }
  for (const x of fx.seq) { items.push({ t, type: x.type, id: x.p.id, part: part.name, hl: !!fx.highlight && x.p === fx.real }); if (x.type === "song") lastPlayed.set(x.p.id, wd * DAY + t); t += x.p.duration + GAP0; }
  return t;
};
const eps = pods.filter(p => S.podcasts.langs.includes(p.lang) && !(S.podcasts.exclude || []).includes(p.id) && !FIX.some(f => f.id === p.id));
const bigMin = S.podcasts.bigEpisodeMin || 600;
const bigEps = eps.filter(p => p.duration >= bigMin);
const shortEps = eps.filter(p => p.duration < bigMin);

if (!pool.length) {
  console.error(`${CAT.music}: в каталоге станции ${S.name} пока нет песен — программа не собрана. Добавьте треки и запустите снова.`);
  process.exit(1);
}

const parts = S.dayparts.map(p => ({ ...p, a: hm(p.from), b: hm(p.to) }));
const bigSlots = parts.reduce((n, p) => n + (p.big || 0), 0);
const shortSlots = parts.reduce((n, p) => n + (p.podcasts || 0) - (p.big || 0), 0);

const sepSec = S.rules.songSeparationMin * 60;
const GAP = S.rules.gapSec ?? 3; // тишина между любыми двумя элементами эфира, сек
const [minSongs, maxSongs] = S.rules.songsBetweenPodcasts;
const SP = S.spots && S.spots.items && S.spots.items.length ? S.spots : null;
const calmSpots = SP ? (SP.items.filter(x => x.mood === "calm").length ? SP.items.filter(x => x.mood === "calm") : SP.items) : [];
let calmI = 0, dayI = 0;
const songsSinceSpot = items => { let n = 0; for (let i = items.length - 1; i >= 0 && items[i].type !== "spot"; i--) if (items[i].type === "song") n++; return n; };
// рекламные блоки (S.adBlocks): в заданное время — реклама, N песен, реклама, N песен… (каждая реклама раз в день)
const AB = (S.adBlocks || []).map(b => ({ ...b, at: hm(b.at), songs: music.filter(t => t.voice === "song" && (b.songWorlds || []).includes(t.world)) }));
// S.extraSpots: один набор или список наборов, у каждого свой everyMin/offsetMin и своя очередь
const XSL = [].concat(S.extraSpots || []).filter(x => x.items && x.items.length).map(x => ({ ...x, i: 0 }));
// S.hourSpots: спот в начале каждого часа (между треками сразу после hh:00); позывной этого часа звучит после следующей песни/выпуска
const HS = S.hourSpots && S.hourSpots.items && S.hourSpots.items.length ? { ...S.hourSpots, i: 0 } : null;
const afterHourSong = new Set();
const lastPlayed = new Map();   // id → абсолютное время (сек от начала недели)
// rules.maxPerDay: одна и та же песня — не больше N раз за сутки (считаются все песни дня, включая фиксированные)
const MAXD = S.rules.maxPerDay || Infinity;
let dayItems = [], dayScan = 0;
const dayCnt = new Map();
const playsToday = id => { while (dayScan < dayItems.length) { const x = dayItems[dayScan++]; if (x.type === "song") dayCnt.set(x.id, (dayCnt.get(x.id) || 0) + 1); } return dayCnt.get(id) || 0; };
// S.rules.trackMaxPerDay: {id: N} — свой дневной лимит для отдельных треков
const capOk = t => playsToday(t.id) < ((S.rules.trackMaxPerDay || {})[t.id] ?? MAXD);
// rules.varietyPower: чем больше, тем сильнее редко звучавшие песни вытесняют частые (по неделе)
const VP = S.rules.varietyPower || 1;
const freshW = t => 1 / Math.pow(1 + (VP > 1 ? 1 : 0.3) * (plays.get(t.id) || 0), VP);
const plays = new Map();
const recentWorlds = [];

// вес по настроению: первое настроение части — главное (утро: E, день: F, вечер: A …)
const moodW = (part, m) => { if (m === "*") return 1; const i = part.moods.indexOf(m); return i < 0 ? 0.3 : [8, 3, 1.5, 1, 1][i]; };
function chooseSong(part, absT, slot) {
  // pattern, например "IIIIS": четыре инструментала, потом песня — по кругу
  if (part.tracks) {
    // передача со своим списком (например, «Olor a tango»)
    const own = part.tracks.map(id => music.find(t => t.id === id)).filter(Boolean);
    let c = own.filter(t => capOk(t) && (absT - (lastPlayed.get(t.id) ?? -1e9)) >= 3600);
    if (!c.length) c = own.filter(capOk);
    if (!c.length) c = own;
    if (c.length) return pickWeighted(c, t => 1 / (1 + 0.3 * (plays.get(t.id) || 0)));
  }
  if (part.intl && intlPool.length) {
    // свой разнос повторов внутри часа (песен мало, повторы допустимы)
    const sep = (part.sepMin ?? 30) * 60;
    const wdNow = Math.floor(absT / DAY), todays = intlPool.filter(t => !t.days || t.days.includes(wdNow));
    const due = todays.filter(t => t.days && !lastPlayed.has(t.id + "@" + wdNow));
    if (due.length) { const x = due[0]; lastPlayed.set(x.id + "@" + wdNow, absT); return x; }
    let c = todays.filter(t => capOk(t) && (absT - (lastPlayed.get(t.id) ?? -1e9)) >= sep);
    if (!c.length) c = todays.filter(capOk);
    if (!c.length) c = todays;
    return pickWeighted(c, t => moodW(part, t.mood) * freshW(t));
  }
  const wantInstr = part.pattern ? part.pattern[slot % part.pattern.length] === "I" : rnd() < part.instrumental;
  const blockedWorld = recentWorlds.length >= S.rules.maxSameWorldInRow &&
    recentWorlds.slice(-S.rules.maxSameWorldInRow).every(w => w === recentWorlds.at(-1)) ? recentWorlds.at(-1) : null;
  const ok = (t, sep) => capOk(t) && (absT - (lastPlayed.get(t.id) ?? -1e9)) >= sep && t.world !== blockedWorld;
  let c = pool.filter(t => ok(t, sepSec) && (t.voice === "instrumental") === wantInstr);
  if (!c.length) c = pool.filter(t => ok(t, sepSec));
  if (!c.length) c = pool.filter(t => ok(t, sepSec / 2));
  if (!c.length) c = pool.filter(capOk);
  if (!c.length) c = pool.filter(t => !(t.id in (S.rules.trackMaxPerDay || {})) || capOk(t)); // свой лимит трека держится даже когда всё остальное исчерпано
  if (!c.length) c = pool;
  return pickWeighted(c, t => moodW(part, t.mood) * freshW(t));
}

const days = [];
const dayPartsByDay = [];
for (let wd = 0; wd < 7; wd++) {
  // подкасты дня: каждый выпуск звучит раз в сутки, порядок сдвигается по дням недели
  const rot = (arr, k) => arr.length ? arr.map((_, i) => arr[(i + k) % arr.length]) : [];
  const bigQ = rot(bigEps, wd), firstRun = rot(shortEps, wd * 3);
  // повтор коротких выпусков в том же порядке: между эфиром и повтором проходит ~7 часов
  const shortQ = S.podcasts.repeatShort ? [...firstRun, ...firstRun] : firstRun;
  const items = [];
  dayItems = items; dayScan = 0; dayCnt.clear();
  const seenToday = new Set();
  let t = 0, nextSpot = 0, nextHour = 0;
  // S.featured: песни передачи (track.program) в окне from–to, через одну с обычными песнями
  // featured.days — только в эти дни; featured.tracks — ещё и обычные треки по id (в ротации остаются);
  // featured.spread — песни передачи равномерно по всему окну (k-я не раньше a + (b−a)·k/n), а не через одну подряд
  const ftToday = (S.featured || []).filter(f => !f.days || f.days.includes(wd)).map(f => {
    const q = [...(f.program ? progTracks.filter(x => x.program === f.program) : []), ...(f.tracks || []).map(id => music.find(x => x.id === id)).filter(Boolean)];
    const a = hm(f.from), b = hm(f.to);
    // обычный трек из featured.tracks не звучит в ротации в этот день до окна
    for (const x of q) if (!x.program && !((lastPlayed.get(x.id) ?? -1e9) > wd * DAY + a)) lastPlayed.set(x.id, wd * DAY + a);
    return { a, b, spread: !!f.spread, n: q.length, done: 0, q: q.map((_, i) => q[(i + wd) % q.length]), prevFt: false };
  });
  const abToday = AB.filter(b => !b.days || b.days.includes(wd)).map(b => ({ ...b }));
  const fixToday = FIX.filter(f => f.days.includes(wd)).map(f => ({ ...f }));
  // песня с фиксированным временем не звучит в ротации незадолго до своего часа (премьера — значит премьера)
  for (const f of fixToday) if (f.type === "song" && !((lastPlayed.get(f.id) ?? -1e9) > wd * DAY + f.at)) lastPlayed.set(f.id, wd * DAY + f.at);
  for (const f of FIX) if (f.type === "song" && f.days.includes((wd + 1) % 7) && f.at < 3 * 3600) lastPlayed.set(f.id, Math.max(lastPlayed.get(f.id) ?? -1e9, (wd + 1) * DAY + f.at)); // и накануне поздно вечером
  // дополнительные спо́ты (S.extraSpots): раз в everyMin минут, со сдвигом offsetMin от позывных каждые 20 минут
  const nextXs = XSL.map(x => x.offsetMin * 60);
  // песня после спота начала часа не звучит в ротации незадолго до своего часа
  if (HS) for (const f of HS.after || []) if (!f.days || f.days.includes(wd)) lastPlayed.set(f.id, Math.max(lastPlayed.get(f.id) ?? -1e9, wd * DAY + f.hour * 3600));
  // специальные передачи дня (S.specials: {days:[0], from, to, …}) вырезают кусок из обычной сетки
  let dayParts = parts;
  for (const sp of (S.specials || []).filter(x => x.days.includes(wd))) {
    const a = hm(sp.from), b = hm(sp.to), out = [];
    for (const p of dayParts) {
      if (p.b <= a || p.a >= b) { out.push(p); continue; }
      // выпуски части делятся между кусками до и после передачи пропорционально длине
      const l1 = Math.max(0, a - p.a), l2 = Math.max(0, p.b - b), share = l1 + l2 ? l1 / (l1 + l2) : 0;
      const pc1 = Math.round((p.podcasts || 0) * share), bg1 = Math.min(pc1, Math.round((p.big || 0) * share));
      if (p.a < a) out.push({ ...p, b: a, to: sp.from, podcasts: pc1, big: bg1 });
      if (b < p.b) out.push({ ...p, a: b, from: sp.to, podcasts: (p.podcasts || 0) - pc1, big: (p.big || 0) - bg1 });
    }
    out.push({ ...sp, a, b, special: true });
    dayParts = out.sort((x, y) => x.a - y.a);
  }
  dayPartsByDay[wd] = dayParts;
  for (const [pi, part] of dayParts.entries()) {
    // передача с чередованием начинается ровно в срок: песни перед ней подгоняются, как перед фиксированным выпуском
    const hard = dayParts[pi + 1] && dayParts[pi + 1].interleave ? part.b : Infinity;
    const list = [];
    for (let k = 0; k < (part.big || 0) && bigQ.length; k++) list.push(bigQ.shift());
    for (let k = 0; k < (part.podcasts || 0) - (part.big || 0) && shortQ.length; k++) list.push(shortQ.shift());
    // большой выпуск — в середине части, короткие — вокруг
    if (list.length > 1 && part.big) list.splice(Math.floor(list.length / 2), 0, list.shift());
    const len = part.b - part.a;
    let k = 0, since = 0, slot = 0;
    // part.interleave: выпуски передачи чередуются с песнями (блок, песня, блок, песня…); иначе все подряд в начале часа
    const progQ = part.program ? [part.program, ...(part.alsoPrograms || [])].flatMap(pg => progTracks.filter(x => x.program === pg)) : [];
    if (!part.interleave) for (const s of progQ.splice(0)) {
      items.push({ t, type: "song", id: s.id, part: part.name });
      lastPlayed.set(s.id, wd * DAY + t); t += s.duration + GAP;
    }
    let afterProg = false;
    while (t < part.b) {
      if (progQ.length && !afterProg) {
        const s = progQ.shift();
        items.push({ t, type: "song", id: s.id, part: part.name });
        lastPlayed.set(s.id, wd * DAY + t); t += s.duration + GAP; afterProg = true;
        continue;
      }
      const ab = abToday.find(b => !b.done && t >= b.at);
      if (ab) {
        ab.done = true;
        const ads = ab.ads.map((_, k) => ab.ads[(k + wd) % ab.ads.length]);
        ads.forEach((ad, k) => {
          items.push({ t, type: "spot", id: ad.id, part: part.name }); t += ad.duration + GAP;
          if (k === ads.length - 1 && !ab.songsAfterLast) return;
          for (let n = 0; n < (ab.songsBetween || 2); n++) {
            const abs = wd * DAY + t;
            let c = ab.songs.filter(x => capOk(x) && (abs - (lastPlayed.get(x.id) ?? -1e9)) >= sepSec);
            if (!c.length) c = ab.songs.filter(capOk);
            if (!c.length) c = ab.songs;
            const sg = pickWeighted(c, x => 1 / (1 + 0.3 * (plays.get(x.id) || 0)));
            lastPlayed.set(sg.id, abs); plays.set(sg.id, (plays.get(sg.id) || 0) + 1);
            items.push({ t, type: "song", id: sg.id, part: part.name }); t += sg.duration + GAP;
          }
        });
        // позывной — не сразу после блока
        if (SP) nextSpot = Math.max(nextSpot, (Math.floor(t / (SP.everyMin * 60)) + 1) * SP.everyMin * 60);
        since = 0;
        continue;
      }
      // фиксированный выпуск начинается ровно в срок: перед ним ставим только то, что успевает закончиться
      const pend = fixToday.find(f => !f.done && f.at > t && f.at <= part.b);
      const remPend = pend ? pend.at - t : Infinity;
      const rem = Math.min(remPend, hard - t);
      const fx = fixToday.find(f => !f.done && t >= f.at) || (pend && remPend < 15 ? pend : null);
      if (fx) {
        fx.done = true;
        if (t < fx.at) t = fx.at; // ровно в срок: если чуть раньше — короткая пауза (до ~15 с)
        t = pushFix(items, fx, t, part, wd); since = 0;
        continue;
      }
      // спот начала часа (S.hourSpots): первым после hh:00, между треками
      if (HS && !progQ.length && !afterProg && t >= nextHour) {
        const x = HS.items[HS.i % HS.items.length];
        if (x.duration + GAP <= rem) {
          HS.i++;
          items.push({ t, type: "spot", id: x.id, part: part.name, hour: true });
          t += x.duration + GAP;
          // hourSpots.after: [{hour, id}] — в этот час сразу после спота звучит эта песня (позывной — уже после неё)
          const af = (HS.after || []).find(f => f.hour === Math.floor(t / 3600) % 24 && (!f.days || f.days.includes(wd)));
          const afs = af && music.find(m => m.id === af.id);
          if (afs) { items.push({ t, type: "song", id: afs.id, part: part.name }); lastPlayed.set(afs.id, wd * DAY + t); t += afs.duration + GAP; afterHourSong.add(afs.id); }
          nextHour = (Math.floor(t / 3600) + 1) * 3600;
          continue;
        }
      }
      const prevHour = items.length && items[items.length - 1].hour;
      // никогда не вплотную к другому спо́ту/рекламе: если рядом позывной или блок — ждём следующую песню
      const xk = afterProg ? -1 : XSL.findIndex((_, k) => t >= nextXs[k]);
      if (xk >= 0) {
        const X = XSL[xk], x = X.items[X.i % X.items.length];
        const end = t + x.duration + GAP, prev = items[items.length - 1];
        const near = (prev && prev.type === "spot") || (SP && end >= nextSpot) || abToday.some(b => !b.done && b.at <= end) || end > Math.min(remPend + t, hard);
        if (!near) {
          X.i++;
          items.push({ t, type: "spot", id: x.id, part: part.name });
          t = end;
          nextXs[xk] += X.everyMin * 60;
          continue;
        }
      }
      // spots.everySongs: позывной после каждых N песен (вместо «каждые everyMin минут»)
      const spotDue = SP && (SP.everySongs ? songsSinceSpot(items) >= SP.everySongs : t >= nextSpot);
      if (SP && !progQ.length && !afterProg && !prevHour && spotDue && (S.spots.items[0].duration || 20) + GAP <= rem) { // позывной станции каждые N минут (или N песен), между треками
        const night = part.instrumental >= (S.spots.calmFrom ?? 0.6);
        const set = night ? calmSpots : SP.items;
        const sp = set[(night ? calmI++ : dayI++) % set.length];
        items.push({ t, type: "spot", id: sp.id, part: part.name });
        t += sp.duration + GAP;
        nextSpot = (Math.floor(t / (SP.everyMin * 60)) + 1) * SP.everyMin * 60;
        continue;
      }
      const target = list.length ? part.a + len * (k + 0.5) / list.length : Infinity;
      const due = k < list.length && since >= minSongs && (t >= target - 120 || since >= maxSongs + 3);
      if (due && t + list[k].duration <= part.b + 300) {
        const p = list[k++];
        items.push({ t, type: "podcast", id: p.id, part: part.name, rerun: seenToday.has(p.id) });
        seenToday.add(p.id);
        t += p.duration + GAP; since = 0;
        continue;
      }
      const abs = wd * DAY + t;
      // после блока передачи — всегда песня (не инструментал)
      let s = chooseSong(afterProg ? { ...part, instrumental: 0, pattern: null } : part, abs, slot++);
      const ft = ftToday.find(f => t >= f.a - 60 && t < f.b && f.q.length);
      if (ft && !ft.prevFt && (!ft.spread || t >= ft.a + (ft.b - ft.a) * ft.done / ft.n - 60)) {
        const x = ft.q.shift(); ft.prevFt = true; ft.done++;
        lastPlayed.set(x.id, abs); plays.set(x.id, (plays.get(x.id) || 0) + 1);
        items.push({ t, type: "song", id: x.id, part: part.name });
        t += x.duration + GAP; since++; afterProg = false;
        continue;
      }
      if (ft) ft.prevFt = false;
      if (rem < 480) {
        // подгоняем последние песни перед выпуском: одна закрывает зазор, либо оставляет место ещё для одной
        const fresh = x => capOk(x) && (abs - (lastPlayed.get(x.id) ?? -1e9)) >= sepSec / 2;
        let fit = pool.filter(x => fresh(x) && x.duration + GAP <= rem && x.duration + GAP >= rem - 15);
        if (!fit.length) fit = pool.filter(x => capOk(x) && x.duration + GAP <= rem && x.duration + GAP >= rem - 15); // точно в срок важнее свежести
        // перед фиксированным: остаток после песни либо большой (ещё несколько песен), либо закрывается одной песней точно — иначе оно началось бы раньше
        const closes = r => !(pend && remPend === rem) || r >= 300 || pool.some(y => y.duration + GAP <= r && y.duration + GAP >= r - 15);
        if (!fit.length) fit = pool.filter(x => fresh(x) && x.duration + GAP <= rem - 120 && closes(rem - x.duration - GAP));
        if (!fit.length && pend && remPend === rem) fit = pool.filter(x => fresh(x) && x.duration + GAP < rem - 15 && closes(rem - x.duration - GAP));
        if (!fit.length && pend && remPend === rem) fit = pool.filter(x => capOk(x) && x.duration + GAP < rem - 15 && closes(rem - x.duration - GAP));
        if (fit.length) s = pickWeighted(fit, x => moodW(part, x.mood) * (S.rules.varietyPower ? freshW(x) : 1));
        else if (s.duration + GAP <= rem - 90) { /* выбранная песня тоже подходит */ }
        else if (!(pend && remPend === rem)) break; // до передачи осталось меньше песни: она начнётся чуть раньше
        else { pend.done = true; if (pend.at - t <= 20) t = pend.at; t = pushFix(items, pend, t, part, wd); since = 0; continue; }
      }
      // S.trackIntros: [{track, spot}] — спот звучит прямо перед этим треком, где бы тот ни стоял (если помещается)
      const intro = (S.trackIntros || []).find(x => x.track === s.id);
      if (intro && intro.spot.duration + GAP + s.duration + GAP <= rem) { items.push({ t, type: "spot", id: intro.spot.id, part: part.name }); t += intro.spot.duration + GAP; }
      lastPlayed.set(s.id, abs); plays.set(s.id, (plays.get(s.id) || 0) + 1);
      recentWorlds.push(s.world); if (recentWorlds.length > 5) recentWorlds.shift();
      items.push({ t, type: "song", id: s.id, part: part.name });
      t += s.duration + GAP; since++; afterProg = false;
    }
    if (k < list.length) console.warn(`день ${wd}, «${part.name}»: не поместилось ${list.length - k} выпуск(ов)`);
  }
  days.push({ weekday: wd, items });
}

// S.music.swaps: разовая замена трека в готовой сетке, без пересчёта остального дня
// {day, at:"HH:MM", from:id, to:id}: первый from не раньше at; следующие элементы сдвигаются на разницу длительностей до ближайшего фиксированного/конца часа
for (const w of (S.music.swaps || [])) {
  const d = days.find(x => x.weekday === w.day); if (!d) continue;
  const at = hm(w.at), i = d.items.findIndex(x => x.t >= at && x.id === w.from);
  const to = music.find(x => x.id === w.to), fr = music.find(x => x.id === w.from);
  if (i < 0 || !to || !fr) { console.warn("swap не найден:", w.from, "→", w.to); continue; }
  d.items[i].id = to.id; pool.includes(to) || pool.push(to);
  const delta = to.duration - fr.duration;
  const stop = d.items.findIndex((x, k) => k > i && FIX.some(f => f.days.includes(w.day) && Math.abs(f.at - x.t) < 1));
  for (let k = i + 1; k < (stop < 0 ? d.items.length : stop); k++) d.items[k].t += delta;
}

// ---------- запись ----------
// если подкастов для части нет (пока не записаны), берём описание без них: descNoPodcasts
for (const p of parts) if (p.descNoPodcasts && !days.some(d => d.items.some(i => i.part === p.name && i.type === "podcast"))) p.desc = p.descNoPodcasts;
const used = new Set(days.flatMap(d => d.items.map(i => i.id)));
const library = {};
for (const x of [...pool, ...intlPool, ...FIX.filter(f => f.type === "song").map(f => f.real || f.p), ...FIX.flatMap(f => (f.seq || []).filter(x => x.type === "song").map(x => x.p)), ...progTracks, ...music.filter(t => (S.specials || []).some(sp => (sp.tracks || []).includes(t.id)))]) if (used.has(x.id)) library[x.id] = { title: x.title, artist: x.artist, from: (x.discNames && x.discNames[S.lang]) || x.disc, voice: x.voice, duration: x.duration, src: x.src };
// речь в передачах (voice "talk") показывается как выпуск, а не как песня
for (const x of progTracks) if (x.voice === "talk" && library[x.id]) library[x.id] = { title: x.title, from: x.series, issue: x.issue, desc: x.desc, duration: x.duration, src: x.src };
for (const b of AB) for (const x of b.ads) if (used.has(x.id)) library[x.id] = { title: S.name, from: (b.label || S.strings.spot) + " · " + x.music, voice: "spot", duration: x.duration, src: x.src };
for (const b of AB) for (const x of b.songs) if (used.has(x.id) && !library[x.id]) library[x.id] = { title: x.title, artist: x.artist, from: (x.discNames && x.discNames[S.lang]) || x.disc, voice: x.voice, duration: x.duration, src: x.src };
for (const X of XSL) for (const x of X.items) if (used.has(x.id)) library[x.id] = { title: S.name, from: S.strings.spot + " · " + x.music, voice: "spot", duration: x.duration, src: x.src };
for (const id of afterHourSong) { const x = music.find(m => m.id === id); if (x && used.has(id) && !library[id]) library[id] = { title: x.title, artist: x.artist, from: (x.discNames && x.discNames[S.lang]) || x.disc, voice: x.voice, duration: x.duration, src: x.src }; }
for (const x of (S.trackIntros || []).map(i => i.spot)) if (used.has(x.id)) library[x.id] = { title: S.name, from: S.strings.spot + " · " + x.music, voice: "spot", duration: x.duration, src: x.src };
if (HS) for (const x of HS.items) if (used.has(x.id)) library[x.id] = { title: S.name, from: S.strings.spot + " · " + x.music, voice: "spot", duration: x.duration, src: x.src };
if (SP) for (const x of SP.items) if (used.has(x.id)) library[x.id] = { title: S.name, from: S.strings.spot + " · " + x.music, voice: "spot", duration: x.duration, src: x.src };
for (const p of [...eps, ...FIX.filter(f => f.type === "podcast").map(f => f.real || f.p)]) if (used.has(p.id)) library[p.id] = { title: p.title, from: p.series, issue: p.issue, desc: p.desc, duration: p.duration, src: p.src };

// переводы названий для станции (stations/<id>/translations.json): названия, исполнители, диски
const TR = fs.existsSync(`${dir}/translations.json`) ? JSON.parse(fs.readFileSync(`${dir}/translations.json`, "utf8")).names : {};
for (const x of Object.values(library)) for (const k of ["title", "artist", "from"]) if (x[k] && TR[x[k]]) x[k] = TR[x[k]];
if (S.lang !== "ru") for (const x of Object.values(library)) for (const k of ["title", "artist", "from"]) if (x[k] && /[а-яё]/i.test(x[k])) console.warn(`без перевода (${k}): ${x[k]} → добавьте в ${dir}/translations.json`);

const out = {
  station: S.id, name: S.name, timezone: S.timezone,
  note: "Сгенерировано tools/build-schedule.mjs — не редактировать вручную",
  dayparts: parts.map(p => ({ from: p.from, to: p.to, name: p.name, desc: p.desc })),
  days: days.map(d => ({ weekday: d.weekday, ...(dayPartsByDay[d.weekday] !== parts ? { dayparts: dayPartsByDay[d.weekday].map(p => ({ from: p.from, to: p.to, name: p.name, desc: p.desc })) } : {}), items: d.items.map(i => i.hl ? [i.t, i.id, i.rerun ? 1 : 0, 1] : i.rerun ? [i.t, i.id, 1] : [i.t, i.id]) })),
  library,
};
fs.writeFileSync(`${dir}/schedule.json`, JSON.stringify(out) + "\n");

const W = S.strings.weekdays;
// подписи для schedule.md: strings.md в station.json (по умолчанию — по-русски)
const D = Object.assign({ title: "программа передач", library: "Фонотека станции", tracks: "треков", songs: "песен", instrumentals: "инструменталов", music: "музыки", podcasts: "подкастов", grid: "Сетка", time: "Время", show: "Передача", what: "Что звучит", h: "ч", min: "мин" }, S.strings.md || {});
const hhmm = m => Math.floor(m / 60) + " " + D.h + " " + Math.round(m % 60) + " " + D.min;
let md = `# ${S.name} — ${D.title}\n\n${S.tagline}. ${S.strings.timeNote}.\n\n`;
md += `${D.library}: ${pool.length} ${D.tracks} (${pool.filter(x => x.voice === "song").length} ${D.songs}, ${pool.filter(x => x.voice === "instrumental").length} ${D.instrumentals}), ${hhmm(pool.reduce((a, x) => a + x.duration, 0) / 60)} ${D.music}; ${D.podcasts}: ${eps.length}.\n\n`;
md += `## ${D.grid}\n\n| ${D.time} | ${D.show} | ${D.what} |\n|---|---|---|\n`;
for (const p of parts) md += `| ${p.from}–${p.to} | **${p.name}** | ${p.desc} |\n`;
for (const d of [1, 2, 3, 4, 5, 6, 0].map(i => days[i])) {
  md += `\n## ${W[d.weekday]}\n`;
  let cur = "";
  for (const i of d.items) {
    if (i.part !== cur) { cur = i.part; md += `\n**${cur}**\n\n`; }
    const x = library[i.id];
    if (i.type === "spot") { md += `- ${clock(i.t)} 📻 _${x.from}_\n`; continue; }
    md += i.type === "podcast"
      ? `- ${clock(i.t)} 🎙 **${x.from || S.strings.podcast}: «${x.title}»**${i.rerun ? " (" + S.strings.rerun + ")" : ""} (${mmss(x.duration)})\n`
      : `- ${clock(i.t)} ${x.voice === "song" ? "♪" : "𝄞"} ${x.title}${x.artist ? " — " + x.artist : ""} · _${x.from}_ (${mmss(x.duration)})\n`;
  }
}
fs.writeFileSync(`${dir}/schedule.md`, md);

const songs = days[1].items.filter(i => i.type === "song").length;
console.log(`позывных в понедельник: ${days[1].items.filter(i => i.type === "spot").length}`);
console.log(`фонотека: ${pool.length}, подкасты: ${eps.length} (больших ${bigEps.length}/${bigSlots} мест, коротких ${shortEps.length}${S.podcasts.repeatShort ? "×2" : ""}/${shortSlots} мест)`);
console.log(`в понедельник: ${songs} треков, ${days[1].items.filter(i => i.type === "podcast").length} подкастов; использовано разных треков за неделю: ${[...used].filter(x => library[x] && library[x].voice && library[x].voice !== "spot").length}`);
