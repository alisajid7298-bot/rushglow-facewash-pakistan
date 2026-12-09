'use strict';
const crypto=require('node:crypto');
const bot=require('./whatsapp-bot');
const key=()=>process.env.ADMIN_AUTH_SECRET||process.env.RESEND_API_KEY||'';
function equal(a,b){return typeof a==='string'&&typeof b==='string'&&a.length===b.length&&crypto.timingSafeEqual(Buffer.from(a),Buffer.from(b));}
function admin(req){try{const token=decodeURIComponent((req.headers.cookie||'').match(/(?:^|;\s*)rg_admin=([^;]*)/)?.[1]||'');const [exp,sig,...rest]=token.split('.');return !!key()&&!rest.length&&/^\d+$/.test(exp)&&Number(exp)>Date.now()&&equal(sig,crypto.createHmac('sha256',key()).update(exp).digest('hex'));}catch{return false;}}
function validSignature(raw,signature,secret){return !!secret&&equal(signature,'sha256='+crypto.createHmac('sha256',secret).update(raw).digest('hex'));}
async function schema(db){
  await db.query(`CREATE TABLE IF NOT EXISTS wa_settings(id INTEGER PRIMARY KEY CHECK(id=1),enabled BOOLEAN NOT NULL DEFAULT FALSE);
    INSERT INTO wa_settings(id) VALUES(1) ON CONFLICT DO NOTHING;
    CREATE TABLE IF NOT EXISTS wa_chats(phone TEXT PRIMARY KEY,name TEXT NOT NULL DEFAULT '',state JSONB NOT NULL DEFAULT '{}',paused BOOLEAN NOT NULL DEFAULT FALSE,last_inbound TIMESTAMPTZ,updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
    CREATE TABLE IF NOT EXISTS wa_messages(id BIGSERIAL PRIMARY KEY,meta_id TEXT UNIQUE,phone TEXT NOT NULL,direction TEXT NOT NULL,body TEXT NOT NULL DEFAULT '',media_id TEXT,payload JSONB,status TEXT NOT NULL DEFAULT 'received',error TEXT,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
    ALTER TABLE wa_chats ADD COLUMN IF NOT EXISTS representative_requested_at TIMESTAMPTZ;
    CREATE INDEX IF NOT EXISTS wa_messages_phone_id ON wa_messages(phone,id);
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS wa_message_id TEXT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS wa_packed_message_id BIGINT;
    ALTER TABLE orders ADD COLUMN IF NOT EXISTS wa_completed_message_id BIGINT;
    CREATE UNIQUE INDEX IF NOT EXISTS orders_wa_message_id ON orders(wa_message_id) WHERE wa_message_id IS NOT NULL;`);
  await require('./whatsapp-funnel').schema(db);
  await require('./whatsapp-reminder').schema(db);
}
async function products(db){
 const rows=(await db.query('SELECT id,name,price,stock,photo,bundle_ids FROM products ORDER BY id DESC')).rows;
 const byId=new Map(rows.map(p=>[String(p.id),p]));
 return rows.map(p=>{let ids=[];try{ids=JSON.parse(p.bundle_ids||'[]')}catch{}return {...p,stock:ids.length?Math.min(...ids.map(id=>Number(byId.get(String(id))?.stock||0))):p.stock};});
}
function metaError(error){
 const code=String(error?.code||'');
 const detail=String(error?.error_data?.details||error?.message||'').replace(/[\r\n]+/g,' ').slice(0,600);
 const help=code==='131026'?'Message could not be delivered. Ask the customer to send a new text message; check their WhatsApp app and blocked contacts.':code==='131051'?'Meta could not provide this message format. Check the original message in the owner WhatsApp Business app.':'';
 return ['Meta error '+(code||'unknown'),help,detail].filter(Boolean).join(' · ');
}
async function graph(path,options={}){
 const response=await fetch('https://graph.facebook.com/v25.0/'+path,{...options,signal:AbortSignal.timeout(15000),headers:{Authorization:'Bearer '+process.env.WA_ACCESS_TOKEN,'Content-Type':'application/json',...options.headers}});
 const data=await response.json().catch(()=>({}));
 if(!response.ok){const e=new Error('WhatsApp API request failed');e.code=String(data.error?.code||response.status);e.metaDescription=metaError(data.error||{code:response.status});throw e;}
 return data;
}
async function enqueue(db,phone,payload,direction='bot'){
 let body=payload.text?.body||payload.interactive?.body?.text||payload.image?.caption||'';
 // WhatsApp bold markup belongs in message bodies, never in reply button titles.
 if(direction==='bot'||direction==='order_update'){
  const bold=body.split('\n').map(line=>/[\u0600-\u06ff]/.test(line)&&!/^\*.*\*$/.test(line)?'*'+line+'*':line).join('\n');
  if(payload.text)payload={...payload,text:{...payload.text,body:bold}};
  else if(payload.interactive)payload={...payload,interactive:{...payload.interactive,body:{...payload.interactive.body,text:bold}}};
  else if(payload.image)payload={...payload,image:{...payload.image,caption:bold}};
  body=bold;
 }
 return (await db.query("INSERT INTO wa_messages(phone,direction,body,payload,status) VALUES($1,$2,$3,$4,'queued') RETURNING id",[phone,direction,body,JSON.stringify(payload)])).rows[0].id;
}
async function flush(db,phone){
 const pending=(await db.query("SELECT id,payload FROM wa_messages WHERE phone=$1 AND status='queued' ORDER BY id",[phone])).rows;
 for(const row of pending){
  const claimed=await db.query("UPDATE wa_messages SET status='sending' WHERE id=$1 AND status='queued' RETURNING id",[row.id]);
  if(!claimed.rows.length)continue;
  try{const result=await graph(process.env.WA_PHONE_NUMBER_ID+'/messages',{method:'POST',body:JSON.stringify({messaging_product:'whatsapp',recipient_type:'individual',to:phone,...row.payload})});
   await db.query("UPDATE wa_messages SET status='sent',meta_id=$2 WHERE id=$1",[row.id,result.messages?.[0]?.id||null]);
  }catch(e){await db.query("UPDATE wa_messages SET status='failed',error=$2 WHERE id=$1",[row.id,e.metaDescription||(e.code?'Meta error '+e.code:'Delivery uncertain; check WhatsApp before retrying')]);console.error('WhatsApp send failed',e.code||e.name);}
 }
}
async function createOrder(db,state,messageId){
 const existing=(await db.query('SELECT * FROM orders WHERE wa_message_id=$1',[messageId])).rows[0];if(existing)return existing;
 const p=(await db.query('SELECT id,name,price,bundle_ids FROM products WHERE id=$1',[state.productId])).rows[0];
 if(!p)throw new Error('STOCK');
 const amount=bot.price(p.price);if(amount!==state.unitPrice)throw new Error('PRICE:'+amount);
 let ids=[];try{ids=JSON.parse(p.bundle_ids||'[]')}catch{}
 const components=ids.length?(await db.query('SELECT id,name FROM products WHERE id=ANY($1::bigint[]) ORDER BY id',[ids])).rows:[p];
 if(ids.length&&components.length!==new Set(ids.map(String)).size)throw new Error('STOCK');
 const quantities=new Map();for(const id of ids.length?ids:[p.id])quantities.set(String(id),(quantities.get(String(id))||0)+1);
 for(const [id,quantity] of [...quantities].sort((a,b)=>Number(a[0])-Number(b[0]))){if(!(await db.query('UPDATE products SET stock=stock-$2 WHERE id=$1 AND stock>=$2 RETURNING id',[id,quantity])).rows.length)throw new Error('STOCK');}
 const charge=bot.delivery(state.city),items=[{id:p.id,name:p.name,price:String(amount),qty:1,...(ids.length?{bundle_components:components}: {})}];
 return (await db.query(`INSERT INTO orders(product_id,product_name,price,customer_name,phone,address,city,notes,payment_method,transaction_id,delivery,items,traffic_source,wa_message_id,status)
  VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'WhatsApp',$13,'Pending') RETURNING *`,[p.id,p.name,String(amount+charge),state.name,state.phone,state.address,state.city,'WhatsApp order'+(state.payment==='EasyPaisa'?' — payment requires manual verification':'')+(state.paymentMediaId?' — receipt available in WhatsApp inbox':''),state.payment,state.transactionId||'',String(charge),JSON.stringify(items),messageId])).rows[0];
}
function extract(message){
 const originalType=String(message.type||'unknown');
 const unknown=['unsupported','unknown'].includes(originalType);
 const candidates=['text','image','audio','video','sticker','button','interactive'].filter(k=>k==='text'?typeof message.text?.body==='string'&&message.text.body.trim():['image','audio','video','sticker'].includes(k)?Boolean(message[k]?.id):k==='button'?Boolean(message.button?.payload||message.button?.text):Boolean(message.interactive?.button_reply?.id||message.interactive?.list_reply?.id));
 const type=unknown&&candidates.length===1?candidates[0]:originalType;
 const unsupported=['unsupported','unknown'].includes(type);
 const reaction=type==='reaction'?{emoji:String(message.reaction?.emoji||'').slice(0,64),message_id:String(message.reaction?.message_id||'').slice(0,500)}:null;
 return {type,unsupported,audio:type==='audio',video:type==='video',sticker:type==='sticker',text:unsupported?'Message content unavailable from Meta. Check the owner WhatsApp Business app.':reaction?(reaction.emoji?'Reaction: '+reaction.emoji:'Reaction removed'):(message.text?.body||message.image?.caption||message.video?.caption||message.button?.text||message.interactive?.list_reply?.title||message.interactive?.button_reply?.title||(type==='audio'?'Voice message':'')),action:message.interactive?.button_reply?.id||message.interactive?.list_reply?.id||message.button?.payload||'',mediaId:message.image?.id||message.audio?.id||message.video?.id||message.sticker?.id||null,reaction};
}
async function processMessage(pool,message,profile){
 const phone=String(message.from||'');if(!/^\d{8,15}$/.test(phone)||!message.id)return;
 const db=await pool.connect();let order,addressAlert,committed=false,newMessage=false,processed=false,pushKind='message';
 try{
  await db.query('BEGIN');await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['rushglow-wa:'+phone]);
  const input=extract(message);
  const selected=/^(?:product|order_product):(\d+)$/.exec(input.action);
  if(selected){const product=(await products(db)).find(p=>String(p.id)===selected[1]);input.text=product?bot.productName(product):input.action;}
  const inserted=await db.query("INSERT INTO wa_messages(meta_id,phone,direction,body,media_id,status,created_at,payload) VALUES($1,$2,'inbound',$3,$4,'received',to_timestamp($5),$6) ON CONFLICT(meta_id) DO UPDATE SET body=EXCLUDED.body,media_id=EXCLUDED.media_id,payload=EXCLUDED.payload,status='received',error=NULL WHERE wa_messages.phone=EXCLUDED.phone AND wa_messages.direction='inbound' AND (wa_messages.payload->>'type' IN ('unsupported','unknown') OR wa_messages.body='Message content unavailable from Meta. Check the owner WhatsApp Business app.') AND EXCLUDED.payload->>'type' NOT IN ('unsupported','unknown') AND $7::boolean RETURNING id",[message.id,phone,input.text||input.action||'['+message.type+']',input.mediaId,Number(message.timestamp)||Math.floor(Date.now()/1000),input.reaction?JSON.stringify({type:'reaction',reaction:input.reaction}):JSON.stringify({type:input.type,...(input.unsupported?{errors:(message.errors||[]).slice(0,5).map(e=>({code:e.code,details:String(e.error_data?.details||e.message||e.title||'').slice(0,600)}))}:{})}),!input.unsupported&&Boolean(input.text||input.action||input.mediaId||input.reaction)]);
  if(!inserted.rows.length){await db.query('COMMIT');await flush(pool,phone);await require('./whatsapp-reminder').schedule(pool,phone);return;}
  newMessage=Date.now()-(Number(message.timestamp)||Math.floor(Date.now()/1000))*1000<24*3600000;
  // Unsupported notifications contain no customer content: record them without
  // resetting checkout, extending the reply window or sending an automatic reply.
  if(input.unsupported){
   await db.query("INSERT INTO wa_chats(phone,name) VALUES($1,$2) ON CONFLICT(phone) DO UPDATE SET name=CASE WHEN $2<>'' THEN $2 ELSE wa_chats.name END,updated_at=NOW()",[phone,String(profile||'').slice(0,100)]);
   await db.query('COMMIT');committed=true;return;
  }
  if(!input.reaction)await db.query(`INSERT INTO wa_chats(phone,name,last_inbound) VALUES($1,$2,to_timestamp($3)) ON CONFLICT(phone) DO UPDATE SET name=CASE WHEN $2<>'' THEN $2 ELSE wa_chats.name END,last_inbound=GREATEST(wa_chats.last_inbound,to_timestamp($3)),updated_at=NOW()`,[phone,String(profile||'').slice(0,100),Number(message.timestamp)||Math.floor(Date.now()/1000)]);
  const chat=(await db.query('SELECT * FROM wa_chats WHERE phone=$1',[phone])).rows[0];
  const enabled=(await db.query('SELECT enabled FROM wa_settings WHERE id=1')).rows[0].enabled;
  if(!enabled||!chat||chat.paused){await db.query('COMMIT');committed=true;return;}
  // Do not send automated free-form replies to events outside the customer service window.
  if(Date.now()-(input.reaction?new Date(chat.last_inbound).getTime():Number(message.timestamp)*1000)>23.9*3600000){await db.query('COMMIT');committed=true;return;}
  // Welcome reactions without consuming or resetting the customer's checkout step.
  const available=await products(db),ai=require('./whatsapp-ai');
  const firstContact=!chat.state?.stage&&!input.reaction&&!(await db.query("SELECT 1 FROM wa_messages WHERE phone=$1 AND meta_id IS DISTINCT FROM $2 AND direction IN ('inbound','outbound','human','app_owner') AND COALESCE(payload->>'type','') NOT IN ('unsupported','unknown') LIMIT 1",[phone,message.id])).rows.length;
  let result;
  const wasVoice=input.audio;
  async function voiceFailure(reason){
   await db.query("UPDATE wa_messages SET body=body || $2,error=$3 WHERE meta_id=$1",[message.id,'\nVoice AI: '+reason,reason]);
   await db.query('COMMIT');committed=true;
  }
  if(wasVoice){
   if(!ai.enabled()){await voiceFailure('Voice AI disabled or not configured');return;}
   const transcript=await ai.transcribe(input.mediaId,graph);
   if(!transcript){await voiceFailure('Audio download or transcription failed');return;}
   await db.query("UPDATE wa_messages SET body=$2 WHERE meta_id=$1",[message.id,'Voice transcription: '+transcript]);
   input.text=transcript;input.audio=false;input.mediaId=null;
  }
  // Resolve acknowledgements and status questions against orders linked to this exact chat.
  const phrase=String(input.text||'').trim().toLowerCase().replace(/[.!،۔]+$/g,'').trim();
  const acknowledgement=/^(?:yes|ok|okay|thanks|thank you|ji|g|ji ha|g ha|haan|han|theek hai|aw|ao|manana|shukriya|confirm|confirmed|order confirm|order confirmed|جی|ہاں|ٹھیک ہے|شکریہ|مننه|هو)$/.test(phrase);
  const statusQuestion=/^(?:order status|my order|where is my order|mera order kahan hai|mera order confirm hai|order confirm hai|آرڈر کی صورتحال|میرا آرڈر کہاں ہے)[?؟ ]*$/.test(phrase);
  if(!result&&!input.reaction&&!input.audio&&(statusQuestion||(acknowledgement&&(!chat.state?.stage||['complete','menu'].includes(chat.state.stage))))){
   const linked=(await db.query("SELECT o.id,o.product_name,o.status FROM orders o JOIN wa_messages m ON m.meta_id=o.wa_message_id AND m.direction='inbound' WHERE m.phone=$1 ORDER BY o.id DESC LIMIT 1",[phone])).rows[0];
   if(linked){
    const reply='Your existing RushGlow order #'+linked.id+' ('+linked.product_name+') — status: '+(linked.status||'Pending')+'. No new order has been created. Thank you!';
    result={state:chat.state,messages:[bot.text(reply)]};
   }
  }
  if(!result&&!input.action&&!input.reaction&&!input.audio&&!input.video&&!input.sticker&&(!chat.state?.stage||['menu','complete'].includes(chat.state.stage))&&phrase.length>=5&&phrase.length<=200&&!acknowledgement&&!statusQuestion){
   await db.query('CREATE TABLE IF NOT EXISTS wa_knowledge(question text PRIMARY KEY,answer text NOT NULL)');
   const learned=(await db.query('SELECT answer FROM wa_knowledge WHERE question=$1',[String(input.text||'').trim().toLowerCase()])).rows[0];
   if(learned)result={state:chat.state,messages:[bot.text(learned.answer)]};
  }
  if(!result&&!input.action&&!input.reaction&&(!chat.state?.stage||['menu','complete'].includes(chat.state.stage))){
   if(/^https:\/\/rushglow\.org\/representative-reminder\.html(?:#\S+)?$/i.test(String(input.text||'').trim()))result={state:chat.state,messages:[]};
   else if(/\b(?:permission|promision|promission|permis(?:sion)?|parmision)\b/i.test(phrase)&&require('./whatsapp-questions').language(phrase)==='ps')result={state:chat.state,messages:[bot.text('Taso da kom permission khabara kawai? Za pa khpala permission na sham warkolay. Lag ye wazeh ka.')]};
  }
  // Interpret short answers to a recent support question locally, without sending addresses to AI.
  let contextLanguage=null;
  if(!result&&!input.action&&!input.reaction&&!input.audio&&!input.video&&!input.sticker&&(!chat.state?.stage||['menu','complete'].includes(chat.state.stage))){
   const turns=(await db.query("SELECT direction,body FROM wa_messages WHERE phone=$1 AND meta_id IS DISTINCT FROM $2 AND body IS NOT NULL AND created_at>NOW()-interval '48 hours' ORDER BY id DESC LIMIT 12",[phone,message.id])).rows;
   const manual=turns.find(m=>['human','app_owner'].includes(m.direction));
   const last=turns.find(m=>['human','app_owner','outbound'].includes(m.direction));
   const locationAsk=/\b(?:kahan|kaha|kidhar|keder|where|which city|which area|kam zay|kam zaye|kam zai|kam shehar)\b|کہاں|کس شہر|کوم ځای/i;
   const locationContext=[last,manual].filter(Boolean).find(m=>locationAsk.test(m.body)&&/chahi|delivery|deliver|order|parcel|ghwar|rase|city|area|kahan|کہاں|شہر|ځای/i.test(m.body));
   const lang=require('./whatsapp-questions').language;
   if(locationContext)contextLanguage=lang(String(locationContext.body).toLowerCase());
   const cities=/^(?:mkd|malakand|swabi|mardan|peshawar|islamabad|rawalpindi|lahore|karachi|quetta|multan|faisalabad|mingora|swat|dir|buner|topi|thand\s*koi|marghoz|nowshera|charsadda|kohat|abbottabad|haripur|mansehra|batkhela|dargai|sakhakot|chakdara|timergara|takht\s*bhai)$/i;
   const shortPlace=/^[a-z][a-z .'-]{1,45}$/i.test(phrase)&&!acknowledgement&&!statusQuestion&&!/\b(?:price|product|order|cancel|no|not|want|how|what|why|yes|please|thanks|facewash|wash|polish|serum|combo|skin|cream|delivery|free|hello|hi|permission)\b/i.test(phrase);
   if((cities.test(phrase)||locationContext&&shortPlace)&&!acknowledgement){
    const language=contextLanguage==='ps'?'ps':contextLanguage==='en'?'en':'ur';
    const known=cities.test(phrase);
    const replies=known?{ur:'Ji bilkul, wahan bhi hamari WhatsApp orders par free delivery available hai. Aap kaunsa product lena chahte hain: Face Wash, Skin Polish, Serum ya Complete Combo?',ps:'Ao ji, halta hum delivery free da. Taso kom product ghwaray: Face Wash, Skin Polish, Serum ka Complete Combo?',en:'Yes, we offer free delivery there for WhatsApp orders. Which product would you like: Face Wash, Skin Polish, Serum or Complete Combo?'}:{ur:'Kya ye aapki delivery location hai? Agar Pakistan mein hai to WhatsApp order par delivery free hai. Aap kaunsa product lena chahte hain?',ps:'Da staso delivery zay de? Ka pa Pakistan ke wi, delivery free da. Taso kom product ghwaray?',en:'Is that your delivery location? WhatsApp orders within Pakistan have free delivery. Which product would you like?'};
    result={state:{...chat.state,replyLanguage:language},messages:[bot.text(replies[language])]};
   }
  }
  if(!result)result=(input.reaction||input.audio||input.video||input.sticker)?{state:chat.state,messages:bot.catalog(available)}:bot.advance(chat.state,input,available,chat.name);
  const checkingAddress=['details','city','payment','proof'].includes(chat.state?.stage);
  const candidate=String(input.text||'').trim();
  const invalidAttempt=checkingAddress&&result.state?.productId&&result.state?.phone&&candidate&&!input.action&&!/^\d[\d\s+-]*$/.test(candidate)&&(!bot.validAddress(result.state.address)||(['city'].includes(chat.state.stage)&&!bot.validCity(candidate)));
  if(result.order&&(!bot.validAddress(result.state.address)||!bot.validCity(result.state.city))){
   result.order=false;result.state={...result.state,stage:'details',address:undefined,city:undefined,quickAwaitCity:false};
   result.messages=[bot.text('براہِ کرم اپنا مکمل ڈیلیوری پتہ، گلی یا محلہ، شہر اور ضلع سمیت بھیجیں۔ ابھی آرڈر کنفرم نہیں ہوا۔')];
   result.invalidAddress=true;
  }
  if((invalidAttempt||result.invalidAddress)&&!result.state.addressAlertSent){
   result.state.addressAlertSent=true;
   addressAlert={name:chat.name,phone:result.state.phone||phone,product:available.find(p=>String(p.id)===String(result.state.productId))?.name||'Unknown',message:candidate.slice(0,1000)};
  }
  if((result.aiCandidate||(wasVoice&&(!chat.state?.stage||['menu','complete'].includes(chat.state.stage))&&result.messages?.some(m=>m.type==='interactive')&&!result.handoff))&&!result.order&&!addressAlert&&!input.action&&!input.reaction){
   // Keep only catalog product names and fixed topic labels, never raw history or personal details.
   const recent=(await db.query("SELECT direction,body FROM wa_messages WHERE phone=$1 AND body IS NOT NULL ORDER BY id DESC LIMIT 24",[phone])).rows.reverse();
   const history=recent.flatMap(m=>{
    const value=String(m.body||'').toLowerCase();
    const names=available.filter(p=>bot.presentation(p)).map(p=>bot.productName(p)).filter(n=>n&&value.includes(String(n).toLowerCase()));
    const topics=[[/price|qeemat|keemat|قیمت|rate/,'price'],[/discount|off|رعایت/,'discount'],[/delivery|shipping|ڈیلیوری/,'delivery'],[/use|usage|istemal|استعمال/,'usage'],[/stock|available|دستیاب/,'availability'],[/kahan|kidhar|where|which city|kam zay|کہاں/,'delivery location question'],[/which product|kaunsa product|kom product|کون سا/,'product selection question']].filter(([pattern])=>pattern.test(value)).map(([,label])=>label);
    return names.length||topics.length?[{role:m.direction==='inbound'?'customer':'support',products:names,topics}]:[];
   });
   const suggestion=ai.enabled()?await ai.answer(input,chat.state,available,undefined,history):null;
   if(!suggestion)await db.query('UPDATE wa_messages SET error=$2 WHERE meta_id=$1',[message.id,ai.enabled()?'Smart AI: no safe answer or service unavailable':'Smart AI: disabled or not configured']);
   if(suggestion?.intent==='reply')result={state:{...chat.state,replyLanguage:result.state?.replyLanguage||chat.state?.replyLanguage},messages:[bot.text(suggestion.reply)]};
   else if(suggestion?.intent==='order'&&(!chat.state?.stage||['menu','complete'].includes(chat.state.stage))){
    const canonical={ur:'order karna hai',ps:'za order kol ghawaram',en:'i want to order'}[suggestion.language];
    result=bot.advance(chat.state,{text:canonical},available,chat.name);
   }else if(wasVoice){await voiceFailure('No safe AI answer available');return;}
   else if(!result.handoff&&(!chat.state?.stage||['menu','complete'].includes(chat.state.stage))){const lang=require('./whatsapp-questions').language(candidate.toLowerCase());const clarification={en:'Could you please clarify what you would like to know about our products?',ur:'براہِ کرم بتائیں آپ ہماری پروڈکٹس کے بارے میں کیا جاننا چاہتے ہیں؟',ps:'Maaf ka, sta khabara me poha na shwa. Lag ye wazeh ka, che za dar sara madad wakram.'};result={state:chat.state,messages:[bot.text(clarification[lang]||clarification.en)]};}
  }
  if(result.order){
   await db.query('SAVEPOINT order_attempt');
   try{order=await createOrder(db,result.state,message.id);result.state={stage:'complete',orderId:String(order.id)};result.messages=[bot.text(bot.orderConfirmation(order))];}
   catch(e){await db.query('ROLLBACK TO SAVEPOINT order_attempt');if(e.message.startsWith('PRICE:')){const p=(await products(db)).find(p=>String(p.id)===result.state.productId);result.state={stage:'confirm',productId:result.state.productId,unitPrice:bot.price(p.price)};result.messages=[bot.text('پروڈکٹ کی قیمت تبدیل ہو گئی ہے۔ نئی قیمت پر دوبارہ تصدیق کریں۔'),bot.selectedReply(p)];}else if(e.message==='STOCK'){result.state={};result.messages=[bot.text('معذرت، یہ پروڈکٹ اب دستیاب نہیں ہے۔ آپ کا آرڈر درج نہیں ہوا۔ مینو لکھ کر دوسری پروڈکٹ منتخب کریں۔')];}else throw e;}
  }
  if(firstContact&&!result.greetingHandled){
   const welcome=bot.catalog(available);
   const existing=new Set(welcome.map(m=>JSON.stringify(m)));
   result.messages=[...welcome,...result.messages.filter(m=>!existing.has(JSON.stringify(m)))];
   if(!result.state?.stage)result.state={...result.state,stage:'menu'};
  }
  if(chat.state?.greetingFollowup&&result.state?.greetingFollowup){result.state={...result.state,greetingFollowup:false};}
  const followup=require('./whatsapp-reminder');
  if(!result.order&&!result.handoff&&!input.action&&!input.reaction&&(!result.state?.stage||['menu','complete'].includes(result.state.stage))&&followup.serviceInquiry(input.text)){
   result.state={...result.state,stage:'menu',serviceFollowup:true,greetingFollowup:false};
  }else if(result.state?.serviceFollowup){result.state={...result.state,serviceFollowup:false};}
  await require('./whatsapp-reminder').track(db,phone,chat.state,result.state);
  await db.query('UPDATE wa_chats SET state=$2,paused=$3,representative_requested_at=CASE WHEN $4 THEN NOW() ELSE representative_requested_at END,updated_at=NOW() WHERE phone=$1',[phone,JSON.stringify(result.state),!!result.handoff,!!result.handoff]);
  const messageIds=[];for(const payload of result.messages)messageIds.push(await enqueue(db,phone,payload));
  // Metrics are transactional but may never prevent a customer's bot response.
  await db.query('SAVEPOINT funnel_tracking');
  try{const funnel=require('./whatsapp-funnel');await funnel.record(db,phone,funnel.events(chat.state,input,result,order),messageIds);}
  catch(e){await db.query('ROLLBACK TO SAVEPOINT funnel_tracking');console.error('WhatsApp tracking unavailable',e.code||e.name);}
  await db.query('RELEASE SAVEPOINT funnel_tracking');
  pushKind=result.handoff?'representative':'message';await db.query('COMMIT');committed=true;processed=true;
 }catch(e){await db.query('ROLLBACK');throw e;}finally{db.release();if(committed&&newMessage&&!processed)await require('./admin-push').notify(pool,pushKind,phone);}
 if(addressAlert&&process.env.RESEND_API_KEY){
  await Promise.all(['ali.sajid7298@gmail.com','rushglow35@gmail.com'].map(async recipient=>{
   try{const response=await fetch('https://api.resend.com/emails',{method:'POST',signal:AbortSignal.timeout(8000),headers:{Authorization:'Bearer '+process.env.RESEND_API_KEY,'Content-Type':'application/json','Idempotency-Key':'wa-address-'+crypto.createHash('sha256').update(message.id+recipient).digest('hex')},body:JSON.stringify({from:process.env.ADMIN_EMAIL_FROM||'RushGlow <verification@rushglow.org>',to:[recipient],subject:'RushGlow: Invalid or incomplete WhatsApp address',text:'Order not confirmed. Please contact customer to verify delivery address.\nName: '+addressAlert.name+'\nPhone: '+addressAlert.phone+'\nProduct: '+addressAlert.product+'\nMessage: '+addressAlert.message})});if(!response.ok)console.error('Address alert failed',response.status);}catch(e){console.error('Address alert failed',e.name);}
  }));
 }
 if(order)await require('../api/orders').notifyOrder(order);
 await flush(pool,phone);
 if(newMessage)await require('./admin-push').notify(pool,order?'order':pushKind,phone);
 await require('./whatsapp-reminder').schedule(pool,phone);
}
module.exports={admin,equal,validSignature,schema,products,graph,enqueue,flush,processMessage,metaError};


