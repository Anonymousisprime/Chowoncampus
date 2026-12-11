"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const {normalizeSelections,groupPricedItems,calculateParentTotals}=require("../lib/multi-merchant-orders");

test("cart selections are grouped by merchant and duplicate quantities are combined",()=>{
 const out=normalizeSelections([
  {merchantId:"R1",itemId:"rice",quantity:1},
  {merchantId:"R2",itemId:"chicken",quantity:2},
  {merchantId:"R1",itemId:"rice",quantity:2}
 ]);
 assert.deepEqual(out,[{merchantId:"R1",itemId:"rice",quantity:3},{merchantId:"R2",itemId:"chicken",quantity:2}]);
});

test("invalid cart quantities and oversized carts are rejected",()=>{
 assert.throws(()=>normalizeSelections([{merchantId:"R1",itemId:"x",quantity:0}]));
 assert.throws(()=>normalizeSelections([{merchantId:"R1",itemId:"x",quantity:21}]));
 assert.throws(()=>normalizeSelections(Array.from({length:31},(_,i)=>({merchantId:"R",itemId:String(i),quantity:1}))));
});

test("prices are loaded from server menu rows and unavailable items fail closed",()=>{
 const selections=normalizeSelections([{merchantId:"R1",itemId:"rice",quantity:2},{merchantId:"R2",itemId:"beans",quantity:1}]);
 const groups=groupPricedItems(selections,[
  {id:"R1:rice",merchant_id:"R1",legacy_item_id:"rice",name:"Rice",price_minor:250000,is_available:true},
  {id:"R2:beans",merchant_id:"R2",legacy_item_id:"beans",name:"Beans",price_minor:180000,is_available:true}
 ]);
 assert.equal(groups.get("R1")[0].lineTotalMinor,500000);
 assert.equal(groups.get("R2")[0].lineTotalMinor,180000);
 assert.throws(()=>groupPricedItems(selections,[]),/unavailable/);
});

test("parent totals include each merchant delivery/packaging and one service fee",()=>{
 const selections=normalizeSelections([{merchantId:"R1",itemId:"a",quantity:1},{merchantId:"R2",itemId:"b",quantity:1}]);
 const groups=groupPricedItems(selections,[
  {id:"a",merchant_id:"R1",legacy_item_id:"a",name:"A",price_minor:100000,is_available:true},
  {id:"b",merchant_id:"R2",legacy_item_id:"b",name:"B",price_minor:200000,is_available:true}
 ]);
 const totals=calculateParentTotals(groups,{
  R1:{packagingFeeMinor:20000,deliveryFeeMinor:30000},
  R2:{packagingFeeMinor:20000,deliveryFeeMinor:40000}
 });
 assert.equal(totals.itemsSubtotalMinor,300000);
 assert.equal(totals.packagingTotalMinor,40000);
 assert.equal(totals.deliveryTotalMinor,70000);
 assert.equal(totals.serviceFeeMinor,3000);
 assert.equal(totals.totalMinor,413000);
 assert.equal(totals.children.length,2);
});

test("invalid fee allocations are rejected",()=>{
 assert.throws(()=>calculateParentTotals(new Map([["R1",[]]]),{R1:{deliveryFeeMinor:-1}}));
});
