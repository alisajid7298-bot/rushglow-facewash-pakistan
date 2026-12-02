'use strict';
const fs=require('fs'),path=require('path'),cp=require('child_process');
const root=path.join(__dirname,'..');
const escape=s=>String(s).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
let history=[];
try{history=cp.execFileSync('git',['log','-8','--format=%cI%x09%s'],{cwd:root,encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim().split('\n').filter(Boolean).map(line=>{const i=line.indexOf('\t');return {date:line.slice(0,i),summary:line.slice(i+1).slice(0,1000)}})}catch{}
const message=String(process.env.VERCEL_GIT_COMMIT_MESSAGE||history[0]?.summary||'Website deployment updated').trim().slice(0,2000);
const deployedAt=new Date().toISOString();
const baseline=JSON.parse(fs.readFileSync(path.join(root,'lib/update-history.json'),'utf8'));
const seen=new Set();const recent=[{date:deployedAt,summary:message},...history,...baseline].filter(x=>{if(!x.summary||seen.has(x.summary))return false;seen.add(x.summary);return true}).slice(0,12);
const urdu=s=>{const rules=[[/Add system order stages/i,'اے آئی سسٹم میں آرڈر پیک، روانہ اور ڈیلیوری کے لیے روانہ کرنے کے اختیارات شامل کیے گئے۔'],[/Add system order management/i,'اے آئی سسٹم میں زیر التوا آرڈرز کی فہرست، تفصیلات اور تصدیق کے بعد آرڈر مکمل کرنے کا اختیار شامل کیا گیا۔'],[/Add admin assistant/i,'رش گلو اے آئی چیٹ میں رپورٹس، اسٹاک، خرابیوں، مارکیٹنگ مشوروں اور آرڈر تکمیل کا ریکارڈ شامل کیا گیا۔'],[/Add system update chat/i,'واٹس ایپ ان باکس میں صرف ایڈمنز کے لیے رش گلو اے آئی سسٹم کی الگ چیٹ اور اپ ڈیٹس کی تاریخ شامل کی گئی۔'],[/Fix email digest route/i,'دونوں ایڈمنز کو اپ ڈیٹ ای میل بھیجنے کے لیے موجودہ محفوظ رابطہ استعمال کیا گیا۔'],[/Fix push existing route/i,'موبائل اپ ڈیٹ بھیجنے کے لیے موجودہ محفوظ نوٹیفکیشن رابطہ استعمال کیا گیا تاکہ 404 خرابی دور ہو۔'],[/Fix push response/i,'موبائل اپ ڈیٹ نوٹیفکیشن کے سرور جواب اور کامیابی یا ناکامی کی رپورٹ درست کی گئی۔'],[/Update push digest/i,'موبائل پر تازہ ترین لائیو اپ ڈیٹ کی تفصیلات بھیجنے کا بٹن اور روزانہ خودکار نوٹیفکیشن کا نظام شامل کیا گیا۔'],[/Restore Smart AI question routing/i,'اسمارٹ اے آئی کو سوالات بھیجنے کا مسئلہ درست کیا؛ غیر ضروری نمائندہ منتقلی کم کی اور اے آئی کی ناکامی ریکارڈ کرنے کا انتظام کیا۔'],[/Use approved services guidance response/i,'سروسز کے سوال کا منظور شدہ جواب شامل کیا، جس میں قیمتوں کے بجائے جلد کی ضروریات پوچھی جاتی ہیں۔'],[/Answer services and products FAQ/i,'سروسز اور مصنوعات کے سوال کا خودکار جواب شامل کیا۔'],[/Urdu update digest|اردو اپ ڈیٹ رپورٹ/i,'کنٹرول پینل اور ای میل میں تازہ ترین اپ ڈیٹس کی اردو رپورٹ شامل کی۔']];return rules.find(([p])=>p.test(s))?.[1]||s;};
const metadata={deployed_at:deployedAt,commit:process.env.VERCEL_GIT_COMMIT_SHA||'',summary:urdu(message),recent_updates:recent.map(x=>({...x,summary:urdu(x.summary)}))};
fs.writeFileSync(path.join(root,'lib/deployment-updates.json'),JSON.stringify(metadata,null,2)+'\n');
const date=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Karachi',day:'numeric',month:'long',year:'numeric'}).format(new Date(deployedAt));
let html=fs.readFileSync(path.join(root,'admin.html'),'utf8');
html=html.replace(/(<summary id="emailUpdatesHeading"[^>]*>)[\s\S]*?(<\/summary>)/,(_,a,b)=>a+'تازہ ترین اپ ڈیٹس — '+escape(date)+b);
html=html.replace(/(<p id="emailUpdatesDescription">)[\s\S]*?(<\/p>)/,(_,a,b)=>a+'تازہ ترین لائیو تبدیلی: '+escape(metadata.summary)+b);
fs.writeFileSync(path.join(root,'admin.html'),html);
console.log('Generated deployment update summary for '+date);
