// Automated cloud paper-trading engine.
// Seven distinct software agents run in sequence. Paper trading only: no wallet or real orders.
const fs = require("fs");
const API = "https://api.coingecko.com/api/v3";
const ASSETS = { BTC:"bitcoin", ETH:"ethereum", SUI:"sui", HBAR:"hedera-hashgraph" };
const STATE_FILE = process.env.STATE_FILE || "state.json";
const INITIAL = 100;
const ORDER_SIZE = 5;
const MAX_POSITION = 10;
const MAX_INVESTED = 40;
const DAILY_LOSS_LIMIT = 3;
const STOP_LOSS = 0.05;
const TAKE_PROFIT = 0.08;
const now = () => new Date().toISOString();
const round = n => Math.round(n * 1e8) / 1e8;
const today = now().slice(0,10);
const state = JSON.parse(fs.readFileSync(STATE_FILE,"utf8"));
state.holdings ||= {};
state.trades ||= [];
state.priceHistory ||= {};
state.equityHistory ||= [];
state.agents ||= {};
state.initialCapital = Number(state.initialCapital ?? INITIAL);
state.cash = Number(state.cash ?? INITIAL);
state.realizedPnl = Number(state.realizedPnl ?? 0);
state.dayKey ||= today;
state.dayStartEquity = Number(state.dayStartEquity ?? INITIAL);
state.engineVersion = "2.1.0";
const prices = {};
const signals = {};
const agentResults = {};
function agent(id,status,message,details={}) {
  agentResults[id] = { name:id, status, message, details, updatedAt:now() };
}
async function getJson(url) {
  const res = await fetch(url,{headers:{"accept":"application/json"}});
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
  const qty=h.qty;
  state.cash+=qty*price;
  const closedPnl=qty*price-Number(h.cost??qty*h.entryPrice);
  state.realizedPnl+=closedPnl;
  record("SELL",asset,qty,price,reason,{realizedPnlGBP:round(closedPnl)});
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
  agent("scanner","OK","Σάρωσε 4 αγορές και έλαβε έγκυρες τιμές GBP.",{assets:Object.keys(ASSETS),source:"CoinGecko"});
  // Agent 2 — Tide: update indicators using persisted five-minute market samples.
  for(const asset of Object.keys(ASSETS)){
    const hist=state.priceHistory[asset] ||= [];
    hist.push(prices[asset]);
    state.priceHistory[asset]=hist.slice(-100);
    const vals=state.priceHistory[asset];
    const sma=vals.length>=20?vals.slice(-20).reduce((a,b)=>a+b,0)/20:null;
    signals[asset]={price:prices[asset],rsi:rsi(vals),sma,samples:vals.length};
  }
  const warm=Object.values(signals).filter(x=>x.rsi!==null&&x.sma!==null).length;
  agent("tide","OK","Υπολόγισε RSI 14 και SMA 20 από αποθηκευμένα δείγματα.",{readyAssets:warm,totalAssets:4});
  // Agent 3 — Skeptic: block entries when the sample window is incomplete or indicators disagree.
  const candidates=Object.entries(signals).filter(([a,s])=>s.rsi!==null&&s.sma!==null&&s.rsi<30&&s.price>=s.sma*0.97);
  const blocked=Object.entries(signals).filter(([a,s])=>s.rsi===null||s.sma===null).map(([a])=>a);
  agent("skeptic",blocked.length?"WARMING_UP":"OK",blocked.length?"Δεν εγκρίνει νέα σήματα πριν συμπληρωθούν 20 δείγματα.":"Έλεγξε την πληρότητα και τη συνέπεια των σημάτων.",{candidates:candidates.map(([a])=>a),waitingForSamples:blocked});
  // Agent 4 — Sizer: determine safe order capacity before the trader can act.
  const currentInvested=investedValue();
  const capacity=Math.max(0,Math.min(ORDER_SIZE,MAX_INVESTED-currentInvested,state.cash));
  agent("sizer","OK","Υπολόγισε μέγεθος εντολής και διαθέσιμο όριο ρίσκου.",{orderGBP:round(capacity),maxPositionGBP:MAX_POSITION,maxInvestedGBP:MAX_INVESTED,currentInvestedGBP:round(currentInvested)});
  // Agent 6 — Risk: manage existing positions before considering new entries.
  if(state.dayKey!==today){state.dayKey=today;state.dayStartEquity=equity();}
  let exits=0;
  for(const [asset,h] of Object.entries({...state.holdings})){
    const p=prices[asset],ret=(p-h.entryPrice)/h.entryPrice;
    h.peakPrice=Math.max(h.peakPrice||h.entryPrice,p);
    if(ret<=-STOP_LOSS){if(sell(asset,p,"Stop-loss 5%"))exits++;}
    else if(ret>=TAKE_PROFIT){if(sell(asset,p,"Take-profit 8%"))exits++;}
    else if(signals[asset].rsi!==null&&signals[asset].rsi>=65){if(sell(asset,p,"RSI exit >=65"))exits++;}
  }
  const dailyPnlBeforeEntry=equity()-state.dayStartEquity;
  const riskAllowed=dailyPnlBeforeEntry>-DAILY_LOSS_LIMIT;
  agent("risk",riskAllowed?"OK":"BLOCKED",riskAllowed?"Έλεγχος ημερήσιας ζημιάς και ορίων θέσεων πέρασε.":"Μπλοκαρίστηκαν νέες αγορές λόγω ημερήσιου ορίου ζημιάς.",{exits,dailyPnlGBP:round(dailyPnlBeforeEntry),dailyLossLimitGBP:DAILY_LOSS_LIMIT,stopLossPct:5,takeProfitPct:8});
  // Agent 5 — Trader: apply exits and at most one new paper entry per cycle.
  let entry=null;
  const investedAfterExits=investedValue();
  if(riskAllowed){
    for(const [asset,s] of candidates){
      const existing=state.holdings[asset]?state.holdings[asset].qty*prices[asset]:0;
      const order=Math.max(0,Math.min(ORDER_SIZE,MAX_POSITION-existing,MAX_INVESTED-investedAfterExits,state.cash));
      if(order>=1){
        const qty=order/s.price;
        state.cash-=order;
        const existingHolding=state.holdings[asset];
        if(existingHolding){
          const oldQty=Number(existingHolding.qty)||0;
          const oldEntry=Number(existingHolding.entryPrice)||s.price;
          existingHolding.qty=oldQty+qty;
          existingHolding.entryPrice=(oldQty*oldEntry+qty*s.price)/existingHolding.qty;
          existingHolding.cost=(Number(existingHolding.cost)||oldQty*oldEntry)+order;
          existingHolding.peakPrice=Math.max(Number(existingHolding.peakPrice)||s.price,s.price);
        }else{
          state.holdings[asset]={qty,entryPrice:s.price,peakPrice:s.price,cost:order};
        }
        record("BUY",asset,qty,s.price,"Oversold pullback: RSI <30 and price within 3% of SMA20");
        entry={asset,amountGBP:round(order),reason:"RSI <30 + SMA20 filter"};
        break;
      }
    }
  }
  agent("trader",entry||exits?"TRADED":"WAIT",entry?"Έκανε μία εικονική αγορά.":exits?"Διαχειρίστηκε τις εξόδους των ανοιχτών θέσεων.":"Δεν υπήρχε έγκυρο σήμα· δεν έγινε εικονική εντολή.",{entry,exits,openPositions:Object.keys(state.holdings)});
  // Agent 7 — Diary: persist the complete account and agent audit trail.
  state.lastRun=now();
  agent("diary","SAVED","Καταγράφει υπόλοιπο, θέσεις, συναλλαγές και αποτελέσματα agents.",{tradeCount:state.trades.length,openPositions:Object.keys(state.holdings).length});
  state.prices=prices;
  state.signals=signals;
  state.equity=round(equity());
  state.dailyPnl=round(state.equity-state.dayStartEquity);
  state.realizedPnl=round(state.realizedPnl);
  state.unrealizedPnl=round(state.equity-INITIAL-state.realizedPnl);
  state.totalPnl=round(state.equity-INITIAL);
  state.equityHistory.push({time:state.lastRun,equity:state.equity});
  state.equityHistory=state.equityHistory.slice(-2000);
  state.mode="PAPER ONLY";
  state.agents={...state.agents,...agentResults};
  state.agentHistory=[...(state.agentHistory||[]),{time:state.lastRun,results:agentResults}].slice(-100);
  const serialized=JSON.stringify(state,null,2)+"\n";
  fs.writeFileSync(STATE_FILE+".tmp",serialized);
  fs.renameSync(STATE_FILE+".tmp",STATE_FILE);
  console.log(JSON.stringify({lastRun:state.lastRun,engineVersion:state.engineVersion,cash:state.cash,equity:state.equity,totalPnl:state.totalPnl,agents:agentResults,trades:state.trades.slice(-3)},null,2));
}
main().catch(err=>{console.error(err);process.exit(1);});
