/* Fragebogenformular der Praxis – läuft vollständig im Browser.
 * Antworten verlassen das Gerät nur verschlüsselt (ECDH P-256 + AES-GCM),
 * als QR-Karte oder Briefdatei, die die Patientin selbst verschickt.
 * Es gibt keinen Server, der Antworten empfängt.
 */
(function () {
  "use strict";
  const CFG = window.FB_CONFIG;
  const app = document.getElementById("app");
  const te = new TextEncoder(), td = new TextDecoder();
  const EPOCH = Date.UTC(2020, 0, 1);
  const NR_ALPHABET = "ACDEFHJKLMNPRTUVWXY34679";
  // Nur in der lokalen Vorschau (Programm "Klinische Fragebögen") vorhanden, nie auf GitHub
  const API = location.pathname.replace(/formular\/[^/]*$/, "") + "api/";
  let VORSCHAU = false;
  let ZEIGE_OFFEN = false;   // nach »Fast geschafft«: offene Fragen rot markieren und direkt von einer zur nächsten springen

  // ---------- Hilfsfunktionen ----------
  const b64u = {
    enc(bytes) {
      let s = ""; bytes.forEach(b => s += String.fromCharCode(b));
      return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    },
    dec(str) {
      str = str.replace(/-/g, "+").replace(/_/g, "/");
      while (str.length % 4) str += "=";
      const bin = atob(str); const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    }
  };
  function concat(...arrs) {
    const n = arrs.reduce((s, a) => s + a.length, 0); const out = new Uint8Array(n); let o = 0;
    arrs.forEach(a => { out.set(a, o); o += a.length; }); return out;
  }
  async function sha256(bytes) { return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)); }
  function hex(bytes) { return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join(""); }
  function esc(s) { const d = document.createElement("div"); d.textContent = s; return d.innerHTML; }
  function lokalISO(d) {
    const p = n => String(n).padStart(2, "0"); const off = -d.getTimezoneOffset();
    const sign = off >= 0 ? "+" : "-"; const a = Math.abs(off);
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${sign}${p(Math.floor(a / 60))}:${p(a % 60)}`;
  }
  function datumText(d) {
    const p = n => String(n).padStart(2, "0");
    return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} um ${p(d.getHours())}:${p(d.getMinutes())} Uhr`;
  }
  const speicher = {
    get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } },
    del(k) { try { localStorage.removeItem(k); } catch (e) { } }
  };
  // ---------- Zwischenstand verschlüsselt auf dem Gerät (Birgit, 20.12.2026) ----------
  // Der Schlüssel wird aus dem geheimen Teil des Links abgeleitet (er liegt nur im Link, nie im Speicher des Geräts).
  // Wer das Gerät ohne den Link in die Hände bekommt, sieht nur Zeichensalat. Der Zwischenstand verfällt automatisch
  // TAGE_ZWISCHENSTAND Tage nach der letzten Änderung, spätestens mit dem Ablauf des Links.
  const TAGE_ZWISCHENSTAND = 14;
  let TRESOR = null, SCHREIBKETTE = Promise.resolve(), LETZTE = null;
  async function tresorSchluessel(l) {
    const roh = concat(te.encode("fb-zwischenstand-v1"), l.linkId, ...l.tests.map(t => concat(te.encode(t.id), t.key)));
    return crypto.subtle.importKey("raw", await sha256(roh), "AES-GCM", false, ["encrypt", "decrypt"]);
  }
  function verfallsZeit() {
    let bis = Date.now() + TAGE_ZWISCHENSTAND * 86400000;
    if (L && L.ablauf) bis = Math.min(bis, L.ablauf.getTime() + 86400000);
    return bis;
  }
  async function tresorLesen(k) {
    const roh = speicher.get(k);
    if (!roh) return null;
    if (roh.v === 2 && roh.iv && roh.c) {
      if (Date.now() > roh.bis) { speicher.del(k); return null; }
      if (!TRESOR) return null;
      try {
        const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: b64u.dec(roh.iv), additionalData: te.encode(k) }, TRESOR, b64u.dec(roh.c));
        return JSON.parse(td.decode(new Uint8Array(pt)));
      } catch (e) { return null; }
    }
    // Älterer, noch unverschlüsselter Zwischenstand: weiter lesbar, wird beim nächsten Speichern verschlüsselt
    return roh;
  }
  async function tresorSchreiben(k, wert) {
    if (!TRESOR) return speicher.set(k, wert);   // Vorschau der Therapeutin: keine Patientendaten
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const c = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: te.encode(k) }, TRESOR, te.encode(JSON.stringify(wert))));
    return speicher.set(k, { v: 2, iv: b64u.enc(iv), c: b64u.enc(c), bis: verfallsZeit() });
  }
  function tresorAufraeumen() {
    // Abgelaufene Zwischenstände aller Links entfernen; alte unverschlüsselte nach TAGE_ZWISCHENSTAND Tagen
    try {
      const jetzt = Date.now(), weg = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k || !/^fb(vorschau)?\./.test(k) || k === "fb.test") continue;
        let o = null; try { o = JSON.parse(localStorage.getItem(k)); } catch (e) { weg.push(k); continue; }
        if (!o) continue;
        if (o.v === 2) { if (jetzt > o.bis) weg.push(k); continue; }
        const start = Date.parse(o.b || "") || 0;
        if (start && jetzt - start > TAGE_ZWISCHENSTAND * 86400000) weg.push(k);
      }
      weg.forEach(k => localStorage.removeItem(k));
    } catch (e) { /* Speicher nicht verfügbar */ }
  }
  function zwischenstandLoeschen() {
    speicher.del(KEY); speicher.del(KEY + ".letzte"); ZUSTAND = null; LETZTE = null;
  }

  function zeige(html) { app.innerHTML = html; window.scrollTo(0, 0); }
  function meldung(titel, text) {
    zeige(`<div class="karte"><h1>${esc(titel)}</h1><p>${esc(text)}</p></div>`);
  }

  // ---------- Link lesen ----------
  // #f1.<base64url>: Version | Link-ID (12) | Ablauf (Tage seit 2020, u16) | Praxisschlüssel (65) | Tests
  function linkLesen(hash) {
    if (hash.startsWith("#r1.")) return { modus: "rueckgabe" };
    if (hash.startsWith("#vorschau=")) return { modus: "vorschau", id: decodeURIComponent(hash.slice(10)) };
    if (!hash.startsWith("#f1.")) return null;
    let roh = hash.slice(4), probe = false;
    if (roh.endsWith("~p")) { probe = true; roh = roh.slice(0, -2); }
    const b = b64u.dec(roh); let o = 0;
    if (b[o++] !== 1) return null;
    const linkId = b.slice(o, o + 12); o += 12;
    const ablaufTage = (b[o] << 8) | b[o + 1]; o += 2;
    const pub = b.slice(o, o + 65); o += 65;
    const n = b[o++]; const tests = [];
    for (let i = 0; i < n; i++) {
      const len = b[o++]; const id = td.decode(b.slice(o, o + len)); o += len;
      const key = b.slice(o, o + 16); o += 16; tests.push({ id, key });
    }
    if (o !== b.length || pub[0] !== 4) return null;
    return { modus: "formular", linkId, linkIdText: b64u.enc(linkId), ablauf: new Date(EPOCH + ablaufTage * 86400000), pub, tests, probe };
  }

  async function testLaden(t) {
    const r = await fetch(`t/${encodeURIComponent(t.id)}.bin`, { cache: "no-cache" });
    if (!r.ok) throw new Error("Test nicht gefunden");
    const buf = new Uint8Array(await r.arrayBuffer());
    const key = await crypto.subtle.importKey("raw", t.key, "AES-GCM", false, ["decrypt"]);
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: buf.slice(0, 12) }, key, buf.slice(12));
    const def = JSON.parse(td.decode(new Uint8Array(pt)));
    def._key = t.id; def._schluessel = t.key; return def;
  }

  async function istGesperrt(linkId) {
    try {
      const r = await fetch("sperrliste.json", { cache: "no-store" });
      if (!r.ok) return false;
      const liste = (await r.json()).gesperrt || [];
      const h = hex(await sha256(linkId)).slice(0, 16);
      return liste.includes(h);
    } catch (e) { return false; }
  }

  // ---------- Ablauf in Schritte zerlegen ----------
  // Birgit (27.12.2026): Bei mehreren aneinandergereihten Fragebögen nicht mehr jede Frage einzeln, sondern ein Bogen je
  // Seite. Wenn-dann-Regeln:
  //   - nur ein Fragebogen im Link            -> wie bisher (bis 20 Fragen einzeln, längere als Liste)
  //   - zwei oder mehr Fragebögen             -> jeder Bogen auf EINE Seite, der nächste Bogen auf die nächste
  //   - ein Bogen hat mehr als SEITE_MAX      -> auf möglichst wenige, etwa gleich lange Seiten verteilt
  //     (Fragen mit ganzen Antwortsätzen, z. B. BDI-II, und Mehrfachauswahlen zählen doppelt, weil sie mehr Platz brauchen)
  //   - Abschnitt nur unter einer Bedingung   -> eigene Seite, damit er übersprungen werden kann
  //   - Folgefragen                           -> immer auf derselben Seite wie ihre Hauptfrage
  const SEITE_MAX = 30;
  function seitenBauen(def, kopf) {
    const seiten = []; let folge = [], bedingt = null;
    const schluss = () => {
      if (!folge.length) return;
      const gesamt = folge.reduce((n, e) => n + e.gewicht, 0), zahl = Math.max(1, Math.ceil(gesamt / SEITE_MAX)), ziel = gesamt / zahl;
      let seite = [], summe = 0, vorher = 0;
      const ab = bedingt ? { wenn: bedingt } : {};
      const legen = () => { if (seite.length) seiten.push({ typ: "seite", def, kopf, ab, elemente: seite }); seite = []; };
      folge.forEach((e, k) => {
        const rest = e.gewicht / 2;
        if (seite.length && !e.haengt && seiten.length - vorher < zahl - 1 && summe + rest > ziel * (seiten.length - vorher + 1)) legen();
        seite.push(e); summe += e.gewicht;
      });
      legen(); folge = [];
    };
    def.abschnitte.forEach(ab => {
      const w = ab.wenn || null;
      if (ab.gruppe) { schluss(); if (ab.einleitung) seiten.push({ typ: "intro", def, kopf, text: ab.einleitung, titel: "", ab }); seiten.push({ typ: "gruppe", def, kopf, ab }); return; }
      if (w || bedingt) { schluss(); }
      bedingt = w;
      const felder = (ab.zusatz || []).map(f => ({ ab, feld: f, gewicht: 1 }));
      const fragen = ab.items.map(it => ({ ab, item: it, haengt: !!it.nur_wenn, gewicht: it.nur_wenn ? .7 : typOf(it) === "mehrfach" || eigeneSaetze(def, it) ? 2 : 1 }));
      const alle = ab.zusatz_nach ? fragen.concat(felder) : felder.concat(fragen);
      if (!alle.length && ab.einleitung) alle.push({ ab, gewicht: 0 });
      if (alle.length) alle[0].beginn = true;
      folge = folge.concat(alle);
    });
    schluss();
    const eigene = seiten.filter(x => x.typ === "seite"); eigene.forEach((x, k) => { x.nr = k + 1; x.von = eigene.length; });
    return seiten;
  }

  function schritteBauen(tests) {
    const s = [];
    const mehrere = tests.filter(d => d.art !== "vertrag").length > 1;
    tests.forEach((def, ti) => {
      const kopf = tests.length > 1 ? `Bogen ${ti + 1}/${tests.length}` : "";
      if (mehrere && def.art !== "vertrag") { s.push(...seitenBauen(def, kopf)); return; }
      def.abschnitte.forEach(ab => {
        if (ab.einleitung) s.push({ typ: "intro", def, kopf, text: ab.einleitung, titel: ab.gruppe ? "" : ab.titel, ab });
        if (ab.gruppe) { s.push({ typ: "gruppe", def, kopf, ab }); return; }
        const zusatzSchritte = () => (ab.zusatz || []).forEach(f => s.push({ typ: f.typ, def, kopf, feld: f }));
        if (!ab.zusatz_nach) zusatzSchritte();   // zusatz_nach: Zusatzfragen nach den Items (z. B. VDS27 »Mein wichtigstes Bedürfnis …«)
        if (!ab.items.length) { if (ab.zusatz_nach) zusatzSchritte(); return; }
        // Birgit (20.12.2026): Bögen mit mehr als 20 Fragen als eine scrollbare Liste (wie PsyDix), der nächste Bogen auf der nächsten Seite
        // Ausnahme (24.12.2026): Fragen mit eigenen Antwortsätzen (BDI-II, DIKJ …) sind als Liste mit Zahlenknöpfen nicht lesbar
        const lang = alleItems(def).filter(it => typOf(it) === "skala").length > 20 && !ab.items.some(it => eigeneSaetze(def, it));
        if (def.darstellung === "block" || (lang && def.darstellung !== "immer_einzeln")) {
          let gruppe = [];
          const fertig = () => { if (gruppe.length) { s.push({ typ: "block", def, kopf, ab: Object.assign({}, ab, { items: gruppe }) }); gruppe = []; } };
          ab.items.forEach(it => { if (typOf(it) === "skala") gruppe.push(it); else { fertig(); s.push({ typ: "item", def, kopf, ab, item: it }); } });
          fertig();
        } else ab.items.forEach(it => s.push({ typ: "item", def, kopf, ab, item: it }));
        if (ab.zusatz_nach) zusatzSchritte();
      });
    });
    return s;
  }
  // Frage mit eigenen Antwortsätzen: Die Skala gehört nur zu dieser Frage, und die Antworten sind ganze Aussagen
  function eigeneSaetze(def, it) {
    const sk = def.skalen[it.skala]; if (!sk || typOf(it) !== "skala") return false;
    return sk.labels.length >= 3 && sk.labels.some(l => String(l).length > 24) && alleItems(def).filter(x => x.skala === it.skala).length === 1;
  }
  function alleItems(def) { return def.abschnitte.flatMap(a => a.items); }
  // Folgefrage nur bei bestimmter Antwort, z. B. ADP-IV: Leid-Frage nur, wenn die Aussage mit 5–7 zutrifft
  function itemAktiv(def, it) {
    const w = it.nur_wenn; if (!w) return true;
    const ref = alleItems(def).find(x => x.id === w.item); if (!ref) return true;
    const k = antwort(def, ref.id); if (k === undefined) return false;
    const sk = def.skalen[ref.skala]; const v = sk && sk.werte ? sk.werte[k] : k;
    return v >= (w.ab ?? 1);
  }
  function hauptNummer(def, it) {   // Folgefragen bekommen keine eigene Nummer
    let n = 0; for (const x of alleItems(def)) { const ohne = x.nur_wenn || x.ohne_nummer; if (!ohne) n++; if (x === it) return ohne ? "" : n; } return "";
  }
  function typOf(it) { return it.typ || "skala"; }
  function leer(v) { return v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length); }

  // ---------- Hauptprogramm ----------
  let L, TESTS, SCHRITTE, ZUSTAND, KEY, VERTRAG = [];

  async function start() {
    try { L = linkLesen(location.hash); } catch (e) { L = null; }
    // Die Vorschau der Therapeutin braucht keine Verschlüsselung. Am Handy läuft sie über die Adresse des Praxis-PCs
    // im WLAN (http://192.168…), wo Browser die Verschlüsselungsfunktionen sperren – deshalb erst danach prüfen.
    const vorschau = L && L.modus === "vorschau";
    if (!vorschau && (!window.crypto || !crypto.subtle)) {
      return meldung("Bitte anderen Browser verwenden", "Ihr Browser unterstützt die nötige Verschlüsselung nicht. Bitte öffnen Sie den Link in einem aktuellen Browser wie Safari, Chrome, Edge oder Firefox.");
    }
    if (!L) return meldung("Link unvollständig", "Bitte öffnen Sie den Link genau so, wie Sie ihn von Ihrer Therapeutin bekommen haben. Manchmal hilft es, ihn direkt aus der Nachricht anzutippen statt ihn zu kopieren.");
    if (L.modus === "rueckgabe") return meldung("Verschlüsselte Rückgabe", "Diese Rückgabe ist verschlüsselt und kann nur von Ihrer Therapeutin geöffnet werden. Hier ist nichts weiter zu tun.");
    if (L.modus === "vorschau") {
      try {
        // Vorschau auch für mehrere Bögen (Testbatterie): #vorschau=phq9,gad7
        TESTS = await Promise.all(String(L.id).split(",").filter(Boolean).map(async id => {
          const r = await fetch(API + "test/" + encodeURIComponent(id) + "?bilder=1", { cache: "no-store" });
          if (!r.ok) throw new Error();
          const def = await r.json(); def._key = def.id + "-" + def.version; return def;
        }));
      } catch (e) { return meldung("Vorschau nicht möglich", "Die Testdefinition konnte nicht geladen werden."); }
      VORSCHAU = true; SCHRITTE = schritteBauen(TESTS); KEY = "fbvorschau." + L.id; ZUSTAND = speicher.get(KEY); LETZTE = speicher.get(KEY + ".letzte");
      return startseite();
    }
    if (Date.now() > L.ablauf.getTime() + 86400000) return meldung("Link abgelaufen", "Dieser Fragebogen-Link ist nicht mehr gültig. Bitte wenden Sie sich an Ihre Therapeutin, wenn Sie ihn noch brauchen.");
    if (await istGesperrt(L.linkId)) return meldung("Fragebogen abgeschlossen", "Dieser Fragebogen ist abgeschlossen. Danke für Ihre Mitarbeit.");
    try { TESTS = await Promise.all(L.tests.map(testLaden)); }
    catch (e) { return meldung("Fragebogen nicht verfügbar", "Der Fragebogen konnte nicht geladen werden. Bitte prüfen Sie Ihre Internetverbindung und versuchen Sie es später noch einmal."); }
    SCHRITTE = schritteBauen(TESTS);
    KEY = "fb." + L.linkIdText + (L.probe ? ".probe" : "");
    tresorAufraeumen();
    try { TRESOR = await tresorSchluessel(L); } catch (e) { TRESOR = null; }
    ZUSTAND = await tresorLesen(KEY);
    if (ZUSTAND && !(ZUSTAND.a && ZUSTAND.x)) ZUSTAND = null;
    LETZTE = await tresorLesen(KEY + ".letzte");
    if (ZUSTAND && speicher.get(KEY) && !speicher.get(KEY).v) sichern();   // alten Klartext sofort verschlüsseln
    if (LETZTE && speicher.get(KEY + ".letzte") && !speicher.get(KEY + ".letzte").v) tresorSchreiben(KEY + ".letzte", LETZTE);
    startseite();
  }

  function startseite() {
    const nItems = TESTS.reduce((s, d) => s + alleItems(d).length, 0);
    const nVertrag = TESTS.filter(d => d.art === "vertrag").length;
    const minuten = Math.max(2, Math.round(nItems * CFG.sekundenProItem / 60)) + nVertrag * 10;
    const letzte = LETZTE;
    // laufend auch, wenn auf der ersten Seite schon etwas angeklickt ist (lange Listen liegen oft auf Seite 1)
    const hatAntworten = z => z && [z.a, z.x].some(o => Object.values(o || {}).some(t => Object.keys(t || {}).length));
    const laufend = ZUSTAND && (ZUSTAND.pos > 0 || hatAntworten(ZUSTAND));
    const speicherOk = speicher.set("fb.test", 1); speicher.del("fb.test");
    zeige(`<div class="karte">
      ${VORSCHAU ? `<div class="hinweis">Vorschau: So sieht die Patientin den Fragebogen. Am Ende wird ein Probelauf ausgewertet, es wird nichts verschickt.</div>` : ""}
      ${L && L.probe ? `<div class="hinweis">Probeausfüllen durch die Praxis: Diese Antworten landen im Ordner Testpatientin, nicht in der Akte.</div>` : ""}
      <p class="leise">Fragebogen für Sie</p>
      <h1>Willkommen. Danke, dass Sie sich die Zeit nehmen.</h1>
      <div class="kasten">
        <div>${nVertrag && TESTS.length === 1 ? esc(TESTS[0].titel) : (TESTS.length === 1 ? "1 Fragebogen" : TESTS.length + " Fragebögen") + (nItems ? `, ${nItems} Fragen` : "")}</div>
        <div>etwa ${minuten} Minuten</div>
        <div>Pausieren ist jederzeit möglich</div>
      </div>
      ${speicherOk ? `<p class="leise">Ihre Antworten werden verschlüsselt auf diesem Gerät zwischengespeichert, bis Sie fertig sind, und nach ${TAGE_ZWISCHENSTAND} Tagen ohne Änderung automatisch gelöscht. Bitte verwenden Sie zum Weitermachen dasselbe Gerät und denselben Browser, nicht den privaten Modus.</p>`
        : `<div class="hinweis">Ihr Browser erlaubt kein Zwischenspeichern (vielleicht privater Modus). Sie können ausfüllen, aber bitte in einem Durchgang.</div>`}
      ${letzte ? `<p class="leise">Ihre letzte Abgabe war am ${esc(letzte.datumText)} (Rückgabe-Nr. ${esc(letzte.nr)}).</p>` : ""}
      ${laufend ? `<button class="primaer" id="weiter">Weitermachen</button><button id="neu">Von vorne beginnen</button>`
        : `<button class="primaer" id="neu">Beginnen</button>`}
      ${letzte ? `<button id="letzte">Letzte Rückgabe anzeigen</button>` : ""}
      ${(laufend || letzte) && !VORSCHAU ? `<button class="leise-knopf" id="loeschen">Zwischenstand auf diesem Gerät löschen</button>` : ""}
    </div>`);
    const lk = document.getElementById("loeschen");
    if (lk) lk.onclick = async () => {
      await SCHREIBKETTE;
      if (!confirm("Alle hier gespeicherten Antworten zu diesem Fragebogen von diesem Gerät löschen? Bereits abgeschickte Antworten sind davon nicht betroffen.")) return;
      zwischenstandLoeschen();
      meldung("Gelöscht", "Ihr Zwischenstand wurde von diesem Gerät gelöscht. Wenn Sie den Fragebogen noch ausfüllen möchten, öffnen Sie den Link einfach erneut.");
    };
    if (laufend) document.getElementById("weiter").onclick = () => {
      if (SCHRITTE.some(x => x.typ === "seite") && ZUSTAND.n !== SCHRITTE.length) {      // begonnen, als noch jede Frage eine Seite hatte
        const offen = offeneSchritte(); ZUSTAND.n = SCHRITTE.length; return schritt(offen.length ? offen[0] : SCHRITTE.length);
      }
      schritt(Math.min(ZUSTAND.pos, SCHRITTE.length));
    };
    document.getElementById("neu").onclick = () => {
      if (laufend && !confirm("Wirklich von vorne beginnen? Ihre bisherigen Antworten werden gelöscht.")) return;
      ZUSTAND = { b: lokalISO(new Date()), pos: 0, n: SCHRITTE.length, a: {}, x: {} }; sichern(); schritt(0);
    };
    if (letzte) document.getElementById("letzte").onclick = () => letzte.gesendet ? gesendetZeigen(letzte) : karteZeigen(letzte, true);
  }

  function sichern() {
    if (!ZUSTAND) return;
    const k = KEY, wert = JSON.parse(JSON.stringify(ZUSTAND));
    SCHREIBKETTE = SCHREIBKETTE.then(() => tresorSchreiben(k, wert)).catch(() => false);
  }
  function antwort(def, id) { return (ZUSTAND.a[def._key] || {})[id]; }
  function setzeAntwort(def, id, v) { (ZUSTAND.a[def._key] = ZUSTAND.a[def._key] || {})[id] = v; sichern(); }
  function zusatz(def, id) { return (ZUSTAND.x[def._key] || {})[id]; }
  function setzeZusatz(def, id, v) { (ZUSTAND.x[def._key] = ZUSTAND.x[def._key] || {})[id] = v; sichern(); }

  const skalenItems = s => s.typ === "seite" ? s.elemente.filter(e => e.item && typOf(e.item) === "skala").map(e => e.item) : s.ab.items;
  const IST_FRAGE = t => t === "item" || t === "block" || t === "seite" || t === "gruppe" || t === "text" || t === "auswahl";
  function zaehler(i, s) {
    // »Frage 3 von 10« bzw. bei Listen »Fragen 16–30 von 124« im aktuellen Bogen, bei mehreren Bögen zusätzlich insgesamt
    const anzahl = x => x.typ === "seite" ? x.elemente.filter(e => e.feld || (e.item && !e.item.nur_wenn)).length : x.typ === "block" ? x.ab.items.filter(it => !it.nur_wenn).length : 1;
    let vorEig = 0, eigGes = 0, vorAlle = 0, alleGes = 0, gefunden = false;
    const defs = new Set();
    SCHRITTE.forEach((x, k) => {
      if (!IST_FRAGE(x.typ) || !sichtbar(x)) return;
      defs.add(x.def);
      if (k === i) gefunden = true;
      if (!gefunden) { vorAlle += anzahl(x); if (x.def === s.def) vorEig += anzahl(x); }
      alleGes += anzahl(x); if (x.def === s.def) eigGes += anzahl(x);
    });
    if (!IST_FRAGE(s.typ)) return "";
    const n = anzahl(s), von = vorEig + 1, bis = vorEig + n;
    if (s.typ === "seite") return `<div class="zaehler-kopf">${s.von > 1 ? `Seite ${s.nr} von ${s.von} dieses Bogens` : `${n} ${n === 1 ? "Frage" : "Fragen"} auf dieser Seite`} <span>· insgesamt ${vorAlle + n} von ${alleGes}</span></div>`;
    const text = n > 1 ? `Fragen ${von}–${bis} von ${eigGes}` : `Frage ${von} von ${eigGes}`;
    return `<div class="zaehler-kopf">${text}${defs.size > 1 ? ` <span>· insgesamt ${vorAlle + n} von ${alleGes}</span>` : ""}</div>`;
  }
  // Bilder zu einem Abschnitt (z. B. DISK): Bild und Bildtext über den Fragen
  function bildHTML(s) {
    const ab = s.ab || {}, src = ab.bild && s.def.bilder && s.def.bilder[ab.bild];
    if (!src || !String(src).startsWith("data:image/")) return "";
    return `<figure class="bogen-bild"><img src="${src}" alt="${esc(ab.titel || "Bild")}">${ab.zitat ? `<figcaption>${esc(ab.zitat)}</figcaption>` : ""}</figure>`;
  }
  function kopfHTML(i, s) {
    const pct = Math.round(i / SCHRITTE.length * 100);
    return `<div class="kopf"><button id="zurueck" aria-label="Zurück">← Zurück</button><span>${esc(s.kopf || s.def.kurztitel || "")}</span><span>gespeichert</span></div>
      <div class="balken"><div data-pct="${pct}"></div></div>${zaehler(i, s)}${VORSCHAU ? vorschauLeiste(i) : ""}`;
  }
  function vorschauLeiste(i) {
    // Ansicht der Therapeutin: frei vor- und zurückspringen, auch auf Seiten, die sonst erst nach gültigen Angaben kommen
    return `<div class="vorschau-leiste"><button id="vz">‹</button><select id="vsel">${SCHRITTE.map((x, k) =>
      `<option value="${k}" ${k === i ? "selected" : ""}>${k + 1}. ${esc((x.def.kurztitel || "") + " – " + (x.typ === "intro" ? "Einleitung" : x.typ === "seite" ? `Seite ${x.nr} von ${x.von}` : x.typ === "gruppe" ? (x.ab.titel || "Angaben") : (x.item ? x.item.text : x.feld ? (x.feld.frage || x.feld.id) : x.typ === "block" ? ((x.ab.titel ? x.ab.titel + ": " : "") + x.ab.items[0].text) : x.typ)).slice(0, 70))}</option>`).join("")}</select><button id="vw">›</button></div>`;
  }

  function sichtbar(s) {
    if (VORSCHAU) return true;                 // in der Ansicht der Therapeutin sind alle Seiten erreichbar
    const w = s.ab && s.ab.wenn; if (!w) return true;
    // Bedingung auf ein Zusatzfeld oder eine Antwort; mehrere Felder: »eines« (Standard) oder »alle« müssen passen
    const felder = Array.isArray(w.feld) ? w.feld : [w.feld];
    const passt = f => { let v = zusatz(s.def, f); if (v === undefined) v = antwort(s.def, f); return v !== undefined && v !== null && v >= (w.ab ?? 1); };
    return w.alle ? felder.every(passt) : felder.some(passt);
  }
  function blockHTML(def, ab, items, bild, kopfDa) {   // kopfDa: Skalen, deren Bedeutung in diesem Abschnitt schon oben steht
      // lange Antworttexte (z. B. 6-stufige Skalen): Zahlenknöpfe mit Legende oben, wie bei PsyDix
      const saetze = new Set(items.filter(it => eigeneSaetze(def, it)).map(it => def.skalen[it.skala]));
      const kurzform = sk => !saetze.has(sk) && sk.labels.length >= 4 && sk.labels.some(l => l.length > 14);
      const skalen = [...new Set(items.map(it => it.skala))].map(id => def.skalen[id]).filter(kurzform);
      const nummer = (sk, k) => String(sk.werte && sk.werte[k] !== undefined ? sk.werte[k] : k);
      // Birgit (20.12.2026): wie PsyDix – links die Fragen untereinander, rechts die Zahlen, die Bedeutung als mitlaufende Kopfzeile
      const tabelle = skalen.length === 1 && items.every(it => def.skalen[it.skala] === skalen[0]);
      const kopfzeile = tabelle ? `<div class="zahlen-kopf${skalen[0].labels.length > 7 ? " viele" : ""}"><div class="zk-leer">Frage</div><div class="zk-spalten">${skalen[0].labels.map((l, k) =>
        `<div><b>${esc(nummer(skalen[0], k))}</b><span>${esc(l)}</span></div>`).join("")}</div></div>` : "";
      return bild + `${ab.anweisung ? `<p class="anweisung">${esc(ab.anweisung)}</p>` : ""}${def.hinweis_uebersetzung ? `<p class="uebersetzt">übersetzt</p>` : ""}` +
        ((kopfDa || []).length && skalen.every(sk => kopfDa.includes(sk)) ? "" : tabelle ? kopfzeile : skalen.map(sk => `<div class="legende">${sk.labels.map((l, k) => `<span><b>${esc(nummer(sk, k))}</b> ${esc(l)}</span>`).join("")}</div>`).join("")) +
        `<div class="${tabelle ? "zahlen-tabelle" + (skalen[0].labels.length > 7 ? " viele" : "") : ""}">` + items.map(it => {
        const sk = def.skalen[it.skala]; const v = antwort(def, it.id); const kf = kurzform(sk);
        const nr = hauptNummer(def, it);   // laufende Nummer im Bogen, z. B. »15.«; Folgefragen ohne Nummer
        const bed = it.nur_wenn ? ` folgefrage${itemAktiv(def, it) ? "" : " versteckt"}` : "";
        const rot = ZEIGE_OFFEN && v === undefined && itemAktiv(def, it) ? " offen-markiert" : "";
        return `<div class="block-item${v !== undefined ? " erledigt" : ""}${bed}${rot}" data-id="${esc(it.id)}"><p class="frage">${nr !== "" ? `<span class="nr">${nr}.</span> ` : it.ohne_nummer ? "" : `<span class="nr">↳</span> `}${esc(it.text)}</p>${it.hinweis ? `<p class="leise">${esc(it.hinweis)}</p>` : ""}<div class="skala-reihe${kf ? " zahlen" : ""}${!tabelle && sk.labels.length > 7 ? " umbruch" : ""}${saetze.has(sk) ? " saetze" : ""}">` +
          sk.labels.map((lab, k) => `<button class="${v === k ? "option gewaehlt" : "option"}" data-i="${esc(it.id)}" data-k="${k}" title="${esc(lab)}" aria-label="${esc(lab)}">${kf ? `<b>${esc(nummer(sk, k))}</b>${tabelle ? "" : `<span class="lab">${esc(lab)}</span>`}` : esc(lab)}</button>`).join("") + `</div></div>`;
      }).join("") + `</div>`;
  }
  // Eine ganze Bogenseite: Abschnitt für Abschnitt Einleitung, Fragen und Zusatzfelder untereinander
  function seiteHTML(s) {
    const def = s.def; let html = "", k = 0; const el = s.elemente;
    while (k < el.length) {
      const ab = el[k].ab; html += `<section class="teil">`;
      if (el[k].beginn) html += `${ab.titel && (ab.einleitung || !ab.anweisung) && def.abschnitte.length > 1 ? `<h2>${esc(ab.titel)}</h2>` : ""}${ab.einleitung ? `<div class="teil-text">${absaetze(ab.einleitung)}</div>` : ""}`;
      let ersteReihe = true, kopfDa = [];
      while (k < el.length && el[k].ab === ab) {
        if (el[k].item && typOf(el[k].item) === "skala") {
          const reihe = []; while (k < el.length && el[k].ab === ab && el[k].item && typOf(el[k].item) === "skala") reihe.push(el[k++].item);
          html += blockHTML(def, ersteReihe ? ab : {}, reihe, ersteReihe ? bildHTML({ def, ab }) : "", kopfDa); ersteReihe = false;
          kopfDa = [...new Set(kopfDa.concat(reihe.map(it => def.skalen[it.skala])))];
        } else {
          if (ersteReihe && el[k].item && ab.anweisung) { html += `<p class="anweisung">${esc(ab.anweisung)}</p>`; ersteReihe = false; }
          html += el[k].item || el[k].feld ? feldAufSeite(def, el[k]) : ""; k++;
        }
      }
      html += `</section>`;
    }
    return html;
  }
  function feldAufSeite(def, e) {
    const it = e.item || e.feld, t = it.typ, v = zusatz(def, it.id), nr = e.item ? hauptNummer(def, it) : "";
    const bed = it.nur_wenn ? ` folgefrage${itemAktiv(def, it) ? "" : " versteckt"}` : "";
    const rot = ZEIGE_OFFEN && feldOffen(def, e) ? " offen-markiert" : "";
    let h = `<div class="block-item zusatzfeld${bed}${rot}" data-id="${esc(it.id)}"><p class="frage">${nr !== "" ? `<span class="nr">${nr}.</span> ` : ""}${esc(it.text || it.frage)}</p>${it.hinweis ? `<p class="leise">${esc(it.hinweis)}</p>` : ""}`;
    if (t === "auswahl" || t === "mehrfach") {
      if (t === "mehrfach") h += `<p class="leise">Mehrere Antworten möglich.</p>`;
      h += `<div class="skala-reihe saetze">` + it.optionen.map((o, k) => `<button class="feldwahl option${(t === "auswahl" ? v === k : (v || []).includes(k)) ? " gewaehlt" : ""}" data-k="${k}">${esc(o)}</button>`).join("") + `</div>`;
    } else if (t === "zahl") h += `<input type="number" inputmode="decimal" value="${v === undefined ? "" : esc(String(v))}">${it.einheit ? `<p class="leise">${esc(it.einheit)}</p>` : ""}`;
    else h += `<textarea maxlength="20000" rows="2">${esc(v || "")}</textarea>`;
    return h + `</div>`;
  }
  // Muss dieses Feld noch ausgefüllt werden? Auswahlfragen waren einzeln auch nur durch Antippen zu verlassen.
  function feldOffen(def, e) {
    const it = e.item || e.feld; if (!it || typOf(it) === "skala" && e.item) return false;
    if (e.item && !itemAktiv(def, it)) return false;
    const v = zusatz(def, it.id);
    if (it.typ === "zahl" && !leer(v)) return isNaN(v) || (it.min !== undefined && v < it.min) || (it.max !== undefined && v > it.max);
    return (it.pflicht || it.typ === "auswahl") && leer(typeof v === "string" ? v.trim() : v);
  }
  function seiteVerdrahten(s) {
    s.elemente.filter(e => e.feld || (e.item && typOf(e.item) !== "skala")).forEach(e => {
      const it = e.item || e.feld, el = app.querySelector(`.zusatzfeld[data-id="${CSS.escape(it.id)}"]`); if (!el) return;
      const gut = () => { el.classList.remove("offen-markiert"); document.getElementById("fehl").textContent = ""; };
      el.querySelectorAll("button.feldwahl").forEach(b => b.onclick = () => {
        const k = Number(b.dataset.k); gut();
        if (it.typ === "auswahl") { setzeZusatz(s.def, it.id, k); el.querySelectorAll("button").forEach(x => x.classList.toggle("gewaehlt", x === b)); return; }
        const w = (zusatz(s.def, it.id) || []).slice(), i = w.indexOf(k);
        if (i >= 0) w.splice(i, 1); else w.push(k);
        w.sort((x, y) => x - y); setzeZusatz(s.def, it.id, w); b.classList.toggle("gewaehlt", i < 0);
      });
      const ta = el.querySelector("textarea"), za = el.querySelector("input");
      if (ta) ta.oninput = () => { setzeZusatz(s.def, it.id, ta.value); gut(); ta.style.height = "auto"; ta.style.height = Math.min(400, ta.scrollHeight + 4) + "px"; };
      if (za) za.oninput = () => { setzeZusatz(s.def, it.id, za.value === "" ? undefined : Number(za.value)); gut(); };
    });
  }
  function schritt(i, richtung) {
    richtung = richtung || 1;
    if (i < 0) return startseite();
    if (i >= SCHRITTE.length) return abschluss();
    if (!sichtbar(SCHRITTE[i])) return schritt(i + richtung, richtung);
    ZUSTAND.pos = i; sichern();
    const s = SCHRITTE[i];
    const weiter = () => {
      if (!ZEIGE_OFFEN) return schritt(i + 1);
      const nxt = offeneSchritte().find(k => k > i);
      return nxt === undefined ? abschluss() : schritt(nxt);
    };
    let html = `<div class="karte">${kopfHTML(i, s)}`;
    if (s.typ === "intro") {
      html += `${s.titel ? `<h2>${esc(s.titel)}</h2>` : ""}${absaetze(s.text)}${bildHTML(s)}<button class="primaer" id="w">Weiter</button>`;
    } else if (s.typ === "gruppe") {
      html += gruppeHTML(s);
    } else if (s.typ === "text") {
      const v = zusatz(s.def, s.feld.id) || "";
      html += `<p class="frage">${esc(s.feld.frage)}</p>${s.feld.hinweis ? `<p class="leise">${esc(s.feld.hinweis)}</p>` : ""}
        <textarea id="txt" maxlength="20000">${esc(v)}</textarea><div class="zaehler" id="zz">${v.length} Zeichen</div>
        <button class="primaer" id="w">Weiter</button>${s.feld.pflicht ? "" : `<button id="ueber">Überspringen</button>`}`;
    } else if (s.typ === "auswahl") {
      const v = zusatz(s.def, s.feld.id);
      html += `<p class="frage">${esc(s.feld.frage)}</p>` + s.feld.optionen.map((o, k) =>
        `<button class="option${v === k ? " gewaehlt" : ""}" data-k="${k}">${esc(o)}</button>`).join("");
    } else if (s.typ === "item") {
      const it = s.item, t = typOf(it);
      const istOffen = ZEIGE_OFFEN && (t === "skala" ? antwort(s.def, it.id) === undefined : (it.pflicht && leer(zusatz(s.def, it.id))));
      html += `${s.ab.anweisung ? `<p class="anweisung">${esc(s.ab.anweisung)}</p>` : ""}${istOffen ? `<p class="offen-text">Diese Frage ist noch offen.</p>` : ""}<p class="frage${istOffen ? " offen-markiert" : ""}">${esc(it.text)}</p>`;
      // Übersetzte Fassung bzw. übersetztes Item: ganz klein vermerkt (Birgit, 20.12.2026)
      if (it.uebersetzt || s.def.hinweis_uebersetzung) html += `<p class="uebersetzt">übersetzt</p>`;
      if (t === "skala") {
        if (it.hinweis) html += `<p class="leise">${esc(it.hinweis)}</p>`;
        const sk = s.def.skalen[it.skala]; const v = antwort(s.def, it.id);
        html += sk.labels.map((lab, k) => `<button class="option${v === k ? " gewaehlt" : ""}" data-k="${k}">${esc(lab)}</button>`).join("");
      } else if (t === "mehrfach") {
        const v = zusatz(s.def, it.id) || [];
        html += `<p class="leise">Mehrere Antworten möglich.</p>` + it.optionen.map((o, k) =>
          `<button class="option mehr${v.includes(k) ? " gewaehlt" : ""}" data-k="${k}">${esc(o)}</button>`).join("") +
          `<div id="fehl" class="fehler"></div><button class="primaer" id="w">Weiter</button>`;
      } else if (t === "text") {
        const v = zusatz(s.def, it.id) || "";
        html += `${it.hinweis ? `<p class="leise">${esc(it.hinweis)}</p>` : ""}<textarea id="txt" maxlength="20000">${esc(v)}</textarea>
          <div class="zaehler" id="zz">${v.length} Zeichen</div><div id="fehl" class="fehler"></div>
          <button class="primaer" id="w">Weiter</button>${it.pflicht ? "" : `<button id="ueber">Überspringen</button>`}`;
      } else if (t === "zahl") {
        const v = zusatz(s.def, it.id);
        html += `<input id="zahl" type="number" inputmode="decimal" ${it.min !== undefined ? `min="${it.min}"` : ""} ${it.max !== undefined ? `max="${it.max}"` : ""} value="${v === undefined ? "" : esc(String(v))}">
          ${it.einheit ? `<p class="leise">${esc(it.einheit)}</p>` : ""}<div id="fehl" class="fehler"></div>
          <button class="primaer" id="w">Weiter</button>${it.pflicht ? "" : `<button id="ueber">Überspringen</button>`}`;
      }
    } else if (s.typ === "block") {
      html += blockHTML(s.def, s.ab, s.ab.items, bildHTML(s)) + `<div id="fehl" class="fehler"></div><button class="primaer" id="w">Weiter</button>`;
    } else if (s.typ === "seite") {
      html += seiteHTML(s) + `<div id="fehl" class="fehler"></div><button class="primaer" id="w">Weiter</button>`;
    }
    html += `</div>`;
    zeige(html);
    document.body.classList.toggle("breit", !!app.querySelector(".zahlen-tabelle"));   // Tabellen-Seiten breiter
    if (s.typ === "block" || s.typ === "seite") {   // beim Wiederöffnen: zur ersten noch offenen Frage springen (alles ist schon gespeichert)
      const items = [...app.querySelectorAll(".block-item:not(.versteckt):not(.zusatzfeld)")], offen = ZEIGE_OFFEN && app.querySelector(".offen-markiert") || items.find(x => !x.classList.contains("erledigt"));
      if (offen && offen !== items[0]) setTimeout(() => offen.scrollIntoView({ block: "center" }), 60);
    }
    const bal = app.querySelector(".balken > div"); if (bal) bal.style.width = bal.dataset.pct + "%";
    if (VORSCHAU) {
      const vz = app.querySelector("#vz"), vw = app.querySelector("#vw"), vsel = app.querySelector("#vsel");
      if (vz) vz.onclick = () => schritt(Math.max(0, (ZUSTAND.pos || 0) - 1), -1);
      if (vw) vw.onclick = () => schritt((ZUSTAND.pos || 0) + 1);
      if (vsel) vsel.onchange = () => schritt(parseInt(vsel.value, 10));
    }
    document.getElementById("zurueck").onclick = () => schritt(i - 1, -1);
    if (s.typ === "gruppe") gruppeVerdrahten(s, weiter);
    const w = document.getElementById("w");
    if (s.typ === "intro") w.onclick = weiter;
    const fehl = t => { const f = document.getElementById("fehl"); if (f) f.textContent = t; };
    if (s.typ === "item" && typOf(s.item) === "mehrfach") {
      const auswahl = (zusatz(s.def, s.item.id) || []).slice();
      app.querySelectorAll("button.mehr").forEach(b => b.onclick = () => {
        const k = Number(b.dataset.k); const i = auswahl.indexOf(k);
        if (i >= 0) auswahl.splice(i, 1); else auswahl.push(k);
        auswahl.sort((x, y) => x - y); setzeZusatz(s.def, s.item.id, auswahl.slice());
        b.classList.toggle("gewaehlt", i < 0); fehl("");
      });
      w.onclick = () => { if (s.item.pflicht && !auswahl.length) return fehl("Bitte mindestens eine Antwort wählen."); weiter(); };
    }
    if (s.typ === "item" && typOf(s.item) === "text") {
      const ta = document.getElementById("txt");
      ta.oninput = () => { setzeZusatz(s.def, s.item.id, ta.value); document.getElementById("zz").textContent = ta.value.length + " Zeichen"; fehl(""); };
      w.onclick = () => { if (s.item.pflicht && !ta.value.trim()) return fehl("Bitte etwas eintragen."); weiter(); };
      const u = document.getElementById("ueber"); if (u) u.onclick = weiter;
    }
    if (s.typ === "item" && typOf(s.item) === "zahl") {
      const ein = document.getElementById("zahl");
      ein.oninput = () => { fehl(""); setzeZusatz(s.def, s.item.id, ein.value === "" ? undefined : Number(ein.value)); };
      w.onclick = () => {
        if (ein.value === "") return s.item.pflicht ? fehl("Bitte eine Zahl eintragen.") : weiter();
        const z = Number(ein.value);
        if (isNaN(z) || (s.item.min !== undefined && z < s.item.min) || (s.item.max !== undefined && z > s.item.max))
          return fehl(`Bitte eine Zahl${s.item.min !== undefined ? " ab " + s.item.min : ""}${s.item.max !== undefined ? " bis " + s.item.max : ""} eintragen.`);
        weiter();
      };
      const u = document.getElementById("ueber"); if (u) u.onclick = weiter;
    }
    if (s.typ === "text") {
      const ta = document.getElementById("txt");
      ta.oninput = () => { setzeZusatz(s.def, s.feld.id, ta.value); document.getElementById("zz").textContent = ta.value.length + " Zeichen"; };
      w.onclick = weiter;
      const u = document.getElementById("ueber"); if (u) u.onclick = weiter;
    }
    if (s.typ === "auswahl" || (s.typ === "item" && typOf(s.item) === "skala")) {
      app.querySelectorAll("button.option").forEach(b => b.onclick = () => {
        const k = Number(b.dataset.k);
        if (s.typ === "auswahl") setzeZusatz(s.def, s.feld.id, k); else setzeAntwort(s.def, s.item.id, k);
        app.querySelectorAll("button.option").forEach(x => x.classList.remove("gewaehlt"));
        b.classList.add("gewaehlt"); setTimeout(() => s.typ === "item" ? hilfeOderWeiter(s.def, [s.item.id], weiter) : weiter(), 220);
      });
    }
    if (s.typ === "block" || s.typ === "seite") {
      const fragen = skalenItems(s), felder = s.typ === "seite" ? s.elemente.filter(e => e.feld || (e.item && typOf(e.item) !== "skala")) : [];
      const folgen = fragen.concat(felder.filter(e => e.item).map(e => e.item));
      if (s.typ === "seite") seiteVerdrahten(s);
      app.querySelectorAll("button.option:not(.feldwahl)").forEach(b => b.onclick = () => {
        setzeAntwort(s.def, b.dataset.i, Number(b.dataset.k));
        b.parentElement.querySelectorAll("button").forEach(x => x.classList.remove("gewaehlt"));
        b.classList.add("gewaehlt"); document.getElementById("fehl").textContent = "";
        const eintrag = b.closest(".block-item"); if (eintrag) { eintrag.classList.add("erledigt"); eintrag.classList.remove("offen-markiert"); }
        // Folgefragen dieser Frage ein- oder ausblenden; ausgeblendete Antworten verwerfen
        folgen.filter(it => it.nur_wenn && it.nur_wenn.item === b.dataset.i).forEach(it => {
          const el = app.querySelector(`.block-item[data-id="${CSS.escape(it.id)}"]`); if (!el) return;
          const an = itemAktiv(s.def, it); el.classList.toggle("versteckt", !an);
          if (!an && (antwort(s.def, it.id) !== undefined || !leer(zusatz(s.def, it.id)))) {
            delete (ZUSTAND.a[s.def._key] || {})[it.id]; delete (ZUSTAND.x[s.def._key] || {})[it.id]; sichern();
            el.classList.remove("erledigt"); el.querySelectorAll("button").forEach(x => x.classList.remove("gewaehlt"));
          }
        });
        // zur nächsten offenen Frage weiterrollen, damit man nur noch tippen muss
        const naechste = [...app.querySelectorAll(".block-item:not(.versteckt):not(.zusatzfeld)")].find(x => !x.classList.contains("erledigt"));
        const reihe = [...app.querySelectorAll(".block-item:not(.versteckt)")], danach = reihe[reihe.indexOf(eintrag) + 1];
        if (danach && danach.classList.contains("zusatzfeld")) return;   // Zusatzfeld direkt darunter: nicht darüber hinwegrollen
        if (naechste && eintrag && naechste !== eintrag) setTimeout(() => naechste.scrollIntoView({ behavior: "smooth", block: "center" }), 120);
        else if (!naechste) setTimeout(() => w.scrollIntoView({ behavior: "smooth", block: "center" }), 120);
      });
      w.onclick = () => {
        // Birgit (20.12.2026): Weiter erst, wenn alles beantwortet ist; offene Fragen rot markieren (auch in der Vorschau – frei springen geht dort über die Leiste)
        const offeneItems = fragen.filter(it => itemAktiv(s.def, it) && antwort(s.def, it.id) === undefined).concat(felder.filter(e => feldOffen(s.def, e)).map(e => e.item || e.feld));
        const offen = offeneItems.length;
        if (offen) {
          offeneItems.forEach(it => { const el = app.querySelector(`.block-item[data-id="${CSS.escape(it.id)}"]`); if (el) el.classList.add("offen-markiert"); });
          document.getElementById("fehl").textContent = (offen === 1 ? "Eine Frage ist noch offen" : `${offen} Fragen sind noch offen`) + " – rot markiert. Bitte beantworten Sie sie, dann geht es weiter.";
          const erstes = app.querySelector(".block-item.offen-markiert"); if (erstes) erstes.scrollIntoView({ behavior: "smooth", block: "center" });
          return;
        }
        hilfeOderWeiter(s.def, fragen.map(it => it.id), weiter);
      };
    }
  }

  // ---------- Formularseiten (mehrere Felder, z. B. Therapievertrag) ----------
  function absaetze(text) {
    let html = "", liste = false;
    String(text || "").split("\n").forEach(z => {
      const l = /^[-•]\s+/.test(z);
      if (l && !liste) { html += "<ul>"; liste = true; }
      if (!l && liste) { html += "</ul>"; liste = false; }
      html += l ? `<li>${esc(z.replace(/^[-•]\s+/, ""))}</li>` : `<p>${esc(z)}</p>`;
    });
    return html + (liste ? "</ul>" : "");
  }
  function heute() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; }
  function vorgabe(def, f) {
    let v = zusatz(def, f.id);
    if (v === undefined && f.vorgabe !== undefined) v = f.vorgabe === "heute" ? heute() : f.vorgabe;
    if (v === undefined && f.vorgabe_aus) { const q = zusatz(def, f.vorgabe_aus); if (q) v = f.gross ? String(q).toUpperCase() : q; }
    return v;
  }
  function svnrOk(v) {
    const z = String(v || "").replace(/\s/g, ""); if (!/^\d{10}$/.test(z)) return false;
    const g = [3, 7, 9, 0, 5, 8, 4, 2, 1, 6]; let sum = 0;
    for (let i = 0; i < 10; i++) sum += Number(z[i]) * g[i];
    return sum % 11 === Number(z[3]);
  }
  function feldFehler(def, f) {
    if (f.typ === "unterschrift" && mitIDA(def)) return "";
    const v = zusatz(def, f.id), leer_ = v === undefined || v === null || v === "" || v === false;
    if (leer_) return f.pflicht ? (f.typ === "zustimmung" ? "Bitte bestätigen." : f.typ === "unterschrift" ? "Bitte unterschreiben." : "Bitte ausfüllen.") : "";
    if (f.format === "svnr" && !svnrOk(v)) return "Bitte die 10-stellige Sozialversicherungsnummer prüfen.";
    if (f.format === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) return "Bitte eine gültige E-Mail-Adresse eingeben.";
    if (f.format === "zahl" && !/^\d+$/.test(String(v).trim())) return "Bitte nur eine Zahl eingeben.";
    if (f.format === "telefon" && String(v).replace(/[^\d]/g, "").length < 6) return "Bitte eine Telefonnummer eingeben.";
    return "";
  }
  function gruppeFehler(s) { return (s.ab.zusatz || []).filter(f => feldFehler(s.def, f)); }
  function gruppeHTML(s) {
    const def = s.def;
    let h = `${s.ab.titel ? `<h2>${esc(s.ab.titel)}</h2>` : ""}${s.ab.anweisung ? absaetze(s.ab.anweisung) : ""}`;
    (s.ab.zusatz || []).forEach(f => {
      const v = vorgabe(def, f), id = "f_" + f.id, stern = f.pflicht ? " *" : "";
      h += `<div class="feld" data-f="${esc(f.id)}">`;
      if (f.typ === "zustimmung") h += `<label class="zustimmung"><input type="checkbox" id="${id}" ${v ? "checked" : ""}> ${esc(f.frage)}${stern}</label>`;
      else {
        h += `<label for="${id}">${esc(f.frage)}${stern}</label>${f.hinweis ? `<div class="leise">${esc(f.hinweis)}</div>` : ""}`;
        if (f.typ === "text") h += `<textarea id="${id}" rows="3" maxlength="4000">${esc(v || "")}</textarea>`;
        else if (f.typ === "auswahl") h += `<div class="optionen-reihe">${f.optionen.map((o, k) => `<label class="radio"><input type="radio" name="${id}" value="${k}" ${v === k ? "checked" : ""}> ${esc(o)}</label>`).join("")}</div>`;
        else if (f.typ === "unterschrift" && mitIDA(def)) h += `${f.id === "unt_patient" ? idaWahlHTML(def) : ""}<div class="hinweis">Sie unterschreiben am Ende mit ID Austria. Der Weg dorthin wird Schritt für Schritt gezeigt.</div>`;
        else if (f.typ === "unterschrift") h += `${f.id === "unt_patient" ? idaWahlHTML(def) : ""}<div class="unterschrift"><canvas id="${id}" width="900" height="300" aria-label="Unterschriftsfeld"></canvas>
            <button type="button" class="klein" data-loeschen="${esc(f.id)}">Unterschrift löschen</button><span class="leise"> Mit Finger oder Maus unterschreiben</span></div>`;
        else {
          const typ = f.format === "datum" ? "date" : f.format === "email" ? "email" : f.format === "telefon" ? "tel" : "text";
          const modus = f.format === "zahl" || f.format === "svnr" ? ` inputmode="numeric"` : "";
          h += `<input id="${id}" type="${typ}"${modus} value="${esc(v || "")}" ${f.gross ? 'style="text-transform:uppercase"' : ""} autocomplete="off">`;
        }
      }
      h += `<div class="fehler" id="e_${esc(f.id)}"></div></div>`;
    });
    return h + `<button class="primaer" id="w">Weiter</button>`;
  }
  function unterschriftFeld(cv, def, f) {
    const ctx = cv.getContext("2d"); ctx.lineWidth = 4; ctx.lineCap = "round"; ctx.lineJoin = "round"; ctx.strokeStyle = "#10233f";
    const alt = zusatz(def, f.id);
    if (alt) { const im = new Image(); im.onload = () => ctx.drawImage(im, 0, 0); im.src = alt; }
    let zieht = false, gemalt = !!alt;
    const pt = e => { const r = cv.getBoundingClientRect(); return [(e.clientX - r.left) * cv.width / r.width, (e.clientY - r.top) * cv.height / r.height]; };
    cv.addEventListener("pointerdown", e => { zieht = true; cv.setPointerCapture(e.pointerId); const [x, y] = pt(e); ctx.beginPath(); ctx.moveTo(x, y); e.preventDefault(); });
    cv.addEventListener("pointermove", e => { if (!zieht) return; const [x, y] = pt(e); ctx.lineTo(x, y); ctx.stroke(); gemalt = true; e.preventDefault(); });
    const ende = () => { if (!zieht) return; zieht = false; if (gemalt) setzeZusatz(def, f.id, cv.toDataURL("image/png")); };
    cv.addEventListener("pointerup", ende); cv.addEventListener("pointercancel", ende);
    return () => { ctx.clearRect(0, 0, cv.width, cv.height); gemalt = false; setzeZusatz(def, f.id, undefined); };
  }
  function gruppeVerdrahten(s, weiter) {
    const def = s.def;
    (s.ab.zusatz || []).forEach(f => {
      const el = document.getElementById("f_" + f.id);
      if (vorgabe(def, f) !== undefined && zusatz(def, f.id) === undefined && f.typ !== "unterschrift") setzeZusatz(def, f.id, vorgabe(def, f));
      if (f.typ === "zustimmung") el.onchange = () => setzeZusatz(def, f.id, el.checked);
      else if (f.typ === "auswahl") document.querySelectorAll(`input[name="f_${f.id}"]`).forEach(r => r.onchange = () => setzeZusatz(def, f.id, Number(r.value)));
      else if (f.typ === "unterschrift" && mitIDA(def)) { /* folgt am Ende */ }
      else if (f.typ === "unterschrift") { const loesche = unterschriftFeld(el, def, f); app.querySelector(`[data-loeschen="${f.id}"]`).onclick = loesche; }
      else el.oninput = () => setzeZusatz(def, f.id, f.gross ? el.value.toUpperCase() : el.value);
    });
    document.querySelectorAll('input[name="ida"]').forEach(r => r.onchange = () => {
      const an = r.value === "1"; setzeZusatz(def, "_ida", an || undefined);
      if (an) alleFelder(def).filter(f => f.typ === "unterschrift").forEach(f => setzeZusatz(def, f.id, undefined));
      const y = window.scrollY; schritt(ZUSTAND.pos); window.scrollTo(0, y);
    });
    document.getElementById("w").onclick = () => {
      let erstes = null;
      (s.ab.zusatz || []).forEach(f => {
        const t = feldFehler(def, f); document.getElementById("e_" + f.id).textContent = t;
        if (t && !erstes) erstes = document.querySelector(`[data-f="${f.id}"]`);
      });
      if (erstes) return erstes.scrollIntoView({ behavior: "smooth", block: "center" });
      weiter();
    };
  }

  // ---------- Unterschrift mit ID Austria (qualifizierte elektronische Signatur, 27.12.2026) ----------
  let SIGNIERT = null;                                            // {name, bytes} – nur im Arbeitsspeicher
  const mitIDA = def => zusatz(def, "_ida") === true;
  const idaVertrag = () => TESTS.find(d => d.art === "vertrag" && mitIDA(d));
  function idaWahlHTML(def) {
    const an = mitIDA(def);
    return `<fieldset class="ida-wahl"><legend>Wie möchten Sie unterschreiben?</legend>
      <label class="radio"><input type="radio" name="ida" value="0" ${an ? "" : "checked"}> Mit Finger oder Maus</label>
      <label class="radio"><input type="radio" name="ida" value="1" ${an ? "checked" : ""}> Mit ID Austria</label></fieldset>`;
  }
  function idaSeite() {
    const def = idaVertrag(), x = Object.assign({}, ZUSTAND.x[def._key] || {}), zwei = [x.unt_bp1, x.bp1_name, x.bp2_name].some(Boolean);
    zeige(`<div class="karte"><h1>Mit ID Austria unterschreiben</h1>
      <p>In drei Schritten. Ihre Eingaben bleiben auf diesem Gerät gespeichert, auch wenn Sie zwischendurch die App ID Austria öffnen.</p>
      <ol class="ida">
        <li><b>Vertrag speichern</b><p>Speichern Sie den ausgefüllten Vertrag als PDF.</p><button class="primaer" id="idaPdf">Vertrag als PDF speichern</button></li>
        <li><b>Unterschreiben</b><p>Laden Sie das PDF beim Signaturdienst hoch, wählen Sie „ID Austria“, bestätigen Sie in der App ID Austria und speichern Sie das unterschriebene PDF.${zwei ? " Unterschreiben mehrere Personen, lädt die nächste Person das bereits unterschriebene PDF noch einmal hoch und unterschreibt ebenfalls." : ""}</p>
          <a class="knopf primaer" href="${esc(CFG.idAustria)}" target="_blank" rel="noopener noreferrer">Signaturdienst öffnen</a>
          <p class="leise">Kostenloser Dienst von EGIZ (E-Government-Innovationszentrum). Weitere amtlich genannte Dienste finden Sie auf <a href="${esc(CFG.idAustriaInfo)}" target="_blank" rel="noopener noreferrer">oesterreich.gv.at</a>.</p></li>
        <li><b>Unterschriebenes PDF auswählen</b><p>Es wird auf Ihrem Gerät verschlüsselt und nur an ${esc(CFG.praxisName)} geschickt.</p>
          <input type="file" id="idaDatei" accept="application/pdf,.pdf"><div class="fehler" id="idaFehler"></div><div id="idaOk" class="gut-text"></div></li>
      </ol>
      <button class="primaer" id="idaLos" disabled>Unterschriebenen Vertrag absenden</button>
      <button class="leise-knopf" id="idaDoch">Doch mit Finger oder Maus unterschreiben</button></div>`);
    const $i = id => document.getElementById(id);
    $i("idaPdf").onclick = async () => {
      const k = $i("idaPdf"); k.disabled = true; k.textContent = "PDF wird erstellt …";
      try { herunterladen(await vertragPDF(def, x), `${def.kurztitel.replace(/\s+/g, "_")}.pdf`); k.textContent = "Vertrag noch einmal speichern"; } catch (e) { k.textContent = "Das hat nicht geklappt. Bitte noch einmal tippen."; }
      k.disabled = false;
    };
    $i("idaDatei").onchange = async () => {
      const d = $i("idaDatei").files[0]; SIGNIERT = null; $i("idaLos").disabled = true; $i("idaFehler").textContent = ""; $i("idaOk").textContent = ""; if (!d) return;
      if (d.size > 8e6) { $i("idaFehler").textContent = "Diese Datei ist zu groß (höchstens 8 MB)."; return; }
      const b = new Uint8Array(await d.arrayBuffer()), t = new TextDecoder("latin1").decode(b);
      if (!t.startsWith("%PDF")) { $i("idaFehler").textContent = "Das ist keine PDF-Datei."; return; }
      if (!/\/ByteRange\s*\[/.test(t)) { $i("idaFehler").textContent = "In diesem PDF ist noch keine elektronische Unterschrift. Bitte wählen Sie die Datei, die Sie nach dem Unterschreiben gespeichert haben."; return; }
      SIGNIERT = { name: d.name, bytes: b }; $i("idaOk").textContent = "✓ Elektronisch unterschriebenes PDF erkannt."; $i("idaLos").disabled = false;
    };
    $i("idaLos").onclick = () => fertigstellen();
    $i("idaDoch").onclick = () => { setzeZusatz(def, "_ida", undefined); SIGNIERT = null; schritt(Math.max(0, SCHRITTE.findIndex(s => s.def === def && s.ab && (s.ab.zusatz || []).some(f => f.typ === "unterschrift")))); };
  }
  function herunterladen(blob, name) {
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove();
  }
  // Das signierte PDF ist für einen Umschlag zu groß: verschlüsselt in mehreren Umschlägen schicken
  async function anhangSenden(ende) {
    const b = SIGNIERT.bytes, G = 150000, n = Math.ceil(b.length / G), sha = [...await sha256(b)].map(z => z.toString(16).padStart(2, "0")).join("");
    for (let i = 0; i < n; i++) {
      let s = ""; b.subarray(i * G, (i + 1) * G).forEach(z => s += String.fromCharCode(z));
      const u = await verschluesseln(L.pub, await komprimieren(te.encode(JSON.stringify({ v: 1, l: L.linkIdText, b: ZUSTAND.b, e: lokalISO(ende), anh: { sha, i, n, d: btoa(s) } }))));
      if (!await absenden(b64u.enc(u))) return null;
    }
    return { sha, n };
  }

  // ---------- Unterschriebenen Vertrag als PDF erzeugen (im Browser, mit pdf-lib) ----------
  function skriptLaden(src) {
    return new Promise((ok, fehler) => { if (window.PDFLib) return ok(); const t = document.createElement("script"); t.src = src; t.onload = ok; t.onerror = fehler; document.head.appendChild(t); });
  }
  function datumDE(v) { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v || ""); return m ? `${m[3]}.${m[2]}.${m[1]}` : (v || ""); }
  function ohneSonderzeichen(t) { return String(t).replace(/[^\x20-\x7E\u00A0-\u00FF\u20AC\u2013\u2014\u201E\u201C\u201D]/g, "?"); }
  async function vertragPDF(def, x) {
    await skriptLaden("vendor/pdf-lib.min.js");
    const r = await fetch(`t/${encodeURIComponent(def._key)}.pdf.bin`, { cache: "no-cache" });
    const buf = new Uint8Array(await r.arrayBuffer());
    const key = await crypto.subtle.importKey("raw", def._schluessel, "AES-GCM", false, ["decrypt"]);
    const roh = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: buf.slice(0, 12) }, key, buf.slice(12)));
    const pdf = await PDFLib.PDFDocument.load(roh); const form = pdf.getForm(); const seiten = pdf.getPages();
    def.abschnitte.forEach(ab => (ab.zusatz || []).forEach(f => { if (f.pdf_feld_entfernen) try { form.removeField(form.getField(f.pdf_feld_entfernen)); } catch (e) { } }));
    def.abschnitte.forEach(ab => (ab.zusatz || []).forEach(f => {
      const v = x[f.id];
      if (v === undefined || v === null || v === "") return;
      try {
        if (f.pdf_kreuz) { if (v === true) form.getCheckBox(f.pdf_kreuz).check(); }   // einzelnes Kästchen (Gruppenvertrag »18 Jahre oder älter«)
        else if (f.pdf_ankreuzen && typeof v === "number" && f.pdf_ankreuzen[v]) form.getCheckBox(f.pdf_ankreuzen[v]).check();
        else if (f.pdf_unterschrift) { /* unten */ }
        else if (f.pdf_feld) form.getTextField(f.pdf_feld).setText(ohneSonderzeichen(f.format === "datum" ? datumDE(v) : v));
      } catch (e) { /* Feld fehlt in der Vorlage */ }
    }));
    for (const ab of def.abschnitte) for (const f of (ab.zusatz || [])) {
      if (!f.pdf_unterschrift || !x[f.id]) continue;
      const png = await pdf.embedPng(x[f.id]); const [x0, y0, x1, y1] = f.pdf_unterschrift.rect;
      const w = x1 - x0, h = y1 - y0, sk = Math.min(w / png.width, (h + 18) / png.height);
      seiten[f.pdf_unterschrift.seite].drawImage(png, { x: x0, y: y0 - 4, width: png.width * sk, height: png.height * sk });
    }
    try { form.flatten(); } catch (e) { }
    return new Blob([await pdf.save()], { type: "application/pdf" });
  }
  const alleFelder = def => def.abschnitte.flatMap(ab => ab.zusatz || []);
  function vertragKnopf(def, x) {
    const k = document.getElementById("vertragPdf"); if (!k) return;
    if (SIGNIERT) { const s = SIGNIERT; k.onclick = () => herunterladen(new Blob([s.bytes], { type: "application/pdf" }), `${def.kurztitel.replace(/\s+/g, "_")}_ID_Austria.pdf`); return; }
    k.onclick = async () => {
      k.disabled = true; k.textContent = "PDF wird erstellt …";
      try {
        const blob = await vertragPDF(def, x);
        const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = `${def.kurztitel.replace(/\s+/g, "_")}_unterschrieben.pdf`;
        document.body.appendChild(a); a.click(); a.remove(); k.textContent = "Unterschriebenen Vertrag erneut herunterladen";
      } catch (e) { k.textContent = "Das PDF konnte nicht erstellt werden. Bitte erneut versuchen."; }
      k.disabled = false;
    };
  }

  // Sofort-Hilfe (z. B. PHQ-9 Item 9): einmal pro Ausfüllen Hilfenummern zeigen, dann normal weiter
  function hilfeOderWeiter(def, ids, weiter) {
    const h = def.sofort_hilfe;
    if (!h) return weiter();
    const treffer = ids.some(id => {
      if (!(h.items || []).includes(id)) return false;
      const it = alleItems(def).find(x => x.id === id), k = antwort(def, id);
      return k !== undefined && def.skalen[it.skala].werte[k] >= (h.ab || 1);
    });
    if (!treffer || (ZUSTAND.hilfe || {})[def._key]) return weiter();
    (ZUSTAND.hilfe = ZUSTAND.hilfe || {})[def._key] = 1; sichern();
    zeige(`<div class="karte"><h1>${esc(h.titel || "Sie sind nicht allein")}</h1>
      ${(h.text || "").split("\n").map(z => `<p>${esc(z)}</p>`).join("")}
      ${(h.nummern || []).length ? `<div class="kasten">${h.nummern.map(n => `<div><b>${esc(n[0])}</b>: <a href="tel:${esc(String(n[1]).replace(/[^0-9+]/g, ""))}">${esc(n[1])}</a></div>`).join("")}</div>` : ""}
      <button class="primaer" id="w">Weiter mit dem Fragebogen</button></div>`);
    document.getElementById("w").onclick = weiter;
  }

  function offeneSchritte() {
    const offen = [];
    SCHRITTE.forEach((s, i) => {
      if (!sichtbar(s)) return;                       // übersprungene Seiten zählen nicht als offen
      if (s.typ === "item" && typOf(s.item) === "skala" && antwort(s.def, s.item.id) === undefined) offen.push(i);
      if (s.typ === "item" && typOf(s.item) !== "skala" && s.item.pflicht && leer(zusatz(s.def, s.item.id))) offen.push(i);
      if (s.typ === "block" && s.ab.items.some(it => itemAktiv(s.def, it) && antwort(s.def, it.id) === undefined)) offen.push(i);
      if (s.typ === "seite" && (skalenItems(s).some(it => itemAktiv(s.def, it) && antwort(s.def, it.id) === undefined) || s.elemente.some(e => feldOffen(s.def, e)))) offen.push(i);
      if (s.typ === "auswahl" && s.feld.pflicht && zusatz(s.def, s.feld.id) === undefined) offen.push(i);
      if (s.typ === "gruppe" && sichtbar(s) && gruppeFehler(s).length) offen.push(i);
    });
    return offen;
  }

  function abschluss() {
    const offen = offeneSchritte();
    if (offen.length) {
      zeige(`<div class="karte"><h1>Fast geschafft</h1>
        <p>${offen.some(k => SCHRITTE[k].typ === "seite") ? "Einige Fragen sind noch offen." : offen.length === 1 ? "Eine Frage ist noch offen." : offen.length + " Fragen sind noch offen."} Bitte beantworten Sie sie noch, damit Ihre Angaben vollständig ausgewertet werden können.</p>
        <button class="primaer" id="hin">Zur ersten offenen Frage</button></div>`);
      document.getElementById("hin").onclick = () => { ZEIGE_OFFEN = true; schritt(offen[0]); };
      return;
    }
    ZEIGE_OFFEN = false;
    zeige(`<div class="karte"><h1>Alle Fragen beantwortet</h1>
      <p>Wenn Sie fertig sind, werden Ihre Antworten jetzt auf diesem Gerät verschlüsselt und an Ihre Therapeutin gesendet. Danach können Sie nichts mehr ändern.</p>
      <button class="primaer" id="fertig">Absenden</button><button id="pruef">Noch einmal durchsehen</button></div>`);
    document.getElementById("pruef").onclick = () => schritt(0);
    document.getElementById("fertig").onclick = fertigstellen;
  }

  // ---------- Verschlüsseln ----------
  async function komprimieren(bytes) {
    if (typeof CompressionStream === "undefined") return concat(new Uint8Array([0]), bytes);
    try {
      const cs = new CompressionStream("deflate-raw");
      const out = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(cs)).arrayBuffer());
      return out.length < bytes.length ? concat(new Uint8Array([1]), out) : concat(new Uint8Array([0]), bytes);
    } catch (e) { return concat(new Uint8Array([0]), bytes); }
  }

  async function verschluesseln(pubRaw, klartext) {
    const pub = await crypto.subtle.importKey("raw", pubRaw, { name: "ECDH", namedCurve: "P-256" }, false, []);
    const eph = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
    const geteilt = await crypto.subtle.deriveBits({ name: "ECDH", public: pub }, eph.privateKey, 256);
    const ephRaw = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
    const hk = await crypto.subtle.importKey("raw", geteilt, "HKDF", false, ["deriveKey"]);
    const key = await crypto.subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: concat(ephRaw, pubRaw), info: te.encode("praxis-fragebogen-v1") },
      hk, { name: "AES-GCM", length: 256 }, false, ["encrypt"]);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const kopf = concat(new Uint8Array([1]), ephRaw, iv);
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: kopf }, key, klartext));
    return concat(kopf, ct);
  }

  function rueckgabeNr(hash) {
    let v = (hash[0] << 16) | (hash[1] << 8) | hash[2]; let s = "";
    for (let i = 0; i < 4; i++) { s = NR_ALPHABET[v % 24] + s; v = Math.floor(v / 24); }
    return s.slice(0, 2) + "-" + s.slice(2);
  }

  async function fertigstellen() {
    if (!VORSCHAU && idaVertrag() && !SIGNIERT) return idaSeite();
    zeige(`<div class="karte"><p class="leise">Ihre Antworten werden verschlüsselt …</p></div>`);
    const ende = new Date();
    const t = {}; let fragen = 0, beantwortet = 0;
    TESTS.forEach(def => {
      const items = alleItems(def); fragen += items.filter(it => itemAktiv(def, it)).length;
      const a = items.map(it => {
        if (typOf(it) !== "skala") { if (!leer(zusatz(def, it.id))) beantwortet++; return "-"; }
        const v = antwort(def, it.id); if (v !== undefined) beantwortet++; return v === undefined ? "-" : v.toString(36);
      }).join("");
      t[def._key] = { a, x: ZUSTAND.x[def._key] || {} };
    });
    if (VORSCHAU) return probelauf(t, ende);
    VERTRAG = TESTS.filter(d => d.art === "vertrag").map(d => ({ def: d, x: Object.assign({}, ZUSTAND.x[d._key] || {}) }));
    const nutzdaten = { v: 1, l: L.linkIdText, b: ZUSTAND.b, e: lokalISO(ende), t };
    if (L.probe) nutzdaten.p = 1;
    if (SIGNIERT && idaVertrag()) {
      zeige(`<div class="karte"><p class="leise">Ihr unterschriebener Vertrag wird verschlüsselt gesendet …</p></div>`);
      nutzdaten.ida = await anhangSenden(ende);
      if (!nutzdaten.ida) { const s = SIGNIERT; idaSeite(); SIGNIERT = s; document.getElementById("idaLos").disabled = false;
        document.getElementById("idaFehler").textContent = "Das Senden hat gerade nicht geklappt. Bitte prüfen Sie die Internetverbindung und tippen Sie noch einmal auf „Absenden“."; return; }
    }
    const umschlag = await verschluesseln(L.pub, await komprimieren(te.encode(JSON.stringify(nutzdaten))));
    const text = b64u.enc(umschlag);
    const nr = rueckgabeNr(await sha256(umschlag));
    const basis = location.origin + location.pathname;
    let teile;
    if (text.length <= CFG.qrTeilLaenge) teile = [`${basis}#r1.${text}`];
    else {
      const n = Math.ceil(text.length / CFG.qrTeilLaenge); const id = nr.replace("-", "");
      teile = []; for (let i = 0; i < n; i++) teile.push(`${basis}#r1.${i + 1}${n}.${id}.${text.slice(i * CFG.qrTeilLaenge, (i + 1) * CFG.qrTeilLaenge)}`);
    }
    const datei = teile.length > CFG.qrMaxTeile;
    const letzte = { nr, datumText: datumText(ende), fragen, beantwortet, teile: datei ? [] : teile, brief: datei ? text : null };
    zeige(`<div class="karte"><p class="leise">Ihre Antworten werden verschlüsselt gesendet …</p></div>`);
    letzte.gesendet = await absenden(text);
    await SCHREIBKETTE; LETZTE = letzte;
    await tresorSchreiben(KEY + ".letzte", letzte);
    speicher.del(KEY); ZUSTAND = null;
    if (letzte.gesendet) gesendetZeigen(letzte); else karteZeigen(letzte, false);
  }

  // ---------- Automatischer Rückweg (verschlüsselter Briefkasten der Praxis) ----------
  async function briefkastenAdresse() {
    try {
      const r = await fetch("rueckgabe.json", { cache: "no-store" });
      if (!r.ok) return "";
      const u = ((await r.json()).url || "").trim();
      return /^https:\/\/script\.google\.com\/macros\/s\/[A-Za-z0-9_-]+\/exec$/.test(u) ? u : "";
    } catch (e) { return ""; }
  }
  async function absenden(text) {
    const url = await briefkastenAdresse();
    if (!url) return false;
    for (let versuch = 0; versuch < 3; versuch++) {
      try {
        const r = await fetch(url, { method: "POST", body: text, headers: { "Content-Type": "text/plain;charset=utf-8" }, redirect: "follow" });
        const j = await r.json();
        if (j && j.ok) return true;
        if (j && j.voll) return false;
      } catch (e) { /* kurz warten und erneut versuchen */ }
      await new Promise(res => setTimeout(res, 1500 * (versuch + 1)));
    }
    return false;
  }
  function gesendetZeigen(k) {
    zeige(`<div class="karte mitte">
      <h1>Geschafft, danke!</h1>
      <p>Ihre ${VERTRAG.length && TESTS.every(d => d.art === "vertrag") ? "Angaben sind" : "Antworten sind"} online verschlüsselt bei ${esc(CFG.praxisName)} angekommen. Sie müssen nichts weiter tun.</p>
      <div class="kasten"><div>Rückgabe-Nr. <b>${esc(k.nr)}</b></div><div>ausgefüllt am ${esc(k.datumText)}</div></div>
      ${VERTRAG.length ? `<p>Hier können Sie Ihren unterschriebenen Vertrag gleich speichern. Eine Kopie bekommen Sie außerdem per E-Mail.</p><button class="primaer" id="vertragPdf">Unterschriebenen Vertrag herunterladen (PDF)</button>` : `<p class="leise">Sie können dieses Fenster jetzt schließen.</p>`}
      ${sendewegeHTML("Kurz Bescheid geben (nicht nötig)", `Wenn Sie ganz sichergehen möchten, können Sie ${CFG.praxisName} hier kurz Bescheid geben.`)}
      <button class="leise-knopf" id="karte">QR-Karte anzeigen</button>
    </div>`);
    sendewegeVerdrahten(k);
    document.getElementById("karte").onclick = () => karteZeigen(k, true);
    if (VERTRAG.length) vertragKnopf(VERTRAG[0].def, VERTRAG[0].x);
  }

  // ---------- Probelauf (nur Vorschau) ----------
  function balkenHTML(b) {
    const sp = (b.max - b.min) || 1, pos = v => Math.max(0, Math.min(100, (v - b.min) / sp * 100));
    const z = b.zonen.find(x => b.wert >= x.von && (b.wert < x.bis || (x.bis === b.max && b.wert <= x.bis))), zahl = x => String(x).replace(".", ",");
    return `<div class="erg-balken"><p><b>${esc(b.name)}: ${esc(zahl(b.wert))}</b>${z ? `<br>${esc(z.text)}` : ` von ${esc(zahl(b.max))}`}</p>
      <div class="erg-spur"><i data-stil="width:${pos(b.wert)}%;background:${z ? z.farbe : "#2f6f73"}"></i>${Number.isInteger(sp) && sp <= 130 ? `<u data-stil="background-size:${100 / sp}% 100%"></u>` : ""}</div>
      ${b.zonen.length ? `<div class="erg-zonen">${b.zonen.map(x => `<i data-stil="width:${pos(x.bis) - pos(x.von)}%;background:${x.farbe}"></i>`).join("")}</div><div class="erg-legende">${b.zonen.map(x => `<span class="${x === z ? "an" : ""}"><i data-stil="background:${x.farbe}"></i>${esc(x.text)}</span>`).join("")}</div>` : ""}</div>`;
  }
  async function probelauf(t, ende) {
    const def = TESTS[0]; let r;
    try {
      const antwortR = await fetch(API + "test/" + encodeURIComponent(def.id) + "/probe", {
        method: "POST", headers: { "Content-Type": "application/json", "X-Fragebogen": "1" },
        body: JSON.stringify({ a: t[def._key].a, x: t[def._key].x, b: ZUSTAND.b, e: lokalISO(ende) })
      });
      r = await antwortR.json();
      if (!antwortR.ok) throw new Error(r.detail || "Fehler");
    } catch (e) { return meldung("Probelauf nicht möglich", String(e.message || e)); }
    await SCHREIBKETTE; speicher.del(KEY); ZUSTAND = null;
    const a = r.auswertung;
    zeige(`<div class="karte"><div class="hinweis">Probelauf – nichts wurde verschickt.</div>
      <h1>Auswertung des Probelaufs</h1>
      ${a.diagnose ? `<p><b>Ergebnis:</b> ${esc(a.diagnose)}</p>` : ""}
      ${(r.balken || []).map(balkenHTML).join("")}
      <div class="kasten">${a.kennwerte.map(k => `<div>${esc(k[0])}: <b>${esc(String(k[1]))}</b> ${esc(k[2] || "")}</div>`).join("")}</div>
      <h2>So wurden Ihre Antworten verstanden</h2>
      <div class="kasten">${alleItems(def).map(it => {
        const v = r.antworten[it.id]; let zeige = "– keine Antwort –";
        if (v !== undefined) {
          if (typOf(it) === "skala") { const sk = def.skalen[it.skala]; const i = sk.werte.indexOf(v); zeige = `${i >= 0 ? sk.labels[i] : "?"} = ${v} Punkte`; }
          else zeige = Array.isArray(v) ? v.join(", ") : String(v);
        }
        const kurz = it.text.length > 70 ? it.text.slice(0, 68) + " …" : it.text;
        return `<div class="probezeile"><span class="leise">${esc(it.id)}</span> ${esc(kurz)}<br>→ <b>${esc(zeige)}</b></div>`;
      }).join("")}
      ${Object.entries(r.zusatz).map(([k, v]) => `<div class="probezeile"><span class="leise">${esc(k)}</span><br>→ <b>${esc(String(v))}</b></div>`).join("")}</div>
      ${r.excel ? `<p class="leise">Eine Probe-Excel im Format der Patientenordner wurde erstellt: ${esc(r.excel)}</p>` : ""}
      <button class="primaer" id="nochmal">Vorschau neu starten</button></div>`);
    app.querySelectorAll("[data-stil]").forEach(e => { e.style.cssText = e.dataset.stil; });     // Sicherheitsregel der Seite erlaubt keine style-Angaben im HTML
    document.getElementById("nochmal").onclick = () => { ZUSTAND = { b: lokalISO(new Date()), pos: 0, n: SCHRITTE.length, a: {}, x: {} }; sichern(); schritt(0); };
  }

  // ---------- Rückgabe-Karte ----------
  function qrZeichnen(ctx, inhalt, x, y, groesse) {
    const qr = qrcode(0, "M"); qr.addData(inhalt, "Byte"); qr.make();
    const n = qr.getModuleCount(); const zelle = Math.floor(groesse / (n + 8));
    const echt = zelle * (n + 8); const ox = x + Math.floor((groesse - echt) / 2), oy = y + Math.floor((groesse - echt) / 2);
    ctx.fillStyle = "#fff"; ctx.fillRect(ox, oy, echt, echt); ctx.fillStyle = "#000";
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) ctx.fillRect(ox + (c + 4) * zelle, oy + (r + 4) * zelle, zelle, zelle);
  }
  function umbrechen(ctx, text, maxB) {
    const worte = text.split(" "); const zeilen = []; let z = "";
    worte.forEach(w => { const t = z ? z + " " + w : w; if (ctx.measureText(t).width > maxB && z) { zeilen.push(z); z = w; } else z = t; });
    if (z) zeilen.push(z); return zeilen;
  }
  function karteMalen(k) {
    const B = 900, qrG = k.teile.length === 1 ? 600 : 460;
    const font = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif';
    const H = 330 + (k.teile.length ? k.teile.length * (qrG + (k.teile.length > 1 ? 50 : 0)) : 170) + 260;
    const cv = document.createElement("canvas"); cv.width = B; cv.height = H; const ctx = cv.getContext("2d");
    ctx.fillStyle = "#ffffff"; ctx.fillRect(0, 0, B, H);
    ctx.fillStyle = "#e3f0ef"; ctx.beginPath(); ctx.arc(B / 2, 95, 50, 0, Math.PI * 2); ctx.fill();
    ctx.strokeStyle = "#2f6f73"; ctx.lineWidth = 9; ctx.lineCap = "round"; ctx.lineJoin = "round";
    ctx.beginPath(); ctx.moveTo(B / 2 - 22, 97); ctx.lineTo(B / 2 - 5, 115); ctx.lineTo(B / 2 + 25, 78); ctx.stroke();
    ctx.textAlign = "center"; ctx.fillStyle = "#1f2a2e"; ctx.font = `600 46px ${font}`; ctx.fillText("Geschafft, danke!", B / 2, 210);
    ctx.fillStyle = "#5b6b70"; ctx.font = `30px ${font}`;
    ctx.fillText(`${k.beantwortet} von ${k.fragen} Fragen beantwortet`, B / 2, 258);
    ctx.fillText(`ausgefüllt am ${k.datumText}`, B / 2, 298);
    let y = 330;
    if (k.teile.length) {
      k.teile.forEach((t, i) => {
        if (k.teile.length > 1) { ctx.fillStyle = "#5b6b70"; ctx.font = `28px ${font}`; ctx.fillText(`Teil ${i + 1} von ${k.teile.length}`, B / 2, y + 36); y += 50; }
        qrZeichnen(ctx, t, (B - qrG) / 2, y, qrG); y += qrG;
      });
    } else {
      ctx.fillStyle = "#1f2a2e"; ctx.font = `600 32px ${font}`;
      umbrechen(ctx, `Ihre Antworten stehen in der Datei Antwort_${k.nr.replace("-", "")}.txt`, 760).forEach((z, i) => ctx.fillText(z, B / 2, y + 60 + i * 42));
      y += 170;
    }
    ctx.fillStyle = "#1f2a2e"; ctx.font = `600 34px ${font}`; ctx.fillText(`Rückgabe-Nr. ${k.nr}`, B / 2, y + 60);
    ctx.fillStyle = "#5b6b70"; ctx.font = `28px ${font}`;
    umbrechen(ctx, "Ihre Antworten sind verschlüsselt. Nur Ihre Therapeutin kann sie öffnen.", 760).forEach((z, i) => ctx.fillText(z, B / 2, y + 125 + i * 38));
    return cv;
  }
  function briefText(k) {
    const zeilen = k.brief.match(/.{1,76}/g).join("\n");
    return `Verschlüsselte Antwort für Ihre Therapeutin (Rückgabe-Nr. ${k.nr}).\nBitte unverändert senden. Nur Ihre Therapeutin kann den Inhalt öffnen.\n\n-----BEGIN PRAXISBRIEF-----\n${zeilen}\n-----END PRAXISBRIEF-----\n`;
  }

  // Birgit (27.12.2026): zweiter Weg nach dem automatischen Absenden – fertige Nachricht an die Praxis in E-Mail oder WhatsApp
  function alsText(k) { return k.brief ? briefText(k) : (k.teile || []).join("\n"); }
  // Birgit (27.12.2026): »Ich möchte einen QR-Code und einen Hyperlink, aber nicht diese ganzen Linktexte.« In der Nachricht steht nur noch ein
  // kurzer Satz mit der Rückgabe-Nr.; die verschlüsselten Antworten stecken im QR-Bild. Der lange Text bleibt als letzter Ausweg unter »Als Text kopieren«.
  function sendewegeHTML(titel, text, haupt) {
    return `<div class="sendewege"><h2>${esc(titel)}</h2><p class="leise">${esc(text)}</p>
      ${kannTeilen() ? `<button class="${haupt ? "primaer" : ""}" id="qrTeilen">QR-Karte senden (E-Mail, WhatsApp …)</button>` : ""}
      <button class="${haupt && !kannTeilen() ? "primaer" : ""}" id="mail">${haupt ? "E-Mail mit QR-Karte vorbereiten" : "Kurze E-Mail öffnen"}</button>
      ${CFG.praxisWhatsApp ? `<button class="${haupt && !kannTeilen() ? "primaer" : ""}" id="whatsapp">${haupt ? "WhatsApp mit QR-Karte vorbereiten" : "Kurze WhatsApp-Nachricht öffnen"}</button>` : ""}<div id="swStatus" class="leise" role="status"></div></div>`;
  }
  function kannTeilen() { try { return !!(navigator.canShare && navigator.canShare({ files: [new File(["x"], "x.png", { type: "image/png" })] })); } catch (e) { return false; } }
  async function kartenDateien(k) {
    const nr = k.nr.replace("-", ""), blob = await new Promise(r => karteMalen(k).toBlob(r, "image/png")), f = [new File([blob], `Rueckgabe_${nr}.png`, { type: "image/png" })];
    if (k.brief) f.push(new File([briefText(k)], `Antwort_${nr}.txt`, { type: "text/plain" }));
    return f;
  }
  function nachricht(k, mitBild) {
    return `Guten Tag,\n\n${k.gesendet ? "ich habe die Fragebögen ausgefüllt, sie sind online bei Ihnen angekommen." : "ich habe die Fragebögen ausgefüllt. Meine Antworten sind im QR-Bild im Anhang (verschlüsselt)."}\nRückgabe-Nr. ${k.nr}, ausgefüllt am ${k.datumText}.${mitBild && !k.gesendet ? "" : k.gesendet && mitBild ? "\nZur Sicherheit hängt die QR-Karte an." : ""}\n\nLiebe Grüße\n`;
  }
  function sendewegeVerdrahten(k) {
    const st = t => { const e = document.getElementById("swStatus"); if (e) e.textContent = t; };
    const laden = async () => { for (const f of await kartenDateien(k)) { const a = document.createElement("a"); a.href = URL.createObjectURL(f); a.download = f.name; document.body.appendChild(a); a.click(); a.remove(); } };
    const teilen = document.getElementById("qrTeilen"); if (teilen) teilen.onclick = async () => {
      try { await navigator.share({ files: await kartenDateien(k), title: "Fragebogen-Rückgabe " + k.nr, text: nachricht(k, true) }); st("Danke! Wenn die Nachricht verschickt ist, sind Sie fertig."); }
      catch (e) { if (e && e.name !== "AbortError") st("Das Teilen hat nicht geklappt. Bitte versuchen Sie es mit der E-Mail."); } };
    // Sind die Antworten schon angekommen, genügt der kurze Satz. Sonst wird das QR-Bild gespeichert und in der Nachricht angehängt.
    const oeffnen = async bau => {
      if (!k.gesendet) { await laden(); st(`Das Bild Rueckgabe_${k.nr.replace("-", "")}.png wurde gespeichert${k.brief ? ", dazu eine kleine Textdatei" : ""}. Bitte in der Nachricht über die Büroklammer anhängen und dann senden.`); }
      else st("Die kurze Nachricht ist fertig. Bitte nur noch auf „Senden“ tippen.");
      const url = bau(encodeURIComponent(nachricht(k, false)));
      if (url.startsWith("mailto:")) location.href = url; else window.open(url, "_blank", "noopener");
    };
    document.getElementById("mail").onclick = () => oeffnen(t => `mailto:${CFG.praxisMail}?subject=${encodeURIComponent("Fragebögen ausgefüllt, Rückgabe-Nr. " + k.nr)}&body=${t}`);
    const wa = document.getElementById("whatsapp"); if (wa) wa.onclick = () => oeffnen(t => `https://wa.me/${CFG.praxisWhatsApp}?text=${t}`);
  }

  function karteZeigen(k, erneut) {
    const cv = karteMalen(k); const url = cv.toDataURL("image/png");
    const nrKurz = k.nr.replace("-", "");
    zeige(`<div class="karte mitte">
      <h1>${erneut ? "Ihre letzte Rückgabe-Karte" : "Fast fertig: bitte noch senden"}</h1>
      ${erneut ? (k.gesendet ? `<p class="leise">Diese Antworten sind schon online angekommen. Noch einmal senden ist nicht nötig, schadet aber nicht.</p>` : "") : `<div class="hinweis">Das automatische Absenden hat gerade nicht geklappt. Ihre Antworten sind gesichert. Bitte schicken Sie die QR-Karte mit einem der Knöpfe.</div>`}
      ${sendewegeHTML(`An ${CFG.praxisName} senden`, "In der Nachricht steht nur ein kurzer Satz. Ihre Antworten stecken verschlüsselt im QR-Bild.", !erneut)}
      <p class="leise">Das ist Ihre QR-Karte:</p>
      <img class="kartenbild" src="${url}" alt="Verschlüsselte Rückgabe-Karte, Rückgabe-Nr. ${esc(k.nr)}">
      <div id="status" class="leise"></div>
      <a class="knopf" id="speichern" href="${url}" download="Rueckgabe_${nrKurz}.png">Bild speichern</a>
      ${k.brief ? `<button id="briefsp">Datei speichern</button>` : ""}
      <details class="leise"><summary>Klappt das Bild nicht?</summary><button id="kopie">Verschlüsselten Text kopieren</button></details>
      ${VERTRAG.length ? `<button class="primaer" id="vertragPdf">Unterschriebenen Vertrag herunterladen (PDF)</button>` : ""}
    </div>`);
    if (VERTRAG.length) vertragKnopf(VERTRAG[0].def, VERTRAG[0].x);
    const status = t => document.getElementById("status").textContent = t;
    if (k.brief) document.getElementById("briefsp").onclick = () => {
      const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([briefText(k)], { type: "text/plain" }));
      a.download = `Antwort_${nrKurz}.txt`; document.body.appendChild(a); a.click(); a.remove();
    };
    sendewegeVerdrahten(k);
    document.getElementById("kopie").onclick = async () => {
      try { await navigator.clipboard.writeText(alsText(k)); status("Kopiert. Sie können den Text jetzt in eine Nachricht an Ihre Therapeutin einfügen."); }
      catch (e) { status("Kopieren ist hier nicht möglich. Bitte verwenden Sie „Bild speichern“."); }
    };
  }

  window.addEventListener("hashchange", () => location.reload());
  start();
})();
