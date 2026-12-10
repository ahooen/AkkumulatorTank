// nibe_stillarkiv – tar vare på brønnens stillstandsmålinger og døgnhistorikk uten aldersgrense.
//
// 1.0 (10.12.2026)
// Hvorfor: brønntilpasningen i dashbordet trenger stillstandsmålinger for å skille T₀ fra motstanden. Uten dem
// underkjennes tilpasningen og T₀ faller ≈ 1 K (eksport 10.12: 8,97 → 8,00 °C). nibe_bronn 1.3 holder dem i
// nibe_trt_history (60 døgn) og så i nibe_trt_arkiv (ARKIV_DAYS = 120 døgn i alt, eldste døgn ut først). Arkivet har
// ingen sikkerhetskopi: kan det ikke leses, starter nibe_bronn tomt og skriver over det ved neste arkivering. Alle
// målingene per 10.12 er fra 2.–21.10.2026. Dette scriptet holder en egen kopi i Logic-variabelen nibe_trt_stillarkiv,
// som dashbordet (v64) leser i tillegg til nibe_trt_arkiv, og tar vare på døgnhistorikken. nibe_bronn endres ikke.
//
// Hva det gjør, hver kjøring (flow én gang i døgnet er nok, se nederst):
//  1. Leser nibe_trt_arkiv og nibe_trt_history (bare lesing).
//  2. Lager kandidatblokker: hver blokk i nibe_trt_arkiv, og hver sammenhengende rekke døgn i vinduet med minst
//     MIN_STILL stillstandspunkt, med FORAN døgn foran (dashbordet hopper over de første 48 t i hver periode)
//     og ett døgn etter.
//  3. En kandidat erstatter lagrede blokker den overlapper bare hvis den har minst like mange stillstandspunkt som
//     dem til sammen. Slik vinner den største versjonen, og en blokk som er i ferd med å rulle ut av vinduet
//     (og derfor er avkortet), overskriver aldri en fullstendig kopi.
//  4. Døgnhistorikken (nibe_trt_history.hist, W/m·10 per døgn) flettes inn dag for dag, så uttaket før hver blokk
//     er kjent selv om nibe_bronn en gang skulle kutte historikken. ≈ 1,5 kB per år.
//  5. Skriver bare når noe er endret, og bare når den nye verdien kan leses tilbake. Lagrede blokker forsvinner
//     aldri, unntatt når taket MAKS_BYTES nås: da går eldste blokk ut først, og nyeste beholdes alltid.
//
// Sikkerhet:
//  – Kan lese en ødelagt nibe_trt_stillarkiv: da skrives ingenting, og det sendes ett varsel per døgn.
//  – Forrige gyldige verdi ligger i globalen nibe_stillarkiv_forrige (Homeys sikkerhetskopi tar den med).
//  – Blokker går ut bare når taket nås, og da eldste først. Dashbordet bruker uansett bare de 6 nyeste periodene
//    (WELL.maksSeg), så taket (≈ 140 stillstandsdøgn) holder i mange år med én måling i året.
//  – Argumentet «test» regner uten å skrive og svarer med det som ville blitt skrevet.
//  – Skriver aldri til pumpa og ikke til variabler andre script eier.
//  – Status i globalen nibe_stillarkiv_status, og t (sist kjørt) i variabelen. Dashbordet varsler når t er over 3 døgn gammel.
//
// Oppsett: lim inn som nytt HomeyScript «nibe_stillarkiv». Lag en flow i mappa «Akkumulatortank»:
//   Når: «Hver dag kl. 04:17» (tidspunktet er likegyldig)  →  Så: HomeyScript «Kjør nibe_stillarkiv».
// Kjør scriptet én gang for hånd etterpå. Variabelen nibe_trt_stillarkiv lages første gang.

const VERSJON = '1.0';
const KILDE_ARKIV = 'nibe_trt_arkiv', KILDE_VINDU = 'nibe_trt_history', MAAL = 'nibe_trt_stillarkiv';
const MIN_STILL = 20;          // stillstandspunkt (kvarter) for at et døgn i vinduet regnes som stillstandsdøgn
const FORAN = 2, ETTER = 1;    // døgn med før og etter stillstandsdøgnene
const MAKS_BYTES = 200000;     // tak på variabelen (≈ 14 kB per 10 døgn; nibe_trt_history er ≈ 130 kB)
const MAKS_HIST_DOGN = 366 * 30;
const DAG = 86400000, BIN = 900;
const TEST = (typeof args !== 'undefined' && Array.isArray(args) ? args.join(' ') : String(args || '')).includes('test');

