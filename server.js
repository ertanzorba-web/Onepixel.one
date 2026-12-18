const express=require('express');
const {Pool}=require('pg');
const {rateLimit}=require('express-rate-limit');
const app=express();
app.disable('x-powered-by');
app.use((req,res,next)=>{res.set({'X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Referrer-Policy':'no-referrer'});next()});
app.use((req,res,next)=>{const origin=req.get('Origin');if(req.method==='GET'&&['/api/published','/api/occupied'].includes(req.path)&&['https://onepixel.one','https://www.onepixel.one','https://onepixel-one.onrender.com'].includes(origin)){res.set('Access-Control-Allow-Origin',origin);res.vary('Origin')}next()});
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
 const o=await pool.query('SELECT id,brand,x,y,w,h,amount_usd,status,expires_at,published_at,publication_ends_at,COALESCE((SELECT views FROM brand_metrics m WHERE m.order_id=orders.id),0) AS views,COALESCE((SELECT clicks FROM brand_metrics m WHERE m.order_id=orders.id),0) AS clicks FROM orders WHERE customer_id=$1',[r.rows[0].id]);const f=await pool.query('SELECT number,brand,awarded_at FROM founding_brands WHERE customer_id=$1',[r.rows[0].id]);res.set('Cache-Control','no-store').json({email:r.rows[0].email,orders:o.rows,founding:f.rows[0]||null});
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
 try{await expireReservations();const r=await pool.query('SELECT id,brand,email,website,amount_usd,status,expires_at,published_at,publication_ends_at,artwork IS NOT NULL AS has_artwork FROM orders ORDER BY created_at DESC LIMIT 200');res.json(r.rows)}catch{res.sendStatus(503)}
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
app.get('/admin',(req,res)=>{res.set('Cache-Control','no-store');res.sendFile(require('path').join(__dirname,'admin.html'))});
app.get('/api/published',async(req,res)=>{
 try{const r=await pool.query("SELECT id,brand,website,x,y,w,h,country,sector,display_price,business_address,business_phone,public_email,whatsapp,(SELECT number FROM founding_brands f WHERE f.customer_id=orders.customer_id) AS founding_number FROM orders WHERE status='published' AND (publication_ends_at IS NULL OR publication_ends_at>now()) AND artwork IS NOT NULL ORDER BY created_at");res.set('Cache-Control','public,max-age=30').json(r.rows)}catch{res.sendStatus(503)}
});
const passportEscape=v=>String(v??'').replace(/[&<>"']/g,x=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[x]));
const passportId=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
app.get('/brand/:id',async(req,res)=>{if(!passportId.test(req.params.id))return res.sendStatus(404);try{const r=await pool.query("SELECT id,brand,website,country,sector,w,h,created_at,(SELECT number FROM founding_brands f WHERE f.customer_id=orders.customer_id) AS founding_number FROM orders WHERE id=$1 AND status='published' AND (publication_ends_at IS NULL OR publication_ends_at>now())",[req.params.id]);if(!r.rowCount)return res.sendStatus(404);const o=r.rows[0],e=passportEscape,tr=req.query.lang==='tr',url=new URL(o.website);if(!['http:','https:'].includes(url.protocol)||url.username||url.password)return res.sendStatus(404);await pool.query("INSERT INTO brand_metrics(order_id,views) VALUES($1,1) ON CONFLICT(order_id) DO UPDATE SET views=brand_metrics.views+1",[o.id]);res.set('Cache-Control','no-store').type('html').send('<!doctype html><html lang="'+(tr?'tr':'en')+'"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>'+e(o.brand)+' | ONEPIXEL</title><style>body{font:16px system-ui;color:#111;margin:24px}main{max-width:600px;margin:auto;border:1px solid #ddd;border-radius:16px;padding:24px}img{max-width:100%;max-height:200px;object-fit:contain}a{color:#0079ef}h1{font-weight:400}</style><main><a href="https://onepixel.one" style="font-weight:700;color:#080808;text-decoration:none;letter-spacing:-.6px">ONE<span style="color:#0079ef">PIXEL.</span></a><p>'+(tr?'GLOBAL MARKA PASAPORTU':'GLOBAL BRAND PASSPORT')+'</p><img src="/api/published/'+o.id+'/image" alt=""><h1>'+e(o.brand)+'</h1><p>'+e(o.country)+' · '+e(o.sector)+'</p><p>'+Number(o.w)*Number(o.h)*100+' pixels</p><p>'+(tr?'Kayıt tarihi: ':'Member since: ')+e(new Date(o.created_at).toISOString().slice(0,10))+'</p>'+(o.founding_number?'<p><a href="/founding/'+o.founding_number+'">FOUNDING BRAND #'+String(o.founding_number).padStart(3,'0')+'</a></p>':'')+'<p><a rel="nofollow sponsored" href="/brand/'+o.id+'/visit">'+(tr?'Mağazayı ziyaret et':'Visit store')+'</a></p><p><a href="?lang='+(tr?'en':'tr')+'">'+(tr?'EN':'TR')+'</a></p><p>'+(tr?'Markanı paylaş':'Share your brand')+'</p><p>'+[['LinkedIn','https://www.linkedin.com/sharing/share-offsite/?url='],['X','https://twitter.com/intent/tweet?url='],['WhatsApp','https://wa.me/?text=']].map(([name,base])=>'<a target="_blank" rel="noopener noreferrer" href="'+base+encodeURIComponent('https://onepixel-sales-api-test.onrender.com/brand/'+o.id+'?lang='+(tr?'tr':'en'))+'">'+name+'</a>').join(' · ')+'</p></main></html>')}catch{res.sendStatus(503)}});
app.get('/brand/:id/visit',async(req,res)=>{if(!passportId.test(req.params.id))return res.sendStatus(404);try{const r=await pool.query("SELECT website FROM orders WHERE id=$1 AND status='published' AND (publication_ends_at IS NULL OR publication_ends_at>now())",[req.params.id]);if(!r.rowCount)return res.sendStatus(404);const u=new URL(r.rows[0].website);if(!['http:','https:'].includes(u.protocol)||u.username||u.password)return res.sendStatus(404);await pool.query("INSERT INTO brand_metrics(order_id,clicks) VALUES($1,1) ON CONFLICT(order_id) DO UPDATE SET clicks=brand_metrics.clicks+1",[req.params.id]);res.set('Cache-Control','no-store').redirect(302,u.href)}catch{res.sendStatus(503)}});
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
app.get('/customer',(req,res)=>{res.set('Cache-Control','no-store').type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>ONEPIXEL. — Customer account</title><meta name="robots" content="noindex,nofollow"><link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Inter+Tight:wght@300;400;500;600;700&display=swap" rel="stylesheet"><style>body{font:16px 'Inter Tight',system-ui;max-width:680px;margin:30px auto;padding:16px;color:#101827}input,button{font:inherit;padding:10px;margin:5px 0;max-width:100%;box-sizing:border-box}input{width:100%}button{background:#0079ef;color:white;border:0;border-radius:8px}section{border:1px solid #ddd;padding:16px;margin:12px 0;border-radius:12px}h1{font-weight:300}h2,h3,b,strong{font-weight:600}button{font-weight:500}input,select,textarea{font-family:inherit}label{display:block;margin:10px 0}button{cursor:pointer}[hidden]{display:none!important}button:focus-visible,input:focus-visible{outline:2px solid #0079ef;outline-offset:2px}pre{overflow-wrap:anywhere}#status{position:sticky;bottom:0;background:white;padding:10px;color:#183b63}</style><h1 style="font-size:28px;font-weight:700;letter-spacing:-1px;color:#080808">ONE<span style="color:#0079ef">PIXEL.</span></h1><p>Customer account — launch preview. No payments.</p><a href="https://onepixel.one">Home</a> · <a href="/showcase">Business directory</a><p id="selectedSummary" hidden style="padding:14px;border:1px solid #d9e3ef;border-radius:10px;background:#f7faff"></p><section><form id="register"><h2>Create an account</h2><label>Email<input name="email" type="email" required></label><button>Request verification email</button></form><form id="login"><h2>Already have an account?</h2><label>Email<input name="email" type="email" required></label><label>Password<input name="password" type="password" required maxlength="128"></label><button>Sign in</button></form><button id="logout" hidden>Sign out</button></section><section id="customerArea" hidden><h2>Your test reservations</h2><p id="founding"></p><section><h2>Payment status</h2><p>Launch preview — no payment is accepted. Reservations do not create an advertising contract.</p><div id="paymentPreview"></div></section><div id="profiles"></div><form id="reserve"><label>Brand<input name="brand" required maxlength="100"></label><label>Website<input name="website" type="url" required></label><label>Column (0–99)<input name="x" type="number" min="0" max="99" required></label><label>Row (0–99)<input name="y" type="number" min="0" max="99" required></label><label>Width in blocks<input name="w" type="number" min="1" max="100" value="1" required></label><label>Height in blocks<input name="h" type="number" min="1" max="100" value="1" required></label><button>Reserve test space</button></form><h2>Advertisement details</h2><form id="profile"><label>Reservation ID<input name="id" required></label><label>Country code<input name="country" pattern="[A-Z]{2}" placeholder="US" required></label><label>Sector<select name="sector"><option>Retail</option><option>Technology</option><option>Manufacturing</option><option>Services</option><option>Other</option></select></label><label>Price<input name="price" maxlength="80"></label><label>Business address<input name="address" maxlength="250"></label><label>Business phone<input name="phone" maxlength="40"></label><label>Public email<input name="public_email" type="email"></label><label>WhatsApp<input name="whatsapp" maxlength="16"></label><label><input type="checkbox" required style="width:auto"> I agree that these business details will be public if published.</label><button>Save business details</button></form><form id="artwork"><label>Reservation ID<input name="id" required></label><label>PNG artwork (max 512 KB, matching aspect ratio)<input name="file" type="file" accept="image/png" required></label><button>Upload artwork</button><p>Artwork preview (not published)</p><canvas id="artPreview" width="300" height="300" style="max-width:100%;border:1px solid #ddd"></canvas></form><form id="change"><h2>Request advertisement change</h2><label>Published order ID<input name="id" required></label><label>New website (optional)<input name="website" type="url"></label><label>New PNG (optional)<input name="file" type="file" accept="image/png"></label><button>Submit for approval</button></form><button id="refresh">Refresh reservations</button><pre id="orders" style="white-space:pre-wrap"></pre></section><p id="status" role="status"></p><script>const q=id=>document.getElementById(id);async function api(path,body){const r=await fetch(path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});if(!r.ok)throw Error('Request failed ('+r.status+')');return r.status===204?{}:r.json()}async function refresh(){try{const r=await api('/api/customer');q('customerArea').hidden=false;q('logout').hidden=false;q('register').hidden=true;q('login').hidden=true;q('founding').replaceChildren();if(r.founding){const a=document.createElement('a');a.href='/founding/'+r.founding.number;a.textContent='Founding Brand '+String(r.founding.number).padStart(3,'0')+' / 100 — Certificate';q('founding').append(a)}q('profiles').replaceChildren();for(const o of r.orders.filter(o=>o.status==='published')){const p=document.createElement('p'),a=document.createElement('a');a.href='/brand/'+o.id;a.textContent=o.brand+' — Global Brand Passport';p.append(a,document.createTextNode(' | Views: '+o.views+' | Store clicks: '+o.clicks));if(o.publication_ends_at){const tr=new URLSearchParams(location.search).get('lang')==='tr',date=new Date(o.publication_ends_at).toLocaleDateString(tr?'tr-TR':'en-US');const end=document.createElement('p');end.textContent=(tr?'Yayın bitişi: ':'Publication ends: ')+date;const renew=document.createElement('a');renew.href='mailto:info@onepixel.one?subject='+encodeURIComponent('ONEPIXEL renewal request');renew.textContent=tr?'Yenileme hakkında bilgi al':'Ask about renewal';p.append(end,renew)}q('profiles').append(p)}q('paymentPreview').replaceChildren();const pending=r.orders.filter(o=>o.status==='pending');if(pending.length){for(const f of ['profile','artwork'])if(!q(f).elements.id.value)q(f).elements.id.value=pending[pending.length-1].id;}for(const o of pending){const p=document.createElement('p');p.textContent='Order: '+o.id+' | USD '+o.amount_usd;q('paymentPreview').append(p)}q('orders').textContent=r.orders.map(o=>o.brand+' | USD '+o.amount_usd+' | '+o.status+' | '+o.id).join('\\n')||'No reservations'}catch{q('customerArea').hidden=true;q('logout').hidden=true;q('register').hidden=false;q('login').hidden=false;q('paymentPreview').replaceChildren();q('orders').textContent='Sign in to see reservations'}}const selection=new URLSearchParams(location.search);for(const k of ['x','y','w','h']){const v=selection.get(k);if(v!==null&&/^\\d+$/.test(v))q('reserve').elements[k].value=v} const box=['x','y','w','h'].map(k=>selection.has(k)?Number(selection.get(k)):NaN);if(box.every(Number.isInteger)&&box[0]>=0&&box[1]>=0&&box[2]>0&&box[3]>0&&box[0]+box[2]<=100&&box[1]+box[3]<=100){const tr=selection.get('lang')==='tr',count=box[2]*box[3]*100;q('selectedSummary').hidden=false;q('selectedSummary').textContent=(tr?'Seçtiğiniz alan: ':'Selected space: ')+count+(tr?' piksel · Yıllık ':' pixels · Annual ')+count+' USD'+(tr?' · Lansman önizlemesi':' · Launch preview')}for(const id of ['register','login','reserve'])q(id).onsubmit=async e=>{e.preventDefault();const data=Object.fromEntries(new FormData(e.target));if(id==='reserve')for(const k of ['x','y','w','h'])data[k]=Number(data[k]);try{await api('/api/'+(id==='reserve'?'customer/reserve':id),data);q('status').textContent=id==='register'?'Check your email.':'Success';refresh()}catch(e){q('status').textContent=e.message}};q('logout').onclick=async()=>{try{await api('/api/logout',{});for(const f of ['profile','artwork','change'])q(f).reset();q('profiles').replaceChildren();q('founding').replaceChildren();refresh()}catch(e){q('status').textContent=e.message}};q('profile').onsubmit=async e=>{e.preventDefault();const data=Object.fromEntries(new FormData(e.target));const id=data.id;delete data.id;try{await api('/api/customer/orders/'+encodeURIComponent(id)+'/profile',data);q('status').textContent='Business details saved'}catch(e){q('status').textContent=e.message}};q('artwork').onsubmit=async e=>{e.preventDefault();const data=new FormData(e.target),file=data.get('file');try{if(file.size>524288)throw Error('File too large');const r=await fetch('/api/customer/orders/'+encodeURIComponent(data.get('id'))+'/artwork',{method:'POST',headers:{'Content-Type':'image/png'},body:file});if(!r.ok)throw Error('Upload failed ('+r.status+')');q('status').textContent='Artwork uploaded'}catch(e){q('status').textContent=e.message}};q('artwork').elements.file.addEventListener('change',async()=>{const f=q('artwork').elements.file.files[0],c=q('artPreview'),ctx=c.getContext('2d');ctx.clearRect(0,0,300,300);if(!f||f.type!=='image/png'||f.size>524288)return;try{const b=await createImageBitmap(f);const k=Math.min(300/b.width,300/b.height);ctx.drawImage(b,0,0,b.width*k,b.height*k);b.close()}catch{q('status').textContent='Invalid PNG'}});q('change').onsubmit=async e=>{e.preventDefault();const d=new FormData(e.target),p='/api/customer/orders/'+encodeURIComponent(d.get('id'))+'/change',f=d.get('file');try{if(!d.get('website')&&!f.size)throw Error('Choose a change');if(f.size){const r=await fetch(p,{method:'POST',headers:{'Content-Type':'image/png'},body:f});if(!r.ok)throw Error('Upload failed ('+r.status+')')}if(d.get('website'))await api(p,{website:d.get('website')});q('status').textContent='Submitted for administrator approval'}catch(e){q('status').textContent=e.message}};q('refresh').onclick=refresh;refresh();</script><script>(()=>{const d={"Customer account — launch preview. No payments.":"Müşteri hesabı — lansman önizlemesi. Ödeme alınmaz.","Create an account":"Yeni hesap oluştur","Already have an account?":"Mevcut hesabınıza giriş yapın","Payment status":"Ödeme durumu","Launch preview — no payment is accepted. Reservations do not create an advertising contract.":"Lansman önizlemesi — ödeme alınmaz. Rezervasyonlar reklam sözleşmesi oluşturmaz.","Artwork preview (not published)":"Görsel önizlemesi (yayınlanmadı)","Request advertisement change":"Reklam değişikliği talep et","Published order ID":"Yayındaki reklam numarası","New website (optional)":"Yeni web sitesi (isteğe bağlı)","New PNG (optional)":"Yeni PNG (isteğe bağlı)","Submit for approval":"Onaya gönder","Submitted for administrator approval":"Yönetici onayına gönderildi","Invalid PNG":"Geçersiz PNG","Choose a change":"Bir değişiklik seçin","Home":"Ana sayfa","Business directory":"Firma vitrini","Email":"E-posta","Request verification email":"Doğrulama e-postası iste","Password":"Şifre","Sign in":"Giriş yap","Sign out":"Çıkış yap","Your test reservations":"Test rezervasyonlarınız","Brand":"Marka","Website":"Web sitesi","Column (0–99)":"Sütun (0–99)","Row (0–99)":"Satır (0–99)","Width in blocks":"Blok genişliği","Height in blocks":"Blok yüksekliği","Reserve test space":"Test alanı ayır","Advertisement details":"Reklam bilgileri","Reservation ID":"Rezervasyon numarası","Country code":"Ülke kodu","Sector":"Sektör","Retail":"Perakende","Technology":"Teknoloji","Manufacturing":"Üretim","Services":"Hizmetler","Other":"Diğer","Price":"Fiyat","Business address":"Firma adresi","Business phone":"Firma telefonu","Public email":"Herkese açık e-posta","I agree that these business details will be public if published.":"Yayınlandığında bu firma bilgilerinin herkese açık olmasını kabul ediyorum.","Save business details":"Firma bilgilerini kaydet","PNG artwork (max 512 KB, matching aspect ratio)":"PNG reklam görseli (en fazla 512 KB, uygun en-boy oranı)","Upload artwork":"Görsel yükle","Refresh reservations":"Rezervasyonları yenile","No reservations":"Rezervasyon yok","Sign in to see reservations":"Rezervasyonları görmek için giriş yapın","Check your email.":"E-postanızı kontrol edin.","Success":"Başarılı","Business details saved":"Firma bilgileri kaydedildi","File too large":"Dosya çok büyük","Artwork uploaded":"Görsel yüklendi","Request failed (":"İşlem başarısız (","Upload failed (":"Yükleme başarısız (","The World's Digital Storefront.":"Dünyanın dijital vitrini.","One Page. One World. One Million Pixels.":"Tek sayfa. Tek dünya. Bir milyon piksel.","Search brands or country code":"Marka veya ülke kodu ara","All platforms":"Tüm platformlar","Independent":"Bağımsız","All sectors":"Tüm sektörler","Business details":"Firma bilgileri","Address":"Adres","Phone":"Telefon","Visit store":"Mağazayı ziyaret et"," published brands":" yayınlanan marka","Showcase temporarily unavailable":"Vitrin geçici olarak kullanılamıyor","pending":"Beklemede","paid":"Ödendi","published":"Yayında","expired":"Süresi doldu","cancelled":"İptal edildi"},tr=new URLSearchParams(location.search).get('lang')==='tr';document.documentElement.lang=tr?'tr':'en';const b=document.createElement('button');b.textContent=tr?'EN':'TR';b.onclick=()=>{const u=new URL(location.href);u.searchParams.set('lang',tr?'en':'tr');location.href=u.href};document.body.prepend(b);if(!tr)return;function translate(root){const w=document.createTreeWalker(root,NodeFilter.SHOW_TEXT);let n;while(n=w.nextNode()){if(['SCRIPT','STYLE'].includes(n.parentElement.tagName))continue;const t=n.nodeValue.trim();if(d[t])n.nodeValue=n.nodeValue.replace(t,d[t]);else if(t.includes(' | USD ')){n.nodeValue=n.nodeValue.split(' | ').map(v=>d[v]||v).join(' | ')}else{for(const k of ['Request failed (','Upload failed (','Price:','Address:','Phone:','Email:']){if(t.startsWith(k)){const base=k.endsWith(':')?k.slice(0,-1):k;n.nodeValue=n.nodeValue.replace(k,(d[base]||base)+(k.endsWith(':')?':':''));break}}if(t.endsWith(' published brands'))n.nodeValue=n.nodeValue.replace(' published brands',d[' published brands']);}} }for(const o of document.querySelectorAll('option')){o.value=o.value}for(const e of document.querySelectorAll('[placeholder]'))if(d[e.placeholder])e.placeholder=d[e.placeholder];for(const a of document.querySelectorAll('a[href="/showcase"],a[href="https://onepixel.one"]'))a.href+=(a.href.includes('?')?'&':'?')+'lang=tr';translate(document.body);new MutationObserver(ms=>{for(const m of ms)for(const n of m.addedNodes){if(n.nodeType===3){const t=n.nodeValue.trim();if(d[t])n.nodeValue=n.nodeValue.replace(t,d[t]);else if(t.includes(' | USD ')){n.nodeValue=n.nodeValue.split(' | ').map(v=>d[v]||v).join(' | ')}else{for(const k of ['Request failed (','Upload failed (','Price:','Address:','Phone:','Email:']){if(t.startsWith(k)){const base=k.endsWith(':')?k.slice(0,-1):k;n.nodeValue=n.nodeValue.replace(k,(d[base]||base)+(k.endsWith(':')?':':''));break}}if(t.endsWith(' published brands'))n.nodeValue=n.nodeValue.replace(' published brands',d[' published brands']);}}else if(n.nodeType===1)translate(n)}}).observe(document.body,{childList:true,subtree:true});})();</script></html>`)});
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
 await c.query("CREATE TABLE IF NOT EXISTS brand_metrics(order_id uuid PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,views bigint NOT NULL DEFAULT 0,clicks bigint NOT NULL DEFAULT 0)");
 const enai=await c.query("SELECT count(*)::int AS n FROM occupied_cells WHERE cell%100 BETWEEN 48 AND 51 AND cell/100 BETWEEN 48 AND 51 AND order_id IS NOT NULL");if(enai.rows[0].n)throw Error('ENAI area conflicts with existing orders');
 await c.query("DELETE FROM occupied_cells WHERE order_id IS NULL AND cell%100 BETWEEN 40 AND 59 AND cell/100 BETWEEN 40 AND 59 AND NOT (cell%100 BETWEEN 48 AND 51 AND cell/100 BETWEEN 48 AND 51)");
 await c.query("INSERT INTO occupied_cells(cell) SELECT y*100+x FROM generate_series(48,51) y CROSS JOIN generate_series(48,51) x ON CONFLICT(cell) DO NOTHING");
 await c.query("INSERT INTO schema_migrations(name) VALUES ('003_enai_center') ON CONFLICT DO NOTHING");
 await c.query('COMMIT');
 }catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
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

