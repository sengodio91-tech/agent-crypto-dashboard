// Scheduled cloud paper trader. No wallet keys and no real orders.
const fs = require("fs");
const API = "https://api.coingecko.com/api/v3";
const ASSETS = { BTC:"bitcoin", ETH:"ethereum", SUI:"sui", HBAR:"hedera-hashgraph" };
const STATE_FILE = "state.json";
const INITIAL = 100;
const MAX_POSITION = 10;
const ORDER_SIZE = 5;
const MAX_INVESTED = 40;
const DAILY_LOSS_LIMIT = 3;
const STOP_LOSS = 0.05;
const TAKE_PROFIT = 0.08;

const round = n => Math.round(n * 1e8) / 1e8;
const today = new Date().toISOString().slice(0,10);
const state = JSON.parse(fs.readFileSync(STATE_FILE,"utf8"));
state.holdings ||= {};
state.trades ||= [];
state.priceHistory ||= {};
state.cash = Number(state.cash ?? INITIAL);
state.realizedPnl = Number(state.realizedPnl ?? 0);
state.dayKey ||= today;
state.dayStartEquity = Number(state.dayStartEquity ?? INITIAL);
state.lastRun = null;
state.engineVersion = "1.1.0";
const prices = {};
const signals = {};

async function getJson(url) {
  const res = await fetch(url, {headers:{"accept":"application/json"}});
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}
function rsi(values) {
  if(values.length < 15) return null;
  let gain=0, loss=0;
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
function record(side, asset, qty, price, reason) {
  state.trades.push({time:new Date().toISOString(),side,asset,qty:round(qty),price:round(price),value:round(qty*price),reason});
  state.trades=state.trades.slice(-150);
}
function sell(asset, price, reason) {
  const h=state.holdings[asset]; if(!h) return;
  const qty=h.qty;
  state.cash += qty*price;
  state.realizedPnl += qty*price - Number(h.cost ?? qty*h.entryPrice);
  record("SELL",asset,qty,price,reason);
  delete state.holdings[asset];
}
(async()=>{
  const simple=await getJson(API+"/simple/price?ids="+Object.values(ASSETS).join(",")+"&vs_currencies=gbp");
  for(const [asset,id] of Object.entries(ASSETS)){
    const p=simple[id]?.gbp;
    if(!Number.isFinite(p)||p<=0) throw new Error("Missing GBP price for "+asset);
    prices[asset]=p;
    // Build indicators from our own scheduled GBP price samples.
    // This avoids four market_chart calls per run, which were being rate-limited (HTTP 429).
    const hist=state.priceHistory[asset] ||= [];
    hist.push(p);
    state.priceHistory[asset]=hist.slice(-100);
    const vals=state.priceHistory[asset];
    const sma=vals.length>=20?vals.slice(-20).reduce((a,b)=>a+b,0)/20:null;
    signals[asset]={price:p,rsi:rsi(vals),sma};
  }
  // Start the £100 paper account with small, equal starter positions.
  // This makes the portfolio genuinely exposed to live price moves from its first run.
  if(state.trades.length===0 && Object.keys(state.holdings).length===0){
    for(const asset of Object.keys(ASSETS)){
      if(state.cash < ORDER_SIZE) break;
      const price=prices[asset];
      const qty=ORDER_SIZE/price;
      state.cash-=ORDER_SIZE;
      state.holdings[asset]={qty,entryPrice:price,peakPrice:price,cost:ORDER_SIZE};
      record("BUY",asset,qty,price,"Initial diversified paper position");
    }
  }
  if(state.dayKey!==today){state.dayKey=today;state.dayStartEquity=equity();}
  // Manage open positions first: hard stop, take-profit, or overheated RSI.
  for(const [asset,h] of Object.entries({...state.holdings})){
    const p=prices[asset], ret=(p-h.entryPrice)/h.entryPrice;
    h.peakPrice=Math.max(h.peakPrice||h.entryPrice,p);
    if(ret<=-STOP_LOSS) sell(asset,p,"Stop-loss 5%");
    else if(ret>=TAKE_PROFIT) sell(asset,p,"Take-profit 8%");
    else if(signals[asset].rsi!==null&&signals[asset].rsi>=65) sell(asset,p,"RSI exit >=65");
  }
  // Buy a measured oversold pullback: RSI below 30 and price no more than 3% below SMA20.
  // This avoids the contradictory requirement that an oversold price must also be above its average.
  const dailyLoss=equity()-state.dayStartEquity;
  const invested=Object.entries(state.holdings).reduce((sum,[a,h])=>sum+h.qty*prices[a],0);
  if(dailyLoss>-DAILY_LOSS_LIMIT && invested<MAX_INVESTED){
    for(const asset of Object.keys(ASSETS)){
      const s=signals[asset];
      if(!state.holdings[asset] && s.rsi!==null && s.rsi<30 && s.sma!==null && s.price>=s.sma*0.97 && state.cash>=ORDER_SIZE && invested+ORDER_SIZE<=MAX_INVESTED){
        const qty=ORDER_SIZE/s.price;
        state.cash-=ORDER_SIZE;
        state.holdings[asset]={qty,entryPrice:s.price,peakPrice:s.price,cost:ORDER_SIZE};
        record("BUY",asset,qty,s.price,"Oversold pullback: RSI <30 and within 3% of SMA20");
        break; // at most one new position per scheduled run
      }
    }
  }
  state.lastRun=new Date().toISOString();
  state.prices=prices;
  state.signals=signals;
  state.equity=round(equity());
  state.dailyPnl=round(state.equity-state.dayStartEquity);
  state.realizedPnl=round(state.realizedPnl);
  state.unrealizedPnl=round(state.equity-INITIAL-state.realizedPnl);
  state.totalPnl=round(state.equity-INITIAL);
  state.mode="PAPER ONLY";
  const serialized=JSON.stringify(state,null,2)+"\n";
  fs.writeFileSync(STATE_FILE+".tmp",serialized);
  fs.renameSync(STATE_FILE+".tmp",STATE_FILE);
  console.log(JSON.stringify({lastRun:state.lastRun,cash:state.cash,equity:state.equity,dailyPnl:state.dailyPnl,holdings:state.holdings,trades:state.trades.slice(-3)},null,2));
})().catch(err=>{console.error(err);process.exit(1);});
