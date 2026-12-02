'use strict';
const crypto=require('node:crypto');
const allowedHosts=new Set(['fcm.googleapis.com','updates.push.services.mozilla.com','web.push.apple.com']);
function validSubscription(s){
 try{const u=new URL(s.endpoint);if(u.protocol!=='https:'||!allowedHosts.has(u.hostname)||u.port||u.username||u.password||u.hash||u.href.length>2048)return false;
 const valid=(v,n)=>typeof v==='string'&&/^[A-Za-z0-9_-]+$/.test(v)&&Buffer.from(v,'base64url').length===n;
 if(!valid(s.keys?.p256dh,65)||!valid(s.keys?.auth,16))return false;
 crypto.ECDH.convertKey(Buffer.from(s.keys.p256dh,'base64url'),'prime256v1');return true;
 }catch{return false;}
}
async function schema(db){await db.query(`CREATE TABLE IF NOT EXISTS admin_push_keys(id integer PRIMARY KEY CHECK(id=1),public_key text NOT NULL,private_key text NOT NULL);
 CREATE TABLE IF NOT EXISTS admin_push_devices(endpoint text PRIMARY KEY,subscription jsonb NOT NULL,updated_at timestamptz NOT NULL DEFAULT NOW());`);}
async function keys(db){
 let row=(await db.query('SELECT public_key,private_key FROM admin_push_keys WHERE id=1')).rows[0];
 if(!row){const k=require('web-push').generateVAPIDKeys();await db.query('INSERT INTO admin_push_keys VALUES(1,$1,$2) ON CONFLICT DO NOTHING',[k.publicKey,k.privateKey]);row=(await db.query('SELECT public_key,private_key FROM admin_push_keys WHERE id=1')).rows[0];}return row;
}
async function handle(pool,req,res){
 await schema(pool);
 const action=req.body?.action;
 if(action==='push-key'){const k=await keys(pool);return res.json({publicKey:k.public_key});}
 const subscription=req.body?.subscription;
 if(!validSubscription(subscription))return res.status(400).json({error:'Unsupported push subscription'});
 if(action==='push-off'){await pool.query('DELETE FROM admin_push_devices WHERE endpoint=$1',[subscription.endpoint]);return res.json({enabled:false});}
 if(action==='push-on'){
  const db=await pool.connect();try{await db.query('BEGIN');await db.query("SELECT pg_advisory_xact_lock(hashtextextended('rushglow-admin-push',0))");
   const count=(await db.query('SELECT count(*)::int AS n FROM admin_push_devices WHERE endpoint<>$1',[subscription.endpoint])).rows[0].n;
   if(count>=10){await db.query('ROLLBACK');return res.status(409).json({error:'Device limit reached. Turn off an older device.'});}
   await db.query('INSERT INTO admin_push_devices(endpoint,subscription) VALUES($1,$2) ON CONFLICT(endpoint) DO UPDATE SET subscription=EXCLUDED.subscription,updated_at=NOW()',[subscription.endpoint,JSON.stringify({endpoint:subscription.endpoint,keys:subscription.keys})]);await db.query('COMMIT');return res.json({enabled:true});
  }catch(e){await db.query('ROLLBACK');throw e;}finally{db.release();}
 }
 if(action==='push-status'){const row=(await pool.query('SELECT 1 FROM admin_push_devices WHERE endpoint=$1',[subscription.endpoint])).rows[0];return res.json({enabled:!!row});}
 if(action==='push-test'){const row=(await pool.query('SELECT subscription FROM admin_push_devices WHERE endpoint=$1',[subscription.endpoint])).rows[0];if(!row)return res.status(409).json({error:'Enable notifications first'});const k=await keys(pool);const ok=await sendOne(pool,row.subscription,k,{kind:'test'});return res.status(ok?200:502).json({ok});}
 return res.status(400).json({error:'Unknown push action'});
}
async function sendOne(db,subscription,k,event){
 if(!validSubscription(subscription))return false;
 try{await require('web-push').sendNotification(subscription,JSON.stringify(event),{vapidDetails:{subject:'https://rushglow.org',publicKey:k.public_key,privateKey:k.private_key},TTL:3600,urgency:'high',timeout:3500});return true;}
 catch(e){if([404,410].includes(e.statusCode))await db.query('DELETE FROM admin_push_devices WHERE endpoint=$1',[subscription.endpoint]).catch(()=>{});return false;}
}
async function notify(db,kind,phone){
 // Only generic text is shown on the lock screen. The destination is encrypted.
 try{if(kind==='order'){try{await repSchema(db);const r=(await db.query('SELECT subscription FROM rep_push_device WHERE id=1 AND instant_enabled')).rows[0];if(r){const k=await keys(db);await require('web-push').sendNotification(r.subscription,JSON.stringify({kind:'order'}),{vapidDetails:{subject:'https://rushglow.org',publicKey:k.public_key,privateKey:k.private_key},TTL:3600,urgency:'high',timeout:3500});}}catch(e){console.warn('Official mobile order push unavailable',e.statusCode||e.code||e.name);}}const rows=(await db.query('SELECT subscription FROM admin_push_devices LIMIT 10')).rows;if(!rows.length)return;
 const k=await keys(db);const event={kind,...(/^\d{8,15}$/.test(String(phone||''))?{phone:String(phone)}:{})};await Promise.allSettled(rows.map(row=>sendOne(db,row.subscription,k,event)));
 }catch(e){if(e.code!=='42P01')console.error('Admin push unavailable',e.code||e.name);}
}
async function notifyUpdate(pool,updates){
 await schema(pool);
 await pool.query('CREATE TABLE IF NOT EXISTS admin_push_update_sent(endpoint text NOT NULL,version text NOT NULL,PRIMARY KEY(endpoint,version))');
 const version=String(updates.commit||updates.deployed_at||'');if(!version||!updates.summary)throw Error('Update metadata unavailable');
 const rows=(await pool.query('SELECT endpoint,subscription FROM admin_push_devices LIMIT 10')).rows;
 if(!rows.length)return {accepted:0,failed:0,skipped:0,devices:0};
 const k=await keys(pool);const event={kind:'deployment',summary:String(updates.summary).slice(0,650),date:new Date(updates.deployed_at).toLocaleString('ur-PK',{timeZone:'Asia/Karachi'})};
 const results=await Promise.all(rows.map(async row=>{const db=await pool.connect();try{await db.query('BEGIN');await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[row.endpoint+version]);const prior=await db.query('SELECT 1 FROM admin_push_update_sent WHERE endpoint=$1 AND version=$2',[row.endpoint,version]);if(prior.rowCount){await db.query('COMMIT');return 'skipped';}const ok=await sendOne(db,row.subscription,k,event);if(ok)await db.query('INSERT INTO admin_push_update_sent VALUES($1,$2) ON CONFLICT DO NOTHING',[row.endpoint,version]);await db.query('COMMIT');return ok?'accepted':'failed';}catch{await db.query('ROLLBACK').catch(()=>{});return 'failed';}finally{db.release();}}));
 return {devices:rows.length,accepted:results.filter(x=>x==='accepted').length,failed:results.filter(x=>x==='failed').length,skipped:results.filter(x=>x==='skipped').length};
}
module.exports={handle,notify,validSubscription,notifyUpdate};

