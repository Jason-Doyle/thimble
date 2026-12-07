export function render(inputs,rows){
 const byId=new Map(inputs.map(input=>[input.id,input]));
 const header=["inputId","kind","mutation","path","fanout","admitted","product","oracle","expectedAccepted","accepted","correct","remoteAttempts","publications","persistentSets","callers","lockProvider","cleanupEmpty","globalsRestored"];
 const csv=[header,...rows.map(row=>{
  const input=byId.get(row.inputId),o=input.observation,s=o.spec,w=o.work.exercise;
  return[input.id,input.kind,input.mutation??"",s.path,s.fanout,s.admitted,s.product,row.oracle,Number(input.valid),Number(row.accepted),Number(row.correct),w.remoteAttempts,w.publications,w.persistentSets,o.outcomes.length,o.binding.lockProvider,Number(o.cleanup.empty),Number(o.cleanup.restored)];
 })].map(row=>row.join(",")).join("\n")+"\n";
 const decisions=graph("Logout oracle classification accuracy",["valid","invalid"],["legacy","lifecycle"],(kind,oracle)=>rows.filter(row=>row.oracle===oracle&&byId.get(row.inputId).valid===(kind==="valid")&&row.correct).length,"Correct classification of36 real valid inputs and54 labelled synthetic faults.","Oracle decisions, not runtime performance; fault observations are not product executions.");
 const admissions=graph("Remote attempts under explicit admission schedules",["fanout2","fanout8"],["historical-p20","qualified-p20"],(kind,product)=>inputs.filter(input=>input.kind==="actual"&&input.observation.spec.fanout===Number(kind.slice(6))&&input.observation.spec.product===product).reduce((sum,input)=>sum+input.observation.work.exercise.remoteAttempts,0),"Archived product variants under controlled cancellation; no P29 production code change.","Scheduled interface counts, not a P29 performance comparison, CPU, heap, latency or throughput.");
 return{csv,decisions,admissions};
}
function graph(title,groups,series,count,description,limit){
 const values=groups.flatMap(group=>series.map(arm=>count(group,arm))),maximum=Math.max(1,...values);
 return[
  '<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="360" viewBox="0 0 1000 360" role="img">',
  `<title>${title}</title>`,`<desc>${description}</desc>`,`<text x="10" y="24" font-size="18">${title}</text>`,
  `<text x="10" y="48" font-size="12">Blue: ${series[0]}. Green: ${series[1]}.</text>`,
  ...groups.flatMap((group,index)=>series.map((arm,n)=>`<rect data-group="${group}" data-series="${arm}" data-count="${count(group,arm)}" x="340" y="${90+index*70+n*16}" width="${(count(group,arm)/maximum*600).toFixed(2)}" height="12" fill="${n?"#24834b":"#4267a4"}"/><text x="10" y="${102+index*70+n*16}" font-size="12">${group}: ${arm} ${count(group,arm)}</text>`)),
  `<text x="10" y="320" font-size="12">${limit}</text>`,"</svg>\n",
 ].join("\n");
}
