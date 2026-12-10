const express=require('express');
const {Pool}=require('pg');
const {rateLimit}=require('express-rate-limit');
const app=express();
app.disable('x-powered-by');
app.set('trust proxy',1);
app.use(express.json({limit:'16kb'}));
app.use('/api',rateLimit({windowMs:60000,limit:30}));
const pool=new Pool({connectionString:process.env.DATABASE_URL,max:5});
app.get('/health',async(req,res)=>{try{await pool.query('SELECT 1');res.json({ok:true,mode:'staging'})}catch{res.status(503).json({ok:false})}});
app.get('/api/occupied',async(req,res)=>{try{const r=await pool.query('SELECT cell FROM occupied_cells ORDER BY cell');res.json(r.rows.map(x=>x.cell))}catch{res.status(503).json({error:'Unavailable'})}});
app.post('/api/reserve',async(req,res)=>{
 if(process.env.ENABLE_TEST_RESERVATIONS!=='true')return res.status(503).json({error:'Reservations disabled'});
 const {brand,email,website,x,y,w,h}=req.body||{};
 if(![x,y,w,h].every(Number.isInteger)||x<0||y<0||w<1||h<1||x+w>100||y+h>100||typeof brand!=='string'||!brand.trim()||brand.length>100||typeof email!=='string'||email.length>254||!/^\S+@\S+\.\S+$/.test(email)||typeof website!=='string'||website.length>500)return res.status(400).json({error:'Invalid input'});
 try{const u=new URL(website);if(!['https:','http:'].includes(u.protocol)||u.username||u.password)throw Error()}catch{return res.status(400).json({error:'Invalid URL'})}
 try{const r=await pool.query('SELECT reserve_space($1,$2,$3,$4,$5,$6,$7) AS id',[brand.trim(),email,website,x,y,w,h]);res.status(201).json({id:r.rows[0].id,amount_usd:w*h*100,status:'pending',test:true})}catch(e){res.status(e.code==='23505'?409:503).json({error:e.code==='23505'?'Space unavailable':'Reservation unavailable'})}
});
app.get('/api/readiness',async(req,res)=>{
 try{
 const r=await pool.query("SELECT count(*)::int AS reserved FROM occupied_cells WHERE order_id IS NULL");
 const m=await pool.query("SELECT count(*)::int AS migrations FROM schema_migrations WHERE name='001_reservations'");
 res.json({ok:r.rows[0].reserved===6&&m.rows[0].migrations===1,special_blocks:r.rows[0].reserved,mode:'staging'});
 }catch{res.status(503).json({ok:false})}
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
 await c.query('COMMIT');
 }catch(e){await c.query('ROLLBACK');throw e}finally{c.release()}
 app.listen(process.env.PORT||3000,'0.0.0.0');
}
start().catch(e=>{console.error('Startup migration failed',e.code||'unknown');process.exit(1)});
