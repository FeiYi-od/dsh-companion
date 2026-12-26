export type RecallEvent = { id:string; at:number; platform:string; role:'user'|'assistant'|'share'; text:string; source?:string; turn?:string; quoted?:boolean }
export type TopicQuery = { text:string; start?:number; end?:number; platform?:string; sourcePlatform?:string; role?:'user'|'assistant'|'share'; explicitTime?:boolean; followup?:boolean; ordinal?:number }
export type RecallTopic = { query:TopicQuery; events:RecallEvent[]; ambiguous:boolean }
// at、start、end 都是 ms，范围 [start,end)。platform 为 qq wechat bilibili 等小写规范名，turn 仅同轮强关联用。ordinal 从1开始。
