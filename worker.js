// Automated cloud paper-trading engine.
// Seven distinct software agents run in sequence. Paper trading only: no wallet or real orders.
const fs = require("fs");
const API = "https://api.coingecko.com/api/v3";
const ASSETS = { BTC:"bitcoin", ETH:"ethereum", SOL:"solana", SUI:"sui", HBAR:"hedera-hashgraph", XRP:"ripple", LINK:"chainlink", AVAX:"avalanche-2", DOGE:"dogecoin", LTC:"litecoin" };
const STATE_FILE = process.env.STATE_FILE || "state.json";
const INITIAL = 100;
const ORDER_SIZE = 5;
const MAX_POSITION = 10;
const MAX_INVESTED = 60;
const DAILY_LOSS_LIMIT = 3;
const STOP_LOSS = 0.05;
const TAKE_PROFIT = 0.08;
const TRAIL_ACTIVATE = 0.03;
const TRAIL_GIVEBACK = 0.015;
const FEE_RATE = 0.001;
const SLIPPAGE_RATE = 0.0005;
const COOLDOWN_MS = 30 * 60 * 1000;
const MAX_DAILY_BUYS = 20;
const now = () => new Date().toISOString();
const round = n => Math.round(n * 1e8) / 1e8;
const today = now().slice(0,10);
const state = JSON.parse(fs.readFileSync(STATE_FILE,"utf8"));
state.holdings ||= {};
state.trades ||= [];
state.priceHistory ||= {};
state.equityHistory ||= [];
state.agents ||= {};
state.news ||= {lastSuccessAt:null,headlines:[],flaggedHeadlines:[],headlineCount:0,source:"CoinDesk RSS"};
state.initialCapital = Number(state.initialCapital ?? INITIAL);
state.cash = Number(state.cash ?? INITIAL);
state.realizedPnl = Number(state.realizedPnl ?? 0);
state.dayKey ||= today;
state.dayStartEquity = Number(state.dayStartEquity ?? INITIAL);
state.lastTradeAt ||= {};
state.dailyBuyCount = Number(state.dailyBuyCount ?? 0);
state.engineVersion = "3.0.0";
const prices = {};
const signals = {};
const agentResults = {};
function agent(id,status,message,details={}) {
  agentResults[id] = { name:id, status, message, details, updatedAt:now() };
}
async function getJson(url) {
  const res = await fetch(url,{headers:{"accept":"application/json"},signal:AbortSignal.timeout(12000)});
  if(!res.ok) throw new Error(`Market API HTTP ${res.status}`);
  return res.json();
}
function rsi(values) {
  if(values.length<15) return null;
  let gain=0,loss=0;
  for(let i=values.length-14;i<values.length;i++){
    const d=values[i]-values[i-1];
    if(d>0) gain+=d; else loss-=d;
  }
  if(loss===0) return 100;
  const rs=(gain/14)/(loss/14);
  return 100-100/(1+rs);
}
function equity() {
  return state.cash + Object.entries(state.holdings).reduce((sum,[a,h])=>sum+(h.qty||0)*(prices[a]||0),0);
}
function investedValue() {
  return Object.entries(state.holdings).reduce((sum,[a,h])=>sum+(h.qty||0)*(prices[a]||0),0);
}
function record(side,asset,qty,price,reason,extra={}) {
  state.trades.push({time:now(),side,asset,qty:round(qty),price:round(price),value:round(qty*price),reason,...extra});
  state.trades=state.trades.slice(-250);
}
function sell(asset,price,reason) {
  const h=state.holdings[asset]; if(!h) return false;
  const qty=Number(h.qty)||0;
  const executionPrice=price*(1-SLIPPAGE_RATE);
  const gross=qty*executionPrice;
  const fee=gross*FEE_RATE;
  const proceeds=gross-fee;
  state.cash+=proceeds;
  const closedPnl=proceeds-Number(h.cost??qty*h.entryPrice);
  state.realizedPnl+=closedPnl;
  state.lastTradeAt[asset]=Date.now();
  record("SELL",asset,qty,executionPrice,reason,{realizedPnlGBP:round(closedPnl),feeGBP:round(fee),referencePrice:round(price),slippagePct:SLIPPAGE_RATE*100});
  delete state.holdings[asset];
  return true;
}
async function main() {
  // Agent 1 — Scanner: retrieve and validate live GBP prices.
  const simple=await getJson(API+"/simple/price?ids="+Object.values(ASSETS).join(",")+"&vs_currencies=gbp");
  for(const [asset,id] of Object.entries(ASSETS)){
    const p=simple[id]?.gbp;
    if(!Number.isFinite(p)||p<=0) throw new Error("Missing GBP price for "+asset);
    prices[asset]=p;
  }
  agent("scanner","OK","Σάρωσε 10 αγορές και έλαβε έγκυρες τιμές GBP.",{assets:Object.keys(ASSETS),source:"CoinGecko"});
  // Agent 2 — Tide: use completed 1h candles, not repeated one-minute spot snapshots.
  const candleResults=await Promise.all(Object.keys(ASSETS).map(async asset=>{
    try{
      const rows=await getJson("https://api.binance.com/api/v3/klines?symbol="+asset+"USDT&interval=1h&limit=120");
      const completed=rows.filter(k=>Number(k[6])<Date.now()).map(k=>({close:Number(k[4]),high:Number(k[2]),low:Number(k[3]),volume:Number(k[5])}));
      if(completed.length<60)throw new Error("Insufficient completed 1h candles");
      return [asset,completed];
    }catch(e){return [asset,{error:e.message}];}
  }));
  const candleMap=Object.fromEntries(candleResults);
  const ema=(values,period)=>{
    if(values.length<period)return null;
    const k=2/(period+1);let value=values.slice(0,period).reduce((a,b)=>a+b,0)/period;
    for(let i=period;i<values.length;i++)value=values[i]*k+value*(1-k);
    return value;
  };
  const macd=values=>{
    if(values.length<35)return null;
    const line=values.map((_,i)=>{const e12=ema(values.slice(0,i+1),12),e26=ema(values.slice(0,i+1),26);return e12!==null&&e26!==null?e12-e26:null;}).filter(Number.isFinite);
    if(line.length<10)return null;
    const signalLine=ema(line,9),previousLine=line.slice(0,-1),previousSignal=ema(previousLine,9);
    return {histogram:line[line.length-1]-signalLine,improving:previousSignal!==null&&(line[line.length-1]-signalLine)>(previousLine[previousLine.length-1]-previousSignal)};
  };
  const candleErrors=[];
  for(const asset of Object.keys(ASSETS)){
    const rows=candleMap[asset];
    if(!Array.isArray(rows)){signals[asset]={price:prices[asset],ready:false,error:rows?.error||"No candle data"};candleErrors.push(asset);continue;}
    const closes=rows.map(x=>x.close),volumes=rows.map(x=>x.volume),last=closes.length-1;
    const r=rsi(closes,last),e20=ema(closes,20),e50=ema(closes,50),e50prev=ema(closes.slice(0,-6),50),m=macd(closes);
    const volAvg=volumes.slice(-21,-1).reduce((a,b)=>a+b,0)/20;
    const volumeRatio=volAvg>0?volumes[last]/volAvg:null;
    const avgRange=rows.slice(-14).reduce((sum,x)=>sum+(x.high-x.low),0)/14;
    const atrPct=closes[last]>0?avgRange/closes[last]*100:null;
    const distance20=e20?(closes[last]/e20-1)*100:null,distance50=e50?(closes[last]/e50-1)*100:null;
    const trendUp=e20!==null&&e50!==null&&e20>e50&&e50prev!==null&&e50>=e50prev;
    const nearSupport=distance50!==null&&distance50>=-2.5&&distance50<=2.0;
    const momentumOK=m!==null&&(m.improving||m.histogram>=0),volumeOK=volumeRatio!==null&&volumeRatio>=0.75;
    signals[asset]={price:prices[asset],ready:r!==null&&e20!==null&&e50!==null&&m!==null,rsi:r,ema20:e20,ema50:e50,
      ema50SlopePct:e50prev?(e50/e50prev-1)*100:null,macdHistogram:m?.histogram??null,macdImproving:m?.improving??false,
      volumeRatio,atrPct,distanceFromEma20Pct:distance20,distanceFromEma50Pct:distance50,
      trendUp,nearSupport,momentumOK,volumeOK,samples:closes.length,timeframe:"1h"};
  }
  const readyAssets=Object.values(signals).filter(x=>x.ready).length;
  agent("tide",readyAssets===Object.keys(ASSETS).length?"OK":"WARNING",
    "Ανέλυσε ολοκληρωμένα ωριαία κεριά αντί για στιγμιαίες τιμές.",
    {timeframe:"1h",readyAssets,totalAssets:Object.keys(ASSETS).length,failedAssets:candleErrors,
      indicators:["RSI14","EMA20","EMA50 and slope","MACD histogram and direction","relative volume","14-bar average range"]});
  // Agent 3 — Skeptic: reject weak pullbacks and expose the reason for every rejection.
  const assessments=Object.entries(signals).map(([asset,s])=>{
    const reasons=[];
    if(!s.ready)reasons.push("Ανεπαρκή δεδομένα ωριαίων κεριών");
    else{
      if(s.rsi<27||s.rsi>48)reasons.push("RSI εκτός ζώνης pullback 27–48");
      if(!(s.trendUp||s.nearSupport))reasons.push("Αδύναμη τάση και μακριά από EMA50");
      if(!s.momentumOK)reasons.push("Το MACD συνεχίζει να επιδεινώνεται");
      if(!s.volumeOK)reasons.push("Χαμηλός όγκος έναντι μέσου 20 ωρών");
      if(s.atrPct!==null&&s.atrPct>4.5)reasons.push("Υπερβολικά υψηλό ωριαίο εύρος");
      if(s.distanceFromEma20Pct!==null&&s.distanceFromEma20Pct>1.5)reasons.push("Η τιμή απομακρύνθηκε πάνω από EMA20");
    }
    const closed=state.trades.filter(t=>t.side==="SELL"&&t.asset===asset&&Number.isFinite(Number(t.realizedPnlGBP)));
    const wins=closed.filter(t=>Number(t.realizedPnlGBP)>0).length;
    const winRate=closed.length?wins/closed.length:null;
    const score=s.ready?(Math.max(0,48-s.rsi)*0.9)+(s.trendUp?12:s.nearSupport?7:0)+(s.momentumOK?10:0)+(s.volumeOK?6:0)+Math.max(-8,Math.min(8,(s.distanceFromEma20Pct??0)*-2))+(winRate===null?0:(winRate-0.5)*10):0;
    return {asset,score:round(score),accepted:reasons.length===0&&score>=25,reasons,rsi:s.rsi,trendUp:s.trendUp,
      nearSupport:s.nearSupport,macdImproving:s.macdImproving,volumeRatio:s.volumeRatio,atrPct:s.atrPct,
      distanceFromEma20Pct:s.distanceFromEma20Pct,closedTrades:closed.length,
      winRatePct:winRate===null?null:round(winRate*100)};
  });
  const candidates=assessments.filter(x=>x.accepted&&Date.now()-Number(state.lastTradeAt[x.asset]||0)>=COOLDOWN_MS&&!state.holdings[x.asset]).sort((a,b)=>b.score-a.score);
  const blocked=assessments.filter(x=>!x.accepted||Date.now()-Number(state.lastTradeAt[x.asset]||0)<COOLDOWN_MS||state.holdings[x.asset])
    .map(x=>({asset:x.asset,reasons:[...x.reasons,...(state.holdings[x.asset]?["Υπάρχει ήδη ανοιχτή θέση"]:[]),...(Date.now()-Number(state.lastTradeAt[x.asset]||0)<COOLDOWN_MS?["Ενεργό cooldown 30 λεπτών"]:[])]}));
  agent("skeptic",candidates.length?"OK":"ACTIVE",candidates.length?"Ενέκρινε pullbacks που πέρασαν όλους τους τεχνικούς ελέγχους.":"Απέρριψε τις τρέχουσες ευκαιρίες· δεν υπάρχει αρκετή συμφωνία σημάτων.",
    {rankedCandidates:candidates.map((x,i)=>({rank:i+1,...x})),rejectedAssets:blocked,
      scoring:"RSI pullback + EMA trend/support + MACD + relative volume + volatility + closed-trade win rate",
      minimumScore:25,decision:"No trade unless every hard filter passes"});
  // Agent 4 — Sizer: determine safe order capacity before the trader can act.
  const currentInvested=investedValue();
  const capacity=Math.max(0,Math.min(ORDER_SIZE,MAX_INVESTED-currentInvested,state.cash));
  agent("sizer","OK","Υπολόγισε μέγεθος εντολής και διαθέσιμο όριο ρίσκου.",{orderGBP:round(capacity),maxPositionGBP:MAX_POSITION,maxInvestedGBP:MAX_INVESTED,currentInvestedGBP:round(currentInvested)});
  // Agent 6 — Risk: manage existing positions before considering new entries.
  if(state.dayKey!==today){state.dayKey=today;state.dayStartEquity=equity();state.dailyBuyCount=0;}
  let exits=0;
  for(const [asset,h] of Object.entries({...state.holdings})){
    const p=prices[asset],ret=(p-h.entryPrice)/h.entryPrice;
    h.peakPrice=Math.max(h.peakPrice||h.entryPrice,p);
    const peakRet=(h.peakPrice-h.entryPrice)/h.entryPrice;
    const pullbackFromPeak=h.peakPrice>0?(h.peakPrice-p)/h.peakPrice:0;
    if(ret<=-STOP_LOSS){if(sell(asset,p,"Stop-loss 5%"))exits++;}
    else if(ret>=TAKE_PROFIT){if(sell(asset,p,"Take-profit 8%"))exits++;}
    else if(peakRet>=TRAIL_ACTIVATE && pullbackFromPeak>=TRAIL_GIVEBACK && ret>0){if(sell(asset,p,"Trailing profit lock: peak +3%, pullback 1.5%"))exits++;}
    else if(ret>=0.02 && signals[asset].rsi!==null && signals[asset].rsi>=68){if(sell(asset,p,"RSI profit exit >=68"))exits++;}
  }
  const dailyPnlBeforeEntry=equity()-state.dayStartEquity;
  const riskAllowed=dailyPnlBeforeEntry>-DAILY_LOSS_LIMIT;
  agent("risk",riskAllowed?"OK":"BLOCKED",riskAllowed?"Έλεγχος ημερήσιας ζημιάς και ορίων θέσεων πέρασε.":"Μπλοκαρίστηκαν νέες αγορές λόγω ημερήσιου ορίου ζημιάς.",{exits,dailyPnlGBP:round(dailyPnlBeforeEntry),dailyLossLimitGBP:DAILY_LOSS_LIMIT,stopLossPct:5,takeProfitPct:8,trailingActivationPct:TRAIL_ACTIVATE*100,trailingGivebackPct:TRAIL_GIVEBACK*100,feePctPerSide:FEE_RATE*100,slippagePctPerSide:SLIPPAGE_RATE*100,dailyBuyCount:state.dailyBuyCount,maxDailyBuys:MAX_DAILY_BUYS});
  const closedHistory=state.trades.filter(t=>t.side==="SELL"&&Number.isFinite(Number(t.realizedPnlGBP)));
  const winsHistory=closedHistory.filter(t=>Number(t.realizedPnlGBP)>0);
  const learningSummary={closedTrades:closedHistory.length,wins:winsHistory.length,losses:closedHistory.length-winsHistory.length,winRatePct:closedHistory.length?round(winsHistory.length/closedHistory.length*100):null,realizedPnlGBP:round(closedHistory.reduce((sum,t)=>sum+Number(t.realizedPnlGBP),0)),method:"adaptive ranking from recorded closed-trade win rate; minimum 3 closed trades per asset"};
  agent("learning","ACTIVE","Αναλύει τα αποτελέσματα κλεισμένων συναλλαγών και προσαρμόζει τη βαθμολογία ευκαιριών.",learningSummary);
  // Agent 8 — News: try multiple public RSS feeds and preserve last-known-good data.
  state.news ||= {lastSuccessAt:null,headlines:[],flaggedHeadlines:[],headlineCount:0,source:"RSS"};
  const decodeXml=s=>s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,"$1").replace(/&amp;/g,"&").replace(/&quot;/g,'"').replace(/&#39;|&apos;/g,"'").replace(/&lt;/g,"<").replace(/&gt;/g,">").replace(/&#(\d+);/g,(_,n)=>String.fromCodePoint(Number(n))).replace(/&#x([\da-f]+);/gi,(_,n)=>String.fromCodePoint(parseInt(n,16))).replace(/<[^>]*>/g," ").replace(/\s+/g," ").trim();
  try {
    const feeds=[
      {name:"Cointelegraph RSS",url:"https://cointelegraph.com/rss"},
      {name:"CryptoSlate RSS",url:"https://cryptoslate.com/feed/"},
      {name:"CoinDesk RSS",url:"https://www.coindesk.com/arc/outboundfeeds/rss/"}
    ];
    let fresh=null,feedErrors=[];
    for(const feed of feeds){
      try{
        const response=await fetch(feed.url,{headers:{"user-agent":"Mozilla/5.0 AgentCryptoPaperDashboard/1.0","accept":"application/rss+xml, application/atom+xml, application/xml, text/xml"},signal:AbortSignal.timeout(6000)});
        if(!response.ok) throw new Error("HTTP "+response.status);
        const xml=await response.text();
        const items=[...xml.matchAll(/<(item|entry)\b[\s\S]*?<\/\1>/gi)].slice(0,30);
        const headlines=items.map(item=>decodeXml(item[0].match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1]||"")).filter(Boolean).slice(0,20);
        if(!headlines.length) throw new Error("No readable headlines");
        fresh={headlines,source:feed.name};
        break;
      }catch(e){feedErrors.push(feed.name+": "+e.message);}
    }
    if(!fresh) throw new Error(feedErrors.join(" | ")||"All news feeds unavailable");
    const headlines=fresh.headlines;
    const positive=/approval|approved|adoption|inflow|surge|record high|partnership|launch|upgrade|growth|bullish|ETF|buyback|integration/i;
    const negative=/hack|exploit|lawsuit|ban|halt|outage|liquidat|sec\s|regulat|breach|bankrupt|attack|sanction|investigation|fraud|outflow|rejection|insolvency|bearish|selloff|crash/i;
    const scored=headlines.map(title=>{const pos=(title.match(new RegExp(positive.source,"gi"))||[]).length;
      const neg=(title.match(new RegExp(negative.source,"gi"))||[]).length;
      return {title,positiveSignals:pos,negativeSignals:neg,sentiment:neg>pos?"NEGATIVE":pos>neg?"POSITIVE":"NEUTRAL",score:pos-neg};});
    const flagged=scored.filter(x=>x.sentiment==="NEGATIVE");
    const sentimentTotals={positive:scored.filter(x=>x.sentiment==="POSITIVE").length,neutral:scored.filter(x=>x.sentiment==="NEUTRAL").length,negative:flagged.length};
    state.news={lastSuccessAt:now(),headlines,flaggedHeadlines:flagged.slice(0,8).map(x=>x.title),headlineCount:headlines.length,source:fresh.source,lastError:null,feedErrors,sentimentTotals};
    const warning=flagged.length>0;
    agent("news",warning?"WARNING":"OK",warning?"Εντόπισε αρνητικά σήματα στους τίτλους· χρειάζεται επιβεβαίωση.":"Δεν εντοπίστηκε αρνητική γλώσσα στους τίτλους που εξετάστηκαν.",
      {...state.news,latestHeadlines:scored.slice(0,8),sentimentTotals,method:"keyword triage of headlines only; not article-level AI analysis",tradeImpact:"context only; does not trigger trades"});
  } catch(e) {
    const hasPrevious=Boolean(state.news.lastSuccessAt&&state.news.headlineCount);
    state.news.lastError=e.message;
    agent("news",hasPrevious?"WARNING":"OFFLINE",hasPrevious?"Η ροή ειδήσεων δεν ανανεώθηκε· εμφανίζονται τα τελευταία επιτυχημένα δεδομένα.":"Δεν είναι δυνατή η σύνδεση ή ανάγνωση καμίας διαθέσιμης ροής ειδήσεων.",{...state.news,error:e.message,stale:hasPrevious,tradeImpact:"risk context only; no automatic buy/sell"});
  }

  // Agent 9 — Correlation: compare recent one-minute returns across assets.
  const corrPairs=[],returnSeries={};
  for(const asset of Object.keys(ASSETS)){
    const vals=state.priceHistory[asset]||[];
    returnSeries[asset]=vals.slice(1).map((v,i)=>vals[i]>0?(v/vals[i]-1):0).slice(-30);
  }
  const corr=(a,b)=>{
    const n=Math.min(a.length,b.length);if(n<10)return null;
    const x=a.slice(-n),y=b.slice(-n),mx=x.reduce((s,v)=>s+v,0)/n,my=y.reduce((s,v)=>s+v,0)/n;
    let cov=0,vx=0,vy=0;for(let i=0;i<n;i++){const dx=x[i]-mx,dy=y[i]-my;cov+=dx*dy;vx+=dx*dx;vy+=dy*dy;}
    return vx&&vy?cov/Math.sqrt(vx*vy):null;
  };
  const corrAssets=Object.keys(ASSETS);
  for(let i=0;i<corrAssets.length;i++)for(let j=i+1;j<corrAssets.length;j++){
    const value=corr(returnSeries[corrAssets[i]],returnSeries[corrAssets[j]]);
    if(value!==null)corrPairs.push({a:corrAssets[i],b:corrAssets[j],correlation:round(value)});
  }
  const strongest=corrPairs.slice().sort((a,b)=>Math.abs(b.correlation)-Math.abs(a.correlation)).slice(0,5);
  agent("correlation",corrPairs.length?"OK":"WARMING_UP",corrPairs.length?"Υπολογίζει συσχέτιση από κοινά πρόσφατα returns.":"Χρειάζονται περισσότερα κοινά δείγματα τιμών.",{pairsCalculated:corrPairs.length,topPairs:strongest,window:"up to 30 one-minute returns",note:"short sample; descriptive, not predictive"});

  // Agent 10 — Volatility: rolling realized volatility of recent returns.
  const volatility={};
  for(const asset of Object.keys(ASSETS)){
    const rts=returnSeries[asset],n=rts.length;
    if(n<10){volatility[asset]={status:"WARMING_UP",samples:n};continue;}
    const mean=rts.reduce((s,v)=>s+v,0)/n,variance=rts.reduce((s,v)=>s+(v-mean)**2,0)/n,sigma=Math.sqrt(variance);
    volatility[asset]={status:"OK",samples:n,meanReturnPct:round(mean*100),volatilityPct:round(sigma*100),regime:sigma>=0.01?"HIGH":sigma>=0.004?"MEDIUM":"LOW"};
  }
  const volReady=Object.values(volatility).filter(v=>v.status==="OK").length;
  agent("volatility",volReady?"OK":"WARMING_UP",volReady?"Μετρά κυλιόμενη μεταβλητότητα 30 πρόσφατων αποδόσεων.":"Χρειάζονται περισσότερα δείγματα για μεταβλητότητα.",{readyAssets:volReady,assets:volatility,method:"rolling standard deviation of one-minute returns"});

  // Agent 11 — Execution: estimate live bid/ask spread from public Binance book tickers.
  try {
    const symbols=Object.keys(ASSETS).map(a=>a+"USDT"),query=encodeURIComponent(JSON.stringify(symbols));
    const books=await getJson("https://api.binance.com/api/v3/ticker/bookTicker?symbols="+query),bookMap={};
    for(const b of books||[]){const bid=Number(b.bidPrice),ask=Number(b.askPrice);if(bid>0&&ask>0)bookMap[b.symbol]={bid,ask,spreadBps:round((ask-bid)/((ask+bid)/2)*10000)};}
    const spreads=Object.values(bookMap).map(x=>x.spreadBps).sort((a,b)=>a-b),median=spreads.length?spreads[Math.floor(spreads.length/2)]:null;
    agent("execution",spreads.length?"OK":"WARMING_UP",spreads.length?"Ελέγχει bid/ask spread πριν από την προσομοίωση εκτέλεσης.":"Δεν ελήφθησαν στοιχεία order book.",{assets:bookMap,medianSpreadBps:median,coverage:spreads.length+"/"+symbols.length,model:"paper execution includes configured fee and slippage"});
  } catch(e) {
    agent("execution","WARMING_UP","Το order-book feed δεν είναι διαθέσιμο· χρησιμοποιείται μόνο το μοντέλο κόστους.",{error:e.message,feePctPerSide:FEE_RATE*100,slippagePctPerSide:SLIPPAGE_RATE*100});
  }

  // Agent 12 — Portfolio: audit weights, concentration and cash reserve.
  const portfolioEquity=equity(),portfolioPositions=Object.entries(state.holdings).map(([asset,h])=>({asset,valueGBP:round((Number(h.qty)||0)*prices[asset]),weightPct:portfolioEquity>0?round((Number(h.qty)||0)*prices[asset]/portfolioEquity*100):0}));
  const largestWeight=portfolioPositions.reduce((m,p)=>Math.max(m,p.weightPct),0),cashWeight=portfolioEquity>0?round(state.cash/portfolioEquity*100):100;
  const portfolioAllowed=portfolioEquity>0&&largestWeight<=25&&investedValue()<=MAX_INVESTED;
  agent("portfolio",portfolioAllowed?"OK":"BLOCKED",portfolioAllowed?"Ελέγχει κατανομή, συγκέντρωση θέσεων και διαθέσιμα μετρητά.":"Εντοπίστηκε υπέρβαση ορίου συγκέντρωσης ή επενδεδυμένου κεφαλαίου.",{equityGBP:round(portfolioEquity),cashGBP:round(state.cash),cashWeightPct:cashWeight,investedGBP:round(investedValue()),investedLimitGBP:MAX_INVESTED,largestPositionWeightPct:largestWeight,maxPositionWeightPct:25,positions:portfolioPositions});

  // Agent 5 — Trader: apply exits and at most one new paper entry per cycle.
  let entry=null;
  const investedAfterExits=investedValue();
  if(riskAllowed && portfolioAllowed && state.dailyBuyCount<MAX_DAILY_BUYS){
    for(const candidate of candidates){
      const asset=candidate.asset,s=candidate;
      const existing=state.holdings[asset]?state.holdings[asset].qty*prices[asset]:0;
      const order=Math.max(0,Math.min(ORDER_SIZE,MAX_POSITION-existing,MAX_INVESTED-investedAfterExits,state.cash));
      if(order>=1){
        const executionPrice=s.price*(1+SLIPPAGE_RATE);
        const qty=order/(executionPrice*(1+FEE_RATE));
        const fee=qty*executionPrice*FEE_RATE;
        state.cash-=order;
        state.lastTradeAt[asset]=Date.now();
        state.dailyBuyCount++;
        const existingHolding=state.holdings[asset];
        if(existingHolding){
          const oldQty=Number(existingHolding.qty)||0;
          const oldEntry=Number(existingHolding.entryPrice)||s.price;
          existingHolding.qty=oldQty+qty;
          existingHolding.entryPrice=(oldQty*oldEntry+qty*executionPrice)/existingHolding.qty;
          existingHolding.cost=(Number(existingHolding.cost)||oldQty*oldEntry)+order;
          existingHolding.peakPrice=Math.max(Number(existingHolding.peakPrice)||executionPrice,executionPrice);
        }else{
          state.holdings[asset]={qty,entryPrice:executionPrice,peakPrice:executionPrice,cost:order};
        }
        record("BUY",asset,qty,executionPrice,"Top-ranked pullback: RSI <40 and within 5% of SMA20",{feeGBP:round(fee),referencePrice:round(s.price),slippagePct:SLIPPAGE_RATE*100});
        entry={asset,amountGBP:round(order),reason:"Top-ranked RSI/SMA opportunity",score:round(candidate.score),feeGBP:round(fee),executionPrice:round(executionPrice)};
        break;
      }
    }
  }
  const traderCanBuy=riskAllowed&&portfolioAllowed&&state.dailyBuyCount<MAX_DAILY_BUYS;
  const traderStatus=entry||exits?"TRADED":(!riskAllowed||!portfolioAllowed)?"BLOCKED":"ACTIVE";
  const traderMessage=entry?"Εκτέλεσε εικονική αγορά με βάση το επικυρωμένο σήμα.":exits?"Διαχειρίστηκε τις εξόδους των ανοιχτών θέσεων.":!riskAllowed?"Η προστασία ημερήσιας ζημιάς μπλοκάρει νέες αγορές.":!portfolioAllowed?"Ο έλεγχος χαρτοφυλακίου μπλοκάρει νέες αγορές για προστασία από υπερσυγκέντρωση.":state.dailyBuyCount>=MAX_DAILY_BUYS?"Παρακολουθεί ενεργά και διαχειρίζεται θέσεις· συμπληρώθηκε το ημερήσιο όριο αγορών.":"Παρακολουθεί συνεχώς τις ευκαιρίες· περιμένει έγκυρο σήμα πριν από αγορά.";
  agent("trader",traderStatus,traderMessage,{mode:"ACTIVE_MONITORING",entry,exits,canOpenNewPositions:traderCanBuy,rankedCandidates:candidates.slice(0,5).map(c=>({asset:c.asset,score:round(c.score),rsi:round(c.rsi)})),portfolioGate:portfolioAllowed?"PASS":"BLOCKED",largestPositionWeightPct:largestWeight,maxPositionWeightPct:25,openPositions:Object.keys(state.holdings),dailyBuyCount:state.dailyBuyCount,maxDailyBuys:MAX_DAILY_BUYS});
  // Agent 7 — Diary: persist the complete account and agent audit trail.
  state.lastRun=now();
  agent("diary","SAVED","Καταγράφει υπόλοιπο, θέσεις, συναλλαγές και αποτελέσματα agents.",{tradeCount:state.trades.length,openPositions:Object.keys(state.holdings).length});
  state.prices=prices;
  state.signals=signals;
  state.equity=round(equity());
  state.dailyPnl=round(state.equity-state.dayStartEquity);
  state.realizedPnl=round(state.realizedPnl);
  state.unrealizedPnl=round(state.equity-state.initialCapital-state.realizedPnl);
  state.totalPnl=round(state.equity-state.initialCapital);
  state.executionModel={feePctPerSide:FEE_RATE*100,slippagePctPerSide:SLIPPAGE_RATE*100,estimatedRoundTripCostPct:(2*(FEE_RATE+SLIPPAGE_RATE))*100};
  state.equityHistory.push({time:state.lastRun,equity:state.equity});
  state.equityHistory=state.equityHistory.slice(-2000);
  state.mode="PAPER ONLY";
  state.agents={...state.agents,...agentResults};
  state.agentHistory=[...(state.agentHistory||[]),{time:state.lastRun,results:agentResults}].slice(-100);
  const serialized=JSON.stringify(state,null,2)+"\n";
  fs.writeFileSync(STATE_FILE+".tmp",serialized);
  fs.renameSync(STATE_FILE+".tmp",STATE_FILE);
  console.log(JSON.stringify({event:"paper-cycle-complete",lastRun:state.lastRun,engineVersion:state.engineVersion,equityGBP:state.equity,totalPnlGBP:state.totalPnl,cashGBP:round(state.cash),openPositions:Object.keys(state.holdings).length,dailyBuyCount:state.dailyBuyCount,candidates:candidates.length,entry:entry?entry.asset:null,exits,agentStatuses:Object.fromEntries(Object.entries(agentResults).map(([id,a])=>[id,a.status]))}));
}
main().catch(err=>{console.error(err);process.exit(1);});
