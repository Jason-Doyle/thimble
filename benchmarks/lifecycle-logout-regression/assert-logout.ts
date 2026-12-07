export type Product = "historical-p20" | "qualified-p20";
export type LogoutObservation = {
  fatal: unknown;
  cleanup: {empty:boolean;restored:boolean};
  inputsUnchanged: boolean;
  ownership: {detached:boolean};
  work: {exercise:{remoteAttempts:number;publications:number;persistentSets:number}};
  outcomes: Array<{caller:number;owner:number;round:number;status:string;error?:{name:string;message:string;status:number|null}}>;
};

export function assertLogoutContract(observation:LogoutObservation,fanout:number,product:Product):void {
  const require=(condition:boolean,message:string)=>{if(!condition)throw new Error(message)};
  require(observation.fatal===null,"Logout fixture failed");
  require(observation.cleanup.empty&&observation.cleanup.restored,"Logout cleanup failed");
  require(observation.inputsUnchanged&&observation.ownership.detached,"Logout changed fixture inputs or ownership");
  const work=observation.work.exercise;
  require(Number.isInteger(work.remoteAttempts)&&work.remoteAttempts>=1&&
    (product==="historical-p20"?work.remoteAttempts<=fanout:work.remoteAttempts===1),"Invalid logout remote-attempt count");
  require(work.publications===0&&work.persistentSets===0,"Logout published cache data");
  require(observation.outcomes.length===fanout,"Missing logout caller outcome");
  const callers=new Set<number>();
  for(const outcome of observation.outcomes){
    require(Number.isInteger(outcome.caller)&&outcome.caller>=0&&outcome.caller<fanout&&!callers.has(outcome.caller),"Invalid or duplicate logout caller");
    callers.add(outcome.caller);
    require(outcome.owner===0&&outcome.round===0,"Unexpected logout caller owner or round");
    require(outcome.status==="rejected"&&outcome.error?.name==="Error"&&
      outcome.error.message==="ThimbleDB client is logged out"&&outcome.error.status===null,"Caller did not reject with the logout error");
  }
}
