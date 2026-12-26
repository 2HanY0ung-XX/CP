const express=require('express'),bcrypt=require('bcryptjs'),jwt=require('jsonwebtoken'),rateLimit=require('express-rate-limit');
const {Pool}=require('pg');
const env=process.env;
for(const k of ['DATABASE_URL','JWT_SECRET','AI_BASE_URL','AI_API_KEY','AI_MODEL']) if(!env[k]) throw new Error(`환경변수 ${k} 필요`);
const db=new Pool({connectionString:env.DATABASE_URL});
const q=(s,p)=>db.query(s,p).then(r=>r.rows);
const app=express();
app.set('trust proxy',1);
app.use((req,res,next)=>{res.set({'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Authorization,Content-Type','Access-Control-Allow-Methods':'GET,POST,PATCH,DELETE'});req.method==='OPTIONS'?res.sendStatus(204):next()});
app.use(express.json({limit:'1mb'}));
const fail=(res,code,error)=>res.status(code).json({error});
const limit=(max,ms)=>rateLimit({windowMs:ms,limit:max,keyGenerator:r=>String(r.uid||r.ip),message:{error:'요청이 너무 많습니다. 잠시 후 다시 시도하세요.'}});

for(const [url,file] of [['/','index.html'],['/app.js','app.js']]) app.get(url,(_,res)=>res.sendFile(file,{root:__dirname}));
app.get('/health',(_,res)=>res.json({ok:true}));
app.post('/auth/:mode',limit(20,9e5),async(req,res)=>{
  const email=String(req.body?.email||'').trim().toLowerCase(),pw=String(req.body?.password||'');
  if(!/^\S+@\S+\.\S+$/.test(email)||pw.length<8||pw.length>72) return fail(res,400,'올바른 이메일과 8~72자 비밀번호를 입력하세요.');
  let [u]=await q('SELECT * FROM users WHERE email=$1',[email]);
  if(req.params.mode==='register'){
    if(u) return fail(res,409,'이미 가입된 이메일입니다.');
    [u]=await q('INSERT INTO users(email,hash) VALUES($1,$2) RETURNING *',[email,await bcrypt.hash(pw,12)]);
  }else if(!u||!await bcrypt.compare(pw,u.hash)) return fail(res,401,'이메일 또는 비밀번호가 틀립니다.');
  res.json({token:jwt.sign({uid:u.id},env.JWT_SECRET,{expiresIn:'30d'}),email});
});
app.use((req,res,next)=>{try{req.uid=jwt.verify((req.headers.authorization||'').slice(7),env.JWT_SECRET).uid;next()}catch{fail(res,401,'다시 로그인하세요.')}});

const own=async(req,res)=>{const [c]=await q('SELECT * FROM conversations WHERE id=$1 AND user_id=$2',[Number(req.params.id||req.body.conversationId)||0,req.uid]);if(!c)fail(res,404,'대화가 없습니다.');return c};
app.get('/conversations',async(req,res)=>res.json(await q('SELECT id,title FROM conversations WHERE user_id=$1 ORDER BY updated DESC',[req.uid])));
app.get('/conversations/:id/messages',async(req,res)=>{const c=await own(req,res);if(c)res.json(await q('SELECT role,content FROM messages WHERE conv_id=$1 ORDER BY id',[c.id]))});
app.patch('/conversations/:id',async(req,res)=>{const c=await own(req,res),t=String(req.body.title||'').trim().slice(0,100);if(!c)return;if(t)await q('UPDATE conversations SET title=$1 WHERE id=$2',[t,c.id]);res.json({ok:true})});
app.delete('/conversations/:id',async(req,res)=>{const c=await own(req,res);if(c){await q('DELETE FROM conversations WHERE id=$1',[c.id]);res.json({ok:true})}});

