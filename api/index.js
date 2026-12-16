import {userError} from '../lib/errors.js';
import {handleAds,runScheduled} from '../lib/ads.js';
import {handleFeatures,canAccessShop} from '../lib/features.js';
import {verifyMiniApp} from '../lib/telegram.js';
import {createLocalPool} from '../lib/local-db.js';
import {handlePayments} from '../lib/payments.js';
import crypto from 'node:crypto';
import pg from 'pg';
import {createRemoteJWKSet,jwtVerify} from 'jose';
import {charge} from '../lib/rules.js';
const jwks=createRemoteJWKSet(new URL('https://oauth.telegram.org/.well-known/jwks.json'));
let pool,ready;
async function db(){
 if(!process.env.DATABASE_URL&&!process.env.LOCAL_DATABASE_URL) throw Object.assign(Error('Хранилище ещё не подключено'),{status:503});
 pool ||= process.env.LOCAL_DATABASE_URL?createLocalPool():new pg.Pool({connectionString:process.env.DATABASE_URL,max:3});
 ready ||= pool.query(`CREATE TABLE IF NOT EXISTS sellers(id uuid PRIMARY KEY, name text NOT NULL, telegram_id text UNIQUE NOT NULL, username text DEFAULT ''); CREATE TABLE IF NOT EXISTS rates(id uuid PRIMARY KEY,seller_id uuid REFERENCES sellers(id),name text NOT NULL,mode text NOT NULL,rate bigint NOT NULL); CREATE TABLE IF NOT EXISTS invoices(id uuid PRIMARY KEY,seller_id uuid REFERENCES sellers(id),number text NOT NULL,created_at timestamptz DEFAULT now(),total bigint NOT NULL,paid boolean DEFAULT false,items jsonb NOT NULL,file_name text,file_type text,file_data bytea,request_id text NOT NULL,UNIQUE(seller_id,request_id)); ALTER TABLE invoices ADD COLUMN IF NOT EXISTS creator_username text; ALTER TABLE invoices ADD COLUMN IF NOT EXISTS creator_id text; ALTER TABLE invoices ADD COLUMN IF NOT EXISTS paid_at timestamptz; CREATE TABLE IF NOT EXISTS expenses(id uuid PRIMARY KEY,seller_id uuid NOT NULL REFERENCES sellers(id),kind text NOT NULL CHECK(kind IN ('ad','tax','other')),amount bigint NOT NULL CHECK(amount>0),spent_on date NOT NULL,note text NOT NULL,creator_id text NOT NULL,request_id text NOT NULL,UNIQUE(seller_id,request_id)); CREATE TABLE IF NOT EXISTS payment_requests(id uuid PRIMARY KEY,invoice_id uuid UNIQUE NOT NULL REFERENCES invoices(id),seller_id uuid NOT NULL REFERENCES sellers(id),number text NOT NULL,name text NOT NULL,bank text NOT NULL,comment text NOT NULL,status text NOT NULL,created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now()); CREATE TABLE IF NOT EXISTS payment_proofs(id uuid PRIMARY KEY,request_id uuid NOT NULL REFERENCES payment_requests(id),data bytea NOT NULL,type text NOT NULL,file_name text NOT NULL,status text NOT NULL,review_comment text,reviewer_id text,created_at timestamptz DEFAULT now(),reviewed_at timestamptz); CREATE TABLE IF NOT EXISTS notifications(id uuid PRIMARY KEY,recipient_id text NOT NULL,request_id uuid REFERENCES payment_requests(id),message text NOT NULL,proof_id uuid REFERENCES payment_proofs(id),seen boolean DEFAULT false,bot_sent boolean DEFAULT false,created_at timestamptz DEFAULT now()); ALTER TABLE sellers ADD COLUMN IF NOT EXISTS archived_at timestamptz; ALTER TABLE sellers ADD COLUMN IF NOT EXISTS contact_name text DEFAULT ''; ALTER TABLE sellers ADD COLUMN IF NOT EXISTS phone text DEFAULT ''; ALTER TABLE sellers ADD COLUMN IF NOT EXISTS channel_url text DEFAULT ''; CREATE TABLE IF NOT EXISTS announcements(id uuid PRIMARY KEY,title text NOT NULL,body text NOT NULL,links jsonb NOT NULL,mode text NOT NULL,photo_type text,photo_data bytea,request_id text UNIQUE NOT NULL,created_at timestamptz DEFAULT now()); ALTER TABLE notifications ADD COLUMN IF NOT EXISTS announcement_id uuid REFERENCES announcements(id); CREATE TABLE IF NOT EXISTS app_settings(key text PRIMARY KEY,value jsonb NOT NULL); ALTER TABLE invoices ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'tax'; ALTER TABLE invoices ADD COLUMN IF NOT EXISTS title text; ALTER TABLE invoices ADD COLUMN IF NOT EXISTS ad_order_id uuid; CREATE TABLE IF NOT EXISTS ad_products(id uuid PRIMARY KEY,title text NOT NULL,description text NOT NULL,photo_type text,photo_data bytea,active boolean NOT NULL DEFAULT true,created_at timestamptz DEFAULT now()); CREATE TABLE IF NOT EXISTS ad_tariffs(id uuid PRIMARY KEY,product_id uuid NOT NULL REFERENCES ad_products(id),duration_days integer NOT NULL CHECK(duration_days>0),price bigint NOT NULL CHECK(price>0),active boolean NOT NULL DEFAULT true); CREATE TABLE IF NOT EXISTS ad_orders(id uuid PRIMARY KEY,product_id uuid REFERENCES ad_products(id),tariff_id uuid REFERENCES ad_tariffs(id),seller_id uuid NOT NULL REFERENCES sellers(id),title text NOT NULL,duration_days integer NOT NULL CHECK(duration_days>0),price bigint NOT NULL CHECK(price>0),buyer_comment text DEFAULT '',status text NOT NULL,request_key text NOT NULL,invoice_id uuid UNIQUE REFERENCES invoices(id),started_at timestamptz,expires_at timestamptz,created_at timestamptz DEFAULT now(),UNIQUE(seller_id,request_key)); ALTER TABLE notifications ADD COLUMN IF NOT EXISTS seller_id uuid REFERENCES sellers(id); ALTER TABLE notifications ADD COLUMN IF NOT EXISTS invoice_id uuid REFERENCES invoices(id); ALTER TABLE notifications ADD COLUMN IF NOT EXISTS ad_order_id uuid REFERENCES ad_orders(id); ALTER TABLE notifications ADD COLUMN IF NOT EXISTS event_key text; ALTER TABLE notifications ADD COLUMN IF NOT EXISTS event_kind text; ALTER TABLE notifications ADD COLUMN IF NOT EXISTS campaign_id uuid; ALTER TABLE notifications ADD COLUMN IF NOT EXISTS dismissed boolean NOT NULL DEFAULT false; CREATE UNIQUE INDEX IF NOT EXISTS notifications_event_key ON notifications(event_key); CREATE INDEX IF NOT EXISTS ad_orders_expiry ON ad_orders(expires_at) WHERE status='active'; ALTER TABLE invoices ADD COLUMN IF NOT EXISTS received_amount bigint NOT NULL DEFAULT 0; ALTER TABLE invoices ADD COLUMN IF NOT EXISTS cancelled_at timestamptz; ALTER TABLE invoices ADD COLUMN IF NOT EXISTS cancel_comment text; UPDATE invoices SET received_amount=total WHERE paid AND received_amount=0; CREATE TABLE IF NOT EXISTS payment_receipts(id uuid PRIMARY KEY,invoice_id uuid NOT NULL REFERENCES invoices(id),seller_id uuid NOT NULL REFERENCES sellers(id),amount bigint NOT NULL CHECK(amount>0),received_at timestamptz NOT NULL DEFAULT now(),proof_id uuid UNIQUE REFERENCES payment_proofs(id),request_key text UNIQUE NOT NULL,owner_id text NOT NULL);`);
 try{await ready}catch(e){ready=undefined;throw e}return pool;
}
const sign=s=>crypto.createHmac('sha256',process.env.SESSION_SECRET).update(s).digest('base64url');
function cookie(req,key){return (req.headers.cookie||'').split('; ').find(x=>x.startsWith(key+'='))?.slice(key.length+1)}
function session(req){
 const raw=cookie(req,'nalogi_session');if(!raw||!process.env.SESSION_SECRET)return null;
 const [v,s]=raw.split('.');const expected=sign(v);if(!s||s.length!==expected.length||!crypto.timingSafeEqual(Buffer.from(s),Buffer.from(expected)))return null;
 try{const u=JSON.parse(Buffer.from(v,'base64url'));return u.exp>Date.now()?u:null}catch{return null}
}
function fail(message,status=400){throw Object.assign(Error(message),{status})}
function text(v,max=120){if(typeof v!=='string'||!v.trim()||v.length>max)fail('Проверьте заполнение полей');return v.trim()}
function owner(u){return !!process.env.OWNER_TELEGRAM_ID&&u.id===process.env.OWNER_TELEGRAM_ID}
function requireOwner(u){if(!owner(u))fail('Доступ только владельцу',403)}
export default async function handler(req,res){
 res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');
 const path=new URL(req.url,'https://local').pathname;
 try{
  if(req.method==='POST' && req.headers['sec-fetch-site']==='cross-site')fail('Запрос отклонён',403);
  const b=typeof req.body==='string'?JSON.parse(req.body):req.body||{};
  if(path==='/api/bot'&&req.method==='POST'){
   if(!process.env.BOT_WEBHOOK_SECRET||req.headers['x-telegram-bot-api-secret-token']!==process.env.BOT_WEBHOOK_SECRET)fail('Нет доступа',403);
   const m=b.message;if(m?.chat?.type==='private'&&m.text?.startsWith('/start')){
    if(!process.env.BOT_TOKEN||!process.env.APP_URL)fail('Бот ещё не настроен',503);
    const r=await fetch('https://api.telegram.org/bot'+process.env.BOT_TOKEN+'/sendMessage',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({chat_id:m.chat.id,text:'Налоги — накладные и расчёты с магазинами. Ваш Telegram ID: '+m.from.id+'\nПередайте его владельцу для подключения магазина. В кабинете можно загрузить накладную, указать товары и увидеть сумму оплаты.',reply_markup:{inline_keyboard:[[{text:'Открыть личный кабинет',web_app:{url:process.env.APP_URL+'/#login'}}]]}})});if(!r.ok)fail('Не удалось ответить в Telegram',502);
   }return res.json({ok:true});
  }
  if(path==='/api/internal/scheduled'&&req.method==='POST'){const key=req.headers['x-nalogi-job-key'],expected=process.env.LOCAL_DATABASE_SECRET;if(!key||!expected||key.length!==expected.length||!crypto.timingSafeEqual(Buffer.from(key),Buffer.from(expected)))fail('Нет доступа',403);return res.json({ok:true,...await runScheduled(await db())})}
  if(path==='/api/storage-health'&&req.method==='POST'){
   const key=req.headers['x-nalogi-storage-check'],expected=process.env.LOCAL_DATABASE_SECRET;
   if(!key||!expected||key.length!==expected.length||!crypto.timingSafeEqual(Buffer.from(key),Buffer.from(expected)))fail('Нет доступа',403);
   const p=await db();const result=await p.query('SELECT current_database() AS name');return res.json({ok:result.rows[0]?.name==='nalogi',storage:'local-pc'});
  }
  if(path==='/api/login-mini'&&req.method==='POST'){
   if(!process.env.BOT_TOKEN||!process.env.SESSION_SECRET||!process.env.OWNER_TELEGRAM_ID)fail('Telegram ещё не подключён',503);
   let user;try{user=verifyMiniApp(b.initData,process.env.BOT_TOKEN)}catch{fail('Откройте кабинет заново через бота',401)}
   const value=Buffer.from(JSON.stringify({...user,exp:Date.now()+2592000000})).toString('base64url');res.setHeader('Set-Cookie',`nalogi_session=${value}.${sign(value)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000`);return res.json({ok:true});
  }
  if(path==='/api/public-info'){const p=await db();const r=await p.query("SELECT value FROM app_settings WHERE key='public_info'");return res.json(r.rows[0]?.value||{intro:'',types:[]})}
  if(path==='/api/config')return res.json({clientId:process.env.TELEGRAM_CLIENT_ID||null,botUsername:process.env.BOT_USERNAME||null,ready:!!((process.env.DATABASE_URL||process.env.LOCAL_DATABASE_URL)&&process.env.SESSION_SECRET&&process.env.TELEGRAM_CLIENT_ID&&process.env.OWNER_TELEGRAM_ID)});
  if(path==='/api/nonce'){
   if(!process.env.SESSION_SECRET||!process.env.TELEGRAM_CLIENT_ID)fail('Вход через Telegram ещё не подключён',503);
   const n=crypto.randomBytes(24).toString('hex');res.setHeader('Set-Cookie',`nalogi_nonce=${n}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=300`);return res.json({nonce:n});
  }
  if(path==='/api/login'&&req.method==='POST'){
   if(!process.env.SESSION_SECRET||!process.env.OWNER_TELEGRAM_ID)fail('Авторизация ещё не настроена',503);
   const {payload}=await jwtVerify(b.id_token,jwks,{issuer:'https://oauth.telegram.org',audience:process.env.TELEGRAM_CLIENT_ID});
   if(!payload.nonce||payload.nonce!==cookie(req,'nalogi_nonce'))fail('Повторите вход',401);
   if(!payload.id)fail('Telegram не передал ID аккаунта',401); const id=String(payload.id);const u={id,username:payload.preferred_username||'',name:payload.name||'Пользователь',exp:Date.now()+2592000000};
   const value=Buffer.from(JSON.stringify(u)).toString('base64url');res.setHeader('Set-Cookie',[`nalogi_session=${value}.${sign(value)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=2592000`,'nalogi_nonce=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0']);return res.json({ok:true});
  }
  if(path==='/api/logout'&&req.method==='POST'){res.setHeader('Set-Cookie','nalogi_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0');return res.json({ok:true})}
  const u=session(req);if(!u)fail('Войдите через Telegram',401);
  const p=await db();const me=(await p.query('SELECT * FROM sellers WHERE telegram_id=$1',[u.id])).rows[0];
  if(!canAccessShop(owner(u),me))throw Object.assign(Error('Свяжитесь с владельцем для сотрудничества'),{status:403,publicCode:'COOPERATION_REQUIRED'});
  if(path==='/api/state'){
   const sellers=owner(u)?(await p.query('SELECT * FROM sellers ORDER BY name')).rows:[me];const ids=sellers.map(x=>x.id);
   return res.json({user:{...u,owner:owner(u)},sellers,rates:(await p.query('SELECT * FROM rates WHERE seller_id=ANY($1::uuid[])',[ids])).rows,invoices:(await p.query('SELECT id,seller_id,number,created_at,total,paid,paid_at,creator_username,creator_id,items,file_name,file_type,kind,title,ad_order_id,received_amount,cancelled_at,cancel_comment FROM invoices WHERE seller_id=ANY($1::uuid[]) ORDER BY created_at DESC',[ids])).rows,receipts:(await p.query('SELECT * FROM payment_receipts WHERE seller_id=ANY($1::uuid[]) ORDER BY received_at DESC',[ids])).rows,expenses:(await p.query("SELECT id,seller_id,kind,amount,to_char(spent_on,'YYYY-MM-DD') AS spent_on,note FROM expenses WHERE seller_id=ANY($1::uuid[]) ORDER BY spent_on DESC",[ids])).rows,paymentRequests:(await p.query('SELECT * FROM payment_requests WHERE seller_id=ANY($1::uuid[])',[ids])).rows,proofs:(await p.query('SELECT f.id,f.request_id,f.file_name,f.status,f.review_comment,f.created_at,f.reviewed_at FROM payment_proofs f JOIN payment_requests r ON r.id=f.request_id WHERE r.seller_id=ANY($1::uuid[]) ORDER BY f.created_at DESC',[ids])).rows,ads:{products:(await p.query('SELECT id,title,description,active,(photo_data IS NOT NULL) AS has_photo FROM ad_products WHERE $1 OR active ORDER BY created_at DESC',[owner(u)])).rows,tariffs:(await p.query('SELECT t.* FROM ad_tariffs t JOIN ad_products p ON p.id=t.product_id WHERE t.active AND ($1 OR p.active) ORDER BY t.duration_days',[owner(u)])).rows,orders:(await p.query('SELECT * FROM ad_orders WHERE seller_id=ANY($1::uuid[]) ORDER BY created_at DESC',[ids])).rows},announcements:(await p.query("SELECT a.id,a.title,a.body,a.links,a.mode,a.created_at,(a.photo_data IS NOT NULL) AS has_photo,(SELECT count(*) FROM notifications n WHERE n.announcement_id=a.id AND n.bot_sent) AS delivered,(SELECT count(*) FROM notifications n WHERE n.announcement_id=a.id) AS recipients FROM announcements a"+(owner(u)?'':" WHERE a.mode='post'")+' ORDER BY a.created_at DESC')).rows,publicInfo:(await p.query("SELECT value FROM app_settings WHERE key='public_info'")).rows[0]?.value||{intro:'',types:[]},notifications:(await p.query("SELECT * FROM notifications WHERE recipient_id=$1 AND NOT dismissed ORDER BY created_at DESC LIMIT 100",[u.id])).rows});
  }
  if(await handleAds(req,res,{p,u,me,isOwner:owner(u),b,path}))return;
  if(await handleFeatures(req,res,{p,u,me,isOwner:owner(u),b,path}))return;
  if(await handlePayments(req,res,{p,u,me,isOwner:owner(u),b,path}))return;
  if(path==='/api/expenses'&&req.method==='POST'){
   const sellerId=owner(u)?b.seller_id:me.id;
   if(!['ad','tax','other'].includes(b.kind)||!Number.isSafeInteger(b.amount)||b.amount<1||b.amount>10000000000||!/^\d{4}-\d{2}-\d{2}$/.test(b.spent_on))fail('Проверьте дату, вид и сумму расхода');
   await p.query('INSERT INTO expenses(id,seller_id,kind,amount,spent_on,note,creator_id,request_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(seller_id,request_id) DO NOTHING',[crypto.randomUUID(),sellerId,b.kind,b.amount,b.spent_on,text(b.note),u.id,text(b.request_id)]);return res.json({ok:true});
  }
  if(path==='/api/rates'&&req.method==='POST'){
   requireOwner(u);charge(b.mode,b.rate,1,0);const active=(await p.query(b.id?'SELECT s.id FROM sellers s JOIN rates r ON r.seller_id=s.id WHERE r.id=$1 AND s.archived_at IS NULL':'SELECT id FROM sellers WHERE id=$1 AND archived_at IS NULL',[b.id||b.seller_id])).rows[0];if(!active)fail('Выберите действующий магазин',409);
   if(b.id){const r=await p.query('UPDATE rates SET name=$1,mode=$2,rate=$3 WHERE id=$4 RETURNING id',[text(b.name),b.mode,b.rate,b.id]);if(!r.rowCount)fail('Категория не найдена',404)}
   else await p.query('INSERT INTO rates(id,seller_id,name,mode,rate) VALUES($1,$2,$3,$4,$5)',[crypto.randomUUID(),b.seller_id,text(b.name),b.mode,b.rate]);return res.json({ok:true});
  }
  if(path==='/api/invoices'&&req.method==='POST'){
   if(owner(u))fail('Накладную создаёт сам продавец',403);const sellerId=me.id;if(b.seller_id&&b.seller_id!==me.id)fail('Можно создать накладную только своего магазина',403);const active=(await p.query('SELECT id FROM sellers WHERE id=$1 AND archived_at IS NULL',[sellerId])).rows[0];if(!active)fail('Магазин удалён из активных',409);if(!Array.isArray(b.items)||!b.items.length||b.items.length>100)fail('Добавьте от 1 до 100 товаров');
   const client=await p.connect();try{await client.query('BEGIN');const rates=(await client.query('SELECT * FROM rates WHERE seller_id=$1 FOR SHARE',[sellerId])).rows;
   let total=0;const items=b.items.map(item=>{const rate=rates.find(x=>x.id===item.rate_id);if(!rate)fail('Категория не принадлежит магазину');const amount=charge(rate.mode,Number(rate.rate),item.quantity,item.price);total+=amount;return {name:text(item.name),quantity:item.quantity,price:item.price,category:rate.name,mode:rate.mode,rate:Number(rate.rate),amount}});
   if(!Number.isSafeInteger(total))fail('Сумма слишком велика');let data=null,fileName=null,fileType=null;
   if(b.file){if(!['application/pdf','image/jpeg','image/png'].includes(b.file.type))fail('Допустимы PDF, JPG и PNG');data=Buffer.from(b.file.data,'base64');if(data.length>2*1024*1024)fail('Файл должен быть до 2 МБ');if(!(data.subarray(0,5).toString()==='%PDF-'||data.subarray(0,3).equals(Buffer.from([255,216,255]))||data.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))))fail('Формат файла не распознан');fileName=text(b.file.name,200);fileType=b.file.type;}
   await client.query('INSERT INTO invoices(id,seller_id,number,total,items,file_name,file_type,file_data,request_id,creator_username,creator_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT(seller_id,request_id) DO NOTHING',[crypto.randomUUID(),sellerId,text(b.number),total,JSON.stringify(items),fileName,fileType,data,text(b.request_id),u.username||null,u.id]);if(process.env.OWNER_TELEGRAM_ID)await client.query("INSERT INTO notifications(id,recipient_id,invoice_id,message,event_key,event_kind) SELECT $1,$2,id,$3,'new-invoice:'||id::text,'invoice_new' FROM invoices WHERE seller_id=$4 AND request_id=$5 ON CONFLICT(event_key) DO NOTHING",[crypto.randomUUID(),process.env.OWNER_TELEGRAM_ID,'Новая накладная · '+me.name+'\n'+items.map(x=>x.category+' · '+x.quantity+' ед.').join('\n'),sellerId,b.request_id]);await client.query('COMMIT');return res.json({ok:true});}catch(e){await client.query('ROLLBACK');throw e}finally{await client.release()}
  }
  if(path==='/api/payment')fail('Подтвердите оплату после проверки скриншота',409);
  if(path.startsWith('/api/file/')){const id=path.split('/').pop();const f=(await p.query('SELECT * FROM invoices WHERE id=$1',[id])).rows[0];if(!f||(!owner(u)&&f.seller_id!==me.id))fail('Нет доступа',403);if(!f.file_data)fail('Нет файла',404);res.setHeader('Content-Type',f.file_type||'application/octet-stream');res.setHeader('Content-Disposition',`inline; filename*=UTF-8''${encodeURIComponent(f.file_name)}`);return res.send(f.file_data)}
  fail('Не найдено',404);
 }catch(e){if(e.code==='23505')return res.status(409).json({error:'Этот Telegram ID уже добавлен'});const status=e.status||400;return res.status(status).json({code:e.publicCode,error:e.status?userError(e):'Не удалось выполнить запрос. Проверьте данные и подключение сервиса.'})}
}