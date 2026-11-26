import * as webpushNs from 'web-push';
const webpush = webpushNs.default ?? webpushNs;
import { generateKeyPairSync, createPublicKey, createPrivateKey, sign, verify } from 'crypto';

const API_KEY = 'AIzaSyDnxOWelFO4nNgxHNgX9j2x-zb0IrV0SHg';
const PROJECT = 'familienplaner-6ac08';
const CODE = 'GBGV-A9T6';
const TZ = 'Europe/Berlin';

// Prueft, ob private und public Key wirklich zusammenpassen.
function pairValid(pub, priv) {
  try {
    const raw = Buffer.from(String(pub).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    if (raw.length !== 65 || raw[0] !== 0x04) return false;
    const x = raw.subarray(1, 33).toString('base64url');
    const y = raw.subarray(33).toString('base64url');
    const pubKey = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x, y }, format: 'jwk' });
    const privKey = createPrivateKey({ key: { kty: 'EC', crv: 'P-256', x, y, d: String(priv) }, format: 'jwk' });
    const msg = Buffer.from('tagesplaner-vapid-check');
    return verify('sha256', msg, pubKey, sign('sha256', msg, privKey));
  } catch (e) { return false; }
}

// ---- Nachhol-Logik statt fester Zeitfenster ----
// GitHub fuehrt geplante Laeufe bei weitem nicht zuverlaessig stuendlich aus
// (real nur ~3 Laeufe/Tag, oft mitten in der Nacht oder nachmittags).
// Deshalb prueft JEDER Lauf, welche Erinnerung noch aussteht, und holt sie
// nach. Deduplizierung ueber Firestore-Marker verhindert Doppelsendungen.
const berlinNow = new Date(new Date().toLocaleString('en-US', { timeZone: TZ }));
const berlinHour = berlinNow.getHours();
const arg = process.argv[2];
let modes;
if (arg === 'heute' || arg === 'morgen') {
  modes = [arg]; // manueller Override (workflow_dispatch)
} else {
  modes = [];
  if (berlinHour >= 5) modes.push('heute');
  if (berlinHour >= 17 || berlinHour < 2) modes.push('morgen');
}
if (modes.length === 0) {
  console.log('Nichts nachzuholen (Berliner Zeit ' + String(berlinHour).padStart(2, '0') + ':' + String(berlinNow.getMinutes()).padStart(2, '0') + ' Uhr, nur 2-5 Uhr relevant).');
  process.exit(0);
}

const dateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ });
const targetDate = (m) => dateFmt.format(new Date(Date.now() + (m === 'heute' ? 0 : 24 * 3600 * 1000)));
const label = (m) => m === 'heute' ? 'Heute' : 'Morgen';
const markerDoc = (m) => m === 'heute' ? 'pushConfig/lastSentMorning' : 'pushConfig/lastSent';

