const express=require('express');
const {Pool}=require('pg');
const {rateLimit}=require('express-rate-limit');
const app=express();
app.disable('x-powered-by');
app.set('trust proxy',1);
app.use(express.json({limit:'16kb'}));
app.use('/api',rateLimit({windowMs:60000,limit:30}));
const pool=new Pool({connectionString:process.env.DATABASE_URL,max:5});
async function expireReservations(){
 const c=await pool.connect();
 try{
 await c.query('BEGIN');
 const r=await c.query("UPDATE orders SET status='expired' WHERE status='pending' AND expires_at<=now() RETURNING id");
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
 res.json({ok:r.rows[0].reserved===6&&m.rows[0].migrations===1,special_blocks:r.rows[0].reserved,mode:'staging'});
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
 if(process.env.ENABLE_ACCOUNTS!=='true')return res.status(503).json({error:'Accounts disabled'});
 const {email,password}=req.body||{};
 if(typeof email!=='string'||email.length>254||!/^\S+@\S+\.\S+$/.test(email)||typeof password!=='string'||password.length<12||password.length>128)return res.status(400).json({error:'Invalid credentials'});
 try{const salt=crypto.randomBytes(16).toString('hex');const hash=(await scrypt(password,salt,64)).toString('hex');
 await pool.query('INSERT INTO customers(email,password_hash) VALUES($1,$2) ON CONFLICT(email) DO NOTHING',[email.trim().toLowerCase(),salt+':'+hash]);
 res.status(202).json({message:'Email verification required'});
 }catch{res.status(503).json({error:'Unavailable'})}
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
 const o=await pool.query('SELECT id,brand,x,y,w,h,amount_usd,status,expires_at FROM orders WHERE customer_id=$1',[r.rows[0].id]);res.set('Cache-Control','no-store').json({email:r.rows[0].email,orders:o.rows});
 }catch{res.sendStatus(503)}
});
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
 await c.query('COMMIT');
 }catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
 app.listen(process.env.PORT||3000,'0.0.0.0');
}
start().catch(e=>{console.error('Startup migration failed',e.code||'unknown');process.exit(1)});
