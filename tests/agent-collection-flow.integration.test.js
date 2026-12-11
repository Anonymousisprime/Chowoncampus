const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");
const crypto = require("node:crypto");

const root = path.resolve(__dirname, "..");
let dir, child, base, studentCookie, merchantCookie, adminCookie, agentCookie, agentId;
const studentPassword = "Collection-Student-Password";
const merchantPassword = "Collection-Merchant-Password";
const adminPassword = "Collection-Admin-Password";
const agentPassword = "Collection-Agent-Password";

function passwordRecord(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  return { passwordSalt:salt, passwordHash:crypto.scryptSync(password,salt,64).toString("hex") };
}
async function freePort() {
  const server=net.createServer();
  await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
  const port=server.address().port;
  await new Promise(resolve=>server.close(resolve));
  return port;
}
async function api(cookie,route,options={}) {
  const response=await fetch(base+route,{...options,headers:{...(options.body?{"content-type":"application/json"}:{}),...(cookie?{cookie}:{}),...(options.headers||{})}});
  const data=await response.json().catch(()=>({}));
  return {response,data};
}
async function login(username,password) {
  const result=await api(null,"/api/login",{method:"POST",body:JSON.stringify({username,password})});
  assert.equal(result.response.status,200,JSON.stringify(result.data));
  return result.response.headers.get("set-cookie").split(";")[0];
}
async function submitStudentReceipt(orderId,reference) {
  return api(studentCookie,"/api/orders/"+encodeURIComponent(orderId)+"/bank-transfer/submit",{method:"POST",body:JSON.stringify({
    transactionReference:reference,mimeType:"image/png",fileName:"receipt.png",
    receiptDataBase64:Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0,0,0,0]).toString("base64")
  })});
}

before(async()=>{
  dir=fs.mkdtempSync(path.join(os.tmpdir(),"coc-agent-collection-"));
  fs.copyFileSync(path.join(root,"server.js"),path.join(dir,"server.js"));
  fs.writeFileSync(path.join(dir,"students.json"),JSON.stringify([{phone:"+2348012345678",name:"Collection Student",...passwordRecord(studentPassword)}]));
  fs.writeFileSync(path.join(dir,"vendor-verifications.json"),JSON.stringify([{restaurantId:"CB",restaurantName:"Campus Bites",status:"approved",identityStatus:"verified",businessStatus:"verified",settlementStatus:"verified"}]));
  fs.writeFileSync(path.join(dir,"restaurant-operations.json"),JSON.stringify({CB:{online:true,ordersPaused:false}}));
  fs.writeFileSync(path.join(dir,"delivery-area-config.json"),JSON.stringify({enabled:true,centerLatitude:7.5,centerLongitude:4.5,radiusMeters:5000}));
  const port=await freePort();base="http://127.0.0.1:"+port;
  child=spawn(process.execPath,[path.join(dir,"server.js")],{cwd:dir,stdio:"ignore",env:{
    ...process.env,NODE_ENV:"test",DATABASE_URL:"",NODE_PATH:path.join(root,"node_modules"),PORT:String(port),
    ADMIN_USERNAME:"testadmin",ADMIN_PASSWORD:adminPassword,SUPERADMIN_USERNAME:"testsuperadmin",SUPERADMIN_PASSWORD:adminPassword,
    CAMPUSBITES_PASSWORD:merchantPassword,MAMASKITCHEN_PASSWORD:merchantPassword,
    VENDOR_DOCS_ENCRYPTION_KEY:"agent-collection-test-encryption-key"
  }});
  const deadline=Date.now()+15000;let ready=false;
  while(Date.now()<deadline){try{const r=await fetch(base+"/api/me");if([200,401].includes(r.status)){ready=true;break;}}catch{}await new Promise(resolve=>setTimeout(resolve,150));}
  assert.equal(ready,true,"server should start for assigned-agent collection integration");
  studentCookie=(await api(null,"/api/student/login",{method:"POST",body:JSON.stringify({phone:"08012345678",password:studentPassword})})).response.headers.get("set-cookie").split(";")[0];
  merchantCookie=await login("campusbites",merchantPassword);
  adminCookie=await login("testsuperadmin",adminPassword);
  const merchantAccount=await api(merchantCookie,"/api/merchant/payment-settings",{method:"PUT",body:JSON.stringify({bankName:"Merchant Bank",accountName:"Campus Bites",accountNumber:"0123456789"})});
  assert.equal(merchantAccount.response.status,200,JSON.stringify(merchantAccount.data));
  const merchantApproval=await api(adminCookie,"/api/superadmin/merchant-payment-accounts/restaurant/CB/review",{method:"POST",body:JSON.stringify({decision:"approved"})});
  assert.equal(merchantApproval.response.status,200,JSON.stringify(merchantApproval.data));
  const createdAgent=await api(adminCookie,"/api/admin/agents",{method:"POST",body:JSON.stringify({name:"Collection Agent",username:"collectionagent",password:agentPassword,agentType:"leg",gender:"male"})});
  assert.equal(createdAgent.response.status,201,JSON.stringify(createdAgent.data));
  agentId=createdAgent.data.agent.id;
  agentCookie=await login("collectionagent",agentPassword);
  const submitted=await api(agentCookie,"/api/agent/payout-account",{method:"PUT",body:JSON.stringify({bankName:"Agent Bank",accountName:"Collection Agent",accountNumber:"1234567890"})});
  assert.equal(submitted.response.status,200,JSON.stringify(submitted.data));
  assert.equal(submitted.data.account.status,"pending");
  const approved=await api(adminCookie,"/api/superadmin/agent-payout-accounts/"+encodeURIComponent(agentId)+"/review",{method:"POST",body:JSON.stringify({decision:"approved"})});
  assert.equal(approved.response.status,200,JSON.stringify(approved.data));
  const online=await api(agentCookie,"/api/agent/availability",{method:"PATCH",body:JSON.stringify({online:true})});
  assert.equal(online.response.status,200,JSON.stringify(online.data));
});