async function main() {
  const auth = await fetch('https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=' + API_KEY,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  if (!auth.ok) throw new Error('Anonyme Anmeldung fehlgeschlagen: ' + auth.status);
  const token = (await auth.json()).idToken;
  const headers = { Authorization: 'Bearer ' + token };
  const base = 'https://firestore.googleapis.com/v1/projects/' + PROJECT + '/databases/(default)/documents/families/' + CODE;

  let pub, priv;
  const cfgRes = await fetch(base + '/pushConfig/vapid', { headers });
  if (cfgRes.ok) {
    const f = (await cfgRes.json()).fields || {};
    pub = f.publicKey && f.publicKey.stringValue;
    priv = f.privateKey && f.privateKey.stringValue;
    console.log('VAPID-Schluessel aus Firestore geladen');
  }
  if (!pub || !priv || !pairValid(pub, priv)) {
    if (pub) console.warn('Gespeichertes VAPID-Schluesselpaar ist ungueltig - wird neu erzeugt.');
    const kp = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    pub = kp.publicKey.export({ type: 'spki', format: 'der' }).subarray(-65).toString('base64url');
    priv = kp.privateKey.export({ format: 'jwk' }).d;
    const put = await fetch(base + '/pushConfig/vapid', {
      method: 'PATCH',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { publicKey: { stringValue: pub }, privateKey: { stringValue: priv } } })
    });
    if (!put.ok) throw new Error('VAPID-Schluessel konnte nicht in Firestore gespeichert werden: ' + put.status);
    console.log('VAPID-Schluessel neu erzeugt und in Firestore gespeichert');
  } else {
    console.log('VAPID-Schluesselpaar geprueft: gueltig.');
  }
  webpush.setVapidDetails('mailto:adrgrie@gmail.com', pub, priv);

  const [evRes, memRes, subRes] = await Promise.all([
    fetch(base + '/events?pageSize=300', { headers }),
    fetch(base + '/members?pageSize=100', { headers }),
    fetch(base + '/pushSubs?pageSize=100', { headers })
  ]);
  if (!evRes.ok) throw new Error('Firestore events nicht lesbar: ' + evRes.status);
  const evs = (await evRes.json()).documents || [];
  const mems = memRes.ok ? ((await memRes.json()).documents || []) : [];
  const subs = subRes.ok ? ((await subRes.json()).documents || []) : [];

  const nameOf = {};
  mems.forEach(function (d) { nameOf[d.name.split('/').pop()] = d.fields.name ? d.fields.name.stringValue : ''; });

  let sentTotal = 0;
  let hadFailure = false;
  for (const MODE of modes) {
    const td = targetDate(MODE);
    const lbl = label(MODE);
    const sentRes = await fetch(base + '/' + markerDoc(MODE), { headers });
    const sentFields = sentRes.ok ? ((await sentRes.json()).fields || {}) : {};
    if (sentFields.date && sentFields.date.stringValue === td) {
      console.log('Erinnerung fuer ' + lbl + ' (' + td + ') wurde bereits gesendet - uebersprungen.');
      continue;
    }

    const list = evs.filter(function (d) {
      const f = d.fields || {};
      return f.date && f.date.stringValue === td && !(f.isCompleted && f.isCompleted.booleanValue);
    }).map(function (d) {
      const f = d.fields;
      const time = f.startTime ? (f.startTime.stringValue || '') + ' ' : '';
      const who = (f.personId && nameOf[f.personId.stringValue]) ? ' (' + nameOf[f.personId.stringValue] + ')' : '';
      return time + (f.title ? f.title.stringValue : '') + who;
    }).sort();

    if (list.length === 0) { console.log('Keine Termine fuer ' + lbl.toLowerCase() + ' (' + td + ') - keine Push-Nachricht.'); continue; }
    const body = list.join('\n');
    console.log('Erinnerung fuer ' + lbl + ' (' + td + '): ' + body);

    if (subs.length === 0) { console.warn('WARNUNG: Keine Push-Abos registriert - Familie hat noch kein Geraet mit Erinnerungen aktiviert.'); continue; }

    let sent = 0;
    const failures = [];
    for (const d of subs) {
      const f = d.fields || {};
      if (!f.endpoint || !f.p256dh || !f.auth) { failures.push('Abo unvollstaendig (endpoint/keys fehlen)'); continue; }
      try {
        await webpush.sendNotification(
          { endpoint: f.endpoint.stringValue, keys: { p256dh: f.p256dh.stringValue, auth: f.auth.stringValue } },
          JSON.stringify({ title: '📅 ' + lbl + ': ' + list.length + (list.length === 1 ? ' Termin' : ' Termine'), body: body }),
          { TTL: 86400, urgency: 'high' }
        );
        sent++;
      } catch (err) {
        const code = err.statusCode || err.message;
        failures.push('Abo ' + String(f.endpoint.stringValue).slice(-25) + ' -> ' + code);
        if (err.statusCode === 404 || err.statusCode === 410) {
          await fetch('https://firestore.googleapis.com/v1/' + d.name, { method: 'DELETE', headers }).catch(function () { });
          console.log('Abgelaufenes Push-Abo entfernt');
        }
      }
    }
    console.log('Push-Nachrichten (' + lbl + ') gesendet: ' + sent + ' von ' + subs.length);
    if (sent === 0) {
      console.error('PUSH-FEHLER (' + lbl + '): Es gibt Termine und Abos, aber keine Zustellung moeglich. Fehler: ' + failures.join(' | '));
      hadFailure = true;
      continue;
    }
    sentTotal += sent;
    const mRes = await fetch(base + '/' + markerDoc(MODE), {
      method: 'PATCH',
      headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: { date: { stringValue: td } } })
    });
    if (!mRes.ok) console.warn('WARNUNG: Marker konnte nicht geschrieben werden (' + mRes.status + ') - naechster Lauf sendet eventuell erneut.');
  }
  console.log('Fertig. Gesendet gesamt: ' + sentTotal);
  if (hadFailure) process.exit(1);
}
main().catch(function (e) { console.error(e.message); process.exit(1); });
