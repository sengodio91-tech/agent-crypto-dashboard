// Historical paper-strategy test. Read-only: never changes the live paper account.
const ASSETS = ["BTCUSDT","ETHUSDT","SOLUSDT","SUIUSDT","HBARUSDT","XRPUSDT","LINKUSDT","AVAXUSDT","DOGEUSDT","LTCUSDT"];
const BASE = "https://api.binance.com/api/v3/klines";
const FEE = 0.001, SLIPPAGE = 0.0005, INITIAL = 100;
const round = n => Math.round(n * 1e8) / 1e8;
function rsiAt(c, i, period=14) {
  if (i < period) return null;
  let gains=0, losses=0;
  for(let k=i-period+1;k<=i;k++){const d=c[k]-c[k-1];if(d>0)gains+=d;else losses-=d;}
  if(losses===0)return 100;
  return 100-100/(1+gains/losses);
}
function sma(a,i,n,key=x=>x){if(i<n-1)return null;let s=0;for(let k=i-n+1;k<=i;k++)s+=key(a[k]);return s/n;}
async function candles(symbol) {
  const r=await fetch(BASE+"?symbol="+symbol+"&interval=4h&limit=1000",{signal:AbortSignal.timeout(20000)});
  if(!r.ok)throw new Error(symbol+" Binance HTTP "+r.status);
  return (await r.json()).map(k=>({t:k[0],o:+k[1],h:+k[2],l:+k[3],c:+k[4],v:+k[5]}));
}
function simulate(data, variant) {
  const trades=[];let cash=INITIAL,qty=0,entry=0,entryCost=0,peak=0,curve=[];
  for(let i=50;i<data.length;i++){
    const b=data[i], closes=data.slice(0,i+1).map(x=>x.c);
    const r=rsiAt(closes,closes.length-1), ma20=sma(data,i,20,x=>x.c), ma50=sma(data,i,50,x=>x.c), vol20=sma(data,i,20,x=>x.v);
    if(qty>0){
      peak=Math.max(peak,b.c);
      const ret=(b.c-entry)/entry;
      let reason=null;
      if(b.l<=entry*0.95)reason="stop-loss 5%";
      else if(b.h>=entry*1.08)reason="take-profit 8%";
      else if(r!==null&&r>=65)reason="RSI exit >=65";
      else if(i-entryIndex>=72)reason="time exit 12 days";
      if(reason){
        // Conservative OHLC execution: stop/take prices when crossed; otherwise close.
        let raw=reason==="stop-loss 5%"?entry*0.95:reason==="take-profit 8%"?entry*1.08:b.c;
        const proceeds=qty*raw*(1-SLIPPAGE)*(1-FEE);
        const pnl=proceeds-entryCost;cash+=proceeds;
        trades.push({time:b.t,pnl:round(pnl),returnPct:round(pnl/entryCost*100),reason});
        qty=0;entry=0;entryCost=0;
      }
    }
    if(qty===0 && r!==null && r<35 && Math.abs(b.c-ma20)/ma20<=0.04){
      const trendOK=ma50!==null&&b.c>ma50;
      const volumeOK=vol20!==null&&b.v>vol20;
      if(variant==="trend-volume"&&(!trendOK||!volumeOK)) { curve.push({t:b.t,equity:cash}); continue; }
      const spend=Math.min(5,cash);
      if(spend>=1){const fill=b.c*(1+SLIPPAGE);qty=spend/(fill*(1+FEE));entry=fill;entryCost=spend;cash-=spend;entryIndex=i;}
    }
    const equity=cash+(qty?qty*b.c:0);curve.push({t:b.t,equity});
  }
  const last=data[data.length-1];
  if(qty>0){const proceeds=qty*last.c*(1-SLIPPAGE)*(1-FEE);trades.push({time:last.t,pnl:round(proceeds-entryCost),returnPct:round((proceeds-entryCost)/entryCost*100),reason:"end of test"});cash+=proceeds;qty=0;}
  const wins=trades.filter(t=>t.pnl>0),losses=trades.filter(t=>t.pnl<0);
  const gp=wins.reduce((s,t)=>s+t.pnl,0),gl=Math.abs(losses.reduce((s,t)=>s+t.pnl,0));
  let max=INITIAL,dd=0;for(const p of curve){max=Math.max(max,p.equity);dd=Math.max(dd,(max-p.equity)/max*100);}
  return {endingEquity:round(cash),netPnl:round(cash-INITIAL),returnPct:round((cash/INITIAL-1)*100),closedTrades:trades.length,winRatePct:trades.length?round(wins.length/trades.length*100):0,profitFactor:gl?round(gp/gl):(gp?null:0),expectancyGBP:trades.length?round(trades.reduce((s,t)=>s+t.pnl,0)/trades.length):0,maxDrawdownPct:round(dd),trades};
}
let entryIndex=0;
async function runBacktest(){
  const fetched=await Promise.all(ASSETS.map(async symbol=>({symbol,data:await candles(symbol)})));
  const start=Math.max(...fetched.map(x=>x.data[0].t)),end=Math.min(...fetched.map(x=>x.data[x.data.length-1].t));
  const results=[];
  for(const item of fetched){
    const data=item.data.filter(x=>x.t>=start&&x.t<=end);
    results.push({asset:item.symbol.replace("USDT",""),bars:data.length,baseline:simulate(data,"baseline"),trendVolume:simulate(data,"trend-volume"),buyHoldPct:round((data.at(-1).c/data[0].c-1)*100)});
  }
  const aggregate=key=>{
    const rows=results.map(x=>x[key]),trades=rows.flatMap(x=>x.trades),wins=trades.filter(t=>t.pnl>0),losses=trades.filter(t=>t.pnl<0),gp=wins.reduce((s,t)=>s+t.pnl,0),gl=Math.abs(losses.reduce((s,t)=>s+t.pnl,0));
    return {assets:rows.length,startingCapitalGBP:INITIAL*rows.length,netPnlGBP:round(rows.reduce((s,x)=>s+x.netPnl,0)),averageReturnPct:round(rows.reduce((s,x)=>s+x.returnPct,0)/rows.length),closedTrades:trades.length,winRatePct:trades.length?round(wins.length/trades.length*100):0,profitFactor:gl?round(gp/gl):(gp?null:0),maxDrawdownPct:round(rows.reduce((s,x)=>s+x.maxDrawdownPct,0)/rows.length)};
  };
  return {generatedAt:new Date().toISOString(),source:"Binance public spot klines",timeframe:"4h",barsPerAsset:1000,assets:ASSETS.length,periodStart:new Date(start).toISOString(),periodEnd:new Date(end).toISOString(),costModel:{feePctPerSide:FEE*100,slippagePctPerSide:SLIPPAGE*100,roundTripApproxPct:round(2*(FEE+SLIPPAGE)*100)},method:"Independent £100 simulation per asset; £5 entries; RSI14 <35 and within 4% of SMA20; 5% stop, 8% target, RSI65 exit, 12-day time exit. Variant adds close above SMA50 and volume above 20-bar average. Conservative OHLC fills.",baselineSummary:aggregate("baseline"),trendVolumeSummary:aggregate("trendVolume"),perAsset:results};
}
module.exports={runBacktest};
