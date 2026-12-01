const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 8000);
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = path.join(__dirname, 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin';
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

function defaultConfig(){return {enabled:true,endpoint:'https://api.openai.com/v1/chat/completions',model:'gpt-5.6',apiKey:''};}
function readConfig(){try{return {...defaultConfig(),...JSON.parse(fs.readFileSync(CONFIG_FILE,'utf8'))}}catch{return defaultConfig()}}
function writeConfig(c){fs.writeFileSync(CONFIG_FILE,JSON.stringify(c,null,2));}
if(!fs.existsSync(CONFIG_FILE)) writeConfig(defaultConfig());
const sessions = new Set();

function send(res,status,data,headers={}){const body=typeof data==='string'?data:JSON.stringify(data);res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',...headers});res.end(body)}
function serveFile(res,filePath){fs.readFile(filePath,(err,data)=>{if(err){send(res,404,{error:'Not found'});return}const ext=path.extname(filePath);const type=ext==='.html'?'text/html; charset=utf-8':ext==='.js'?'text/javascript; charset=utf-8':'text/plain; charset=utf-8';res.writeHead(200,{'Content-Type':type});res.end(data)})}
async function body(req){let chunks=[];for await(const c of req)chunks.push(c);const raw=Buffer.concat(chunks).toString('utf8');return raw?JSON.parse(raw):{}}
function adminOk(req){const a=req.headers.authorization||'';return a.startsWith('Bearer ')&&sessions.has(a.slice(7));}
function stripCodeFence(s){return String(s).replace(/^```json\s*/i,'').replace(/\s*```$/,'').trim()}
function contentText(data){return data?.choices?.[0]?.message?.content??data?.output_text??''}

async function callProvider(messages){
  const c=readConfig();
  if(!c.enabled||!c.apiKey) return null;
  const r=await fetch(c.endpoint,{method:'POST',headers:{'Content-Type':'application/json','Authorization':'Bearer '+c.apiKey},body:JSON.stringify({model:c.model,messages,temperature:.7})});
  const txt=await r.text(); if(!r.ok) throw new Error(txt||`Provider returned ${r.status}`);
  return JSON.parse(txt);
}
function demoQuestions(p){
  const qs=[];const base=p.prompt||`${p.subject} practice`;for(let i=0;i<p.count;i++){
    const mcq=p.allowMCQ&&(p.qtype==='MCQ'||p.qtype==='MCQ Multiple'||p.qtype==='Mixed');
    if(mcq) qs.push({id:String(i+1),type:p.qtype==='MCQ Multiple'?'MCQ Multiple':'MCQ',text:`${base}. Question ${i+1}: Which response best demonstrates ${p.criterionName.toLowerCase()}?`,options:['A response with clear reasoning and evidence','A response with only a final answer','An unrelated statement','A copied response with no justification'],answer:p.qtype==='MCQ Multiple'?[0]:0,marks:4,criterion:p.criterion,criterionName:p.criterionName});
    else qs.push({id:String(i+1),type:'Long answer',text:`${base}. Question ${i+1}: Complete a ${p.difficulty.toLowerCase()} task that demonstrates ${p.criterionName.toLowerCase()}. Explain your reasoning and justify your conclusion.`,answer:'',marks:6,criterion:p.criterion,criterionName:p.criterionName});
  }return qs;
}
function answerText(q,a){if(q.options?.length){if(q.type==='MCQ Multiple'||Array.isArray(q.answer))return (a?.choices||[]).map(i=>q.options[i]).join('; ');return a?.choice==null?'Not answered':q.options[a.choice]||'Not answered'}return a?.text?stripCodeFence(String(a.text).replace(/<[^>]*>/g,' ')):'Not answered'}
function demoReview({questions,answers}){return {demo:true,results:questions.map((q,i)=>{const a=answers[i]||{};let score=0, result='Needs review', feedback=''; if(q.options?.length){const expected=Array.isArray(q.answer)?q.answer:[q.answer];const got=q.type==='MCQ Multiple'||Array.isArray(q.answer)?(a.choices||[]):(a.choice==null?[]:[a.choice]);score=expected.length===got.length&&expected.every(x=>got.includes(x))?Number(q.marks||0):0;result=score?'Correct':'Check answer';feedback=score?'Your selected answer matches the stored key.':'Your selection does not match the stored key in demo mode.'}else{const text=answerText(q,a);score=text==='Not answered'?0:Number(q.marks||0)/2;result=text==='Not answered'?'Not answered':'Partial';feedback=text==='Not answered'?'No response was saved.':'A live AI reviewer is recommended for written work; demo mode gives partial credit for an attempted response.'}return {score,feedback,result,improvement:score<(q.marks||0)?`Revisit the criterion: ${q.criterionName}.`:'Keep the same level of justification.'}})}}

const server=http.createServer(async(req,res)=>{
  try{
    const u=new URL(req.url,`http://${req.headers.host||'localhost'}`);
    if(req.method==='GET'&&u.pathname==='/'){serveFile(res,path.join(__dirname,'index.html'));return}
    if(req.method==='GET'&&u.pathname==='/api/config'){const c=readConfig();send(res,200,{configured:!!c.apiKey,enabled:!!c.enabled,model:c.model,config:!!c.apiKey&&!!c.enabled});return}
    if(req.method==='POST'&&u.pathname==='/api/admin/login'){const b=await body(req);if(b.password!==ADMIN_PASSWORD){send(res,401,{error:'Invalid admin password'});return}const token=crypto.randomBytes(24).toString('hex');sessions.add(token);const c=readConfig();send(res,200,{token,config:{model:c.model,endpoint:c.endpoint,enabled:c.enabled,hasKey:!!c.apiKey}});return}
    if(req.method==='POST'&&u.pathname==='/api/admin/config'){if(!adminOk(req)){send(res,401,{error:'Unauthorized'});return}const b=await body(req);const old=readConfig();const c={...old,model:b.model||old.model,endpoint:b.endpoint||old.endpoint,enabled:b.enabled!==false};if(b.apiKey)c.apiKey=b.apiKey;writeConfig(c);send(res,200,{model:c.model,endpoint:c.endpoint,enabled:c.enabled,hasKey:!!c.apiKey});return}
    if(req.method==='POST'&&u.pathname==='/api/generate'){const p=await body(req);const system=`Generate rigorous school assessment questions. Return ONLY JSON: {"questions":[{"id":"1","type":"Long answer|MCQ|MCQ Multiple|True / False|Fill in the blanks|Question with sub-parts","text":"...","options":["..."],"answer":0,"marks":6,"criterion":"A","criterionName":"..."}]}. Align each question to the requested IB criterion and subject. Use attached document text only as source context; do not invent document facts. Do not include the answer in the question. ${p.allowMCQ?'MCQ is allowed.':'Do not generate MCQs.'}`;const docs=(p.documents||[]).map(d=>`\nDOCUMENT ${d.name}:\n${d.text}`).join('');const user=`Subject: ${p.subject}\nCriterion: ${p.criterion} — ${p.criterionName}\nQuestion type: ${p.qtype}\nDifficulty: ${p.difficulty}\nCount: ${p.count}\nTask: ${p.prompt}\nExtra: ${p.extra||''}\nSource material:${docs.slice(0,120000)}`;const data=await callProvider([{role:'system',content:system},{role:'user',content:user}]);if(!data){send(res,200,{demo:true,questions:demoQuestions(p)});return}const parsed=JSON.parse(stripCodeFence(contentText(data)));send(res,200,{demo:false,questions:parsed.questions||[]});return}
    if(req.method==='POST'&&u.pathname==='/api/review'){const p=await body(req);const data=await callProvider([{role:'system',content:`You are an objective school assessment reviewer. Return ONLY JSON: {"results":[{"score":0,"feedback":"...","result":"Correct|Partially correct|Needs improvement|Not answered","improvement":"..."}]}. Give marks out of each question's mark value, judge written responses against the question and requested criterion, and be specific about reasoning, evidence, notation and omissions.`},{role:'user',content:JSON.stringify({config:p.config,questions:p.questions,answers:p.answers,documents:p.documents})}]);if(!data){send(res,200,demoReview(p));return}const parsed=JSON.parse(stripCodeFence(contentText(data)));send(res,200,{demo:false,results:parsed.results||[]});return}
    if(req.method==='GET'){serveFile(res,path.join(__dirname,u.pathname));return}
    send(res,404,{error:'Not found'});
  }catch(e){send(res,500,{error:e.message||String(e)})}
});
server.listen(PORT,HOST,()=>console.log(`Assessment Studio running at http://${HOST}:${PORT}`));
