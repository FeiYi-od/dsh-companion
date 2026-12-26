import type {EndpointActionOutcome} from '../../channels/onebot11/transport/transport.ts'
import {dispatchVoice,type VoicePacket} from './chat-voice.ts'

export const voiceInstruction='你可以自己选择这次用文字还是语音。适合亲口说的简短问候、安慰或轻松闲聊可用语音，讲解、资料、需要抄写的内容用文字。尊重对方偏好。若决定发语音，仅在回复最开头加 [[voice]]，若明确要文字加 [[text]]。正文照常写，不描述发送动作。'

export type VoiceChoice='voice'|'text'|undefined
export function readChoice(message:string):{choice:VoiceChoice;text:string}{
  const m=/^\s*\[\[(voice|text)\]\]\s*/iu.exec(message)
  return m?{choice:m[1]!.toLowerCase() as VoiceChoice,text:message.slice(m[0].length)}:{choice:undefined,text:message}
}

export function chooseSpeech(answer:string,request:string,choice:VoiceChoice,spoken=false,proactive=false){
  const text=answer.trim()
  if(!text||text.length>160||/https?:\/\/|www\.|\x60|\[CQ:|验证码|密码|口令|密钥|[0-9]{6}|[^\s@]+@[^\s@]+\./iu.test(text))return false
  if(/(?:不要|别|不用|不想|不能|不方便|不许|停止|拒绝|不[能要]再|不太方便).{0,10}(?:语音|听|出声)|(?:用|发|回|只要|只收|打)(?:个|条|一条)?文字|(?<!不要)(?<!不用)(?<!别)打字|静音|在开会|听不了|听不见/iu.test(request))return false
  if(/(?:想听|发|用|回|说|来|录).{0,8}语音|想听.{0,5}(?:声音|你说)|说给我听/u.test(request))return true
  if(choice!==undefined)return choice==='voice'
  if(spoken)return true
  return proactive&&text.length<=36&&/(?:早上好|早安|晚安|午安|早呀|起床啦|好梦|睡个好觉)/u.test(text)
}

// 通过原有发件箱记录回执，音频和临时权限不落入发件箱或重启重放。
export async function sendChosenVoice(packet:VoicePacket,send:()=>Promise<EndpointActionOutcome>,fallback:()=>Promise<EndpointActionOutcome>){
  let result:EndpointActionOutcome|undefined
  const status=await dispatchVoice(packet,async()=>{result=await send();return result})
  if(status==='fallback')return fallback()
  if(status==='sent'&&result)return result
  return {action:'send_msg',kind:'uncertain' as const,uncertainReason:'bad-envelope' as const,httpStatus:0,status:null,
    retcode:null,echo:null,elapsedMs:0,dataPresent:false}
}
