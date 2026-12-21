// Regner ut fingeravtrykket (sha256) av scriptet i index.html og skriver det i Content-Security-Policy.
// Kjør «node verktoy/csp.mjs» etter hver endring i scriptet. «node verktoy/csp.mjs sjekk» kontrollerer uten å skrive.
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const fil = new URL('../index.html', import.meta.url), html = readFileSync(fil, 'utf8');
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
if (script.length !== 1) throw new Error('Ventet ett script, fant ' + script.length);
const ny = 'sha256-' + createHash('sha256').update(script[0][1], 'utf8').digest('base64');
const ut = html.replace(/(script-src ')sha256-[^']*(')/, (_, a, b) => a + ny + b);
if (!ut.includes(ny)) throw new Error('Fant ikke script-src i index.html');
if (process.argv[2] === 'sjekk') { console.log(ut === html ? 'OK: fingeravtrykket stemmer' : 'FEIL: kjør node verktoy/csp.mjs'); process.exitCode = ut === html ? 0 : 1; }
else { writeFileSync(fil, ut); console.log('Skrev ' + ny); }
