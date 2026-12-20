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
    def._key = t.id; return def;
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
  function schritteBauen(tests) {
    const s = [];
    tests.forEach((def, ti) => {
      const kopf = tests.length > 1 ? `Bogen ${ti + 1}/${tests.length}` : "";
      def.abschnitte.forEach(ab => {
        if (ab.einleitung) s.push({ typ: "intro", def, kopf, text: ab.einleitung });
        (ab.zusatz || []).forEach(f => s.push({ typ: f.typ, def, kopf, feld: f }));
        if (!ab.items.length) return;
        if (def.darstellung === "block") {
          let gruppe = [];
          const fertig = () => { if (gruppe.length) { s.push({ typ: "block", def, kopf, ab: Object.assign({}, ab, { items: gruppe }) }); gruppe = []; } };
          ab.items.forEach(it => { if (typOf(it) === "skala") gruppe.push(it); else { fertig(); s.push({ typ: "item", def, kopf, ab, item: it }); } });
          fertig();
        } else ab.items.forEach(it => s.push({ typ: "item", def, kopf, ab, item: it }));
      });
    });
    return s;
  }
  function alleItems(def) { return def.abschnitte.flatMap(a => a.items); }
  function typOf(it) { return it.typ || "skala"; }
  function leer(v) { return v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length); }

  // ---------- Hauptprogramm ----------
  let L, TESTS, SCHRITTE, ZUSTAND, KEY;

  async function start() {
    if (!window.crypto || !crypto.subtle) {
      return meldung("Bitte anderen Browser verwenden", "Ihr Browser unterstützt die nötige Verschlüsselung nicht. Bitte öffnen Sie den Link in einem aktuellen Browser wie Safari, Chrome, Edge oder Firefox.");
    }
    try { L = linkLesen(location.hash); } catch (e) { L = null; }
    if (!L) return meldung("Link unvollständig", "Bitte öffnen Sie den Link genau so, wie Sie ihn von Ihrer Therapeutin bekommen haben. Manchmal hilft es, ihn direkt aus der Nachricht anzutippen statt ihn zu kopieren.");
    if (L.modus === "rueckgabe") return meldung("Verschlüsselte Rückgabe", "Diese Rückgabe ist verschlüsselt und kann nur von Ihrer Therapeutin geöffnet werden. Hier ist nichts weiter zu tun.");
    if (L.modus === "vorschau") {
      try {
        const r = await fetch(API + "test/" + encodeURIComponent(L.id), { cache: "no-store" });
        if (!r.ok) throw new Error();
        const def = await r.json(); def._key = def.id + "-" + def.version; TESTS = [def];
      } catch (e) { return meldung("Vorschau nicht möglich", "Die Testdefinition konnte nicht geladen werden."); }
      VORSCHAU = true; SCHRITTE = schritteBauen(TESTS); KEY = "fbvorschau." + L.id; ZUSTAND = speicher.get(KEY);
      return startseite();
    }
    if (Date.now() > L.ablauf.getTime() + 86400000) return meldung("Link abgelaufen", "Dieser Fragebogen-Link ist nicht mehr gültig. Bitte wenden Sie sich an Ihre Therapeutin, wenn Sie ihn noch brauchen.");
    if (await istGesperrt(L.linkId)) return meldung("Fragebogen abgeschlossen", "Dieser Fragebogen ist abgeschlossen. Danke für Ihre Mitarbeit.");
    try { TESTS = await Promise.all(L.tests.map(testLaden)); }
    catch (e) { return meldung("Fragebogen nicht verfügbar", "Der Fragebogen konnte nicht geladen werden. Bitte prüfen Sie Ihre Internetverbindung und versuchen Sie es später noch einmal."); }
    SCHRITTE = schritteBauen(TESTS);
    KEY = "fb." + L.linkIdText + (L.probe ? ".probe" : "");
    ZUSTAND = speicher.get(KEY);
    startseite();
  }

  function startseite() {
    const nItems = TESTS.reduce((s, d) => s + alleItems(d).length, 0);
    const minuten = Math.max(2, Math.round(nItems * CFG.sekundenProItem / 60));
    const letzte = speicher.get(KEY + ".letzte");
    const laufend = ZUSTAND && ZUSTAND.pos > 0;
    const speicherOk = speicher.set("fb.test", 1); speicher.del("fb.test");
    zeige(`<div class="karte">
      ${VORSCHAU ? `<div class="hinweis">Vorschau: So sieht die Patientin den Fragebogen. Am Ende wird ein Probelauf ausgewertet, es wird nichts verschickt.</div>` : ""}
      ${L && L.probe ? `<div class="hinweis">Probeausfüllen durch die Praxis: Diese Antworten landen im Ordner Testpatientin, nicht in der Akte.</div>` : ""}
      <p class="leise">Fragebogen für Sie</p>
      <h1>Willkommen. Danke, dass Sie sich die Zeit nehmen.</h1>
      <div class="kasten">
        <div>${TESTS.length === 1 ? "1 Fragebogen" : TESTS.length + " Fragebögen"}, ${nItems} Fragen</div>
        <div>etwa ${minuten} Minuten</div>
        <div>Pausieren ist jederzeit möglich</div>
      </div>
      ${speicherOk ? `<p class="leise">Ihre Antworten bleiben auf diesem Gerät, bis Sie fertig sind. Bitte verwenden Sie zum Weitermachen dasselbe Gerät und denselben Browser, nicht den privaten Modus.</p>`
        : `<div class="hinweis">Ihr Browser erlaubt kein Zwischenspeichern (vielleicht privater Modus). Sie können ausfüllen, aber bitte in einem Durchgang.</div>`}
      ${letzte ? `<p class="leise">Ihre letzte Abgabe war am ${esc(letzte.datumText)} (Rückgabe-Nr. ${esc(letzte.nr)}).</p>` : ""}
      ${laufend ? `<button class="primaer" id="weiter">Weitermachen</button><button id="neu">Von vorne beginnen</button>`
        : `<button class="primaer" id="neu">Beginnen</button>`}
      ${letzte ? `<button id="letzte">Letzte Rückgabe anzeigen</button>` : ""}
    </div>`);
    if (laufend) document.getElementById("weiter").onclick = () => schritt(ZUSTAND.pos);
    document.getElementById("neu").onclick = () => {
      ZUSTAND = { b: lokalISO(new Date()), pos: 0, a: {}, x: {} }; sichern(); schritt(0);
    };
    if (letzte) document.getElementById("letzte").onclick = () => letzte.gesendet ? gesendetZeigen(letzte) : karteZeigen(letzte, true);
  }

  function sichern() { speicher.set(KEY, ZUSTAND); }
  function antwort(def, id) { return (ZUSTAND.a[def._key] || {})[id]; }
  function setzeAntwort(def, id, v) { (ZUSTAND.a[def._key] = ZUSTAND.a[def._key] || {})[id] = v; sichern(); }
  function zusatz(def, id) { return (ZUSTAND.x[def._key] || {})[id]; }
  function setzeZusatz(def, id, v) { (ZUSTAND.x[def._key] = ZUSTAND.x[def._key] || {})[id] = v; sichern(); }

  function kopfHTML(i, s) {
    const pct = Math.round(i / SCHRITTE.length * 100);
    return `<div class="kopf"><button id="zurueck" aria-label="Zurück">← Zurück</button><span>${esc(s.kopf || s.def.kurztitel || "")}</span><span>gespeichert</span></div>
      <div class="balken"><div data-pct="${pct}"></div></div>`;
  }

  function schritt(i) {
    if (i >= SCHRITTE.length) return abschluss();
    ZUSTAND.pos = i; sichern();
    const s = SCHRITTE[i];
    const weiter = () => schritt(i + 1);
    let html = `<div class="karte">${kopfHTML(i, s)}`;
    if (s.typ === "intro") {
      html += `<p>${esc(s.text)}</p><button class="primaer" id="w">Weiter</button>`;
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
      html += `${s.ab.anweisung ? `<p class="anweisung">${esc(s.ab.anweisung)}</p>` : ""}<p class="frage">${esc(it.text)}</p>`;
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
      html += `${s.ab.anweisung ? `<p class="anweisung">${esc(s.ab.anweisung)}</p>` : ""}` + s.ab.items.map(it => {
        const sk = s.def.skalen[it.skala]; const v = antwort(s.def, it.id);
        return `<div class="block-item"><p class="frage">${esc(it.text)}</p>${it.hinweis ? `<p class="leise">${esc(it.hinweis)}</p>` : ""}<div class="skala-reihe">` +
          sk.labels.map((lab, k) => `<button class="${v === k ? "option gewaehlt" : "option"}" data-i="${esc(it.id)}" data-k="${k}">${esc(lab)}</button>`).join("") + `</div></div>`;
      }).join("") + `<div id="fehl" class="fehler"></div><button class="primaer" id="w">Weiter</button>`;
    }
    html += `</div>`;
    zeige(html);
    const bal = app.querySelector(".balken > div"); if (bal) bal.style.width = bal.dataset.pct + "%";
    document.getElementById("zurueck").onclick = () => i > 0 ? schritt(i - 1) : startseite();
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
    if (s.typ === "block") {
      app.querySelectorAll("button.option").forEach(b => b.onclick = () => {
        setzeAntwort(s.def, b.dataset.i, Number(b.dataset.k));
        b.parentElement.querySelectorAll("button").forEach(x => x.classList.remove("gewaehlt"));
        b.classList.add("gewaehlt"); document.getElementById("fehl").textContent = "";
      });
      w.onclick = () => {
        const offen = s.ab.items.filter(it => antwort(s.def, it.id) === undefined).length;
        if (offen) { document.getElementById("fehl").textContent = offen === 1 ? "Eine Frage ist noch offen." : `${offen} Fragen sind noch offen.`; return; }
        hilfeOderWeiter(s.def, s.ab.items.map(it => it.id), weiter);
      };
    }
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
      if (s.typ === "item" && typOf(s.item) === "skala" && antwort(s.def, s.item.id) === undefined) offen.push(i);
      if (s.typ === "item" && typOf(s.item) !== "skala" && s.item.pflicht && leer(zusatz(s.def, s.item.id))) offen.push(i);
      if (s.typ === "block" && s.ab.items.some(it => antwort(s.def, it.id) === undefined)) offen.push(i);
      if (s.typ === "auswahl" && s.feld.pflicht && zusatz(s.def, s.feld.id) === undefined) offen.push(i);
    });
    return offen;
  }

  function abschluss() {
    const offen = offeneSchritte();
    if (offen.length) {
      zeige(`<div class="karte"><h1>Fast geschafft</h1>
        <p>${offen.length === 1 ? "Eine Frage ist noch offen." : offen.length + " Fragen sind noch offen."} Bitte beantworten Sie sie noch, damit Ihre Angaben vollständig ausgewertet werden können.</p>
        <button class="primaer" id="hin">Zur ersten offenen Frage</button></div>`);
      document.getElementById("hin").onclick = () => schritt(offen[0]);
      return;
    }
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
    zeige(`<div class="karte"><p class="leise">Ihre Antworten werden verschlüsselt …</p></div>`);
    const ende = new Date();
    const t = {}; let fragen = 0, beantwortet = 0;
    TESTS.forEach(def => {
      const items = alleItems(def); fragen += items.length;
      const a = items.map(it => {
        if (typOf(it) !== "skala") { if (!leer(zusatz(def, it.id))) beantwortet++; return "-"; }
        const v = antwort(def, it.id); if (v !== undefined) beantwortet++; return v === undefined ? "-" : v.toString(36);
      }).join("");
      t[def._key] = { a, x: ZUSTAND.x[def._key] || {} };
    });
    if (VORSCHAU) return probelauf(t, ende);
    const nutzdaten = { v: 1, l: L.linkIdText, b: ZUSTAND.b, e: lokalISO(ende), t };
    if (L.probe) nutzdaten.p = 1;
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
    speicher.set(KEY + ".letzte", letzte);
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
      <p>Ihre Antworten sind verschlüsselt bei Ihrer Therapeutin angekommen. Sie müssen nichts weiter tun.</p>
      <div class="kasten"><div>Rückgabe-Nr. <b>${esc(k.nr)}</b></div><div>ausgefüllt am ${esc(k.datumText)}</div></div>
      <p class="leise">Sie können dieses Fenster jetzt schließen.</p>
      <button id="karte">Rückgabe-Karte trotzdem anzeigen</button>
    </div>`);
    document.getElementById("karte").onclick = () => karteZeigen(k, true);
  }

  // ---------- Probelauf (nur Vorschau) ----------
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
    speicher.del(KEY); ZUSTAND = null;
    const a = r.auswertung;
    zeige(`<div class="karte"><div class="hinweis">Probelauf – nichts wurde verschickt.</div>
      <h1>Auswertung des Probelaufs</h1>
      ${a.diagnose ? `<p><b>Ergebnis:</b> ${esc(a.diagnose)}</p>` : ""}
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
    document.getElementById("nochmal").onclick = () => { ZUSTAND = { b: lokalISO(new Date()), pos: 0, a: {}, x: {} }; sichern(); schritt(0); };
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

  function karteZeigen(k, erneut) {
    const cv = karteMalen(k); const url = cv.toDataURL("image/png");
    const nrKurz = k.nr.replace("-", "");
    zeige(`<div class="karte mitte">
      <h1>${erneut ? "Ihre letzte Rückgabe-Karte" : "Geschafft, danke!"}</h1>
      <p class="leise">Bitte senden Sie diese Karte${k.brief ? " und die Datei" : ""} an Ihre Therapeutin, per WhatsApp, E-Mail oder auf einem anderen Weg.</p>
      <img class="kartenbild" src="${url}" alt="Verschlüsselte Rückgabe-Karte, Rückgabe-Nr. ${esc(k.nr)}">
      <div id="status" class="leise"></div>
      <button class="primaer" id="teilen">Karte senden</button>
      <a class="knopf" id="speichern" href="${url}" download="Rueckgabe_${nrKurz}.png">Bild speichern</a>
      ${k.brief ? `<button id="briefsp">Datei speichern</button>` : ""}
      <button id="mail">Per E-Mail senden</button>
      <button id="kopie">Rückgabe als Text kopieren</button>
    </div>`);
    const status = t => document.getElementById("status").textContent = t;
    const dateien = async () => {
      const blob = await new Promise(r => cv.toBlob(r, "image/png"));
      const f = [new File([blob], `Rueckgabe_${nrKurz}.png`, { type: "image/png" })];
      if (k.brief) f.push(new File([briefText(k)], `Antwort_${nrKurz}.txt`, { type: "text/plain" }));
      return f;
    };
    document.getElementById("teilen").onclick = async () => {
      try {
        const files = await dateien();
        if (navigator.canShare && navigator.canShare({ files })) {
          await navigator.share({ files, title: "Fragebogen-Rückgabe", text: `Rückgabe-Nr. ${k.nr}` });
          status("Danke! Wenn die Nachricht verschickt ist, sind Sie fertig.");
        } else {
          status("Ihr Gerät kann hier nicht direkt teilen. Bitte speichern Sie das Bild und senden Sie es als Anhang.");
        }
      } catch (e) { if (e && e.name !== "AbortError") status("Das Teilen hat nicht geklappt. Bitte speichern Sie das Bild und senden Sie es als Anhang."); }
    };
    if (k.brief) document.getElementById("briefsp").onclick = () => {
      const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([briefText(k)], { type: "text/plain" }));
      a.download = `Antwort_${nrKurz}.txt`; document.body.appendChild(a); a.click(); a.remove();
    };
    const alsText = () => k.brief ? briefText(k) : k.teile.join("\n");
    document.getElementById("mail").onclick = () => {
      const kurz = !k.brief && alsText().length < 1800;
      const body = kurz ? `Meine verschlüsselte Fragebogen-Rückgabe (Rückgabe-Nr. ${k.nr}):\n\n${alsText()}\n`
        : `Meine Fragebogen-Rückgabe (Rückgabe-Nr. ${k.nr}). Bitte fügen Sie hier das gespeicherte Bild${k.brief ? " und die Datei" : ""} als Anhang an.\n`;
      location.href = `mailto:${CFG.praxisMail}?subject=${encodeURIComponent("Fragebogen-Rückgabe " + k.nr)}&body=${encodeURIComponent(body)}`;
    };
    document.getElementById("kopie").onclick = async () => {
      try { await navigator.clipboard.writeText(alsText()); status("Kopiert. Sie können den Text jetzt in eine Nachricht an Ihre Therapeutin einfügen."); }
      catch (e) { status("Kopieren ist hier nicht möglich. Bitte verwenden Sie „Bild speichern“."); }
    };
  }

  window.addEventListener("hashchange", () => location.reload());
  start();
})();