const parse = v => { if (!v || typeof v.value !== 'string' || !v.value) return null; try { return JSON.parse(v.value); } catch (_) { return undefined; } };
const gyldig = b => b && Number.isFinite(b.base) && (b.binSec || BIN) === BIN && Array.isArray(b.q) && b.q.length > 0
  && Array.isArray(b.pts) && Array.isArray(b.still);
const spenn = b => [b.base, b.base + b.q.length * BIN * 1000];
const nStill = b => b.still.length;
const klipp = b => ({ base: b.base, binSec: BIN, q: b.q, pts: b.pts, still: b.still });

async function varsle(tekst) {
  const sist = global.get('nibe_stillarkiv_varslet') || 0;
  if (TEST || Date.now() - sist < DAG) return;
  global.set('nibe_stillarkiv_varslet', Date.now());
  try { await Homey.notifications.createNotification({ excerpt: 'NIBE: ' + tekst }); }   // som nibe_bronn 1.3
  catch (e) { log('varsel feilet: ' + e.message); }
}

// Sammenhengende rekker av stillstandsdøgn i vinduet → blokker i arkivformatet (indeksene regnes fra blokkens base)
function vinduBlokker(t) {
  if (!t || !Array.isArray(t.q) || !Array.isArray(t.still) || !Number.isFinite(t.base) || (t.binSec || BIN) !== BIN) return [];
  const D = 96, nD = Math.floor(t.q.length / D), per = new Array(nD).fill(0);
  for (const p of t.still) if (Array.isArray(p) && p[0] >= 0 && p[0] < nD * D) per[Math.floor(p[0] / D)]++;
  const ut = [];
  for (let d = 0; d < nD; ) {
    if (per[d] < MIN_STILL) { d++; continue; }
    let e = d; while (e + 1 < nD && per[e + 1] >= MIN_STILL) e++;
    const a = Math.max(0, d - FORAN) * D, z = Math.min(nD, e + 1 + ETTER) * D;
    // Ikke ta med en rekke som ennå kan vokse (stillstand siste døgn): den tas neste gang
    if (e + 1 + ETTER <= nD) {
      const fl = p => Array.isArray(p) && p[0] >= a && p[0] < z;
      ut.push({ base: t.base + a * BIN * 1000, binSec: BIN, q: t.q.slice(a, z),
                pts: t.pts.filter(fl).map(p => [p[0] - a, ...p.slice(1)]),
                still: t.still.filter(fl).map(p => [p[0] - a, ...p.slice(1)]) });
    }
    d = e + 1;
  }
  return ut;
}

function flettHist(gammel, ny) {
  const kart = new Map();
  const inn = (h, over) => {
    if (!h || !Array.isArray(h.q) || !Number.isFinite(h.base)) return;
    h.q.forEach((v, k) => { const t = h.base + k * DAG; if (v !== null && Number.isFinite(v) && (over || !kart.has(t))) kart.set(t, v); });
  };
  inn(gammel, false); inn(ny, true);
  if (!kart.size) return gammel || null;
  const ts = [...kart.keys()].sort((a, b) => a - b);
  let base = ts[0];
  if (ts.length > MAKS_HIST_DOGN) base = ts[ts.length - MAKS_HIST_DOGN];
  const n = Math.round((ts[ts.length - 1] - base) / DAG) + 1, q = new Array(n).fill(null);
  for (const t of ts) { const k = Math.round((t - base) / DAG); if (k >= 0) q[k] = kart.get(t); }
  return { base, q };
}

