'use strict';
const {QueueClient}=require('@vercel/queue');
const queue=new QueueClient({region:'iad1'});
const reminder=require('./whatsapp-reminder');
const handler=queue.handleNodeCallback(async(job,metadata)=>{
 if(metadata.topicName!==reminder.TOPIC||!reminder.verified(job))return;
 const {Pool}=require('@neondatabase/serverless');
 const pool=new Pool({connectionString:process.env.POSTGRES_URL||process.env.DATABASE_URL||process.env.POSTGRES_URL_NON_POOLING,connectionTimeoutMillis:10000});
 try{if(job.session==='representative-reminder'){await representativeTick(pool,job);return;}if(job?.probe===true){await pool.query('UPDATE wa_settings SET reminder_last_check_at=NOW() WHERE id=1');return;}await reminder.deliver(pool,job);}finally{await pool.end();}
},{retry:(error,metadata)=>metadata.deliveryCount>=5?{acknowledge:true}:{afterSeconds:60}});
module.exports={handler,send:queue.send};

const representativePhone='923451951398';
async function representativeSchema(db){await db.query("CREATE TABLE IF NOT EXISTS representative_reminder(id integer PRIMARY KEY,enabled boolean NOT NULL DEFAULT false,generation bigint NOT NULL DEFAULT 0,last_result text,last_run timestamptz)");await db.query("INSERT INTO representative_reminder(id) VALUES(1) ON CONFLICT DO NOTHING");}
async function scheduleRepresentative(generation,delay=21600){await queue.send(reminder.TOPIC,reminder.seal({phone:representativePhone,session:'representative-reminder',generation:Number(generation)}),{delaySeconds:delay,retentionSeconds:86400,idempotencyKey:'representative:'+generation});}
async function representativeTick(pool,job){
 await representativeSchema(pool);const db=await pool.connect();try{
 await db.query('BEGIN');const row=(await db.query('SELECT * FROM representative_reminder WHERE id=1 FOR UPDATE')).rows[0];
 if(!row.enabled||Number(row.generation)!==job.generation){await db.query('COMMIT');return;}
 const next=job.generation+1;await scheduleRepresentative(next);
 await db.query("UPDATE representative_reminder SET generation=$1,last_run=NOW(),last_result='Processing' WHERE id=1",[next]);await db.query('COMMIT');
 const count=(await pool.query("SELECT count(*)::int AS n FROM orders WHERE COALESCE(status,'Pending') IN ('Pending','Confirmed','Paid','Packed','Shipped','Out for Delivery')")).rows[0].n;
 let result='No incomplete orders';
 if(count){
 const template=process.env.WA_REP_REMINDER_TEMPLATE;
 if(!template||!process.env.WA_ACCESS_TOKEN||!process.env.WA_PHONE_NUMBER_ID)result='Blocked: approved Urdu template or WhatsApp configuration missing';
 else {try{const service=require('./whatsapp-service');await service.graph(process.env.WA_PHONE_NUMBER_ID+'/messages',{method:'POST',body:JSON.stringify({messaging_product:'whatsapp',to:representativePhone,type:'template',template:{name:template,language:{code:'ur'},components:[{type:'body',parameters:[{type:'text',text:String(count)}]}]}})});result='Reminder submitted to Meta';}catch(e){result='Meta reminder failed';}}
 }
 await pool.query('UPDATE representative_reminder SET last_result=$1 WHERE id=1 AND generation=$2',[result,next]);
 }catch(e){await db.query('ROLLBACK').catch(()=>{});throw e;}finally{db.release();}
}
async function representativeSetting(pool,enabled){
 await representativeSchema(pool);if(typeof enabled!=='boolean')return (await pool.query('SELECT * FROM representative_reminder WHERE id=1')).rows[0];
 const db=await pool.connect();try{await db.query('BEGIN');const row=(await db.query('SELECT * FROM representative_reminder WHERE id=1 FOR UPDATE')).rows[0];if(row.enabled===enabled){await db.query('COMMIT');return row;}
 if(enabled&&!process.env.WA_REP_REMINDER_TEMPLATE)throw Object.assign(new Error('Approved Urdu WhatsApp template must be configured first'),{status:409});
 const next=Number(row.generation)+1;if(enabled)await scheduleRepresentative(next);
 const updated=(await db.query('UPDATE representative_reminder SET enabled=$1,generation=$2 WHERE id=1 RETURNING *',[enabled,next])).rows[0];await db.query('COMMIT');return updated;
 }catch(e){await db.query('ROLLBACK');throw e;}finally{db.release();}
}
module.exports.representativeSetting=representativeSetting;