after(async()=>{
  if(child&&child.exitCode===null){child.kill("SIGTERM");await new Promise(resolve=>child.once("exit",resolve));}
  if(dir)fs.rmSync(dir,{recursive:true,force:true});
});

test("student pays the accepted assigned agent; agent settles merchant before preparation",async()=>{
  const created=await api(studentCookie,"/api/orders",{method:"POST",body:JSON.stringify({
    hostel:"Hall 2, Redeemer's University",latitude:7.67998,longitude:4.45982,
    restaurantId:"CB",items:[{id:"cb1",qty:1}],requestId:"agent-collection-order-1",paymentMethod:"bank_transfer"
  })});
  assert.equal(created.response.status,201,JSON.stringify(created.data));
  const order=created.data.order;
  assert.equal(order.collectionModel,"assigned_agent");
  assert.equal(order.assignedAgentId,agentId);
  assert.ok(order.assignmentExpiresAt);
  const beforeAccept=await api(studentCookie,"/api/orders/"+encodeURIComponent(order.id));
  assert.equal(beforeAccept.data.order.paymentBankAccount,undefined);
  const lockedAccountChange=await api(agentCookie,"/api/agent/payout-account",{method:"PUT",body:JSON.stringify({bankName:"Changed Bank",accountName:"Collection Agent",accountNumber:"9999999999"})});
  assert.equal(lockedAccountChange.response.status,409);

  const accepted=await api(agentCookie,"/api/agent/assignments/"+encodeURIComponent(order.id)+"/accept",{method:"POST",body:"{}"});
  assert.equal(accepted.response.status,200,JSON.stringify(accepted.data));

  const studentView=await api(studentCookie,"/api/orders/"+encodeURIComponent(order.id));
  assert.equal(studentView.response.status,200,JSON.stringify(studentView.data));
  assert.equal(studentView.data.order.paymentBankAccount.bankName,"Agent Bank");
  assert.equal(studentView.data.order.paymentBankAccount.accountNumber,"1234567890");
  assert.equal(studentView.data.order.paymentBankAccount.accountName,"Collection Agent");
  const adminAccounts=await api(adminCookie,"/api/superadmin/agent-payout-accounts");
  const adminAgent=adminAccounts.data.accounts.find(a=>a.id===agentId);
  assert.equal(adminAgent.accountLast4,"7890");
  assert.equal(Object.hasOwn(adminAgent,"accountNumber"),false);

  const receipt=await submitStudentReceipt(order.id,"STUDENT-COLLECTION-REF-1");
  assert.equal(receipt.response.status,200,JSON.stringify(receipt.data));
  assert.match(receipt.data.order.paymentStatus,/Ultimate Admin verification/);

  const merchantCannotVerify=await api(merchantCookie,"/api/orders/"+encodeURIComponent(order.id)+"/bank-transfer/verify",{method:"POST",body:JSON.stringify({decision:"received"})});
  assert.equal(merchantCannotVerify.response.status,403);

  const adminVerified=await api(adminCookie,"/api/superadmin/orders/"+encodeURIComponent(order.id)+"/bank-transfer/override",{method:"POST",body:JSON.stringify({decision:"received",reason:"Verified collection transfer for integration test."})});
  assert.equal(adminVerified.response.status,200,JSON.stringify(adminVerified.data));
  const awaitingSettlement=await api(merchantCookie,"/api/orders/"+encodeURIComponent(order.id));
  assert.equal(awaitingSettlement.data.order.status,"Awaiting merchant settlement");
  assert.equal(awaitingSettlement.data.order.merchantSettlement.agentId,agentId);
  assert.equal(awaitingSettlement.data.order.merchantSettlement.amount,Number(order.subtotal)+Number(order.takeawayFee||0));
  assert.equal(awaitingSettlement.data.order.merchantSettlement.platformServiceFeeStatus,"awaiting_admin_reconciliation");

  const prematurePreparation=await api(merchantCookie,"/api/orders/"+encodeURIComponent(order.id)+"/status",{method:"PATCH",body:JSON.stringify({status:"Preparing"})});
  assert.equal(prematurePreparation.response.status,409);

  const settlement=await api(agentCookie,"/api/agent/orders/"+encodeURIComponent(order.id)+"/merchant-settlement",{method:"POST",body:JSON.stringify({
    transferReference:"AGENT-TO-MERCHANT-REF-1",mimeType:"image/png",
    receiptDataBase64:Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0,0,0,0]).toString("base64")
  })});
  assert.equal(settlement.response.status,200,JSON.stringify(settlement.data));
  assert.equal(settlement.data.status,"evidence_submitted");

  const merchantView=await api(merchantCookie,"/api/orders/"+encodeURIComponent(order.id));
  assert.equal(merchantView.response.status,200);
  assert.equal(merchantView.data.order.merchantSettlement.transferReference,"AGENT-TO-MERCHANT-REF-1");

  const confirmed=await api(merchantCookie,"/api/orders/"+encodeURIComponent(order.id)+"/merchant-settlement/confirm",{method:"POST",body:JSON.stringify({decision:"confirmed"})});
  assert.equal(confirmed.response.status,200,JSON.stringify(confirmed.data));
  assert.equal(confirmed.data.status,"confirmed");

  const finalOrder=await api(studentCookie,"/api/orders/"+encodeURIComponent(order.id));
  assert.equal(finalOrder.data.order.status,"Preparing");
  assert.ok(finalOrder.data.order.deliveryCode);
});
