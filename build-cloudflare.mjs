import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root=path.dirname(fileURLToPath(import.meta.url));
const output=path.join(root,'dist');
const config=fs.readFileSync(path.join(root,'config.js'),'utf8');
if (!config.includes("SUPABASE_URL: 'https://sqfobtlxvddmijafttog.supabase.co'")) throw Error('Backend inesperado.');
// Lista explícita: nunca publica Git, pruebas ni herramientas internas.
const files=['index.html','config.js','cloud.js','sync-model.js','dashboard.css','dashboard.js','ambient.css','ambient.js','sw.js','manifest.webmanifest','privacidad.html','terminos.html','terminos-2026-12-01.html','terminos-2026-12-07-14.html','eliminar-cuenta.html','apple-touch-icon.png','badge.png','icon-192.png','icon-512.png','icon-maskable-512.png','icon.svg','notif-icon.png','fonts','vendor'];
for (const file of files) if (!fs.existsSync(path.join(root,file))) throw Error('Falta '+file);
const html=fs.readFileSync(path.join(root,'index.html'),'utf8');
const csp=html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/);
if (!csp) throw Error('Falta CSP.');
if (fs.existsSync(output)) throw Error('dist ya existe. Usa un checkout limpio para generar el despliegue.');
fs.mkdirSync(output);
for (const file of files) fs.cpSync(path.join(root,file),path.join(output,file),{recursive:true});
fs.writeFileSync(path.join(output,'_headers'),`/*\n  X-Content-Type-Options: nosniff\n  X-Frame-Options: DENY\n  Referrer-Policy: strict-origin-when-cross-origin\n  Strict-Transport-Security: max-age=31536000\n  Content-Security-Policy: ${csp[1]}; frame-ancestors 'none'\n/\n  Cache-Control: no-cache\n/index.html\n  Cache-Control: no-cache\n/sw.js\n  Cache-Control: no-cache\n/manifest.webmanifest\n  Cache-Control: no-cache\n/config.js\n  Cache-Control: no-cache\n`);
// Digital Asset Links (TWA): solo si existe un archivo REAL revisado en .well-known/assetlinks.json del repositorio.
const al=path.join(root,'.well-known','assetlinks.json');
if (fs.existsSync(al)) {
  const j=JSON.parse(fs.readFileSync(al,'utf8'));
  const fps=Array.isArray(j)?j.flatMap(x=>(x.target&&x.target.sha256_cert_fingerprints)||[]):[];
  if (!fps.length) throw Error('assetlinks sin huellas.');
  for (const x of j) if (!x.target||x.target.namespace!=='android_app'||x.target.package_name!=='com.usaplataclara.app'||!Array.isArray(x.relation)||!x.relation.includes('delegate_permission/common.handle_all_urls')) throw Error('assetlinks con paquete o relación inesperados.');
  for (const fp of fps) if (!/^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(fp)||new Set(fp.split(':')).size<4) throw Error('Huella de assetlinks inválida o de ejemplo.');
  fs.mkdirSync(path.join(output,'.well-known'));
  fs.copyFileSync(al,path.join(output,'.well-known','assetlinks.json'));
  fs.appendFileSync(path.join(output,'_headers'),'/.well-known/assetlinks.json\n  Content-Type: application/json\n  Access-Control-Allow-Origin: *\n  Cache-Control: no-cache\n');
}
const sw=fs.readFileSync(path.join(output,'sw.js'),'utf8');
const base=sw.match(/const BASE = \[([^\]]+)\]/);
if (!base) throw Error('No se pudo verificar la precaché.');
for (const match of base[1].matchAll(/'([^']+)'/g)) {
  if (!fs.existsSync(path.join(output,match[1].split('?')[0]))) throw Error('Recurso ausente: '+match[1]);
}
const manifest=JSON.parse(fs.readFileSync(path.join(output,'manifest.webmanifest'),'utf8'));
for (const icon of manifest.icons) if (!fs.existsSync(path.join(output,icon.src.split('?')[0]))) throw Error('Icono ausente.');
console.log('Cloudflare: dist generado; precaché e iconos comprobados.');
