function latestUpdates(){return require('../lib/deployment-updates.json')}
const crypto=require('crypto');
const {Pool}=require('@neondatabase/serverless');
function isAdmin(req){
 try{const raw=(req.headers.cookie||'').match(/(?:^|;\s*)rg_admin=([^;]*)/);if(!raw)return false;
 const parts=decodeURIComponent(raw[1]).split('.'),[exp,sig]=parts,key=process.env.ADMIN_AUTH_SECRET||process.env.RESEND_API_KEY||'';
 if(!key||parts.length!==2||!/^\d+$/.test(exp)||Number(exp)<=Date.now()||!/^[a-f0-9]{64}$/.test(sig||''))return false;
 return crypto.timingSafeEqual(Buffer.from(sig,'hex'),Buffer.from(crypto.createHmac('sha256',key).update(exp).digest('hex'),'hex'));
 }catch{return false}
}

async function sendUpdateDigest(req,res){
 if(!['https://rushglow.org','https://www.rushglow.org'].includes(req.headers.origin))return res.status(403).json({error:'Invalid request origin'});
 if(req.body?.action!=='email-latest-updates')return res.status(400).json({error:'Unknown action'});
 if(!process.env.RESEND_API_KEY)return res.status(503).json({error:'Email service is not configured'});
 const recipients=['ali.sajid7298@gmail.com','rushglow35@gmail.com'];
 const updates=latestUpdates();if(!updates.deployed_at)return res.status(503).json({error:'Deployment update metadata is not available yet. Please refresh after deployment.'});
 const date=new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Karachi',day:'numeric',month:'long',year:'numeric'}).format(new Date(updates.deployed_at));
 const text=['رش گلو کی تازہ ترین اپ ڈیٹس — '+date,'','تازہ ترین لائیو تبدیلی:',updates.summary,'','حالیہ اپ ڈیٹس:',...updates.recent_updates.map(x=>'- '+x.summary),'','اپ ڈیٹ کا وقت (پاکستان): '+new Date(updates.deployed_at).toLocaleString('en-GB',{timeZone:'Asia/Karachi'}),'','Website: https://rushglow.org','Control panel: https://rushglow.org/admin.html','Website Chat Inbox: https://rushglow.org/web-chat-inbox.html','','واٹس ایپ نمبر کی ایکٹیویشن اور میٹا کی منظوری ویب سائٹ کی اپ ڈیٹس سے الگ ہیں۔'].join('\n');
 const results=await Promise.all(recipients.map(async email=>{try{
 const r=await fetch('https://api.resend.com/emails',{method:'POST',signal:AbortSignal.timeout(10000),headers:{Authorization:'Bearer '+process.env.RESEND_API_KEY,'Content-Type':'application/json','Idempotency-Key':'rushglow-updates-'+crypto.createHash('sha256').update(JSON.stringify(updates)).digest('hex').slice(0,32)+'-'+email},body:JSON.stringify({from:process.env.ADMIN_EMAIL_FROM||'RushGlow <verification@rushglow.org>',to:[email],subject:'رش گلو — تازہ ترین اپ ڈیٹس — '+date,text})});
 const data=await r.json().catch(()=>({}));return {email,accepted:r.ok,id:r.ok?data.id:undefined};
 }catch{return {email,accepted:false}}}));
 const ok=results.every(r=>r.accepted);
 return res.status(ok?200:502).json({ok,results,message:ok?'دونوں ایڈمنز کے لیے ای میل بھیجنے کی درخواست قبول ہو گئی۔ ان باکس یا اسپیم چیک کریں۔': 'One or more emails could not be sent. Retry to resend failed requests; accepted requests are deduplicated for 24 hours.'});
}