const CODING='You are an expert programmer. Explain errors, give complete code in fenced blocks, and name each file when there are several.';
app.post('/chat',limit(20,6e4),async(req,res)=>{
  const {message,conversationId,regenerate,coding,system}=req.body;
  const text=String(message||'').slice(0,20000);
  if(!regenerate&&!text.trim()) return fail(res,400,'메시지를 입력하세요.');
  let c;
  if(conversationId){c=await own(req,res);if(!c)return}
  else if(regenerate) return fail(res,400,'대화가 없습니다.');
  else [c]=await q('INSERT INTO conversations(user_id,title) VALUES($1,$2) RETURNING *',[req.uid,text.slice(0,40)]);
  if(!regenerate) await q("INSERT INTO messages(conv_id,role,content) VALUES($1,'user',$2)",[c.id,text]);
  let history=await q('SELECT id,role,content FROM messages WHERE conv_id=$1 ORDER BY id DESC LIMIT 30',[c.id]);
  history.reverse();
  const old=regenerate&&history.at(-1)?.role==='assistant'?history.pop():null;
  const sys=[coding?CODING:'',String(system||'').slice(0,4000)].filter(Boolean).join('\n');
  const messages=[...(sys?[{role:'system',content:sys}]:[]),...history.map(({role,content})=>({role,content}))];
  const ctrl=new AbortController();res.on('close',()=>ctrl.abort());
  res.set({'Content-Type':'text/event-stream','Cache-Control':'no-cache'});
  const send=o=>res.write(`data: ${JSON.stringify(o)}\n\n`);
  send({conversationId:c.id});
  let answer='';
  const t0=Date.now();let first=0;
  const sec=t=>((t-t0)/1000).toFixed(1);
  try{
    const r=await fetch(`${env.AI_BASE_URL.replace(/\/$/,'')}/chat/completions`,{method:'POST',signal:ctrl.signal,headers:{Authorization:`Bearer ${env.AI_API_KEY}`,'Content-Type':'application/json'},body:JSON.stringify({model:env.AI_MODEL,messages,stream:true,reasoning_effort:'low'})});
    if(!r.ok) throw new Error(`AI API ${r.status}: ${(await r.text()).slice(0,300)}`);
    let buf='';const dec=new TextDecoder();
    for await(const chunk of r.body){
      buf+=dec.decode(chunk,{stream:true});const lines=buf.split('\n');buf=lines.pop();
      for(const l of lines){
        if(!l.startsWith('data:')||l.includes('[DONE]'))continue;
        const d=JSON.parse(l.slice(5)).choices?.[0]?.delta?.content;
        if(d){first||=Date.now();answer+=d;send({delta:d})}
      }
    }
    if(answer) send({delta:`\n\n*첫 글자 ${sec(first)}초, 전체 ${sec(Date.now())}초*`});
  }catch(e){console.error(e);send({error:'AI 응답에 실패했습니다.'})}
  if(answer){
    if(old) await q('DELETE FROM messages WHERE id=$1',[old.id]);
    await q("INSERT INTO messages(conv_id,role,content) VALUES($1,'assistant',$2)",[c.id,answer]);
    await q('UPDATE conversations SET updated=now() WHERE id=$1',[c.id]);
  }
  res.end();
});

app.get('/images',async(req,res)=>res.json(await q('SELECT id,prompt,url FROM images WHERE user_id=$1 ORDER BY id DESC LIMIT 20',[req.uid])));
app.post('/images',limit(5,6e4),async(req,res)=>{
  const prompt=String(req.body.prompt||'').trim().slice(0,4000),size=req.body.size;
  if(!prompt||!['1024x1024','1536x1024','1024x1536'].includes(size)) return fail(res,400,'설명과 크기를 확인하세요.');
  if(!env.IMAGE_API_URL) return fail(res,503,'이미지 API가 설정되지 않았습니다.');
  const r=await fetch(env.IMAGE_API_URL,{method:'POST',signal:AbortSignal.timeout(180000),headers:{Authorization:`Bearer ${env.IMAGE_API_KEY}`,'Content-Type':'application/json'},body:JSON.stringify({prompt,size,n:1,...(env.IMAGE_MODEL&&{model:env.IMAGE_MODEL})})});
  if(!r.ok){console.error(await r.text());return fail(res,502,'이미지 생성에 실패했습니다.')}
  const d=(await r.json()).data?.[0],url=d?.url||(d?.b64_json&&`data:image/png;base64,${d.b64_json}`);
  if(!url) return fail(res,502,'이미지 응답이 비어 있습니다.');
  const [row]=await q('INSERT INTO images(user_id,prompt,url) VALUES($1,$2,$3) RETURNING id,prompt,url',[req.uid,prompt,url]);
  res.json(row);
});
app.use((e,req,res,next)=>{console.error(e);res.headersSent?res.end():fail(res,500,'서버 오류')});

db.query(`CREATE TABLE IF NOT EXISTS users(id SERIAL PRIMARY KEY,email TEXT UNIQUE NOT NULL,hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS conversations(id SERIAL PRIMARY KEY,user_id INT REFERENCES users ON DELETE CASCADE,title TEXT,updated TIMESTAMPTZ DEFAULT now());
CREATE TABLE IF NOT EXISTS messages(id SERIAL PRIMARY KEY,conv_id INT REFERENCES conversations ON DELETE CASCADE,role TEXT,content TEXT);
CREATE TABLE IF NOT EXISTS images(id SERIAL PRIMARY KEY,user_id INT REFERENCES users ON DELETE CASCADE,prompt TEXT,url TEXT);`)
.then(()=>app.listen(env.PORT||3000,()=>console.log('CAMPUS AI ready'))).catch(e=>{console.error(e);process.exit(1)});
