import { randomUUID } from 'node:crypto'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'

type Purpose = 'coverage' | 'proactive' | 'repair' | 'creative' | 'diary' | 'memory' | 'video' | 'review' | 'schedule'

// Some native adapters use sessionId to route the request. A background job
// gets an opaque ID per call, never the private conversation or contact ID.
export function backgroundSession(purpose: Purpose) {
  return SessionId('companion-' + purpose + '-' + randomUUID())
}

export type GenerationIssue = '服务拒绝' | '超时或取消' | '输出截断' | '返回了工具调用' | '没有有效正文'
export async function isolatedAnswer(
  stream:(options:GenerateOptions)=>AsyncIterable<StreamChunk>,
  purpose:'coverage'|'proactive'|'repair'|'review'|'schedule',
  input:{provider:string;model:string;system:string;user:string;signal:AbortSignal;maxTokens:number},
  issue:(reason:GenerationIssue)=>void,
) {
  const {user,...options}=input
  let text=''
  const stop=(reason:GenerationIssue)=>{issue(reason);return undefined}
  try{
    for await(const part of stream({...options, sessionId:backgroundSession(purpose), tools:[],
      messages:[{role:'user',content:[{type:'text',text:user}]}]})){
      if(options.signal.aborted)return stop('超时或取消')
      if(part.type==='tool-call-delta')return stop('返回了工具调用')
      if(part.type==='text-delta')text+=part.text
      if(text.length>32768)return stop('输出截断')
      if(part.type!=='finish')continue
      const kind=part.reason.kind
      if(kind==='stop')return text.trim()||stop('没有有效正文')
      return stop(kind==='max-tokens'?'输出截断':kind==='tool-calls'?'返回了工具调用':
        kind==='aborted'?'超时或取消':'服务拒绝')
    }
    return stop('没有有效正文')
  }catch{return stop(options.signal.aborted?'超时或取消':'服务拒绝')}
}