async function dailyReport(pool){
 if(!process.env.RESEND_API_KEY)throw Error('Email service unavailable');
 const row=(await pool.query("SELECT ((NOW() AT TIME ZONE 'Asia/Karachi')::date-1)::text AS day,count(*)::int AS orders,count(*) FILTER(WHERE status='Delivery Complete')::int AS completed,COALESCE(sum(CASE WHEN price ~ '^[0-9]+([.][0-9]+)?$' THEN price::numeric ELSE 0 END) FILTER(WHERE status='Delivery Complete'),0) AS value FROM orders WHERE (created_at AT TIME ZONE 'Asia/Karachi')::date=(NOW() AT TIME ZONE 'Asia/Karachi')::date-1")).rows[0];
 const contacts=(await pool.query("SELECT count(DISTINCT phone)::int AS n FROM wa_messages WHERE direction='inbound' AND (created_at AT TIME ZONE 'Asia/Karachi')::date=(NOW() AT TIME ZONE 'Asia/Karachi')::date-1")).rows[0].n;
 const text=['RushGlow daily report — '+row.day+' (Pakistan time)','Orders created: '+row.orders,'Of these, currently completed: '+row.completed,'Completed order value: Rs '+row.value,'Customer contacts: '+contacts,'https://rushglow.org/whatsapp-inbox.html'].join('\n');
 const results=await Promise.all(['ali.sajid7298@gmail.com','rushglow35@gmail.com'].map(async email=>{try{const r=await fetch('https://api.resend.com/emails',{method:'POST',signal:AbortSignal.timeout(8000),headers:{Authorization:'Bearer '+process.env.RESEND_API_KEY,'Content-Type':'application/json','Idempotency-Key':'rushglow-daily-'+row.day+'-'+email},body:JSON.stringify({from:process.env.ADMIN_EMAIL_FROM||'RushGlow <verification@rushglow.org>',to:[email],subject:'RushGlow daily report — '+row.day,text})});return r.ok;}catch{return false;}}));return {accepted:results.filter(Boolean).length,failed:results.filter(x=>!x).length};
}
async function pushUpdate(req,res){
 let pool;try{pool=new Pool({connectionString:process.env.POSTGRES_URL||process.env.DATABASE_URL||process.env.POSTGRES_URL_NON_POOLING});const result=await require('../lib/admin-push').notifyUpdate(pool,latestUpdates());if(req.method==='GET'){try{result.dailyReport=await dailyReport(pool);}catch(e){result.dailyReport={failed:2};console.error('Daily report unavailable',e.code||e.name);}}return res.status(result.failed||result.dailyReport?.failed?502:200).json(result);}catch(e){console.error('Update push failed',e.code||e.name);return res.status(500).json({error:'نوٹیفکیشن سروس میں خرابی ہے۔',code:e.code||e.name});}finally{if(pool)await pool.end().catch(()=>{});}
}
module.exports=async(req,res)=>{
 if(req.method==='POST'&&(req.headers['ce-type']||String(req.headers['content-type']||'').includes('cloudevents')))return await require('../lib/whatsapp-reminder-queue').handler(req,res);
 res.setHeader('Cache-Control','no-store');
 if(!['GET','POST'].includes(req.method))return res.status(405).json({error:'Method not allowed'});
 if(req.method==='GET'&&req.query?.update_push==='1'){if(!process.env.CRON_SECRET||req.headers.authorization!=='Bearer '+process.env.CRON_SECRET)return res.status(401).json({error:'Unauthorized'});return await pushUpdate(req,res);}
 if(!isAdmin(req))return res.status(401).json({error:'Admin login required'});
 if(req.method==='POST'&&req.body?.action==='send-update-push'){if(!['https://rushglow.org','https://www.rushglow.org'].includes(req.headers.origin))return res.status(403).json({error:'Invalid origin'});return await pushUpdate(req,res);}
 if(req.method==='POST'&&String(req.body?.action||'').startsWith('push-')){
  if(!['https://rushglow.org','https://www.rushglow.org'].includes(req.headers.origin))return res.status(403).json({error:'Invalid request origin'});
  let pushPool;try{pushPool=new Pool({connectionString:process.env.POSTGRES_URL||process.env.DATABASE_URL||process.env.POSTGRES_URL_NON_POOLING});return await require('../lib/admin-push').handle(pushPool,req,res);}catch(e){console.error('Push setup failed',e.code||e.name);return res.status(500).json({error:'Push notifications unavailable'});}finally{if(pushPool)await pushPool.end().catch(()=>{});}
 }
 if(req.method==='POST')return sendUpdateDigest(req,res);
 if(req.query?.updates==='1')return res.json(latestUpdates());
 let pool;
 try{
 const cs=process.env.POSTGRES_URL||process.env.DATABASE_URL||process.env.POSTGRES_URL_NON_POOLING;
 if(!cs)return res.status(503).json({error:'Notifications unavailable'});
 pool=new Pool({connectionString:cs});
 const q=await pool.query("SELECT * FROM (SELECT 'order'::text AS kind,id::text AS id,created_at,NULL::integer AS rating,NULL::boolean AS approved FROM orders UNION ALL SELECT 'review'::text AS kind,id::text AS id,created_at,rating,approved FROM reviews) events ORDER BY created_at DESC,kind,id DESC LIMIT 100");
 return res.json({events:q.rows});
 }catch(error){console.error('Notification list failed',error.message);return res.status(500).json({error:'Notifications could not be loaded'})}
 finally{if(pool)await pool.end().catch(()=>{})}
};
