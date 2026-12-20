import type {PlatformInbound} from './deferred-delivery.ts'

/** 此字段只允许直接写给角色的文本，不能回退到卡片或模型用的对话拼接结果。 */
export function directHomeText(message:PlatformInbound):string{
  if(('media' in message&&message.media?.length)||('quoteId' in message&&message.quoteId))return ''
  if(message.platform==='qq-napcat'||message.platform==='qq-snowluma')return message.ownerActionText??''
  if(message.platform==='tieba'||(message.platform==='wechat'&&message.replyToMsgId))return ''
  if(message.raw&&typeof message.raw==='object'){
    const raw=message.raw as Record<string,unknown>
    if(raw.quoteId||raw.replyToMsgId||raw.replyTo||raw.quote||raw.referMsg||raw.quotedMessage)return ''
    if(message.platform==='wechat'){
      const type=raw.msgType??raw.MsgType
      if(type!==undefined&&String(type)!=='1'&&type!=='text')return ''
    }
  }
  return message.text
}
