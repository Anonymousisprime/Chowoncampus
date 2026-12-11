"use strict";
const crypto = require("node:crypto");

function normalizeSelections(selections) {
  if (!Array.isArray(selections) || selections.length < 1 || selections.length > 30) throw new Error("Choose between 1 and 30 menu items.");
  const merged = new Map();
  for (const s of selections) {
    const merchantId=String(s?.merchantId||"").trim(), itemId=String(s?.itemId||"").trim(), quantity=Number(s?.quantity);
    if(!merchantId||!itemId||!Number.isInteger(quantity)||quantity<1||quantity>20) throw new Error("Each item needs a restaurant, menu item and quantity from 1 to 20.");
    const key=merchantId+"\u0000"+itemId, total=(merged.get(key)?.quantity||0)+quantity;
    if(total>20) throw new Error("A menu item cannot exceed 20 units.");
    merged.set(key,{merchantId,itemId,quantity:total});
  }
  return [...merged.values()];
}
function groupPricedItems(selections, rows) {
  const byKey=new Map(rows.map(r=>[String(r.merchant_id)+"\u0000"+String(r.legacy_item_id),r]));
  const groups=new Map();
  for(const s of selections){
    const r=byKey.get(s.merchantId+"\u0000"+s.itemId);
    if(!r||!r.is_available) throw new Error("One or more selected items are unavailable. Refresh the menu.");
    const price=Number(r.price_minor);
    if(!Number.isSafeInteger(price)||price<0) throw new Error("A menu item has an invalid price.");
    if(!groups.has(s.merchantId))groups.set(s.merchantId,[]);
    groups.get(s.merchantId).push({menuItemId:r.id,legacyItemId:s.itemId,name:r.name,quantity:s.quantity,unitPriceMinor:price,lineTotalMinor:price*s.quantity});
  }
  return groups;
}
function calculateParentTotals(groups, fees={}, serviceRate=0.01) {
  let itemsSubtotalMinor=0,packagingTotalMinor=0,deliveryTotalMinor=0;
  const children=[];
  for(const [merchantId,items] of groups){
    const itemTotal=items.reduce((n,x)=>n+x.lineTotalMinor,0);
    const packagingFeeMinor=Number(fees[merchantId]?.packagingFeeMinor||0);
    const deliveryFeeMinor=Number(fees[merchantId]?.deliveryFeeMinor||0);
    if(![packagingFeeMinor,deliveryFeeMinor].every(n=>Number.isSafeInteger(n)&&n>=0))throw new Error("Invalid merchant fee allocation.");
    itemsSubtotalMinor+=itemTotal;packagingTotalMinor+=packagingFeeMinor;deliveryTotalMinor+=deliveryFeeMinor;
    children.push({merchantId,items,itemsSubtotalMinor:itemTotal,packagingFeeMinor,deliveryFeeMinor});
  }
  const serviceFeeMinor=Math.round(itemsSubtotalMinor*serviceRate);
  return {children,itemsSubtotalMinor,packagingTotalMinor,deliveryTotalMinor,serviceFeeMinor,totalMinor:itemsSubtotalMinor+packagingTotalMinor+deliveryTotalMinor+serviceFeeMinor};
}

