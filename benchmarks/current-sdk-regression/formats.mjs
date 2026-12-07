export function render(inputs,rows){
 const byId=new Map(inputs.map(input=>[input.id,input])),metrics=["remoteAttempts","publications","persistentSets","delegateCalls","cacheGets"];
 const header=["inputId","kind","fault","recipe","path","fanout","oracle","expectedAccepted","accepted","correct",...metrics,"outcomes","lockProvider","cleanupEmpty","restored"];
 const csv=[header,...rows.map(row=>{
  const input=byId.get(row.inputId),o=input.observation,s=o.spec;
  return[input.id,input.kind,input.fault??"",s.recipe,s.path,s.fanout,row.oracle,Number(input.valid),Number(row.accepted),Number(row.correct),...metrics.map(metric=>o.work.exercise[metric]),o.outcomes.length,o.lockProvider,Number(o.cleanup.empty),Number(o.cleanup.restored)];
 })].map(row=>row.join(",")).join("\n")+"\n";
 const groups=["valid","faults"],series=["legacy-qualified-browser","current-shared"],count=(group,oracle)=>rows.filter(row=>row.oracle===oracle&&byId.get(row.inputId).valid===(group==="valid")&&row.correct).length,maximum=Math.max(1,...groups.flatMap(group=>series.map(oracle=>count(group,oracle))));
 const decisions=[
  '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="360" viewBox="0 0 1000 360" role="img">',
  "<title>Current-observation assertion accuracy</title>","<desc>48 current-SDK observations and six labelled synthetic faults; both assertions consume identical inputs.</desc>",
  '<text x="10" y="24" font-size="18">Current-observation assertion accuracy</text>',
  '<text x="10" y="48" font-size="12">Blue: legacy qualified browser assertions. Green: shared current assertions.</text>',
  ...groups.flatMap((group,index)=>series.map((oracle,n)=>`<rect data-group="${group}" data-oracle="${oracle}" data-count="${count(group,oracle)}" x="350" y="${90+index*70+n*16}" width="${(count(group,oracle)/maximum*600).toFixed(2)}" height="12" fill="${n?"#24834b":"#4267a4"}"/><text x="10" y="${102+index*70+n*16}" font-size="12">${group}: ${oracle} ${count(group,oracle)}</text>`)),
  '<text x="10" y="320" font-size="12">Synthetic faults are not product incidents; this is assertion sensitivity, not production performance.</text>',"</svg>\n",
 ].join("\n");
 const recipes=["publication-gap","remote-overlap","sequential-cold","warm-hit","different-keys","different-clients","remote-failure-retry","logout-during-fill"],workMetrics=["remoteAttempts","publications"],total=(recipe,metric)=>inputs.filter(input=>input.kind==="actual"&&input.observation.spec.recipe===recipe).reduce((sum,input)=>sum+input.observation.work.exercise[metric],0),workMax=Math.max(1,...recipes.flatMap(recipe=>workMetrics.map(metric=>total(recipe,metric))));
 const work=[
  '<svg xmlns="http://www.w3.org/2000/svg" width="1100" height="700" viewBox="0 0 1100 700" role="img">',
  "<title>Current-SDK exercise interfaces</title>","<desc>Six actual current-source cases per recipe. Synthetic faults are excluded.</desc>",
  '<text x="10" y="24" font-size="18">Current-SDK exercise interfaces</text>',
  '<text x="10" y="48" font-size="12">Blue: remote requests. Green: completed publications. No saved-SDK performance comparison.</text>',
  ...recipes.flatMap((recipe,index)=>workMetrics.map((metric,n)=>`<rect data-recipe="${recipe}" data-metric="${metric}" data-count="${total(recipe,metric)}" x="380" y="${85+index*60+n*14}" width="${(total(recipe,metric)/workMax*650).toFixed(2)}" height="11" fill="${n?"#24834b":"#4267a4"}"/><text x="10" y="${97+index*60+n*14}" font-size="12">${recipe}: ${metric} ${total(recipe,metric)}</text>`)),
  '<text x="10" y="650" font-size="12">Recorded interfaces, not latency, throughput, heap or production savings.</text>',"</svg>\n",
 ].join("\n");
 return{csv,decisions,work};
}
