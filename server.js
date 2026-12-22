const express=require('express');
const {Pool}=require('pg');
const {rateLimit}=require('express-rate-limit');
const app=express();
app.disable('x-powered-by');
app.use((req,res,next)=>{res.set({'X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Referrer-Policy':'no-referrer'});next()});
app.use((req,res,next)=>{const origin=req.get('Origin'),allowed=['https://onepixel.one','https://www.onepixel.one','https://onepixel-one.onrender.com'].includes(origin),shared=['/api/growth/shared-visit','/api/routes/open'].includes(req.path);if(allowed&&((req.method==='GET'||req.method==='HEAD')&&(['/api/published','/api/occupied','/api/growth','/api/routes'].includes(req.path)||/^\/api\/published\/[a-f0-9-]{36}\/image$/i.test(req.path))||shared&&['OPTIONS','POST'].includes(req.method))){res.set('Access-Control-Allow-Origin',origin);res.vary('Origin');if(shared&&req.method==='OPTIONS'){res.set('Access-Control-Allow-Methods','POST, OPTIONS');res.set('Access-Control-Allow-Headers','Content-Type');return res.sendStatus(204)}}next()});
app.use((req,res,next)=>{if(/^\/api\/published\/[a-f0-9-]{36}\/image$/i.test(req.path))res.vary('Origin');next()});
app.set('trust proxy',1);
app.use(express.json({limit:'16kb'}));
app.use('/api',rateLimit({windowMs:60000,limit:30}));
const pool=new Pool({connectionString:process.env.DATABASE_URL,max:5});
async function expireReservations(){
 const c=await pool.connect();
 try{
 await c.query('BEGIN');
 const r=await c.query("UPDATE orders SET status='expired' WHERE (status='pending' AND expires_at<=now()) OR (status='published' AND publication_ends_at<=now()) RETURNING id");
 if(r.rowCount)await c.query('DELETE FROM occupied_cells WHERE order_id=ANY($1::uuid[])',[r.rows.map(x=>x.id)]);
 await c.query('COMMIT');
 }catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
}
app.get('/reservation-test',(req,res)=>res.sendFile(require('path').join(__dirname,'reservation-test.html')));
app.get('/health',async(req,res)=>{try{await pool.query('SELECT 1');res.json({ok:true,mode:'staging'})}catch{res.status(503).json({ok:false})}});
app.get('/api/occupied',async(req,res)=>{try{await expireReservations();const r=await pool.query('SELECT cell FROM occupied_cells ORDER BY cell');res.json(r.rows.map(x=>x.cell))}catch{res.status(503).json({error:'Unavailable'})}});
app.post('/api/reserve',async(req,res)=>{
 if(process.env.ENABLE_TEST_RESERVATIONS!=='true')return res.status(503).json({error:'Reservations disabled'});
 const {brand,email,website,x,y,w,h}=req.body||{};
 if(![x,y,w,h].every(Number.isInteger)||x<0||y<0||w<1||h<1||x+w>100||y+h>100||typeof brand!=='string'||!brand.trim()||brand.length>100||typeof email!=='string'||email.length>254||!/^\S+@\S+\.\S+$/.test(email)||typeof website!=='string'||website.length>500)return res.status(400).json({error:'Invalid input'});
 try{const u=new URL(website);if(!['https:','http:'].includes(u.protocol)||u.username||u.password)throw Error()}catch{return res.status(400).json({error:'Invalid URL'})}
 try{await expireReservations();const r=await pool.query('SELECT reserve_space($1,$2,$3,$4,$5,$6,$7) AS id',[brand.trim(),email,website,x,y,w,h]);res.status(201).json({id:r.rows[0].id,amount_usd:w*h*100,status:'pending',test:true})}catch(e){res.status(e.code==='23505'?409:503).json({error:e.code==='23505'?'Space unavailable':'Reservation unavailable'})}
});
app.get('/api/readiness',async(req,res)=>{
 try{
 const r=await pool.query("SELECT count(*)::int AS reserved FROM occupied_cells WHERE order_id IS NULL");
 const m=await pool.query("SELECT count(*)::int AS migrations FROM schema_migrations WHERE name='001_reservations'");
 res.json({ok:r.rows[0].reserved===22&&m.rows[0].migrations===1,special_blocks:r.rows[0].reserved,mode:'staging'});
 }catch{res.status(503).json({ok:false})}
});
app.get('/api/self-test',async(req,res)=>{
 const c=await pool.connect().catch(()=>null);
 if(!c)return res.status(503).json({ok:false});
 try{
 await c.query('BEGIN');
 await c.query('SELECT pg_advisory_xact_lock(7192026)');
 const free=await c.query('SELECT n FROM generate_series(0,9999) n WHERE NOT EXISTS (SELECT 1 FROM occupied_cells WHERE cell=n) LIMIT 1');
 if(!free.rowCount)throw Error('No free cell');
 const n=free.rows[0].n;
 const args=['TEST','test@example.invalid','https://example.invalid',n%100,Math.floor(n/100),1,1];
 await c.query('SELECT reserve_space($1,$2,$3,$4,$5,$6,$7)',args);
 await c.query('SAVEPOINT duplicate_test');
 let rejected=false;
 try{await c.query('SELECT reserve_space($1,$2,$3,$4,$5,$6,$7)',args)}catch(e){rejected=e.code==='23505'}
 await c.query('ROLLBACK TO SAVEPOINT duplicate_test');
 await c.query('ROLLBACK');
 res.json({ok:rejected,duplicate_rejected:rejected,test_data_retained:false});
 }catch{await c.query('ROLLBACK').catch(()=>{});res.status(503).json({ok:false})}finally{c.release()}
});
const crypto=require('crypto');
const scrypt=require('util').promisify(crypto.scrypt);
const digest=t=>crypto.createHash('sha256').update(t).digest('hex');
app.post('/api/register',async(req,res)=>{
 if(process.env.ENABLE_ACCOUNTS!=='true'||!process.env.RESEND_API_KEY||!process.env.RESEND_FROM||!process.env.PUBLIC_BASE_URL)return res.status(503).json({error:'Accounts disabled'});
 const {email}=req.body||{};
 if(typeof email!=='string'||email.length>254||!/^\S+@\S+\.\S+$/.test(email))return res.status(400).json({error:'Invalid email'});
 try{
 const token=crypto.randomBytes(32).toString('hex'), address=email.trim().toLowerCase();
 await pool.query("INSERT INTO verification_requests(token_hash,email,expires_at) VALUES($1,$2,now()+interval '30 minutes')",[digest(token),address]);
 const link=process.env.PUBLIC_BASE_URL+'/activate#'+token;
 const response=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:'Bearer '+process.env.RESEND_API_KEY,'Content-Type':'application/json'},body:JSON.stringify({from:process.env.RESEND_FROM,to:[address],subject:'Verify your ONEPIXEL email',text:'Complete your account: '+link}),signal:AbortSignal.timeout(10000)});
 if(!response.ok)throw Error('Mail unavailable');
 res.status(202).json({message:'Check your email'});
 }catch{res.status(503).json({error:'Verification unavailable'})}
});
app.get('/activate',(req,res)=>res.type('html').send(`<!doctype html><meta name="viewport" content="width=device-width"><title>ONEPIXEL activation</title><h1>Activate your account</h1><form id="f"><label>Password (12+ characters)<input type="password" id="p" minlength="12" maxlength="128" required></label><button>Activate</button></form><p id="r"></p><script>const token=location.hash.slice(1);history.replaceState(null,'',location.pathname);document.querySelector('#f').onsubmit=async e=>{e.preventDefault();try{const a=await fetch('/api/activate',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({token,password:document.querySelector('#p').value})});document.querySelector('#r').textContent=a.ok?'Account activated.':'Activation failed or expired.'}catch{document.querySelector('#r').textContent='Unavailable'}}</script>`));
app.post('/api/activate',async(req,res)=>{
 if(process.env.ENABLE_ACCOUNTS!=='true')return res.sendStatus(503);
 const {token,password}=req.body||{};
 if(typeof token!=='string'||!/^[a-f0-9]{64}$/.test(token)||typeof password!=='string'||password.length<12||password.length>128)return res.sendStatus(400);
 const c=await pool.connect().catch(()=>null);if(!c)return res.sendStatus(503);
 try{const salt=crypto.randomBytes(16).toString('hex'),hash=(await scrypt(password,salt,64)).toString('hex');
 await c.query('BEGIN');
 const r=await c.query('DELETE FROM verification_requests WHERE token_hash=$1 AND expires_at>now() RETURNING email',[digest(token)]);
 if(!r.rowCount){await c.query('ROLLBACK');return res.sendStatus(400)}
 const u=await c.query('INSERT INTO customers(email,password_hash,verified_at) VALUES($1,$2,now()) ON CONFLICT(email) DO NOTHING RETURNING id',[r.rows[0].email,salt+':'+hash]);
 await c.query('COMMIT');res.sendStatus(u.rowCount?201:409);
 }catch{await c.query('ROLLBACK').catch(()=>{});res.sendStatus(503)}finally{c.release()}
});
app.post('/api/login',async(req,res)=>{
 if(process.env.ENABLE_ACCOUNTS!=='true')return res.status(503).json({error:'Accounts disabled'});
 const {email,password}=req.body||{};
 if(typeof email!=='string'||email.length>254||typeof password!=='string'||password.length>128)return res.status(400).json({error:'Invalid credentials'});
 try{const r=await pool.query('SELECT id,password_hash,verified_at FROM customers WHERE email=$1',[email.trim().toLowerCase()]);
 const u=r.rows[0];const [salt,hash]=(u?.password_hash||'00000000000000000000000000000000:'+ '0'.repeat(128)).split(':');
 const valid=crypto.timingSafeEqual(await scrypt(password,salt,64),Buffer.from(hash,'hex'));
 if(!valid||!u?.verified_at)return res.status(401).json({error:'Invalid credentials or unverified account'});
 const token=crypto.randomBytes(32).toString('hex');
 await pool.query("INSERT INTO customer_sessions VALUES($1,$2,now()+interval '1 day')",[digest(token),u.id]);
 res.cookie('onepixel_session',token,{httpOnly:true,secure:true,sameSite:'strict',maxAge:86400000,path:'/api'});res.json({ok:true});
 }catch{res.status(503).json({error:'Unavailable'})}
});
app.get('/api/customer',async(req,res)=>{
 const token=(req.headers.cookie||'').match(/(?:^|;\s*)onepixel_session=([a-f0-9]{64})(?:;|$)/)?.[1];
 if(!token)return res.sendStatus(401);
 try{const r=await pool.query('SELECT c.id,c.email FROM customer_sessions s JOIN customers c ON c.id=s.customer_id WHERE s.token_hash=$1 AND s.expires_at>now() AND c.verified_at IS NOT NULL',[digest(token)]);
 if(!r.rowCount)return res.sendStatus(401);
 const o=await pool.query('SELECT id,brand,x,y,w,h,amount_usd,status,expires_at,published_at,publication_ends_at,connections,EXISTS(SELECT 1 FROM founding_trial_applications t WHERE t.order_id=orders.id) AS free_trial,COALESCE((SELECT views FROM brand_metrics m WHERE m.order_id=orders.id),0) AS views,COALESCE((SELECT clicks FROM brand_metrics m WHERE m.order_id=orders.id),0) AS clicks FROM orders WHERE customer_id=$1',[r.rows[0].id]);const f=await pool.query('SELECT number,brand,awarded_at FROM founding_brands WHERE customer_id=$1',[r.rows[0].id]);res.set('Cache-Control','no-store').json({email:r.rows[0].email,orders:o.rows,founding:f.rows[0]||null});
 }catch{res.sendStatus(503)}
});
async function customerId(req){
 const token=(req.headers.cookie||'').match(/(?:^|;\s*)onepixel_session=([a-f0-9]{64})(?:;|$)/)?.[1];
 if(!token)return null;
 const r=await pool.query('SELECT s.customer_id FROM customer_sessions s JOIN customers c ON c.id=s.customer_id WHERE s.token_hash=$1 AND s.expires_at>now() AND c.verified_at IS NOT NULL',[digest(token)]);
 return r.rows[0]?.customer_id||null;
}
app.post('/api/customer/reserve',async(req,res)=>{
 if(process.env.ENABLE_ACCOUNTS!=='true'||process.env.ENABLE_CUSTOMER_RESERVATIONS!=='true')return res.sendStatus(503);
 const {brand,website,x,y,w,h}=req.body||{};
 if(![x,y,w,h].every(Number.isInteger)||x<0||y<0||w<1||h<1||x+w>100||y+h>100||typeof brand!=='string'||!brand.trim()||brand.length>100||typeof website!=='string'||website.length>500)return res.sendStatus(400);
 try{const u=new URL(website);if(!['http:','https:'].includes(u.protocol)||u.username||u.password)throw Error()}catch{return res.sendStatus(400)}
 let c;
 try{const id=await customerId(req);if(!id)return res.sendStatus(401);
 await expireReservations();c=await pool.connect();await c.query('BEGIN');
 const u=await c.query('SELECT email FROM customers WHERE id=$1 FOR UPDATE',[id]);
 const pending=await c.query("SELECT count(*)::int AS n FROM orders WHERE customer_id=$1 AND status='pending'",[id]);
 if(pending.rows[0].n>=3){await c.query('ROLLBACK');return res.sendStatus(429)}
 const r=await c.query('SELECT reserve_space($1,$2,$3,$4,$5,$6,$7) AS id',[brand.trim(),u.rows[0].email,website,x,y,w,h]);
 await c.query('UPDATE orders SET customer_id=$1 WHERE id=$2',[id,r.rows[0].id]);await c.query('COMMIT');
 res.status(201).json({id:r.rows[0].id,amount_usd:w*h*100,status:'pending'});
 }catch(e){if(c)await c.query('ROLLBACK').catch(()=>{});res.sendStatus(e.code==='23505'?409:503)}finally{if(c)c.release()}
});
app.post('/api/logout',async(req,res)=>{try{const token=(req.headers.cookie||'').match(/(?:^|;\s*)onepixel_session=([a-f0-9]{64})(?:;|$)/)?.[1];if(token)await pool.query('DELETE FROM customer_sessions WHERE token_hash=$1',[digest(token)]);res.clearCookie('onepixel_session',{path:'/api',secure:true,httpOnly:true,sameSite:'strict'}).sendStatus(204)}catch{res.sendStatus(503)}});
app.post('/api/customer/orders/:id/artwork',express.raw({type:'image/png',limit:'512kb'}),async(req,res)=>{
 if(process.env.ENABLE_ACCOUNTS!=='true')return res.sendStatus(503);
 if(!Buffer.isBuffer(req.body)||req.body.length<33||!req.body.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))||req.body.toString('ascii',12,16)!=='IHDR')return res.sendStatus(400);
 const w=req.body.readUInt32BE(16),h=req.body.readUInt32BE(20);
 if(!w||!h||w>1000||h>1000||!/^([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i.test(req.params.id))return res.sendStatus(400);
 try{const id=await customerId(req);if(!id)return res.sendStatus(401);
 const r=await pool.query("UPDATE orders SET artwork=$1 WHERE id=$2 AND customer_id=$3 AND status='pending' AND expires_at>now() AND w*10*$4=h*10*$5 RETURNING id",[req.body,req.params.id,id,h,w]);res.sendStatus(r.rowCount?204:409);
 }catch{res.sendStatus(503)}
});
function adminAuth(req,res,next){
 const key=process.env.ADMIN_API_KEY, supplied=req.get('Authorization')||'';
 if(!key||key.length<32||!crypto.timingSafeEqual(Buffer.from(digest(supplied)),Buffer.from(digest('Bearer '+key))))return res.sendStatus(401);
 res.set('Cache-Control','no-store');next();
}
app.get('/api/admin/orders',adminAuth,async(req,res)=>{
 try{await expireReservations();const r=await pool.query('SELECT id,brand,email,website,CASE WHEN EXISTS(SELECT 1 FROM founding_trial_applications t WHERE t.order_id=orders.id) THEN 0 ELSE amount_usd END AS amount_usd,status,expires_at,published_at,publication_ends_at,artwork IS NOT NULL AS has_artwork FROM orders ORDER BY created_at DESC LIMIT 200');res.json(r.rows)}catch{res.sendStatus(503)}
});
app.post('/api/admin/orders/:id/payment',adminAuth,async(req,res)=>{
 if(process.env.ENABLE_LIVE_PAYMENTS!=='true')return res.status(409).json({error:'Paid sales are not enabled'});
 const {reference,amount_usd}=req.body||{};
 if(typeof reference!=='string'||reference.length<3||reference.length>120||!Number.isSafeInteger(amount_usd)||amount_usd<100)return res.sendStatus(400);
 try{const r=await pool.query("UPDATE orders SET status='paid',payment_reference=$1,paid_at=now() WHERE id=$2 AND status='pending' AND expires_at>now() AND amount_usd=$3 AND customer_id IS NOT NULL RETURNING id",[reference,req.params.id,amount_usd]);res.sendStatus(r.rowCount?204:409)}catch(e){res.sendStatus(e.code==='23505'?409:503)}
});
app.post('/api/admin/orders/:id/publish',adminAuth,async(req,res)=>{
 if(process.env.ENABLE_LIVE_PAYMENTS!=='true')return res.status(409).json({error:'Paid publication is not enabled'});
 const c=await pool.connect().catch(()=>null);if(!c)return res.sendStatus(503);try{await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(741001)');const r=await c.query("UPDATE orders SET status='published',published_at=now(),publication_ends_at=now()+interval '12 months' WHERE id=$1 AND status='paid' AND artwork IS NOT NULL AND customer_id IS NOT NULL RETURNING customer_id,brand",[req.params.id]);if(r.rowCount){await c.query("INSERT INTO founding_brands(customer_id,number,brand) SELECT $1,i,$2 FROM generate_series(1,100) i WHERE NOT EXISTS(SELECT 1 FROM founding_brands WHERE number=i) AND NOT EXISTS(SELECT 1 FROM founding_brands WHERE customer_id=$1) ORDER BY i LIMIT 1 ON CONFLICT DO NOTHING",[r.rows[0].customer_id,r.rows[0].brand])}await c.query('COMMIT');res.sendStatus(r.rowCount?204:409)}catch{await c.query('ROLLBACK').catch(()=>{});res.sendStatus(503)}finally{c.release()}
});
app.post('/api/customer/orders/:id/change',express.raw({type:'image/png',limit:'512kb'}),async(req,res)=>{if(!passportId.test(req.params.id))return res.sendStatus(400);try{const id=await customerId(req);if(!id)return res.sendStatus(401);let website=null,art=null,w=null,h=null;if(Buffer.isBuffer(req.body)){art=req.body;if(art.length<33||art.subarray(0,8).toString('hex')!=='89504e470d0a1a0a'||art.toString('ascii',12,16)!=='IHDR')return res.sendStatus(400);w=art.readUInt32BE(16);h=art.readUInt32BE(20);if(!w||!h||w>1000||h>1000)return res.sendStatus(400)}else{const u=new URL(req.body.website);if(!['http:','https:'].includes(u.protocol)||u.username||u.password||u.href.length>500)return res.sendStatus(400);website=u.href}const r=await pool.query("UPDATE orders SET proposed_website=COALESCE($1,proposed_website),proposed_artwork=COALESCE($2,proposed_artwork),change_version=change_version+1 WHERE id=$3 AND customer_id=$4 AND status='published' AND ($2::bytea IS NULL OR w*$5=h*$6) RETURNING id",[website,art,req.params.id,id,h,w]);res.sendStatus(r.rowCount?204:409)}catch(e){res.sendStatus(e instanceof TypeError?400:503)}});
app.get('/api/admin/changes',adminAuth,async(req,res)=>{try{const r=await pool.query("SELECT id,brand,proposed_website,proposed_artwork IS NOT NULL AS has_artwork,change_version FROM orders WHERE proposed_website IS NOT NULL OR proposed_artwork IS NOT NULL");res.json(r.rows)}catch{res.sendStatus(503)}});
app.get('/api/admin/changes/:id/image',adminAuth,async(req,res)=>{if(!passportId.test(req.params.id))return res.sendStatus(400);try{const r=await pool.query('SELECT proposed_artwork FROM orders WHERE id=$1',[req.params.id]);if(!r.rows[0]?.proposed_artwork)return res.sendStatus(404);res.type('png').send(r.rows[0].proposed_artwork)}catch{res.sendStatus(503)}});
app.post('/api/admin/changes/:id/decision',adminAuth,async(req,res)=>{if(!passportId.test(req.params.id)||!['approve','reject'].includes(req.body?.decision)||!Number.isSafeInteger(req.body?.version))return res.sendStatus(400);try{const r=await pool.query("UPDATE orders SET website=CASE WHEN $1 THEN COALESCE(proposed_website,website) ELSE website END,artwork=CASE WHEN $1 THEN COALESCE(proposed_artwork,artwork) ELSE artwork END,proposed_website=NULL,proposed_artwork=NULL,change_version=change_version+1 WHERE id=$2 AND change_version=$3 AND status='published' AND (proposed_website IS NOT NULL OR proposed_artwork IS NOT NULL) RETURNING id",[req.body.decision==='approve',req.params.id,req.body.version]);res.sendStatus(r.rowCount?204:409)}catch{res.sendStatus(503)}});

/* Founding 100: applications are distinct from paid reservations. Publication is gated
   until storage continuity is confirmed; approval assigns an available 100-pixel block. */
const trialEnabled=()=>process.env.ENABLE_FOUNDING_TRIAL_PUBLICATION==='true';
const trialImageValid=b=>Buffer.isBuffer(b)&&b.length>=33&&b.length<=524288&&b.subarray(0,8).toString('hex')==='89504e470d0a1a0a'&&b.toString('ascii',12,16)==='IHDR'&&b.readUInt32BE(16)>0&&b.readUInt32BE(16)<=1000&&b.readUInt32BE(16)===b.readUInt32BE(20);
app.get('/api/customer/founding100',async(req,res)=>{
 try{const id=await customerId(req);if(!id)return res.sendStatus(401);
 const r=await pool.query("SELECT a.brand,a.website,a.status,a.artwork IS NOT NULL AS has_artwork,o.status AS order_status,o.publication_ends_at FROM founding_trial_applications a LEFT JOIN orders o ON o.id=a.order_id WHERE a.customer_id=$1",[id]);
 res.set('Cache-Control','no-store').json({application:r.rows[0]||null,publication_enabled:trialEnabled()});
 }catch{res.sendStatus(503)}
});
app.post('/api/customer/founding100',async(req,res)=>{
 if(process.env.ENABLE_ACCOUNTS!=='true')return res.sendStatus(503);
 const {brand,website,consent}=req.body||{};
 if(consent!==true||typeof brand!=='string'||!brand.trim()||brand.trim().length>100||typeof website!=='string'||website.length>500)return res.sendStatus(400);
 let u;try{u=new URL(website);if(!['https:','http:'].includes(u.protocol)||u.username||u.password||u.href.length>500||!u.hostname.includes('.'))throw Error()}catch{return res.sendStatus(400)}
 const host=u.hostname.toLowerCase().replace(/^www\./,'').replace(/\.$/,'');
 let c;try{const id=await customerId(req);if(!id)return res.sendStatus(401);c=await pool.connect();await c.query('BEGIN');
 await c.query('SELECT pg_advisory_xact_lock(741100)');
 const n=await c.query("SELECT count(*)::int AS n FROM founding_trial_applications WHERE status IN ('pending','approved')");
 if(n.rows[0].n>=100){await c.query('ROLLBACK');return res.sendStatus(409)}
 await c.query("INSERT INTO founding_trial_applications(customer_id,brand,website,website_host) VALUES($1,$2,$3,$4)",[id,brand.trim(),u.href,host]);
 await c.query('COMMIT');res.status(201).json({status:'pending'});
 }catch(e){if(c)await c.query('ROLLBACK').catch(()=>{});res.sendStatus(e.code==='23505'?409:503)}finally{if(c)c.release()}
});
app.post('/api/customer/founding100/artwork',express.raw({type:'image/png',limit:'512kb'}),async(req,res)=>{
 if(!trialImageValid(req.body))return res.sendStatus(400);
 try{const id=await customerId(req);if(!id)return res.sendStatus(401);
 const r=await pool.query("UPDATE founding_trial_applications SET artwork=$1,version=version+1 WHERE customer_id=$2 AND status='pending' RETURNING customer_id",[req.body,id]);res.sendStatus(r.rowCount?204:409)
 }catch{res.sendStatus(503)}
});
app.get('/api/admin/founding100',adminAuth,async(req,res)=>{
 try{const r=await pool.query("SELECT a.customer_id,a.brand,a.website,a.status,a.version,a.artwork IS NOT NULL AS has_artwork,a.created_at,c.email,o.publication_ends_at FROM founding_trial_applications a JOIN customers c ON c.id=a.customer_id LEFT JOIN orders o ON o.id=a.order_id ORDER BY a.created_at");res.json({publication_enabled:trialEnabled(),applications:r.rows})}catch{res.sendStatus(503)}
});
app.get('/api/admin/founding100/:id/image',adminAuth,async(req,res)=>{
 if(!passportId.test(req.params.id))return res.sendStatus(400);try{const r=await pool.query('SELECT artwork FROM founding_trial_applications WHERE customer_id=$1',[req.params.id]);if(!r.rows[0]?.artwork)return res.sendStatus(404);res.type('png').send(r.rows[0].artwork)}catch{res.sendStatus(503)}
});
app.post('/api/admin/founding100/:id/decision',adminAuth,async(req,res)=>{
 if(!passportId.test(req.params.id)||!['approve','reject'].includes(req.body?.decision)||!Number.isSafeInteger(req.body?.version))return res.sendStatus(400);
 if(req.body.decision==='approve'&&!trialEnabled())return res.status(409).json({error:'Trial publication not enabled'});
 let c;try{
 await expireReservations();c=await pool.connect();await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(741100)');
 const r=await c.query("SELECT a.brand,a.website,a.artwork,c.email FROM founding_trial_applications a JOIN customers c ON c.id=a.customer_id WHERE a.customer_id=$1 AND a.status='pending' AND a.version=$2 AND c.verified_at IS NOT NULL FOR UPDATE OF a",[req.params.id,req.body.version]);
 if(!r.rowCount){await c.query('ROLLBACK');return res.sendStatus(409)}
 if(req.body.decision==='reject'){await c.query("UPDATE founding_trial_applications SET status='rejected',artwork=NULL WHERE customer_id=$1",[req.params.id]);await c.query('COMMIT');return res.sendStatus(204)}
 if(!trialImageValid(r.rows[0].artwork)){await c.query('ROLLBACK');return res.sendStatus(409)}
 const free=await c.query('SELECT n FROM generate_series(0,9999) n WHERE NOT EXISTS (SELECT 1 FROM occupied_cells WHERE cell=n) ORDER BY n LIMIT 1');
 if(!free.rowCount){await c.query('ROLLBACK');return res.sendStatus(409)}
 const a=r.rows[0],n=free.rows[0].n;
 const o=await c.query('SELECT reserve_space($1,$2,$3,$4,$5,1,1) AS id',[a.brand,a.email,a.website,n%100,Math.floor(n/100)]);
 await c.query("UPDATE orders SET customer_id=$1,artwork=$2,status='published',published_at=now(),publication_ends_at=now()+interval '30 days' WHERE id=$3",[req.params.id,a.artwork,o.rows[0].id]);
 await c.query("UPDATE founding_trial_applications SET status='approved',order_id=$1,artwork=NULL WHERE customer_id=$2",[o.rows[0].id,req.params.id]);
 await c.query('COMMIT');res.sendStatus(204);
 }catch(e){if(c)await c.query('ROLLBACK').catch(()=>{});res.sendStatus(e.code==='23505'?409:503)}finally{if(c)c.release()}
});
app.get('/admin/founding100',(req,res)=>res.set('Cache-Control','no-store').type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="robots" content="noindex,nofollow"><title>ONEPIXEL. | FOUNDING 100</title><style>body{font:16px system-ui;margin:24px;max-width:800px}article{border:1px solid #ddd;border-radius:12px;padding:16px;margin:12px 0}button,input{font:inherit;padding:10px;margin:5px}img{width:100px;height:100px;object-fit:contain}</style><h1>ONEPIXEL. | FOUNDING 100</h1><a href="/admin">Orders</a><p>Free trial applications. Only approve artwork you have reviewed. Approval starts 30 days; no payment is created.</p><input id="key" type="password" autocomplete="off" placeholder="Admin access key"><button id="load">Load applications</button><p id="status" role="status"></p><main id="rows"></main><script>const q=id=>document.getElementById(id);const headers=()=>({Authorization:'Bearer '+q('key').value});async function load(){try{const r=await fetch('/api/admin/founding100',{headers:headers()});if(!r.ok)throw Error('Access unavailable: '+r.status);const data=await r.json();q('rows').replaceChildren();q('status').textContent=data.publication_enabled?'Publication enabled':'Publication disabled — applications only';for(const a of data.applications){const el=document.createElement('article'),p=document.createElement('p');p.textContent=a.brand+' | '+a.website+' | '+a.email+' | '+a.status;el.append(p);if(a.has_artwork){const image=await fetch('/api/admin/founding100/'+a.customer_id+'/image',{headers:headers()});if(image.ok){const img=document.createElement('img'),u=URL.createObjectURL(await image.blob());img.src=u;img.onload=()=>URL.revokeObjectURL(u);el.append(img)}}if(a.status==='pending'){for(const decision of ['approve','reject']){const b=document.createElement('button');b.textContent=decision;b.disabled=decision==='approve'&&(!data.publication_enabled||!a.has_artwork);b.onclick=async()=>{if(!confirm(decision+' application?'))return;try{const r=await fetch('/api/admin/founding100/'+a.customer_id+'/decision',{method:'POST',headers:{...headers(),'Content-Type':'application/json'},body:JSON.stringify({decision,version:a.version})});if(!r.ok)throw Error('Decision failed: '+r.status);await load()}catch(e){q('status').textContent=e.message}};el.append(b)}}q('rows').append(el)}}catch(e){q('status').textContent=e.message}}q('load').onclick=load;</script>`));
app.get('/admin',(req,res)=>{res.set('Cache-Control','no-store');res.sendFile(require('path').join(__dirname,'admin.html'))});
app.get('/api/published',async(req,res)=>{
 try{const r=await pool.query("SELECT id,brand,website,x,y,w,h,country,sector,connections,display_price,business_address,business_phone,public_email,whatsapp,(SELECT number FROM founding_brands f WHERE f.customer_id=orders.customer_id) AS founding_number FROM orders WHERE status='published' AND (publication_ends_at IS NULL OR publication_ends_at>now()) AND artwork IS NOT NULL ORDER BY created_at");res.set('Cache-Control','public,max-age=30').json(r.rows)}catch{res.sendStatus(503)}
});
const passportEscape=v=>String(v??'').replace(/[&<>"']/g,x=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[x]));
const connectionOptions={distributor:['Seeking distributors','Distribütör arıyor'],partnership:['Open to partnerships','İş ortaklığına açık'],international:['Sells internationally','Uluslararası satış yapıyor']};
function cleanConnections(value){if(!Array.isArray(value)||value.length>3||value.some(x=>typeof x!=='string'||!Object.hasOwn(connectionOptions,x))||new Set(value).size!==value.length)return null;return Object.keys(connectionOptions).filter(x=>value.includes(x))}
app.post('/api/customer/orders/:id/connections',async(req,res)=>{
 if(process.env.ENABLE_ACCOUNTS!=='true')return res.sendStatus(503);
 if(!passportId.test(req.params.id))return res.sendStatus(400);
 const values=cleanConnections(req.body?.connections);if(!values||(values.length&&req.body?.consent!==true))return res.sendStatus(400);
 try{const owner=await customerId(req);if(!owner)return res.sendStatus(401);const r=await pool.query("UPDATE orders SET connections=$1 WHERE id=$2 AND customer_id=$3 AND ((status='pending' AND expires_at>now()) OR (status='published' AND (publication_ends_at IS NULL OR publication_ends_at>now()))) RETURNING id",[values,req.params.id,owner]);res.sendStatus(r.rowCount?204:409)}catch{res.sendStatus(503)}
});
const passportId=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
app.get('/brand/:id',async(req,res)=>{if(!passportId.test(req.params.id))return res.sendStatus(404);try{const r=await pool.query("SELECT id,brand,website,country,sector,x,y,w,h,connections,published_at,publication_ends_at,created_at,(SELECT number FROM founding_brands f WHERE f.customer_id=orders.customer_id) AS founding_number FROM orders WHERE id=$1 AND status='published' AND (publication_ends_at IS NULL OR publication_ends_at>now())",[req.params.id]);if(!r.rowCount)return res.sendStatus(404);const o=r.rows[0],e=passportEscape,tr=req.query.lang==='tr',url=new URL(o.website);if(!['http:','https:'].includes(url.protocol)||url.username||url.password)return res.sendStatus(404);if(req.method==='GET')await pool.query("INSERT INTO brand_metrics(order_id,views) VALUES($1,1) ON CONFLICT(order_id) DO UPDATE SET views=brand_metrics.views+1",[o.id]).catch(()=>{});const offer=growthKey?await pool.query("SELECT p.title_en,p.title_tr,p.code,p.ends_on::text AS ends_on,p.url FROM pixel_offers p JOIN orders o ON o.id=p.order_id WHERE o.id=$1 AND "+growthPublic+" AND "+growthOfferActive,[o.id]).then(r=>r.rows[0]).catch(()=>null):null;const connectionHTML=(cleanConnections(o.connections)||[]).length?'<section style="border:1px solid #d9e3ef;border-radius:10px;padding:12px;margin:12px 0"><strong>ONEPIXEL Connections</strong><ul>'+cleanConnections(o.connections).map(k=>'<li>'+e(connectionOptions[k][tr?1:0])+'</li>').join('')+'</ul><p>'+ (tr?'Markanın kendi beyanıdır. İş birliği garantisi değildir.':'Declared by the brand. No partnership is guaranteed.')+'</p><a href="/showcase?lang='+(tr?'tr':'en')+'&amp;connection=any">'+(tr?'Diğer markaları keşfet':'Discover other brands')+'</a></section>':'';const offerHTML=offer&&growthDestination(offer.url,o.website,true)?'<section style="border:1px solid #d9e3ef;border-radius:10px;padding:12px;margin:12px 0"><strong>Pixel Offers</strong><p>'+e(tr?(offer.title_tr||offer.title_en):offer.title_en)+'</p>'+(offer.code?'<p>'+e(tr?'Kod: ':'Code: ')+e(offer.code)+'</p>':'')+'<p>'+e(tr?'Son gün: ':'Valid through: ')+e(offer.ends_on)+' (UTC)</p><a rel="nofollow sponsored" href="/brand/'+o.id+'/offer">'+(tr?'Fırsatı incele':'View offer')+'</a></section>':'';const shareURL='https://onepixel.one/?brand='+encodeURIComponent(o.id)+'&via=share&region=9'+(tr?'&lang=tr':''),shareEdit='https://onepixel.one/?brand='+encodeURIComponent(o.id)+'&action=share'+(tr?'&lang=tr':'');res.set('Cache-Control','no-store').type('html').send('<!doctype html><html lang="'+(tr?'tr':'en')+'"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+e(o.brand)+' | ONEPIXEL</title><style>body{font:16px system-ui;color:#111;margin:24px}main{max-width:600px;margin:auto;border:1px solid #ddd;border-radius:16px;padding:24px}img{max-width:100%;max-height:200px;object-fit:contain}a{color:#0079ef}h1{font-weight:400}</style><main><a href="https://onepixel.one" style="font-weight:700;color:#080808;text-decoration:none;letter-spacing:-.6px">ONE<span style="color:#0079ef">PIXEL.</span></a><p>'+(tr?'GLOBAL MARKA PASAPORTU':'GLOBAL BRAND PASSPORT')+'</p><img src="/api/published/'+o.id+'/image" alt=""><h1>'+e(o.brand)+'</h1><p>'+e(o.country)+' · '+e(o.sector)+'</p><p>'+Number(o.w)*Number(o.h)*100+' pixels</p><p>'+(tr?'Kayıt tarihi: ':'Member since: ')+e(new Date(o.created_at).toISOString().slice(0,10))+'</p>'+(o.founding_number?'<p><a href="/founding/'+o.founding_number+'">FOUNDING BRAND #'+String(o.founding_number).padStart(3,'0')+'</a></p>':'')+'<p><a rel="nofollow sponsored" href="/brand/'+o.id+'/visit">'+(tr?'Mağazayı ziyaret et':'Visit store')+'</a></p>'+'<p>'+(tr?'Mozaik konumu (blok): ':'Mosaic position (blocks): ')+o.x+', '+o.y+'</p><p>'+(tr?'Yayında':'Active publication')+(o.publication_ends_at?' · '+e(new Date(o.publication_ends_at).toISOString().slice(0,10)):'')+'</p>'+connectionHTML+offerHTML+'<p><a href="'+e(shareEdit)+'">'+(tr?'Piksel alanını paylaş':'Share pixel area')+'</a></p><p><a href="?lang='+(tr?'en':'tr')+'">'+(tr?'EN':'TR')+'</a></p><p>'+(tr?'Markanı paylaş':'Share your brand')+'</p><p>'+[['LinkedIn','https://www.linkedin.com/sharing/share-offsite/?url='],['X','https://twitter.com/intent/tweet?url='],['WhatsApp','https://wa.me/?text=']].map(([name,base])=>'<a target="_blank" rel="noopener noreferrer" href="'+base+encodeURIComponent(shareURL)+'">'+name+'</a>').join(' · ')+'</p></main></html>')}catch{res.sendStatus(503)}});
app.get('/brand/:id/visit',async(req,res)=>{if(!passportId.test(req.params.id))return res.sendStatus(404);try{const r=await pool.query("SELECT website FROM orders WHERE id=$1 AND status='published' AND (publication_ends_at IS NULL OR publication_ends_at>now())",[req.params.id]);if(!r.rowCount)return res.sendStatus(404);const u=new URL(r.rows[0].website);if(!['http:','https:'].includes(u.protocol)||u.username||u.password)return res.sendStatus(404);if(req.method==='GET'){await pool.query("INSERT INTO brand_metrics(order_id,clicks) VALUES($1,1) ON CONFLICT(order_id) DO UPDATE SET clicks=brand_metrics.clicks+1",[req.params.id]).catch(()=>{});await recordGrowth(req,req.params.id,'click').catch(()=>{})}res.set('Cache-Control','no-store').redirect(302,u.href)}catch{res.sendStatus(503)}});
app.get('/founding/:number/qr',async(req,res)=>{if(!/^[0-9]{1,3}$/.test(req.params.number))return res.sendStatus(404);try{const r=await pool.query('SELECT number FROM founding_brands WHERE number=$1',[Number(req.params.number)]);if(!r.rowCount)return res.sendStatus(404);const base='https://onepixel-sales-api-test.onrender.com';const png=await require('qrcode').toBuffer(base+'/founding/'+r.rows[0].number,{width:240,margin:2});res.type('png').send(png)}catch{res.sendStatus(503)}});
app.get('/founding/:number',async(req,res)=>{if(!/^[0-9]{1,3}$/.test(req.params.number))return res.sendStatus(404);try{const r=await pool.query('SELECT number,brand,awarded_at FROM founding_brands WHERE number=$1',[Number(req.params.number)]);if(!r.rowCount)return res.sendStatus(404);const f=r.rows[0];const esc=v=>String(v).replace(/[&<>"']/g,x=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[x]));res.type('html').send('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ONEPIXEL Founding Brand</title><style>body{font:18px system-ui;text-align:center;margin:30px;color:#111}main{border:1px solid #ddd;padding:40px;max-width:680px;margin:auto}h1{font-size:36px}strong{color:#0079ef;font-size:48px}button{margin:20px;padding:12px}@media print{button{display:none}}</style><main><h1 style="color:#080808;letter-spacing:-1px">ONE<span style="color:#0079ef">PIXEL.</span></h1><p>FOUNDING BRAND</p><strong>'+String(f.number).padStart(3,'0')+' / 100</strong><h2>'+esc(f.brand)+'</h2><p>One Page. One World.</p><p>'+esc(new Date(f.awarded_at).toISOString().slice(0,10))+'</p><p>ONEPIXEL.ONE</p><img width="120" height="120" alt="Certificate verification QR" src="/founding/'+f.number+'/qr"></main><button onclick="window.print()">Print / Save PDF</button>')}catch{res.sendStatus(503)}});
app.get('/api/published/:id/image',async(req,res)=>{
 if(!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(req.params.id))return res.sendStatus(404);
 try{const r=await pool.query("SELECT artwork FROM orders WHERE id=$1 AND status='published' AND (publication_ends_at IS NULL OR publication_ends_at>now()) AND artwork IS NOT NULL",[req.params.id]);if(!r.rowCount)return res.sendStatus(404);res.set({'Content-Type':'image/png','X-Content-Type-Options':'nosniff','Cache-Control':'public,max-age=30'}).send(r.rows[0].artwork)}catch{res.sendStatus(503)}
});
app.get('/showcase',(req,res)=>res.sendFile(require('path').join(__dirname,'showcase.html')));
app.post('/api/customer/orders/:id/profile',async(req,res)=>{
 if(process.env.ENABLE_ACCOUNTS!=='true')return res.sendStatus(503);
 const {country,sector,price='',address='',phone='',public_email='',whatsapp=''}=req.body||{};
 if(![[price,80],[address,250],[phone,40],[public_email,254],[whatsapp,40]].every(([v,n])=>typeof v==='string'&&v.length<=n)|| (public_email&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(public_email)) || (whatsapp&&!/^\+?[0-9]{7,15}$/.test(whatsapp)))return res.sendStatus(400);
 if(typeof country!=='string'||!/^[A-Z]{2}$/.test(country)||!['Retail','Technology','Manufacturing','Services','Other'].includes(sector))return res.sendStatus(400);
 try{const id=await customerId(req);if(!id)return res.sendStatus(401);
 const r=await pool.query("UPDATE orders SET country=$1,sector=$2,display_price=$5,business_address=$6,business_phone=$7,public_email=$8,whatsapp=$9 WHERE id=$3 AND customer_id=$4 AND status='pending' AND expires_at>now() RETURNING id",[country,sector,req.params.id,id,price,address,phone,public_email,whatsapp]);res.sendStatus(r.rowCount?204:409)}catch{res.sendStatus(503)}
});
/* ONEPIXEL growth features. Independent of reservations, payment and founding allocation. */
const growthOrigins=new Set(['https://onepixel.one','https://www.onepixel.one','https://onepixel-one.onrender.com']);
const growthPublic="o.status='published' AND o.artwork IS NOT NULL AND (o.publication_ends_at IS NULL OR o.publication_ends_at>now())";
const growthOfferActive="p.active AND p.ends_on >= (now() AT TIME ZONE 'UTC')::date";
let growthKey=null;
const growthRetention=async()=>pool.query("DELETE FROM pixel_engagement WHERE day < (now() AT TIME ZONE 'UTC')::date-6");
async function initGrowth(){
 const c=await pool.connect();
 try{
  await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(7192027)');
  await c.query("CREATE TABLE IF NOT EXISTS pixel_growth_secret (id boolean PRIMARY KEY CHECK(id),secret bytea NOT NULL)");
  await c.query("INSERT INTO pixel_growth_secret(id,secret) VALUES(true,$1) ON CONFLICT(id) DO NOTHING",[crypto.randomBytes(32)]);
  await c.query("CREATE TABLE IF NOT EXISTS pixel_engagement (day date NOT NULL,order_id uuid NOT NULL REFERENCES orders(id) ON DELETE CASCADE,kind text NOT NULL CHECK(kind IN ('click','shared')),visitor_hash text NOT NULL CHECK(length(visitor_hash)=64),PRIMARY KEY(day,order_id,kind,visitor_hash))");
  await c.query("CREATE TABLE IF NOT EXISTS pixel_offers (order_id uuid PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,title_en text NOT NULL,title_tr text NOT NULL DEFAULT '',details_en text NOT NULL DEFAULT '',details_tr text NOT NULL DEFAULT '',code text NOT NULL DEFAULT '',url text NOT NULL,ends_on date NOT NULL,active boolean NOT NULL DEFAULT true,updated_at timestamptz NOT NULL DEFAULT now())");
  const key=await c.query('SELECT secret FROM pixel_growth_secret WHERE id=true');
  await c.query('COMMIT');growthKey=key.rows[0].secret;
 }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e}finally{c.release()}
 await growthRetention().catch(()=>{});const timer=setInterval(()=>growthRetention().catch(()=>{}),3600000);timer.unref();
}
function growthBrowser(req){
 const ua=req.get('User-Agent')||'',purpose=[req.get('Purpose'),req.get('Sec-Purpose'),req.get('X-Purpose')].join(' ');
 return !!(req.ip&&ua&&ua.length<=1500&&!/bot|crawl|spider|preview|facebookexternalhit|slackbot|discordbot|curl|wget|python|headless|lighthouse|prerender|scanner|httpclient|postman/i.test(ua)&&!/prefetch|prerender|preview/i.test(purpose));
}
async function recordGrowth(req,id,kind){
 if(!growthKey||!passportId.test(id)||!growthBrowser(req)||!['click','shared'].includes(kind)||kind==='click'&&req.get('Sec-Fetch-Mode')&&req.get('Sec-Fetch-Mode')!=='navigate')return false;
 // Derive a daily, brand- and event-specific token. Never store the raw IP or a cross-brand visitor ID.
 const day=new Date().toISOString().slice(0,10);
 const hash=crypto.createHmac('sha256',growthKey).update(day+'|'+id.toLowerCase()+'|'+kind+'|'+req.ip).digest('hex');
 const r=await pool.query("INSERT INTO pixel_engagement(day,order_id,kind,visitor_hash) SELECT $1::date,o.id,$3,$4 FROM orders o WHERE o.id=$2 AND "+growthPublic+" ON CONFLICT DO NOTHING",[day,id,kind,hash]);
 return r.rowCount>0;
}
function growthDestination(url,approved,strict=false){
 try{const u=new URL(url),a=new URL(approved);
  const host=v=>v.hostname.toLowerCase().replace(/^www\./,'');
  if(!['https:','http:'].includes(u.protocol)||u.username||u.password||u.href.length>500||(strict&&(u.protocol!=='https:'||u.port||!host(a).includes('.')||host(u)!==host(a))))return null;
  return u.href
 }catch{return null}
}
function cleanOffer(body){
 if(!body||typeof body!=='object'||Array.isArray(body))return null;
 const fields={title_en:100,title_tr:100,details_en:360,details_tr:360,code:50,url:500,ends_on:10},o={};
 for(const [k,n] of Object.entries(fields)){if(typeof body[k]!=='string'||body[k].length>n)return null;o[k]=body[k].trim()}
 if(!o.title_en||!o.url||!/^\d{4}-\d{2}-\d{2}$/.test(o.ends_on))return null;
 const end=new Date(o.ends_on+'T00:00:00Z'),now=new Date();const today=now.toISOString().slice(0,10);
 if(!Number.isFinite(+end)||end.toISOString().slice(0,10)!==o.ends_on||o.ends_on<today||+end-+new Date(today+'T00:00:00Z')>90*86400000)return null;
 return o;
}
app.get('/api/growth',async(req,res)=>{
 if(!growthKey)return res.sendStatus(503);
 try{
  const [r,p]=await Promise.all([
   pool.query("SELECT o.id,o.brand,count(*) FILTER(WHERE e.kind='click')::int AS clicks,count(*) FILTER(WHERE e.kind='shared')::int AS shared FROM pixel_engagement e JOIN orders o ON o.id=e.order_id WHERE "+growthPublic+" AND e.day >= (now() AT TIME ZONE 'UTC')::date-6 AND e.day <= (now() AT TIME ZONE 'UTC')::date GROUP BY o.id,o.brand ORDER BY 3 DESC,4 DESC,o.id LIMIT 10000"),
   pool.query("SELECT o.id,o.brand,p.title_en,p.title_tr,p.details_en,p.details_tr,p.code,p.ends_on::text AS ends_on FROM pixel_offers p JOIN orders o ON o.id=p.order_id WHERE "+growthPublic+" AND "+growthOfferActive+" ORDER BY p.ends_on,o.brand LIMIT 100")
  ]);
  const rank=(type)=>r.rows.filter(x=>x[type]>0).sort((a,b)=>b[type]-a[type]||a.brand.localeCompare(b.brand)||a.id.localeCompare(b.id)).slice(0,10).map(x=>({id:x.id,brand:x.brand,count:x[type]}));
  res.set('Cache-Control','public,max-age=20').json({window_days:7,offers:p.rows,rank:{clicks:rank('clicks'),shared:rank('shared')}})
 }catch{res.sendStatus(503)}
});
app.post('/api/growth/shared-visit',async(req,res)=>{
 if(!growthOrigins.has(req.get('Origin'))||!passportId.test(req.body?.id||''))return res.sendStatus(400);
 if(!growthKey)return res.sendStatus(503);
 try{await recordGrowth(req,req.body.id,'shared');res.sendStatus(204)}catch{res.sendStatus(503)}
});
app.get('/brand/:id/offer',async(req,res)=>{
 if(!passportId.test(req.params.id))return res.sendStatus(404);
 try{
  const r=await pool.query("SELECT p.url,o.website FROM pixel_offers p JOIN orders o ON o.id=p.order_id WHERE o.id=$1 AND "+growthPublic+" AND "+growthOfferActive,[req.params.id]);
  if(!r.rowCount)return res.sendStatus(404);
  const dest=growthDestination(r.rows[0].url,r.rows[0].website,true);if(!dest)return res.sendStatus(404);
  if(req.method==='GET')await recordGrowth(req,req.params.id,'click').catch(()=>{});
  res.set('Cache-Control','no-store').redirect(302,dest)
 }catch{res.sendStatus(503)}
});
app.get('/api/admin/growth/offers',adminAuth,async(req,res)=>{
 try{const r=await pool.query("SELECT o.id,o.brand,o.website,p.title_en,p.title_tr,p.details_en,p.details_tr,p.code,p.url,p.ends_on::text AS ends_on,p.active FROM orders o LEFT JOIN pixel_offers p ON p.order_id=o.id WHERE "+growthPublic+" ORDER BY o.brand");res.json(r.rows)}catch{res.sendStatus(503)}
});
app.post('/api/admin/growth/offers/:id',adminAuth,async(req,res)=>{
 if(!passportId.test(req.params.id)||!growthKey)return res.sendStatus(growthKey?400:503);
 if(req.body?.active===false){try{await pool.query("UPDATE pixel_offers SET active=false,updated_at=now() WHERE order_id=$1",[req.params.id]);return res.sendStatus(204)}catch{return res.sendStatus(503)}}
 const o=cleanOffer(req.body);if(!o||req.body?.confirmed!==true)return res.sendStatus(400);
 try{
  const r=await pool.query("SELECT o.website FROM orders o WHERE o.id=$1 AND "+growthPublic,[req.params.id]);if(!r.rowCount)return res.sendStatus(404);
  const url=growthDestination(o.url,r.rows[0].website,true);if(!url)return res.status(400).json({error:'Use an HTTPS link on the approved brand website.'});
  const saved=await pool.query("INSERT INTO pixel_offers(order_id,title_en,title_tr,details_en,details_tr,code,url,ends_on,active) SELECT o.id,$2,$3,$4,$5,$6,$7,$8::date,true FROM orders o WHERE o.id=$1 AND o.website=$9 AND "+growthPublic+" ON CONFLICT(order_id) DO UPDATE SET title_en=EXCLUDED.title_en,title_tr=EXCLUDED.title_tr,details_en=EXCLUDED.details_en,details_tr=EXCLUDED.details_tr,code=EXCLUDED.code,url=EXCLUDED.url,ends_on=EXCLUDED.ends_on,active=true,updated_at=now() RETURNING order_id",[req.params.id,o.title_en,o.title_tr,o.details_en,o.details_tr,o.code,url,o.ends_on,r.rows[0].website]);res.sendStatus(saved.rowCount?204:409)
 }catch{res.sendStatus(503)}
});

app.get('/admin/pixel-offers',(req,res)=>res.set('Cache-Control','no-store').type('html').send("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"robots\" content=\"noindex,nofollow\"><title>ONEPIXEL. | Pixel Offers</title><style>body{font:16px system-ui;color:#101827;max-width:640px;margin:24px auto;padding:16px}h1{font-size:30px;letter-spacing:-1.5px}h1 span{color:#3073e9}label{display:block;margin:10px 0}input,select,textarea,button{font:inherit;padding:10px;border-radius:8px;border:1px solid #d9e3ef;box-sizing:border-box}input:not([type=checkbox]),select,textarea{width:100%;display:block}button{background:#3073e9;color:white;cursor:pointer}button:disabled{opacity:.5}fieldset{border:1px solid #d9e3ef;border-radius:12px;padding:16px;margin:16px 0}a{color:#3073e9}</style></head><body><h1>ONE<span>PIXEL.</span></h1><h2>Pixel Offers | Admin</h2><p>Publish a genuine offer only after receiving the brand's approval. One active offer per published brand. Never enter an unverified discount.</p><label>Admin API key<input id=\"key\" type=\"password\" autocomplete=\"off\"></label><button id=\"load\">Load published brands</button> <a href=\"/admin\">Orders</a><p id=\"status\" role=\"status\"></p><form id=\"form\" hidden><label>Published brand<select id=\"brand\" required></select></label><p id=\"website\"></p><fieldset><legend>Offer details</legend><label>Title (English)<input id=\"title_en\" maxlength=\"100\" required></label><label>Title (Turkish, optional)<input id=\"title_tr\" maxlength=\"100\"></label><label>Terms (English)<textarea id=\"details_en\" maxlength=\"360\"></textarea></label><label>Terms (Turkish, optional)<textarea id=\"details_tr\" maxlength=\"360\"></textarea></label><label>Discount code (optional)<input id=\"code\" maxlength=\"50\"></label><label>HTTPS offer link (approved brand domain only)<input id=\"url\" type=\"url\" maxlength=\"500\" required></label><label>Last valid day (UTC, up to 90 days)<input id=\"ends_on\" type=\"date\" required></label><label><input type=\"checkbox\" id=\"confirm\" required> This offer and its terms have been confirmed by the brand.</label></fieldset><button id=\"save\" type=\"submit\">Publish / update</button> <button id=\"pause\" type=\"button\">Withdraw offer</button></form><script>\nconst $=id=>document.getElementById(id);let brands=[];const fields=['title_en','title_tr','details_en','details_tr','code','url','ends_on'];\nconst headers=()=>({'Authorization':'Bearer '+$('key').value,'Content-Type':'application/json'});\nfunction fill(){const o=brands.find(b=>b.id===$('brand').value);if(!o)return;for(const f of fields)$(f).value=o[f]||'';$('website').textContent=o.website+(o.active?' · active offer':' · no active offer');$('confirm').checked=false}\nasync function load(){try{const r=await fetch('/api/admin/growth/offers',{headers:headers(),cache:'no-store'});if(!r.ok)throw Error('Cannot load ('+r.status+')');brands=await r.json();$('brand').replaceChildren(...brands.map(b=>new Option(b.brand,b.id)));$('form').hidden=!brands.length;$('status').textContent=brands.length?'Choose a published brand.':'No published brands yet.';if(brands.length)fill()}catch(e){$('status').textContent=e.message;$('form').hidden=true}}\nasync function write(body){$('save').disabled=$('pause').disabled=true;try{const r=await fetch('/api/admin/growth/offers/'+encodeURIComponent($('brand').value),{method:'POST',headers:headers(),body:JSON.stringify(body)});if(!r.ok)throw Error('Not saved ('+r.status+'). Check the approved domain, date and brand approval.');await load();$('status').textContent=body.active===false?'Offer withdrawn.':'Offer saved.'}catch(e){$('status').textContent=e.message}finally{$('save').disabled=$('pause').disabled=false}}\n$('load').onclick=load;$('brand').onchange=fill;$('form').onsubmit=e=>{e.preventDefault();write(Object.fromEntries([...fields.map(f=>[f,$(f).value]),['confirmed',$('confirm').checked]]))};$('pause').onclick=()=>{if(confirm('Withdraw this offer from the public mosaic?'))write({active:false})};\n</script></body></html>\n"));

app.get('/customer',(req,res)=>{res.set('Cache-Control','no-store').type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ONEPIXEL. — Customer account</title><meta name="robots" content="noindex,nofollow"><link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Inter+Tight:wght@300;400;500;600;700&display=swap" rel="stylesheet"><style>body{font:16px 'Inter Tight',system-ui;max-width:680px;margin:30px auto;padding:16px;color:#101827}input,button{font:inherit;padding:10px;margin:5px 0;max-width:100%;box-sizing:border-box}input{width:100%}button{background:#0079ef;color:white;border:0;border-radius:8px}section{border:1px solid #ddd;padding:16px;margin:12px 0;border-radius:12px}h1{font-weight:300}h2,h3,b,strong{font-weight:600}button{font-weight:500}input,select,textarea{font-family:inherit}label{display:block;margin:10px 0}button{cursor:pointer}[hidden]{display:none!important}button:focus-visible,input:focus-visible{outline:2px solid #0079ef;outline-offset:2px}pre{overflow-wrap:anywhere}#status{position:sticky;bottom:0;background:white;padding:10px;color:#183b63}</style><h1 style="font-size:28px;font-weight:700;letter-spacing:-1px;color:#080808">ONE<span style="color:#0079ef">PIXEL.</span></h1><p>Customer account — launch preview. No payments.</p><a href="https://onepixel.one">Home</a> · <a href="/showcase">Business directory</a><p id="selectedSummary" hidden style="padding:14px;border:1px solid #d9e3ef;border-radius:10px;background:#f7faff"></p><section id="founding100"><h2>FOUNDING 100</h2><p id="trialIntro">Pre-apply for 30 days of free advertising. 100 pixels for each of the first 100 approved brands. Optional renewal: USD 100 / year. No card or automatic charge. Publication starts only after approval and activation.</p><p id="trialSignIn">Create or sign in to your verified account below to apply.</p><div id="trialArea" hidden><p id="trialResult" role="status"></p><form id="trialForm"><label>Brand<input name="brand" required maxlength="100"></label><label>Website<input name="website" type="url" required maxlength="500"></label><label><input name="consent" type="checkbox" required style="width:auto"> I have the right to publish this brand and agree to public display once approved.</label><button>Submit pre-application</button></form><form id="trialArtwork" hidden><label>Square PNG artwork (max 512 KB)<input name="file" type="file" accept="image/png" required></label><button>Upload trial artwork</button></form></div><p><a href="mailto:info@onepixel.one?subject=FOUNDING%20100">info@onepixel.one</a></p></section><section><form id="register"><h2>Create an account</h2><label>Email<input name="email" type="email" required></label><button>Request verification email</button></form><form id="login"><h2>Already have an account?</h2><label>Email<input name="email" type="email" required></label><label>Password<input name="password" type="password" required maxlength="128"></label><button>Sign in</button></form><button id="logout" hidden>Sign out</button></section><section id="customerArea" hidden><h2>Your test reservations</h2><p id="founding"></p><section><h2>Payment status</h2><p>Launch preview — no payment is accepted. Reservations do not create an advertising contract.</p><div id="paymentPreview"></div></section><div id="profiles"></div><section id="connectionsSection" hidden><h2>ONEPIXEL Connections</h2><p id="connectionsIntro"></p><div id="connectionsForms"></div></section><form id="reserve"><label>Brand<input name="brand" required maxlength="100"></label><label>Website<input name="website" type="url" required></label><label>Column (0–99)<input name="x" type="number" min="0" max="99" required></label><label>Row (0–99)<input name="y" type="number" min="0" max="99" required></label><label>Width in blocks<input name="w" type="number" min="1" max="100" value="1" required></label><label>Height in blocks<input name="h" type="number" min="1" max="100" value="1" required></label><button>Reserve test space</button></form><h2>Advertisement details</h2><form id="profile"><label>Reservation ID<input name="id" required></label><label>Country code<input name="country" pattern="[A-Z]{2}" placeholder="US" required></label><label>Sector<select name="sector"><option>Retail</option><option>Technology</option><option>Manufacturing</option><option>Services</option><option>Other</option></select></label><label>Price<input name="price" maxlength="80"></label><label>Business address<input name="address" maxlength="250"></label><label>Business phone<input name="phone" maxlength="40"></label><label>Public email<input name="public_email" type="email"></label><label>WhatsApp<input name="whatsapp" maxlength="16"></label><label><input type="checkbox" required style="width:auto"> I agree that these business details will be public if published.</label><button>Save business details</button></form><form id="artwork"><label>Reservation ID<input name="id" required></label><label>PNG artwork (max 512 KB, matching aspect ratio)<input name="file" type="file" accept="image/png" required></label><button>Upload artwork</button><p>Artwork preview (not published)</p><canvas id="artPreview" width="300" height="300" style="max-width:100%;border:1px solid #ddd"></canvas></form><form id="change"><h2>Request advertisement change</h2><label>Published order ID<input name="id" required></label><label>New website (optional)<input name="website" type="url"></label><label>New PNG (optional)<input name="file" type="file" accept="image/png"></label><button>Submit for approval</button></form><button id="refresh">Refresh reservations</button><pre id="orders" style="white-space:pre-wrap"></pre></section><p id="status" role="status"></p><script>const q=id=>document.getElementById(id);async function api(path,body){const r=await fetch(path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});if(!r.ok)throw Error('Request failed ('+r.status+')');return r.status===204?{}:r.json()}function drawConnections(orders){const tr=new URLSearchParams(location.search).get('lang')==='tr',t=(en,t)=>tr?t:en,root=q('connectionsForms');root.replaceChildren();const eligible=orders.filter(o=>o.status==='pending'&&new Date(o.expires_at)>new Date()||o.status==='published'&&(!o.publication_ends_at||new Date(o.publication_ends_at)>new Date()));q('connectionsSection').hidden=!eligible.length;q('connectionsIntro').textContent=t('Choose the business interests to display on your published brand profile. Optional; clear all to remove them.','Yayındaki marka profilinizde göstermek istediğiniz ticari tercihleri seçin. İsteğe bağlıdır; kaldırmak için tüm seçimleri temizleyin.');for(const o of eligible){const form=document.createElement('form'),name=document.createElement('strong');name.textContent=o.brand;form.append(name);for(const [key,en,tt] of [['distributor','Seeking distributors','Distribütör arıyorum'],['partnership','Open to partnerships','İş ortaklığına açığım'],['international','Sell internationally','Uluslararası satış yapıyorum']]){const label=document.createElement('label'),input=document.createElement('input');input.type='checkbox';input.name='connections';input.value=key;input.checked=Array.isArray(o.connections)&&o.connections.includes(key);input.style.width='auto';label.append(input,document.createTextNode(' '+t(en,tt)));form.append(label)}const consent=document.createElement('input');consent.type='checkbox';consent.style.width='auto';const label=document.createElement('label');label.append(consent,document.createTextNode(' '+t('I agree to display these choices publicly when my ad is published.','Reklamım yayınlandığında bu tercihlerin herkese açık görünmesini kabul ediyorum.')));const button=document.createElement('button'),status=document.createElement('p');button.textContent=t('Save preferences','Tercihleri kaydet');status.setAttribute('role','status');form.append(label,button,status);form.onsubmit=async e=>{e.preventDefault();const values=[...form.querySelectorAll('input[name=connections]:checked')].map(x=>x.value);if(values.length&&!consent.checked){status.textContent=t('Please confirm public display.','Lütfen herkese açık gösterimi onaylayın.');return}button.disabled=true;try{await api('/api/customer/orders/'+encodeURIComponent(o.id)+'/connections',{connections:values,consent:consent.checked});status.textContent=t('Saved.','Kaydedildi.')}catch{status.textContent=t('Could not save. Please try again.','Kaydedilemedi. Lütfen tekrar deneyin.')}finally{button.disabled=false}};root.append(form)}}
async function refresh(){try{const r=await api('/api/customer');q('customerArea').hidden=false;q('logout').hidden=false;q('register').hidden=true;q('login').hidden=true;q('founding').replaceChildren();if(r.founding){const a=document.createElement('a');a.href='/founding/'+r.founding.number;a.textContent='Founding Brand '+String(r.founding.number).padStart(3,'0')+' / 100 — Certificate';q('founding').append(a)}drawConnections(r.orders);q('profiles').replaceChildren();for(const o of r.orders.filter(o=>o.status==='published')){const p=document.createElement('p'),a=document.createElement('a');a.href='/brand/'+o.id;a.textContent=o.brand+' — Global Brand Passport';p.append(a,document.createTextNode(' | Views: '+o.views+' | Store clicks: '+o.clicks));if(o.publication_ends_at){const tr=new URLSearchParams(location.search).get('lang')==='tr',date=new Date(o.publication_ends_at).toLocaleDateString(tr?'tr-TR':'en-US');const end=document.createElement('p');end.textContent=(tr?'Yayın bitişi: ':'Publication ends: ')+date;const renew=document.createElement('a');renew.href='mailto:info@onepixel.one?subject='+encodeURIComponent('ONEPIXEL renewal request');renew.textContent=tr?'Yenileme hakkında bilgi al':'Ask about renewal';p.append(end,renew)}q('profiles').append(p)}q('paymentPreview').replaceChildren();const pending=r.orders.filter(o=>o.status==='pending');if(pending.length){for(const f of ['profile','artwork'])if(!q(f).elements.id.value)q(f).elements.id.value=pending[pending.length-1].id;}for(const o of pending){const p=document.createElement('p');p.textContent='Order: '+o.id+' | USD '+o.amount_usd;q('paymentPreview').append(p)}q('orders').textContent=r.orders.map(o=>o.brand+' | '+(o.free_trial?'FOUNDING 100 · USD 0':'USD '+o.amount_usd)+' | '+o.status+' | '+o.id).join('\\n')||'No reservations'}catch{q('customerArea').hidden=true;q('logout').hidden=true;q('register').hidden=false;q('login').hidden=false;q('connectionsForms').replaceChildren();q('connectionsSection').hidden=true;q('paymentPreview').replaceChildren();q('orders').textContent='Sign in to see reservations'}}const selection=new URLSearchParams(location.search);for(const k of ['x','y','w','h']){const v=selection.get(k);if(v!==null&&/^\\d+$/.test(v))q('reserve').elements[k].value=v} const box=['x','y','w','h'].map(k=>selection.has(k)?Number(selection.get(k)):NaN);if(box.every(Number.isInteger)&&box[0]>=0&&box[1]>=0&&box[2]>0&&box[3]>0&&box[0]+box[2]<=100&&box[1]+box[3]<=100){const tr=selection.get('lang')==='tr',count=box[2]*box[3]*100;q('selectedSummary').hidden=false;q('selectedSummary').textContent=(tr?'Seçtiğiniz alan: ':'Selected space: ')+count+(tr?' piksel · Yıllık ':' pixels · Annual ')+count+' USD'+(tr?' · Lansman önizlemesi':' · Launch preview')}for(const id of ['register','login','reserve'])q(id).onsubmit=async e=>{e.preventDefault();const data=Object.fromEntries(new FormData(e.target));if(id==='reserve')for(const k of ['x','y','w','h'])data[k]=Number(data[k]);try{await api('/api/'+(id==='reserve'?'customer/reserve':id),data);q('status').textContent=id==='register'?'Check your email.':'Success';refresh()}catch(e){q('status').textContent=e.message}};q('logout').onclick=async()=>{try{await api('/api/logout',{});for(const f of ['profile','artwork','change'])q(f).reset();q('profiles').replaceChildren();q('founding').replaceChildren();refresh()}catch(e){q('status').textContent=e.message}};q('profile').onsubmit=async e=>{e.preventDefault();const data=Object.fromEntries(new FormData(e.target));const id=data.id;delete data.id;try{await api('/api/customer/orders/'+encodeURIComponent(id)+'/profile',data);q('status').textContent='Business details saved'}catch(e){q('status').textContent=e.message}};q('artwork').onsubmit=async e=>{e.preventDefault();const data=new FormData(e.target),file=data.get('file');try{if(file.size>524288)throw Error('File too large');const r=await fetch('/api/customer/orders/'+encodeURIComponent(data.get('id'))+'/artwork',{method:'POST',headers:{'Content-Type':'image/png'},body:file});if(!r.ok)throw Error('Upload failed ('+r.status+')');q('status').textContent='Artwork uploaded'}catch(e){q('status').textContent=e.message}};q('artwork').elements.file.addEventListener('change',async()=>{const f=q('artwork').elements.file.files[0],c=q('artPreview'),ctx=c.getContext('2d');ctx.clearRect(0,0,300,300);if(!f||f.type!=='image/png'||f.size>524288)return;try{const b=await createImageBitmap(f);const k=Math.min(300/b.width,300/b.height);ctx.drawImage(b,0,0,b.width*k,b.height*k);b.close()}catch{q('status').textContent='Invalid PNG'}});q('change').onsubmit=async e=>{e.preventDefault();const d=new FormData(e.target),p='/api/customer/orders/'+encodeURIComponent(d.get('id'))+'/change',f=d.get('file');try{if(!d.get('website')&&!f.size)throw Error('Choose a change');if(f.size){const r=await fetch(p,{method:'POST',headers:{'Content-Type':'image/png'},body:f});if(!r.ok)throw Error('Upload failed ('+r.status+')')}if(d.get('website'))await api(p,{website:d.get('website')});q('status').textContent='Submitted for administrator approval'}catch(e){q('status').textContent=e.message}};q('refresh').onclick=refresh;refresh();</script><script>(()=>{const q=id=>document.getElementById(id),tr=new URLSearchParams(location.search).get('lang')==='tr';const msg=(en,t)=>tr?t:en;async function refreshTrial(){try{const r=await fetch('/api/customer/founding100',{cache:'no-store'});if(!r.ok){q('trialArea').hidden=true;q('trialSignIn').hidden=false;return}const d=await r.json(),a=d.application;q('trialArea').hidden=false;q('trialSignIn').hidden=true;q('trialForm').hidden=!!a;q('trialArtwork').hidden=!a||a.status!=='pending';q('trialResult').textContent=!a?msg('No application yet.','Henüz başvuru yok.'):a.status==='pending'?msg('Application received; publication has not started.','Başvurunuz alındı; yayın henüz başlamadı.')+(a.has_artwork?msg(' Artwork received.',' Görsel alındı.'):''):a.status==='approved'?(a.order_status==='expired'?msg('Trial ended. Contact us for optional annual renewal.','Deneme sona erdi. İsteğe bağlı yıllık yenileme için bize ulaşın.'):msg('Trial approved. View your publication end date in your account.','Deneme onaylandı. Yayın bitişini hesabınızdan görebilirsiniz.')):msg('Application not approved. Contact us.','Başvuru onaylanmadı. Bize ulaşın.')}catch{q('trialResult').textContent=msg('Service temporarily unavailable.','Hizmet geçici olarak kullanılamıyor.')}}q('trialForm').onsubmit=async e=>{e.preventDefault();const d=new FormData(e.target);try{const r=await fetch('/api/customer/founding100',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({brand:d.get('brand'),website:d.get('website'),consent:d.get('consent')==='on'})});if(!r.ok)throw Error(r.status);await refreshTrial()}catch(e){q('trialResult').textContent=msg('Application could not be submitted. Contact info@onepixel.one.','Başvuru gönderilemedi. info@onepixel.one ile iletişime geçin.')}};q('trialArtwork').onsubmit=async e=>{e.preventDefault();const f=e.target.elements.file.files[0];try{if(!f||f.size>524288)throw Error();const r=await fetch('/api/customer/founding100/artwork',{method:'POST',headers:{'Content-Type':'image/png'},body:f});if(!r.ok)throw Error();await refreshTrial()}catch{q('trialResult').textContent=msg('Upload failed. Select a square PNG under 512 KB.','Yükleme başarısız. 512 KB altında kare PNG seçin.')}};new MutationObserver(refreshTrial).observe(q('customerArea'),{attributes:true,attributeFilter:['hidden']});refreshTrial();if(new URLSearchParams(location.search).get('campaign')==='founding100')q('founding100').scrollIntoView();})();</script><script>(()=>{const d={...{"Pre-apply for 30 days of free advertising. 100 pixels for each of the first 100 approved brands. Optional renewal: USD 100 / year. No card or automatic charge. Publication starts only after approval and activation.":"30 gün ücretsiz reklam için ön başvuru yapın. Onaylanan ilk 100 markanın her birine 100 piksel. Devam etmek isterseniz yıllık 100 USD. Kart veya otomatik tahsilat yok. Yayın, onay ve aktivasyon sonrasında başlar.","Create or sign in to your verified account below to apply.":"Başvuru için aşağıdan doğrulanmış hesabınızı oluşturun veya giriş yapın.","I have the right to publish this brand and agree to public display once approved.":"Bu markayı yayınlama hakkına sahibim ve onaydan sonra herkese açık gösterimini kabul ediyorum.","Submit pre-application":"Ön başvuru yap","Square PNG artwork (max 512 KB)":"Kare PNG reklam görseli (en fazla 512 KB)","Upload trial artwork":"Deneme görselini yükle"},"Customer account — launch preview. No payments.":"Müşteri hesabı — lansman önizlemesi. Ödeme alınmaz.","Create an account":"Yeni hesap oluştur","Already have an account?":"Mevcut hesabınıza giriş yapın","Payment status":"Ödeme durumu","Launch preview — no payment is accepted. Reservations do not create an advertising contract.":"Lansman önizlemesi — ödeme alınmaz. Rezervasyonlar reklam sözleşmesi oluşturmaz.","Artwork preview (not published)":"Görsel önizlemesi (yayınlanmadı)","Request advertisement change":"Reklam değişikliği talep et","Published order ID":"Yayındaki reklam numarası","New website (optional)":"Yeni web sitesi (isteğe bağlı)","New PNG (optional)":"Yeni PNG (isteğe bağlı)","Submit for approval":"Onaya gönder","Submitted for administrator approval":"Yönetici onayına gönderildi","Invalid PNG":"Geçersiz PNG","Choose a change":"Bir değişiklik seçin","Home":"Ana sayfa","Business directory":"Firma vitrini","Email":"E-posta","Request verification email":"Doğrulama e-postası iste","Password":"Şifre","Sign in":"Giriş yap","Sign out":"Çıkış yap","Your test reservations":"Test rezervasyonlarınız","Brand":"Marka","Website":"Web sitesi","Column (0–99)":"Sütun (0–99)","Row (0–99)":"Satır (0–99)","Width in blocks":"Blok genişliği","Height in blocks":"Blok yüksekliği","Reserve test space":"Test alanı ayır","Advertisement details":"Reklam bilgileri","Reservation ID":"Rezervasyon numarası","Country code":"Ülke kodu","Sector":"Sektör","Retail":"Perakende","Technology":"Teknoloji","Manufacturing":"Üretim","Services":"Hizmetler","Other":"Diğer","Price":"Fiyat","Business address":"Firma adresi","Business phone":"Firma telefonu","Public email":"Herkese açık e-posta","I agree that these business details will be public if published.":"Yayınlandığında bu firma bilgilerinin herkese açık olmasını kabul ediyorum.","Save business details":"Firma bilgilerini kaydet","PNG artwork (max 512 KB, matching aspect ratio)":"PNG reklam görseli (en fazla 512 KB, uygun en-boy oranı)","Upload artwork":"Görsel yükle","Refresh reservations":"Rezervasyonları yenile","No reservations":"Rezervasyon yok","Sign in to see reservations":"Rezervasyonları görmek için giriş yapın","Check your email.":"E-postanızı kontrol edin.","Success":"Başarılı","Business details saved":"Firma bilgileri kaydedildi","File too large":"Dosya çok büyük","Artwork uploaded":"Görsel yüklendi","Request failed (":"İşlem başarısız (","Upload failed (":"Yükleme başarısız (","The World's Digital Storefront.":"Dünyanın dijital vitrini.","One Page. One World. One Million Pixels.":"Tek sayfa. Tek dünya. Bir milyon piksel.","Search brands or country code":"Marka veya ülke kodu ara","All platforms":"Tüm platformlar","Independent":"Bağımsız","All sectors":"Tüm sektörler","Business details":"Firma bilgileri","Address":"Adres","Phone":"Telefon","Visit store":"Mağazayı ziyaret et"," published brands":" yayınlanan marka","Showcase temporarily unavailable":"Vitrin geçici olarak kullanılamıyor","pending":"Beklemede","paid":"Ödendi","published":"Yayında","expired":"Süresi doldu","cancelled":"İptal edildi"},tr=new URLSearchParams(location.search).get('lang')==='tr';document.documentElement.lang=tr?'tr':'en';const b=document.createElement('button');b.textContent=tr?'EN':'TR';b.onclick=()=>{const u=new URL(location.href);u.searchParams.set('lang',tr?'en':'tr');location.href=u.href};document.body.prepend(b);if(!tr)return;function translate(root){const w=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);let n;while(n=w.nextNode()){if(['SCRIPT','STYLE'].includes(n.parentElement.tagName))continue;const t=n.nodeValue.trim();if(d[t])n.nodeValue=n.nodeValue.replace(t,d[t]);else if(t.includes(' | USD ')){n.nodeValue=n.nodeValue.split(' | ').map(v=>d[v]||v).join(' | ')}else{for(const k of ['Request failed (','Upload failed (','Price:','Address:','Phone:','Email:']){if(t.startsWith(k)){const base=k.endsWith(':')?k.slice(0,-1):k;n.nodeValue=n.nodeValue.replace(k,(d[base]||base)+(k.endsWith(':')?':':''));break}}if(t.endsWith(' published brands'))n.nodeValue=n.nodeValue.replace(' published brands',d[' published brands']);}} }for(const o of document.querySelectorAll('option')){o.value=o.value}for(const e of document.querySelectorAll('[placeholder]'))if(d[e.placeholder])e.placeholder=d[e.placeholder];for(const a of document.querySelectorAll('a[href="/showcase"],a[href="https://onepixel.one"]'))a.href+=(a.href.includes('?')?'&':'?')+'lang=tr';translate(document.body);new MutationObserver(ms=>{for(const m of ms)for(const n of m.addedNodes){if(n.nodeType===3){const t=n.nodeValue.trim();if(d[t])n.nodeValue=n.nodeValue.replace(t,d[t]);else if(t.includes(' | USD ')){n.nodeValue=n.nodeValue.split(' | ').map(v=>d[v]||v).join(' | ')}else{for(const k of ['Request failed (','Upload failed (','Price:','Address:','Phone:','Email:']){if(t.startsWith(k)){const base=k.endsWith(':')?k.slice(0,-1):k;n.nodeValue=n.nodeValue.replace(k,(d[base]||base)+(k.endsWith(':')?':':''));break}}if(t.endsWith(' published brands'))n.nodeValue=n.nodeValue.replace(' published brands',d[' published brands']);}}else if(n.nodeType===1)translate(n)}}).observe(document.body,{childList:true,subtree:true});})();</script></html>`)});
/* Pixel Routes: opt-in curated lists of already published advertisers. */
const routeSlug=/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/;
const routeLive="r.active AND cardinality(r.brand_ids) BETWEEN 2 AND 8 AND NOT EXISTS(SELECT 1 FROM unnest(r.brand_ids) m(id) LEFT JOIN orders o ON o.id=m.id WHERE NOT COALESCE(("+growthPublic+"),false))";
let routesReady=false;
async function initRoutes(){
 const c=await pool.connect();
 try{
  await c.query('BEGIN');await c.query('SELECT pg_advisory_xact_lock(7192028)');
  await c.query("CREATE TABLE IF NOT EXISTS pixel_routes(slug text PRIMARY KEY CHECK(length(slug)<=48),title_en text NOT NULL,title_tr text NOT NULL DEFAULT '',description_en text NOT NULL DEFAULT '',description_tr text NOT NULL DEFAULT '',brand_ids uuid[] NOT NULL CHECK(cardinality(brand_ids) BETWEEN 2 AND 8),active boolean NOT NULL DEFAULT false,updated_at timestamptz NOT NULL DEFAULT now())");
  await c.query("CREATE TABLE IF NOT EXISTS pixel_route_events(day date NOT NULL,slug text NOT NULL REFERENCES pixel_routes(slug) ON DELETE CASCADE,kind text NOT NULL CHECK(kind IN ('open','click')),brand_id text NOT NULL,visitor_hash text NOT NULL CHECK(length(visitor_hash)=64),PRIMARY KEY(day,slug,kind,brand_id,visitor_hash))");
  await c.query('COMMIT');routesReady=true;
 }catch(e){await c.query('ROLLBACK').catch(()=>{});throw e}finally{c.release()}
 const cleanup=()=>pool.query("DELETE FROM pixel_route_events WHERE day < (now() AT TIME ZONE 'UTC')::date-6").catch(()=>{});
 await cleanup();const timer=setInterval(cleanup,3600000);timer.unref();
}
function cleanRoute(body){
 if(!body||typeof body!=='object'||Array.isArray(body))return null;
 const out={};
 for(const [k,max] of Object.entries({title_en:80,title_tr:80,description_en:220,description_tr:220})){
  if(typeof body[k]!=='string'||body[k].length>max)return null;out[k]=body[k].trim();
 }
 if(!out.title_en||!Array.isArray(body.brand_ids)||body.brand_ids.length<2||body.brand_ids.length>8||!body.brand_ids.every(v=>typeof v==='string'&&passportId.test(v)))return null;
 out.brand_ids=body.brand_ids.map(v=>v.toLowerCase());if(new Set(out.brand_ids).size!==out.brand_ids.length)return null;
 return out;
}
async function recordRoute(req,slug,kind,id=''){
 if(!routesReady||!growthKey||!growthBrowser(req)||!routeSlug.test(slug)||!['open','click'].includes(kind)||(kind==='click'&&!passportId.test(id)))return false;
 const day=new Date().toISOString().slice(0,10),hash=crypto.createHmac('sha256',growthKey).update(day+'|route|'+slug+'|'+kind+'|'+id+'|'+req.ip).digest('hex');
 const result=await pool.query("INSERT INTO pixel_route_events(day,slug,kind,brand_id,visitor_hash) SELECT $1::date,r.slug,$3,$4,$5 FROM pixel_routes r WHERE r.slug=$2 AND "+routeLive+" AND ($3='open' OR $4=ANY(r.brand_ids::text[])) ON CONFLICT DO NOTHING",[day,slug,kind,id,hash]);
 return result.rowCount>0;
}
app.get('/api/routes',async(req,res)=>{
 if(!routesReady)return res.sendStatus(503);
 try{const r=await pool.query("SELECT r.slug,r.title_en,r.title_tr,r.description_en,r.description_tr,r.brand_ids FROM pixel_routes r WHERE "+routeLive+" ORDER BY r.updated_at DESC,r.slug LIMIT 30");res.set('Cache-Control','no-store').json({routes:r.rows})}catch{res.sendStatus(503)}
});
app.post('/api/routes/open',async(req,res)=>{
 if(!growthOrigins.has(req.get('Origin'))||typeof req.body?.slug!=='string'||!routeSlug.test(req.body.slug))return res.sendStatus(400);
 if(!routesReady||!growthKey)return res.sendStatus(503);
 try{await recordRoute(req,req.body.slug,'open');res.sendStatus(204)}catch{res.sendStatus(503)}
});
app.get('/route/:slug/:id/:action',async(req,res)=>{
 const {slug,id,action}=req.params;
 if(!routeSlug.test(slug)||!passportId.test(id)||!['visit','offer'].includes(action))return res.sendStatus(404);
 if(!routesReady)return res.sendStatus(503);
 try{
  const result=await pool.query("SELECT b.website,p.url AS offer_url FROM pixel_routes r JOIN orders b ON b.id=ANY(r.brand_ids) LEFT JOIN pixel_offers p ON p.order_id=b.id AND "+growthOfferActive+" WHERE r.slug=$1 AND b.id=$2 AND "+routeLive,[slug,id]);
  if(!result.rowCount)return res.sendStatus(404);
  const row=result.rows[0],dest=action==='offer'?growthDestination(row.offer_url,row.website,true):growthDestination(row.website,row.website);
  if(!dest)return res.sendStatus(404);
  const mode=req.get('Sec-Fetch-Mode');
  if(req.method==='GET'&&(!mode||mode==='navigate'))await Promise.all([recordRoute(req,slug,'click',id.toLowerCase()).catch(()=>{}),recordGrowth(req,id,'click').catch(()=>{})]);
  res.set('Cache-Control','no-store').redirect(302,dest);
 }catch{res.sendStatus(503)}
});
app.get('/api/admin/routes',adminAuth,async(req,res)=>{
 if(!routesReady)return res.sendStatus(503);
 try{
  const [brands,routes]=await Promise.all([
   pool.query("SELECT o.id,o.brand,o.website,o.sector,o.country FROM orders o WHERE "+growthPublic+" ORDER BY o.brand,o.id"),
   pool.query("SELECT r.slug,r.title_en,r.title_tr,r.description_en,r.description_tr,r.brand_ids,r.active,("+routeLive+") AS visible,(SELECT count(*)::int FROM pixel_route_events e WHERE e.slug=r.slug AND e.kind='open' AND e.day BETWEEN (now() AT TIME ZONE 'UTC')::date-6 AND (now() AT TIME ZONE 'UTC')::date) AS opens,(SELECT count(*)::int FROM pixel_route_events e WHERE e.slug=r.slug AND e.kind='click' AND e.day BETWEEN (now() AT TIME ZONE 'UTC')::date-6 AND (now() AT TIME ZONE 'UTC')::date) AS clicks FROM pixel_routes r ORDER BY r.updated_at DESC")
  ]);
  res.set('Cache-Control','no-store').json({brands:brands.rows,routes:routes.rows})
 }catch{res.sendStatus(503)}
});
app.post('/api/admin/routes/:slug',adminAuth,async(req,res)=>{
 const slug=req.params.slug;if(!routeSlug.test(slug))return res.sendStatus(400);
 if(!routesReady)return res.sendStatus(503);
 if(req.body?.active===false){try{await pool.query("UPDATE pixel_routes SET active=false,updated_at=now() WHERE slug=$1",[slug]);return res.sendStatus(204)}catch{return res.sendStatus(503)}}
 const r=cleanRoute(req.body);if(!r||req.body.confirmed!==true)return res.status(400).json({error:'Provide 2–8 distinct published brands and confirm their participation.'});
 try{
  const saved=await pool.query("INSERT INTO pixel_routes(slug,title_en,title_tr,description_en,description_tr,brand_ids,active) SELECT $1,$2,$3,$4,$5,$6::uuid[],true WHERE (SELECT count(*) FROM orders o WHERE o.id=ANY($6::uuid[]) AND "+growthPublic+")=cardinality($6::uuid[]) ON CONFLICT(slug) DO UPDATE SET title_en=EXCLUDED.title_en,title_tr=EXCLUDED.title_tr,description_en=EXCLUDED.description_en,description_tr=EXCLUDED.description_tr,brand_ids=EXCLUDED.brand_ids,active=true,updated_at=now() RETURNING slug",[slug,r.title_en,r.title_tr,r.description_en,r.description_tr,r.brand_ids]);res.sendStatus(saved.rowCount?204:409)
 }catch{res.sendStatus(503)}
});

app.get('/admin/pixel-routes',(req,res)=>res.set('Cache-Control','no-store').type('html').send("<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><meta name=\"robots\" content=\"noindex,nofollow\"><title>ONEPIXEL. — Pixel Routes</title><style>\n*{box-sizing:border-box}body{font:15px system-ui;color:#101827;background:#f5f7fa;margin:24px auto;padding:0 16px;max-width:800px}main,article{border:1px solid #dbe2ec;border-radius:14px;padding:18px;background:white;margin:16px 0}h1,h2{margin:0 0 12px}label{display:block;margin:12px 0 4px;font-weight:600}input:not([type=checkbox]),select,textarea,button{font:inherit;padding:10px;border:1px solid #c8d3e1;border-radius:8px;max-width:100%}input:not([type=checkbox]),select,textarea{width:100%}button{cursor:pointer;background:white;color:#185bbd}button.primary{background:#2875e5;color:#fff;border-color:#2875e5}button:disabled{opacity:.5;cursor:default}.row{display:flex;gap:8px;align-items:center;margin:8px 0}.row>*{min-width:0}.row select{flex:1}.info{color:#536074;font-size:14px}a{color:#185bbd}input[type=checkbox]{margin-right:8px}#status{overflow-wrap:anywhere}\n</style></head><body><h1>ONE<span style=\"color:#2875e5\">PIXEL.</span></h1><h2>Pixel Routes — administration</h2><p class=\"info\">Create themed routes using 2–8 already published brands that agreed to participate. If any member is unpublished or expires, the entire route is hidden automatically.</p><main><label for=\"key\">Admin API key</label><input id=\"key\" type=\"password\" autocomplete=\"off\"><button id=\"load\" type=\"button\">Load brands and routes</button><p id=\"status\" role=\"status\"></p></main><section id=\"workspace\" hidden><main><h2>Create or edit a route</h2><form id=\"form\"><label for=\"slug\">Public route URL slug</label><input id=\"slug\" pattern=\"[a-z0-9]([a-z0-9-]{0,46}[a-z0-9])?\" maxlength=\"48\" placeholder=\"independent-tech\" required><label for=\"title_en\">English title</label><input id=\"title_en\" maxlength=\"80\" required><label for=\"title_tr\">Turkish title (optional)</label><input id=\"title_tr\" maxlength=\"80\"><label for=\"description_en\">English description</label><textarea id=\"description_en\" maxlength=\"220\"></textarea><label for=\"description_tr\">Turkish description (optional)</label><textarea id=\"description_tr\" maxlength=\"220\"></textarea><label>Brands in discovery order</label><div id=\"members\"></div><button id=\"add\" type=\"button\">Add brand</button><label><input id=\"confirm\" type=\"checkbox\" required>All selected brands have agreed to this route.</label><div class=\"row\"><button type=\"submit\" class=\"primary\" id=\"publish\">Publish route</button><button type=\"button\" id=\"new\">New route</button></div></form></main><h2>Existing routes</h2><p class=\"info\">Last seven UTC calendar days. Approximate network-deduplicated opens and outbound clicks, not unique people or sales.</p><div id=\"list\"></div></section><script>\nconst $=id=>document.getElementById(id);let brands=[],routes=[];\nconst fields=['slug','title_en','title_tr','description_en','description_tr'];\nconst el=(tag,text)=>{const e=document.createElement(tag);if(text!=null)e.textContent=text;return e};\nasync function api(path,method='GET',body){const r=await fetch('/api/admin/routes'+path,{method,headers:{Authorization:'Bearer '+$('key').value,'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});if(!r.ok)throw Error('Request failed ('+r.status+')');return r.status===204?null:r.json()}\nfunction member(id=''){const row=el('div');row.className='row';const select=el('select');select.required=true;select.setAttribute('aria-label','Select published brand');const blank=el('option','Select a brand');blank.value='';select.append(blank);for(const b of brands){const o=el('option',b.brand+' — '+(b.country||b.sector||b.website));o.value=b.id;select.append(o)}select.value=id;if(id&&!select.value){const o=el('option','No longer published — replace this brand');o.value='';o.selected=true;select.append(o)}const up=el('button','↑'),down=el('button','↓'),del=el('button','Remove');for(const b of [up,down,del])b.type='button';up.setAttribute('aria-label','Move brand up');down.setAttribute('aria-label','Move brand down');up.onclick=()=>{if(row.previousElementSibling)row.parentNode.insertBefore(row,row.previousElementSibling)};down.onclick=()=>{if(row.nextElementSibling)row.parentNode.insertBefore(row.nextElementSibling,row)};del.onclick=()=>{row.remove();toggle()};row.append(select,up,down,del);$('members').append(row);toggle()}\nfunction toggle(){$('add').disabled=$('members').children.length>=8;$('publish').disabled=brands.length<2}\nfunction edit(r){for(const f of fields)$(f).value=r?.[f]||'';$('members').replaceChildren();for(const id of r?.brand_ids||['',''])member(id);$('confirm').checked=false;toggle()}\nfunction render(){const list=$('list');list.replaceChildren();if(!routes.length)list.append(el('p','No routes yet.'));for(const r of routes){const card=el('article');card.append(el('strong',r.title_en),el('p',r.visible?'Published':r.active?'Hidden — member unavailable':'Inactive'),el('p','Opens: '+r.opens+' · Store clicks: '+r.clicks));const a=el('a','Open public route');a.href='https://onepixel.one/?route='+encodeURIComponent(r.slug)+'#pixelRoutes';if(r.visible)card.append(a);const bt=el('button','Edit');bt.type='button';bt.onclick=()=>{edit(r);$('form').scrollIntoView()};const off=el('button','Pause');off.type='button';off.disabled=!r.active;off.onclick=async()=>{try{await api('/'+encodeURIComponent(r.slug),'POST',{active:false});await load();$('status').textContent='Route paused.'}catch(e){$('status').textContent=e.message}};const row=el('div');row.className='row';row.append(bt,off);card.append(row);list.append(card)}}\nasync function load(){try{const d=await api('');brands=d.brands;routes=d.routes;$('workspace').hidden=false;edit(null);render();$('status').textContent=brands.length<2?'Waiting for at least two published brands.':'Loaded '+brands.length+' published brands.'}catch(e){$('workspace').hidden=true;$('status').textContent=e.message}}\n$('load').onclick=load;$('add').onclick=()=>member();$('new').onclick=()=>edit(null);\n$('form').onsubmit=async e=>{e.preventDefault();const data=Object.fromEntries(fields.slice(1).map(f=>[f,$(f).value.trim()]));data.brand_ids=[...$('members').querySelectorAll('select')].map(e=>e.value);data.confirmed=$('confirm').checked;if(data.brand_ids.length<2||data.brand_ids.length>8||new Set(data.brand_ids).size!==data.brand_ids.length||data.brand_ids.some(v=>!v)){$('status').textContent='Choose 2–8 different published brands.';return}$('publish').disabled=true;try{await api('/'+encodeURIComponent($('slug').value),'POST',data);await load();$('status').textContent='Route published.'}catch(e){$('status').textContent=e.message}finally{toggle()}};\n</script></body></html>\n"));
async function start(){
 if(!process.env.DATABASE_URL)throw new Error('DATABASE_URL required');
 const c=await pool.connect();
 try{
 await c.query('BEGIN');
 await c.query('SELECT pg_advisory_xact_lock(7192026)');
 await c.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY)');
 const r=await c.query("SELECT name FROM schema_migrations WHERE name='001_reservations'");
 if(!r.rowCount){
 await c.query(require('fs').readFileSync(require('path').join(__dirname,'db/001_reservations.sql'),'utf8'));
 await c.query("INSERT INTO schema_migrations(name) VALUES ('001_reservations')");
 }
 const m=await c.query("SELECT name FROM schema_migrations WHERE name='002_customers'");
 if(!m.rowCount){await c.query(require('fs').readFileSync(require('path').join(__dirname,'db/002_customers.sql'),'utf8'));await c.query("INSERT INTO schema_migrations(name) VALUES ('002_customers')");}
 await c.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS proposed_website text, ADD COLUMN IF NOT EXISTS proposed_artwork bytea, ADD COLUMN IF NOT EXISTS change_version integer NOT NULL DEFAULT 0');
 await c.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS artwork bytea, ADD COLUMN IF NOT EXISTS payment_reference text, ADD COLUMN IF NOT EXISTS paid_at timestamptz, ADD COLUMN IF NOT EXISTS country text, ADD COLUMN IF NOT EXISTS sector text, ADD COLUMN IF NOT EXISTS display_price text, ADD COLUMN IF NOT EXISTS business_address text, ADD COLUMN IF NOT EXISTS business_phone text, ADD COLUMN IF NOT EXISTS public_email text, ADD COLUMN IF NOT EXISTS whatsapp text');
  await c.query('ALTER TABLE orders ADD COLUMN IF NOT EXISTS published_at timestamptz, ADD COLUMN IF NOT EXISTS publication_ends_at timestamptz');
  await c.query('CREATE INDEX IF NOT EXISTS orders_publication_expiry ON orders(publication_ends_at) WHERE publication_ends_at IS NOT NULL');
 await c.query('CREATE UNIQUE INDEX IF NOT EXISTS orders_payment_reference_unique ON orders(payment_reference) WHERE payment_reference IS NOT NULL');
 await c.query('CREATE TABLE IF NOT EXISTS verification_requests(token_hash text PRIMARY KEY,email text NOT NULL,expires_at timestamptz NOT NULL)');
 await c.query("CREATE TABLE IF NOT EXISTS founding_brands(customer_id uuid PRIMARY KEY REFERENCES customers(id),number integer UNIQUE NOT NULL CHECK(number BETWEEN 1 AND 100),brand text NOT NULL,awarded_at timestamptz NOT NULL DEFAULT now())");
 await c.query("ALTER TABLE orders ADD COLUMN IF NOT EXISTS connections text[] NOT NULL DEFAULT '{}'::text[]");
  await c.query("CREATE TABLE IF NOT EXISTS brand_metrics(order_id uuid PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,views bigint NOT NULL DEFAULT 0,clicks bigint NOT NULL DEFAULT 0)");
 await c.query("CREATE TABLE IF NOT EXISTS founding_trial_applications(customer_id uuid PRIMARY KEY REFERENCES customers(id),brand text NOT NULL,website text NOT NULL,website_host text UNIQUE NOT NULL,status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),artwork bytea,version integer NOT NULL DEFAULT 0,order_id uuid UNIQUE REFERENCES orders(id),created_at timestamptz NOT NULL DEFAULT now())");
 const enai=await c.query("SELECT count(*)::int AS n FROM occupied_cells WHERE cell%100 BETWEEN 48 AND 51 AND cell/100 BETWEEN 48 AND 51 AND order_id IS NOT NULL");if(enai.rows[0].n)throw Error('ENAI area conflicts with existing orders');
 await c.query("DELETE FROM occupied_cells WHERE order_id IS NULL AND cell%100 BETWEEN 40 AND 59 AND cell/100 BETWEEN 40 AND 59 AND NOT (cell%100 BETWEEN 48 AND 51 AND cell/100 BETWEEN 48 AND 51)");
 await c.query("INSERT INTO occupied_cells(cell) SELECT y*100+x FROM generate_series(48,51) y CROSS JOIN generate_series(48,51) x ON CONFLICT(cell) DO NOTHING");
 await c.query("INSERT INTO schema_migrations(name) VALUES ('003_enai_center') ON CONFLICT DO NOTHING");
 await c.query('COMMIT');
 }catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
 await initGrowth().catch(e=>console.warn('Pixel growth migration deferred',e.code||'unknown'));
 await initRoutes().catch(e=>console.warn('Pixel routes migration deferred',e.code||'unknown'));
 const server=app.listen(process.env.PORT||3000,'0.0.0.0',async()=>{
  console.log('ONEPIXEL server ready');
  const expiryTimer=setInterval(()=>expireReservations().catch(()=>console.warn('Expiry sweep deferred')),60000);expiryTimer.unref();
 if(process.env.RUN_STARTUP_TESTS!=='true')return;
 const base='http://127.0.0.1:'+(process.env.PORT||3000);
 for(const [path,body,expected] of [['/api/register',{email:'invalid'},400],['/api/login',{email:'test@example.invalid',password:'invalid-test-password'},401]]){
 try{const response=await fetch(base+path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});console.log('ONEPIXEL_TEST',path,response.status,response.status===expected?'PASS':'FAIL')}catch{console.log('ONEPIXEL_TEST',path,'FAIL')}
 }
 try{const response=await fetch(base+'/customer');const html=await response.text();console.log('ONEPIXEL_TEST customer-ui',response.status,response.ok&&html.includes('id="artwork"')&&html.includes('id="profile"')?'PASS':'FAIL')}catch{console.log('ONEPIXEL_TEST customer-ui FAIL')}
 try{const response=await fetch(base+'/api/customer/reserve',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({brand:'TEST',website:'https://example.invalid',x:1,y:1,w:1,h:1})});console.log('ONEPIXEL_TEST reservation-auth',response.status,response.status===401?'PASS':'FAIL')}catch{console.log('ONEPIXEL_TEST reservation-auth FAIL')}
 for(const path of ['/api/customer','/api/admin/orders']){
 try{const response=await fetch(base+path);console.log('ONEPIXEL_TEST',path,response.status,response.status===401?'PASS':'FAIL')}catch{console.log('ONEPIXEL_TEST',path,'FAIL')}
 }
 for(const path of ['/health','/api/readiness','/api/self-test','/api/published','/showcase']){
 try{const response=await fetch('http://127.0.0.1:'+(process.env.PORT||3000)+path,{signal:AbortSignal.timeout(15000)});
 const result=path==='/health'||path==='/api/readiness'||path==='/api/self-test'?await response.json():null;
 console.log('ONEPIXEL_TEST',path,response.status,response.ok&&(!result||result.ok===true)?'PASS':'FAIL');
 }catch{console.log('ONEPIXEL_TEST',path,'FAIL')}
 }
 });
}
start().catch(e=>{console.error('Startup migration failed',e.code||'unknown');process.exit(1)});

