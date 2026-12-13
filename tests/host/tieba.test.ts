import assert from 'node:assert/strict'
import test from 'node:test'
import { createTiebaClient, type TiebaInbound } from '../../src/channels/tieba/channel-client.ts'
import { isGroupInboundMessage, isOwnedInboundSession } from '../../src/index.ts'

test('only verified mentions from this account reach public thread handling', async t => {
  const conversation = 'tieba:thread:21:5'
  assert.equal(isGroupInboundMessage({conversation}), true)
  assert.equal(isOwnedInboundSession({conversation,platform:'tieba',senderId:'7'},['7']),false)
  const received: TiebaInbound[] = []
  const sent: unknown[] = []
  const ack = Promise.withResolvers<unknown>()
  const row = {seq:1, id:'example', senderId:'7', senderName:'用户', text:'好久不见', conversation, atMe:true,
    at:new Date().toISOString()}
  const client = createTiebaClient({
    onMessage: async message => { received.push(message) },
    fetch: async (url,options) => {
      const path = new URL(String(url)).pathname
      const reply = (data:unknown) => Response.json({ok:true, data})
      if (path==='/state') return reply({channel:'tieba', loggedIn:true, uid:'5', enabled:true, mode:'mentions'})
      if (path==='/messages') return reply({uid:'5',seq:5,messages:[
        row,{...row,seq:2,atMe:false},{...row,seq:3,senderId:'5'},
        {...row,seq:4,conversation:'tieba:thread:21:9'},{...row,seq:5,conversation:'qq:dm:5'},
      ]})
      const body = JSON.parse(String(options?.body))
      if (path==='/ack') { ack.resolve(body); return reply(body) }
      sent.push(body)
      return reply({status:'acked'})
    },
  })
  t.after(() => client.stop())
  client.start()
  assert.deepEqual(await ack.promise,{uid:'5',seq:5})
  assert.deepEqual(received.map(x=>x.conversation),[conversation])
  assert.equal((await client.send({conversation:'tieba:thread:21:9',text:'更新后的消息'})).ok,false)
  assert.equal((await client.send({conversation,text:'更新后的消息'})).ok,true)
  assert.deepEqual(sent,[{uid:'5',conversation,text:'更新后的消息'}])
})
