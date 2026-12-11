const { test } = require('node:test');
const assert = require('node:assert/strict');
const { PGlite } = require('@electric-sql/pglite');
const { load } = require('./helpers.cjs');

test('PostgreSQL migrations, tenant payment isolation, rollback and expense idempotency',async()=>{
  const engine=new PGlite();
  const query=async(sql,params)=>{
    const result=params?.length ? await engine.query(sql,params) : (await engine.exec(sql)).at(-1);
    return {...result,rowCount:result.affectedRows ?? result.rows?.length ?? 0};
  };
  class Pool { query(...args){return query(...args)} async connect(){return {query,release(){}}} async end(){} }
  try {
    const setup=load('src/db/setup.js',{pg:{Pool}});
    await setup.setupDatabase();
    await setup.setupDatabase(); // Migration must also be safe on the next boot.
    await engine.exec("INSERT INTO organizations (id,name,slug) VALUES (1,'A','a'),(2,'B','b'); INSERT INTO conversations(id,organization_id,phone_number) VALUES (1,1,'111'),(2,2,'222'); INSERT INTO orders(id,organization_id,conversation_id,items,total_price,status) VALUES (1,1,1,'[]','100','sent'),(2,2,2,'[]','100','sent'); INSERT INTO payment_proofs(id,organization_id,conversation_id,order_id,media_id) VALUES (1,1,1,1,'m1'),(2,2,2,2,'m2');");
    await engine.query("SELECT setval(pg_get_serial_sequence('conversations','id'), 2, true)");
    const db=load('src/db/database.js',{pg:{Pool}});
    const socialA=await db.upsertSocialConversation(1,'instagram','meta-user-1','Ana Social');
    const socialAAgain=await db.upsertSocialConversation(1,'instagram','meta-user-1','Ana Social');
    const socialOtherOrg=await db.upsertSocialConversation(2,'instagram','meta-user-1','Otra Ana');
    assert.equal(socialA.id,socialAAgain.id,'el mismo usuario social no duplica conversaciones dentro de una organización');
    assert.notEqual(socialA.id,socialOtherOrg.id,'la identidad social está aislada por organización');
    assert.equal(socialA.phone_number,null,'Meta no fabrica un teléfono para identificar al cliente');
    assert.equal((await db.getAllConversations(1)).some(row=>row.id===socialA.id),false,'la bandeja de WhatsApp no mezcla chats sociales');
    await engine.exec(`INSERT INTO shopify_orders
      (organization_id,shopify_order_id,shopify_name,financial_status,fulfillment_status,
       payment_marked_at,payment_record_source,delivered_at)
      VALUES (1,'sync-safe','#SAFE','paid','fulfilled',NOW(),'manual_history',NOW())`);
    await db.upsertShopifyOrders(1,[{
      id:'sync-safe',name:'#SAFE',financialStatus:'pending',fulfillmentStatus:'unfulfilled',
      totalPrice:100,customer:{},items:[],createdAt:'2026-10-01T12:00:00Z'
    }]);
    const preserved=(await engine.query("SELECT financial_status,fulfillment_status FROM shopify_orders WHERE shopify_order_id='sync-safe'")).rows[0];
    assert.equal(preserved.financial_status,'paid');
    assert.equal(preserved.fulfillment_status,'fulfilled');
    await engine.query("SELECT setval(pg_get_serial_sequence('orders','id'), 2, true)");
    await engine.exec(`UPDATE conversations SET pipeline_state='collecting_order', order_draft='{"items":[{"product_name":"pedido viejo","quantity":1}]}' WHERE id=1`);
    await db.createOrder({ conversationId:1, organizationId:1, items:[{name:'Pedido real',quantity:1,price:100}], customerName:'Cliente', customerPhone:'111', shippingAddress:{address:'Test'}, totalPrice:100, note:'Llamar al llegar', deliveryDate:'2027-01-04' });
    const reconciledConversation=(await engine.query('SELECT pipeline_state,order_draft FROM conversations WHERE id=1')).rows[0];
    assert.equal(reconciledConversation.pipeline_state,'done');
    assert.equal(reconciledConversation.order_draft,'{}');
    const manualOrder=(await engine.query('SELECT notes,delivery_note,delivery_date::text AS delivery_date FROM orders WHERE organization_id=1 ORDER BY id DESC LIMIT 1')).rows[0];
    assert.equal(manualOrder.notes,'Llamar al llegar');
    assert.equal(manualOrder.delivery_note,'Llamar al llegar');
    assert.equal(manualOrder.delivery_date,'2027-01-04');
    assert.equal(await db.updatePaymentProof(2,{status:'verified'},1),null);
    assert.equal((await engine.query('SELECT status FROM orders WHERE id=2')).rows[0].status,'sent');
    await db.updatePaymentProof(1,{status:'verified'},1);
    assert.equal((await engine.query('SELECT status FROM orders WHERE id=1')).rows[0].status,'paid');
    await engine.exec("UPDATE payment_proofs SET order_id=2,status='pending' WHERE id=1");
    await assert.rejects(()=>db.updatePaymentProof(1,{status:'verified'},1));
    assert.equal((await engine.query('SELECT status FROM payment_proofs WHERE id=1')).rows[0].status,'pending');
    const {handler,response,noop}=require('./helpers.cjs');
    const router=load('src/routes/delivery.js',{'../db/database':{getPool:()=>({query}),getUserById:async()=>({name:'test'})},'../middleware/auth':{requireAuth:noop,requireRole:()=>noop}});
    for(let i=0;i<2;i++){
      const res=response();await handler(router,'post','/expenses')({orgId:1,userId:10,role:'repartidor',body:{amount:100,clientRequestId:'expense_test_123'}},res);assert.equal(res.code,201);
    }
    assert.equal((await engine.query('SELECT COUNT(*)::int AS n FROM delivery_expenses')).rows[0].n,1);
    await engine.exec("UPDATE delivery_expenses SET created_at='2026-09-28 02:30:00+00' WHERE driver_user_id=10; INSERT INTO delivery_expenses(organization_id,driver_user_id,amount,category,created_at) VALUES(1,11,900,'Otro','2026-09-27 15:00:00+00')");
    let expenseRes=response();await handler(router,'get','/expenses')({orgId:1,userId:10,role:'repartidor',query:{from:'2026-09-27',to:'2026-09-27'}},expenseRes);
    assert.equal(expenseRes.code,200);assert.equal(expenseRes.body.total,100);assert.equal(expenseRes.body.count,1);assert.equal(expenseRes.body.byDay[0].day,'2026-09-27');
    expenseRes=response();await handler(router,'get','/expenses')({orgId:1,userId:10,role:'repartidor',query:{from:'27-09-2026'}},expenseRes);assert.equal(expenseRes.code,400);
    const inbox=load('src/services/webhook-inbox.js',{'../db/database':{getPool:()=>new Pool()}});
    let calls=0;
    const receive=inbox.durableWebhook('test',async()=>{calls++;inbox.track(Promise.resolve());});
    const req={webhookOrg:{id:1},params:{},rawBody:Buffer.from('{"message":"test"}'),body:{message:'test'},headers:{}};
    for(let i=0;i<2;i++){const res=response();await receive(req,res);assert.equal(res.code,200);}
    assert.equal(calls,0,'acknowledgement only after persistence; worker is separate');
    assert.equal((await engine.query('SELECT COUNT(*)::int AS n FROM webhook_inbox')).rows[0].n,1);
    await inbox.processNext();await inbox.processNext();assert.equal(calls,1);
    assert.equal((await engine.query('SELECT status FROM webhook_inbox')).rows[0].status,'completed');
    const fail=inbox.durableWebhook('fails',async()=>{throw Error('provider timeout')});
    await fail(req,response());await inbox.processNext();
    assert.equal((await engine.query("SELECT status FROM webhook_inbox WHERE provider='fails'")).rows[0].status,'needs_review');
    await engine.exec("UPDATE webhook_inbox SET status='processing',updated_at=NOW()-INTERVAL '10 minutes' WHERE provider='fails'");
    await inbox.processNext();
    assert.equal((await engine.query("SELECT status FROM webhook_inbox WHERE provider='fails'")).rows[0].status,'needs_review');
  } finally { await engine.close(); }
});
