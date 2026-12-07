// SOLO cliente simulado: sin red, contraseñas reales ni usuarios.
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),assert=require('node:assert/strict'),crypto=require('node:crypto');
const root=path.resolve(__dirname,'..'),read=f=>fs.readFileSync(path.join(root,f),'utf8'),src=read('cloud.js');
const part=(a,b)=>{let i=src.indexOf(a),j=src.indexOf(b,i+a.length);assert(i>=0&&j>i,a);return src.slice(i,j);};
const now=new Date(),birth=y=>`${now.getFullYear()-y}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`;
let passed=0;function ok(name,v){assert(v,name);passed++;console.log('PASS '+name);}
async function reg(y){
 const nodes={},sent=[],messages=[];let html;
 for(const key of ['pc-n','pc-a','pc-g','pc-d','pc-e','pc-e2','pc-p','pc-p2','pc-t','pc-f'])nodes['#'+key]={value:'',checked:false,classList:{remove(){},toggle(){}}};
 Object.assign(nodes,{'.pc-b':{},'.pc-legal':{classList:{remove(){},toggle(){}}}});
 const ctx={Date,isFinite,Promise,window:{},location:{origin:'http://local',pathname:'/'},hogaresOn:()=>false,friendly:e=>e.message,msg:t=>messages.push(t),client:()=>Promise.resolve(),MAILRE:/^[^\s@]+@[^\s@]+\.[^\s@]+$/,
 sb:{auth:{signUp:x=>{sent.push(x);return Promise.resolve({data:{session:null}});}}},show:(h,bind)=>{html=h;bind({querySelector:s=>nodes[s],querySelectorAll:()=>[]});}};
 vm.createContext(ctx);vm.runInContext(part('  function age(s)','  var MAILRE')+part('  function authSheet(mode)','  function sameUser('),ctx);ctx.authSheet('register');
 for(const [k,v]of Object.entries({'pc-n':'Local','pc-a':'Test','pc-g':'N','pc-d':birth(y),'pc-e':'synthetic@example.test','pc-e2':'synthetic@example.test','pc-p':'local-test-password','pc-p2':'local-test-password'}))nodes['#'+k].value=v;
 nodes['#pc-t'].checked=true;nodes['#pc-f'].onsubmit({preventDefault(){},stopPropagation(){}});await new Promise(setImmediate);return{html,sent,messages,ctx};
}
(async()=>{
 for(const y of [12,13]){const r=await reg(y);ok(`registro${y} rechazado antes de Auth`,!r.sent.length&&r.messages.some(t=>t.includes('14 años')));}
 for(const y of [14,15,17,18]){const r=await reg(y);ok(`registro${y} sin correo parental`,r.sent.length===1&&!Object.hasOwn(r.sent[0].options.data,'parent_email')&&!r.html.includes('id="pc-pe"')&&!r.html.includes('id="pc-par"'));ok(`registro${y} envía versión exacta`,r.sent[0].options.data.terms_version==='2026-12-07-14'&&r.html.includes('terminos-2026-12-07-14.html'));}
 const r=await reg(14),d=birth(14),date=new Date(d+'T12:00:00');date.setDate(date.getDate()+1);const tomorrow=date.getFullYear()+'-'+String(date.getMonth()+1).padStart(2,'0')+'-'+String(date.getDate()).padStart(2,'0');ok('un día antes del cumpleaños14 rechazado',r.ctx.registrationAgeError(tomorrow).includes('14 años'));ok('cumpleaños14 admitido',r.ctx.registrationAgeError(d)==='');
 ok('fecha inexistente rechazada',r.ctx.registrationAgeError('2024-02-31')!=='');
 for(const [y,status,allowed,want]of [[13,'approved',true,false],[14,'not_required',true,true],[15,'not_required',false,false],[17,'rejected',true,false],[18,'approved',true,true]]){
 const ctx={Date,isFinite,Promise,user:{id:'synthetic'},consentSeq:0,consentOK:false,closed:false,closedTimer:null,clearTimeout(){},isClosed:()=>false,waitSheet(){},sb:{rpc:()=>Promise.resolve({data:{allowed}}),from:()=>({select:()=>({eq:()=>({maybeSingle:()=>Promise.resolve({data:{consent_status:status,fecha_nacimiento:birth(y)}})})})})}};
 vm.createContext(ctx);vm.runInContext(part('  function age(s)','  function registrationAgeError')+part('  function checkConsent(silent)','  function waitSheet'),ctx);ok(`acceso${y}/${status}/${allowed}`,await ctx.checkConsent(true)===want);}
 ok('checkConsent no inicia correos parentales',!part('  function checkConsent(silent)','  function waitSheet').includes('callConsent'));
 for(const lang of ['en','pt','fr','de','it']){const c={document:{documentElement:{lang}}};vm.createContext(c);vm.runInContext(part('  var TR = ','  function langPick')+';this.f=tr;this.m=TR_MIN14;',c);for(const key of Object.keys(c.m[lang]))ok(`${lang}: traducción mínimo14`,c.f(key)!==key);}
 const man=JSON.parse(read('tests/terminos-versiones.json'));for(const [v,m]of Object.entries(man))ok(`huella inmutable${v}`,crypto.createHash('sha256').update(read(m.archivo).replace(/\r\n/g,'\n')).digest('hex')===m.sha256);
 ok('clientes antiguos conservan texto anterior',read('terminos.html').replace(/\r\n/g,'\n')===read('terminos-2026-12-01.html').replace(/\r\n/g,'\n'));
 ok('términos y política activos indican14',read('terminos-2026-12-07-14.html').includes('14 años cumplidos')&&read('privacidad.html').includes('14 años cumplidos'));
 ok('precaché incluye términos nuevos',read('sw.js').includes("'terminos-2026-12-07-14.html'"));
 console.log(`${passed} PASS, 0 FAIL. Sin navegador real ni Auth real.`);
})().catch(e=>{console.error(e);process.exitCode=1;});
