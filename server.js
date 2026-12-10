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
app.listen(process.env.PORT||3000,'0.0.0.0');
