// Read-only historical backtest. Uses completed 4h Binance spot candles only.
const ASSETS = ["BTCUSDT","ETHUSDT","SOLUSDT","SUIUSDT","HBARUSDT","XRPUSDT","LINKUSDT","AVAXUSDT","DOGEUSDT","LTCUSDT"];
const BASE = "https://api.binance.com/api/v3/klines";
const FEE = 0.001, SLIPPAGE = 0.0005, INITIAL = 100, ORDER = 5;
const round = n => Math.round(n * 1e8) / 1e8;
const avg = xs => xs.length ? xs.reduce((a,b)=>a+b,0)/xs.length : null;
function sma(values, end, n) { return end+1<n ? null : avg(values.slice(end-n+1,end+1)); }
function rsi(values, end, n=14) {
  if(end<n) return null;
  let up=0,down=0;
  for(let j=end-n+1;j<=end;j++){const d=values[j]-values[j-1];if(d>0)up+=d;else down-=d;}
  if(down===0)return 100;
  if(up===0)return 0;
  return 100-100/(1+up/down);
}
async function candles(symbol) {
  const response=await fetch(BASE+"?symbol="+symbol+"&interval=4h&limit=1000",{signal:AbortSignal.timeout(25000)});
  if(!response.ok)throw new Error(symbol+" Binance HTTP "+response.status);
  const raw=await response.json();
  if(!Array.isArray(raw)||raw.length<200)throw new Error(symbol+" returned insufficient candles");
  const now=Date.now();
  return raw.filter(k=>Number(k[6])<now).map(k=>({t:+k[0],o:+k[1],h:+k[2],l:+k[3],c:+k[4],v:+k[5]}));
}
function metrics(trades, curve, ending) {
  const wins=trades.filter(t=>t.pnl>0), losses=trades.filter(t=>t.pnl<0);
  const grossWin=wins.reduce((s,t)=>s+t.pnl,0),grossLoss=Math.abs(losses.reduce((s,t)=>s+t.pnl,0));
  let peak=INITIAL,maxDD=0;
  for(const point of curve){peak=Math.max(peak,point.equity);maxDD=Math.max(maxDD,(peak-point.equity)/peak*100);}
  return {endingEquityGBP:round(ending),netPnlGBP:round(ending-INITIAL),returnPct:round((ending/INITIAL-1)*100),
    closedTrades:trades.length,winRatePct:trades.length?round(wins.length/trades.length*100):0,
    profitFactor:grossLoss?round(grossWin/grossLoss):(grossWin?null:0),
    expectancyGBP:trades.length?round(avg(trades.map(t=>t.pnl))):0,maxDrawdownPct:round(maxDD),trades};
}
function simulate(data, testStart, variant) {
  let cash=INITIAL,qty=0,entryCost=0,entryPrice=0,entryBar=0;
  const trades=[],curve=[];
  for(let i=testStart;i<data.length;i++){
    const signal=i-1, closes=data.map(x=>x.c), volumes=data.map(x=>x.v), bar=data[i];
    const r=rsi(closes,signal),m20=sma(closes,signal,20),m50=sma(closes,signal,50),m50old=sma(closes,signal-5,50),v20=sma(volumes,signal,20);
    if(qty>0){
      let reason=null,rawExit=null;
      if(bar.l<=entryPrice*0.95){reason="stop-loss 5%";rawExit=entryPrice*0.95;}
      else if(bar.h>=entryPrice*1.08){reason="take-profit 8%";rawExit=entryPrice*1.08;}
      else if(r!==null&&r>=65){reason="RSI exit >=65";rawExit=bar.o;}
      else if(i-entryBar>=72){reason="time exit 12 days";rawExit=bar.o;}
      if(reason){
        const proceeds=qty*rawExit*(1-SLIPPAGE)*(1-FEE),pnl=proceeds-entryCost;
        cash+=proceeds;trades.push({time:new Date(bar.t).toISOString(),pnl:round(pnl),returnPct:round(pnl/entryCost*100),reason});
        qty=0;entryCost=0;entryPrice=0;
      }
    }
    if(qty===0&&r!==null&&m20&&r<35&&Math.abs(closes[signal]-m20)/m20<=0.04){
      const trendOK=m50!==null&&m50old!==null&&closes[signal]>m50&&m50>m50old;
      const volumeOK=v20!==null&&volumes[signal]>v20;
      if(variant==="baseline"||(trendOK&&volumeOK)){
        const spend=Math.min(ORDER,cash);
        if(spend>=1){const fill=bar.o*(1+SLIPPAGE);qty=spend/(fill*(1+FEE));entryPrice=fill;entryCost=spend;cash-=spend;entryBar=i;}
      }
    }
    curve.push({equity:cash+(qty?qty*bar.c:0)});
  }
  if(qty>0){
    const last=data[data.length-1],proceeds=qty*last.c*(1-SLIPPAGE)*(1-FEE),pnl=proceeds-entryCost;
    cash+=proceeds;trades.push({time:new Date(last.t).toISOString(),pnl:round(pnl),returnPct:round(pnl/entryCost*100),reason:"end of test"});
  }
  return metrics(trades,curve,cash);
}
function buyHold(data,start) {
  const first=data[start].o*(1+SLIPPAGE),units=INITIAL/(first*(1+FEE));
  const last=data[data.length-1].c,ending=units*last*(1-SLIPPAGE)*(1-FEE);
  return {endingEquityGBP:round(ending),netPnlGBP:round(ending-INITIAL),returnPct:round((ending/INITIAL-1)*100)};
}
async function runBacktest(){
  const fetched=await Promise.all(ASSETS.map(async symbol=>({symbol,data:await candles(symbol)})));
  const commonStart=Math.max(...fetched.map(x=>x.data[0].t));
  const commonEnd=Math.min(...fetched.map(x=>x.data[x.data.length-1].t));
  const aligned=fetched.map(x=>({symbol:x.symbol,data:x.data.filter(b=>b.t>=commonStart&&b.t<=commonEnd)}));
  const minBars=Math.min(...aligned.map(x=>x.data.length));
  if(minBars<200)throw new Error("Not enough aligned completed 4h candles across all assets");
  const split=Math.floor(minBars*0.70),testStart=Math.max(60,split);
  const perAsset=aligned.map(({symbol,data})=>{
    const base=simulate(data,testStart,"baseline"),filtered=simulate(data,testStart,"filtered");
    return {asset:symbol.replace("USDT",""),bars:data.length,baseline:base,trendVolume:filtered,buyAndHold:buyHold(data,testStart)};
  });
  const summary=key=>{
    const rows=perAsset.map(x=>x[key]),totalTrades=rows.flatMap(x=>x.trades||[]);
    const winners=totalTrades.filter(t=>t.pnl>0),losers=totalTrades.filter(t=>t.pnl<0);
    const gw=winners.reduce((s,t)=>s+t.pnl,0),gl=Math.abs(losers.reduce((s,t)=>s+t.pnl,0));
    return {independentAccounts:rows.length,startingCapitalGBP:INITIAL*rows.length,netPnlGBP:round(rows.reduce((s,x)=>s+x.netPnlGBP,0)),
      averageReturnPct:round(avg(rows.map(x=>x.returnPct))),closedTrades:totalTrades.length,
      winRatePct:totalTrades.length?round(winners.length/totalTrades.length*100):0,
      profitFactor:gl?round(gw/gl):(gw?null:0),averageMaxDrawdownPct:round(avg(rows.map(x=>x.maxDrawdownPct||0)))};
  };
  return {generatedAt:new Date().toISOString(),source:"Binance public spot klines",timeframe:"4h",completedCandlesOnly:true,
    assets:perAsset.length,barsPerAsset:minBars,periodStart:new Date(aligned[0].data[0].t).toISOString(),
    outOfSampleStart:new Date(aligned[0].data[testStart].t).toISOString(),periodEnd:new Date(commonEnd).toISOString(),
    split:"First 70% warm-up/history; final 30% chronological out-of-sample test. No parameter tuning performed.",
    costModel:{feePctPerSide:FEE*100,slippagePctPerSide:SLIPPAGE*100,approxRoundTripPct:round(2*(FEE+SLIPPAGE)*100)},
    execution:"Signal uses previous completed 4h candle; entry/market exits at next candle open; stop/target use conservative OHLC ordering (stop first if both touched).",
    strategy:"£100 independent account per asset; £5 entries; RSI14 <35 and within 4% of SMA20; 5% stop, 8% target, RSI65 exit, 12-day time exit. Filtered variant also requires previous close above rising SMA50 and volume above prior 20-bar average.",
    baselineSummary:summary("baseline"),trendVolumeSummary:summary("trendVolume"),
    buyAndHoldAverageReturnPct:round(avg(perAsset.map(x=>x.buyAndHold.returnPct))),perAsset};
}
module.exports={runBacktest};
