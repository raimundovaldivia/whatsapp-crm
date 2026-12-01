const {test}=require('node:test');
const assert=require('node:assert/strict');
const {PGlite}=require('@electric-sql/pglite');
const {load}=require('./helpers.cjs');

test('collection messages identify the order, delivery date and amount',()=>{
 const collection=load('src/services/payment-collection.js');
 const order={id:'1042',order_label:'#1042',customer_name:'MARÍA INÉS',total_price:40000,delivered_at:'2026-09-24T15:00:00.000Z'};
 assert.equal(collection.orderReference(order),'#1042 (entregado el 24 de septiembre de 2026)');
 const message=collection.buildChargeMessage(order,{template:'Hola {nombre}: pedido {pedido}, total {total}, entrega {fecha_entrega}.',bankDetails:''});
 assert.equal(message,'Hola María: pedido #1042 (entregado el 24 de septiembre de 2026), total $40.000, entrega 24 de septiembre de 2026.');
 const grouped=collection.buildGroupedOrder([
  order,
  {id:'1043',source:'bot',order_label:'#1043',customer_name:'MARÍA INÉS',total_price:20000,delivered_at:'2026-09-25T15:00:00.000Z'},
 ]);
 assert.equal(grouped.total_price,60000);
 assert.match(collection.buildVoucherRequestMessage(grouped),/#1042.*#DR-1043.*\$60\.000/s);
 assert.doesNotMatch(collection.buildVoucherRequestMessage(grouped),/datos bancarios/i);
 assert.match(collection.buildChargeMessage(grouped,{template:'Pedidos {pedido}; total {total}.',bankDetails:'Banco de prueba'}),/#1042.*#DR-1043.*\$60\.000.*Banco de prueba/s);
 const range=collection.normalizeChargeDateRange({from:'2026-10-01',to:'2026-10-31'});
 assert.equal(range.from,'2026-10-01');assert.equal(range.to,'2026-10-31');
 assert.throws(()=>collection.normalizeChargeDateRange({from:'2026-02-30'}),/fecha válida/);
 assert.throws(()=>collection.normalizeChargeDateRange({from:'2026-10-02',to:'2026-10-01'}),/posterior/);
});

test('pending charges apply the business date range and organization isolation',async()=>{
 const engine=new PGlite();
 const query=async(sql,params)=>{const r=params?.length?await engine.query(sql,params):(await engine.exec(sql)).at(-1);return {...r,rowCount:r.affectedRows??r.rows?.length??0};};
 class Pool{query(...args){return query(...args)} async connect(){return {query,release(){}}} async end(){}}
 try{
  const setup=load('src/db/setup.js',{pg:{Pool}});await setup.setupDatabase();
  await engine.exec(`
   INSERT INTO organizations(id,name,slug) VALUES(1,'A','a'),(2,'B','b');
   INSERT INTO conversations(id,organization_id,phone_number) VALUES(1,1,'111'),(2,2,'222');
   INSERT INTO orders(id,organization_id,conversation_id,customer_phone,items,total_price,status,payment_method,delivered_at) VALUES
    (1,1,1,'111','[]',100,'entregado','transferencia','2026-10-01T02:30:00Z'),
    (2,1,1,'111','[]',200,'entregado','transferencia','2026-10-01T04:00:00Z'),
    (3,2,2,'222','[]',300,'entregado','transferencia','2026-10-01T04:00:00Z');
  `);
  const db=load('src/db/database.js',{pg:{Pool}});
  const collection=load('src/services/payment-collection.js',{'../db/database':db});
  const charges=await collection.getPendingCharges(1,{from:'2026-10-01',to:'2026-10-01'});
  assert.deepEqual(charges.map(order=>order.id),['2']);
 }finally{await engine.close()}
});

test('template acceptance is pending, failure details survive reload and stale receipts cannot hide failure',async()=>{
 const engine=new PGlite();
 const query=async(sql,params)=>{const r=params?.length?await engine.query(sql,params):(await engine.exec(sql)).at(-1);return {...r,rowCount:r.affectedRows??r.rows?.length??0};};
 class Pool{query(...args){return query(...args)} async connect(){return {query,release(){}}} async end(){}}
 try{
 const setup=load('src/db/setup.js',{pg:{Pool}});await setup.setupDatabase();await setup.setupDatabase();
 await engine.exec("INSERT INTO organizations(id,name,slug) VALUES(1,'A','a'),(2,'B','b'); INSERT INTO conversations(id,organization_id,phone_number) VALUES(1,1,'111');");
 const db=load('src/db/database.js',{pg:{Pool}});
 const m=await db.saveMessage({conversationId:1,whatsappMessageId:'wamid.test',direction:'outbound',content:'[Template: test]',sentBy:'human'});
 assert.equal(m.status,'pending');
 assert.equal(await db.updateMessageStatus('wamid.test','failed',[{code:131042}],2),null);
 const failure=await db.updateMessageStatus('wamid.test','failed',[{code:131042,error_data:{details:'Business eligibility payment issue'}}],1);
 assert.equal(failure.status,'failed');assert.equal(failure.delivery_error.code,131042);
 assert.equal(await db.updateMessageStatus('wamid.test','sent',null,1),null);
 assert.equal((await db.getMessagesByConversation(1))[0].delivery_error.message,'Business eligibility payment issue');
 await db.saveMessage({conversationId:1,whatsappMessageId:'wamid.ok',direction:'outbound',content:'[Template: ok]'});
 assert.equal((await db.updateMessageStatus('wamid.ok','delivered',null,1)).status,'delivered');
 assert.equal(await db.updateMessageStatus('wamid.ok','sent',null,1),null);
 assert.equal((await db.updateMessageStatus('wamid.ok','read',null,1)).status,'read');
 await engine.exec(`INSERT INTO messages(conversation_id,whatsapp_message_id,direction,content,agent_type,status,created_at) VALUES
   (1,'historic-fail','outbound','charge','cobranza','failed',NOW()-INTERVAL '1 day');
   INSERT INTO orders(id,organization_id,conversation_id,customer_phone,items,total_price,status,payment_method,charge_requested_at) VALUES
   (1,1,1,'111','[]',100,'entregado','transferencia',NOW()-INTERVAL '1 day'+INTERVAL '1 second'),
   (2,1,1,'111','[]',100,'entregado','transferencia',NOW()-INTERVAL '1 day'+INTERVAL '1 second');`);
 await setup.setupDatabase();
 assert.ok((await query('SELECT charge_message_id FROM orders')).rows.every(o=>o.charge_message_id===null),'ambiguous history must not be linked');
 await query("UPDATE orders SET charge_requested_at=NOW()-INTERVAL '2 days' WHERE id=2");
 await setup.setupDatabase();
 assert.equal((await query('SELECT charge_message_id FROM orders WHERE id=1')).rows[0].charge_message_id,'historic-fail');
 const collection=load('src/services/payment-collection.js',{'../db/database':db});
 const charges=await collection.getPendingCharges(1);
 assert.equal(charges.find(o=>o.id==='1').charge_status,'failed');
 assert.equal(charges.find(o=>o.id==='2').charge_status,null);
 assert.equal(charges.find(o=>o.id==='1').conversation_id,'1');
 assert.ok(Array.isArray(charges.find(o=>o.id==='1').items));
 assert.equal(charges.find(o=>o.id==='1').client_type,'personal');
 assert.equal(charges.find(o=>o.id==='1').tax_document_type,'boleta');
 await query("INSERT INTO orders(id,organization_id,conversation_id,customer_phone,items,total_price,status,payment_method) VALUES (3,1,1,'111','[]',0,'entregado','transferencia')");
 assert.equal((await collection.getPendingCharges(1)).some(o=>o.id==='3'),false,'zero-value orders are not debt');
 await query("INSERT INTO payment_proofs(id,organization_id,conversation_id,order_id,media_id,status) VALUES (100,1,1,1,'voucher-pending','pending')");
 const waitingProof=(await collection.getPendingCharges(1)).find(o=>o.id==='1');
 assert.equal(waitingProof.proof_id,100);
 assert.equal(waitingProof.proof_status,'pending');
 assert.equal(waitingProof.proofs_pending,1);
 assert.equal(await collection.getOrderForCharge(1,'bot','1'),null,'a debt with a voucher under review cannot be charged again');
 await query("INSERT INTO orders(id,organization_id,conversation_id,customer_phone,items,total_price,status,payment_method) VALUES (4,1,1,'111','[]',100,'entregado','transferencia'); INSERT INTO payment_proofs(id,organization_id,conversation_id,order_id,media_id,status) VALUES (101,1,1,4,'voucher-approved','verified')");
 assert.equal((await collection.getPendingCharges(1)).some(o=>o.id==='4'),false,'an approved voucher closes the debt');
 await query("INSERT INTO orders(id,organization_id,conversation_id,customer_phone,items,total_price,status,payment_method,notes) VALUES (5,1,1,'111','[]',100,'entregado','transferencia','Pedido duplicado: no cobrar')");
 assert.equal((await collection.getPendingCharges(1)).some(o=>o.id==='5'),false,'an explicit no-charge note excludes the debt');
 await query("INSERT INTO orders(id,organization_id,conversation_id,customer_phone,items,total_price,status,payment_method,payment_promised_for) VALUES (6,1,1,'111','[]',100,'entregado','transferencia',(NOW() AT TIME ZONE 'America/Santiago')::date + 2)");
 assert.equal((await collection.getPendingCharges(1)).some(o=>o.id==='6'),false,'a future payment promise pauses collection');
 await query("INSERT INTO orders(id,organization_id,conversation_id,customer_phone,items,total_price,status,payment_method,created_at) VALUES (7,1,1,'111','[]',777,'entregado','transferencia',NOW()),(8,1,1,'111','[]',777,'payment_received','transferencia',NOW()+INTERVAL '1 minute'); INSERT INTO payment_proofs(id,organization_id,conversation_id,order_id,media_id,status) VALUES (102,1,1,8,'voucher-paid-duplicate','verified')");
 assert.equal((await collection.getPendingCharges(1)).some(o=>o.id==='7'),false,'a verified proof on the paid duplicate closes the original debt');
 assert.equal(await collection.getOrderForCharge(1,'bot','7'),null,'the duplicate cannot be charged directly either');
 await query("INSERT INTO orders(id,organization_id,conversation_id,customer_phone,items,total_price,status,payment_method,notes) VALUES (9,1,1,'111','[]',777,'paid','transferencia','Duplicado pagado, no cobrar'); INSERT INTO payment_proofs(id,organization_id,conversation_id,order_id,media_id,status) VALUES (103,1,1,9,'voucher-duplicate','pending'); INSERT INTO orders(id,organization_id,conversation_id,customer_phone,items,total_price,status,payment_method) VALUES (10,1,1,'111','[]',777,'entregado','transferencia')");
 assert.equal(await collection.getOrderForCharge(1,'bot','10'),null,'proof on a marked paid duplicate also blocks collection');
 await query("INSERT INTO messages(conversation_id,whatsapp_message_id,direction,content,agent_type,status,created_at) SELECT 1,'historic-unknown','outbound','charge','cobranza','sent',charge_requested_at-INTERVAL '1 second' FROM orders WHERE id=2");
 let reads=0;
 const reconcile=load('src/services/payment-collection.js',{'../db/database':{...db,getWhatsappConfig:async()=>({provider:'kapso'})},'./commercial':{permitted:async()=>true},'./kapso-whatsapp':{getMessageStatus:async id=>{reads++;return {messageId:id,status:'failed',error:[{code:131042}]}}}});
 const recovered=await reconcile.reconcileCharges(1,[{source:'bot',id:'2'},{source:'bot',id:'999'}]);
 assert.equal(reads,1);assert.equal(recovered[0].status,'failed');assert.equal(recovered[1].status,'unknown');
 assert.equal((await collection.getPendingCharges(1)).find(o=>o.id==='2').charge_status,'failed');


 }finally{await engine.close()}
});
test('Kapso and Meta preserve provider errors; templates reject missing acceptance and expose immediate billing errors',async()=>{
 const kapso=load('src/services/kapso-whatsapp.js',{axios:{post:async()=>({data:{messages:[{id:'wamid.ok'}]}})}});
 const e=kapso.parseStatusUpdate({message:{id:'x',kapso:{statuses:[{status:'sent'},{status:'failed',errors:[{code:131042}]}]}}},'whatsapp.message.failed');
 assert.equal(e.status,'failed');assert.equal(e.error[0].code,131042);
 const meta=load('src/services/whatsapp.js');
 assert.equal(meta.parseStatusUpdate({entry:[{changes:[{value:{statuses:[{id:'x',status:'failed',errors:[{code:131042}]}]}}]}]}).error[0].code,131042);
 const config={phone_number_id:'test',kapso_api_key:'fake'};
 assert.equal((await kapso.sendTemplate('111','test','es',[],config)).messages[0].id,'wamid.ok');
 const invalid=load('src/services/kapso-whatsapp.js',{axios:{post:async()=>({data:{}})}});
 await assert.rejects(()=>invalid.sendTemplate('111','test','es',[],config),/no confirmó/);
 const denied=load('src/services/kapso-whatsapp.js',{axios:{post:async()=>{const e=new Error('HTTP 400');e.response={data:{error:{code:131042,message:'Business eligibility payment issue'}}};throw e;}}});
 await assert.rejects(()=>denied.sendTemplate('111','test','es',[],config),/131042.*facturación/);
});
test('Kapso webhook registration includes every delivery state',async()=>{
 let request;
 const platform=load('src/services/kapso-platform.js',{axios:{create:()=>({post:async(url,body)=>{request={url,body};return {data:{data:{id:'hook'}}}}})}},{process:{env:{KAPSO_API_KEY:'test'}}});
 await platform.registerNumberWebhook('phone-1','https://example.test/kapso-webhook','secret');
 assert.equal(request.url,'/whatsapp/phone_numbers/phone-1/webhooks');
 assert.deepEqual(Array.from(request.body.whatsapp_webhook.events),[
  'whatsapp.message.received','whatsapp.message.sent','whatsapp.message.delivered','whatsapp.message.read','whatsapp.message.failed'
 ]);
});
test('a Meta payment failure pauses the campaign exactly once',async()=>{
 const engine=new PGlite();
 const query=async(sql,params)=>{const r=params?.length?await engine.query(sql,params):(await engine.exec(sql)).at(-1);return {...r,rowCount:r.affectedRows??r.rows?.length??0};};
 class Pool{query(...args){return query(...args)} async connect(){return {query,release(){}}} async end(){}}
 try{
  const setup=load('src/db/setup.js',{pg:{Pool}});await setup.setupDatabase();
  await engine.exec("INSERT INTO organizations(id,name,slug) VALUES(1,'A','a'); INSERT INTO broadcast_campaigns(id,organization_id,template_name,total_count) VALUES(10,1,'promo',20);");
  const guard=load('src/services/broadcast-campaign-guard.js',{'../db/database':{getPool:()=>new Pool()}});
  assert.equal(guard.isPaymentFailure([{code:131042}]),true);
  const paused=await guard.pauseForPaymentFailure(1,{campaignId:10,errors:[{code:131042}]});
  assert.equal(paused.status,'paused_payment');assert.equal(paused.pause_code,'131042');
  assert.equal(await guard.pauseForPaymentFailure(1,{campaignId:10,errors:[{code:131042}]}),null);
  assert.equal((await query('SELECT status FROM broadcast_campaigns WHERE id=10')).rows[0].status,'paused_payment');
 }finally{await engine.close()}
});
test('pending Kapso templates recover their provider status without guessing failures',async()=>{
 const updates=[];let reads=0;
 const recovery=load('src/services/message-status-recovery.js',{
  '../db/database':{updateMessageStatus:async(...args)=>{updates.push(args);return {whatsapp_message_id:args[0],status:args[1]}}},
  './kapso-whatsapp':{getMessageStatus:async id=>{reads++;return id.endsWith('failed')?{status:'failed',error:[{code:131042}]}:null}},
 });
 const old=new Date(Date.now()-60000).toISOString();
 const messages=[
  {direction:'outbound',status:'pending',whatsapp_message_id:'wamid.failed',created_at:old},
  {direction:'outbound',status:'pending',whatsapp_message_id:'reeng_local',created_at:old},
  {direction:'outbound',status:'pending',whatsapp_message_id:'wamid.unknown',created_at:old},
  {direction:'outbound',status:'pending',whatsapp_message_id:'wamid.too-new',created_at:new Date().toISOString()},
 ];
 const recovered=await recovery.reconcilePendingMessages(7,messages,{provider:'kapso'});
 assert.equal(reads,2);
 assert.equal(updates.length,1);
 assert.deepEqual(Array.from(updates[0]).slice(0,2),['wamid.failed','failed']);
 assert.equal(updates[0][3],7);
 assert.equal(recovered[0].status,'failed');
 assert.equal(await recovery.reconcilePendingMessages(7,messages,{provider:'meta'}).then(x=>x.length),0);
});
test('campaign reconciliation replaces initial acceptance with the provider final status',async()=>{
 const messageUpdates=[];const recipientUpdates=[];let paused=0;
 const db={
  getWhatsappConfig:async()=>({provider:'kapso',phone_number_id:'pn'}),
  getPool:()=>({query:async(sql,args)=>{
   if(sql.includes('SELECT r.id'))return {rows:[
    {id:1,whatsapp_message_id:'wamid.failed',local_status:'sent'},
    {id:2,whatsapp_message_id:'wamid.read',local_status:'sent'},
   ]};
   if(sql.includes('UPDATE broadcast_campaign_recipients')){recipientUpdates.push(args);return {rows:[]}};
   throw Error('Unexpected query');
  }}),
  updateMessageStatus:async(...args)=>{messageUpdates.push(args);return {status:args[1]};},
 };
 const service=load('src/services/broadcast-status-reconciliation.js',{
  '../db/database':db,
  './kapso-whatsapp':{getMessageStatus:async id=>id.endsWith('failed')
   ?{status:'failed',error:[{code:131042}]}:{status:'read',error:null}},
  './broadcast-campaign-guard':{META_PAYMENT_ERROR:'131042',pauseForPaymentFailure:async()=>{paused++;}},
 });
 const result=await service.reconcileCampaignStatuses(7,22);
 assert.equal(result.checked,2);assert.equal(result.updated,2);
 assert.equal(result.failed,1);assert.equal(result.pending,0);
 assert.equal(messageUpdates.length,2);assert.equal(recipientUpdates.length,2);assert.equal(paused,1);
 assert.equal(recipientUpdates.find(args=>args[4]===1)[0],'failed');
 assert.equal(recipientUpdates.find(args=>args[4]===2)[0],'read');
});
test('collection retries confirmed failures and blocks pending, unknown and concurrent sends',async()=>{
 let current={source:'bot',id:'1',customer_phone:'111',total_price:100,order_label:'#1',charge_requested_at:new Date(),charge_status:'pending'};
 let sends=0,saved,registered,locked=true;
 const pool={connect:async()=>({query:async()=>({rows:[{locked}]}),release(){}}),query:async(sql,args)=>{
 if(sql.includes('UNION ALL'))return {rows:[current]};
 if(sql.includes('UPDATE orders')){registered=args;current={...current,charge_status:'pending'};return {rows:[]}};
 throw Error('Unexpected query');}};
 const db={getPool:()=>pool,getWhatsappConfig:async()=>({provider:'kapso'}),getSetting:async()=>null,upsertConversation:async()=>({id:1}),saveMessage:async m=>{saved=m;return m},updateConversationLastMessage:async()=>{}};
 const service=load('src/services/payment-collection.js',{'../db/database':db,'./commercial':{permitted:async()=>true},'./kapso-whatsapp':{sendTextMessage:async()=>{sends++;return {messages:[{id:'wamid.charge'}]}}}});
 assert.equal((await service.sendChargeRequest(1,current,{force:true})).reason,'envio_pendiente');
 current={...current,charge_status:null};assert.equal((await service.sendChargeRequest(1,current,{force:true})).reason,'envio_sin_verificar');
 current={...current,charge_status:'failed'};const stale=current;
 assert.equal((await service.sendChargeRequest(1,current)).status,'pending');
 assert.equal(saved.status,'pending');assert.equal(registered[2],'wamid.charge');assert.equal(sends,1);
 assert.equal((await service.sendChargeRequest(1,stale)).reason,'envio_pendiente');assert.equal(sends,1);
 locked=false;assert.equal((await service.sendChargeRequest(1,current)).reason,'envio_en_curso');
});

test('collection sends one voucher request per customer and links every selected order',async()=>{
 const current=[
  {source:'bot',id:'1',customer_phone:'+56 9 1111 2222',customer_name:'Ana Pérez',total_price:10000,order_label:'#1',order_status:'entregado',charge_requested_at:null,charge_status:null,proof_status:null},
  {source:'bot',id:'2',customer_phone:'911112222',customer_name:'Ana Pérez',total_price:15000,order_label:'#2',order_status:'entregado',charge_requested_at:null,charge_status:null,proof_status:null},
 ];
 let sends=0;const registered=[];let saved;
 const pool={
  connect:async()=>({query:async sql=>sql.includes('pg_try_advisory_lock')?{rows:[{locked:true}]}:{rows:[]},release(){}}),
  query:async(sql,args)=>{
   if(sql.includes('UNION ALL'))return {rows:current};
   if(sql.includes('UPDATE orders')){registered.push(args);return {rows:[]}};
   throw Error(`Unexpected query: ${sql.slice(0,40)}`);
  },
 };
 const db={
  getPool:()=>pool,
  normalizePhone:value=>{const digits=String(value||'').replace(/\D/g,'');return /^9\d{8}$/.test(digits)?`56${digits}`:digits},
  getWhatsappConfig:async()=>({provider:'kapso'}),
  getSetting:async()=>null,
  upsertConversation:async()=>({id:8}),
  saveMessage:async message=>{saved=message;return message},
  updateConversationLastMessage:async()=>{},
 };
 const service=load('src/services/payment-collection.js',{
  '../db/database':db,
  './commercial':{permitted:async()=>true},
  './kapso-whatsapp':{sendTextMessage:async()=>{sends++;return {messages:[{id:'wamid.voucher'}]}}},
 });
 const result=await service.sendChargeGroupRequest(1,current,{mode:'voucher'});
 assert.equal(result.ok,true);
 assert.equal(result.mode,'voucher');
 assert.equal(result.orders.length,2);
 assert.equal(sends,1);
 assert.equal(registered.length,2);
 assert.ok(registered.every(args=>args[1]===1&&args[2]==='wamid.voucher'));
 assert.equal(saved.agentType,'solicitud_comprobante');
 assert.equal(saved.status,'pending');
 assert.match(saved.content,/#DR-1.*#DR-2.*\$25\.000/s);
 assert.equal((await service.sendChargeGroupRequest(1,[current[0],{...current[1],customer_phone:'56999999999'}],{mode:'voucher'})).reason,'clientes_mezclados');
 current[0].proof_status='pending';
 assert.equal((await service.sendChargeGroupRequest(1,current,{mode:'charge'})).reason,'voucher_por_revisar');
 assert.equal(sends,1);
});

test('AI-only collection queues one notice for the customer and never falls back to legacy WhatsApp', async () => {
  const orders = [
    { source: 'bot', id: '11', order_label: '#DR-11', customer_phone: '56911112222', total_price: 10000 },
    { source: 'shopify', id: '22', order_label: '#22', customer_phone: '56911112222', total_price: 15000, charge_request_count: 0 },
    { source: 'bot', id: '33', order_label: '#DR-33', customer_phone: '56911112222', total_price: 11000, charge_request_count: 1 },
    { source: 'shopify', id: '44', order_label: '#44', customer_phone: '56911112222', total_price: 8000, charge_request_count: 2 },
    { source: 'bot', id: '55', order_label: '#DR-55', customer_phone: '56911112222', total_price: 9000, charge_request_count: 4 },
  ];
  let proofs = [];
  const pool = {
    connect: async () => ({ query: async () => ({ rows: [{ locked: true }] }), release() {} }),
    query: async sql => ({ rows: sql.includes('SELECT pp.id, pp.customer_phone') ? proofs : orders }),
  };
  let enabled = true;
  let aiError = null;
  const notices = [];
  const service = load('src/services/payment-collection.js', {
    '../db/database': {
      getPool: () => pool,
      normalizePhone: value => String(value || '').replace(/\D/g, ''),
      getWhatsappConfig: () => assert.fail('El flujo con IA no debe usar el transporte anterior'),
    },
    './commercial': { permitted: async () => true },
    './order-notices': {
      enabled: async () => enabled,
      send: async (orgId, customer, options) => {
        if (aiError) throw aiError;
        notices.push({ orgId, customer, options });
        return { queued: true, text: 'Aviso redactado por IA' };
      },
    },
  });

  const result = await service.sendChargeGroupRequest(7, orders, { aiOnly: true });
  assert.equal(result.queued, true);
  assert.equal(result.orders.length, 5);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].orgId, 7);
  assert.equal(notices[0].options.kind, 'charge_reminder');
  assert.equal(notices[0].options.details, null);
  assert.deepEqual(JSON.parse(JSON.stringify(notices[0].options.fields)), {
    PRIMERA: '#DR-11, #22', SEGUNDA: '#DR-33', TERCERA: '#44, #DR-55',
  });
  assert.equal(notices[0].options.respectSendingHours, true);
  assert.deepEqual(JSON.parse(JSON.stringify(notices[0].options.queueRef.charges)), [
    { source: 'bot', id: '11', total: 10000, count: 0 },
    { source: 'shopify', id: '22', total: 15000, count: 0 },
    { source: 'bot', id: '33', total: 11000, count: 1 },
    { source: 'shopify', id: '44', total: 8000, count: 2 },
    { source: 'bot', id: '55', total: 9000, count: 4 },
  ]);

  proofs = [{ id: 700, conversation_phone: '+56 9 1111 2222' }];
  const blocked = await service.sendChargeGroupRequest(7, orders, { aiOnly: true });
  assert.equal(blocked.reason, 'voucher_por_revisar');
  assert.equal(blocked.proofId, 700);
  assert.equal(notices.length, 1);
  proofs = [];
  aiError = Object.assign(new Error('Sin texto válido'), { code: 'AI_NOTICE_INVALID' });
  assert.equal((await service.sendChargeGroupRequest(7, orders, { aiOnly: true })).reason, 'AI_NOTICE_INVALID');
  enabled = false;
  assert.equal((await service.sendChargeGroupRequest(7, orders, { aiOnly: true })).reason, 'ia_no_disponible');
  assert.equal(notices.length, 1);
});