async function repSchema(db){await schema(db);await db.query("CREATE TABLE IF NOT EXISTS rep_push_device(id integer PRIMARY KEY CHECK(id=1),subscription jsonb NOT NULL); CREATE TABLE IF NOT EXISTS rep_push_invite(id integer PRIMARY KEY CHECK(id=1),hash text NOT NULL,expires timestamptz NOT NULL); ALTER TABLE rep_push_device ADD COLUMN IF NOT EXISTS instant_enabled boolean NOT NULL DEFAULT false");}
async function repInvite(db){await repSchema(db);const token=crypto.randomBytes(32).toString('hex');await db.query("INSERT INTO rep_push_invite VALUES(1,$1,NOW()+interval '30 minutes') ON CONFLICT(id) DO UPDATE SET hash=EXCLUDED.hash,expires=EXCLUDED.expires",[crypto.createHash('sha256').update(token).digest('hex')]);return {token};}
async function repRegister(pool,body){await repSchema(pool);const hash=crypto.createHash('sha256').update(String(body.token||'')).digest('hex');const db=await pool.connect();try{await db.query('BEGIN');const row=(await db.query('SELECT 1 FROM rep_push_invite WHERE hash=$1 AND expires>NOW() FOR UPDATE',[hash])).rows[0];if(!row)throw Object.assign(Error('Invalid or expired invitation'),{status:403});if(body.action==='key'){const k=await keys(db);await db.query('COMMIT');return {publicKey:k.public_key};}if(!validSubscription(body.subscription))throw Object.assign(Error('Invalid subscription'),{status:400});await db.query('INSERT INTO rep_push_device(id,subscription) VALUES(1,$1) ON CONFLICT(id) DO UPDATE SET subscription=EXCLUDED.subscription',[JSON.stringify(body.subscription)]);await db.query('DELETE FROM rep_push_invite WHERE id=1');await db.query('COMMIT');return {registered:true};}catch(e){await db.query('ROLLBACK');throw e;}finally{db.release();}}
async function repReady(db){await repSchema(db);return !!(await db.query('SELECT 1 FROM rep_push_device WHERE id=1')).rowCount;}
async function repNotify(db,count,ids){await repSchema(db);const row=(await db.query('SELECT subscription FROM rep_push_device WHERE id=1')).rows[0];if(!row)return 'No representative device registered';const k=await keys(db);try{await require('web-push').sendNotification(row.subscription,JSON.stringify({kind:'rep_order',count,ids}),{vapidDetails:{subject:'https://rushglow.org',publicKey:k.public_key,privateKey:k.private_key},TTL:3600,timeout:3500});return 'Push accepted';}catch(e){if([404,410].includes(e.statusCode))await db.query('DELETE FROM rep_push_device WHERE id=1 AND subscription=$1::jsonb',[JSON.stringify(row.subscription)]);return 'Push failed';}}
Object.assign(module.exports,{repInvite,repRegister,repReady,repNotify});

async function instantSetting(db,enabled){await repSchema(db);if(typeof enabled==='boolean'){const r=await db.query('UPDATE rep_push_device SET instant_enabled=$1 WHERE id=1',[enabled]);if(!r.rowCount)throw Object.assign(Error('Register official mobile first'),{status:409});}const row=(await db.query('SELECT instant_enabled FROM rep_push_device WHERE id=1')).rows[0];return {registered:!!row,enabled:!!row?.instant_enabled};}module.exports.instantSetting=instantSetting;
