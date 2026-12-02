'use strict';
const {Pool}=require('@neondatabase/serverless');
const service=require('../lib/whatsapp-service');
const bot=require('../lib/whatsapp-bot');
const crypto=require('crypto');
function latestUpdates(){return require('../lib/deployment-updates.json')}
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

module.exports=async(req,res)=>{
 if(req.query?.review==='1')return require('../lib/whatsapp-review-handler')(req,res);
 res.setHeader('Cache-Control','no-store');let pool;
 try{
  const q=req.query||{};
  if(req.method==='GET'&&q['hub.mode']){
   if(q['hub.mode']==='subscribe'&&process.env.WA_VERIFY_TOKEN&&service.equal(String(q['hub.verify_token']||''),process.env.WA_VERIFY_TOKEN))return res.status(200).send(String(q['hub.challenge']||''));
   return res.status(403).send('Verification denied');
  }
  const isAdmin=service.admin(req);
  const webhook=req.method==='POST'&&!q.action;
  let body;
  if(webhook){
   if(!process.env.WA_APP_SECRET)return res.status(503).json({error:'WhatsApp webhook not configured'});
   const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;if(size>1000000)return res.status(413).end();chunks.push(Buffer.from(chunk));}
   const raw=Buffer.concat(chunks);
   if(!service.validSignature(raw,req.headers['x-hub-signature-256'],process.env.WA_APP_SECRET))return res.status(401).json({error:'Invalid signature'});
   try{body=JSON.parse(raw.toString('utf8'));}catch{return res.status(400).end();}
   if(body.object!=='whatsapp_business_account')return res.status(400).end();
   if(!process.env.WA_ACCESS_TOKEN||!process.env.WA_PHONE_NUMBER_ID)return res.status(503).json({error:'WhatsApp API connection incomplete'});
  }else if(!(req.method==='GET'&&q.image)&&!isAdmin)return res.status(401).json({error:'Admin login required'});
  const cs=process.env.POSTGRES_URL||process.env.DATABASE_URL||process.env.POSTGRES_URL_NON_POOLING;
  if(!cs)return res.status(503).json({error:'Database not configured'});
  pool=new Pool({connectionString:cs,...(req.method==='GET'&&q.action==='media'?{connectionTimeoutMillis:10000,query_timeout:10000}:{})});
  if(req.method==='GET'&&q.image){
   if(!/^\d+$/.test(String(q.image)))return res.status(400).end();
   const photo=(await pool.query('SELECT photo FROM products WHERE id=$1',[q.image])).rows[0]?.photo||'';
   const inline=/^data:(image\/(?:png|jpeg|webp));base64,([a-zA-Z0-9+/=\s]+)$/.exec(photo);
   if(inline){res.setHeader('Content-Type',inline[1]);return res.send(Buffer.from(inline[2],'base64'));}
   // Public catalog images only; redirects do not receive API credentials.
   if(/^https:\/\//i.test(photo))return res.redirect(302,photo);
   return res.status(404).end();
  }
  // Media is read-only: avoid schema ALTER locks and await its response before pool cleanup.
  if(req.method==='GET'&&q.action==='media')return await require('../lib/whatsapp-media').serve(pool,req,res);
  if(req.method==='GET'&&q.action==='system_updates'){
   const updates=latestUpdates();
   await pool.query('CREATE TABLE IF NOT EXISTS admin_system_updates(version text PRIMARY KEY,summary text NOT NULL,created_at timestamptz NOT NULL)');
   for(const item of updates.recent_updates||[]){if(!item.summary||!Number.isFinite(Date.parse(item.date)))continue;const version=crypto.createHash('sha256').update(item.summary).digest('hex');await pool.query('INSERT INTO admin_system_updates VALUES($1,$2,$3) ON CONFLICT DO NOTHING',[version,item.summary,item.date]);}
   await pool.query('CREATE TABLE IF NOT EXISTS admin_order_completions(order_id text PRIMARY KEY,source text NOT NULL,created_at timestamptz NOT NULL DEFAULT NOW())');
   await pool.query('CREATE TABLE IF NOT EXISTS admin_assistant_messages(id bigserial PRIMARY KEY,body text NOT NULL,role text NOT NULL,created_at timestamptz DEFAULT NOW())');
   const rows=(await pool.query("SELECT * FROM (SELECT version AS id,summary,created_at,'system' AS role FROM admin_system_updates UNION ALL SELECT 'order-'||order_id,'آرڈر #'||order_id||' مکمل ہو گیا۔ ذریعہ: '||CASE WHEN source='owner' THEN 'مالک واٹس ایپ' ELSE 'کنٹرول پینل' END,created_at,'system' FROM admin_order_completions UNION ALL SELECT 'chat-'||id,body,created_at,role FROM admin_assistant_messages) t ORDER BY created_at DESC LIMIT 200")).rows.reverse();
   return res.json(rows);
  }
  await service.schema(pool);
  if(webhook){
   for(const entry of body.entry||[])for(const change of entry.changes||[]){
    const value=change.value||{};
    if(String(value.metadata?.phone_number_id)!==String(process.env.WA_PHONE_NUMBER_ID))continue;
    if(change.field==='smb_message_echoes'){
     for(const echo of value.message_echoes||[])await require('../lib/whatsapp-app-echo').record(pool,echo,value.metadata?.display_phone_number,value.contacts?.find(c=>c.wa_id===echo.to)?.profile?.name||'');
     continue;
    }
    for(const status of value.statuses||[])await pool.query("UPDATE wa_messages SET status=$2,error=$3 WHERE meta_id=$1",[status.id,String(status.status||'').slice(0,40),status.errors?.length?service.metaError(status.errors[0]):null]);
    for(const message of value.messages||[])await service.processMessage(pool,message,value.contacts?.find(c=>c.wa_id===message.from)?.profile?.name||'');
   }
   return res.json({ok:true});
  }
  if(req.method==='GET'&&q.action==='status'){
   const settings=(await pool.query('SELECT enabled,reminder_enabled,reminder_last_check_at FROM wa_settings WHERE id=1')).rows[0];const enabled=settings.enabled;
   const reminderErrors=Number((await pool.query('SELECT COUNT(*) AS count FROM wa_reminders WHERE last_schedule_error IS NOT NULL AND NOT consumed')).rows[0].count);
   const missing=['WA_VERIFY_TOKEN','WA_APP_SECRET','WA_ACCESS_TOKEN','WA_PHONE_NUMBER_ID'].filter(k=>!process.env[k]);
   return res.json({enabled,reminderEnabled:settings.reminder_enabled,reminderErrors,reminderLastCheck:settings.reminder_last_check_at,configured:missing.length===0,missing,callback:'https://rushglow.org/api/whatsapp',phoneId:process.env.WA_PHONE_NUMBER_ID||'',testMode:false});
  }
  if(req.method==='GET'&&q.action==='funnel')return res.json(await require('../lib/whatsapp-funnel').summary(pool));
  if(req.method==='GET'&&q.action==='funnel_chats'){
   try{return res.json(await require('../lib/whatsapp-funnel').customers(pool,String(q.stage||''),String(q.cursor||'0')));}
   catch(e){if(e.status)return res.status(e.status).json({error:e.message});throw e;}
  }
  if(req.method==='GET'&&q.action==='representative_requests')return res.json((await pool.query('SELECT phone,name,representative_requested_at FROM wa_chats WHERE representative_requested_at IS NOT NULL ORDER BY representative_requested_at DESC LIMIT 100')).rows);
  if(req.method==='GET'&&q.action==='chats')return res.json((await pool.query(`SELECT c.phone,c.name,c.paused,c.last_inbound,c.updated_at,c.representative_requested_at,(SELECT body FROM wa_messages m WHERE m.phone=c.phone ORDER BY id DESC LIMIT 1) AS last_message FROM wa_chats c ORDER BY c.representative_requested_at DESC NULLS LAST,c.updated_at DESC LIMIT 100`)).rows);
  if(req.method==='GET'&&q.action==='system_orders'){
   const offset=Number(q.offset||0);if(!Number.isSafeInteger(offset)||offset<0)return res.status(400).json({error:'Invalid page'});
   return res.json((await pool.query("SELECT id,customer_name,product_name,price,COALESCE(status,'Pending') AS status FROM orders WHERE COALESCE(status,'Pending') IN ('Pending','Paid','Packed','Shipped','Out for Delivery') ORDER BY id DESC LIMIT 51 OFFSET $1",[offset])).rows);
  }
  if(req.method==='GET'&&q.action==='order_updates'){
   if(!/^\d{8,15}$/.test(String(q.phone||'')))return res.status(400).json({error:'Invalid customer phone'});
   return res.json(await require('../lib/whatsapp-order-updates').ordersForChat(pool,String(q.phone)));
  }
  if(req.method==='GET'&&q.action==='messages'){
   if(!/^\d{8,15}$/.test(String(q.phone||'')))return res.status(400).end();
   return res.json((await pool.query(`SELECT m.id,m.direction,CASE WHEN m.direction='inbound' AND m.body ~ '^product:[0-9]+$' THEN COALESCE(p.name,'Product no longer available') WHEN m.body IN ('[unsupported]','[unknown]') THEN 'Message content unavailable from Meta. Check the owner WhatsApp Business app.' WHEN m.body='[reaction]' THEN 'Reaction (emoji was not saved for this older message)' ELSE m.body END || CASE WHEN m.direction='inbound' AND (m.payload->>'type' IN ('unsupported','unknown') OR m.body IN ('[unsupported]','[unknown]','Message content unavailable from Meta. Check the owner WhatsApp Business app.')) THEN E'\\nMeta details: type=' || COALESCE(m.payload->>'type','not supplied') || '; code=' || COALESCE(m.payload->'errors'->0->>'code','not supplied') || '; reason=' || LEFT(COALESCE(m.payload->'errors'->0->'error_data'->>'details',m.payload->'errors'->0->>'message',m.payload->'errors'->0->>'title','not supplied'),500) ELSE '' END AS body,m.media_id,m.status,CASE WHEN m.error='Meta error 131026' THEN 'Meta error 131026 · Message could not be delivered. Ask the customer to send a new text message; check their WhatsApp app and blocked contacts.' ELSE m.error END AS error,m.created_at,m.payload->>'type' AS message_type,r.body AS reaction_to_body FROM wa_messages m LEFT JOIN wa_messages r ON r.meta_id=m.payload->'reaction'->>'message_id' AND r.phone=m.phone LEFT JOIN products p ON m.direction='inbound' AND m.body ~ '^product:[0-9]+$' AND p.id::text=substring(m.body from 9) WHERE m.phone=$1 ORDER BY m.id DESC LIMIT 150`,[q.phone])).rows.reverse());
  }
  if(req.method!=='POST')return res.status(405).end();
  const origin=req.headers.origin;if(origin!=='https://rushglow.org'&&origin!=='https://www.rushglow.org')return res.status(403).json({error:'Invalid request origin'});
  // bodyParser is off to verify Meta's exact bytes. Admin requests are parsed here.
  const limit=q.action==='send_invoice'?3400000:10000;
  const chunks=[];let size=0;for await(const chunk of req){size+=chunk.length;if(size>limit)return res.status(413).json({error:'Request too large'});chunks.push(Buffer.from(chunk));}
  try{body=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{return res.status(400).end();}
  if(q.action==='system_chat'){
   const question=String(body?.text||'').trim().slice(0,1500);if(!question)return res.status(400).json({error:'Enter a question'});
   await pool.query('CREATE TABLE IF NOT EXISTS admin_assistant_messages(id bigserial PRIMARY KEY,body text NOT NULL,role text NOT NULL,created_at timestamptz DEFAULT NOW())');
   const report=(await pool.query("SELECT count(*)::int AS orders, count(*) FILTER(WHERE status='Delivery Complete')::int AS completed, COALESCE(sum(CASE WHEN price ~ '^[0-9]+([.][0-9]+)?,0) AS completed_value FROM orders WHERE (created_at AT TIME ZONE 'Asia/Karachi')::date=(NOW() AT TIME ZONE 'Asia/Karachi')::date")).rows[0];
   const contacts=(await pool.query("SELECT count(DISTINCT phone)::int AS contacts FROM wa_messages WHERE direction='inbound' AND created_at>=date_trunc('day',NOW() AT TIME ZONE 'Asia/Karachi') AT TIME ZONE 'Asia/Karachi'")).rows[0];
   const stock=(await pool.query('SELECT name,stock FROM products WHERE stock<=5 ORDER BY stock LIMIT 30')).rows;
   const errors=(await pool.query("SELECT count(*)::int AS errors FROM wa_messages WHERE error IS NOT NULL AND created_at>NOW()-interval '24 hours'")).rows[0];
   const facts={report,contacts,stock,errors};
   let reply='آج کے آرڈرز: '+report.orders+'، مکمل: '+report.completed+'، مکمل آرڈرز کی مالیت: Rs '+report.completed_value+'، رابطے: '+contacts.contacts+'، گزشتہ 24 گھنٹوں کی پیغام خرابیوں کی تعداد: '+errors.errors+'۔ کم اسٹاک: '+(stock.map(x=>x.name+': '+x.stock).join('، ')||'کوئی نہیں');
   if(/^(?:update request|update|اپ ڈیٹ درخواست)\s*[:：]/i.test(question)){reply='آپ کی اپ ڈیٹ درخواست اس چیٹ میں محفوظ کر دی گئی ہے۔ ابھی کوئی کوڈ تبدیل نہیں کیا گیا۔';}
   else if(!/^(?:report|daily report|stock|errors|رپورٹ|اسٹاک)$/i.test(question)&&process.env.GROQ_API_KEY&&!/\d(?:[\s-]*\d){5,}|password|otp|secret|api.key/i.test(question)){
    try{const response=await fetch('https://api.groq.com/openai/v1/chat/completions',{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),headers:{Authorization:'Bearer '+process.env.GROQ_API_KEY,'Content-Type':'application/json'},body:JSON.stringify({model:'openai/gpt-oss-20b',messages:[{role:'system',content:'You are a read-only RushGlow admin assistant. Reply in user language. Use only these aggregate facts for business reports: '+JSON.stringify(facts)+'. Give marketing and sales ideas, not live trend claims. Never claim to execute changes, send messages, approve or modify orders. No tools or credentials. Explain update requests can be recorded using Update request: followed by text.'},{role:'user',content:question}],max_completion_tokens:600,reasoning_effort:'low'})});if(response.ok){const data=await response.json();reply=String(data.choices?.[0]?.message?.content||reply).slice(0,3000);}}catch{}
   }
   await pool.query("INSERT INTO admin_assistant_messages(body,role) VALUES($1,'admin'),($2,'assistant')",[question,reply]);return res.json({ok:true,reply});
  }
  if(q.action==='admin_push'){
   if(body?.action==='email-latest-updates')return await sendUpdateDigest({headers:req.headers,body},res);
   if(body?.action==='send-update-push'){const result=await require('../lib/admin-push').notifyUpdate(pool,require('../lib/deployment-updates.json'));return res.status(result.failed?502:200).json(result);}
   if(!['push-key','push-on','push-off','push-status','push-test'].includes(body?.action))return res.status(400).json({error:'Invalid notification action'});
   return await require('../lib/admin-push').handle(pool,{body},res);
  }
  if(q.action==='send_invoice'){
   try{return res.json(await require('../lib/whatsapp-invoice').send(pool,body));}
   catch(e){if(e.status)return res.status(e.status).json({error:e.message});throw e;}
  }
  if(q.action==='reminder_check'){
   await require('../lib/whatsapp-reminder-queue').send('rushglow-order-followup',require('../lib/whatsapp-reminder').seal({probe:true}),{delaySeconds:3,retentionSeconds:300});
   return res.json({ok:true});
  }
  if(q.action==='reminder_setting'){
   if(typeof body.enabled!=='boolean')return res.status(400).json({error:'Invalid reminder setting'});
   await pool.query('UPDATE wa_settings SET reminder_enabled=$1 WHERE id=1',[body.enabled]);
   if(!body.enabled)await pool.query('UPDATE wa_reminders SET consumed=TRUE WHERE NOT consumed');
   return res.json({ok:true,enabled:body.enabled});
  }
  if(q.action==='enable'){
   if(typeof body.enabled!=='boolean')return res.status(400).end();
   if(body.enabled&&['WA_VERIFY_TOKEN','WA_APP_SECRET','WA_ACCESS_TOKEN','WA_PHONE_NUMBER_ID'].some(k=>!process.env[k]))return res.status(409).json({error:'Complete API settings before enabling replies'});
   await pool.query('UPDATE wa_settings SET enabled=$1 WHERE id=1',[body.enabled]);return res.json({ok:true});
  }
  if(q.action==='connection'){
   if(!process.env.WA_ACCESS_TOKEN||!process.env.WA_PHONE_NUMBER_ID)return res.status(409).json({error:'API credentials missing'});
   const data=await service.graph(process.env.WA_PHONE_NUMBER_ID+'?fields=display_phone_number,verified_name');return res.json({ok:true,display_phone_number:data.display_phone_number,verified_name:data.verified_name});
  }
  if(q.action==='system_order_stage'){
   const id=String(body.id||''),stage=String(body.status||'');
   if(!/^[1-9][0-9]{0,17}$/.test(id)||!['Packed','Shipped','Out for Delivery'].includes(stage))return res.status(400).json({error:'Invalid order or stage'});
   const allowed={Packed:['Pending','Paid'],Shipped:['Packed'], 'Out for Delivery':['Shipped']}[stage];
   if(stage==='Packed'){
    const linked=(await pool.query("SELECT o.id FROM orders o JOIN wa_messages m ON m.meta_id=o.wa_message_id AND m.direction='inbound' WHERE o.id=$1",[id])).rows[0];
    if(linked){try{return res.json(await require('../lib/whatsapp-order-updates').markPacked(pool,id));}catch(e){if(e.status)return res.status(e.status).json({error:e.message});throw e;}}
   }
   const updated=(await pool.query("UPDATE orders SET status=$2 WHERE id=$1 AND COALESCE(status,'Pending')=ANY($3::text[]) RETURNING id,status",[id,stage,allowed])).rows[0];
   if(!updated)return res.status(409).json({error:'Order status changed or stage is not allowed. Refresh orders.'});
   return res.json({id,order_status:stage,notification_status:'not_sent',notification_error:'Status saved. No WhatsApp message sent for this stage.'});
  }
  if(q.action==='complete_order'){
   try{return res.json(await require('../lib/whatsapp-complete').markComplete(pool,body.id));}
   catch(error){if(error.status)return res.status(error.status).json({error:error.message});throw error;}
  }
  if(q.action==='pack_order'){
   try{return res.json(await require('../lib/whatsapp-order-updates').markPacked(pool,body.id));}
   catch(error){if(error.status)return res.status(error.status).json({error:error.message});throw error;}
  }
  const phone=String(body.phone||'');if(!/^\d{8,15}$/.test(phone))return res.status(400).json({error:'Invalid customer phone'});
  if(q.action==='representative_seen'){
   if(typeof body.requested_at!=='string'||!Number.isFinite(Date.parse(body.requested_at)))return res.status(400).json({error:'Invalid request timestamp'});
   const seen=await pool.query('UPDATE wa_chats SET representative_requested_at=NULL WHERE phone=$1 AND date_trunc(\'milliseconds\',representative_requested_at)=$2::timestamptz RETURNING phone',[phone,body.requested_at]);
   return res.json({ok:true,cleared:seen.rows.length>0});
  }
  if(q.action==='pause'){
   await pool.query('UPDATE wa_chats SET paused=$2,representative_requested_at=CASE WHEN $2 THEN representative_requested_at ELSE NULL END,updated_at=NOW() WHERE phone=$1',[phone,!!body.paused]);return res.json({ok:true});
  }
  if(q.action==='reply'){
   if(!process.env.WA_ACCESS_TOKEN||!process.env.WA_PHONE_NUMBER_ID)return res.status(409).json({error:'WhatsApp API not connected'});
   const reply=String(body.text||'').trim();if(!reply||reply.length>4000)return res.status(400).json({error:'Enter a message of 1–4000 characters'});
   const db=await pool.connect();let replyId;try{await db.query('BEGIN');await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['rushglow-wa:'+phone]);const chat=(await db.query('SELECT last_inbound FROM wa_chats WHERE phone=$1',[phone])).rows[0];if(!chat||Date.now()-new Date(chat.last_inbound).getTime()>=23.9*3600000){await db.query('ROLLBACK');return res.status(409).json({error:'Customer service window closed. Customer must message again, or an approved template is required.'});}await db.query('UPDATE wa_chats SET paused=TRUE,updated_at=NOW() WHERE phone=$1',[phone]);replyId=await service.enqueue(db,phone,bot.text(reply),'human');await db.query('COMMIT');}catch(e){await db.query('ROLLBACK');throw e;}finally{db.release();}
   await service.flush(pool,phone);
   await pool.query("UPDATE wa_chats SET representative_requested_at=NULL WHERE phone=$1 AND EXISTS(SELECT 1 FROM wa_messages WHERE id=$2 AND status IN('sent','delivered','read'))",[phone,replyId]);
   return res.json({ok:true});
  }
  return res.status(400).json({error:'Unknown action'});
 }catch(e){console.error('WhatsApp service error',e.code||e.name);return res.status(503).json({error:'WhatsApp service temporarily unavailable',...(e.code?{code:e.code}:{})});}
 finally{if(pool)await pool.end().catch(()=>{});}
};
module.exports.config={api:{bodyParser:false}};

 THEN price::numeric ELSE 0 END) FILTER(WHERE status='Delivery Complete'),0) AS completed_value FROM orders WHERE (created_at AT TIME ZONE 'Asia/Karachi')::date=(NOW() AT TIME ZONE 'Asia/Karachi')::date")).rows[0];
   const contacts=(await pool.query("SELECT count(DISTINCT phone)::int AS contacts FROM wa_messages WHERE direction='inbound' AND created_at>=date_trunc('day',NOW() AT TIME ZONE 'Asia/Karachi') AT TIME ZONE 'Asia/Karachi'")).rows[0];
   const stock=(await pool.query('SELECT name,stock FROM products WHERE stock<=5 ORDER BY stock LIMIT 30')).rows;
   const errors=(await pool.query("SELECT count(*)::int AS errors FROM wa_messages WHERE error IS NOT NULL AND created_at>NOW()-interval '24 hours'")).rows[0];
   const facts={report,contacts,stock,errors};
   let reply='آج کے آرڈرز: '+report.orders+'، مکمل: '+report.completed+'، مکمل آرڈرز کی مالیت: Rs '+report.completed_value+'، رابطے: '+contacts.contacts+'، گزشتہ 24 گھنٹوں کی پیغام خرابیوں کی تعداد: '+errors.errors+'۔ کم اسٹاک: '+(stock.map(x=>x.name+': '+x.stock).join('، ')||'کوئی نہیں');
   if(/^(?:update request|update|اپ ڈیٹ درخواست)\s*[:：]/i.test(question)){reply='آپ کی اپ ڈیٹ درخواست اس چیٹ میں محفوظ کر دی گئی ہے۔ ابھی کوئی کوڈ تبدیل نہیں کیا گیا۔';}
   else if(!/^(?:report|daily report|stock|errors|رپورٹ|اسٹاک)$/i.test(question)&&process.env.GROQ_API_KEY&&!/\d(?:[\s-]*\d){5,}|password|otp|secret|api.key/i.test(question)){
    try{const response=await fetch('https://api.groq.com/openai/v1/chat/completions',{method:'POST',redirect:'error',signal:AbortSignal.timeout(8000),headers:{Authorization:'Bearer '+process.env.GROQ_API_KEY,'Content-Type':'application/json'},body:JSON.stringify({model:'openai/gpt-oss-20b',messages:[{role:'system',content:'You are a read-only RushGlow admin assistant. Reply in user language. Use only these aggregate facts for business reports: '+JSON.stringify(facts)+'. Give marketing and sales ideas, not live trend claims. Never claim to execute changes, send messages, approve or modify orders. No tools or credentials. Explain update requests can be recorded using Update request: followed by text.'},{role:'user',content:question}],max_completion_tokens:600,reasoning_effort:'low'})});if(response.ok){const data=await response.json();reply=String(data.choices?.[0]?.message?.content||reply).slice(0,3000);}}catch{}
   }
   await pool.query("INSERT INTO admin_assistant_messages(body,role) VALUES($1,'admin'),($2,'assistant')",[question,reply]);return res.json({ok:true,reply});
  }
  if(q.action==='admin_push'){
   if(body?.action==='email-latest-updates')return await sendUpdateDigest({headers:req.headers,body},res);
   if(body?.action==='send-update-push'){const result=await require('../lib/admin-push').notifyUpdate(pool,require('../lib/deployment-updates.json'));return res.status(result.failed?502:200).json(result);}
   if(!['push-key','push-on','push-off','push-status','push-test'].includes(body?.action))return res.status(400).json({error:'Invalid notification action'});
   return await require('../lib/admin-push').handle(pool,{body},res);
  }
  if(q.action==='send_invoice'){
   try{return res.json(await require('../lib/whatsapp-invoice').send(pool,body));}
   catch(e){if(e.status)return res.status(e.status).json({error:e.message});throw e;}
  }
  if(q.action==='reminder_check'){
   await require('../lib/whatsapp-reminder-queue').send('rushglow-order-followup',require('../lib/whatsapp-reminder').seal({probe:true}),{delaySeconds:3,retentionSeconds:300});
   return res.json({ok:true});
  }
  if(q.action==='reminder_setting'){
   if(typeof body.enabled!=='boolean')return res.status(400).json({error:'Invalid reminder setting'});
   await pool.query('UPDATE wa_settings SET reminder_enabled=$1 WHERE id=1',[body.enabled]);
   if(!body.enabled)await pool.query('UPDATE wa_reminders SET consumed=TRUE WHERE NOT consumed');
   return res.json({ok:true,enabled:body.enabled});
  }
  if(q.action==='enable'){
   if(typeof body.enabled!=='boolean')return res.status(400).end();
   if(body.enabled&&['WA_VERIFY_TOKEN','WA_APP_SECRET','WA_ACCESS_TOKEN','WA_PHONE_NUMBER_ID'].some(k=>!process.env[k]))return res.status(409).json({error:'Complete API settings before enabling replies'});
   await pool.query('UPDATE wa_settings SET enabled=$1 WHERE id=1',[body.enabled]);return res.json({ok:true});
  }
  if(q.action==='connection'){
   if(!process.env.WA_ACCESS_TOKEN||!process.env.WA_PHONE_NUMBER_ID)return res.status(409).json({error:'API credentials missing'});
   const data=await service.graph(process.env.WA_PHONE_NUMBER_ID+'?fields=display_phone_number,verified_name');return res.json({ok:true,display_phone_number:data.display_phone_number,verified_name:data.verified_name});
  }
  if(q.action==='complete_order'){
   try{return res.json(await require('../lib/whatsapp-complete').markComplete(pool,body.id));}
   catch(error){if(error.status)return res.status(error.status).json({error:error.message});throw error;}
  }
  if(q.action==='pack_order'){
   try{return res.json(await require('../lib/whatsapp-order-updates').markPacked(pool,body.id));}
   catch(error){if(error.status)return res.status(error.status).json({error:error.message});throw error;}
  }
  const phone=String(body.phone||'');if(!/^\d{8,15}$/.test(phone))return res.status(400).json({error:'Invalid customer phone'});
  if(q.action==='representative_seen'){
   if(typeof body.requested_at!=='string'||!Number.isFinite(Date.parse(body.requested_at)))return res.status(400).json({error:'Invalid request timestamp'});
   const seen=await pool.query('UPDATE wa_chats SET representative_requested_at=NULL WHERE phone=$1 AND date_trunc(\'milliseconds\',representative_requested_at)=$2::timestamptz RETURNING phone',[phone,body.requested_at]);
   return res.json({ok:true,cleared:seen.rows.length>0});
  }
  if(q.action==='pause'){
   await pool.query('UPDATE wa_chats SET paused=$2,representative_requested_at=CASE WHEN $2 THEN representative_requested_at ELSE NULL END,updated_at=NOW() WHERE phone=$1',[phone,!!body.paused]);return res.json({ok:true});
  }
  if(q.action==='reply'){
   if(!process.env.WA_ACCESS_TOKEN||!process.env.WA_PHONE_NUMBER_ID)return res.status(409).json({error:'WhatsApp API not connected'});
   const reply=String(body.text||'').trim();if(!reply||reply.length>4000)return res.status(400).json({error:'Enter a message of 1–4000 characters'});
   const db=await pool.connect();let replyId;try{await db.query('BEGIN');await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['rushglow-wa:'+phone]);const chat=(await db.query('SELECT last_inbound FROM wa_chats WHERE phone=$1',[phone])).rows[0];if(!chat||Date.now()-new Date(chat.last_inbound).getTime()>=23.9*3600000){await db.query('ROLLBACK');return res.status(409).json({error:'Customer service window closed. Customer must message again, or an approved template is required.'});}await db.query('UPDATE wa_chats SET paused=TRUE,updated_at=NOW() WHERE phone=$1',[phone]);replyId=await service.enqueue(db,phone,bot.text(reply),'human');await db.query('COMMIT');}catch(e){await db.query('ROLLBACK');throw e;}finally{db.release();}
   await service.flush(pool,phone);
   await pool.query("UPDATE wa_chats SET representative_requested_at=NULL WHERE phone=$1 AND EXISTS(SELECT 1 FROM wa_messages WHERE id=$2 AND status IN('sent','delivered','read'))",[phone,replyId]);
   return res.json({ok:true});
  }
  return res.status(400).json({error:'Unknown action'});
 }catch(e){console.error('WhatsApp service error',e.code||e.name);return res.status(503).json({error:'WhatsApp service temporarily unavailable',...(e.code?{code:e.code}:{})});}
 finally{if(pool)await pool.end().catch(()=>{});}
};
module.exports.config={api:{bodyParser:false}};