/** Caller owns BEGIN/COMMIT/ROLLBACK. This writes pending records only; it never marks paid or releases fulfilment. */
async function createRelationalParentOrder(client,input) {
  const selections=normalizeSelections(input.selections);
  const student=await client.query("SELECT id FROM coc_students WHERE phone=$1 AND account_status='active' FOR SHARE",[String(input.studentPhone)]);
  if(!student.rowCount)throw new Error("Student account is not present in the relational database.");
  const studentId=student.rows[0].id;
  if(input.idempotencyKey){
    await client.query("SELECT pg_advisory_xact_lock(hashtext($1))",[studentId+":"+input.idempotencyKey]);
    const old=await client.query("SELECT h.id,p.payment_reference,p.payment_status,h.payment_expires_at FROM coc_order_headers h LEFT JOIN coc_payments p ON p.parent_order_id=h.id WHERE h.student_id=$1 AND h.idempotency_key=$2 LIMIT 1",[studentId,input.idempotencyKey]);
    if(old.rowCount)return {existing:true,order:old.rows[0]};
  }
  const merchantIds=[...new Set(selections.map(s=>s.merchantId))];
  const merchants=await client.query("SELECT id,account_status FROM coc_merchants WHERE id=ANY($1::text[]) ORDER BY id FOR SHARE",[merchantIds]);
  if(merchants.rowCount!==merchantIds.length||merchants.rows.some(m=>m.account_status!=="active"))throw new Error("One or more selected restaurants are not approved and accepting orders.");
  const menus=await client.query("SELECT id,merchant_id,item_data->>'id' AS legacy_item_id,name,price_minor,is_available FROM coc_merchant_items WHERE merchant_id=ANY($1::text[]) AND is_available=TRUE",[merchantIds]);
  const groups=groupPricedItems(selections,menus.rows);
  const totals=calculateParentTotals(groups,input.feeAllocations||{},0.01);
  if((input.paymentMethod||"bank_transfer")!=="bank_transfer")throw new Error("Relational multi-restaurant checkout currently supports bank-transfer payment records only; FoodBack needs its wallet debit and approval workflow.");
  const now=new Date(),expires=new Date(now.getTime()+5*60*1000);
  const parentId="RCOC-"+crypto.randomUUID(),paymentReference="PAYREQ-"+crypto.randomUUID();
  await client.query(`INSERT INTO coc_order_headers
    (id,student_id,order_status,fulfillment_type,delivery_location,subtotal_minor,service_fee_minor,delivery_fee_minor,total_minor,currency,payment_status,idempotency_key,payment_expires_at,delivery_latitude,delivery_longitude,student_gender,created_at,updated_at,order_data)
    VALUES ($1,$2,'awaiting_payment',$3,$4,$5,$6,$7,$8,'NGN','unpaid',$9,$10,$11,$12,$13,$14,$14,$15::jsonb)`,
    [parentId,studentId,input.deliveryType,input.deliveryLocation,totals.itemsSubtotalMinor+totals.packagingTotalMinor,totals.serviceFeeMinor,totals.deliveryTotalMinor,totals.totalMinor,input.idempotencyKey||null,expires.toISOString(),input.latitude??null,input.longitude??null,input.studentGender||null,now.toISOString(),JSON.stringify({merchantCount:merchantIds.length,paymentReference,version:1})]);
  for(const child of totals.children){
    const childId=parentId+":"+child.merchantId;
    await client.query(`INSERT INTO coc_merchant_orders
      (id,parent_order_id,merchant_id,suborder_status,subtotal_minor,packaging_fee_minor,delivery_fee_minor,created_at,updated_at,suborder_data)
      VALUES ($1,$2,$3,'awaiting_payment',$4,$5,$6,$7,$7,$8::jsonb)`,
      [childId,parentId,child.merchantId,child.itemsSubtotalMinor,child.packagingFeeMinor,child.deliveryFeeMinor,now.toISOString(),JSON.stringify({itemCount:child.items.length})]);
    for(const item of child.items){
      await client.query(`INSERT INTO coc_order_items
        (id,merchant_order_id,menu_item_id,item_name_snapshot,quantity,unit_price_minor,line_total_minor,item_data)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)`,
        [childId+":"+item.legacyItemId,childId,item.menuItemId,item.name,item.quantity,item.unitPriceMinor,item.lineTotalMinor,JSON.stringify({legacyItemId:item.legacyItemId})]);
    }
    await client.query(`INSERT INTO coc_order_status_events
      (parent_order_id,merchant_order_id,actor_type,from_status,to_status,note,event_data)
      VALUES ($1,$2,'system',NULL,'awaiting_payment','Merchant sub-order created',$3::jsonb)`,
      [parentId,childId,JSON.stringify({source:"multi-merchant-checkout"})]);
  }
  await client.query(`INSERT INTO coc_payments
    (id,parent_order_id,payment_method,payment_status,amount_minor,currency,payment_reference,expires_at,idempotency_key,payment_data)
    VALUES ($1,$2,'bank_transfer','pending',$3,'NGN',$4,$5,$6,$7::jsonb)`,
    ["payment:"+parentId,parentId,totals.totalMinor,paymentReference,expires.toISOString(),input.idempotencyKey||null,JSON.stringify({merchantCount:merchantIds.length,routingState:"not_configured"})]);
  await client.query(`INSERT INTO coc_order_status_events
    (parent_order_id,actor_type,actor_id,from_status,to_status,note,event_data)
    VALUES ($1,'student',$2,NULL,'awaiting_payment','Parent checkout created',$3::jsonb)`,
    [parentId,studentId,JSON.stringify({merchantCount:merchantIds.length})]);
  return {existing:false,order:{id:parentId,paymentReference,paymentExpiresAt:expires.toISOString(),merchantCount:merchantIds.length,...totals}};
}
module.exports={normalizeSelections,groupPricedItems,calculateParentTotals,createRelationalParentOrder};