async function kjor() {
  const vars = Object.values(await Homey.logic.getVariables());
  const finn = n => vars.find(v => v && v.name === n);
  const vArkiv = finn(KILDE_ARKIV), vVindu = finn(KILDE_VINDU), vMaal = finn(MAAL);
  const arkiv = parse(vArkiv), vindu = parse(vVindu);
  let lagret = vMaal ? parse(vMaal) : null;
  if (lagret === undefined || (lagret && (lagret.v !== 1 || !Array.isArray(lagret.blokker)))) {
    await varsle('nibe_trt_stillarkiv kan ikke leses. Ingenting er skrevet. Forrige gyldige ligger i globalen nibe_stillarkiv_forrige.');
    return { ok: false, grunn: 'ødelagt ' + MAAL };
  }
  if (!lagret) lagret = { v: 1, versjon: VERSJON, t: 0, hist: null, blokker: [] };

  const kand = [];
  if (arkiv && Array.isArray(arkiv.blokker)) for (const b of arkiv.blokker) if (gyldig(b) && nStill(b) > 0) kand.push(klipp(b));
  if (vindu && vindu.v === 2) kand.push(...vinduBlokker(vindu));

  let blokker = lagret.blokker.filter(gyldig), endret = blokker.length !== lagret.blokker.length;
  const logg = [];
  for (const k of kand) {
    const [a, z] = spenn(k);
    const over = blokker.filter(b => { const [x, y] = spenn(b); return a < y && x < z; });
    const sum = over.reduce((s, b) => s + nStill(b), 0);
    const lik = over.length === 1 && over[0].base === k.base && over[0].q.length === k.q.length && nStill(over[0]) === nStill(k);
    if (lik) continue;
    // Flere punkt vinner. Like mange: lengre vinner, og like lang vinner hvis den slår sammen flere blokker til én.
    const sumQ = over.reduce((s, b) => s + b.q.length, 0);
    if (nStill(k) > sum || (nStill(k) === sum && (k.q.length > sumQ || (k.q.length === sumQ && over.length > 1)))) {
      blokker = blokker.filter(b => !over.includes(b)).concat([k]);
      endret = true;
      logg.push(`ny blokk ${new Date(a).toISOString().slice(0, 10)}–${new Date(z).toISOString().slice(0, 10)}: ${nStill(k)} stillstandspunkt (erstatter ${over.length})`);
    }
  }
  blokker.sort((x, y) => x.base - y.base);

  const hist = flettHist(lagret.hist, vindu && vindu.hist);
  if (JSON.stringify(hist) !== JSON.stringify(lagret.hist)) endret = true;

  let ut = { v: 1, versjon: VERSJON, t: Date.now(), hist, blokker };
  let tekst = JSON.stringify(ut);
  while (tekst.length > MAKS_BYTES && ut.blokker.length > 1) {
    const b = ut.blokker.shift(); endret = true;
    logg.push('tak nådd, eldste blokk ut: ' + new Date(b.base).toISOString().slice(0, 10));
    tekst = JSON.stringify(ut);
  }
  // t oppdateres minst én gang i døgnet, så dashbordet ser at scriptet går
  const skriv = endret || Date.now() - (lagret.t || 0) > 20 * 3600000;
  const sammendrag = { ok: true, versjon: VERSJON, skrevet: skriv && !TEST, blokker: ut.blokker.length,
    stillstand: ut.blokker.reduce((s, b) => s + nStill(b), 0), dogn: Math.round(ut.blokker.reduce((s, b) => s + b.q.length, 0) / 96),
    histDogn: hist ? hist.q.length : 0, bytes: tekst.length, logg };
  if (TEST) return sammendrag;
  if (skriv) {
    if (vMaal && typeof vMaal.value === 'string' && vMaal.value) global.set('nibe_stillarkiv_forrige', vMaal.value);
    if (vMaal) await Homey.logic.updateVariable({ id: vMaal.id, variable: { value: tekst } });
    else await Homey.logic.createVariable({ variable: { name: MAAL, type: 'string', value: tekst } });
    // Les tilbake: variabler har en ukjent lengdegrense i Homey
    const kontroll = Object.values(await Homey.logic.getVariables()).find(v => v && v.name === MAAL);
    if (!kontroll || kontroll.value !== tekst) {
      await varsle('nibe_trt_stillarkiv ble ikke lagret riktig (' + tekst.length + ' tegn). Senk MAKS_BYTES i nibe_stillarkiv.');
      return { ...sammendrag, ok: false, grunn: 'tilbakelesing feilet' };
    }
  }
  return sammendrag;
}

let svar;
try { svar = await kjor(); }
catch (e) { svar = { ok: false, grunn: e.message }; await varsle('nibe_stillarkiv feilet: ' + e.message); }
global.set('nibe_stillarkiv_status', JSON.stringify({ t: Date.now(), ...svar, logg: undefined }));
log(JSON.stringify(svar));
return svar;
