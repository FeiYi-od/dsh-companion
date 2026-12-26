import type { CustomOutcome } from './model-custom.ts'

/** Only return fixed messages. Never expose a server body, player URL or credential. */
export function videoAccessFailure(code:unknown, source:string):string|undefined {
  switch(String(code)){
    case '401': return source+'要求登录或授权（HTTP 401）'
    case '403': return source+'拒绝访问（HTTP 403）'
    case '412': case '-412': case '-352': return source+'要求安全验证'
    case '-101': case 'NOT_LOGGED_IN': case 'LOGIN_REQUIRED': return source+'要求登录'
    case '-403': case 'FORBIDDEN': return source+'拒绝访问（403）'
    case '429': return source+'限流（HTTP 429）'
  }
}

export function terminalVideoFailure(reason:string) {
  return /登录|授权|验证|拒绝访问|拒绝生成|安全过滤|限流|内容受限|付费|已删除|视频源、标题或时长变化|播放页发生变化|\b(?:401|403|412|429)\b(?!\.\d)/iu.test(reason)
}

export function videoExceptionDenial(error:unknown,source:string) {
  if(!(error instanceof Error))return
  const status=/\b(401|403|412|429)\b/u.exec(error.message)?.[1]
  if(status)return videoAccessFailure(status,source)
  if(/登录|login required|unauthorized/iu.test(error.message))return source+'要求登录或授权'
  if(/验证|captcha/iu.test(error.message))return source+'要求安全验证'
  if(/forbidden|拒绝访问/iu.test(error.message))return source+'拒绝访问'
}

const object=(v:unknown):Record<string,unknown>=>v && typeof v==='object'?v as Record<string,unknown>:{}

/** Strict video-only parser. Nullable/empty tool_calls are common in compatible responses. */
export function videoModelOutcome(payload:unknown):CustomOutcome{
  const fail=(reason:string,retryable=false):CustomOutcome=>({ok:false,reason:'视频模型'+reason,retryable})
  const body=object(payload)
  const access=videoAccessFailure(body['status']??body['code'],'视频模型')
  if(access)return {ok:false,reason:access,retryable:false}
  if(body['error']){
    const error=object(body['error'])
    const status=error['status']??error['code']??body['status']
    const reason=videoAccessFailure(status,'视频模型')
    if(reason)return {ok:false,reason,retryable:false}
    const code=String(error['code']??error['type']??'')
    const message=String(error['message']??body['error']).slice(0,500)
    if(/\b403\b|forbidden/iu.test(message))return fail('拒绝访问（403）')
    if(/\b401\b|未登录|请先登录|unauthorized/iu.test(message))return fail('要求登录或授权')
    if(/\b429\b|rate limit/iu.test(message))return fail('限流')
    if(/auth|api_key|permission|forbidden/iu.test(code))return fail('拒绝授权')
    if(/rate_limit|quota/iu.test(code))return fail('限流或额度不足')
    if(/content_filter|safety/iu.test(code))return fail('安全过滤')
    return fail('返回错误对象',/^5\d\d$|server_error|timeout/iu.test(String(status??code)))
  }
  const choices=body['choices']
  if(!Array.isArray(choices)||!choices.length)return fail('响应缺少候选结果（choices）',true)
  const choice=object(choices[0])
  const message=object(choice['message'])
  const finish=choice['finish_reason']
  const tools=message['tool_calls']
  if(message['refusal'])return fail('拒绝生成')
  if(finish==='content_filter'||finish==='safety')return fail('安全过滤')
  if(finish==='tool_calls'||finish==='function_call'||message['function_call']||
    (tools!=null && (!Array.isArray(tools)||tools.length)))return fail('返回了工具调用')
  if(finish==='length'||finish==='max_tokens')return fail('输出截断（length）',true)
  if(finish==null || finish==='')return fail('缺少结束标记（finish_reason）',true)
  if(finish!=='stop')return fail('异常结束（非 stop）',finish==='error')
  if(!choice['message'])return fail('响应缺少 message',true)
  const content=message['content']
  let text=''
  if(typeof content==='string')text=content
  else if(Array.isArray(content)){
    for(const part of content){
      const block=object(part)
      if(block['type']==='refusal')return fail('拒绝生成')
      if(!['text','output_text'].includes(String(block['type'])) || typeof block['text']!=='string')
        return fail('返回了不支持的内容格式')
      text+=block['text']
    }
  }else if(content!=null)return fail('返回了不支持的内容格式')
  if(!text.trim())return fail(message['reasoning_content']||message['reasoning']?'仅返回推理，无正文':'正文为空',true)
  if(/^\s*(?:<think>|<reasoning>)/iu.test(text))return fail('正文包含未分离的推理',true)
  return {ok:true,text}
}

export function videoModelReason(reason:string){
  const status=/^端点返回 (\d{3})$/u.exec(reason)?.[1]
  return videoAccessFailure(status,'视频模型') ?? (reason.startsWith('视频模型')?reason:
    reason.includes('超时')?'视频模型请求超时':status?'视频模型请求失败（HTTP '+status+'）':
    reason.startsWith('连不上')?'视频模型连接失败':'视频模型请求或配置异常')
}

export function retryVideoModel(result:CustomOutcome){
  return !result.ok && result.retryable && !terminalVideoFailure(result.reason) &&
    /^(?:视频模型|端点返回 5\d\d|连接自定义端点超时|连不上自定义端点)/u.test(result.reason)
}

export function playbackStatus(){
  let reason=''
  return {
    onIncomplete:(label:string)=>{
      if(!reason || (!terminalVideoFailure(reason) && terminalVideoFailure(label)))reason=label
      else if(!terminalVideoFailure(reason) && label.startsWith('视频模型') && !reason.includes(label))
        reason+='，抽帧时'+label
    },
    stopped:()=>terminalVideoFailure(reason),
    segmentFailed:()=>/^第 \d+ 段|^视频模型.*（\d+\.\d+–\d+\.\d+ 秒）/u.test(reason),
    explain:(fallback:string)=>terminalVideoFailure(reason)?'未看完，'+reason+'，本次已终止':
      reason?'未看完，'+reason+'。'+fallback.replace(/^未看完，/u,''):fallback,
  }
}
