const $=id=>document.getElementById(id),store=localStorage;
let conv=null,busy=false;
store.server=location.origin;
const el=(tag,props={},...kids)=>{const e=Object.assign(document.createElement(tag),props);e.append(...kids);return e};
async function api(path,method='GET',body){
  let r;try{r=await fetch(store.server+path,{method,headers:{Authorization:'Bearer '+store.token,'Content-Type':'application/json'},body:body&&JSON.stringify(body)})}
  catch{throw new Error('서버에 연결할 수 없습니다. 네트워크와 주소를 확인하세요.')}
  if(!r.ok){const e=await r.json().catch(()=>({}));if(r.status===401&&!path.startsWith('/auth'))logout();throw new Error(e.error||'오류 '+r.status)}
  return r;
}
const json=async(...a)=>(await api(...a)).json();
const copy=(text,label)=>{const b=el('button',{textContent:label});b.onclick=()=>navigator.clipboard.writeText(text);return b};
const download=(href,name)=>el('a',{href,download:name}).click();
function render(box,role,text){
  box.className=role;
  if(role==='user'){box.replaceChildren(el('p',{textContent:text}));return}
  box.innerHTML=DOMPurify.sanitize(marked.parse(text),{FORBID_TAGS:['style','form']});
  box.querySelectorAll('pre').forEach(p=>{const code=p.textContent,ext=p.querySelector('code')?.className.replace('language-','')||'txt';
    const save=el('button',{textContent:'파일 저장'});save.onclick=()=>download(URL.createObjectURL(new Blob([code])),'code.'+ext.replace(/\W/g,''));
    p.after(copy(code,'코드 복사'),save)});
  box.append(el('div',{},copy(text,'답변 복사')));
}
const add=(role,text)=>{const b=el('div');render(b,role,text);$('log').append(b);return b};
function picture(i){const b=el('button',{textContent:'이미지 저장'});b.onclick=()=>i.url.startsWith('data:')?download(i.url,`campus-${i.id}.png`):window.open(i.url);
  $('log').append(el('div',{},el('p',{textContent:i.prompt}),el('img',{src:i.url,alt:i.prompt}),b))}
async function refresh(){
  $('list').replaceChildren(...(await json('/conversations')).map(c=>{
    const t=el('button',{className:'t',textContent:c.title});t.onclick=()=>run(()=>open(c.id));
    const r=el('button',{textContent:'✎',title:'이름 변경'});r.onclick=()=>{const i=el('input',{value:c.title});t.replaceWith(i);i.focus();
      i.onchange=()=>run(async()=>{await api('/conversations/'+c.id,'PATCH',{title:i.value});await refresh()});i.onblur=()=>run(refresh)};
    const d=el('button',{textContent:'✕',title:'삭제'});d.onclick=()=>confirm('이 대화를 삭제할까요?')&&run(async()=>{await api('/conversations/'+c.id,'DELETE');if(conv===c.id)fresh();await refresh()});
    return el('div',{className:'conv'},t,r,d)}));
}
const fresh=()=>{conv=null;$('log').replaceChildren()};
async function open(id){const m=await json(`/conversations/${id}/messages`);fresh();conv=id;m.forEach(x=>add(x.role,x.content))}
async function run(fn){if(busy)return;busy=true;$('note').textContent='';try{await fn()}catch(e){$('note').textContent=e.message}finally{busy=false}}
async function chat(regenerate){
  const message=$('text').value.trim();if(regenerate?!conv:!message)return;
  let box=regenerate?$('log').lastElementChild:null;
  if(!regenerate){add('user',message);$('text').value=''}
  if(!box||box.className!=='assistant')box=add('assistant','');
  render(box,'assistant','답변 작성 중…');
  const r=await api('/chat','POST',{message,regenerate,conversationId:conv,coding:$('mode').value==='code',system:$('system').value});
  const reader=r.body.pipeThrough(new TextDecoderStream()).getReader();let buf='',answer='';
  for(;;){const {value,done}=await reader.read();if(done)break;buf+=value;const parts=buf.split('\n\n');buf=parts.pop();
    for(const p of parts){const d=JSON.parse(p.slice(6));if(d.conversationId)conv=d.conversationId;if(d.error)$('note').textContent=d.error;
      if(d.delta){answer+=d.delta;render(box,'assistant',answer);$('log').scrollTop=$('log').scrollHeight}}}
  if(!answer)box.remove();await refresh();
}
async function send(){
  if($('mode').value!=='image')return chat(false);
  const prompt=$('text').value.trim();if(!prompt)return;
  $('note').textContent='이미지 생성 중…';
  picture(await json('/images','POST',{prompt,size:$('size').value}));$('text').value='';$('note').textContent='';
}
function show(){const on=!!store.token;$('auth').hidden=on;$('app').hidden=!on;$('server').value=store.server||'';$('me').textContent=store.email||'';$('system').value=store.system||'';if(on)run(refresh)}
function logout(){store.removeItem('token');fresh();$('list').replaceChildren();show()}
for(const mode of ['login','register'])$(mode).onclick=async()=>{
  const server=$('server').value.trim().replace(/\/$/,'');
  if(!/^(https:\/\/|http:\/\/localhost)/.test(server))return $('authNote').textContent='https 서버 주소를 입력하세요.';
  store.server=server;$('authNote').textContent='연결 중… 서버가 깨어나는 데 시간이 걸릴 수 있습니다.';
  try{const d=await json('/auth/'+mode,'POST',{email:$('email').value,password:$('pw').value});store.token=d.token;store.email=d.email;$('pw').value=$('authNote').textContent='';show()}
  catch(e){$('authNote').textContent=e.message}
};
$('send').onclick=()=>run(send);
$('regen').onclick=()=>run(()=>chat(true));
$('new').onclick=()=>busy||fresh();
$('logout').onclick=()=>busy||logout();
$('gallery').onclick=()=>run(async()=>{const l=await json('/images');fresh();l.forEach(picture)});
$('mode').onchange=()=>{const img=$('mode').value==='image';$('size').hidden=!img;$('system').hidden=$('regen').hidden=img};
$('system').onchange=()=>store.system=$('system').value;
$('text').onkeydown=e=>{if(e.key==='Enter'&&!e.shiftKey&&!e.isComposing){e.preventDefault();run(send)}};
show();
