// Always-on paper trading web process. Mount a persistent Railway volume at /data.
const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { runBacktest } = require("./backtest");
let backtestCache=null, backtestPromise=null;
const ROOT = __dirname;
const DATA_DIR = process.env.DATA_DIR || "/data";
const STATE_FILE = path.join(DATA_DIR,"state.json");
const PORT = Number(process.env.PORT || 3000);
const INTERVAL_MS = 60_000;
let engineRunning = false;
let backtestRunning = false;
let lastEngineStart = null;
let lastEngineExit = null;
let lastEngineError = null;
let lastEngineOutput = "";

fs.mkdirSync(DATA_DIR,{recursive:true});
if(!fs.existsSync(STATE_FILE)){
  const seed=path.join(ROOT,"state.json");
  if(fs.existsSync(seed)) fs.copyFileSync(seed,STATE_FILE);
  else fs.writeFileSync(STATE_FILE,JSON.stringify({cash:100,holdings:{},trades:[],realizedPnl:0,dayStartEquity:100,dayKey:new Date().toISOString().slice(0,10),mode:"PAPER ONLY"},null,2));
}
function runEngine(){
  if(engineRunning) return;
  engineRunning=true;lastEngineStart=new Date().toISOString();lastEngineError=null;
  const child=spawn(process.execPath,[path.join(ROOT,"worker.js")],{cwd:ROOT,env:{...process.env,STATE_FILE},stdio:["ignore","pipe","pipe"]});
  let out="",err="",timedOut=false;
  console.log(JSON.stringify({event:"paper-engine-started",startedAt:lastEngineStart}));
  const timeout=setTimeout(()=>{timedOut=true;lastEngineError="Paper engine exceeded 45-second timeout";child.kill("SIGKILL");},45_000);
  child.stdout.on("data",b=>{const chunk=b.toString();out+=chunk;console.log("[paper-engine] "+chunk.trimEnd());});
  child.stderr.on("data",b=>{const chunk=b.toString();err+=chunk;console.error("[paper-engine] "+chunk.trimEnd());});
  child.on("close",code=>{
    clearTimeout(timeout);
    engineRunning=false;lastEngineExit=code;lastEngineOutput=out.slice(-5000);
    if(code!==0)lastEngineError=(timedOut?"Paper engine exceeded 45-second timeout":err||"Paper engine exited with code "+code).slice(-2000);
    console.log(JSON.stringify({event:"paper-engine-finished",code,startedAt:lastEngineStart,finishedAt:new Date().toISOString(),error:lastEngineError,output:lastEngineOutput.slice(-1000)}));
  });
  child.on("error",e=>{clearTimeout(timeout);engineRunning=false;lastEngineExit=-1;lastEngineError=e.message;console.error(e);});
}
function json(res,status,data){
  const body=JSON.stringify(data);
  res.writeHead(status,{"content-type":"application/json; charset=utf-8","cache-control":"no-store","access-control-allow-origin":"*"});
  res.end(body);
}
const server=http.createServer(async (req,res)=>{
  const url=new URL(req.url,"http://localhost");
  if(req.method!=="GET"){res.writeHead(405);return res.end("Method not allowed");}
  if(url.pathname==="/health")return json(res,200,{ok:true,engineRunning,lastEngineStart,lastEngineExit,lastEngineError});
  if(url.pathname==="/api/backtest"){
    if(backtestCache && Date.now()-backtestCache.cachedAt<60*60*1000) return json(res,200,backtestCache.data);
    if(!backtestPromise) backtestPromise=runBacktest().then(data=>{backtestCache={data,cachedAt:Date.now()};return data;}).finally(()=>{backtestPromise=null;});
    try{return json(res,200,await backtestPromise);}catch(e){return json(res,502,{error:"Historical backtest failed",detail:e.message});}
  }
  if(url.pathname==="/api/status")return json(res,200,{ok:true,engineRunning,lastEngineStart,lastEngineExit,lastEngineError,lastEngineOutput,intervalMs:INTERVAL_MS,stateFile:STATE_FILE});
  if(url.pathname==="/api/backtest"){
    const cacheFile=path.join(DATA_DIR,"backtest.json");
    if(backtestRunning)return json(res,202,{status:"running",message:"Historical test is already running."});
    try{
      if(fs.existsSync(cacheFile)){
        const cached=JSON.parse(fs.readFileSync(cacheFile,"utf8"));
        if(Date.now()-new Date(cached.generatedAt).getTime()<6*60*60*1000)return json(res,200,{status:"cached",...cached});
      }
    }catch(e){}
    backtestRunning=true;
    try{
      const {runBacktest}=require("./backtest");
      const result=await runBacktest();
      fs.writeFileSync(cacheFile,JSON.stringify(result,null,2));
      return json(res,200,{status:"completed",...result});
    }catch(e){return json(res,502,{status:"failed",error:e.message});}
    finally{backtestRunning=false;}
  }
  if(url.pathname==="/state.json"||url.pathname==="/api/state"){
    try{return json(res,200,JSON.parse(fs.readFileSync(STATE_FILE,"utf8")));}catch(e){return json(res,503,{error:"Paper state unavailable",detail:e.message});}
  }
  const requested=url.pathname==="/"?"/index.html":url.pathname;
  const file=path.resolve(ROOT,"."+requested);
  if(!file.startsWith(ROOT+path.sep)){res.writeHead(403);return res.end("Forbidden");}
  fs.readFile(file,(err,data)=>{
    if(err){res.writeHead(404);return res.end("Not found");}
    const type=file.endsWith(".html")?"text/html; charset=utf-8":file.endsWith(".js")?"text/javascript; charset=utf-8":"application/octet-stream";
    res.writeHead(200,{"content-type":type,"cache-control":"no-store"});res.end(data);
  });
});
server.listen(PORT,"0.0.0.0",()=>console.log("Agent Crypto Dashboard listening on "+PORT+"; paper engine interval "+INTERVAL_MS+"ms"));
runEngine();
setInterval(runEngine,INTERVAL_MS);
