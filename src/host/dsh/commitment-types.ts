/** UI carries summaries only. Never send route or event keys to a browser or a model. */
export type TaskState='pending'|'running'|'waiting'|'completed'|'deferred'|'cancelled'|'failed'
export type TaskKind='reminder'|'video'|'summary'|'manual'
export type Plan={
  title:string; kind:TaskKind; dueAt:number; reportAt:number; prerequisite:string
  target?:string; episode?:number
}
export type TaskView=Omit<Plan,'target'> & {
  id:string; revision:number; status:TaskState; createdAt:number; updatedAt:number
  attempts:number; reason:string; evidence:string; result:string; sentAt?:number
}
export type Task=TaskView & {
  persona:string; source:string; route:string; target?:string; deliveryKey:string
}
export type TaskAction='cancel'|'retry'|'defer'|'confirm'
export type Outcome={state:'waiting'|'failed';reason:string}|{state:'ready';evidence:string;result:string}
export type Receipt='acked'|'failed'|'uncertain'
export type TaskPort={
  canReport?:(task:Task)=>boolean
  execute:(task:Task,signal:AbortSignal)=>Promise<Outcome>
  deliver:(task:Task,signal:AbortSignal)=>Promise<Receipt>
  allowed:(task:Task)=>boolean
}
